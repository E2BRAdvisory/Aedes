package api

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"go.yaml.in/yaml/v3"

	"github.com/E2BRAdvisory/aedes/backend/internal/ai"
	"github.com/E2BRAdvisory/aedes/backend/internal/ai/aitest"
	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// ai11Routes are the seven routes of the tag `ai` of [04].
var ai11Routes = []struct{ method, pattern, path string }{
	{http.MethodGet, AIProvidersPath, "/api/v1/ai/providers"},
	{http.MethodGet, AIModelsPath, "/api/v1/ai/providers/local/models"},
	{http.MethodPost, AIChatPath, "/api/v1/ai/chat/completions"},
	{http.MethodPost, AITestPath, "/api/v1/ai/test"},
	{http.MethodPost, AISummarizePath, "/api/v1/ai/summarize"},
	{http.MethodPost, AITranslatePath, "/api/v1/ai/translate"},
	{http.MethodPost, AITranscribePath, "/api/v1/ai/transcribe"},
}

// The routes mounted are exactly the operations of the tag `ai` in the embedded OpenAPI, and each one is
// secured by the RoomSession scheme.
func TestAIEndpointsMatchTheSpec(t *testing.T) {
	rt := NewRouter(Options{Guard: NewGuard(config.APIConfig{Enabled: true}, nil)})
	RegisterAI(rt, ai11Deps(t))
	var mounted []string
	for _, r := range rt.Routes() {
		if strings.HasPrefix(r.Pattern, "/api/v1/ai/") {
			mounted = append(mounted, r.Method+" "+r.Pattern)
		}
	}
	var doc struct {
		Paths map[string]map[string]struct {
			Tags     []string         `yaml:"tags"`
			Security []map[string]any `yaml:"security"`
		} `yaml:"paths"`
	}
	if err := yaml.Unmarshal(OpenAPI(), &doc); err != nil {
		t.Fatal(err)
	}
	var spec []string
	for path, ops := range doc.Paths {
		for method, op := range ops {
			if !slices.Contains(op.Tags, "ai") {
				continue
			}
			spec = append(spec, strings.ToUpper(method)+" "+path)
			if len(op.Security) != 1 || op.Security[0]["RoomSession"] == nil {
				t.Errorf("%s %s: security = %v, want RoomSession only", method, path, op.Security)
			}
		}
	}
	slices.Sort(mounted)
	slices.Sort(spec)
	if !slices.Equal(mounted, spec) {
		t.Fatalf("mounted routes differ from the spec:\n mounted %v\n spec    %v", mounted, spec)
	}
	if len(spec) != len(ai11Routes) {
		t.Fatalf("the fixture lists %d routes, the spec has %d", len(ai11Routes), len(spec))
	}
}

// RegisterAI refuses a missing dependency, like the other Register* (a route without its gate or limit must not
// come up by oversight).
func TestAIEndpointsRegisterRequiresEveryDependency(t *testing.T) {
	good := ai11Deps(t)
	cases := map[string]func(*AIOptions){
		"RoomSession": func(o *AIOptions) { o.RoomSession = nil }, "Config": func(o *AIOptions) { o.Config = nil },
		"Gateway": func(o *AIOptions) { o.Gateway = nil }, "Chat": func(o *AIOptions) { o.Chat = nil },
		"Translate": func(o *AIOptions) { o.Translate = nil }, "Summarize": func(o *AIOptions) { o.Summarize = nil },
		"Transcribe": func(o *AIOptions) { o.Transcribe = nil }, "BYOK": func(o *AIOptions) { o.BYOK = nil },
		"Limiter": func(o *AIOptions) { o.Limiter = nil }, "Members": func(o *AIOptions) { o.Members = nil },
		"RateLimit": func(o *AIOptions) { o.RateLimit = nil }, "ClientIP": func(o *AIOptions) { o.ClientIP = nil },
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			o := good
			mutate(&o)
			defer func() {
				v := recover()
				if s, _ := v.(string); !strings.Contains(s, name) {
					t.Fatalf("panic = %v, want one naming %s", v, name)
				}
			}()
			RegisterAI(NewRouter(Options{Guard: NewGuard(config.APIConfig{Enabled: true}, nil)}), o)
		})
	}
}

