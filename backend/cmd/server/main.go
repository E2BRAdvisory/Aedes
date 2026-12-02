// Command server is the Aedes control-plane binary: it loads the configuration, builds the
// logger, the key ring, the authentication and TURN services, the REST API and the embedded
// web bundle, and serves them until SIGINT or SIGTERM, when it drains and stops within
// server.shutdown_timeout ([01] 3.9).
//
// This file is the only place where concrete types are wired together ([01] 2.5). The start
// order is the contract of P1-T21: config -> logger -> keyring -> auth -> turn -> api -> web
// -> http. The room manager is built in newApp (P2-T27, rooms.go) and REST reads it through
// roomDirectory; the WebSocket signaling (GET /ws, P2-T26, ws.go) runs on the same manager and the shutdown
// order (shutdown.go) is: signaling stops accepting, the hubs close their peers, the remaining connections and the
// dispatcher are closed, then the HTTP drain, the webhook flush and the closers.
package main

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"os/signal"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/ai"
	"github.com/E2BRAdvisory/aedes/backend/internal/api"
	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/buildinfo"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/geoip"
	"github.com/E2BRAdvisory/aedes/backend/internal/httpserver"
	"github.com/E2BRAdvisory/aedes/backend/internal/httpserver/middleware"
	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
	"github.com/E2BRAdvisory/aedes/backend/internal/notify"
	"github.com/E2BRAdvisory/aedes/backend/internal/observability"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/signaling"
	"github.com/E2BRAdvisory/aedes/backend/internal/tunnel"
	"github.com/E2BRAdvisory/aedes/backend/internal/turn"
	"github.com/E2BRAdvisory/aedes/backend/internal/web"
	"github.com/E2BRAdvisory/aedes/backend/internal/webhook"
)

// Exit codes of the process.
const (
	exitOK    = 0
	exitError = 1 // invalid configuration, startup failure, port in use, hard exit, forced exit
	exitUsage = 2 // bad command-line flags
)

// The HTTP drain may use httpShutdownNum/httpShutdownDen of server.shutdown_timeout ([01] 3.9:
// HTTP drain at most 9 s of the 10 s of the hard exit); the rest is for closing the pieces
// that do not stop by themselves.
const (
	httpShutdownNum = 9
	httpShutdownDen = 10
)

func main() {
	// Registered before anything else, with room for two: a second signal that follows the
	// first closely is buffered here and can never be lost.
	sigc := make(chan os.Signal, 2)
	signal.Notify(sigc, syscall.SIGINT, syscall.SIGTERM)
	ctx, cancel := context.WithCancel(context.Background())
	force := make(chan struct{})
	go watchSignals(sigc, cancel, force)
	reload := make(chan os.Signal, 1)
	signal.Notify(reload, syscall.SIGHUP)

	code := run(ctx, os.Args[1:], os.Environ(), os.Stdout, os.Stderr, hooks{Force: force, Reload: reload})
	cancel()
	os.Exit(code)
}

// watchSignals counts the termination signals: the first starts the graceful shutdown
// (cancel), the second closes force and the process leaves at once. It returns after the
// second.
func watchSignals(sigc <-chan os.Signal, cancel context.CancelFunc, force chan<- struct{}) {
	<-sigc
	cancel()
	<-sigc
	close(force)
}

// httpDrainBudget is the share of server.shutdown_timeout the HTTP drain may use ([01] 3.9).
func httpDrainBudget(total time.Duration) time.Duration {
	return total * httpShutdownNum / httpShutdownDen
}

// hooks are the process-level inputs that tests replace. The zero value is a plain run
// with no extra signals and the real clock.
type hooks struct {
	// Force receives (or is closed) on the second termination signal: the shutdown is
	// abandoned and run returns at once.
	Force <-chan struct{}
	// Reload delivers SIGHUP: with ai.hot_reload on the configuration is re-read (only ai.*
	// is hot-reloadable), otherwise the signal is ignored.
	Reload <-chan os.Signal
	// Ready is called once the main listener is bound, before the first request is served.
	Ready func(addr net.Addr)
	// OnDraining runs in the shutdown goroutine right after the draining flag is raised
	// and before the listeners are closed. Tests hold the window open here to look at the
	// draining answers.
	OnDraining func()
	// PasswordCost is the bcrypt cost of the hashes the process makes at start (the dummy
	// hash of the host-user check, hashing of plaintext host passwords) and of the room
	// password pool. 0 is the production default (auth.DefaultBcryptCost); tests lower it.
	PasswordCost int
	// Closers are extra cleanup functions registered before the application is built (tests
	// check the order and the number of calls); AfterBuild runs at the end of newApp and an
	// error aborts the start-up as if a step had failed.
	Closers    []func()
	AfterBuild func() error
	// OnTickets receives the connect-ticket registry (tests consume a ticket to read the
	// identity the mint captured).
	OnTickets func(*signaling.TicketRegistry)
	// WebFS is the bundle the web handler serves; nil (production) is the one embedded in
	// the binary. Tests pin it so that they do not depend on backend/internal/web/dist.
	WebFS fs.FS
	// BodyReadTimeout replaces the request-body read deadline of the HTTP server (0 keeps the
	// production default); tests shorten it.
	BodyReadTimeout time.Duration
	// OnPeers receives the function the room manager wiring (P2-T26) uses to attach the
	// source of peer profiles (webhook directory) and of peer facts (client address, OS,
	// browser, notify parameter). Tests attach fakes through it; main() never sets it.
	OnPeers func(attach func(webhookDirectory, peerFactsSource))
	// OnApp receives the wired application at the end of newApp (tests inspect which
	// components were built and what the closers did); main() never sets it.
	OnApp func(*app)
	// OnEvents receives the room-event fan-out (room.Deps.Sink of the process's own manager).
	// Tests publish through it, e.g. from a second room.NewManager, to prove the consumers
	// are connected.
	OnEvents func(room.EventSink)
	// OnRooms receives the RoomManager the process built (P2-T27), at the end of newApp. Tests
	// drive real joins and leaves through it; main() never sets it.
	OnRooms func(room.RoomManager)
	// After is time.After: the timer of the hard exit.
	After func(d time.Duration) <-chan time.Time
	// Tunnel replaces tunnel.Start (P6-T11); tests inject a fake provider.
	Tunnel tunnel.Starter
	// GIFTransport replaces the transport of the KLIPY client (P3-T13); tests route it to a fake
	// upstream. main() never sets it: the host of KLIPY is fixed in internal/gif.
	GIFTransport http.RoundTripper
	// Clock is the clock of the rooms and of the signaling: the hub timers, the reaper, the session grace and heartbeat,
	// the limiter of password guesses (P2-T26). nil (production) is the real clock; tests inject a room.FakeClock to
	// step through the shutdown flush and the resume grace.
	Clock room.Clock
	// Now replaces time.Now where the shutdown measures its own elapsed time (the budget left to the HTTP drain and to the
	// webhook flush); nil is the real clock. AfterRealtime runs in the shutdown goroutine once the hubs, the signaling
	// handler and the dispatcher have stopped and before the HTTP drain; tests hold the window open there. main() sets neither.
	Now           func() time.Time
	AfterRealtime func()
}

