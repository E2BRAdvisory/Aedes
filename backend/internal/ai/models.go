package ai

import (
	"context"
	"errors"
	"log/slog"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// Models cache ([03] §3.8).
//
// A server provider with a static `models` list answers from it and never reaches the
// upstream. A provider without one is discovered through GET {base_url}/models and cached
// per provider for modelsTTL. The cache lives inside the openAIProvider, so a hot reload
// (which builds new providers) starts from an empty cache: nothing of an old base_url is
// served for a new one. BYOK listings never touch this cache: a BYOK caller talks to its
// own Client and nothing here is keyed on, or retains, a user key.
//
// Concurrency: one upstream fetch per provider at a time (single-flight). The fetch runs on
// a goroutine owned by the cache (cancelled and awaited by close), not on the first caller's
// context, so a caller that gives up never fails the others waiting on the same fetch.

const (
	// modelsTTL is how long a discovered list is fresh.
	modelsTTL = 5 * time.Minute
	// modelsStaleMax is how old a list may be to be served (stale:true) when a refresh fails.
	modelsStaleMax = 30 * time.Minute
	// modelsNegativeTTL is how long a failed refresh is remembered, so a dead upstream is not
	// hammered by every request.
	modelsNegativeTTL = 10 * time.Second
	// modelsForceMinInterval bounds forced refreshes (unknown model names): a client naming
	// random models cannot make more than one upstream call per interval.
	modelsForceMinInterval = 10 * time.Second
	// modelsFetchTimeout bounds one detached fetch on top of the client's own timeouts.
	modelsFetchTimeout = time.Minute

	// ModelsMaxEntries and ModelIDMaxLen are the caps of [03] §3.8.
	ModelsMaxEntries = 2000
	ModelIDMaxLen    = 256
	modelOwnerMaxLen = 128
	// modelsMaxResponseBytes caps the /models body ([03] §3.8).
	modelsMaxResponseBytes int64 = 2 << 20

	// ModelsSourceStatic and ModelsSourceUpstream are the `source` values of the models answer.
	ModelsSourceStatic   = "static"
	ModelsSourceUpstream = "upstream"
)

// ModelList is the answer to a models query: GET /api/v1/ai/providers/{id}/models carries
// {models, source, cached_at, stale}.
type ModelList struct {
	Models []Model
	// Source is ModelsSourceStatic or ModelsSourceUpstream.
	Source string
	// CachedAt is when the list was fetched; zero for a static list.
	CachedAt time.Time
	// Stale is true when the refresh failed and an older list (<= 30 min) is served.
	Stale bool
}

// sanitizeModels validates what an upstream sent: ids that are empty, over-long, not UTF-8
// or carrying control or space characters are dropped (never truncated: a cut id would name
// a model that does not exist); the rest is deduplicated, sorted by id and capped.
func sanitizeModels(in []Model) []Model {
	seen := make(map[string]struct{}, len(in))
	out := make([]Model, 0, min(len(in), ModelsMaxEntries))
	for _, m := range in {
		if !validModelID(m.ID) {
			continue
		}
		if _, dup := seen[m.ID]; dup {
			continue
		}
		seen[m.ID] = struct{}{}
		out = append(out, Model{ID: m.ID, OwnedBy: cleanOwner(m.OwnedBy)})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	if len(out) > ModelsMaxEntries {
		out = out[:ModelsMaxEntries]
	}
	return out
}

func validModelID(id string) bool {
	if id == "" || len(id) > ModelIDMaxLen || !utf8.ValidString(id) {
		return false
	}
	return !strings.ContainsFunc(id, func(r rune) bool {
		return unicode.IsControl(r) || unicode.IsSpace(r) || unicode.Is(unicode.Cf, r) || r == utf8.RuneError
	})
}

func cleanOwner(s string) string {
	if !utf8.ValidString(s) {
		return ""
	}
	s = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) {
			return -1
		}
		return r
	}, s)
	if len(s) > modelOwnerMaxLen {
		s = strings.ToValidUTF8(s[:modelOwnerMaxLen], "")
	}
	return s
}

type modelEntry struct {
	models []Model
	at     time.Time
}

type modelFlight struct {
	done chan struct{}
	err  error // valid after done is closed
}

// modelCache is the discovery cache of one provider.
type modelCache struct {
	fetch func(ctx context.Context) ([]Model, error)
	log   *slog.Logger
	id    string
	now   func() time.Time
	// events counts every lookup (hit, miss, stale, error); nil counts nothing. Set before the first use.
	events EventMetrics

	ctx    context.Context
	cancel context.CancelFunc
	wg     sync.WaitGroup

	mu       sync.Mutex
	closed   bool
	entry    *modelEntry
	negUntil time.Time
	negErr   error
	flight   *modelFlight
}

func newModelCache(fetch func(context.Context) ([]Model, error), now func() time.Time, log *slog.Logger, id string) *modelCache {
	if now == nil {
		now = time.Now
	}
	c := &modelCache{fetch: fetch, now: now, log: log, id: id}
	c.ctx, c.cancel = context.WithCancel(context.Background())
	return c
}

// close stops the fetch in flight and waits for its goroutine. Idempotent.
func (c *modelCache) close() {
	c.mu.Lock()
	c.closed = true
	c.mu.Unlock()
	c.cancel()
	c.wg.Wait()
}

var errModelsClosed = errors.New("ai: models cache closed")

// list returns the models, from the cache when fresh. With force it refreshes even a fresh
// entry, unless the entry is younger than modelsForceMinInterval.
func (c *modelCache) list(ctx context.Context, force bool) (ModelList, error) {
	l, res, err := c.lookup(ctx, force)
	if c.events != nil && res != "" {
		c.events.AIModelsCache(res)
	}
	return l, err
}

