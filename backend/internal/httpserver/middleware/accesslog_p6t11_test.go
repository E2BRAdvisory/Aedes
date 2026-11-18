package middleware

import (
	"bytes"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// P6-T11: a 5xx marked as deliberate (maintenance) is logged at info, an unmarked one at error.
func TestP6T11AccessLogExpectedStatus(t *testing.T) {
	for _, tc := range []struct {
		name   string
		mark   bool
		level  string
		absent string
	}{
		{"marked", true, "level=INFO", "level=ERROR"},
		{"unmarked", false, "level=ERROR", "level=INFO"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var buf bytes.Buffer
			lg := slog.New(slog.NewTextHandler(&buf, &slog.HandlerOptions{Level: slog.LevelDebug}))
			h := AccessLog(lg)(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				if tc.mark {
					MarkExpectedStatus(w)
				}
				w.WriteHeader(http.StatusServiceUnavailable)
			}))
			h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", "/x", nil))
			if out := buf.String(); !strings.Contains(out, tc.level) || strings.Contains(out, tc.absent) {
				t.Fatalf("log: %s", out)
			}
		})
	}
	MarkExpectedStatus(httptest.NewRecorder()) // not behind AccessLog: a no-op, no panic
}