func (h hooks) now() time.Time {
	if h.Now != nil {
		return h.Now()
	}
	return time.Now()
}

func (h hooks) after(d time.Duration) <-chan time.Time {
	if h.After != nil {
		return h.After(d)
	}
	return time.After(d)
}

// run is the whole program behind main, so that it can be tested. It returns the process
// exit code. Cancelling ctx starts the graceful shutdown (the first SIGTERM).
func run(ctx context.Context, args, env []string, stdout, stderr io.Writer, h hooks) int {
	if len(args) > 0 && args[0] == "healthcheck" {
		return runHealthcheck(ctx, args[1:], env, stdout, stderr)
	}
	fs := flag.NewFlagSet("aedes", flag.ContinueOnError)
	fs.SetOutput(stderr)
	cfgPath := fs.String("config", "", "path to the YAML configuration file (default $AEDES_CONFIG, then ./config.yaml)")
	listen := fs.String("listen", "", "listen address, overrides server.listen")
	logLevel := fs.String("log-level", "", "log level (debug, info, warn, error), overrides log.level")
	version := fs.Bool("version", false, "print the version and exit")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return exitOK
		}
		return exitUsage
	}
	if *version {
		if _, err := fmt.Fprintln(stdout, buildinfo.String()); err != nil {
			_, _ = fmt.Fprintln(stderr, "aedes: print version:", err)
			return exitError
		}
		return exitOK
	}

	// 1. config.
	live, warnings, err := config.NewLive(*cfgPath, env, config.Flags{Listen: *listen, LogLevel: *logLevel})
	if err != nil {
		// The logger needs the configuration: report on stderr with the plain handler.
		fallback := slog.New(slog.NewTextHandler(stderr, &slog.HandlerOptions{Level: slog.LevelInfo}))
		config.LogWarnings(ctx, fallback, warnings)
		var cerr *config.Error
		if errors.As(err, &cerr) {
			_, _ = fmt.Fprintln(stderr, "aedes: "+cerr.Error())
		} else {
			_, _ = fmt.Fprintln(stderr, "aedes:", err)
		}
		return exitError
	}
	cfg := live.Config()

	// 2. logger (stdout stays reserved for --version). The room-hash key is a process
	// key: hashed room ids correlate within one run and cannot be confirmed by a
	// dictionary of slugs.
	roomKey := make([]byte, 32)
	if _, err := rand.Read(roomKey); err != nil {
		_, _ = fmt.Fprintln(stderr, "aedes: random key:", err)
		return exitError
	}
	logger := logging.New(cfg.Log, stderr, logging.WithRoomHashKey(roomKey))
	config.LogWarnings(ctx, logger, warnings)

	return serve(ctx, live, env, logger, roomKey, h)
}

