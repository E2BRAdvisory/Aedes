package middleware

import (
	"net/http/httptest"
	"strings"
	"testing"
)

func TestCORSWidgetPages(t *testing.T) {
	const embed, other = "https://site.example", "https://app.example"
	mw, err := CORSWithWidget([]string{other}, []string{"https://Site.example/", "http://localhost:5173"})
	h := t05Must(t, mw, err)(t05OK())
	acao := func(r *httptest.ResponseRecorder) string { return r.Header().Get("Access-Control-Allow-Origin") }
	vary := func(r *httptest.ResponseRecorder) string { return strings.Join(r.Header().Values("Vary"), ",") }

	t.Run("simple GET /brand from an embed origin", func(t *testing.T) {
		rec := t05Do(h, "GET", "/brand", map[string]string{"Origin": embed})
		if rec.Code != 200 || acao(rec) != embed || rec.Header().Get("Access-Control-Allow-Credentials") != "false" ||
			!strings.Contains(vary(rec), "Origin") {
			t.Fatalf("%d %v", rec.Code, rec.Header())
		}
	})
	t.Run("POST /isWidgetRoomActive from an embed origin", func(t *testing.T) {
		rec := t05Do(h, "POST", "/isWidgetRoomActive", map[string]string{"Origin": "http://localhost:5173"})
		if rec.Code != 200 || acao(rec) != "http://localhost:5173" || !strings.Contains(vary(rec), "Origin") {
			t.Fatalf("%d %v", rec.Code, rec.Header())
		}
	})
	preflights := []struct{ path, method, methods string }{
		{"/brand", "GET", "GET, OPTIONS"},
		{"/isWidgetRoomActive", "POST", "POST, OPTIONS"},
	}
	for _, p := range preflights {
		t.Run("preflight "+p.path, func(t *testing.T) {
			rec := t05Do(h, "OPTIONS", p.path, map[string]string{
				"Origin": embed, "Access-Control-Request-Method": p.method, "Access-Control-Request-Headers": "content-type",
			})
			if rec.Code != 204 || acao(rec) != embed {
				t.Fatalf("%d %v", rec.Code, rec.Header())
			}
			hd := rec.Header()
			if hd.Get("Access-Control-Allow-Methods") != p.methods || hd.Get("Access-Control-Allow-Headers") != "Content-Type" ||
				hd.Get("Access-Control-Allow-Credentials") != "false" || hd.Get("Access-Control-Max-Age") != "600" ||
				!strings.Contains(vary(rec), "Origin") {
				t.Fatalf("headers %v", hd)
			}
			if strings.Contains(hd.Get("Access-Control-Allow-Headers"), "Authorization") || strings.Contains(hd.Get("Access-Control-Allow-Headers"), "BYOK") {
				t.Fatalf("too many headers allowed: %v", hd)
			}
		})
	}
	t.Run("cors.origins is not widened to the widget pages", func(t *testing.T) {
		for _, p := range []string{"/brand", "/isWidgetRoomActive"} {
			rec := t05Do(h, "GET", p, map[string]string{"Origin": other})
			if acao(rec) != "" || !strings.Contains(vary(rec), "Origin") {
				t.Errorf("%s: %v", p, rec.Header())
			}
			pre := t05Do(h, "OPTIONS", p, map[string]string{"Origin": other, "Access-Control-Request-Method": "POST"})
			if pre.Code != 204 || acao(pre) != "" || pre.Header().Get("Access-Control-Allow-Methods") != "" {
				t.Errorf("%s preflight: %d %v", p, pre.Code, pre.Header())
			}
		}
	})
	t.Run("embed origins are not widened to /api/v1", func(t *testing.T) {
		rec := t05Do(h, "GET", "/api/v1/stats", map[string]string{"Origin": embed})
		if acao(rec) != "" {
			t.Fatalf("%v", rec.Header())
		}
	})
	t.Run("other paths outside /api/v1 stay untouched", func(t *testing.T) {
		for _, p := range []string{"/buttons", "/themes", "/stats", "/isRoomActive", "/brand/", "/brand/x", "/isWidgetRoomActive/", "/ws", "/Brand"} {
			rec := t05Do(h, "GET", p, map[string]string{"Origin": embed})
			if acao(rec) != "" || rec.Header().Get("Vary") != "" {
				t.Errorf("%s: %v", p, rec.Header())
			}
		}
	})
	t.Run("origin matrix", func(t *testing.T) {
		for origin, want := range map[string]bool{
			"https://SITE.example": true, "https://site.example:443": true, "http://site.example": false,
			"https://site.example.evil.com": false, "null": false, "https://user@site.example": false, "*": false, "": false,
		} {
			hd := map[string]string{}
			if origin != "" {
				hd["Origin"] = origin
			}
			rec := t05Do(h, "GET", "/brand", hd)
			if got := acao(rec) != ""; got != want {
				t.Errorf("origin %q allowed=%v, want %v", origin, got, want)
			}
		}
	})
	t.Run("no embed origins: nothing on the widget pages", func(t *testing.T) {
		mw, err := CORSWithWidget([]string{other}, nil)
		rec := t05Do(t05Must(t, mw, err)(t05OK()), "GET", "/brand", map[string]string{"Origin": other})
		if acao(rec) != "" {
			t.Fatalf("%v", rec.Header())
		}
	})
	t.Run("wildcard and junk are refused", func(t *testing.T) {
		for _, bad := range []string{"*", "https://*.example", "not an origin"} {
			if _, err := CORSWithWidget(nil, []string{bad}); err == nil {
				t.Errorf("%q accepted", bad)
			}
		}
	})
	t.Run("CORS(origins) keeps the old behaviour on /brand", func(t *testing.T) {
		mw, err := CORS([]string{embed})
		rec := t05Do(t05Must(t, mw, err)(t05OK()), "GET", "/brand", map[string]string{"Origin": embed})
		if acao(rec) != "" { // cors.origins never reaches the widget pages
			t.Fatalf("%v", rec.Header())
		}
	})
}
