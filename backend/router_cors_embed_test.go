package backend_test

// The widget of an embedding site reads GET /brand and POST /isWidgetRoomActive from the Aedes origin:
// the real page handlers behind the real middleware.CORSWithWidget, as cmd/server chains them.

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/api"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/httpserver/middleware"
)

func TestRouterWidgetPagesCORS(t *testing.T) {
	const embed = "https://site.example"
	cfg := config.Default()
	cfg.HTTP.Embed.Origins = []string{embed}
	cfg.Brand.Widget = config.StringMap{"room_id": "support"}
	rt := api.NewRouter(api.Options{Guard: api.NewGuard(config.APIConfig{}, nil)})
	if err := api.RegisterPageHelpers(rt, api.PageHelpersOptions{
		HasAsset:         func(string) bool { return false },
		ActiveMiddleware: []api.Middleware{func(h http.Handler) http.Handler { return h }},
		Config:           func() *config.Config { return cfg },
		Shell:            http.NotFoundHandler(), NormalizeOrigins: middleware.NormalizeOrigins,
	}); err != nil {
		t.Fatal(err)
	}
	cors, err := middleware.CORSWithWidget(cfg.HTTP.CORS.Origins, cfg.HTTP.Embed.Origins)
	if err != nil {
		t.Fatal(err)
	}
	h := cors(rt.Handler())
	do := func(method, path, body string, hdr map[string]string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		for k, v := range hdr {
			r.Header.Set(k, v)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	pre := do(http.MethodOptions, "/isWidgetRoomActive", "", map[string]string{
		"Origin": embed, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type"})
	if pre.Code != http.StatusNoContent || pre.Header().Get("Access-Control-Allow-Origin") != embed {
		t.Fatalf("preflight: %d %v", pre.Code, pre.Header())
	}
	w := do(http.MethodPost, "/isWidgetRoomActive", `{"roomId":"support"}`, map[string]string{"Origin": embed, "Content-Type": "application/json"})
	if w.Code != 200 || w.Header().Get("Access-Control-Allow-Origin") != embed || !strings.Contains(w.Body.String(), `"message":false`) {
		t.Fatalf("POST: %d %v %s", w.Code, w.Header(), w.Body.String())
	}
	w = do(http.MethodGet, "/brand", "", map[string]string{"Origin": embed})
	if w.Code != 200 || w.Header().Get("Access-Control-Allow-Origin") != embed || !strings.Contains(w.Body.String(), `"embedOrigins":["https://site.example"]`) {
		t.Fatalf("GET /brand: %d %v %s", w.Code, w.Header(), w.Body.String())
	}
	if w = do(http.MethodGet, "/brand", "", map[string]string{"Origin": "https://evil.example"}); w.Header().Get("Access-Control-Allow-Origin") != "" {
		t.Fatalf("unlisted origin: %v", w.Header())
	}
}
