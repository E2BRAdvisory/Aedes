package ai

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/ai/aitest"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

type t04aiClock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *t04aiClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *t04aiClock) Advance(d time.Duration) {
	c.mu.Lock()
	c.t = c.t.Add(d)
	c.mu.Unlock()
}

func t04aiRegistry(t *testing.T, srvURL string, mut ...func(*config.AIConfig)) (*Registry, *t04aiClock) {
	t.Helper()
	clk := &t04aiClock{t: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)}
	cfg := config.AIConfig{
		Enabled: true, DefaultProvider: "disc", RequestTimeoutSeconds: 5, MaxStreamSeconds: 10,
		Capabilities: config.AICapabilities{Chat: config.ChatCapability{CapabilityBase: config.CapabilityBase{Enabled: true}}},
		Providers: []config.ProviderConfig{
			{ID: "disc", BaseURL: srvURL, DefaultModel: "dflt", Capabilities: []string{"chat", "models"}},
			{ID: "stat", BaseURL: srvURL, DefaultModel: "s1", Models: []string{"s1", "s2"}, Capabilities: []string{"chat", "models"}},
		},
	}
	for _, m := range mut {
		m(&cfg)
	}
	r := NewRegistry(WithModelsClock(clk.Now), WithRetryClock(newT02aiClock(), func() float64 { return 0 }))
	if err := r.Reload(cfg); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(r.Close)
	return r, clk
}

func t04aiIDs(l ModelList) string {
	ids := make([]string, len(l.Models))
	for i, m := range l.Models {
		ids[i] = m.ID
	}
	return strings.Join(ids, ",")
}

func TestModelsStaticNeverCallsUpstream(t *testing.T) {
	srv := aitest.New(t)
	r, _ := t04aiRegistry(t, srv.URL)
	l, err := NewGateway(r).ModelList(context.Background(), "stat")
	if err != nil || l.Source != ModelsSourceStatic || t04aiIDs(l) != "s1,s2" || l.Stale || !l.CachedAt.IsZero() {
		t.Fatalf("list = %+v, %v", l, err)
	}
	if n := srv.Count(aitest.Models); n != 0 {
		t.Fatalf("upstream called %d times", n)
	}
}

func TestModelsTTLAndStaleOnError(t *testing.T) {
	srv := aitest.New(t, aitest.WithModels("b", "a", "b"))
	r, clk := t04aiRegistry(t, srv.URL)
	g := NewGateway(r)
	ctx := context.Background()
	l, err := g.ModelList(ctx, "disc")
	if err != nil || t04aiIDs(l) != "a,b" || l.Source != ModelsSourceUpstream || l.Stale {
		t.Fatalf("first = %+v, %v", l, err)
	}
	clk.Advance(modelsTTL - time.Second)
	if _, err := g.ModelList(ctx, "disc"); err != nil || srv.Count(aitest.Models) != 1 {
		t.Fatalf("within TTL: err=%v calls=%d", err, srv.Count(aitest.Models))
	}
	clk.Advance(2 * time.Second)
	srv.Script(aitest.Models, aitest.Status(500, "boom"), aitest.Status(500, "boom"), aitest.Status(500, "boom"), aitest.Status(500, "boom"))
	l, err = g.ModelList(ctx, "disc")
	if err != nil || !l.Stale || t04aiIDs(l) != "a,b" {
		t.Fatalf("stale = %+v, %v", l, err)
	}
	// the failure is remembered briefly: no new upstream call
	calls := srv.Count(aitest.Models)
	if _, err := g.ModelList(ctx, "disc"); err != nil || srv.Count(aitest.Models) != calls {
		t.Fatalf("negative cache: err=%v calls %d -> %d", err, calls, srv.Count(aitest.Models))
	}
	// beyond 30 minutes the stale value is not served any more
	clk.Advance(modelsStaleMax + time.Minute)
	if _, err := g.ModelList(ctx, "disc"); err == nil {
		t.Fatal("served a list older than 30 min")
	}
	// recovery
	srv.Script(aitest.Models)
	clk.Advance(modelsNegativeTTL + time.Second)
	if l, err := g.ModelList(ctx, "disc"); err != nil || l.Stale {
		t.Fatalf("recovery = %+v, %v", l, err)
	}
}

