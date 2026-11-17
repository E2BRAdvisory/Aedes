package apitest_test

import (
	"fmt"
	"net/http"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/api"
	"github.com/E2BRAdvisory/aedes/backend/internal/api/apitest"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

type t16Rec struct {
	testing.TB
	errs []string
}

func (r *t16Rec) Helper()                   {}
func (r *t16Rec) Log(...any)                {}
func (r *t16Rec) Errorf(f string, a ...any) { r.errs = append(r.errs, fmt.Sprintf(f, a...)) }

func t16Router() *api.Router {
	g := api.NewGuard(config.APIConfig{Enabled: true, Keys: config.APIKeys{{Name: "k", Key: "test-api-key-0123456789abcdefghijklmnop"}}}, nil)
	return api.NewRouter(api.Options{Guard: g})
}

func TestRequireLegacyAuthAcceptsProtectedRoutes(t *testing.T) {
	rt := t16Router()
	h := func(w http.ResponseWriter, r *http.Request) {}
	rt.Protect("stats").Get("/api/v1/stats", h)
	rt.Protect("token").Post("/api/v1/token", h)
	rec := &t16Rec{TB: t}
	apitest.RequireLegacyAuth(rec, rt)
	if len(rec.errs) != 0 {
		t.Fatalf("%v", rec.errs)
	}
}

func TestRequireLegacyAuthCatchesUnprotectedRoute(t *testing.T) {
	rt := t16Router()
	h := func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(200) }
	rt.Legacy.Get("/api/v1/meetings", h) // forgot Protect
	rt.Legacy.Get("/api/v1/activeRooms", h)
	rec := &t16Rec{TB: t}
	apitest.RequireLegacyAuth(rec, rt, "/api/v1/activeRooms")
	if len(rec.errs) != 1 {
		t.Fatalf("errors %v", rec.errs)
	}
	rec = &t16Rec{TB: t}
	apitest.RequireLegacyAuth(rec, rt, "/api/v1/activeRooms", "/api/v1/gone")
	if len(rec.errs) != 2 {
		t.Fatalf("stale exception not reported: %v", rec.errs)
	}
}
