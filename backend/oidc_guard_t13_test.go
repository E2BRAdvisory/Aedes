package backend_test

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/E2BRAdvisory/aedes/backend/internal/api"
	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/web"
)

// TestGuardedPagesFollowTheWebHandler checks every spelling of a guarded page that
// the real web handler serves as an app page: each must be guarded too (P1-T13).
func TestGuardedPagesFollowTheWebHandler(t *testing.T) {
	wh := web.New(web.Options{FS: fstest.MapFS{"index.html": {Data: []byte("<html>{{ .Title }}</html>")}, "assets/ok-1.js": {Data: []byte("ok")}}})
	cfg := config.Default()
	cfg.Auth.OIDC = config.OIDCConfig{
		Enabled: true, Required: true, Issuer: "http://127.0.0.1:1", ClientID: "c", ClientSecret: "s",
		RedirectURL: "https://aedes.example/auth/callback", Scopes: []string{"openid"},
	}
	kr, err := auth.NewKeyring(config.Secret("t13-root-secret-0123456789abcdef-0123456789"))
	if err != nil {
		t.Fatal(err)
	}
	sessions, err := auth.NewSessionManager(kr)
	if err != nil {
		t.Fatal(err)
	}
	tokens, err := auth.NewServiceTokens(kr)
	if err != nil {
		t.Fatal(err)
	}
	rp, err := auth.NewOIDC(cfg.Auth.OIDC, nil, kr) // never started: not ready, which does not change the guard
	if err != nil {
		t.Fatal(err)
	}
	rt := api.NewRouter(api.Options{Guard: api.NewGuard(config.APIConfig{}, nil), Fallback: wh})
	mw := []api.Middleware{func(h http.Handler) http.Handler { return h }}
	if _, err := api.RegisterOIDCPages(rt, api.OIDCPagesOptions{OIDC: rp, Sessions: sessions, Tokens: tokens,
		Config: func() *config.Config { return cfg }, Shell: wh, ServiceTokenMiddleware: mw, FlowMiddleware: mw}); err != nil {
		t.Fatal(err)
	}
	served := 0
	for _, base := range []string{"/", "/newcall", "/activeRooms", "/customizeRoom"} {
		for _, p := range []string{base, base + "/", base + "//", "/" + base, "//" + base, strings.ToUpper(base), base + "/index.html", "/index.html",
			base + "/.", base + "%2F", "/%6e%65wcall", "/newcall%2f", base + "?x=1", base + "/?x=1", base + "#f"} {
			direct := httptest.NewRecorder()
			wh.ServeHTTP(direct, httptest.NewRequest(http.MethodGet, p, nil))
			if direct.Code != 200 || !strings.Contains(direct.Header().Get("Content-Type"), "text/html") {
				continue // the web handler does not serve it as a page
			}
			served++
			w := httptest.NewRecorder()
			rt.Handler().ServeHTTP(w, httptest.NewRequest(http.MethodGet, p, nil))
			if w.Code != http.StatusFound || !strings.HasPrefix(w.Header().Get("Location"), "/auth/login?returnTo=") {
				t.Errorf("%q is a page for the web handler but not guarded: %d", p, w.Code)
			}
		}
	}
	if served < 12 {
		t.Fatalf("only %d spellings were pages; the test is not exercising the guard", served)
	}
}