// serve builds the application, serves until ctx ends and shuts down in order.
func serve(ctx context.Context, live *config.Live, env []string, logger *slog.Logger, roomKey []byte, h hooks) int {
	cfg := live.Config()
	logger, closeSentry := setupSentry(cfg, logger) // P6-T11: error reporting, flushed last
	defer closeSentry()

	// rctx owns every background resource of the application (the bcrypt pool); it ends
	// after the HTTP server has stopped, so that a login in flight can still finish.
	rctx, rcancel := context.WithCancel(context.WithoutCancel(ctx))
	defer rcancel()

	a, err := newApp(rctx, live, env, logger, roomKey, h)
	if err != nil {
		logger.Error("startup failed", slog.String("error", err.Error()))
		return exitError
	}
	defer a.close()

	// 8. http: bind first, so that a port in use is reported before anything is served.
	ln, err := (&net.ListenConfig{}).Listen(context.WithoutCancel(ctx), "tcp", cfg.Server.Listen)
	if err != nil {
		logger.Error("cannot listen", slog.String("addr", cfg.Server.Listen), slog.String("error", err.Error()))
		return exitError
	}

	// The dedicated /metrics listener, when configured, is bound now too: nothing is served
	// and nothing is reported as started unless both addresses are ours.
	var mln net.Listener
	if m := cfg.Observability.Metrics; m.Enabled && m.Listen != "" {
		if mln, err = (&net.ListenConfig{}).Listen(context.WithoutCancel(ctx), "tcp", m.Listen); err != nil {
			_ = ln.Close()
			logger.Error("cannot listen for metrics", slog.String("addr", m.Listen), slog.String("error", err.Error()))
			return exitError
		}
	}

	serveDone := make(chan error, 1)
	go func() { serveDone <- a.server.Serve(ln) }() // ends with a.server.Shutdown

	// The metrics server has the same owner: it ends with mctx.
	metricsDone := make(chan error, 1)
	mctx, mcancel := context.WithCancel(rctx)
	defer mcancel()
	metricsRunning := mln != nil
	if metricsRunning {
		go func() {
			metricsDone <- a.metrics.ServeListener(mctx, mln, cfg.Observability.Metrics.Token, logger, a.metricsWrap...)
		}()
	}

	logger.Info("aedes started", slog.String("version", buildinfo.String()), slog.String("addr", ln.Addr().String()))
	a.closers = append(a.closers, startTunnel(rctx, cfg, logger, ln.Addr(), h.Tunnel)) // P6-T11
	a.closers = append(a.closers, startLoadgenPprof(rctx, envLookup(env), logger))     // P6-T07, loadgen build only
	if h.Ready != nil {
		h.Ready(ln.Addr())
	}

	// Serve until a signal, or until a listener fails. A failure of either one is fatal:
	// a half-working server that still answers /healthz is worse than a crash.
	var fatal bool
run:
	for {
		select {
		case <-ctx.Done():
			break run
		case <-h.Reload:
			reloadConfig(ctx, live, logger, reloadCounter(a.metrics))
		case err := <-serveDone:
			logger.Error("http server stopped", slog.String("error", errText(err)))
			serveDone = nil // already collected: the drain below must not wait for it
			fatal = true
			break run
		case err := <-metricsDone:
			logger.Error("metrics listener stopped", slog.String("error", errText(err)))
			metricsRunning = false
			fatal = true
			break run
		}
	}

	// Shutdown ([01] 3.9). The deadline of the whole sequence is server.shutdown_timeout:
	// past it, or on a second signal, run returns without waiting for what is left.
	a.draining.Store(true)
	total := cfg.Server.ShutdownTimeout.Std()
	logger.Info("shutting down", slog.Duration("timeout", total))
	done := make(chan struct{})
	go func() {
		defer close(done)
		if h.OnDraining != nil {
			h.OnDraining()
		}
		shutdownStart := h.now()
		// [01] 3.9 / shutdown.go: the hubs tell their peers and close the sockets (4010) and publish the last PeerLeft
		// (server_shutdown), then the handler closes the connections that are in no room and the dispatcher stops,
		// all within hubDrainBudget (6 s of 10). The webhook flush below stays AFTER the hubs: they publish the last
		// events while they close. A hub that does not finish is abandoned and logged, never waited for.
		a.stopRealtime(context.WithoutCancel(ctx), hubDrainBudget(total), logger)
		if h.AfterRealtime != nil {
			h.AfterRealtime()
		}
		// The metrics listener stops in parallel with the HTTP drain, so that the two
		// budgets do not add up beyond server.shutdown_timeout.
		mcancel()
		// The drain has what is left of the 9/10 mark (the hubs came first): never more than the 9 s of [01] 3.9
		// in all, so that the flush and the closers fit before the hard exit.
		drain := httpDrainLeft(total, h.now().Sub(shutdownStart))
		logger.Info("http drain", slog.Duration("budget", drain))
		sctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), drain)
		defer cancel()
		if err := a.server.Shutdown(sctx); err != nil {
			logger.Warn("http drain incomplete: connections were closed", slog.String("error", err.Error()))
		}
		if serveDone != nil {
			<-serveDone
		}
		if metricsRunning {
			if err := <-metricsDone; err != nil {
				logger.Warn("metrics listener shutdown", slog.String("error", err.Error()))
			}
		}
		// [01] 3.9: after the hubs and the HTTP drain, the queued webhook deliveries get a
		// last, bounded chance (3 s, ending by the 9/10 mark of the shutdown); what is left is
		// dropped and counted. The dispatcher itself is closed by the closers.
		if a.webhook != nil {
			fctx, fcancel := flushContext(context.WithoutCancel(ctx), total, h.now().Sub(shutdownStart))
			if err := a.webhook.Flush(fctx); err != nil {
				logger.Warn("webhook flush incomplete: the remaining deliveries are dropped")
			}
			fcancel()
		}
	}()
	select {
	case <-done:
		logger.Info("stopped")
		if fatal {
			return exitError
		}
		return exitOK
	case <-h.after(total):
		logger.Error("shutdown deadline reached: exiting with work still running")
		return exitError
	case <-h.Force:
		logger.Error("second termination signal: exiting now")
		return exitError
	}
}

