package backend_test

// CORS belongs to the global chain, before the router: chi runs group
// middleware only for registered endpoints, so a preflight would otherwise end
// in MethodNotAllowed. This test wires the real middleware.CORS around
// api.Router.Handler() (api cannot import httpserver, so it lives here).

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/api"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/httpserver/middleware"
)

func TestRouterPreflightThroughGlobalCORS(t *testing.T) {
	const origin = "https://app.example.com"
	guard := api.NewGuard(config.APIConfig{Enabled: true}, nil)
	rt := api.NewRouter(api.Options{Guard: guard})
	ok := func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) }
	rt.Protect("stats").Get("/api/v1/stats", ok)
	rt.AI.Post("/api/v1/ai/chat/completions", ok)
	cors, err := middleware.CORS([]string{origin})
	if err != nil {
		t.Fatal(err)
	}
	h := cors(rt.Handler())

	do := func(path string, hdr map[string]string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodOptions, path, nil)
		for k, v := range hdr {
			r.Header.Set(k, v)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	cases := []struct {
		name, path, method, reqHeaders, wantHeader string
	}{
		{"legacy", "/api/v1/stats", "GET", "authorization", "Authorization"},
		{"ai with BYOK headers", "/api/v1/ai/chat/completions", "POST",
			"content-type, x-aedes-byok-base-url, x-aedes-byok-key", "X-Aedes-BYOK-Key"},
		{"openapi", "/api/v1/openapi.yaml", "GET", "", ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			hdr := map[string]string{"Origin": origin, "Access-Control-Request-Method": c.method}
			if c.reqHeaders != "" {
				hdr["Access-Control-Request-Headers"] = c.reqHeaders
			}
			w := do(c.path, hdr)
			if w.Code != http.StatusNoContent || w.Header().Get("Access-Control-Allow-Origin") != origin {
				t.Fatalf("%d, ACAO=%q", w.Code, w.Header().Get("Access-Control-Allow-Origin"))
			}
			if !strings.Contains(w.Header().Get("Access-Control-Allow-Methods"), c.method) {
				t.Errorf("Allow-Methods %q", w.Header().Get("Access-Control-Allow-Methods"))
			}
			if !strings.Contains(w.Header().Get("Access-Control-Allow-Headers"), c.wantHeader) {
				t.Errorf("Allow-Headers %q lacks %q", w.Header().Get("Access-Control-Allow-Headers"), c.wantHeader)
			}
		})
	}
	// Not a preflight (no Access-Control-Request-Method) on a route without OPTIONS: 405 JSON with Allow.
	w := do("/api/v1/stats", map[string]string{"Origin": origin})
	if w.Code != http.StatusMethodNotAllowed || !strings.Contains(w.Header().Get("Content-Type"), "json") ||
		!strings.Contains(w.Header().Get("Allow"), "GET") {
		t.Fatalf("plain OPTIONS: %d %q Allow=%q", w.Code, w.Header().Get("Content-Type"), w.Header().Get("Allow"))
	}
}
