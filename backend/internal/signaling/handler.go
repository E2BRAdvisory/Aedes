package signaling

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math/big"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/buildinfo"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// Transport constants (02 sections 1.1, 1.8, 4.2, 4.4, 4.8).
const (
	// Path is where the handler is mounted.
	Path = "/ws"
	// Subprotocol is the only one spoken.
	Subprotocol = "aedes.v1"
	// HandshakeTimeout is the time from upgrade to session.hello / session.resume.
	HandshakeTimeout = 10 * time.Second
	// IdleTimeout is the time from welcome to room.join before the 4012 close.
	IdleTimeout = 10 * time.Minute
	// DefaultMaxConnsPerIP is the per-IP connection ceiling.
	DefaultMaxConnsPerIP = 20
	// ShutdownFlush is the wait between session.shutdown and the 4010 close.
	ShutdownFlush = time.Second

	defaultWriteTimeout = 10 * time.Second
	defaultPingEvery    = 15 * time.Second
	defaultPongTimeout  = 10 * time.Second
	clientIdleProbeMs   = 20000
	clientProbeTimeout  = 10000
	maxFailedResumes    = 3
	maxConsecutiveBad   = 3
	// preHandshakeReadLimit bounds a frame before the welcome: a hello is a few hundred bytes.
	preHandshakeReadLimit = protocol.DefaultMessageMaxBytes
)

// WelcomeSource supplies what session.welcome announces. Implemented by cmd/server
// (P2-T26) over the live configuration and internal/turn; all methods are pure CPU.
type WelcomeSource interface {
	Features() protocol.Features
	Limits() protocol.Limits
	// ICE returns the ICE configuration with fresh ephemeral TURN credentials for peerID.
	ICE(peerID string, now time.Time) protocol.ICEConfig
}

// Router receives every frame that follows the handshake, in arrival order, from the
// reader goroutine of the connection. The frame is already decoded (stages 1-4 of 02
// section 2.8) and env.SenderID is the session's peerId. Route MUST NOT block on a hub
// (use a bounded Submit with a timeout) and must reply through c.Send. P2-T08/P2-T09 implement it.
type Router interface {
	Route(ctx context.Context, s *Session, c room.PeerConn, env protocol.Envelope)
}

// RoomPort is how the session layer tells the room layer about the life of a session.
// All methods MUST return quickly and must not block on a hub: they are called from the
// reader goroutine and from the grace timer.
type RoomPort interface {
	// ConnectionLost: the connection of s is gone and s entered the resume grace
	// (members get room.peer.updated{connection:"reconnecting"}).
	ConnectionLost(s *Session)
	// ConnectionResumed: s was re-bound to conn, the new connection, after session.welcome was queued on it (the hub
	// sends room.joined{resumed:true} and the grace buffer). conn is the connection the welcome went to, given by the
	// handler: the room layer must not read it again from the session, which may have a newer one by then.
	ConnectionResumed(s *Session, conn room.PeerConn)
	// SessionEnded: s is over (grace expired, client left, shutdown, abuse): remove its
	// membership (room.peer.left) if it has one.
	SessionEnded(s *Session)
}

// Options are the dependencies of the handler. Every field marked required is validated
// by NewHandler: a missing one is an error, never a silent default.
type Options struct {
	// Signaling is the signaling configuration section. MaxConnsPerIP <= 0 means 20.
	Signaling config.SignalingConfig
	// PublicURL is server.public_url; its origin is the first entry of the Origin allow-list.
	PublicURL string
	// EmbedOrigins is http.embed.origins (never http.cors.origins).
	EmbedOrigins []string
	// NodeID is the optional instance id announced in session.welcome.server.node.
	NodeID string

	// Tickets (required) is the connect-ticket registry.
	Tickets *TicketRegistry
	// Welcome (required) supplies features, limits and ICE servers.
	Welcome WelcomeSource
	// Rooms (required) receives session life-cycle events.
	Rooms RoomPort
	// Router (required) receives the frames after the handshake.
	Router Router
	// ClientIP (required) returns the resolved client address; ok=false (unresolvable or a
	// trusted proxy itself) refuses the upgrade. cmd/server adapts middleware.ClientIP/ClientIPDegraded.
	ClientIP func(*http.Request) (netip.Addr, bool)
	// Draining (required) reports the shutdown flag: while true upgrades get 503 Retry-After: 2.
	Draining func() bool
	// RateLimit (required) is the `ws_upgrade` class middleware of the rate limiter.
	RateLimit func(http.Handler) http.Handler
	// IPAllow is the optional route-level IP allow-list middleware (the global chain
	// already applies it to every route; nil adds nothing).
	IPAllow func(http.Handler) http.Handler
	// WSLimits is ratelimit.ws: the per-connection byte bucket and the abuse threshold.
	// A zero field takes the default of 02 (512 KiB/s, burst 8 MiB, 100 violations in 60 s).
	WSLimits config.WSRateLimits
	// OnTicketAccepted, when set, is called once per upgrade whose connect ticket was valid, with the client
	// address, before the handshake starts (cmd/server warms the geo-IP cache with it). It runs on the
	// goroutine of the connection and MUST NOT block. It is not called for a refused ticket, so an
	// unauthenticated caller cannot make the server do work through it.
	OnTicketAccepted func(ip netip.Addr)

	// Clock drives every timer (handshake, idle, grace, heartbeat); nil = room.RealClock.
	Clock room.Clock
	// Logger; nil = slog.Default() is NOT used: a nil logger discards.
	Logger *slog.Logger
}