// ai11Deps builds a complete set of options (no server behind it) for the registration tests.
func ai11Deps(t *testing.T) AIOptions {
	t.Helper()
	e := ai11New(t, ai11Opts{})
	_ = e
	cfg := ai11Config(e.srv.URL)
	cfgFn := func() *config.AIConfig { return cfg }
	reg := ai.NewRegistry()
	if err := reg.Reload(*cfg); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(reg.Close)
	lim := ai.NewRateLimiter(ai.RateSettingsFromConfig(cfg))
	b := ai.NewBYOK(func() config.BYOKConfig { return config.BYOKConfig{} })
	t.Cleanup(b.Close)
	chat, _ := ai.NewChatService(ai.ChatServiceConfig{Registry: reg, Limiter: lim, BYOK: b, Config: cfgFn})
	tr, _ := ai.NewTranslateService(ai.TranslateServiceConfig{Registry: reg, Limiter: lim, BYOK: b, Config: cfgFn})
	sum, _ := ai.NewSummarizeService(ai.SummarizeServiceConfig{Registry: reg, Limiter: lim, BYOK: b, Config: cfgFn})
	gw := ai.NewGateway(reg)
	return AIOptions{
		RoomSession: NewRoomSession(e.tokens, e.members), Config: cfgFn, Gateway: gw, Chat: chat, Translate: tr, Summarize: sum,
		Transcribe: ai.NewTranscribeService(gw, func() config.TranscribeCapability { return cfg.Capabilities.Transcribe }),
		BYOK:       b, Limiter: lim, Members: e.members, RateLimit: func(h http.Handler) http.Handler { return h },
		ClientIP: func(*http.Request) (netip.Addr, bool) { return netip.Addr{}, false },
	}
}

// ---- the gates --------------------------------------------------------------------------------------

