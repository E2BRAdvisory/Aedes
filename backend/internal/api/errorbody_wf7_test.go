package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// A body that cannot be marshalled is answered with the registry's `internal` error (JSON
// with a stable code), not with plain text, and nothing of the cause reaches the client.
func TestMarshalFailureUsesTheErrorRegistry(t *testing.T) {
	bad := map[string]any{"x": make(chan int)}
	for name, write := range map[string]func(http.ResponseWriter, *http.Request){
		"writeJSON":     func(w http.ResponseWriter, r *http.Request) { writeJSON(w, r, bad) },
		"writeETagJSON": func(w http.ResponseWriter, r *http.Request) { writeETagJSON(w, r, bad) },
	} {
		t.Run(name, func(t *testing.T) {
			rec := httptest.NewRecorder()
			write(rec, httptest.NewRequest(http.MethodGet, "/api/v1/stats", nil))
			if rec.Code != http.StatusInternalServerError {
				t.Fatalf("status %d", rec.Code)
			}
			if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
				t.Fatalf("Content-Type %q", ct)
			}
			var body map[string]any
			if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
				t.Fatalf("body %q is not JSON: %v", rec.Body.String(), err)
			}
			if body["code"] != "internal" || strings.Contains(rec.Body.String(), "chan") {
				t.Fatalf("body %s", rec.Body.String())
			}
		})
	}
}
