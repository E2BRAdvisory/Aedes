package middleware

import (
	"net/http/httptest"
	"strings"
	"testing"
)

func TestCORS(t *testing.T) {
	mw, err := CORS([]string{"https://App.example", "http://localhost:5173"})
	h := t05Must(t, mw, err)(t05OK())
	acao := func(r *httptest.ResponseRecorder) string { return r.Header().Get("Access-Control-Allow-Origin") }

	t.Run("allowed simple request", func(t *testing.T) {
		rec := t05Do(h, "GET", "/api/v1/stats", map[string]string{"Origin": "https://app.example"})
		if acao(rec) != "https://app.example" || rec.Header().Get("Access-Control-Allow-Credentials") != "false" {
			t.Errorf("headers: %v", rec.Header())
		}
		if !strings.Contains(rec.Header().Get("Access-Control-Expose-Headers"), "Retry-After") || rec.Header().Get("Vary") == "" {
			t.Errorf("expose/vary: %v", rec.Header())
		}
	})
	t.Run("disallowed origin", func(t *testing.T) {
		rec := t05Do(h, "GET", "/api/v1/stats", map[string]string{"Origin": "https://evil.example"})
		if acao(rec) != "" || rec.Code != 200 {
			t.Errorf("code %d, headers %v", rec.Code, rec.Header())
		}
	})
	t.Run("preflight disallowed is bare 204", func(t *testing.T) {
		rec := t05Do(h, "OPTIONS", "/api/v1/ai/chat/completions", map[string]string{"Origin": "https://evil.example", "Access-Control-Request-Method": "POST"})
		if rec.Code != 204 {
			t.Fatalf("code %d", rec.Code)
		}
		for k := range rec.Header() {
			if strings.HasPrefix(k, "Access-Control-") && k != "Access-Control-Request-Method" {
				t.Errorf("unexpected %s", k)
			}
		}
	})
	t.Run("preflight AI allows BYOK headers", func(t *testing.T) {
		rec := t05Do(h, "OPTIONS", "/api/v1/ai/chat/completions", map[string]string{"Origin": "http://localhost:5173", "Access-Control-Request-Method": "POST"})
		if rec.Code != 204 || acao(rec) != "http://localhost:5173" {
			t.Fatalf("code %d %v", rec.Code, rec.Header())
		}
		if !strings.Contains(rec.Header().Get("Access-Control-Allow-Headers"), "X-Aedes-BYOK-Key") ||
			rec.Header().Get("Access-Control-Allow-Methods") != "GET, POST, OPTIONS" ||
			rec.Header().Get("Access-Control-Max-Age") != "600" {
			t.Errorf("headers %v", rec.Header())
		}
	})
	t.Run("preflight non-AI has no BYOK", func(t *testing.T) {
		rec := t05Do(h, "OPTIONS", "/api/v1/join", map[string]string{"Origin": "http://localhost:5173", "Access-Control-Request-Method": "POST"})
		if strings.Contains(rec.Header().Get("Access-Control-Allow-Headers"), "BYOK") {
			t.Errorf("headers %v", rec.Header())
		}
	})
	t.Run("outside api untouched", func(t *testing.T) {
		rec := t05Do(h, "GET", "/ws", map[string]string{"Origin": "https://app.example"})
		if acao(rec) != "" || rec.Header().Get("Vary") != "" {
			t.Errorf("headers %v", rec.Header())
		}
	})
	t.Run("never wildcard", func(t *testing.T) {
		if _, err := CORS([]string{"*"}); err == nil {
			t.Error("wildcard accepted")
		}
		mw, err := CORS(nil)
		rec := t05Do(t05Must(t, mw, err)(t05OK()), "GET", "/api/v1/x", map[string]string{"Origin": "https://app.example"})
		if acao(rec) != "" {
			t.Error("empty list must allow nothing")
		}
	})
}

func TestCORSOriginMatrix(t *testing.T) {
	mw, err := CORS([]string{"https://good.example"})
	h := t05Must(t, mw, err)(t05OK())
	cases := []struct {
		origin string
		want   bool
	}{
		{"https://GOOD.example", true},
		{"https://good.example:443", true},
		{"https://good.example.evil.com", false},
		{"https://evilgood.example", false},
		{"null", false},
		{"https://user@good.example", false},
		{"https://good.example/", true},
		{"http://good.example", false},
	}
	for _, c := range cases {
		rec := t05Do(h, "GET", "/api/v1/x", map[string]string{"Origin": c.origin})
		if got := rec.Header().Get("Access-Control-Allow-Origin") != ""; got != c.want {
			t.Errorf("origin %q allowed=%v, want %v", c.origin, got, c.want)
		}
		if !strings.Contains(rec.Header().Get("Vary"), "Origin") {
			t.Errorf("origin %q: no Vary: Origin", c.origin)
		}
	}
	rec := t05Do(h, "OPTIONS", "/api/v1/x", map[string]string{"Origin": "https://evil.example", "Access-Control-Request-Method": "GET"})
	if !strings.Contains(rec.Header().Get("Vary"), "Origin") {
		t.Errorf("rejected preflight Vary = %q", rec.Header().Get("Vary"))
	}
}
