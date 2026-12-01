package main

import (
	"context"
	"log/slog"
	"net/http"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/api"
	"github.com/E2BRAdvisory/aedes/backend/internal/httpserver/middleware"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// shutdown.go is the room and signaling half of the graceful shutdown ([01] 3.9, [02] 4.8). The order, which the
// serve loop of main.go completes with the HTTP drain, the webhook flush and the closers:
//
//	t+0   draining = true: /readyz 503, /ws and POST /api/v1/session/connect-token 503 with Retry-After: 2
//	      (drainingStatus marks them as expected: they are not server faults and never reach Sentry)
//	      the hubs are told: session.shutdown{reason, message, reconnectAfterMs in [1000, 5000], per connection}
//	t+1 s the hubs close their peers with 4010 and publish PeerLeft{server_shutdown} (webhook `disconnect`)
//	      the connections that are in no room (still in the handshake, in the prejoin) are told and closed by the handler
//	      the dispatcher stops: the workers of the signaling are gone
//	<= t+6 s a hub that has not finished by then is abandoned and logged, never waited for
//
// Why the hubs go first and the handler second: a hub that closes its peers decides the reason of their departure (a
// session that the handler ended first would leave the room with `left`, not `server_shutdown`), and it knows its lobby
// waiters and the sessions in resume grace, which the handler only sees as connections. What the hubs did not reach is
// the handler's: its Shutdown tells those connections, waits the flush only if there is one to tell, closes them with
// 4010 and ends every session. The dispatcher and the AI handlers are closed last of the three, so that the hubs have
// answered what they had accepted and the connections have gone before the requests in flight are cancelled.

// shutdownMessage is the human text of session.shutdown (the clients show it to the user).
const shutdownMessage = "The server is restarting."

// hubDrainBudget is the share of server.shutdown_timeout that the hubs and the signaling handler may use together:
// 6 of the 10 s of [01] 3.9, leaving the HTTP drain and the webhook flush their part before the hard exit.
func hubDrainBudget(total time.Duration) time.Duration { return total * 6 / 10 }

// httpDrainLeft is what the HTTP drain may still use of the 9/10 mark of server.shutdown_timeout ([01] 3.9) once the hubs and the
// signaling have taken elapsed of it; never negative.
func httpDrainLeft(total, elapsed time.Duration) time.Duration {
	return max(0, httpDrainBudget(total)-elapsed)
}

// Bounds of the flush between session.shutdown and the 4010 close ([02] 4.8: 1 s) when the hubs' budget is short: it never
// exceeds the budget less shutdownMargin, and never drops under shutdownMinFlush. config warns below
// config.ShutdownTimeoutFullFlush, where the full second no longer fits.
const (
	shutdownMargin   = 500 * time.Millisecond
	shutdownMinFlush = 10 * time.Millisecond
)

// shutdownFlushFor is room.Config.ShutdownFlush for a server.shutdown_timeout of total.
func shutdownFlushFor(total time.Duration) time.Duration {
	flush := room.DefaultConfig().ShutdownFlush
	if left := hubDrainBudget(total) - shutdownMargin; left < flush {
		flush = max(left, shutdownMinFlush)
	}
	return flush
}

// stopRealtime shuts the rooms and the signaling down in the order above. It runs once, whoever comes first: the serve loop
// with the budget of the shutdown, or the closer of newApp (a start-up that failed after the mount, a test) with a fallback.
func (a *app) stopRealtime(ctx context.Context, budget time.Duration, logger *slog.Logger) {
	a.realtimeStarted.Store(true)
	a.stopOnce.Do(func() {
		sctx, cancel := context.WithTimeout(ctx, budget)
		defer cancel()
		if a.rooms != nil {
			if err := a.rooms.Shutdown(sctx, shutdownMessage); err != nil {
				logger.Warn("room manager did not finish within its budget: the remaining hubs were abandoned", slog.String("error", err.Error()))
			}
		}
		if a.ws == nil {
			return
		}
		if err := a.ws.handler.Shutdown(sctx); err != nil {
			logger.Warn("signaling handler did not finish within its budget: the remaining connections were cut", slog.String("error", err.Error()))
		}
		a.ws.aiHandlers.Close()
		a.ws.dispatcher.Close()
	})
}

// drainingStatus marks the 503 that the draining flag produces on /readyz, /ws and the connect-token mint as expected
// (middleware.MarkExpectedStatus): a deliberate answer during a restart, logged at info and never reported as an error.
// It only marks; the handlers of those routes write the answer.
func (a *app) drainingStatus(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if a.draining.Load() {
			switch r.URL.Path {
			case "/readyz", "/ws", api.ConnectTokenPath:
				middleware.MarkExpectedStatus(w)
			}
		}
		next.ServeHTTP(w, r)
	})
}
