package api

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/api/internal/specsync"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

const (
	t16KeyA = "key-alpha-0123456789abcdef0123456789abcdef"
	t16KeyB = "key-bravo-0123456789abcdef0123456789abcdef"
)

func t16Config() config.APIConfig {
	return config.APIConfig{
		Enabled: true,
		Keys: config.APIKeys{
			{Name: "alpha", Key: config.Secret(t16KeyA)},
			{Name: "bravo", Key: config.Secret(t16KeyB)},
		},
		Disabled: []string{"token", "Meetings"},
	}
}

// t16Fake is a RoomDirectory fake (compile-time check of the port).
type t16Fake struct{}

func (t16Fake) Snapshot(context.Context) ([]room.RoomSummary, error) { return nil, nil }
func (t16Fake) IsActive(context.Context, string) bool                { return false }
func (t16Fake) IsMember(string, string) bool                         { return false }

var _ RoomDirectory = t16Fake{}

type t16Env struct {
	rt     *Router
	guard  *Guard
	logs   *bytes.Buffer
	seen   []string // key names seen by the injected rate-limit stand-in
	called []string
}

func t16New(t *testing.T, opts ...func(*Options)) *t16Env {
	t.Helper()
	e := &t16Env{logs: &bytes.Buffer{}}
	lg := logging.New(config.LogConfig{Level: "debug", Format: "json"}, e.logs)
	e.guard = NewGuard(t16Config(), lg)
	o := Options{Guard: e.guard, Groups: Groups{
		Legacy: []Middleware{func(next http.Handler) http.Handler {
			return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				e.seen = append(e.seen, KeyNameOf(r))
				next.ServeHTTP(w, r)
			})
		}},
	}}
	for _, f := range opts {
		f(&o)
	}
	e.rt = NewRouter(o)
	ok := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		e.called = append(e.called, r.URL.Path)
		w.WriteHeader(http.StatusNoContent)
	})
	e.rt.Protect("token").Get("/api/v1/token", ok)
	e.rt.Protect("stats").Get("/api/v1/stats", ok)
	return e
}

func (e *t16Env) do(method, path string, hdr map[string]string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, path, nil)
	for k, v := range hdr {
		r.Header.Set(k, v)
	}
	r = r.WithContext(logging.WithRequestID(r.Context(), "req-1"))
	w := httptest.NewRecorder()
	e.rt.Handler().ServeHTTP(w, r)
	return w
}

func t16Body(t *testing.T, w *httptest.ResponseRecorder) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &m); err != nil {
		t.Fatalf("not JSON: %v: %q", err, w.Body.String())
	}
	return m
}

func TestAPIKeyAuth(t *testing.T) {
	cases := []struct {
		name   string
		header map[string]string
		status int
	}{
		{"raw key", map[string]string{"Authorization": t16KeyA}, 204},
		{"bearer", map[string]string{"Authorization": "Bearer " + t16KeyB}, 204},
		{"bearer lowercase scheme", map[string]string{"Authorization": "bearer " + t16KeyA}, 204},
		{"no header", nil, 401},
		{"empty", map[string]string{"Authorization": ""}, 401},
		{"bearer empty", map[string]string{"Authorization": "Bearer "}, 401},
		{"wrong", map[string]string{"Authorization": "nope"}, 401},
		{"prefix of a key", map[string]string{"Authorization": t16KeyA[:10]}, 401},
		{"key plus suffix", map[string]string{"Authorization": t16KeyA + "x"}, 401},
		{"x-api-key is not the header", map[string]string{"X-Api-Key": t16KeyA}, 401},
		{"mirotalk default", map[string]string{"Authorization": "mirotalkp2p_default_secret"}, 401},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			e := t16New(t)
			w := e.do("GET", "/api/v1/stats", c.header)
			if w.Code != c.status {
				t.Fatalf("status %d, want %d (%s)", w.Code, c.status, w.Body)
			}
			if c.status != 401 {
				return
			}
			b := t16Body(t, w)
			if b["code"] != string(protocol.CodeAuthInvalidAPIKey) || b["requestId"] != "req-1" {
				t.Errorf("body %v", b)
			}
			if b["error"] != b["message"] || b["error"] == nil {
				t.Errorf("legacy route must mirror message in error: %v", b)
			}
			if w.Header().Get("WWW-Authenticate") != "Bearer" {
				t.Errorf("WWW-Authenticate = %q", w.Header().Get("WWW-Authenticate"))
			}
			if len(e.called) != 0 {
				t.Error("handler ran for an unauthenticated request")
			}
		})
	}
}