// Handler is the WebSocket upgrade handler and the owner of every connection goroutine.
type Handler struct {
	opts     Options
	cfg      config.SignalingConfig
	clock    room.Clock
	log      *slog.Logger
	origins  originPolicy
	sessions *SessionRegistry
	ips      *ipLimiter
	chain    http.Handler
	accept   func(http.ResponseWriter, *http.Request, *websocket.AcceptOptions) (*websocket.Conn, error)

	ctx    context.Context
	cancel context.CancelFunc

	mu     sync.Mutex
	closed bool
	conns  map[*conn]struct{}
	wg     sync.WaitGroup

	// deadlines drives the write and ping deadlines of every connection; nil = real time.
	// Tests inject a fake one.
	deadlines room.Clock
	// closeFlush overrides the 1 s close flush window (tests); 0 = default.
	closeFlush time.Duration
	// wrapSocket, when set, wraps the accepted socket (tests inject faults).
	wrapSocket func(socket) socket
	// tuneLimits, when set, adjusts the resolved per-connection limits (tests shrink the
	// message bucket, which the configuration does not carry).
	tuneLimits func(*limitConfig)
}

// ErrOptions marks an invalid Options.
var ErrOptions = errors.New("signaling: invalid options")

// NewHandler validates the options and returns the handler. ctx is the lifetime of
// the handler: every goroutine it starts ends when ctx is cancelled or Shutdown returns.
func NewHandler(ctx context.Context, opts Options) (*Handler, error) {
	switch {
	case opts.Tickets == nil:
		return nil, fmt.Errorf("%w: Tickets is required", ErrOptions)
	case opts.Welcome == nil:
		return nil, fmt.Errorf("%w: Welcome is required", ErrOptions)
	case opts.Rooms == nil:
		return nil, fmt.Errorf("%w: Rooms is required", ErrOptions)
	case opts.Router == nil:
		return nil, fmt.Errorf("%w: Router is required", ErrOptions)
	case opts.ClientIP == nil:
		return nil, fmt.Errorf("%w: ClientIP is required", ErrOptions)
	case opts.Draining == nil:
		return nil, fmt.Errorf("%w: Draining is required", ErrOptions)
	case opts.RateLimit == nil:
		return nil, fmt.Errorf("%w: the ws_upgrade rate limit middleware is required", ErrOptions)
	}
	h := &Handler{accept: websocket.Accept, opts: opts, cfg: opts.Signaling, clock: opts.Clock, log: opts.Logger, conns: make(map[*conn]struct{})}
	if h.clock == nil {
		h.clock = room.RealClock{}
	}
	if h.log == nil {
		h.log = slog.New(slog.DiscardHandler)
	}
	var bad []string
	h.origins, bad = newOriginPolicy(opts.PublicURL, opts.EmbedOrigins, opts.Signaling.AllowedOrigins, opts.Signaling.AllowMissingOrigin)
	if len(bad) > 0 {
		h.log.Warn("signaling: ignoring unusable origin entries", slog.Int("count", len(bad)))
	}
	maxIP := opts.Signaling.MaxConnsPerIP
	if maxIP <= 0 {
		maxIP = DefaultMaxConnsPerIP
	}
	h.ips = newIPLimiter(maxIP)
	grace := opts.Signaling.ResumeGrace.Std()
	h.sessions = NewSessionRegistry(h.clock, WithResumeGrace(grace), WithSessionEnded(opts.Rooms.SessionEnded))
	h.ctx, h.cancel = context.WithCancel(ctx)

	var next http.Handler = http.HandlerFunc(h.serve)
	next = opts.RateLimit(next)
	if opts.IPAllow != nil {
		next = opts.IPAllow(next)
	}
	h.chain = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if opts.Draining() || h.isClosed() {
			writeHTTPError(w, r, http.StatusServiceUnavailable, protocol.CodeServerShuttingDown, "server is shutting down", 2*time.Second)
			return
		}
		next.ServeHTTP(w, r)
	})
	return h, nil
}

// Mux is the part of a router the handler needs (chi.Router and *http.ServeMux both fit).
type Mux interface {
	Handle(pattern string, handler http.Handler)
}

// Register builds the handler and mounts it at Path. It fails when a required
// option, in particular the ws_upgrade rate limit middleware, is missing.
func Register(ctx context.Context, mux Mux, opts Options) (*Handler, error) {
	h, err := NewHandler(ctx, opts)
	if err != nil {
		return nil, err
	}
	mux.Handle(Path, h)
	return h, nil
}

// Sessions exposes the session registry (resume, grace; used by the router and by tests).
func (h *Handler) Sessions() *SessionRegistry { return h.sessions }