// staleResult is the cache result of a staleOr outcome.
func staleResult(err error) string {
	if err == nil {
		return CacheStale
	}
	return CacheError
}

// lookup is list with the result to count: hit (a fresh entry), miss (the caller had a fetch to wait for and it
// succeeded), stale (the last list served after a failure) or error; "" when nothing is to be counted (the caller
// went away, the cache is closed).
func (c *modelCache) lookup(ctx context.Context, force bool) (ModelList, string, error) {
	{
		c.mu.Lock()
		now := c.now()
		e := c.entry
		if e != nil {
			age := now.Sub(e.at)
			if age < 0 {
				age = 0
			}
			if (!force && age < modelsTTL) || (force && age < modelsForceMinInterval) {
				l := entryList(e, false)
				c.mu.Unlock()
				return l, CacheHit, nil
			}
		}
		if c.negErr != nil && now.Before(c.negUntil) {
			l, err := c.staleOr(now, c.negErr)
			c.mu.Unlock()
			return l, staleResult(err), err
		}
		if c.closed {
			c.mu.Unlock()
			return ModelList{}, "", errModelsClosed
		}
		f := c.flight
		if f == nil {
			f = &modelFlight{done: make(chan struct{})}
			c.flight = f
			c.wg.Add(1)
			go c.run(c.ctx, f) //nolint:contextcheck // detached on purpose: the fetch is shared and owned by the cache, not by the first caller
		}
		c.mu.Unlock()

		select {
		case <-f.done:
		case <-ctx.Done():
			return ModelList{}, "", ctx.Err()
		}
		c.mu.Lock()
		now = c.now()
		if f.err == nil && c.entry != nil {
			l := entryList(c.entry, false)
			c.mu.Unlock()
			return l, CacheMiss, nil
		}
		err := f.err
		if err == nil {
			err = errModelsClosed
		}
		l, err := c.staleOr(now, err)
		c.mu.Unlock()
		res := staleResult(err)
		if errors.Is(err, errModelsClosed) { // shutting down: not a verdict of the upstream
			res = ""
		}
		return l, res, err
	}
}

// staleOr serves the cached entry as stale when it is young enough, else returns err.
// Callers hold c.mu.
func (c *modelCache) staleOr(now time.Time, err error) (ModelList, error) {
	if c.entry != nil && now.Sub(c.entry.at) <= modelsStaleMax {
		return entryList(c.entry, true), nil
	}
	return ModelList{}, err
}

func entryList(e *modelEntry, stale bool) ModelList {
	return ModelList{Models: slices.Clone(e.models), Source: ModelsSourceUpstream, CachedAt: e.at, Stale: stale}
}

func (c *modelCache) run(base context.Context, f *modelFlight) {
	defer c.wg.Done()
	ctx, cancel := context.WithTimeout(base, modelsFetchTimeout)
	defer cancel()
	models, err := c.safeFetch(ctx)
	c.mu.Lock()
	defer c.mu.Unlock()
	defer close(f.done)
	defer func() { c.flight = nil }()
	now := c.now()
	switch {
	case err == nil:
		c.entry = &modelEntry{models: sanitizeModels(models), at: now}
		c.negErr, c.negUntil = nil, time.Time{}
	case c.ctx.Err() != nil:
		// shutting down: not an upstream verdict, do not remember it
	default:
		c.negErr, c.negUntil = err, now.Add(modelsNegativeTTL)
	}
	f.err = err
}

// errModelsPanic is what waiters get when the fetch panicked.
var errModelsPanic = errors.New("ai: models fetch failed unexpectedly")

// safeFetch runs the fetch and turns a panic into an error. The panic value is not logged:
// it could carry upstream data.
func (c *modelCache) safeFetch(ctx context.Context) (models []Model, err error) {
	defer func() {
		if recover() != nil {
			if c.log != nil {
				c.log.Error("ai: models fetch panicked", "provider", c.id)
			}
			models, err = nil, errModelsPanic
		}
	}()
	return c.fetch(ctx)
}

// modelListHas reports whether the discovered list holds model.
func modelListHas(l ModelList, model string) bool {
	return slices.ContainsFunc(l.Models, func(m Model) bool { return m.ID == model })
}

// ModelList returns the models of the provider: the static list, or the discovered one.
func (p *openAIProvider) ModelList(ctx context.Context) (ModelList, error) {
	if err := p.need(CapModels); err != nil {
		return ModelList{}, err
	}
	if len(p.models) > 0 {
		ms := make([]Model, len(p.models))
		for i, id := range p.models {
			ms[i] = Model{ID: id}
		}
		return ModelList{Models: ms, Source: ModelsSourceStatic}, nil
	}
	return p.mc.list(ctx, false)
}

// modelAllowed is the allowlist check for a provider in discovery (no static list, no
// allow_any_model): the default model passes, a discovered one passes, an unknown name
// triggers one forced refresh, then ai.model_not_allowed. An upstream failure with no
// usable stale list is returned as the upstream error.
func (p *openAIProvider) modelAllowed(ctx context.Context, model string) error {
	if len(p.models) > 0 || p.anyModel || model == p.info.DefaultModel {
		return nil
	}
	if !p.caps[CapModels] {
		// Discovery needs GET /models: without the capability the allowlist cannot be known.
		return protocol.NewError(protocol.CodeAICapabilityDisabled, "model", "model discovery needs the models capability")
	}
	l, err := p.mc.list(ctx, false)
	if err != nil {
		return err
	}
	if modelListHas(l, model) {
		return nil
	}
	l, err = p.mc.list(ctx, true)
	if err != nil {
		return err
	}
	if modelListHas(l, model) {
		return nil
	}
	return protocol.NewError(protocol.CodeAIModelNotAllowed, "model", "model not allowed")
}