func TestModelsSingleFlight100(t *testing.T) {
	srv := aitest.New(t)
	srv.Script(aitest.Models, aitest.Delayed(150*time.Millisecond, aitest.OK()))
	r, _ := t04aiRegistry(t, srv.URL)
	g := NewGateway(r)
	var wg sync.WaitGroup
	var bad atomic.Int32
	for i := 0; i < 100; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if l, err := g.ModelList(context.Background(), "disc"); err != nil || len(l.Models) == 0 {
				bad.Add(1)
			}
		}()
	}
	wg.Wait()
	if bad.Load() != 0 || srv.Count(aitest.Models) != 1 {
		t.Fatalf("bad=%d upstream calls=%d", bad.Load(), srv.Count(aitest.Models))
	}
}

func TestModelsFirstCallerCancelDoesNotFailOthers(t *testing.T) {
	srv := aitest.New(t)
	srv.Script(aitest.Models, aitest.Delayed(200*time.Millisecond, aitest.OK()))
	r, _ := t04aiRegistry(t, srv.URL)
	g := NewGateway(r)
	ctx1, cancel1 := context.WithCancel(context.Background())
	first := make(chan error, 1)
	go func() { _, err := g.ModelList(ctx1, "disc"); first <- err }()
	time.Sleep(30 * time.Millisecond)
	second := make(chan error, 1)
	go func() { _, err := g.ModelList(context.Background(), "disc"); second <- err }()
	time.Sleep(30 * time.Millisecond)
	cancel1()
	if err := <-first; !errors.Is(err, context.Canceled) {
		t.Fatalf("first = %v", err)
	}
	if err := <-second; err != nil {
		t.Fatalf("second failed: %v", err)
	}
	if srv.Count(aitest.Models) != 1 {
		t.Fatalf("upstream calls = %d", srv.Count(aitest.Models))
	}
}

func TestModelsAllowlistForcedRefresh(t *testing.T) {
	srv := aitest.New(t, aitest.WithModels("m1"))
	r, clk := t04aiRegistry(t, srv.URL)
	ctx := context.Background()
	if _, m, err := r.ResolveContext(ctx, CapChat, "disc", "m1"); err != nil || m != "m1" {
		t.Fatalf("discovered model: %q %v", m, err)
	}
	if _, _, err := r.ResolveContext(ctx, CapChat, "disc", "dflt"); err != nil {
		t.Fatalf("default model: %v", err)
	}
	// unknown: one forced refresh, then not allowed; throttled afterwards
	clk.Advance(modelsForceMinInterval + time.Second)
	before := srv.Count(aitest.Models)
	_, _, err := r.ResolveContext(ctx, CapChat, "disc", "zzz")
	if protocol.CodeOf(err) != protocol.CodeAIModelNotAllowed {
		t.Fatalf("err = %v", err)
	}
	if got := srv.Count(aitest.Models) - before; got != 1 {
		t.Fatalf("forced refresh calls = %d, want 1", got)
	}
	for i := 0; i < 5; i++ {
		_, _, _ = r.ResolveContext(ctx, CapChat, "disc", fmt.Sprintf("x%d", i))
	}
	if got := srv.Count(aitest.Models) - before; got != 1 {
		t.Fatalf("throttle: calls = %d, want 1", got)
	}
	// a model that appears upstream is accepted after the forced refresh
	srv.Script(aitest.Models, aitest.Status(200, `{"data":[{"id":"m1"},{"id":"new"}]}`))
	clk.Advance(modelsForceMinInterval + time.Second)
	if _, _, err := r.ResolveContext(ctx, CapChat, "disc", "new"); err != nil {
		t.Fatalf("new model: %v", err)
	}
	// allow_any_model skips discovery
	r2, _ := t04aiRegistry(t, srv.URL, func(c *config.AIConfig) { c.Providers[0].AllowAnyModel = true })
	n := srv.Count(aitest.Models)
	if _, _, err := r2.ResolveContext(ctx, CapChat, "disc", "anything"); err != nil || srv.Count(aitest.Models) != n {
		t.Fatalf("allow_any_model: %v calls %d -> %d", err, n, srv.Count(aitest.Models))
	}
}

