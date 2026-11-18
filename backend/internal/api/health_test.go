package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

func t19Router(h *Health, metrics http.Handler) *Router {
	rt := NewRouter(Options{Guard: NewGuard(config.APIConfig{}, nil), DisableDocs: true})
	if h != nil {
		RegisterHealth(rt, h)
	}
	if metrics != nil {
		RegisterMetrics(rt, metrics)
	}
	return rt
}

func t19Get(rt *Router, method, path string) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	rt.Handler().ServeHTTP(rec, httptest.NewRequest(method, path, nil))
	return rec
}

func t19Ready(t *testing.T, rec *httptest.ResponseRecorder) ReadinessResponse {
	t.Helper()
	var r ReadinessResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &r); err != nil {
		t.Fatalf("body %q: %v", rec.Body.String(), err)
	}
	return r
}

func TestHealthLiveness(t *testing.T) {
	// Every readiness input is broken and a dependency hangs: liveness is still 200 and instant.
	block := make(chan struct{})
	defer close(block)
	h := NewHealth(HealthOptions{
		Draining:     func() bool { return true },
		ConfigStatus: func() config.ReloadStatus { return config.ReloadStatus{OK: false, Err: errors.New("secret detail")} },
		OIDCPending:  func() bool { return true },
		Optional:     []*OptionalCheck{{Name: "ai", Fn: func(context.Context) CheckState { <-block; return CheckOK }}},
	})
	rt := t19Router(h, nil)
	for _, m := range []string{http.MethodGet, http.MethodHead} {
		start := time.Now()
		rec := t19Get(rt, m, "/healthz")
		if rec.Code != 200 || time.Since(start) > 200*time.Millisecond {
			t.Fatalf("%s /healthz = %d in %v", m, rec.Code, time.Since(start))
		}
		if m == http.MethodGet && strings.TrimSpace(rec.Body.String()) != `{"status":"ok"}` {
			t.Errorf("body %q", rec.Body.String())
		}
		if rec.Header().Get("Cache-Control") != "no-store" {
			t.Error("missing no-store")
		}
	}
}

func TestReadyStates(t *testing.T) {
	failed := config.ReloadStatus{OK: false, Err: errors.New("auth.secret=hunter2 invalid")}
	cases := []struct {
		name       string
		o          HealthOptions
		wantCode   int
		wantStatus string
		check      string
		state      CheckState
	}{
		{"ready", HealthOptions{ConfigStatus: func() config.ReloadStatus { return config.ReloadStatus{OK: true} }}, 200, "ready", "config", CheckOK},
		{"zero options", HealthOptions{}, 200, "ready", "rooms", CheckOK},
		{"draining", HealthOptions{Draining: func() bool { return true }}, 503, "not_ready", "rooms", CheckDraining},
		{"config reload failed", HealthOptions{ConfigStatus: func() config.ReloadStatus { return failed }}, 503, "not_ready", "config", CheckFailed},
		{"oidc pending", HealthOptions{OIDCPending: func() bool { return true }}, 503, "not_ready", "oidc", CheckFailed},
		{"oidc ready", HealthOptions{OIDCPending: func() bool { return false }}, 200, "ready", "oidc", CheckOK},
		{"optional degraded stays ready", HealthOptions{Optional: []*OptionalCheck{{Name: "ai", Fn: func(context.Context) CheckState { return CheckDegraded }}}}, 200, "ready", "ai", CheckDegraded},
		{"optional failed stays ready", HealthOptions{Optional: []*OptionalCheck{{Name: "turn", Fn: func(context.Context) CheckState { return CheckFailed }}}}, 200, "ready", "turn", CheckFailed},
		{"optional panic stays ready", HealthOptions{Optional: []*OptionalCheck{{Name: "hook", Fn: func(context.Context) CheckState { panic("x") }}}}, 200, "ready", "hook", CheckFailed},
		{"optional unknown state", HealthOptions{Optional: []*OptionalCheck{{Name: "x", Fn: func(context.Context) CheckState { return "weird" }}}}, 200, "ready", "x", CheckDegraded},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			rt := t19Router(NewHealth(c.o), nil)
			rec := t19Get(rt, http.MethodGet, "/readyz")
			if rec.Code != c.wantCode {
				t.Fatalf("code %d, want %d (%s)", rec.Code, c.wantCode, rec.Body)
			}
			r := t19Ready(t, rec)
			if r.Status != c.wantStatus || r.Checks[c.check] != c.state {
				t.Errorf("got %+v, want status %s %s=%s", r, c.wantStatus, c.check, c.state)
			}
			if c.wantCode == 503 && rec.Header().Get("Retry-After") != "2" {
				t.Errorf("Retry-After = %q", rec.Header().Get("Retry-After"))
			}
			if c.wantCode == 200 && rec.Header().Get("Retry-After") != "" {
				t.Error("Retry-After on a 200")
			}
			if strings.Contains(rec.Body.String(), "hunter2") {
				t.Error("config error text leaked")
			}
			if r.Warnings == nil {
				t.Error("warnings must be an array, not null")
			}
		})
	}
}