func errText(err error) string {
	if err == nil {
		return "closed"
	}
	return err.Error()
}

// reloadConfig is the SIGHUP handler ([03] 3.3). The signal is honoured only when the
// configuration in use has ai.hot_reload: true; otherwise it is ignored with one info line,
// the file is not read and nothing (ai.* included) is adopted. With the flag on, only ai.* is
// hot-reloadable (config.Live); a failed reload keeps the running configuration and /readyz
// reports it. The optional mtime polling (ai.hot_reload_poll_seconds) belongs to P3-T01: the
// key is accepted and reported as not yet supported at load time.
func reloadConfig(ctx context.Context, live *config.Live, logger *slog.Logger, count func(result string)) {
	if !live.Config().AI.HotReload {
		logger.Info("SIGHUP ignored: ai.hot_reload is false")
		return
	}
	snap, err := live.Reload(ctx)
	if err != nil {
		count(ai.ReloadError)
		logger.Error("configuration reload failed: keeping the running configuration", slog.String("error", err.Error()))
		return
	}
	count(ai.ReloadOK)
	logger.Info("configuration reloaded",
		slog.Uint64("generation", snap.Generation), slog.Bool("ai_changed", snap.AIChanged),
		slog.String("restart_required", strings.Join(snap.RestartRequired, ",")))
}

// reloadCounter is the aedes_ai_config_reload_total counter of m (a no-op when the app has no metrics).
func reloadCounter(m *observability.Metrics) func(result string) {
	if m == nil {
		return func(string) {}
	}
	return m.AIConfigReload
}

// app is the wired application.
type app struct {
	server *httpserver.Server
	// draining is raised when the shutdown starts. It is read by /readyz, by the connect-token mint and by the
	// /ws upgrade (503 with Retry-After: 2).
	draining atomic.Bool

	metrics     *observability.Metrics
	metricsWrap []func(http.Handler) http.Handler // middleware of the dedicated metrics listener

	// events is the fan-out the room manager publishes into (room.Deps.Sink).
	events *fanoutSink
	// rooms is the room manager (P2-T27), the owner of every hub. The signaling wiring
	// (P2-T26) and the AI runner (P3-T12) reach it from here; REST sees it through
	// roomDirectory. Never nil once newApp has returned.
	rooms room.RoomManager
	// ai is the AI gateway (P3-T12, ai.go): registry, limiter, services, the room runner and the signaling backend. Never
	// nil once newApp has returned.
	ai *aiStack
	// roomSession verifies the room-scoped apiToken (Bearer, live membership) of the REST routes that serve
	// a joined peer: TURN credentials, the AI endpoints (P3-T11), the GIF proxy. Never nil once newApp has returned.
	roomSession *api.RoomSession
	// peers is the late-bound source of peer profiles and client addresses: the room
	// manager wiring (P2-T26) calls attachPeers once it exists.
	peers *peerBinding
	// geo is the IP geolocation resolver (peer_geo of the join webhook); nil unless
	// geoip.enabled. The connection layer can warm it with a.geo.Prefetch(ip) at the upgrade.
	geo *geoip.Resolver
	// notifier sends the first-join email; nil unless notify.email.enabled.
	notifier *notify.Notifier
	// webhook is the outbound webhook dispatcher; nil unless webhook.enabled. It is flushed
	// during the shutdown and closed by the closers.
	webhook *webhook.Dispatcher

	// clock is the clock of the rooms and of the signaling (hooks.Clock); nil is the real clock.
	clock room.Clock
	// ice issues the ICE servers with ephemeral TURN credentials: REST, session.welcome, room.joined, session.ice_refresh.
	ice *turn.Issuer
	// roomPool is the bcrypt pool of the room lock and of the passwords of joins; roomAttempts the limiter of
	// password guesses by address and room. Both feed room.Deps (rooms.go); nil would make the rooms refuse.
	roomPool     *auth.BcryptWorkerPool
	roomAttempts *auth.AttemptLimiter
	// access is the compiled access policy (access.*), read at start-up.
	access *auth.AccessPolicy
	// facts holds the profile of the peer whose PeerJoined event is being delivered (facts.go).
	facts *joinFacts
	// ws is the WebSocket signaling (ws.go); nil only while newApp is failing.
	ws *wsStack
	// stopOnce makes stopRealtime (shutdown.go) run once; realtimeStarted is raised as it starts, so that the closers
	// (which run when run() returns, on a second signal or at the hard exit too) never wait for a shutdown that is in progress.
	stopOnce        sync.Once
	realtimeStarted atomic.Bool

	closers []func()
	once    sync.Once
}

// close releases what the application owns, in reverse order of creation. Idempotent.
func (a *app) close() {
	a.once.Do(func() {
		for i := len(a.closers) - 1; i >= 0; i-- {
			a.closers[i]()
		}
	})
}