// ServeHTTP implements http.Handler: draining, IP allow-list, rate class, then the upgrade.
func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) { h.chain.ServeHTTP(w, r) }

func (h *Handler) isClosed() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.closed
}

// track registers a connection for shutdown; false once the handler is closed.
func (h *Handler) track(c *conn) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return false
	}
	h.conns[c] = struct{}{}
	h.wg.Add(1)
	return true
}

func (h *Handler) untrack(c *conn) {
	h.mu.Lock()
	delete(h.conns, c)
	h.mu.Unlock()
	h.wg.Done()
}

// serve is one connection, from the upgrade request to its end. It runs on the
// goroutine of the HTTP server, which is the reader of the connection.
// serve ends with the connection; its context derives from the handler lifetime, not from the
// request (the request context ends with the hijack), which is what contextcheck dislikes.
//
//nolint:contextcheck
func (h *Handler) serve(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		writeHTTPError(w, r, http.StatusMethodNotAllowed, protocol.CodeProtocolInvalidEnvelope, "method not allowed", 0)
		return
	}
	// The ticket is a bearer secret in the query: take it and scrub the request so that
	// nothing downstream (access log, error log) can print it.
	ticket := r.URL.Query().Get("t")
	r.URL.RawQuery = ""
	r.RequestURI = r.URL.Path

	ip, ok := h.opts.ClientIP(r)
	if !ok || !ip.IsValid() {
		writeHTTPError(w, r, http.StatusForbidden, protocol.CodeAuthIPNotAllowed, "client address not allowed", 0)
		return
	}
	ip = ip.Unmap().WithZone("")
	ctx := logging.WithRemoteIP(r.Context(), ip.String())

	if !h.origins.allows(r.Header) {
		h.log.WarnContext(ctx, "signaling: origin refused", slog.String("origin", originForLog(r.Header.Get("Origin"))))
		writeHTTPError(w, r, http.StatusForbidden, protocol.CodeAuthForbidden, "origin not allowed", 0)
		return
	}
	release, ok := h.ips.acquire(ip)
	if !ok {
		writeHTTPError(w, r, http.StatusTooManyRequests, protocol.CodeRateLimited, "too many connections from this address", time.Second)
		return
	}
	defer release()

	opts := &websocket.AcceptOptions{
		Subprotocols: []string{Subprotocol},
		// The Origin decision is ours alone and was taken above (h.origins.allows, with the
		// registry error body). The library's check matches host patterns only, ignores the
		// scheme and the default-port rules and answers with a plain-text 403: running both
		// would give two verdicts. Accept is reached only after allows() passed.
		InsecureSkipVerify:   true,
		CompressionMode:      websocket.CompressionDisabled,
		CompressionThreshold: 1024,
	}
	if h.cfg.Compression == "no_context_takeover" {
		opts.CompressionMode = websocket.CompressionNoContextTakeover
	}
	ws, err := h.accept(w, r, opts)
	if err != nil {
		// Accept already answered (403 / 400 / 426); nothing about the request is logged.
		h.log.DebugContext(ctx, "signaling: upgrade refused", slog.String("reason", "accept"))
		return
	}

	connCtx, cancel := context.WithCancel(h.ctx)
	defer cancel()
	id := room.ConnID(logging.NewID())
	connCtx = logging.WithConnID(connCtx, string(id))
	connCtx = logging.WithRemoteIP(connCtx, ip.String())
	var sock socket = ws
	if h.wrapSocket != nil {
		sock = h.wrapSocket(ws)
	}
	c := newConn(connCtx, cancel, sock, h.connParams(id, ip))
	if !h.track(c) {
		_ = ws.Close(websocket.StatusCode(protocol.CloseServerShutdown), "server_shutdown")
		return
	}
	defer h.untrack(c)

	// The ticket is burned by the first attempt, whatever happens next (02 section 1.4).
	ident, terr := h.opts.Tickets.Consume(ticket, ip)
	switch {
	case ws.Subprotocol() != Subprotocol:
		c.closeDirect(protocol.CloseUnsupportedVersion, "unsupported_version")
		return
	case terr != nil:
		h.log.InfoContext(connCtx, "signaling: connect ticket refused", logging.ErrCode(protocol.CodeOf(terr)))
		c.closeDirect(protocol.CloseAuthFailed, "auth_failed")
		return
	}
	if h.opts.OnTicketAccepted != nil {
		h.opts.OnTicketAccepted(ip)
	}
	h.run(connCtx, c, ident)
}

