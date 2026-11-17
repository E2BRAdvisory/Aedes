package middleware

import (
	"testing"
)

func TestEmbedHeaders(t *testing.T) {
	mw, err := EmbedHeaders(nil)
	if rec := t05Do(t05Must(t, mw, err)(t05OK()), "GET", "/", nil); rec.Header().Get("X-Frame-Options") != "DENY" {
		t.Error("no embed origins: want X-Frame-Options DENY")
	}
	mw, err = EmbedHeaders([]string{"https://a.example"})
	if rec := t05Do(t05Must(t, mw, err)(t05OK()), "GET", "/", nil); rec.Header().Get("X-Frame-Options") != "" {
		t.Error("embed origins set: X-Frame-Options must be omitted")
	}
	for _, bad := range []string{"a.example", "https://a.example/path", "https://u@a.example", "ftp://a.example", "https://*.a.example", ""} {
		if _, err := EmbedHeaders([]string{bad}); err == nil {
			t.Errorf("origin %q accepted", bad)
		}
	}
}
