package config

import (
	"context"
	"fmt"
	"reflect"
	"sync"
	"sync/atomic"
	"time"
)

// Hot reload of the AI section ([03] section 3.3).
//
// Live holds the configuration the process runs with as an immutable Snapshot behind an
// atomic pointer: a reader gets either the old or the new snapshot, never a mix. Reload
// re-reads and validates the whole file; only the ai section of the result is adopted, the
// other sections keep their start-up values (changing them needs a restart, and the
// snapshot says which ones changed). A failed reload keeps the previous snapshot and
// reports the error through Status, which /readyz shows.
//
// Live starts no goroutine and installs no signal handler: the server wiring (P1-T21)
// calls Reload from its SIGHUP handler, and only when the configuration in use has
// ai.hot_reload true ([03] 3.3): with the flag off the server ignores the signal and never
// calls Reload. The mtime polling of ai.hot_reload_poll_seconds is not implemented yet
// (P3-T01); the key is reported as not yet supported at load time.

// Snapshot is one validated configuration, shared by every reader of the process.
type Snapshot struct {
	// Config is the effective configuration: the start-up one with the latest valid ai section.
	// READ-ONLY: Config, and every slice, map and pointer reachable from it, is shared between
	// goroutines and between snapshots. Modifying any of it is a data race and corrupts what
	// everybody else reads. Take a copy first (AIConfig.Provider and ProviderConfig.Clone
	// return deep copies).
	Config *Config
	// Warnings are the non-fatal observations of the load that produced the snapshot,
	// including the BYOK insecure-settings banner (keys under "ai.byok").
	Warnings []Warning
	// LoadedAt is when the snapshot was built.
	LoadedAt time.Time
	// Generation is 1 for the initial load and grows by one per successful reload.
	Generation uint64
	// AIChanged reports whether the ai section differs from the previous snapshot (always
	// true for the first one). Consumers rebuild their provider registry only then.
	AIChanged bool
	// RestartRequired names the top-level sections (YAML keys) whose value in the file
	// differs from the running one: hot reload does not apply them.
	RestartRequired []string
}

// ReloadStatus is the outcome of the latest (re)load, for /readyz.
type ReloadStatus struct {
	// OK is false when the latest reload failed; the previous snapshot is still served.
	OK bool
	// At is when the latest attempt finished.
	At time.Time
	// Err is the latest failure (an *Error listing every problem); nil when OK.
	Err error
	// Generation is the generation of the snapshot being served.
	Generation uint64
	// Reloads and Failures count the attempts after the initial load.
	Reloads, Failures uint64
}

// LiveOption configures NewLive.
type LiveOption func(*Live)

// WithClock replaces time.Now (tests).
func WithClock(now func() time.Time) LiveOption { return func(l *Live) { l.now = now } }

// Live is the atomic-snapshot holder. It is safe for concurrent use.
type Live struct {
	path  string
	env   []string
	flags Flags
	now   func() time.Time

	snap   atomic.Pointer[Snapshot]
	status atomic.Pointer[ReloadStatus]

	mu   sync.Mutex // serialises Reload; guards subs and the counters
	subs map[*subscriber]struct{}

	reloads, failures uint64
}

type subscriber struct{ ch chan *Snapshot }

// NewLive loads the configuration like LoadWithFlags and returns the holder. On failure it
// returns the error and the warnings collected so far, and no holder.
func NewLive(path string, env []string, flags Flags, opts ...LiveOption) (*Live, []Warning, error) {
	l := &Live{path: path, env: append([]string(nil), env...), flags: flags, now: time.Now, subs: map[*subscriber]struct{}{}}
	for _, o := range opts {
		o(l)
	}
	cfg, warns, err := LoadWithFlags(path, l.env, flags)
	if err != nil {
		return nil, warns, fmt.Errorf("load configuration: %w", err)
	}
	now := l.now()
	l.snap.Store(&Snapshot{Config: cfg, Warnings: warns, LoadedAt: now, Generation: 1, AIChanged: true})
	l.status.Store(&ReloadStatus{OK: true, At: now, Generation: 1})
	return l, warns, nil
}

// Current returns the snapshot being served; it is never nil.
func (l *Live) Current() *Snapshot { return l.snap.Load() }

// Config returns Current().Config.
func (l *Live) Config() *Config { return l.snap.Load().Config }

// Status returns the outcome of the latest (re)load.
func (l *Live) Status() ReloadStatus { return *l.status.Load() }

// Reload re-reads the file and the environment-derived settings, validates them and, on
// success, publishes a new snapshot and notifies the subscribers. On failure the previous
// snapshot stays in place, Status turns not-OK and the error is returned. Concurrent calls
// run one after the other. A context that is already done aborts without touching Status.
func (l *Live) Reload(ctx context.Context) (*Snapshot, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return nil, fmt.Errorf("reload configuration: %w", err)
	}

	prev := l.snap.Load()
	cfg, warns, err := LoadWithFlags(l.path, l.env, l.flags)
	now := l.now()
	if err != nil {
		l.failures++
		l.status.Store(&ReloadStatus{
			OK: false, At: now, Err: err, Generation: prev.Generation, Reloads: l.reloads, Failures: l.failures,
		})
		return nil, fmt.Errorf("reload configuration: %w", err)
	}

	merged := *prev.Config // shallow: the sections shared with the running config are immutable
	merged.AI = cfg.AI
	next := &Snapshot{
		Config:          &merged,
		Warnings:        warns,
		LoadedAt:        now,
		Generation:      prev.Generation + 1,
		AIChanged:       !reflect.DeepEqual(prev.Config.AI, cfg.AI), //aedes:allow-secret-compare change detection between two locally loaded configurations (API keys included); no remote party can time it
		RestartRequired: changedSections(prev.Config, cfg),
	}
	l.reloads++
	l.snap.Store(next)
	l.status.Store(&ReloadStatus{OK: true, At: now, Generation: next.Generation, Reloads: l.reloads, Failures: l.failures})
	for s := range l.subs {
		select { // keep only the latest: a slow subscriber never blocks the reload
		case <-s.ch:
		default:
		}
		select {
		case s.ch <- next:
		default:
		}
	}
	return next, nil
}

// Subscribe returns a channel that receives the snapshot of each successful reload and a
// function that ends the subscription (it closes the channel; calling it twice is fine).
// The channel holds one value: a subscriber that falls behind sees only the latest snapshot.
// It does not replay the current snapshot: read Current for that.
func (l *Live) Subscribe() (<-chan *Snapshot, func()) {
	s := &subscriber{ch: make(chan *Snapshot, 1)}
	l.mu.Lock()
	l.subs[s] = struct{}{}
	l.mu.Unlock()
	return s.ch, func() {
		l.mu.Lock()
		defer l.mu.Unlock()
		if _, ok := l.subs[s]; ok {
			delete(l.subs, s)
			close(s.ch)
		}
	}
}

// changedSections lists the top-level sections other than ai that differ between a and b.
func changedSections(a, b *Config) []string {
	var out []string
	ta, va, vb := reflect.TypeOf(*a), reflect.ValueOf(*a), reflect.ValueOf(*b)
	for i := range ta.NumField() {
		name := yamlName(ta.Field(i))
		if name == "" || name == "ai" {
			continue
		}
		if !reflect.DeepEqual(va.Field(i).Interface(), vb.Field(i).Interface()) {
			out = append(out, name)
		}
	}
	return out
}
