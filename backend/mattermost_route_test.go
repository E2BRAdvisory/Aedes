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

// TestMattermostJoinNotServedBySPA: with the SPA handler as the router Fallback,
// /mattermost/join/* is answered by the API route, never by the SPA shell.
func TestMattermostJoinNotServedBySPA(t *testing.T) {
	fsys := fstest.MapFS{"index.html": {Data: []byte("<!doctype html><title>SPA-SHELL</title>")}}
	spa := web.New(web.Options{FS: fsys})
	rt := api.NewRouter(api.Options{Guard: api.NewGuard(config.APIConfig{Enabled: true}, nil), Fallback: spa})
	kr, err := auth.NewKeyring(config.Secret("root-secret-0123456789abcdef0123456789abcdef"))
	if err != nil {
		t.Fatal(err)
	}
	tokens, err := auth.NewServiceTokens(kr)
	if err != nil {
		t.Fatal(err)
	}
	api.RegisterMattermost(rt, api.MattermostOptions{
		IntegrationOptions: api.IntegrationOptions{
			Config: func() config.IntegrationsConfig {
				return config.IntegrationsConfig{Mattermost: config.MattermostConfig{Enabled: true, Token: "t"}}
			},
			PublicURL: func() string { return "https://aedes.example.org" },
		},
		Tokens: tokens, Grants: api.NewJoinGrants(nil),
	})
	w := httptest.NewRecorder()
	rt.Handler().ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/mattermost/join/x", nil))
	if w.Code != http.StatusUnauthorized || strings.Contains(w.Body.String(), "SPA-SHELL") {
		t.Fatalf("status %d body %q: join route not served by the API", w.Code, w.Body.String())
	}
	tok, _, _ := tokens.IssueMattermostRoomToken("room-a")
	w = httptest.NewRecorder()
	rt.Handler().ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/mattermost/join/"+tok, nil))
	if w.Code != http.StatusFound {
		t.Fatalf("valid token: status %d", w.Code)
	}
}
