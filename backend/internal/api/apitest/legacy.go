// Package apitest holds checks that every package registering REST routes can
// run in its own tests.
package apitest

import (
	"net/http"
	"net/http/httptest"
	"regexp"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/api"
	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
)

var param = regexp.MustCompile(`\{[^}]*\}`)

// RequireLegacyAuth walks rt and fails when a legacy route (/api/v1/{stats,
// token,meetings,meeting,join,activeRooms}) answers a request without an API
// key with anything but 401. public lists the patterns that are public on
// purpose (activeRooms, [04]); they are not probed. It also fails when a
// public entry matches no registered legacy route (stale exceptions).
func RequireLegacyAuth(t testing.TB, rt *api.Router, public ...string) {
	t.Helper()
	pub := map[string]bool{}
	for _, p := range public {
		pub[p] = false
	}
	n := 0
	for _, r := range rt.Routes() {
		if !logging.IsLegacyAPIPath(r.Pattern) {
			continue
		}
		if _, ok := pub[r.Pattern]; ok {
			pub[r.Pattern] = true
			continue
		}
		n++
		path := param.ReplaceAllString(r.Pattern, "x")
		w := httptest.NewRecorder()
		rt.Handler().ServeHTTP(w, httptest.NewRequest(r.Method, path, nil))
		if w.Code != http.StatusUnauthorized {
			t.Errorf("%s %s answers %d without an API key, want 401 (register it with Router.Protect)", r.Method, r.Pattern, w.Code)
		}
	}
	for p, seen := range pub {
		if !seen {
			t.Errorf("public exception %q matches no registered legacy route", p)
		}
	}
	if n == 0 && len(public) == 0 {
		t.Log("no legacy route registered")
	}
}