func TestReadyWarnings(t *testing.T) {
	rt := t19Router(NewHealth(HealthOptions{Warnings: func() []string { return []string{"ai.byok.allow_http is enabled"} }}), nil)
	r := t19Ready(t, t19Get(rt, http.MethodGet, "/readyz"))
	if len(r.Warnings) != 1 || r.Status != "ready" {
		t.Errorf("%+v", r)
	}
}

func TestReadyOptionalCheckNeverBlocks(t *testing.T) {
	block := make(chan struct{})
	var calls atomic.Int32
	h := NewHealth(HealthOptions{
		CheckTimeout: 50 * time.Millisecond,
		Optional: []*OptionalCheck{
			{Name: "ai", Fn: func(context.Context) CheckState { calls.Add(1); <-block; return CheckOK }},
			{Name: "turn", Fn: func(context.Context) CheckState { return CheckOK }},
		},
	})
	rt := t19Router(h, nil)
	start := time.Now()
	rec := t19Get(rt, http.MethodGet, "/readyz")
	if d := time.Since(start); d > time.Second {
		t.Fatalf("readyz took %v", d)
	}
	r := t19Ready(t, rec)
	if rec.Code != 200 || r.Checks["ai"] != CheckDegraded || r.Checks["turn"] != CheckOK {
		t.Fatalf("%d %+v", rec.Code, r)
	}
	// The hanging probe is still running: a second request must not start another one.
	r = t19Ready(t, t19Get(rt, http.MethodGet, "/readyz"))
	if r.Checks["ai"] != CheckDegraded || calls.Load() != 1 {
		t.Errorf("calls = %d, ai = %s", calls.Load(), r.Checks["ai"])
	}
	close(block)
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && h.o.Optional[0].running.Load() {
		time.Sleep(5 * time.Millisecond)
	}
	if h.o.Optional[0].running.Load() {
		t.Error("probe goroutine did not finish")
	}
}

func TestMetricsRoute(t *testing.T) {
	var hits atomic.Int32
	stub := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		_, _ = w.Write([]byte("aedes_build_info 1\n"))
	})

	// Disabled: not registered, a plain 404 (and the id is reserved, so no room can use it).
	rt := t19Router(nil, nil)
	if rec := t19Get(rt, http.MethodGet, "/metrics"); rec.Code != http.StatusNotFound || hits.Load() != 0 {
		t.Errorf("disabled /metrics = %d", rec.Code)
	}
	rt = t19Router(nil, stub)
	if rec := t19Get(rt, http.MethodGet, "/metrics"); rec.Code != 200 || !strings.Contains(rec.Body.String(), "aedes_build_info") {
		t.Errorf("enabled /metrics = %d", rec.Code)
	}
	if rec := t19Get(rt, http.MethodHead, "/metrics"); rec.Code != 200 {
		t.Errorf("HEAD /metrics = %d", rec.Code)
	}
}

func TestHealthRoutesAreReservedRoomIDs(t *testing.T) {
	for _, id := range []string{"healthz", "readyz", "metrics", "HEALTHZ", "Metrics"} {
		if !protocol.IsReservedRoomID(id) {
			t.Errorf("%q is not a reserved room id", id)
		}
	}
}
