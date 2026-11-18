package backend_test

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"testing/fstest"

	"github.com/E2BRAdvisory/aedes/backend/internal/api"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/web"
)

// TestPagesShortcutWithRealWeb mounts the real web handler as Shell over an in-memory bundle.
func TestPagesShortcutWithRealWeb(t *testing.T) {
	fsys := fstest.MapFS{
		"index.html":          {Data: []byte("<!doctype html><title>x</title>")},
		"tokens.css":          {Data: []byte(":root{}")},
		"asset-manifest.json": {Data: []byte(`{"a":1}`)},
		"x.wasm":              {Data: []byte("wasm")},
		"favicon.ico":         {Data: []byte("ico")},
	}
	wh := web.New(web.Options{FS: fsys})
	build := func(hasAsset func(string) bool) http.Handler {
		rt := api.NewRouter(api.Options{Guard: api.NewGuard(config.APIConfig{}, nil), Fallback: wh})
		if err := api.RegisterPageHelpers(rt, api.PageHelpersOptions{
			Config: func() *config.Config { return config.Default() }, Shell: wh, HasAsset: hasAsset,
			ActiveMiddleware: []api.Middleware{func(h http.Handler) http.Handler { return h }},
		}); err != nil {
			t.Fatal(err)
		}
		return rt.Handler()
	}
	get := func(h http.Handler, p string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest("GET", p, nil))
		return w
	}
	h := build(wh.HasAsset)
	for p, body := range map[string]string{"/tokens.css": ":root{}", "/asset-manifest.json": `{"a":1}`, "/x.wasm": "wasm", "/favicon.ico": "ico"} {
		if w := get(h, p); w.Code != 200 || w.Body.String() != body {
			t.Errorf("%s: %d %q", p, w.Code, w.Body.String())
		}
	}
	for p, loc := range map[string]string{"/demo": "/join/demo", "/my.room": "/join/my.room", "/index.html": "/join/index.html"} {
		if w := get(h, p); w.Code != 302 || w.Header().Get("Location") != loc {
			t.Errorf("%s: %d %q", p, w.Code, w.Header().Get("Location"))
		}
	}
	// Nil port: dotted segments are never redirected, plain ids still are.
	hn := build(nil)
	if w := get(hn, "/tokens.css"); w.Code != 200 || w.Body.String() != ":root{}" {
		t.Errorf("nil port tokens.css: %d", w.Code)
	}
	if w := get(hn, "/my.room"); w.Code == 302 {
		t.Error("nil port: dotted id redirected")
	}
	if w := get(hn, "/demo"); w.Code != 302 {
		t.Errorf("nil port /demo: %d", w.Code)
	}
}