// newApp builds every component in the contract order and returns the HTTP server, not yet
// listening. rctx owns the background resources.
func newApp(rctx context.Context, live *config.Live, env []string, logger *slog.Logger, roomKey []byte, h hooks) (_ *app, err error) {
	passwordCost := h.PasswordCost
	cfg := live.Config()
	a := &app{metrics: observability.New(), clock: h.Clock, facts: newJoinFacts()}
	a.closers = append(a.closers, h.Closers...)
	defer func() {
		if err != nil {
			a.close() // release what was built before the failing step
		}
	}()
	a.peers = &peerBinding{}
	var sinks []namedSink
	if cfg.GeoIP.Enabled {
		gcfg := geoip.FromConfig(cfg.GeoIP)
		gcfg.Logger = logger
		g, gerr := geoip.New(rctx, gcfg)
		if gerr != nil {
			return nil, gerr // already prefixed "geoip: "
		}
		a.geo = g
		a.closers = append(a.closers, g.Close)
	}
	if cfg.Webhook.Enabled {
		wcfg := webhook.FromConfig(cfg.Webhook)
		wcfg.UserAgent = webhook.DefaultUserAgent // [04]: exactly "Aedes-Webhook/1"
		wcfg.Metrics = a.metrics
		wcfg.Logger = logger
		d, werr := webhook.New(rctx, wcfg)
		if werr != nil {
			return nil, fmt.Errorf("webhook: %w", werr)
		}
		a.webhook = d
		a.closers = append(a.closers, d.Close)
		// The directory (peer profiles, room facts) arrives with the manager wiring (P2-T26)
		// through attachPeers; peer_geo is added on top of it from the geo-IP cache.
		sinks = append(sinks, namedSink{name: "webhook", sink: newWebhookSink(d, geoDirectory{inner: a.peers, facts: a.peers, geo: a.geo})})
	}
	if cfg.Notify.Email.Enabled {
		ncfg := notify.FromConfig(cfg.Notify.Email, cfg.Server.PublicURL)
		ncfg.Logger = logger
		nn, nerr := notify.New(rctx, ncfg)
		if nerr != nil {
			return nil, nerr // already prefixed "notify: "
		}
		a.notifier = nn
		a.closers = append(a.closers, nn.Close)
		sinks = append(sinks, namedSink{name: "notify", sink: newNotifySink(nn, a.peers)})
	}
	a.events = newEventSinks(func(name string, recovered any) {
		a.metrics.EventSinkDropped(name)
		logger.Error("event sink panicked: event dropped", slog.String("sink", name), slog.Any("panic", recovered))
	}, sinks...)
	a.events.held = a.facts // the consumers read the profile of a joining peer from the event being delivered

	// 3. keyring.
	kr, err := auth.NewKeyring(cfg.Auth.Secret)
	if err != nil {
		return nil, fmt.Errorf("keyring: %w", err)
	}

	// 4. auth.
	var hashOpts []auth.PasswordOption
	poolOpts := []auth.PoolOption{}
	if passwordCost > 0 {
		hashOpts = append(hashOpts, auth.WithHashCost(passwordCost))
		poolOpts = append(poolOpts, auth.WithPoolCost(passwordCost))
	}
	users, err := auth.ParseHostUsers(cfg.Auth.HostUsers, hashOpts...)
	if err != nil {
		return nil, fmt.Errorf("auth: host users: %w", err)
	}
	hostUsers, err := auth.NewHostUsers(users, hashOpts...)
	if err != nil {
		return nil, fmt.Errorf("auth: host users: %w", err)
	}
	pool := auth.NewBcryptWorkerPool(rctx, poolOpts...)
	a.closers = append(a.closers, pool.Close)
	sessions, err := auth.NewSessionManager(kr)
	if err != nil {
		return nil, fmt.Errorf("auth: sessions: %w", err)
	}
	peerJWT, err := auth.NewPeerJWT(cfg.Auth, kr, auth.WithJWTLogger(logger))
	if err != nil {
		return nil, fmt.Errorf("auth: peer jwt: %w", err)
	}
	svcTokens, err := auth.NewServiceTokens(kr)
	if err != nil {
		return nil, fmt.Errorf("auth: service tokens: %w", err)
	}
	// 5. turn. Built before the manager: room.joined carries the ICE servers.
	a.ice = turn.NewIssuer(turn.LiveSource(live), turn.WithOnIssued(a.metrics.TURNCredentialsIssued))
	ice := a.ice

	// The collaborators of the hubs (P2-T26): the compiled access policy, the bcrypt pool of the room lock (its own
	// pool: a burst of host logins must not starve the joins) and the limiter of password guesses by address and room,
	// on the clock of the rooms. Created before the manager, so that they are closed after it (closers run in reverse).
	if a.access, err = auth.NewAccessPolicy(cfg.Access); err != nil {
		return nil, fmt.Errorf("auth: access policy: %w", err)
	}
	roomCost := roomPasswordCost
	if passwordCost > 0 {
		roomCost = passwordCost
	}
	a.roomPool = auth.NewBcryptWorkerPool(rctx, auth.WithPoolCost(roomCost))
	a.closers = append(a.closers, a.roomPool.Close)
	var limiterOpts []auth.LimiterOption
	if a.clock != nil {
		limiterOpts = append(limiterOpts, auth.WithLimiterClock(a.clock))
	}
	a.roomAttempts = auth.NewAttemptLimiter(limiterOpts...)

	// The room manager (P2-T27). Built here, after its collaborators, and closed before
	// them (closers run in reverse): the hubs publish their last events while they stop.
	if err = a.startAI(rctx, live, logger); err != nil { // P3-T12: before the manager, whose hubs call the runner
		return nil, err
	}
	a.startRooms(rctx, logger, cfg, svcTokens)
	a.watchAI(rctx, live, logger)
	dir := roomDirectory{m: a.rooms}
	a.roomSession = api.NewRoomSession(svcTokens, dir)
	// One limiter for every password guess (POST /login and POST /api/v1/token): the two
	// doors to the same host accounts share the budget of an address and user name.
	attempts := auth.NewAttemptLimiter()
	icetestAllow := newIcetestAllow(kr)

	// 6. web. Built before the router: it is the catch-all and the shell of the pages.
	webHandler := web.New(web.Options{FS: h.WebFS, Config: live.Config, DevDir: web.DevDirFromEnv(envLookup(env))})
	a.closers = append(a.closers, func() { _ = webHandler.Close() })

	// 7. api.
	rates := cfg.RateLimit.HTTP
	limiter := middleware.NewRateLimiter(
		middleware.WithRateLogger(logger),
		middleware.WithRateRejectHook(a.metrics.RateRejectHook("http")),
	)
	var (
		loginMW   = limiter.Class("login", rates.Login)
		connectMW = limiter.Class("connect_token", rates.ConnectToken)
		activeMW  = limiter.Class("is_room_active", rates.IsRoomActive)
		serviceMW = limiter.Class("service_tokens", rates.ServiceTokens)
		apiMW     = limiter.Class("api", rates.API, middleware.WithKeyName(api.KeyNameOf))
		gifMW     = limiter.Class("gif", rates.GIF)
		wsMW      = limiter.Class("ws_upgrade", rates.WSUpgrade)
		// Slack/Mattermost: one shared per-IP table. Slack calls from a handful of addresses, so
		// the bucket is in effect shared by all the Slack traffic: to be revisited with a key
		// per team (P2-T25) when it matters.
		integrationsMW = limiter.Class("integrations", rates.API)
	)
	guard := api.NewGuard(cfg.API, logger)
	rt := api.NewRouter(api.Options{
		Guard:    guard,
		Groups:   api.Groups{Legacy: []api.Middleware{apiMW}},
		Fallback: webHandler,
	})

	a.registerAI(rt, live, logger, limiter.Class("ai", rates.API), h.BodyReadTimeout) // P3-T11: /api/v1/ai/*

	// OIDC relying party (P1-T13): only when auth.oidc.enabled. Discovery runs in the
	// background under rctx and is retried with backoff: an unreachable IdP is not fatal,
	// it only keeps /readyz at 503 until it answers.
	var oidcRP *auth.OIDC
	if cfg.Auth.OIDC.Enabled {
		oidcRP, err = auth.NewOIDC(cfg.Auth.OIDC, cfg.Auth.Presenters, kr, auth.WithOIDCLogger(logger))
		if err != nil {
			return nil, fmt.Errorf("auth: oidc: %w", err)
		}
		oidcRP.Start(rctx)
		a.closers = append(a.closers, oidcRP.Close)
	}

	healthOpts := api.HealthOptions{
		Draining:     a.draining.Load,
		ConfigStatus: live.Status,
		Warnings:     func() []string { return securityWarnings(live.Current().Warnings) },
	}
	if oidcRP != nil {
		healthOpts.OIDCPending = func() bool { return !oidcRP.Ready() }
	}
	api.RegisterHealth(rt, api.NewHealth(healthOpts))
	if m := cfg.Observability.Metrics; m.Enabled && m.Listen == "" {
		api.RegisterMetrics(rt, a.metrics.Handler(m.Token))
	}

	var oidcPages *api.OIDCPages // set below; /logout asks it where to go (circular, hence the closure)
	hostAuth, err := api.RegisterHostAuth(rt, api.HostAuthOptions{
		Users: hostUsers, Pool: pool, Limiter: attempts, Sessions: sessions, JWT: peerJWT,
		ClientIP: clientIP, PublicURL: cfg.Server.PublicURL,
		LoginMiddleware: []api.Middleware{loginMW}, IdentityMiddleware: []api.Middleware{serviceMW},
		Shell: webHandler, Logger: logger,
		LogoutRedirect: func(w http.ResponseWriter, r *http.Request, s auth.Session) (string, bool) {
			if oidcPages == nil {
				return "", false
			}
			return oidcPages.LogoutRedirect(w, r, s)
		},
	})
	if err != nil {
		return nil, fmt.Errorf("api: host auth: %w", err)
	}
	// P1-T13: /auth/login, /auth/callback, /profile, the service-token endpoints and the
	// guards of the landing pages. The same SessionManager as the host login; with OIDC off
	// oidcRP is nil, so /auth/* is not registered and the guards never redirect.
	oidcPages, err = api.RegisterOIDCPages(rt, api.OIDCPagesOptions{
		OIDC: oidcRP, Sessions: sessions, Tokens: svcTokens, Config: live.Config, Shell: webHandler,
		ServiceTokenMiddleware: []api.Middleware{serviceMW}, FlowMiddleware: []api.Middleware{loginMW},
		PublicURL: cfg.Server.PublicURL, Logger: logger,
	})
	if err != nil {
		return nil, fmt.Errorf("api: oidc pages: %w", err)
	}
	hasSession := func(r *http.Request) bool { _, ok := hostAuth.Session(nil, r); return ok }

	turnEndpoint := &api.TurnEndpoint{
		ICE:           ice,
		HostSession:   hasSession,
		IcetestPublic: func() bool { return live.Config().TURN.IceTestPublic },
		AnonAllow:     icetestAllow,
		// A Bearer is the room-scoped apiToken with live membership (scope turn); a refusal is
		// never retried against the cookie or the anonymous path.
		RoomSession: a.roomSession.PeerFor(auth.ScopeTurn),
	}
	// The spec has no dedicated rate class for the authenticated TURN credentials: until it
	// has one (orchestrator decision) they share the `api` class, per client address.
	rt.Session.With(apiMW).Get(api.TurnPath, turnEndpoint.ServeHTTP)

	grants := api.NewJoinGrants(nil)
	tickets := signaling.NewTicketRegistry(cfg.Signaling.TicketBindIP)
	if h.OnTickets != nil {
		h.OnTickets(tickets)
	}
	(&api.ConnectTokenEndpoint{
		Tickets:  tickets,
		PeerJWT:  peerJWT,
		Service:  svcTokens,
		ClientIP: clientIP, JoinGrants: grants, Draining: a.draining.Load, Logger: logger,
		HostSession: func(w http.ResponseWriter, r *http.Request) (auth.Principal, bool) {
			s, ok := hostAuth.Session(w, r)
			return s.Principal, ok
		},
		ExtraOrigins: func() []string {
			c := live.Config()
			return append([]string{publicOrigin(c.Server.PublicURL)}, c.HTTP.Embed.Origins...)
		},
	}).Register(rt, connectMW)

	api.RegisterLegacyV1(rt, api.LegacyDeps{
		Directory: dir,
		Settings:  func() api.LegacySettings { return api.LegacySettingsFrom(live.Config()) },
		JWT:       peerJWT, Hosts: hostUsers, Pool: pool, SessionAuth: hasSession,
		Limiter: attempts, ClientIP: clientIP, Logger: logger,
	})
	integrations := api.IntegrationOptions{
		Config:    func() config.IntegrationsConfig { return live.Config().Integrations },
		PublicURL: func() string { return live.Config().Server.PublicURL },
		RateLimit: integrationsMW, Logger: logger,
	}
	api.RegisterSlack(rt, integrations)
	// P3-T13: the GIF search proxy (gif.go).
	if err = a.registerGIF(rt, cfg, gifMW, logger, h.GIFTransport); err != nil {
		return nil, fmt.Errorf("api: gif: %w", err)
	}
	// Registered on the router, which runs before the SPA fallback: web treats /mattermost/
	// as a static alias and would swallow the join route.
	api.RegisterMattermost(rt, api.MattermostOptions{IntegrationOptions: integrations, Tokens: svcTokens, Grants: grants})
	if err := api.RegisterPageHelpers(rt, api.PageHelpersOptions{
		Config: live.Config, Shell: webHandler, HasAsset: webHandler.HasAsset,
		ActiveMiddleware: []api.Middleware{activeMW}, Logger: logger,
		Directory: dir, NormalizeOrigins: middleware.NormalizeOrigins,
	}); err != nil {
		return nil, fmt.Errorf("api: page helpers: %w", err)
	}
	// /ws (P2-T26): the signaling handler is mounted here, outside the rate classes of the REST groups, with its own
	// `ws_upgrade` class, and behind the same draining flag. A failure aborts the start: a server without signaling
	// that still answers /healthz is worse than a crash.
	if err = a.mountWS(rctx, live, logger, rt, tickets, wsMW); err != nil {
		return nil, err
	}
	a.closers = append(a.closers, func() { // for the failure paths: stopRealtime orders manager, handler and dispatcher itself
		if a.realtimeStarted.Load() {
			return // the shutdown is already running (or done): a forced exit must not wait for it
		}
		a.stopRealtime(context.WithoutCancel(rctx), roomsCloseBudget, logger)
	})

	// 8. http: the global chain ([01] 4.5, 4.6). RequestID, RealIP, AccessLog and Recover are
	// built by httpserver.New; these come inside them, IP allow-list first.
	ipAllow, err := middleware.IPAllow(cfg.HTTP.IPAllow)
	if err != nil {
		return nil, fmt.Errorf("http: ip allow-list: %w", err)
	}
	secHeaders, err := middleware.SecurityHeaders(middleware.SecurityHeadersConfig{
		PublicURL: cfg.Server.PublicURL, EmbedOrigins: cfg.HTTP.Embed.Origins, CSP: cfg.HTTP.CSP,
		ImgHosts:          append([]string{"https://www.gravatar.com"}, gifImgHosts(cfg.GIF)...), // GIF CDN: protocol.GIFMediaHosts
		FormActionHosts:   oidcFormAction(cfg.Auth.OIDC),
		TLS:               cfg.Server.TLS.CertFile != "" && cfg.Server.TLS.KeyFile != "",
		TrustedProxies:    cfg.Server.TrustedProxies,
		AnalyticsOrigin:   cfg.Stats.AnalyticsOrigin(),              // P6-T11: Umami, only while stats.enabled
		ErrorReportOrigin: cfg.Observability.Sentry.BrowserOrigin(), // P6-T12: browser error reports, only while browser_dsn is set
	})
	if err != nil {
		return nil, fmt.Errorf("http: security headers: %w", err)
	}
	embedHeaders, err := middleware.EmbedHeaders(cfg.HTTP.Embed.Origins)
	if err != nil {
		return nil, fmt.Errorf("http: embed headers: %w", err)
	}
	cors, err := middleware.CORSWithWidget(cfg.HTTP.CORS.Origins, cfg.HTTP.Embed.Origins) // widget pages: http.embed.origins only
	if err != nil {
		return nil, fmt.Errorf("http: cors: %w", err)
	}
	chain := append([]func(http.Handler) http.Handler{ipAllow, secHeaders, embedHeaders, cors, a.drainingStatus},
		maintenanceChain(cfg, logger, webHandler.ServeMaintenance)...) // P6-T11: server.maintenance
	opts := []httpserver.Option{httpserver.WithMiddleware(chain...)}
	if h.BodyReadTimeout > 0 {
		opts = append(opts, httpserver.WithBodyReadTimeout(h.BodyReadTimeout))
	}
	if cfg.Log.HashRoomIDs {
		opts = append(opts, httpserver.WithAccessLogPathRedactor(middleware.RoomPathRedactor(
			func(id string) string { return logging.HashRoomIDWithKey(roomKey, id) })))
	}
	// The metrics middleware wraps the router from outside: it reads the matched pattern.
	a.server = httpserver.New(cfg.Server, logger, a.metrics.HTTPMiddleware()(rt.Handler()), opts...) //nolint:contextcheck // the server owns its request context and cancels it in Shutdown

	// The dedicated /metrics listener has its own, shorter chain: client address, then the
	// same IP allow-list.
	realIP, err := middleware.RealIP(cfg.Server.TrustedProxies)
	if err != nil {
		return nil, fmt.Errorf("http: trusted proxies: %w", err)
	}
	a.metricsWrap = []func(http.Handler) http.Handler{realIP, ipAllow}
	if h.AfterBuild != nil {
		if err = h.AfterBuild(); err != nil {
			return nil, fmt.Errorf("after build: %w", err)
		}
	}
	if h.OnEvents != nil {
		h.OnEvents(a.events)
	}
	if h.OnRooms != nil {
		h.OnRooms(a.rooms)
	}
	if h.OnPeers != nil {
		h.OnPeers(a.attachPeers)
	}
	if h.OnApp != nil {
		h.OnApp(a)
	}
	return a, nil
}