func TestModelsInvalidatedOnReload(t *testing.T) {
	a := aitest.New(t, aitest.WithModels("old-model"))
	b := aitest.New(t, aitest.WithModels("new-model"))
	r, _ := t04aiRegistry(t, a.URL)
	g := NewGateway(r)
	ctx := context.Background()
	if l, _ := g.ModelList(ctx, "disc"); t04aiIDs(l) != "old-model" {
		t.Fatalf("before = %s", t04aiIDs(l))
	}
	cfg := config.AIConfig{
		Enabled: true, DefaultProvider: "disc", RequestTimeoutSeconds: 5, MaxStreamSeconds: 10,
		Capabilities: config.AICapabilities{Chat: config.ChatCapability{CapabilityBase: config.CapabilityBase{Enabled: true}}},
		Providers:    []config.ProviderConfig{{ID: "disc", BaseURL: b.URL, DefaultModel: "dflt", Capabilities: []string{"chat", "models"}}},
	}
	if err := r.Reload(cfg); err != nil {
		t.Fatal(err)
	}
	if l, err := g.ModelList(ctx, "disc"); err != nil || t04aiIDs(l) != "new-model" {
		t.Fatalf("after reload = %v, %v", t04aiIDs(l), err)
	}
}

func TestModelsSanitizeCaps(t *testing.T) {
	var in []Model
	in = append(in, Model{ID: ""}, Model{ID: strings.Repeat("a", ModelIDMaxLen+1)}, Model{ID: "bad\nid"}, Model{ID: "has space"},
		Model{ID: "\xff\xfe"}, Model{ID: "ok", OwnedBy: "x\x00" + strings.Repeat("o", 500)}, Model{ID: "ok"},
		Model{ID: strings.Repeat("a", ModelIDMaxLen)})
	for i := 0; i < ModelsMaxEntries+50; i++ {
		in = append(in, Model{ID: fmt.Sprintf("m%05d", i)})
	}
	out := sanitizeModels(in)
	if len(out) != ModelsMaxEntries {
		t.Fatalf("len = %d", len(out))
	}
	for i, m := range out {
		if i > 0 && out[i-1].ID >= m.ID {
			t.Fatalf("not sorted/unique at %d: %q %q", i, out[i-1].ID, m.ID)
		}
		if !validModelID(m.ID) || len(m.OwnedBy) > modelOwnerMaxLen || strings.ContainsRune(m.OwnedBy, 0) {
			t.Fatalf("bad entry %+v", m)
		}
	}
}

func TestModelsBYOKNeverUsesSharedCache(t *testing.T) {
	// A BYOK caller owns its Client: the shared cache is only reachable through a server
	// provider, and a Client listing leaves it untouched.
	srv := aitest.New(t, aitest.WithModels("user-model"))
	r, _ := t04aiRegistry(t, srv.URL)
	c, _, _ := t02aiNewClient(t, srv)
	if _, err := c.Models(context.Background()); err != nil {
		t.Fatal(err)
	}
	p, _ := r.Get("disc")
	if p.(*openAIProvider).mc.entry != nil {
		t.Fatal("a direct client listing populated the shared cache")
	}
}

