package api

import (
	"context"
	"encoding/json"
	"net/http"
	"sync/atomic"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

// CheckState is the value of one entry of ReadinessResponse.checks ([04]).
type CheckState string

// The states of [04] ReadinessResponse.checks.
const (
	CheckOK       CheckState = "ok"
	CheckDegraded CheckState = "degraded"
	CheckDraining CheckState = "draining"
	CheckFailed   CheckState = "failed"
)

// DefaultCheckTimeout bounds every optional check of /readyz.
const DefaultCheckTimeout = 500 * time.Millisecond

// readyRetryAfter is the Retry-After of a 503 (seconds), as for the other draining answers ([01] 5.x).
const readyRetryAfter = "2"

// ReadinessResponse is the body of /readyz ([04] ReadinessResponse).
type ReadinessResponse struct {
	Status   string                `json:"status"` // ready | not_ready
	Checks   map[string]CheckState `json:"checks"`
	Warnings []string              `json:"warnings"`
}

// OptionalCheck probes a dependency that is reported but never makes the service unready
// (AI providers, TURN, webhook endpoint). Fn must honour ctx; a check that does not answer
// within the timeout, or whose previous run is still in flight, is reported as degraded.
type OptionalCheck struct {
	Name string
	Fn   func(ctx context.Context) CheckState

	running atomic.Bool
}

// HealthOptions are the inputs of /readyz. Every field is optional.
type HealthOptions struct {
	// Draining reports that shutdown has started (set by cmd/server before closing the listeners).
	Draining func() bool
	// ConfigStatus is config.Live.Status; nil means "loaded".
	ConfigStatus func() config.ReloadStatus
	// OIDCPending reports a discovery that has not succeeded yet (nil: not configured or ready).
	OIDCPending func() bool
	// Optional dependencies, probed concurrently.
	Optional []*OptionalCheck
	// Warnings are security-relevant configuration notes (never secrets).
	Warnings func() []string
	// CheckTimeout bounds the optional checks (default DefaultCheckTimeout).
	CheckTimeout time.Duration
}

// Health serves /healthz and /readyz.
type Health struct{ o HealthOptions }

// NewHealth builds the handlers.
func NewHealth(o HealthOptions) *Health {
	if o.CheckTimeout <= 0 {
		o.CheckTimeout = DefaultCheckTimeout
	}
	return &Health{o: o}
}

// Liveness answers 200 while the process serves HTTP. It touches nothing else.
func (h *Health) Liveness(w http.ResponseWriter, r *http.Request) {
	writeHealthJSON(w, r, http.StatusOK, struct {
		Status string `json:"status"`
	}{"ok"})
}

// Readiness answers 200 or 503 with the checks. Unready: draining, OIDC discovery pending,
// configuration reload failed. The error text of a failed reload is never exposed.
func (h *Health) Readiness(w http.ResponseWriter, r *http.Request) {
	resp := ReadinessResponse{Status: "ready", Checks: map[string]CheckState{}, Warnings: []string{}}
	unready := false

	resp.Checks["config"] = CheckOK
	if f := h.o.ConfigStatus; f != nil && !f().OK {
		resp.Checks["config"] = CheckFailed
		unready = true
	}
	resp.Checks["rooms"] = CheckOK
	if f := h.o.Draining; f != nil && f() {
		resp.Checks["rooms"] = CheckDraining
		unready = true
	}
	if f := h.o.OIDCPending; f != nil {
		resp.Checks["oidc"] = CheckOK
		if f() {
			resp.Checks["oidc"] = CheckFailed
			unready = true
		}
	}
	for name, st := range h.runOptional(r.Context()) {
		resp.Checks[name] = st
	}
	if f := h.o.Warnings; f != nil {
		if ws := f(); len(ws) > 0 {
			resp.Warnings = ws
		}
	}
	status := http.StatusOK
	if unready {
		resp.Status = "not_ready"
		status = http.StatusServiceUnavailable
		w.Header().Set("Retry-After", readyRetryAfter)
	}
	writeHealthJSON(w, r, status, resp)
}

func (h *Health) runOptional(parent context.Context) map[string]CheckState {
	out := make(map[string]CheckState, len(h.o.Optional))
	if len(h.o.Optional) == 0 {
		return out
	}
	ctx, cancel := context.WithTimeout(parent, h.o.CheckTimeout)
	defer cancel()
	type res struct {
		name string
		st   CheckState
	}
	ch := make(chan res, len(h.o.Optional)) // buffered: a late check never blocks on a gone reader
	pending := 0
	for _, c := range h.o.Optional {
		if c == nil || c.Fn == nil {
			continue
		}
		if !c.running.CompareAndSwap(false, true) { // previous probe still hanging: do not pile up goroutines
			out[c.Name] = CheckDegraded
			continue
		}
		pending++
		go func() { //nolint:contextcheck // ctx is derived from the request and bounds the probe
			defer c.running.Store(false)
			defer func() {
				if recover() != nil {
					ch <- res{c.Name, CheckFailed}
				}
			}()
			ch <- res{c.Name, normalizeState(c.Fn(ctx))}
		}()
	}
	for ; pending > 0; pending-- {
		select {
		case r := <-ch:
			out[r.name] = r.st
		case <-ctx.Done():
			// Whoever has not answered is degraded; its goroutine finishes on its own.
			for _, c := range h.o.Optional {
				if c != nil && c.Fn != nil {
					if _, ok := out[c.Name]; !ok {
						out[c.Name] = CheckDegraded
					}
				}
			}
			return out
		}
	}
	return out
}

func normalizeState(s CheckState) CheckState {
	switch s {
	case CheckOK, CheckDegraded, CheckFailed:
		return s
	}
	return CheckDegraded
}

func writeHealthJSON(w http.ResponseWriter, r *http.Request, status int, v any) {
	hd := w.Header()
	hd.Set("Content-Type", "application/json; charset=utf-8")
	hd.Set("Cache-Control", "no-store")
	hd.Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	if r.Method == http.MethodHead {
		return
	}
	_ = json.NewEncoder(w).Encode(v) // a failed write means the client is gone
}

// RegisterHealth mounts /healthz and /readyz (GET and HEAD) on the Public group. Neither
// route may sit behind a rate-limit class (cmd/server injects none on Public).
func RegisterHealth(rt *Router, h *Health) {
	rt.Public.Get("/healthz", h.Liveness)
	rt.Public.Head("/healthz", h.Liveness)
	rt.Public.Get("/readyz", h.Readiness)
	rt.Public.Head("/readyz", h.Readiness)
}

// RegisterMetrics mounts /metrics on the Public group. Call it only when
// observability.metrics.enabled is true and no separate listener is configured; otherwise
// /metrics stays unregistered and is a plain 404 (it is a reserved room id, so the SPA
// never answers for it). handler already carries the bearer check (observability.Metrics.Handler).
func RegisterMetrics(rt *Router, handler http.Handler) {
	rt.Public.Method(http.MethodGet, "/metrics", handler)
	rt.Public.Method(http.MethodHead, "/metrics", handler)
}