// attachPeers connects the room manager's view of its members to the consumers of room
// events: dir feeds the webhook join/room.created payloads, facts the email alert and the
// geo-IP lookup. Either may be nil. It is called once, by the manager wiring (P2-T26), and
// both implementations must be safe for the sink goroutine (see webhookDirectory,
// peerFactsSource).
func (a *app) attachPeers(dir webhookDirectory, facts peerFactsSource) { a.peers.attach(dir, facts) }

// clientIP adapts the RealIP middleware for the handlers of api: the client address, and
// false when it is missing or degraded (the resolved address is a trusted proxy, which
// must never count as a client).
func clientIP(r *http.Request) (netip.Addr, bool) {
	ip, ok := middleware.ClientIP(r.Context())
	if !ok || middleware.ClientIPDegraded(r.Context()) {
		return netip.Addr{}, false
	}
	return ip, true
}

// newIcetestAllow is the per-address limiter of the anonymous TURN path (turn.icetest_public):
// 30 credentials per minute and address, keyed by an HMAC under the icetest subkey so that
// the table holds no address. It is false for a request without a usable address.
func newIcetestAllow(kr *auth.Keyring) func(*http.Request) bool {
	salt := kr.Key(auth.PurposeICETest)
	lim := auth.NewAttemptLimiter(auth.WithLimiterPolicy(30, time.Minute, time.Minute))
	return func(r *http.Request) bool {
		ip, ok := clientIP(r)
		if !ok {
			return false
		}
		mac := hmac.New(sha256.New, salt)
		_, _ = mac.Write([]byte(auth.LimiterIPKey(ip))) // hash.Hash.Write never fails
		_, allowed := lim.Attempt(hex.EncodeToString(mac.Sum(nil)))
		return allowed
	}
}