func TestModelsCloseStopsFetch(t *testing.T) {
	srv := aitest.New(t)
	srv.Script(aitest.Models, aitest.Hang())
	r, _ := t04aiRegistry(t, srv.URL)
	g := NewGateway(r)
	done := make(chan error, 1)
	go func() { _, err := g.ModelList(context.Background(), "disc"); done <- err }()
	if !srv.WaitIdle(0) {
		time.Sleep(100 * time.Millisecond)
	}
	r.Close()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("want an error after Close")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("waiter not released by Close")
	}
}

func TestModelsResponseCap(t *testing.T) {
	big := func(n int) string {
		var b strings.Builder
		b.WriteString(`{"data":[`)
		for b.Len() < n {
			fmt.Fprintf(&b, `{"id":"m%d","owned_by":"%s"},`, b.Len(), strings.Repeat("x", 100))
		}
		b.WriteString(`{"id":"last"}]}`)
		return b.String()
	}
	srv := aitest.New(t)
	c, _, _ := t02aiNewClient(t, srv)
	srv.Script(aitest.Models, aitest.Status(200, big(1500<<10)))
	if _, err := c.Models(context.Background()); err != nil {
		t.Fatalf("1.5 MiB rejected: %v", err)
	}
	srv.Script(aitest.Models, aitest.Status(200, big(2<<20+1024)))
	_, err := c.Models(context.Background())
	var ue *UpstreamError
	if !errors.As(err, &ue) || ue.Code != protocol.CodeAIUpstreamResponseTooLarge {
		t.Fatalf("over 2 MiB: %v", err)
	}
}

func TestModelsFormatCharsDropped(t *testing.T) {
	for _, id := range []string{"a\u202eb", "a\u200bb", "\ufeffa"} {
		if validModelID(id) {
			t.Errorf("%q accepted", id)
		}
	}
	if got := cleanOwner("o\u202ew\u200bn"); got != "own" {
		t.Errorf("owner = %q", got)
	}
}

func TestModelsDiscoveryNeedsModelsCapability(t *testing.T) {
	srv := aitest.New(t)
	r, _ := t04aiRegistry(t, srv.URL, func(c *config.AIConfig) { c.Providers[0].Capabilities = []string{"chat"} })
	_, _, err := r.ResolveContext(context.Background(), CapChat, "disc", "other")
	if protocol.CodeOf(err) != protocol.CodeAICapabilityDisabled || srv.Count(aitest.Models) != 0 {
		t.Fatalf("err=%v calls=%d", err, srv.Count(aitest.Models))
	}
}

func TestModelsFetchPanicReleasesWaiters(t *testing.T) {
	c := newModelCache(func(context.Context) ([]Model, error) { panic("secret upstream data") }, nil, nil, "p")
	t.Cleanup(c.close)
	done := make(chan error, 1)
	go func() { _, err := c.list(context.Background(), false); done <- err }()
	select {
	case err := <-done:
		if !errors.Is(err, errModelsPanic) || strings.Contains(err.Error(), "secret") {
			t.Fatalf("err = %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("waiter hung")
	}
}

func TestResolveOnlyForModels(t *testing.T) {
	files, _ := filepath.Glob("*.go")
	for _, f := range files {
		if strings.HasSuffix(f, "_test.go") {
			continue
		}
		b, err := os.ReadFile(f) // #nosec G304 -- package sources from a glob
		if err != nil {
			t.Fatal(err)
		}
		for i, line := range strings.Split(string(b), "\n") {
			if strings.HasPrefix(strings.TrimSpace(line), "//") {
				continue
			}
			if strings.Contains(line, "reg.Resolve(") || strings.Contains(line, "r.Resolve(") {
				if !strings.Contains(line, "CapModels") && !strings.Contains(line, "aedes:allow-resolve") {
					t.Errorf("%s:%d: Resolve skips the discovered-model allowlist: use ResolveContext", f, i+1)
				}
			}
		}
	}
}