// Every route meets the gates in the order of [03] 4.1: the room session first (401/403), then ai.disabled (503),
// then BYOK (the headers are only looked at once the session and the switch are fine).
func TestAIEndpointsGateOrder(t *testing.T) {
	const badBYOK = "ftp://example.invalid/v1"
	for _, rt := range ai11Routes {
		t.Run(rt.method+" "+rt.pattern, func(t *testing.T) {
			e := ai11New(t, ai11Opts{})
			do := func(tok string, hdr ...string) ai11Reply {
				if rt.method == http.MethodGet {
					return e.get(rt.path, tok, hdr...)
				}
				return e.do(rt.method, rt.path, tok, "application/json", `{}`, hdr...)
			}
			byokHdr := []string{ai.HeaderBYOKBaseURL, badBYOK, ai.HeaderBYOKKey, ai11BYOKKey}

			// No session: 401, whatever else is wrong with the request.
			for name, tok := range map[string]string{"no bearer": "", "garbage": "not-a-jwt"} {
				if r := do(tok, byokHdr...); r.Status != http.StatusUnauthorized || r.code(t) != "auth.unauthorized" {
					t.Errorf("%s: %d %s, want 401 auth.unauthorized", name, r.Status, r.Body)
				}
			}
			expired := e.token()
			e.advance(time.Hour) // the verifier of the server reads the same clock
			if r := do(expired); r.Status != http.StatusUnauthorized || r.code(t) != "auth.token_expired" {
				t.Errorf("expired: %d %s, want 401 auth.token_expired", r.Status, r.Body)
			}
			e.advance(-time.Hour)
			noScope := e.token(func(c *auth.APIClaims) { c.Scope = []string{auth.ScopeGIF} })
			if r := do(noScope); r.Status != http.StatusForbidden || r.code(t) != "auth.forbidden" {
				t.Errorf("wrong scope: %d %s, want 403 auth.forbidden", r.Status, r.Body)
			}
			left := e.token(func(c *auth.APIClaims) { c.SessionID = "0193a1f2-0000-7b2a-9f00-bbbbbbbbbbbb" })
			if r := do(left); r.Status != http.StatusForbidden || r.code(t) != "room.not_joined" {
				t.Errorf("session that left: %d %s, want 403 room.not_joined", r.Status, r.Body)
			}

			// AI off: 503 ai.disabled, but only for a valid session, and before the BYOK headers are read.
			e.update(func(c *config.AIConfig) { c.Enabled = false })
			if r := do(""); r.Status != http.StatusUnauthorized {
				t.Errorf("AI off, no session: %d %s, want 401 (the switch must not be probed)", r.Status, r.Body)
			}
			if r := do(e.token(), byokHdr...); r.Status != http.StatusServiceUnavailable || r.code(t) != "ai.disabled" {
				t.Errorf("AI off, session: %d %s, want 503 ai.disabled (before BYOK)", r.Status, r.Body)
			}
			e.update(func(c *config.AIConfig) { c.Enabled = true })

			// BYOK headers on an allowed session are judged now: an address the policy refuses is a 400 on the
			// routes that use them, and ignored by /providers.
			r := do(e.token(), byokHdr...)
			switch rt.pattern {
			case AIProvidersPath:
				if r.Status != http.StatusOK {
					t.Errorf("/providers must ignore BYOK headers: %d %s", r.Status, r.Body)
				}
			default:
				if r.Status != http.StatusBadRequest || r.code(t) != "ai.byok_url_rejected" {
					t.Errorf("refused BYOK address: %d %s, want 400 ai.byok_url_rejected", r.Status, r.Body)
				}
				if strings.Contains(r.Body, "example.invalid") || strings.Contains(r.Body, ai11BYOKKey) {
					t.Errorf("the refusal echoes the address or the key: %s", r.Body)
				}
			}
		})
	}
}

// ---- GET /providers ---------------------------------------------------------------------------------

func TestAIEndpointsProviders(t *testing.T) {
	e := ai11New(t, ai11Opts{cfg: []func(*config.AIConfig){func(c *config.AIConfig) {
		c.BYOK = config.BYOKConfig{Enabled: new(true), AllowHTTP: true, AllowedBaseURLPatterns: []string{"https://api.openai.com/v1"}}
		c.Capabilities.Translate.Languages = []string{"it", "en"}
	}}})
	r := e.get("/api/v1/ai/providers", e.token())
	if r.Status != http.StatusOK || !strings.HasPrefix(r.Header.Get("Content-Type"), "application/json") || r.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("providers: %d %v %s", r.Status, r.Header, r.Body)
	}
	body := r.json(t)
	if body["enabled"] != true || body["default_provider"] != "local" {
		t.Errorf("enabled/default_provider = %v / %v", body["enabled"], body["default_provider"])
	}
	// Nothing of the servers' secrets: no key, no address, no port, no field that could carry them.
	for _, bad := range []string{ai11ServerKey, e.srv.URL, "127.0.0.1", `"base_url"`, `"api_key"`, `"baseUrl"`, "Authorization"} {
		if strings.Contains(r.Body, bad) {
			t.Errorf("the provider list carries %q: %s", bad, r.Body)
		}
	}
	provs, _ := body["providers"].([]any)
	if len(provs) != 2 {
		t.Fatalf("providers = %v", body["providers"])
	}
	want := map[string]bool{"local": false, "cloud": true}
	for _, p := range provs {
		pm := p.(map[string]any)
		id := pm["id"].(string)
		if pm["has_server_key"] != want[id] {
			t.Errorf("%s: has_server_key = %v, want %v", id, pm["has_server_key"], want[id])
		}
		keys := make([]string, 0, len(pm))
		for k := range pm {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		if !slices.Equal(keys, []string{"capabilities", "default_model", "has_server_key", "id", "models", "name"}) {
			t.Errorf("%s: fields = %v", id, keys)
		}
	}
	byok := body["byok"].(map[string]any)
	if byok["enabled"] != true || byok["allow_http"] != true || len(byok["allowed_base_url_patterns"].([]any)) != 1 {
		t.Errorf("byok = %v", byok)
	}
	feats := body["features"].(map[string]any)
	if tr := feats["translation"].(map[string]any); tr["enabled"] != true || tr["max_chars"] != float64(1000) || len(tr["languages"].([]any)) != 2 {
		t.Errorf("translation = %v", tr)
	}
	if ts := feats["transcribe"].(map[string]any); ts["max_audio_bytes"] != float64(1<<20) || ts["segment_seconds"] != float64(3) {
		t.Errorf("transcribe = %v", ts)
	}
	if sm := feats["summarize"].(map[string]any); sm["presenter_only"] != true {
		t.Errorf("summarize = %v", sm)
	}
	if ch := feats["chat"].(map[string]any); ch["enabled"] != true || ch["allow_broadcast"] != true {
		t.Errorf("chat = %v", ch)
	}
}

