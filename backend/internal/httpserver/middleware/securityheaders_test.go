package middleware

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

func t05OK() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte("ok")) })
}

func t05Must(t *testing.T, mw func(http.Handler) http.Handler, err error) func(http.Handler) http.Handler {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
	return mw
}

func t05Do(h http.Handler, method, target string, hdr map[string]string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, target, nil)
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func t05Directive(csp, name string) string {
	for _, p := range strings.Split(csp, "; ") {
		if strings.HasPrefix(p, name+" ") {
			return p
		}
	}
	return ""
}

func TestSecurityHeaders(t *testing.T) {
	mk := func(c SecurityHeadersConfig) http.Handler {
		mw, err := SecurityHeaders(c)
		return t05Must(t, mw, err)(t05OK())
	}
	t.Run("defaults", func(t *testing.T) {
		rec := t05Do(mk(SecurityHeadersConfig{PublicURL: "https://Meet.Example.com"}), "GET", "/", nil)
		csp := rec.Header().Get("Content-Security-Policy")
		for _, want := range []string{
			"default-src 'self'", "script-src 'self' 'wasm-unsafe-eval'", "worker-src 'self' blob:",
			"style-src 'self' 'unsafe-inline'", "media-src 'self' blob: https:",
			"connect-src 'self' wss://meet.example.com", "frame-src https://www.youtube-nocookie.com",
			"font-src 'self'", "object-src 'none'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'",
		} {
			if t05Directive(csp, strings.SplitN(want, " ", 2)[0]) != want {
				t.Errorf("CSP missing %q in %q", want, csp)
			}
		}
		for k, v := range map[string]string{
			"Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
			"Cross-Origin-Opener-Policy": "same-origin-allow-popups",
		} {
			if got := rec.Header().Get(k); got != v {
				t.Errorf("%s = %q, want %q", k, got, v)
			}
		}
		if got := rec.Header().Get("Permissions-Policy"); !strings.Contains(got, "camera=(self)") || !strings.Contains(got, "geolocation=(self)") {
			t.Errorf("Permissions-Policy = %q", got)
		}
		if rec.Header().Get("Strict-Transport-Security") != "" {
			t.Error("HSTS over plain HTTP")
		}
	})
	t.Run("embed origins", func(t *testing.T) {
		rec := t05Do(mk(SecurityHeadersConfig{EmbedOrigins: []string{"https://a.example", "HTTPS://A.example:443", "https://b.example:8443"}}), "GET", "/", nil)
		csp := rec.Header().Get("Content-Security-Policy")
		if got := t05Directive(csp, "frame-ancestors"); got != "frame-ancestors https://a.example https://b.example:8443" {
			t.Errorf("frame-ancestors = %q", got)
		}
		if got := rec.Header().Get("Permissions-Policy"); !strings.Contains(got, `camera=(self "https://a.example" "https://b.example:8443")`) {
			t.Errorf("Permissions-Policy = %q", got)
		}
	})
	t.Run("extras merge without duplicates", func(t *testing.T) {
		rec := t05Do(mk(SecurityHeadersConfig{PublicURL: "http://localhost:3000", CSP: config.CSPConfig{
			ExtraConnectSrc: []string{"ws://localhost:3000", "https://x.example", "https://x.example", "'self'"},
			ExtraImgSrc:     []string{"https://img.example"}},
			ImgHosts: []string{"https://img.example", "https://gravatar.com"}}), "GET", "/", nil)
		csp := rec.Header().Get("Content-Security-Policy")
		if got := t05Directive(csp, "connect-src"); got != "connect-src 'self' ws://localhost:3000 https://x.example" {
			t.Errorf("connect-src = %q", got)
		}
		if got := t05Directive(csp, "img-src"); got != "img-src 'self' data: blob: https://img.example https://gravatar.com" {
			t.Errorf("img-src = %q", got)
		}
	})
	t.Run("hsts", func(t *testing.T) {
		cases := []struct {
			name string
			cfg  SecurityHeadersConfig
			hdr  map[string]string
			addr string
			want bool
		}{
			{"direct tls config", SecurityHeadersConfig{TLS: true}, nil, "203.0.113.5:1", true},
			{"xfp from trusted", SecurityHeadersConfig{TrustedProxies: []string{"10.0.0.0/8"}}, map[string]string{"X-Forwarded-Proto": "https"}, "10.1.1.1:1", true},
			{"xfp from untrusted", SecurityHeadersConfig{TrustedProxies: []string{"10.0.0.0/8"}}, map[string]string{"X-Forwarded-Proto": "https"}, "203.0.113.5:1", false},
			{"xfp http", SecurityHeadersConfig{TrustedProxies: []string{"10.0.0.0/8"}}, map[string]string{"X-Forwarded-Proto": "http"}, "10.1.1.1:1", false},
			{"no trusted proxies", SecurityHeadersConfig{}, map[string]string{"X-Forwarded-Proto": "https"}, "10.1.1.1:1", false},
		}
		for _, c := range cases {
			mw, err := SecurityHeaders(c.cfg)
			h := t05Must(t, mw, err)(t05OK())
			req := httptest.NewRequest("GET", "/", nil)
			req.RemoteAddr = c.addr
			for k, v := range c.hdr {
				req.Header.Set(k, v)
			}
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if got := rec.Header().Get("Strict-Transport-Security") != ""; got != c.want {
				t.Errorf("%s: HSTS = %v, want %v", c.name, got, c.want)
			}
		}
	})
	t.Run("injection refused", func(t *testing.T) {
		for _, c := range []SecurityHeadersConfig{
			{CSP: config.CSPConfig{ExtraScriptSrc: []string{"https://a.example; script-src *"}}},
			{CSP: config.CSPConfig{ExtraFontSrc: []string{"a b"}}},
			{EmbedOrigins: []string{"https://a.example; x"}},
			{EmbedOrigins: []string{"*"}},
			{PublicURL: "ftp://x"},
			{TrustedProxies: []string{"nope"}},
		} {
			if _, err := SecurityHeaders(c); err == nil {
				t.Errorf("config %+v accepted", c)
			}
		}
	})
	t.Run("survive recover 500", func(t *testing.T) {
		sh, err := SecurityHeaders(SecurityHeadersConfig{})
		cors, err2 := CORS([]string{"https://a.example"})
		logger, _ := t04Logger(t)
		boom := http.HandlerFunc(func(http.ResponseWriter, *http.Request) { panic("boom") })
		h := RequestID()(Recover(logger)(t05Must(t, sh, err)(t05Must(t, cors, err2)(boom))))
		rec := t05Do(h, "GET", "/api/v1/x", map[string]string{"Origin": "https://a.example"})
		if rec.Code != 500 {
			t.Fatalf("status %d", rec.Code)
		}
		if rec.Header().Get("Content-Security-Policy") == "" || rec.Header().Get("Access-Control-Allow-Origin") != "https://a.example" {
			t.Errorf("headers lost after panic: %v", rec.Header())
		}
	})
}