func TestAPIKeyNameReachesRateLimiterOnlyWhenVerified(t *testing.T) {
	e := t16New(t)
	e.do("GET", "/api/v1/stats", map[string]string{"Authorization": t16KeyB})
	e.do("GET", "/api/v1/stats", map[string]string{"Authorization": "forged-name"})
	e.do("GET", "/api/v1/stats", nil)
	want := []string{"bravo", "", ""}
	if strings.Join(e.seen, "|") != strings.Join(want, "|") {
		t.Fatalf("seen %q, want %q", e.seen, want)
	}
}

func TestAPIKeyNeverLogged(t *testing.T) {
	e := t16New(t)
	e.do("GET", "/api/v1/stats", map[string]string{"Authorization": "Bearer " + t16KeyA})
	e.do("GET", "/api/v1/stats", map[string]string{"Authorization": "Bearer wrong-" + t16KeyA})
	out := e.logs.String()
	if strings.Contains(out, t16KeyA) || strings.Contains(out, t16KeyB) {
		t.Fatalf("a key leaked into the logs: %s", out)
	}
	if !strings.Contains(out, `"key_name":"alpha"`) {
		t.Errorf("key name missing from the logs: %s", out)
	}
}

func TestAPIKeyUnsetKeyAuthenticatesNothing(t *testing.T) {
	g := NewGuard(config.APIConfig{Enabled: true, Keys: config.APIKeys{{Name: "empty"}}}, nil)
	if _, ok := g.Verify(""); ok {
		t.Fatal("empty candidate accepted")
	}
	if _, ok := g.Verify("x"); ok {
		t.Fatal("candidate accepted against an unset key")
	}
	var zero Guard
	if _, ok := zero.Verify("x"); ok {
		t.Fatal("zero guard accepted a key")
	}
}

func TestAPIKeyReload(t *testing.T) {
	e := t16New(t)
	cfg := t16Config()
	cfg.Keys = cfg.Keys[1:]
	e.guard.Apply(cfg)
	if w := e.do("GET", "/api/v1/stats", map[string]string{"Authorization": t16KeyA}); w.Code != 401 {
		t.Fatalf("removed key still accepted: %d", w.Code)
	}
	if w := e.do("GET", "/api/v1/stats", map[string]string{"Authorization": t16KeyB}); w.Code != 204 {
		t.Fatalf("kept key rejected: %d", w.Code)
	}
}

func TestDisabledEndpoints(t *testing.T) {
	e := t16New(t)
	auth := map[string]string{"Authorization": t16KeyA}
	w := e.do("GET", "/api/v1/token", auth)
	if w.Code != 403 {
		t.Fatalf("disabled token: %d", w.Code)
	}
	b := t16Body(t, w)
	if b["code"] != string(protocol.CodeAPIEndpointDisabled) || b["error"] != b["message"] ||
		!strings.HasPrefix(b["message"].(string), "This endpoint has been disabled") {
		t.Errorf("body %v", b)
	}
	if w := e.do("GET", "/api/v1/stats", auth); w.Code != 204 {
		t.Errorf("enabled stats: %d", w.Code)
	}
	// Auth comes first: an anonymous caller learns nothing about the configuration.
	if w := e.do("GET", "/api/v1/token", nil); w.Code != 401 {
		t.Errorf("anonymous on disabled: %d", w.Code)
	}
	// Names are case-insensitive and api.enabled=false switches everything off.
	if !e.guard.Disabled("meetings") || !e.guard.Disabled("MEETINGS") || e.guard.Disabled("join") {
		t.Error("disabled list not honoured")
	}
	cfg := t16Config()
	cfg.Enabled = false
	e.guard.Apply(cfg)
	if w := e.do("GET", "/api/v1/stats", auth); w.Code != 403 {
		t.Errorf("api.enabled=false: %d", w.Code)
	}
	cfg.Enabled, cfg.Disabled = true, nil
	e.guard.Apply(cfg)
	if w := e.do("GET", "/api/v1/token", auth); w.Code != 204 {
		t.Errorf("reload did not enable token: %d", w.Code)
	}
}