// publicOrigin is scheme://host of server.public_url ("" when unset or unusable): the origin
// HostAuth trusts for POST /login, and the one the connect-token mint accepts besides the
// request host.
func publicOrigin(publicURL string) string {
	u, err := url.Parse(publicURL)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return ""
	}
	return u.Scheme + "://" + u.Host
}

// oidcFormAction is the form-action source of the OIDC issuer. The login itself needs
// none: /auth/login answers a 302 to the authorization endpoint, a navigation that
// form-action does not govern, so the CSP is not widened for endpoints on allowed_endpoint_hosts.
func oidcFormAction(o config.OIDCConfig) []string {
	if !o.Enabled {
		return nil
	}
	if origin := publicOrigin(o.Issuer); origin != "" {
		return []string{origin}
	}
	return nil
}

// securityWarnings keeps the load warnings that /readyz may show: the BYOK insecure-settings
// banner. Every other warning is about deprecated keys and the like: not for an anonymous
// reader of a health endpoint.
func securityWarnings(ws []config.Warning) []string {
	var out []string
	for _, w := range ws {
		if strings.HasPrefix(w.Key, "ai.byok") {
			out = append(out, w.String())
		}
	}
	return out
}

// envLookup returns a getenv over an environment slice ("KEY=value"), so that the dev
// bundle directory follows the environment given to run and not the process one.
func envLookup(env []string) func(string) string {
	return func(key string) string {
		for i := len(env) - 1; i >= 0; i-- {
			if k, v, ok := strings.Cut(env[i], "="); ok && k == key {
				return v
			}
		}
		return ""
	}
}