// run is the life of an accepted connection: handshake, then the read loop.
func (h *Handler) run(ctx context.Context, c *conn, ident auth.ConnectIdentity) {
	log := logging.FromContext(ctx, h.log)
	c.start() //nolint:contextcheck // the writer and the heartbeat use the connection context
	defer c.finish()

	var sess *Session
	var handshaken atomic.Bool
	hs := h.clock.AfterFunc(HandshakeTimeout, func() {
		if !handshaken.Load() {
			c.Close(protocol.CloseHandshakeTimeout, "handshake_timeout")
		}
	})
	defer func() { hs.Stop() }()

	var idle room.Timer
	defer func() {
		if idle != nil {
			idle.Stop()
		}
	}()
	var readErr error
	defer func() {
		if sess == nil {
			return
		}
		h.afterConn(ctx, c, sess, readErr)
	}()
	defer func() {
		// A panic in the reader (decoder, router) closes with 1011 and the session
		// enters grace (02 section 3.7). Runs before afterConn, which reads the close code.
		if p := recover(); p != nil {
			log.Error("signaling: panic in connection goroutine", slog.String("panic_type", fmt.Sprintf("%T", p)))
			c.Close(protocol.CloseInternalError, "internal_error")
		}
	}()

	c.ws.SetReadLimit(preHandshakeReadLimit)
	failed := 0
	for sess == nil {
		var data []byte
		if data, readErr = c.read(ctx); readErr != nil {
			return
		}
		if c.isClosing() {
			c.noteInboundDropped() // a close is pending (4002, ...): no session is created any more
			continue
		}
		env, err := protocol.DecodeEnvelopeFor(data, protocol.TypeLimitsOf(protocol.C2S))
		if err != nil || env.ValidateFromClient() != nil {
			// A frame that is not a decodable envelope before the handshake is "malformed
			// traffic": no tolerance, the first one closes the connection.
			h.fatal(c, protocol.Envelope{}, protocol.CodeOf(err), "malformed message", protocol.CloseProtocolError)
			return
		}
		switch env.Type {
		case "session.hello":
			s, ok := h.hello(ctx, c, ident, env)
			if !ok {
				return
			}
			sess = s
		case "session.resume":
			// From the first resume on the absolute 10 s of the upgrade no longer applies: what
			// is left is "nothing valid within 10 s of this attempt" = 4011 (02 section 1.8).
			hs.Stop()
			hs = h.clock.AfterFunc(HandshakeTimeout, func() {
				if !handshaken.Load() {
					c.Close(protocol.CloseSessionExpired, "session_expired")
				}
			})
			s, ok, retry := h.resume(ctx, c, ident, env)
			if !ok && !retry {
				return
			}
			if !ok {
				failed++
				if failed >= maxFailedResumes {
					h.fatal(c, protocol.Envelope{}, protocol.CodeProtocolNotReady, "too many failed resumes", protocol.CloseProtocolError)
					return
				}
				continue
			}
			sess = s
		default:
			h.fatal(c, env, protocol.CodeProtocolNotReady, "handshake required", protocol.CloseProtocolError)
			return
		}
	}
	handshaken.Store(true)
	hs.Stop()
	c.ws.SetReadLimit(int64(h.maxFrame()))
	log = log.With(slog.String(logging.KeyPeerID, sess.PeerID()))
	log.Debug("signaling: session established")

	idle = h.clock.AfterFunc(IdleTimeout, func() { c.Close(protocol.CloseIdleTimeout, "idle_timeout") })
	sess.ArmIdle(idle) // stopped by Session.SetMembership(non-nil): the join must have succeeded

	// The per-connection pipeline state: buckets, violation window, session.error coalescing.
	// The router reads it from the context (pipeFrom).
	pipe := h.newPipe()
	ctx = withPipe(ctx, pipe)
	limits := protocol.TypeLimitsOf(protocol.C2S)
	for {
		var data []byte
		if data, readErr = c.read(ctx); readErr != nil {
			return
		}
		if c.isClosing() {
			c.noteInboundDropped() // a close is pending: nothing more is routed (02 section 5.2, R9)
			continue
		}
		// Stage 8, connection level: the message and byte buckets are charged on the raw frame,
		// before anything is decoded (a flood of large frames must not cost a decode each).
		if ok, retry := pipe.admit(len(data)); !ok {
			h.refuse(c, pipe, data, retry)
			continue
		}
		env, err := protocol.DecodeEnvelopeFor(data, limits)
		if err == nil {
			err = env.ValidateFromClient()
		}
		if err != nil {
			if h.undecodable(c, pipe, env, err) {
				return
			}
			continue
		}
		pipe.decoded()
		if sess.Conn() != room.PeerConn(c) {
			continue // superseded by a resume (4007 is on its way): nothing of this connection is routed
		}
		switch env.Type {
		case "session.hello", "session.resume":
			h.ack(c, env.ID, &protocol.ErrorBody{Code: protocol.CodeProtocolDuplicateHandshake, Message: "handshake already completed"})
			continue
		}
		env.SenderID = sess.PeerID() // always the server's word
		h.opts.Router.Route(ctx, sess, c, env)
	}
}

// newPipe builds the pipeline state of a connection from ratelimit.ws.
func (h *Handler) newPipe() *connPipe {
	cfg := limitConfigOf(h.opts.WSLimits)
	if h.tuneLimits != nil {
		h.tuneLimits(&cfg)
	}
	p := newConnPipe(h.clock, cfg)
	p.fatal = func(c room.PeerConn, code protocol.ErrorCode, msg string, cc protocol.CloseCode) {
		h.fatal(c, protocol.Envelope{}, code, msg, cc)
	}
	return p
}