func TestRouterNotFoundAndMethodNotAllowed(t *testing.T) {
	var fb []string
	e := t16New(t, func(o *Options) {
		o.Fallback = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			fb = append(fb, r.Method+" "+r.URL.Path)
			w.WriteHeader(http.StatusTeapot)
		})
	})
	w := e.do("GET", "/api/v1/nothing", nil)
	if b := t16Body(t, w); w.Code != 404 || b["code"] != string(protocol.CodeAPINotFound) || b["requestId"] != "req-1" {
		t.Fatalf("api 404: %d %v", w.Code, b)
	}
	if w := e.do("GET", "/api", nil); w.Code != 404 {
		t.Errorf("/api: %d", w.Code)
	}
	w = e.do("POST", "/api/v1/docs", nil)
	if w.Code != 405 || !strings.Contains(w.Header().Get("Allow"), "GET") {
		t.Fatalf("api 405: %d Allow=%q", w.Code, w.Header().Get("Allow"))
	}
	if b := t16Body(t, w); b["code"] == nil || b["message"] == nil {
		t.Errorf("405 body %v", b)
	}
	if w := e.do("GET", "/some/page", nil); w.Code != http.StatusTeapot {
		t.Errorf("non-api path must reach the fallback: %d", w.Code)
	}
	if w := e.do("GET", "/apix", nil); w.Code != http.StatusTeapot {
		t.Errorf("/apix is not under /api: %d", w.Code)
	}
	if len(fb) != 2 {
		t.Errorf("fallback calls %v", fb)
	}
	// Without a fallback: plain 404.
	e2 := t16New(t)
	if w := e2.do("GET", "/some/page", nil); w.Code != 404 || strings.Contains(w.Header().Get("Content-Type"), "json") {
		t.Errorf("no fallback: %d %q", w.Code, w.Header().Get("Content-Type"))
	}
}

func TestRouterGroupsRunInjectedMiddleware(t *testing.T) {
	var hit []string
	mw := func(n string) Middleware {
		return func(next http.Handler) http.Handler {
			return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { hit = append(hit, n); next.ServeHTTP(w, r) })
		}
	}
	e := t16New(t, func(o *Options) {
		o.Groups = Groups{AI: []Middleware{mw("ai")}, Public: []Middleware{mw("public")}, GIF: []Middleware{mw("gif")}}
	})
	e.rt.AI.Get("/api/v1/ai/providers", func(w http.ResponseWriter, r *http.Request) {})
	e.do("GET", "/api/v1/ai/providers", nil)
	e.do("GET", "/api/v1/docs", nil)
	if strings.Join(hit, ",") != "ai,public" {
		t.Fatalf("middleware order %v", hit)
	}
}

func TestOpenAPIServed(t *testing.T) {
	e := t16New(t)
	w := e.do("GET", "/api/v1/openapi.yaml", nil)
	if w.Code != 200 || !strings.HasPrefix(w.Header().Get("Content-Type"), "application/yaml") {
		t.Fatalf("%d %q", w.Code, w.Header().Get("Content-Type"))
	}
	if !bytes.Equal(w.Body.Bytes(), openAPISpec) || !bytes.HasPrefix(w.Body.Bytes(), []byte("openapi: 3.1")) {
		t.Fatal("served document is not the embedded one")
	}
	h := e.do("HEAD", "/api/v1/openapi.yaml", nil)
	if h.Code != 200 || h.Body.Len() != 0 || h.Header().Get("Content-Length") == "" {
		t.Fatalf("HEAD: %d len=%d cl=%q", h.Code, h.Body.Len(), h.Header().Get("Content-Length"))
	}
	if len(OpenAPI()) != len(openAPISpec) {
		t.Fatal("OpenAPI() length")
	}
	if p := OpenAPI(); len(p) > 0 {
		p[0] = 'X'
		if openAPISpec[0] == 'X' {
			t.Fatal("OpenAPI() exposes the embedded slice")
		}
	}
}

func TestOpenAPIHasNoSecrets(t *testing.T) {
	spec := string(openAPISpec)
	for _, re := range []string{
		`sk-[A-Za-z0-9]{20,}`, `eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{2,}\.[A-Za-z0-9_-]{40,}`, `-----BEGIN [A-Z ]*PRIVATE KEY`,
		`AKIA[0-9A-Z]{16}`, `xox[bap]-[0-9A-Za-z-]{10,}`,
	} {
		if m := regexp.MustCompile(re).FindString(spec); m != "" {
			t.Errorf("the served spec contains something that looks like a secret (%s): %.20s", re, m)
		}
	}
	for _, k := range []string{t16KeyA, t16KeyB} {
		if strings.Contains(spec, k) {
			t.Error("test key in spec")
		}
	}
}

func TestOpenAPIDriftAgainstSpecDir(t *testing.T) {
	dir := os.Getenv("AEDES_SPEC_DIR")
	if dir == "" {
		t.Skip("AEDES_SPEC_DIR not set")
	}
	src, err := os.ReadFile(filepath.Join(dir, specsync.SpecFile))
	if err != nil {
		t.Skipf("spec not readable: %v", err)
	}
	if !bytes.Equal(src, openAPISpec) {
		t.Fatal("internal/api/openapi.yaml differs from the spec: run `AEDES_SPEC_DIR=<docs/architecture> go -C backend generate ./internal/api/...`")
	}
}