// With the chat capability off there is no default provider: null, not an empty string, and the lists are not null.
func TestAIEndpointsProvidersChatOff(t *testing.T) {
	e := ai11New(t, ai11Opts{cfg: []func(*config.AIConfig){func(c *config.AIConfig) {
		c.Capabilities.Chat.Enabled = false
		c.DefaultProvider = ""
		c.Providers[0].Models = nil
	}}})
	r := e.get("/api/v1/ai/providers", e.token())
	if r.Status != http.StatusOK {
		t.Fatalf("%d %s", r.Status, r.Body)
	}
	if !strings.Contains(r.Body, `"default_provider":null`) {
		t.Errorf("default_provider must be null: %s", r.Body)
	}
	if n := strings.Count(r.Body, `":null`); n != 1 {
		t.Errorf("%d nulls in the body, want only default_provider (a list or object came out null): %s", n, r.Body)
	}
}

// The HTTP class of the read-only routes is the injected one, and only on those: providers and models are
// limited by it, the routes that cost an upstream call are limited by the AI limiter.
func TestAIEndpointsReadOnlyRoutesUseTheInjectedRateClass(t *testing.T) {
	var hits []string
	var byokSeen []string // the BYOK headers the class still sees: /providers must have dropped them already
	limit := func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			hits = append(hits, r.URL.Path)
			if r.URL.Path == AIProvidersPath {
				byokSeen = append(byokSeen, r.Header.Get(ai.HeaderBYOKKey), r.Header.Get(ai.HeaderBYOKBaseURL))
			}
			WriteError(w, r, protocol.CodeRateLimited, "Too many requests.", nil, WithRetryAfter(time.Second))
		})
	}
	e := ai11New(t, ai11Opts{readLimit: limit})
	for _, p := range []string{"/api/v1/ai/providers", "/api/v1/ai/providers/local/models"} {
		if r := e.get(p, e.token()); r.Status != http.StatusTooManyRequests || r.Header.Get("Retry-After") == "" {
			t.Errorf("%s: %d %s, want the 429 of the injected class", p, r.Status, r.Body)
		}
	}
	if len(hits) != 2 {
		t.Fatalf("the class ran for %v, want exactly providers and models", hits)
	}
	if r := e.get("/api/v1/ai/providers", e.token(), ai11BYOK(e)...); r.Status != http.StatusTooManyRequests {
		t.Fatalf("providers with BYOK headers: %d", r.Status)
	}
	if len(byokSeen) != 4 || byokSeen[2] != "" || byokSeen[3] != "" {
		t.Errorf("/providers ignores the BYOK headers: they must be gone before anything else sees them, saw %q", byokSeen[2:])
	}
	hits = hits[:2]
	if r := e.postJSON("/api/v1/ai/translate", e.token(), `{"text":"hello","targetLanguage":"it"}`); r.Status == http.StatusTooManyRequests {
		t.Errorf("translate must not go through the read-only class: %d %s", r.Status, r.Body)
	}
	// The class runs after the gates: without a session it is not reached.
	hits = nil
	if r := e.get("/api/v1/ai/providers", ""); r.Status != http.StatusUnauthorized || len(hits) != 0 {
		t.Errorf("no session: %d, class hits %v", r.Status, hits)
	}
}

