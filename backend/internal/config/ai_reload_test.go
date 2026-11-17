package config

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// reloadFixture is a config file the test rewrites, and the env that goes with it.
type reloadFixture struct {
	path string
	env  []string
	tick atomic.Int64
}

func newReloadFixture(t *testing.T, body string) *reloadFixture {
	t.Helper()
	f := &reloadFixture{path: filepath.Join(t.TempDir(), "config.yaml"), env: []string{secretEnv(t)}}
	f.write(t, body)
	return f
}

// write replaces the file atomically (write + rename), like a config-management tool would.
func (f *reloadFixture) write(t testing.TB, body string) {
	t.Helper()
	tmp := f.path + ".tmp"
	if err := os.WriteFile(tmp, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(tmp, f.path); err != nil {
		t.Fatal(err)
	}
}

// clock returns a deterministic clock: one second per call.
func (f *reloadFixture) clock() func() time.Time {
	base := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	return func() time.Time { return base.Add(time.Duration(f.tick.Add(1)) * time.Second) }
}

func (f *reloadFixture) live(t *testing.T) *Live {
	t.Helper()
	l, _, err := NewLive(f.path, f.env, Flags{}, WithClock(f.clock()))
	if err != nil {
		t.Fatal(err)
	}
	return l
}

func aiReloadYAML(model string, extraProviders string, extra string) string {
	return fmt.Sprintf(`server:
  listen: ":3000"
ai:
  enabled: true
  default_provider: a
  max_context_messages: 11
%s  providers:
    - {id: a, base_url: "http://127.0.0.1:11434/v1", default_model: %s}
%s`, extra, model, extraProviders)
}

func TestAIReloadSwapsTheSnapshotAndKeepsTheOldOneIntact(t *testing.T) {
	f := newReloadFixture(t, aiReloadYAML("m1", "", ""))
	l := f.live(t)
	first := l.Current()
	if first.Generation != 1 || !first.AIChanged || len(first.Config.AI.Providers) != 1 {
		t.Fatalf("initial snapshot: %+v", first)
	}
	st := l.Status()
	if !st.OK || st.Err != nil || st.Generation != 1 || st.At.IsZero() {
		t.Fatalf("initial status: %+v", st)
	}

	f.write(t, aiReloadYAML("m2", "    - {id: b, base_url: \"https://b.example.com/v1\", default_model: n1}\n", ""))
	next, err := l.Reload(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if l.Current() != next || next.Generation != 2 || !next.AIChanged || len(next.Config.AI.Providers) != 2 || next.Config.AI.Providers[0].DefaultModel != "m2" {
		t.Fatalf("new snapshot: %+v", next.Config.AI)
	}
	// Whoever still holds the old snapshot sees exactly what it saw.
	if first.Generation != 1 || len(first.Config.AI.Providers) != 1 || first.Config.AI.Providers[0].DefaultModel != "m1" {
		t.Fatalf("the old snapshot changed under its reader: %+v", first.Config.AI)
	}
	if st := l.Status(); !st.OK || st.Generation != 2 || st.Reloads != 1 || st.Failures != 0 {
		t.Fatalf("status after reload: %+v", st)
	}
}

func TestAIReloadFailureKeepsThePreviousSnapshot(t *testing.T) {
	f := newReloadFixture(t, aiReloadYAML("m1", "", ""))
	l := f.live(t)
	before := l.Current()
	okAt := l.Status().At

	bad := map[string]string{
		"duplicate provider id (V1)": aiReloadYAML("m1", "    - {id: a, base_url: \"https://b.example.com/v1\", default_model: n}\n", ""),
		"unknown key":                aiReloadYAML("m1", "", "  nonsense: 1\n"),
		"unreadable YAML":            "ai: [unterminated\n",
		"range violation (V9)":       aiReloadYAML("m1", "", "  request_timeout_seconds: 9999\n"),
		"unknown default (V3)":       strings.Replace(aiReloadYAML("m1", "", ""), "default_provider: a", "default_provider: nope", 1),
	}
	for name, body := range bad {
		t.Run(name, func(t *testing.T) {
			f.write(t, body)
			got, err := l.Reload(context.Background())
			if err == nil || got != nil {
				t.Fatalf("reload of an invalid file succeeded: %v", err)
			}
			if l.Current() != before {
				t.Fatal("a failed reload replaced the snapshot")
			}
			st := l.Status()
			if st.OK || st.Err == nil || st.Generation != 1 || !st.At.After(okAt) || st.Failures == 0 {
				t.Fatalf("status after a failed reload: %+v", st)
			}
			var cerr *Error
			if !errors.As(err, &cerr) && name != "unreadable YAML" {
				t.Errorf("the error does not expose the config problems: %v", err)
			}
		})
	}

	// A good file brings the status back to OK, on the next generation.
	f.write(t, aiReloadYAML("m9", "", ""))
	next, err := l.Reload(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	st := l.Status()
	if !st.OK || st.Err != nil || st.Generation != 2 || next.Generation != 2 || st.Failures != uint64(len(bad)) || st.Reloads != 1 {
		t.Fatalf("recovery status: %+v", st)
	}
}

func TestAIReloadFailureNeverLeaksSecrets(t *testing.T) {
	f := newReloadFixture(t, aiReloadYAML("m1", "", ""))
	l := f.live(t)
	f.write(t, fmt.Sprintf(`ai:
  enabled: true
  default_provider: a
  providers:
    - {id: a, base_url: "https://u:%[1]s@h.example.com/v1?t=%[1]s", api_key: "%[1]s", api_key_file: /x, default_model: "", extra_headers: {Authorization: "%[1]s"}}
`, aiSentinel))
	_, err := l.Reload(context.Background())
	if err == nil {
		t.Fatal("expected a failure")
	}
	if strings.Contains(err.Error(), aiSentinel) || strings.Contains(l.Status().Err.Error(), aiSentinel) {
		t.Fatalf("the reload error leaks a secret: %v", err)
	}
}

func TestAIReloadAppliesOnlyTheAISection(t *testing.T) {
	f := newReloadFixture(t, aiReloadYAML("m1", "", ""))
	l := f.live(t)
	f.write(t, strings.Replace(aiReloadYAML("m2", "", ""), `listen: ":3000"`, `listen: ":4000"`, 1))
	next, err := l.Reload(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if next.Config.Server.Listen != ":3000" {
		t.Errorf("a non-AI section changed on reload: %q", next.Config.Server.Listen)
	}
	if next.Config.AI.Providers[0].DefaultModel != "m2" {
		t.Error("the AI section was not applied")
	}
	if len(next.RestartRequired) != 1 || next.RestartRequired[0] != "server" {
		t.Errorf("RestartRequired = %v", next.RestartRequired)
	}
	// An invalid non-AI value still fails the reload as a whole (the file is validated entirely).
	f.write(t, strings.Replace(aiReloadYAML("m2", "", ""), `listen: ":3000"`, `listen: "no-port"`, 1))
	if _, err := l.Reload(context.Background()); err == nil || l.Status().OK {
		t.Fatalf("invalid non-AI section accepted: %v", err)
	}
}

func TestAIReloadReportsAIChangedOnlyWhenItChanged(t *testing.T) {
	f := newReloadFixture(t, aiReloadYAML("m1", "", ""))
	l := f.live(t)
	same, err := l.Reload(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if same.AIChanged || same.Generation != 2 || len(same.RestartRequired) != 0 {
		t.Fatalf("an identical file reported a change: %+v", same)
	}
	f.write(t, aiReloadYAML("m2", "", ""))
	changed, _ := l.Reload(context.Background())
	if !changed.AIChanged {
		t.Fatal("a changed model was not reported")
	}
}

func TestAIReloadExposesTheBYOKBannerAndForcesLogContentOff(t *testing.T) {
	f := newReloadFixture(t, aiReloadYAML("m1", "", ""))
	l := f.live(t)
	f.write(t, aiReloadYAML("m1", "", "  log_content: true\n  byok: {allow_http: true, deny_private_networks: false}\n"))
	next, err := l.Reload(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if next.Config.AI.LogContent {
		t.Error("log_content survived a reload without AEDES_DEV=1 (V13)")
	}
	for _, key := range []string{"ai.byok.allow_http", "ai.byok.deny_private_networks", "ai.log_content"} {
		if !hasWarning(next.Warnings, LevelWarn, key, "") {
			t.Errorf("no %s warning in the snapshot (V13/V14): %v", key, next.Warnings)
		}
	}
}

func TestAIReloadPicksUpARotatedKeyFile(t *testing.T) {
	dir := t.TempDir()
	keyFile := filepath.Join(dir, "key")
	if err := os.WriteFile(keyFile, []byte("sk-old-"+randHex(t, 4)), 0o600); err != nil {
		t.Fatal(err)
	}
	body := fmt.Sprintf("ai:\n  enabled: false\n  providers:\n    - {id: a, base_url: \"https://x.example.com/v1\", default_model: m, api_key_file: %s}\n", keyFile)
	f := newReloadFixture(t, body)
	l := f.live(t)
	if !strings.HasPrefix(l.Config().AI.Providers[0].APIKey.Reveal(), "sk-old-") {
		t.Fatal("initial key not loaded")
	}
	rotated := "sk-new-" + randHex(t, 4)
	if err := os.WriteFile(keyFile, []byte(rotated+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	next, err := l.Reload(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if next.Config.AI.Providers[0].APIKey.Reveal() != rotated || !next.AIChanged {
		t.Fatal("the rotated key was not picked up")
	}
}

func TestAIReloadNewLiveFailureReturnsTheErrorAndNoHolder(t *testing.T) {
	f := newReloadFixture(t, aiReloadYAML("m1", "", "  bogus: 1\n"))
	l, warns, err := NewLive(f.path, f.env, Flags{})
	if l != nil || err == nil {
		t.Fatalf("holder=%v err=%v", l, err)
	}
	var cerr *Error
	if !errors.As(err, &cerr) || !strings.Contains(err.Error(), "ai.bogus: unknown key") {
		t.Fatalf("%v", err)
	}
	if len(warns) == 0 {
		t.Error("the warnings collected before the failure must still be returned")
	}
}

func TestAIReloadCanceledContextDoesNotTouchTheStatus(t *testing.T) {
	f := newReloadFixture(t, aiReloadYAML("m1", "", ""))
	l := f.live(t)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	before := l.Status()
	if _, err := l.Reload(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("%v", err)
	}
	if after := l.Status(); after != before {
		t.Fatalf("status changed: %+v -> %+v", before, after)
	}
}

func TestAIReloadSubscribers(t *testing.T) {
	f := newReloadFixture(t, aiReloadYAML("m1", "", ""))
	l := f.live(t)
	ch1, cancel1 := l.Subscribe()
	ch2, cancel2 := l.Subscribe()
	defer cancel2()

	recv := func(ch <-chan *Snapshot) *Snapshot {
		t.Helper()
		select {
		case s := <-ch:
			return s
		case <-time.After(time.Second):
			t.Fatal("no snapshot delivered")
			return nil
		}
	}
	empty := func(ch <-chan *Snapshot) bool {
		select {
		case <-ch:
			return false
		default:
			return true
		}
	}

	f.write(t, aiReloadYAML("m2", "", ""))
	if _, err := l.Reload(context.Background()); err != nil {
		t.Fatal(err)
	}
	if s := recv(ch1); s.Generation != 2 || s != l.Current() {
		t.Fatalf("subscriber 1 got %+v", s)
	}
	if s := recv(ch2); s.Generation != 2 {
		t.Fatalf("subscriber 2 got %+v", s)
	}

	// A failed reload notifies nobody.
	f.write(t, "ai: [")
	if _, err := l.Reload(context.Background()); err == nil {
		t.Fatal("expected a failure")
	}
	if !empty(ch1) || !empty(ch2) {
		t.Fatal("a failed reload was published")
	}

	// A subscriber that does not read keeps only the latest snapshot and never blocks the reload.
	for i := range 3 {
		f.write(t, aiReloadYAML(fmt.Sprintf("m%d", 10+i), "", ""))
		if _, err := l.Reload(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	if s := recv(ch2); s.Generation != 5 || s.Config.AI.Providers[0].DefaultModel != "m12" {
		t.Fatalf("a lagging subscriber must see the latest snapshot, got generation %d", s.Generation)
	}
	if !empty(ch2) {
		t.Fatal("more than one value buffered")
	}

	// Cancelling closes the channel, is idempotent, and the holder keeps working.
	cancel1()
	cancel1()
	f.write(t, aiReloadYAML("m20", "", ""))
	if _, err := l.Reload(context.Background()); err != nil {
		t.Fatal(err)
	}
	for v := range ch1 { // closed: it may still hold the value buffered before the cancel, nothing newer
		if v.Generation > 5 {
			t.Fatalf("a cancelled subscription received generation %d", v.Generation)
		}
	}
	if s := recv(ch2); s.Generation != 6 {
		t.Fatalf("subscriber 2 got generation %d", s.Generation)
	}
}

func TestAIReloadSerialisesConcurrentReloads(t *testing.T) {
	f := newReloadFixture(t, aiReloadYAML("m1", "", ""))
	l := f.live(t)
	const n = 16
	gens := make([]uint64, n)
	var wg sync.WaitGroup
	for i := range n {
		wg.Add(1)
		go func() {
			defer wg.Done()
			s, err := l.Reload(context.Background())
			if err != nil {
				t.Error(err)
				return
			}
			gens[i] = s.Generation
		}()
	}
	wg.Wait()
	seen := map[uint64]bool{}
	for _, g := range gens {
		if g < 2 || g > n+1 || seen[g] {
			t.Fatalf("generations are not unique and contiguous: %v", gens)
		}
		seen[g] = true
	}
	if st := l.Status(); st.Generation != n+1 || st.Reloads != n || l.Current().Generation != n+1 {
		t.Fatalf("%+v", st)
	}
}

// A reader that polls Current while a writer reloads between consistent variants (and a broken
// one) must always see a whole snapshot: one variant's values, never a mix, and generations
// that never go backwards. Run with -race -count=10.
func TestAIReloadConcurrentReadersNeverSeeAPartialSnapshot(t *testing.T) {
	variantA := aiReloadYAML("model-a", "", "")
	variantB := strings.Replace(aiReloadYAML("model-b", "    - {id: b, base_url: \"https://b.example.com/v1\", default_model: model-b}\n", ""),
		"max_context_messages: 11", "max_context_messages: 22", 1)
	variantB = strings.Replace(variantB, "default_provider: a", "default_provider: b", 1)
	broken := "ai: [\n"
	f := newReloadFixture(t, variantA)
	l := f.live(t)

	consistent := func(s *Snapshot) error {
		a := s.Config.AI
		switch a.MaxContextMessages {
		case 11:
			if a.DefaultProvider != "a" || len(a.Providers) != 1 || a.Providers[0].DefaultModel != "model-a" {
				return fmt.Errorf("variant A torn: %+v", a)
			}
		case 22:
			if a.DefaultProvider != "b" || len(a.Providers) != 2 || a.Providers[1].DefaultModel != "model-b" {
				return fmt.Errorf("variant B torn: %+v", a)
			}
		default:
			return fmt.Errorf("unknown variant: %+v", a)
		}
		if _, ok := a.Provider(a.DefaultProvider); !ok {
			return fmt.Errorf("default provider %q not in the snapshot", a.DefaultProvider)
		}
		return nil
	}

	ctx, stop := context.WithCancel(context.Background())
	var wg sync.WaitGroup
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			var last uint64
			for ctx.Err() == nil {
				s := l.Current()
				if err := consistent(s); err != nil {
					t.Error(err)
					return
				}
				if s.Generation < last {
					t.Errorf("generation went backwards: %d after %d", s.Generation, last)
					return
				}
				last = s.Generation
				if st := l.Status(); st.Generation > l.Current().Generation+1 && st.OK {
					t.Errorf("status ahead of the snapshot: %+v", st)
					return
				}
				runtime.Gosched()
			}
		}()
	}
	for i := range 40 {
		switch i % 3 {
		case 0:
			f.write(t, variantB)
		case 1:
			f.write(t, broken)
		default:
			f.write(t, variantA)
		}
		_, _ = l.Reload(context.Background()) // the broken one fails by design
	}
	stop()
	done := make(chan struct{})
	go func() { wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("the reader goroutines did not stop")
	}
}

func TestAIReloadStartsNoGoroutines(t *testing.T) {
	before := runtime.NumGoroutine()
	f := newReloadFixture(t, aiReloadYAML("m1", "", ""))
	l := f.live(t)
	ch, cancel := l.Subscribe()
	for i := range 3 {
		f.write(t, aiReloadYAML(fmt.Sprintf("m%d", i+2), "", ""))
		if _, err := l.Reload(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	<-ch
	cancel()
	for range 50 {
		if runtime.NumGoroutine() <= before {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("goroutines: %d before, %d after: the reload machinery leaked one", before, runtime.NumGoroutine())
}