// refuse answers a frame that the message or byte bucket refused (02 section 2.8 stage 8). The
// payload is never decoded, but the envelope is read (a shape scan and the top-level fields,
// whatever the size of the frame) to learn the type:
//
//   - a request is answered with ack{rate.limited, retryAfterMs} (its terminal response,
//     02 section 3.2), an event with a coalesced session.error; a frame whose envelope cannot
//     be read is answered without references. All of these count as a violation (stage 9),
//     which bounds the cost of this read: past the threshold the connection is closed with 4009;
//   - a frame over the size limit of its type (protocol.too_large) is answered like any other
//     and counts, droppable or not: "droppable" is what the type is allowed to lose, not a licence
//     to send frames that exceed its limit;
//   - a droppable type within its limit is dropped without an answer, so that a client that
//     loses a few pointers is not punished; but every DroppableRefusalsPerViolation-th one counts
//     as a violation, so that a sustained flood of them is not free: it ends in 4009 after about
//     101 * DroppableRefusalsPerViolation refused frames (at most 808 at the default).
func (h *Handler) refuse(c room.PeerConn, pipe *connPipe, data []byte, retry time.Duration) {
	e, err := protocol.DecodeEnvelopeFor(data, protocol.TypeLimitsOf(protocol.C2S))
	code := protocol.CodeOf(err)
	if err != nil && code != protocol.CodeProtocolTooLarge && code != protocol.CodeProtocolUnknownType {
		e = protocol.Envelope{} // not an envelope: nothing to refer to
	}
	request := false
	if spec, ok := protocol.Lookup(protocol.C2S, e.Type); ok {
		if spec.Droppable && err == nil {
			if pipe.droppableRefused() && pipe.violation() {
				pipe.abuse(c)
			}
			return // dropped without an answer
		}
		request = spec.Class == protocol.ClassRequest
	}
	pipe.failFrame(c, e, request, protocol.ErrorBody{Code: protocol.CodeRateLimited, Message: "rate limit exceeded", RetryAfterMs: retryAfterMs(retry)})
	if pipe.violation() {
		pipe.abuse(c)
	}
}

// undecodable answers a frame that failed stages 1 to 3 and reports whether the connection
// is being closed for it. An unknown type is answered and tolerated (forward compatibility:
// never a reason to close, never a violation); a frame over the limit of its type is a
// violation; a frame that is not an envelope is a violation and, three in a row, ends in 4000.
func (h *Handler) undecodable(c room.PeerConn, pipe *connPipe, env protocol.Envelope, err error) (closing bool) {
	body := protocol.BodyOf(err)
	spec, known := protocol.Lookup(protocol.C2S, env.Type)
	request := known && spec.Class == protocol.ClassRequest
	switch body.Code {
	case protocol.CodeProtocolUnknownType:
		pipe.decoded()
		pipe.failFrame(c, env, false, body)
		return false
	case protocol.CodeProtocolTooLarge:
		pipe.decoded()
	default:
		if n := pipe.undecodable(); n >= maxConsecutiveBad {
			h.fatal(c, protocol.Envelope{}, body.Code, "too many malformed messages", protocol.CloseProtocolError)
			return true
		}
	}
	pipe.failFrame(c, env, request, body)
	if pipe.violation() {
		pipe.abuse(c)
	}
	return false
}

// connParams is the configuration of one connection (signaling.* of the live config).
func (h *Handler) connParams(id room.ConnID, ip netip.Addr) connParams {
	return connParams{
		ID: id, IP: ip, Log: h.log, Clock: h.clock, DeadlineClock: h.deadlines,
		MaxMessages: h.cfg.OutboundQueue.Messages, MaxBytes: h.cfg.OutboundQueue.Bytes,
		WriteTimeout: h.cfg.WriteTimeout.Std(), PingEvery: h.pingEvery(), PongTimeout: h.cfg.PongTimeout.Std(),
		CloseFlush: h.closeFlush,
	}
}

func (h *Handler) maxFrame() int {
	if n := h.cfg.MaxFrameBytes; n > 0 {
		return n
	}
	return protocol.EnvelopeMaxBytes
}

// afterConn runs when the connection of an established session is over: the session
// ends at once (client left, abuse, shutdown) or enters the resume grace.
func (h *Handler) afterConn(ctx context.Context, c *conn, s *Session, readErr error) {
	code := -1
	if cc, ok := c.closeCode(); ok {
		code = int(cc)
	} else if readErr != nil {
		code = int(websocket.CloseStatus(readErr))
		if errors.Is(readErr, websocket.ErrMessageTooBig) {
			code = int(protocol.CloseMessageTooBig) // the library sent the 1009 itself
		}
	}
	// (A session whose end the room layer requested while the connection was closing is not given a grace: Detach sees it.)
	h.connectionLost(c, s, gracefulClose(code))
	logging.FromContext(ctx, h.log).Debug("signaling: connection ended", slog.Int("close_code", code))
}