// ---- GET /providers/{id}/models ---------------------------------------------------------------------

func TestAIEndpointsModels(t *testing.T) {
	e := ai11New(t, ai11Opts{})
	tok := e.token()

	t.Run("static list never reaches the upstream", func(t *testing.T) {
		r := e.get("/api/v1/ai/providers/local/models", tok)
		if r.Status != http.StatusOK {
			t.Fatalf("%d %s", r.Status, r.Body)
		}
		b := r.json(t)
		if b["provider"] != "local" || b["source"] != "static" || b["stale"] != false || len(b["models"].([]any)) != 2 {
			t.Errorf("body = %s", r.Body)
		}
		if _, has := b["cached_at"]; has {
			t.Errorf("a static list has no cached_at: %s", r.Body)
		}
		if n := e.srv.Count(aitest.Models); n != 0 {
			t.Errorf("the upstream was called %d times for a static list", n)
		}
	})

	t.Run("discovery is cached", func(t *testing.T) {
		for range 3 {
			r := e.get("/api/v1/ai/providers/cloud/models", tok)
			if r.Status != http.StatusOK {
				t.Fatalf("%d %s", r.Status, r.Body)
			}
			b := r.json(t)
			if b["source"] != "upstream" || b["cached_at"] == nil || len(b["models"].([]any)) != 2 {
				t.Fatalf("body = %s", r.Body)
			}
			first := b["models"].([]any)[0].(map[string]any)
			if first["id"] != "up-1" || first["owned_by"] != "fake" {
				t.Errorf("model = %v", first)
			}
		}
		if n := e.srv.Count(aitest.Models); n != 1 {
			t.Errorf("three requests made %d upstream calls, want 1 (cache of 5 minutes)", n)
		}
	})

	t.Run("unknown and malformed ids are 404 and never touch the upstream", func(t *testing.T) {
		for _, id := range []string{"nope", "UPPER", "a b", "-x", strings.Repeat("a", 64)} {
			if r := e.get("/api/v1/ai/providers/"+strings.ReplaceAll(id, " ", "%20")+"/models", tok); r.Status != http.StatusNotFound || r.code(t) != "ai.provider_unknown" {
				t.Errorf("%q: %d %s, want 404 ai.provider_unknown", id, r.Status, r.Body)
			}
		}
	})

	t.Run("custom needs the BYOK headers", func(t *testing.T) {
		r := e.get("/api/v1/ai/providers/custom/models", tok)
		if r.Status != http.StatusBadRequest || r.code(t) != "api.bad_request" {
			t.Errorf("%d %s, want 400 api.bad_request", r.Status, r.Body)
		}
	})

	t.Run("custom lists the user's endpoint, never cached, with the user's key", func(t *testing.T) {
		before := e.srv.Count(aitest.Models)
		for range 2 {
			r := e.get("/api/v1/ai/providers/custom/models", tok, ai11BYOK(e)...)
			if r.Status != http.StatusOK {
				t.Fatalf("%d %s", r.Status, r.Body)
			}
			b := r.json(t)
			if b["provider"] != "custom" || b["source"] != "upstream" || b["stale"] != false || len(b["models"].([]any)) != 2 {
				t.Errorf("body = %s", r.Body)
			}
			if _, has := b["cached_at"]; has {
				t.Errorf("a custom list is not cached: %s", r.Body)
			}
			if strings.Contains(r.Body, ai11BYOKKey) {
				t.Errorf("the key is in the answer: %s", r.Body)
			}
		}
		reqs := e.srv.Requests(aitest.Models)
		if len(reqs)-before != 2 {
			t.Fatalf("two custom listings made %d upstream calls, want 2 (never the cache)", len(reqs)-before)
		}
		last := reqs[len(reqs)-1]
		if got := last.Header.Get("Authorization"); got != "Bearer "+ai11BYOKKey {
			t.Errorf("the upstream saw Authorization %q, want the user's key", got)
		}
		for _, h := range []string{ai.HeaderBYOKBaseURL, ai.HeaderBYOKKey} {
			if last.Header.Get(h) != "" {
				t.Errorf("the BYOK header %s was forwarded upstream", h)
			}
		}
		if strings.Contains(e.log.String(), ai11BYOKKey) {
			t.Errorf("the key is in the log:\n%s", e.log)
		}
	})

	t.Run("a server provider ignores the BYOK headers", func(t *testing.T) {
		r := e.get("/api/v1/ai/providers/local/models", tok, ai11BYOK(e)...)
		if r.Status != http.StatusOK || r.json(t)["source"] != "static" {
			t.Errorf("%d %s", r.Status, r.Body)
		}
	})
}

