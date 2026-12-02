package middleware

import (
	"strings"
	"testing"
)

// P6-T12: the browser error reporter origin opens connect-src only, only when given, and nothing else.
func TestP6T12CSPErrorReportOrigin(t *testing.T) {
	csp := func(c SecurityHeadersConfig) string {
		mw, err := SecurityHeaders(c)
		rec := t05Do(t05Must(t, mw, err)(t05OK()), "GET", "/", nil)
		return rec.Header().Get("Content-Security-Policy")
	}
	off := csp(SecurityHeadersConfig{PublicURL: "https://meet.example.com"})
	if strings.Contains(off, "ingest") {
		t.Fatalf("origin leaked while off: %s", off)
	}
	on := csp(SecurityHeadersConfig{PublicURL: "https://meet.example.com", ErrorReportOrigin: "https://o1.ingest.example.org"})
	if got := t05Directive(on, "connect-src"); got != "connect-src 'self' wss://meet.example.com https://o1.ingest.example.org" {
		t.Errorf("connect-src = %q", got)
	}
	if strings.Count(on, "o1.ingest.example.org") != 1 {
		t.Errorf("the origin must appear in connect-src only: %s", on)
	}
	for _, d := range []string{"default-src", "script-src", "img-src", "style-src", "frame-src", "form-action"} {
		if t05Directive(on, d) != t05Directive(off, d) {
			t.Errorf("%s changed", d)
		}
	}
	// Umami and the reporter on the same origin: one token.
	both := csp(SecurityHeadersConfig{PublicURL: "https://meet.example.com", AnalyticsOrigin: "https://x.example.org", ErrorReportOrigin: "https://x.example.org"})
	if got := t05Directive(both, "connect-src"); strings.Count(got, "https://x.example.org") != 1 {
		t.Errorf("duplicate source: %q", got)
	}
	for _, bad := range []string{"*", "https:", "https://a.example; script-src *", "https://x y"} {
		if _, err := SecurityHeaders(SecurityHeadersConfig{ErrorReportOrigin: bad}); err == nil {
			t.Errorf("origin %q accepted", bad)
		}
	}
}