// connectionLost detaches the ended connection c from s and, when the session enters its resume
// grace, tells the room layer. Detach hands c over to the grace buffer of the session (conn.divert): from then
// on whatever the hub still sends on c, and the relays still in its queue, go to that buffer; the hub learns of the
// loss through the room port a little later, and the relays of that interval are not lost.
func (h *Handler) connectionLost(c *conn, s *Session, graceful bool) {
	if h.sessions.Detach(s, c, graceful) {
		h.opts.Rooms.ConnectionLost(s)
	}
}

// gracefulClose tells whether a close leaves the session resumable. Codes that mean the
// session is finished (client left, protocol error, kick, ban, room closed, abuse,
// shutdown, expired, idle) end it; everything else (network loss, slow consumer,
// internal error, heartbeat) is a connection loss.
//
// D-11 (decision confirmed by the user, 2026-11-20): 01 line ~758 and R7 name only
// room.leave, 1000/1001, kick/ban and grace expiry as ending a session. Here 4000, 4006,
// 4009, 4010, 4011 and 4012 end it too, because the client reactions of 02 section 1.8
// never resume after them: 4000 reconnects with a fresh session (the resume token is
// discarded), 4009 likewise, 4006 offers a fresh rejoin, 4010 expects a fresh session
// after a restart, 4011 and 4012 mean there is nothing to resume. Holding a 30 s grace for
// a session that cannot come back would only keep a ghost peer in the room. The grace
// (ConnectionLost) is for a network drop and for 1009, 1011, 4007, 4008, 4013 and a missed pong.
func gracefulClose(code int) bool {
	switch code {
	case 1000, 1001, 4000, 4004, 4005, 4006, 4009, 4010, 4011, 4012:
		return false
	}
	return true
}

// hello handles session.hello: it creates the session and answers session.welcome.
func (h *Handler) hello(ctx context.Context, c *conn, ident auth.ConnectIdentity, env protocol.Envelope) (*Session, bool) {
	spec, _ := protocol.Lookup(protocol.C2S, "session.hello")
	p, err := spec.DecodePayload(env.Payload, protocol.ValidateOptions{})
	if err != nil {
		h.fail(c, env, protocol.BodyOf(err), protocol.CloseProtocolError)
		return nil, false
	}
	hello := p.(*protocol.SessionHello)
	if hello.Protocol.Major != protocol.ProtocolMajor {
		h.fail(c, env, protocol.ErrorBody{Code: protocol.CodeProtocolVersionUnsupported, Message: "protocol version not supported"}, protocol.CloseUnsupportedVersion)
		return nil, false
	}
	ver := SanitizeClientVersion(hello.Client.App, hello.Client.Version)
	s, tok, err := h.sessions.Create(ident, c.RemoteIP(), c, ver)
	if err != nil {
		h.fail(c, env, protocol.BodyOf(err), protocol.CloseInternalError)
		return nil, false
	}
	if !h.sendWelcome(c, env, s, tok, false, hello.Protocol) {
		h.sessions.Detach(s, c, false)
		return nil, false
	}
	return s, true
}

// resume handles session.resume. retry is true when the failure leaves the connection
// open for another attempt (session.resume_unknown / session.resume_expired).
func (h *Handler) resume(ctx context.Context, c *conn, ident auth.ConnectIdentity, env protocol.Envelope) (s *Session, ok, retry bool) {
	spec, _ := protocol.Lookup(protocol.C2S, "session.resume")
	p, err := spec.DecodePayload(env.Payload, protocol.ValidateOptions{})
	if err != nil {
		h.fail(c, env, protocol.BodyOf(err), protocol.CloseProtocolError)
		return nil, false, false
	}
	rs := p.(*protocol.SessionResume)
	if rs.Protocol.Major != protocol.ProtocolMajor {
		h.fail(c, env, protocol.ErrorBody{Code: protocol.CodeProtocolVersionUnsupported, Message: "protocol version not supported"}, protocol.CloseUnsupportedVersion)
		return nil, false, false
	}
	s, tok, old, err := h.sessions.Resume(rs.ResumeToken, ident, c, SanitizeClientVersion(rs.Client.App, rs.Client.Version))
	if err != nil {
		var ce *protocol.CodedError
		if errors.As(err, &ce) && (ce.Code == protocol.CodeSessionResumeUnknown || ce.Code == protocol.CodeSessionResumeExpired) {
			h.ack(c, env.ID, &protocol.ErrorBody{Code: ce.Code, Message: ce.Message})
			return nil, false, true
		}
		h.fail(c, env, protocol.ErrorBody{Code: protocol.CodeServerBusy, Message: "temporarily unavailable"}, protocol.CloseInternalError)
		return nil, false, false
	}
	if old != nil {
		// Duplicate tab / half-open TCP: the older connection is told and closed (4007).
		h.sessionErrorTo(old, protocol.SessionError{ErrorBody: protocol.ErrorBody{Code: protocol.CodeSessionSuperseded, Message: "session resumed elsewhere"}, Fatal: true})
		old.Close(protocol.CloseSuperseded, "superseded")
	}
	if !h.sendWelcome(c, env, s, tok, true, rs.Protocol) {
		// Keep the session resumable: the new connection never got its welcome. Members must
		// see "reconnecting" again, as for any connection loss.
		h.connectionLost(c, s, true)
		return nil, false, false
	}
	h.opts.Rooms.ConnectionResumed(s, c)
	return s, true, false
}