func TestAIEndpointsModelsCustomPolicy(t *testing.T) {
	t.Run("models_probe off", func(t *testing.T) {
		e := ai11New(t, ai11Opts{cfg: []func(*config.AIConfig){func(c *config.AIConfig) { c.BYOK.ModelsProbe = new(false) }}})
		r := e.get("/api/v1/ai/providers/custom/models", e.token(), ai11BYOK(e)...)
		if r.Status != http.StatusServiceUnavailable || r.code(t) != "ai.capability_disabled" {
			t.Errorf("%d %s, want 503 ai.capability_disabled", r.Status, r.Body)
		}
		if n := e.srv.Count(aitest.Models); n != 0 {
			t.Errorf("a refused probe called the upstream %d times", n)
		}
	})
	t.Run("BYOK off", func(t *testing.T) {
		e := ai11New(t, ai11Opts{cfg: []func(*config.AIConfig){func(c *config.AIConfig) { c.BYOK.Enabled = new(false) }}})
		r := e.get("/api/v1/ai/providers/custom/models", e.token(), ai11BYOK(e)...)
		if r.Status != http.StatusForbidden || r.code(t) != "ai.byok_disabled" {
			t.Errorf("%d %s, want 403 ai.byok_disabled", r.Status, r.Body)
		}
	})
	t.Run("the test bucket limits the probes of one peer", func(t *testing.T) {
		e := ai11New(t, ai11Opts{cfg: []func(*config.AIConfig){func(c *config.AIConfig) { c.RateLimits.Test = config.Bucket{Rate: 1, Burst: 2} }}})
		tok := e.token()
		for i := range 2 {
			if r := e.get("/api/v1/ai/providers/custom/models", tok, ai11BYOK(e)...); r.Status != http.StatusOK {
				t.Fatalf("probe %d: %d %s", i, r.Status, r.Body)
			}
		}
		r := e.get("/api/v1/ai/providers/custom/models", tok, ai11BYOK(e)...)
		if r.Status != http.StatusTooManyRequests || r.code(t) != "rate.limited" || r.Header.Get("Retry-After") == "" ||
			r.Header.Get("RateLimit-Limit") != "2" || r.Header.Get("RateLimit-Remaining") != "0" {
			t.Errorf("third probe: %d %v %s", r.Status, r.Header, r.Body)
		}
		if d, _ := r.json(t)["details"].(map[string]any); d["scope"] != "test" {
			t.Errorf("details = %v, want scope test", d)
		}
	})
}