func TestSecurityHeadersSourceHardening(t *testing.T) {
	bad := map[string]string{"form feed": "a\fb", "vtab": "a\vb", "nul": "a\x00b", "del": "a\x7fb", "non ascii": "https://é.example"}
	for n, v := range bad {
		if _, err := SecurityHeaders(SecurityHeadersConfig{CSP: config.CSPConfig{ExtraFontSrc: []string{v}}}); err == nil {
			t.Errorf("%s accepted", n)
		}
	}
	for _, v := range []string{"*", "'unsafe-inline'", "'unsafe-eval'", "data:", "blob:", "http:", "https:"} {
		if _, err := SecurityHeaders(SecurityHeadersConfig{CSP: config.CSPConfig{ExtraScriptSrc: []string{v}}}); err == nil {
			t.Errorf("script-src %q accepted", v)
		}
	}
	if _, err := SecurityHeaders(SecurityHeadersConfig{CSP: config.CSPConfig{ExtraImgSrc: []string{"*", "https:"}}}); err != nil {
		t.Errorf("img extras restricted: %v", err)
	}
}

func TestSecurityHeadersHTTPPublicURLUsesWS(t *testing.T) {
	mw, err := SecurityHeaders(SecurityHeadersConfig{PublicURL: "http://dev.example:3000"})
	rec := t05Do(t05Must(t, mw, err)(t05OK()), "GET", "/", nil)
	if got := t05Directive(rec.Header().Get("Content-Security-Policy"), "connect-src"); got != "connect-src 'self' ws://dev.example:3000" {
		t.Errorf("connect-src = %q", got)
	}
}

// P6-T11: the Umami origin is added to script-src and connect-src, only when given, only that
// origin, and nowhere else.
func TestP6T11CSPAnalyticsOrigin(t *testing.T) {
	csp := func(c SecurityHeadersConfig) string {
		mw, err := SecurityHeaders(c)
		rec := t05Do(t05Must(t, mw, err)(t05OK()), "GET", "/", nil)
		return rec.Header().Get("Content-Security-Policy")
	}
	off := csp(SecurityHeadersConfig{PublicURL: "https://meet.example.com"})
	if strings.Contains(off, "umami") {
		t.Fatalf("origin leaked while off: %s", off)
	}
	on := csp(SecurityHeadersConfig{PublicURL: "https://meet.example.com", AnalyticsOrigin: "https://umami.example.org"})
	if got := t05Directive(on, "script-src"); got != "script-src 'self' 'wasm-unsafe-eval' https://umami.example.org" {
		t.Errorf("script-src = %q", got)
	}
	if got := t05Directive(on, "connect-src"); got != "connect-src 'self' wss://meet.example.com https://umami.example.org" {
		t.Errorf("connect-src = %q", got)
	}
	if strings.Count(on, "umami.example.org") != 2 {
		t.Errorf("the origin must appear in exactly two directives: %s", on)
	}
	if strings.Contains(on, "'unsafe-inline'") && strings.Contains(t05Directive(on, "script-src"), "'unsafe-inline'") {
		t.Errorf("script-src has unsafe-inline")
	}
	// Everything else is unchanged.
	for _, d := range []string{"default-src", "img-src", "style-src", "frame-src", "form-action"} {
		if t05Directive(on, d) != t05Directive(off, d) {
			t.Errorf("%s changed", d)
		}
	}
	for _, bad := range []string{"*", "https:", "https://a.example; script-src *", "https://x y"} {
		if _, err := SecurityHeaders(SecurityHeadersConfig{AnalyticsOrigin: bad}); err == nil {
			t.Errorf("origin %q accepted", bad)
		}
	}
}