func (h *Handler) sendWelcome(c *conn, req protocol.Envelope, s *Session, token string, resumed bool, client protocol.ProtocolVersion) bool {
	now := h.clock.Now()
	id := s.Identity()
	w := protocol.SessionWelcome{
		SessionID:     s.ID(),
		PeerID:        s.PeerID(),
		ResumeToken:   token,
		ResumeGraceMs: h.sessions.Grace().Milliseconds(),
		Resumed:       resumed,
		ServerTime:    now.UnixMilli(),
		Protocol:      protocol.ProtocolVersion{Major: protocol.ProtocolMajor, Minor: negotiateMinor(client.Minor, protocol.ProtocolMinor)},
		Server:        protocol.ServerMeta{Version: buildinfo.String(), Node: h.opts.NodeID},
		Identity:      identitySummary(id),
		Features:      h.opts.Welcome.Features(),
		Limits:        h.opts.Welcome.Limits(),
		ICE:           h.opts.Welcome.ICE(s.PeerID(), now),
		Heartbeat: protocol.HeartbeatConfig{
			PingIntervalMs:       int(h.pingEvery().Milliseconds()),
			ClientIdleProbeMs:    clientIdleProbeMs,
			ClientProbeTimeoutMs: clientProbeTimeout,
		},
	}
	// The verdict of the grace buffer, frozen by SessionRegistry.Resume: the client restarts the negotiation with
	// every peer that is not connected (02 section 4.6).
	w.ReplayTruncated = resumed && s.ReplayTruncated()
	return h.send(c, "session.welcome", req.ID, w)
}

// negotiateMinor is the minor version both sides speak: the lower of the two.
func negotiateMinor(client, server int) int { return min(client, server) }

func (h *Handler) pingEvery() time.Duration {
	if d := h.cfg.PingInterval.Std(); d > 0 {
		return d
	}
	return defaultPingEvery
}

// identitySummary is the part of the ticket identity the client may see.
func identitySummary(id auth.ConnectIdentity) protocol.IdentitySummary {
	p := id.Principal
	sum := protocol.IdentitySummary{Kind: protocol.IdentityAnonymous, PresenterHint: p.Presenter || id.PresenterRoom != ""}
	switch p.Source {
	case auth.SourceHostUser:
		sum.Kind = protocol.IdentityHostUser
	case auth.SourceOIDC:
		sum.Kind = protocol.IdentityOIDC
	case auth.SourcePeerJWT:
		sum.Kind = protocol.IdentityPeerJWT
	}
	if sum.Kind != protocol.IdentityAnonymous && !p.IsAnonymous() {
		sum.Authenticated = true
		sum.DisplayName = p.Name
		sum.NameLocked = p.LockName
	}
	return sum
}

// ---- outbound helpers (all non-blocking) ----

// encode builds one frame: a fresh UUIDv7 id, the server clock, ackOf when answering.
func (h *Handler) encode(typ protocol.MessageType, ackOf string, payload any) ([]byte, error) {
	return encodeFrame(h.clock, typ, ackOf, "", payload)
}

func (h *Handler) send(c room.PeerConn, typ protocol.MessageType, ackOf string, payload any) bool {
	b, err := h.encode(typ, ackOf, payload)
	if err != nil {
		h.log.Error("signaling: encode failed", logging.MsgType(string(typ)))
		return false
	}
	return c.Send(room.OutboundFrame{Bytes: b})
}

// ack answers a request with a failure.
func (h *Handler) ack(c room.PeerConn, reqID string, e *protocol.ErrorBody) {
	if reqID == "" {
		return
	}
	h.send(c, "ack", reqID, protocol.Ack{OK: false, Error: e})
}

// fail answers a handshake request with a failure and closes with code.
func (h *Handler) fail(c *conn, req protocol.Envelope, e protocol.ErrorBody, code protocol.CloseCode) {
	h.ack(c, req.ID, &e)
	c.Close(code, closeReason(code))
}

// fatal sends session.error{fatal:true} and closes with code.
func (h *Handler) fatal(c room.PeerConn, req protocol.Envelope, ec protocol.ErrorCode, msg string, code protocol.CloseCode) {
	if ec == "" {
		ec = protocol.CodeProtocolInvalidEnvelope
	}
	h.sessionErrorTo(c, protocol.SessionError{ErrorBody: protocol.ErrorBody{Code: ec, Message: msg}, RefID: req.ID, RefType: req.Type, Fatal: true})
	c.Close(code, closeReason(code))
}

func (h *Handler) sessionErrorTo(c room.PeerConn, se protocol.SessionError) {
	h.send(c, "session.error", "", se)
}

func closeReason(code protocol.CloseCode) string {
	if n := code.Name(); n != "" {
		return n
	}
	return "closed"
}

// originForLog makes an attacker-supplied Origin safe to log: cut at any query or fragment
// (where a copied secret would sit), control characters replaced, bounded.
func originForLog(v string) string {
	if i := strings.IndexAny(v, "?#"); i >= 0 {
		v = v[:i]
	}
	b := []byte(truncate(v, 200))
	for i, c := range b {
		if c < 0x20 || c > 0x7e {
			b[i] = '_'
		}
	}
	return string(b)
}