// A model id an upstream lists is data from a stranger: unusable ids are dropped, never cut.
func TestAIEndpointsCleanModels(t *testing.T) {
	got := cleanModels([]ai.Model{
		{ID: "b"}, {ID: "a", OwnedBy: "o\x00wner"}, {ID: "a"}, {ID: ""}, {ID: "has space"}, {ID: "ctl\x07"},
		{ID: strings.Repeat("x", ai.ModelIDMaxLen+1)}, {ID: "bad\xff"}, {ID: "zero\u200bwidth"},
	})
	if len(got) != 2 || got[0].ID != "a" || got[0].OwnedBy != "owner" || got[1].ID != "b" {
		t.Fatalf("cleanModels = %+v", got)
	}
	if cleanModels(nil) == nil {
		t.Error("the result must not be nil (it is a JSON array)")
	}
	many := make([]ai.Model, ai.ModelsMaxEntries+10)
	for i := range many {
		many[i].ID = "m" + strings.Repeat("0", 5) + string(rune('a'+i%26)) + strings.Repeat("z", i/26)
	}
	if n := len(cleanModels(many)); n > ai.ModelsMaxEntries {
		t.Errorf("%d models, want at most %d", n, ai.ModelsMaxEntries)
	}
}

// A summary request names peers in its lines; the live roster is looked up once per distinct peer and for a bounded
// number of them, whatever the request says.
func TestAIEndpointsSummarizeBoundsTheRosterLookups(t *testing.T) {
	e := ai11New(t, ai11Opts{})
	counting := &ai11CountingMembers{ai11Members: e.members}
	e.srv.Script(aitest.Chat, aitest.Stream(ai11Pieces(ai11Doc, 40)...))
	cfg := ai11Config(e.srv.URL)
	cfgFn := func() *config.AIConfig { return cfg }
	reg := ai.NewRegistry()
	if err := reg.Reload(*cfg); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(reg.Close)
	lim := ai.NewRateLimiter(ai.RateSettingsFromConfig(cfg))
	sum, err := ai.NewSummarizeService(ai.SummarizeServiceConfig{Registry: reg, Limiter: lim, Config: cfgFn})
	if err != nil {
		t.Fatal(err)
	}
	o := ai11Deps(t)
	o.Summarize, o.Members, o.Limiter, o.Config, o.Gateway = sum, counting, lim, cfgFn, ai.NewGateway(reg)
	rt := NewRouter(Options{Guard: NewGuard(config.APIConfig{Enabled: true}, nil)})
	RegisterAI(rt, o)
	srv := httptest.NewServer(rt.Handler())
	defer srv.Close()

	var lines []string
	for i := range 3 * ai.SummarizeMaxParticipants {
		lines = append(lines, fmt.Sprintf(`{"speaker_peer_id":"peer-%d","speaker_name":"x","text":"hi","ts":1}`, i%(2*ai.SummarizeMaxParticipants)))
	}
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/v1/ai/summarize", strings.NewReader(`{"captions":[`+strings.Join(lines, ",")+`],"stream":false}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+e.token())
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if n, distinct := counting.stats(); n > ai.SummarizeMaxParticipants+1 || n != distinct {
		t.Errorf("%d lookups for %d distinct peers: at most one each and no more than %d", n, distinct, ai.SummarizeMaxParticipants+1)
	}
}

// ai11CountingMembers counts the lookups of the live roster.
type ai11CountingMembers struct {
	*ai11Members
	mu   sync.Mutex
	seen map[string]int
}

func (m *ai11CountingMembers) LiveMember(room, peer string) (LiveMember, bool) {
	m.mu.Lock()
	if m.seen == nil {
		m.seen = map[string]int{}
	}
	m.seen[peer]++
	m.mu.Unlock()
	return m.ai11Members.LiveMember(room, peer)
}

func (m *ai11CountingMembers) stats() (lookups, distinct int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, n := range m.seen {
		lookups += n
	}
	return lookups, len(m.seen)
}