func TestDocsUI(t *testing.T) {
	e := t16New(t)
	page := e.do("GET", "/api/v1/docs", nil)
	if page.Code != 200 || !strings.HasPrefix(page.Header().Get("Content-Type"), "text/html") {
		t.Fatalf("page: %d %q", page.Code, page.Header().Get("Content-Type"))
	}
	html := page.Body.String()
	// CSP 'self': no inline script or handler, no external URL, scripts only from this origin.
	inline := false
	for _, tag := range regexp.MustCompile(`(?is)<script[^>]*>`).FindAllString(html, -1) {
		inline = inline || !strings.Contains(tag, " src=")
	}
	if inline ||
		regexp.MustCompile(`(?i)\son[a-z]+\s*=`).MatchString(html) ||
		regexp.MustCompile(`(?i)(https?:)?//[a-z0-9.-]+`).MatchString(html) ||
		strings.Contains(strings.ToLower(html), "<style") {
		t.Fatalf("page is not CSP-clean:\n%s", html)
	}
	srcs := regexp.MustCompile(`src="([^"]+)"`).FindAllStringSubmatch(html, -1)
	if len(srcs) == 0 {
		t.Fatal("no script in the page")
	}
	for _, s := range srcs {
		if !strings.HasPrefix(s[1], "/api/v1/docs/") {
			t.Errorf("script outside the docs prefix: %s", s[1])
		}
		w := e.do("GET", s[1], nil)
		if w.Code != 200 || !strings.HasPrefix(w.Header().Get("Content-Type"), "text/javascript") || w.Body.Len() == 0 {
			t.Errorf("asset %s: %d %q", s[1], w.Code, w.Header().Get("Content-Type"))
		}
	}
	init := e.do("GET", "/api/v1/docs/init.js", nil).Body.String()
	if !strings.Contains(init, `"/api/v1/openapi.yaml"`) {
		t.Error("init does not point at the served spec")
	}
	// HEAD, conditional GET, unknown asset, wrong method.
	hd := e.do("HEAD", "/api/v1/docs", nil)
	if hd.Code != 200 || hd.Body.Len() != 0 || hd.Header().Get("Content-Length") == "" {
		t.Errorf("HEAD docs: %d len=%d", hd.Code, hd.Body.Len())
	}
	if w := e.do("GET", "/api/v1/docs", map[string]string{"If-None-Match": page.Header().Get("ETag")}); w.Code != 304 {
		t.Errorf("conditional GET: %d", w.Code)
	}
	if w := e.do("GET", "/api/v1/docs/nope.js", nil); w.Code != 404 {
		t.Errorf("unknown asset: %d", w.Code)
	}
	if w := e.do("GET", "/api/v1/docs/", nil); w.Code != 200 {
		t.Errorf("trailing slash: %d", w.Code)
	}
	if w := e.do("POST", "/api/v1/docs", nil); w.Code != 405 {
		t.Errorf("POST docs: %d", w.Code)
	}
	// The docs can be left out.
	e2 := t16New(t, func(o *Options) { o.DisableDocs = true })
	if w := e2.do("GET", "/api/v1/docs", nil); w.Code != 404 {
		t.Errorf("DisableDocs: %d", w.Code)
	}
}

func TestSpecSync(t *testing.T) {
	dir := t.TempDir()
	out := filepath.Join(dir, "out.yaml")
	if err := os.WriteFile(out, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, specDir := range []string{"", filepath.Join(dir, "missing")} {
		if _, err := specsync.Sync(specDir, out); err != nil {
			t.Fatalf("skip case %q: %v", specDir, err)
		}
		if b, _ := os.ReadFile(out); string(b) != "keep" {
			t.Fatalf("skip case %q modified the file", specDir)
		}
	}
	if err := os.WriteFile(filepath.Join(dir, specsync.SpecFile), []byte("openapi: 3.1.0\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := specsync.Sync(dir, out); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(out); string(b) != "openapi: 3.1.0\n" {
		t.Fatalf("not copied: %q", b)
	}
}

func TestErrorLegacyFieldFollowsRoutingPath(t *testing.T) {
	e := t16New(t)
	// Escaped slash: chi routes on RawPath, which is no legacy route.
	r := httptest.NewRequest("GET", "/api%2Fv1/stats", nil)
	w := httptest.NewRecorder()
	e.rt.Handler().ServeHTTP(w, r)
	if w.Code != 404 {
		t.Fatalf("status %d", w.Code)
	}
	if b := t16Body(t, w); b["error"] != nil {
		t.Errorf("escaped path answered as a legacy route: %v", b)
	}
	// A real legacy 404 keeps the mirror.
	w = e.do("GET", "/api/v1/meeting", nil)
	if b := t16Body(t, w); w.Code != 404 || b["error"] == nil {
		t.Errorf("legacy 404: %d %v", w.Code, b)
	}
}