func truncate(s string, n int) string {
	if len(s) > n {
		return s[:n]
	}
	return s
}

// ---- shutdown ----

// Shutdown ends the handler (02 section 4.8): no new upgrades, session.shutdown to every
// connection with a per-connection reconnectAfterMs in [1000, 5000], a flush wait of
// ShutdownFlush, then every connection is closed with 4010 and every session ended.
// It returns when all connection goroutines are gone or ctx expires (then the
// remaining connections are cut). It is idempotent.
func (h *Handler) Shutdown(ctx context.Context) error {
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return h.wait(ctx)
	}
	h.closed = true
	conns := make([]*conn, 0, len(h.conns))
	for c := range h.conns {
		conns = append(conns, c)
	}
	h.mu.Unlock()

	// The members of a room were told by their hub (the manager shuts down first, P2-T26) and are closing: for them
	// the send fails and there is nothing to wait for. The flush wait is for the connections that could be told.
	told := 0
	for _, c := range conns {
		if h.send(c, "session.shutdown", "", protocol.SessionShutdown{
			Reason: "restart", Message: "server restarting", ReconnectAfterMs: reconnectJitterMs(),
		}) {
			told++
		}
	}
	if told > 0 {
		flushed := make(chan struct{})
		t := h.clock.AfterFunc(ShutdownFlush, func() { close(flushed) })
		select {
		case <-flushed:
		case <-ctx.Done():
			t.Stop()
		}
	}
	for _, c := range conns {
		c.Close(protocol.CloseServerShutdown, "server_shutdown")
	}
	h.sessions.EndAll()
	return h.wait(ctx)
}

// wait blocks until every connection is gone; on ctx expiry it cancels the lifetime
// context (cutting the sockets) and waits for the goroutines to notice.
func (h *Handler) wait(ctx context.Context) error {
	done := make(chan struct{})
	go func() { h.wg.Wait(); close(done) }()
	select {
	case <-done:
		h.cancel()
		return nil
	case <-ctx.Done():
		h.cancel()
		<-done
		return fmt.Errorf("signaling: shutdown: %w", ctx.Err())
	}
}

func reconnectJitterMs() int64 {
	span := int64(protocol.ReconnectAfterMaxMs - protocol.ReconnectAfterMinMs + 1)
	n, err := rand.Int(rand.Reader, big.NewInt(span))
	if err != nil {
		return protocol.ReconnectAfterMinMs
	}
	return protocol.ReconnectAfterMinMs + n.Int64()
}

// ---- per-IP connection ceiling ----

// ipLimiter counts live connections per client address (IPv6 per /64). A counter is
// removed at zero, so the map never outgrows the number of live connections.
type ipLimiter struct {
	mu  sync.Mutex
	max int
	m   map[netip.Addr]int
}

func newIPLimiter(max int) *ipLimiter { return &ipLimiter{max: max, m: make(map[netip.Addr]int)} }

func ipKey(ip netip.Addr) netip.Addr {
	if ip.Is4() {
		return ip
	}
	p, err := ip.Prefix(64)
	if err != nil {
		return ip
	}
	return p.Addr()
}

// acquire takes a slot; the returned release is idempotent.
func (l *ipLimiter) acquire(ip netip.Addr) (release func(), ok bool) {
	k := ipKey(ip)
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.m[k] >= l.max {
		return nil, false
	}
	l.m[k]++
	var once sync.Once
	return func() {
		once.Do(func() {
			l.mu.Lock()
			defer l.mu.Unlock()
			if l.m[k] <= 1 {
				delete(l.m, k)
			} else {
				l.m[k]--
			}
		})
	}, true
}

// ---- HTTP error body ----

// writeHTTPError writes the flat error body of 04 (`code`, `message`, `requestId`);
// signaling cannot import httpserver/middleware, so it mirrors WriteError.
func writeHTTPError(w http.ResponseWriter, r *http.Request, status int, code protocol.ErrorCode, msg string, retry time.Duration) {
	body := struct {
		Code      protocol.ErrorCode `json:"code"`
		Message   string             `json:"message"`
		Details   map[string]any     `json:"details,omitempty"`
		RequestID string             `json:"requestId"`
	}{Code: code, Message: msg, RequestID: logging.RequestID(r.Context())}
	hd := w.Header()
	if retry > 0 {
		ms := max(retry.Milliseconds(), 1)
		body.Details = map[string]any{"retryAfterMs": ms}
		hd.Set("Retry-After", strconv.FormatInt((ms+999)/1000, 10))
	}
	b, err := json.Marshal(body)
	if err != nil {
		b = []byte(`{"code":"internal","message":"internal error","requestId":""}`)
		status = http.StatusInternalServerError
	}
	hd.Set("Content-Type", "application/json; charset=utf-8")
	hd.Set("Cache-Control", "no-store")
	hd.Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	_, _ = w.Write(append(b, '\n')) // a failed write means the client is gone
}
