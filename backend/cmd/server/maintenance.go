package main

import (
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/httpserver/middleware"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// maintenanceRetry is the Retry-After of the machine-readable maintenance answer; the HTML page
// of internal/web uses the same figure.
const maintenanceRetry = 120 * time.Second

// maintenanceChain is the global middleware of server.maintenance (P6-T11): empty when the flag
// is off, one element when on. It sits inside the security-header and CORS middleware (so every
// answer carries the standard headers and a preflight is still answered) and in front of the
// router, hence before the OIDC guard and the room shortcut: nothing redirects in maintenance.
//
// Per route (see maintenanceKind): /healthz, /readyz and /metrics are untouched; /api/*, /ws and
// the Slack and Mattermost command endpoints answer 503 with the error registry's
// server.unavailable and Retry-After (a client or a bot reads a status and a code, not a page);
// everything else (the SPA shell, /login, /join, /{roomId}, the bundle files...) gets the static
// maintenance page, rendered by the web handler.
func maintenanceChain(cfg *config.Config, logger *slog.Logger, page http.HandlerFunc) []func(http.Handler) http.Handler {
	if !cfg.Server.Maintenance {
		return nil
	}
	logger.Warn("maintenance mode is on: application routes answer 503 (server.maintenance)")
	return []func(http.Handler) http.Handler{func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			kind := maintenanceKind(r.URL.Path)
			if kind != routeOps {
				middleware.MarkExpectedStatus(w) // a deliberate 503 is logged at info, never as a fault
			}
			switch kind {
			case routeOps:
				next.ServeHTTP(w, r)
			case routeMachine:
				middleware.WriteError(w, r, http.StatusServiceUnavailable, protocol.CodeServerUnavailable,
					"service under maintenance", middleware.WithRetryAfter(maintenanceRetry))
			default:
				page(w, r)
			}
		})
	}}
}

type routeKind int

const (
	routePage    routeKind = iota // an application page: the maintenance page
	routeOps                      // health and metrics: not affected
	routeMachine                  // API, WebSocket, chat-bot commands: JSON 503
)

// maintenanceKind classifies a request path. Comparisons are by whole path or first segment,
// never by string prefix.
func maintenanceKind(path string) routeKind {
	switch path {
	case "/healthz", "/readyz", "/metrics":
		return routeOps
	case "/mattermost", "/slack":
		return routeMachine
	}
	first, _, _ := strings.Cut(strings.TrimPrefix(path, "/"), "/")
	switch first {
	case "api", "ws", "slack":
		return routeMachine
	}
	return routePage
}
