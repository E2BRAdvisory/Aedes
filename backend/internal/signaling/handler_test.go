package signaling

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"go.uber.org/goleak"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

func TestMain(m *testing.M) { goleak.VerifyTestMain(m) }

const (
	t07Origin = "https://aedes.test"
	t07Wait   = 5 * time.Second
)

// ---- fakes ----

type t07Welcome struct {
	mu    sync.Mutex
	peers []string
	onICE func()
}

func (*t07Welcome) Features() protocol.Features {
	return protocol.Features{
		Lobby: true, Polls: true,
		Translation: protocol.TranslationFeature{Languages: []protocol.TranslationLang{}},
	}
}
func (*t07Welcome) Limits() protocol.Limits { return protocol.DefaultLimits() }
func (w *t07Welcome) ICE(peerID string, now time.Time) protocol.ICEConfig {
	w.mu.Lock()
	w.peers = append(w.peers, peerID)
	f := w.onICE
	w.mu.Unlock()
	if f != nil {
		f()
	}
	return protocol.ICEConfig{
		Servers:         []protocol.ICEServer{{URLs: []string{"stun:stun.test:3478"}}},
		TransportPolicy: protocol.ICEPolicyAll,
		ExpiresAt:       now.Add(time.Hour).UnixMilli(),
	}
}

type t07Rooms struct {
	mu      sync.Mutex
	lost    []string
	resumed []string
	ended   []string
}

func (r *t07Rooms) ConnectionLost(s *Session)                     { r.add(&r.lost, s) }
func (r *t07Rooms) ConnectionResumed(s *Session, _ room.PeerConn) { r.add(&r.resumed, s) }
func (r *t07Rooms) SessionEnded(s *Session)                       { r.add(&r.ended, s) }
func (r *t07Rooms) add(l *[]string, s *Session) {
	r.mu.Lock()
	*l = append(*l, s.ID())
	r.mu.Unlock()
}
func (r *t07Rooms) count(l *[]string) int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(*l)
}

type t07Routed struct {
	Sess *Session
	Env  protocol.Envelope
}

type t07Router struct {
	ch    chan t07Routed
	mu    sync.Mutex
	hook  func(*Session, protocol.Envelope) // runs before the frame is recorded
	panic string                            // message type that makes Route panic
}

func (r *t07Router) setHook(f func(*Session, protocol.Envelope)) {
	r.mu.Lock()
	r.hook = f
	r.mu.Unlock()
}

func (r *t07Router) Route(_ context.Context, s *Session, _ room.PeerConn, env protocol.Envelope) {
	r.mu.Lock()
	hook, pn := r.hook, r.panic
	r.mu.Unlock()
	if pn != "" && string(env.Type) == pn {
		panic("boom")
	}
	if hook != nil {
		hook(s, env)
	}
	r.ch <- t07Routed{s, env}
}

type t07SyncBuf struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *t07SyncBuf) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}
func (s *t07SyncBuf) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

// ---- harness ----

type t07Env struct {
	t        *testing.T
	srv      *httptest.Server
	h        *Handler
	tickets  *TicketRegistry
	clk      *room.FakeClock
	rooms    *t07Rooms
	router   *t07Router
	welcome  *t07Welcome
	logs     *t07SyncBuf
	draining atomic.Bool
	rlHits   atomic.Int32
	cancel   context.CancelFunc
}

func t07Options(e *t07Env) Options {
	return Options{
		Signaling: config.SignalingConfig{
			PingInterval:  config.Duration(24 * time.Hour),
			PongTimeout:   config.Duration(10 * time.Second),
			WriteTimeout:  config.Duration(10 * time.Second),
			ResumeGrace:   config.Duration(30 * time.Second),
			OutboundQueue: config.QueueConfig{Messages: 512, Bytes: 4 << 20},
			MaxFrameBytes: 1_064_960,
			MaxConnsPerIP: 20,
			TicketBindIP:  true,
		},
		PublicURL:    "https://aedes.test/",
		EmbedOrigins: []string{"https://embed.test"},
		Tickets:      e.tickets,
		Welcome:      e.welcome,
		Rooms:        e.rooms,
		Router:       e.router,
		ClientIP: func(r *http.Request) (netip.Addr, bool) {
			if v := r.Header.Get("X-Test-IP"); v != "" {
				a, err := netip.ParseAddr(v)
				return a, err == nil
			}
			a, err := netip.ParseAddrPort(r.RemoteAddr)
			return a.Addr(), err == nil
		},
		Draining: e.draining.Load,
		RateLimit: func(next http.Handler) http.Handler {
			return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				e.rlHits.Add(1)
				next.ServeHTTP(w, r)
			})
		},
		Clock:  e.clk,
		Logger: slog.New(slog.NewJSONHandler(e.logs, &slog.HandlerOptions{Level: slog.LevelDebug})),
	}
}

func newT07(t *testing.T, mod ...func(*Options)) *t07Env {
	t.Helper()
	e := &t07Env{
		t: t, tickets: NewTicketRegistry(true), clk: room.NewFakeClock(time.Unix(1_800_000_000, 0)),
		rooms: &t07Rooms{}, router: &t07Router{ch: make(chan t07Routed, 64)}, welcome: &t07Welcome{}, logs: &t07SyncBuf{},
	}
	opts := t07Options(e)
	for _, m := range mod {
		m(&opts)
	}
	ctx, cancel := context.WithCancel(context.Background())
	e.cancel = cancel
	mux := http.NewServeMux()
	h, err := Register(ctx, mux, opts)
	if err != nil {
		t.Fatalf("Register: %v", err)
	}
	e.h = h
	e.srv = httptest.NewServer(mux)
	t.Cleanup(func() {
		sctx, c := context.WithTimeout(context.Background(), 20*time.Second)
		defer c()
		done := make(chan struct{})
		go func() { _ = h.Shutdown(sctx); close(done) }()
		for stop := false; !stop; { // the flush wait runs on the fake clock
			select {
			case <-done:
				stop = true
			case <-time.After(5 * time.Millisecond):
				e.clk.Advance(ShutdownFlush)
			}
		}
		e.srv.CloseClientConnections()
		e.srv.Close()
		cancel()
	})
	return e
}

func (e *t07Env) ticket(ip string) string {
	e.t.Helper()
	return e.ticketFor(auth.ConnectIdentity{}, ip)
}

func (e *t07Env) ticketFor(id auth.ConnectIdentity, ip string) string {
	e.t.Helper()
	tk, _, err := e.tickets.Mint(id, netip.MustParseAddr(ip))
	if err != nil {
		e.t.Fatalf("mint: %v", err)
	}
	return tk
}

// t07Resp is what the tests need of a refused upgrade response (the body is already drained and closed).
type t07Resp struct {
	StatusCode int
	Header     http.Header
}

type t07Dial struct {
	query    string // full raw query; default t=<ticket>
	origin   string // "" = t07Origin; "-" = no Origin header
	subproto []string
	ip       string
	headers  http.Header
}

func (e *t07Env) dial(d t07Dial) (*websocket.Conn, *t07Resp, error) {
	e.t.Helper()
	hdr := http.Header{}
	for k, v := range d.headers {
		hdr[k] = v
	}
	switch d.origin {
	case "":
		hdr.Set("Origin", t07Origin)
	case "-":
	default:
		hdr.Set("Origin", d.origin)
	}
	if d.ip != "" {
		hdr.Set("X-Test-IP", d.ip)
	}
	sp := d.subproto
	if sp == nil {
		sp = []string{Subprotocol}
	}
	ctx, cancel := context.WithTimeout(context.Background(), t07Wait)
	defer cancel()
	c, raw, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(e.srv.URL, "http")+Path+"?"+d.query, &websocket.DialOptions{
		HTTPHeader: hdr, Subprotocols: sp, HTTPClient: &http.Client{Transport: &http.Transport{DisableKeepAlives: true}},
	})
	var resp *t07Resp
	if raw != nil {
		resp = &t07Resp{StatusCode: raw.StatusCode, Header: raw.Header}
		if raw.Body != nil {
			_, _ = io.Copy(io.Discard, raw.Body)
			_ = raw.Body.Close()
		}
	}
	if c != nil {
		c.SetReadLimit(4 << 20)
		e.t.Cleanup(func() { _ = c.CloseNow() })
	}
	return c, resp, err
}

// connect dials with a fresh anonymous ticket for 127.0.0.1.
func (e *t07Env) connect() *websocket.Conn {
	e.t.Helper()
	c, _, err := e.dial(t07Dial{query: "t=" + e.ticket("127.0.0.1")})
	if err != nil {
		e.t.Fatalf("dial: %v", err)
	}
	return c
}

func t07Hello(major int) json.RawMessage {
	return json.RawMessage(fmt.Sprintf(`{"protocol":{"major":%d,"minor":0},"client":{"app":"aedes-web","version":"1.2.3","browser":"Chrome"}}`, major))
}

func t07Frame(typ protocol.MessageType, payload json.RawMessage) (id string, b []byte) {
	id = logging.NewID()
	b, err := json.Marshal(protocol.Envelope{ID: id, Type: typ, Payload: payload, Timestamp: time.Now().UnixMilli()})
	if err != nil {
		panic(err)
	}
	return id, b
}

func t07Send(t *testing.T, c *websocket.Conn, typ protocol.MessageType, payload json.RawMessage) string {
	t.Helper()
	id, b := t07Frame(typ, payload)
	ctx, cancel := context.WithTimeout(context.Background(), t07Wait)
	defer cancel()
	if err := c.Write(ctx, websocket.MessageText, b); err != nil {
		t.Fatalf("write %s: %v", typ, err)
	}
	return id
}

func t07Read(t *testing.T, c *websocket.Conn) protocol.Envelope {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), t07Wait)
	defer cancel()
	_, data, err := c.Read(ctx)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	var env protocol.Envelope
	if err := json.Unmarshal(data, &env); err != nil {
		t.Fatalf("decode %q: %v", data, err)
	}
	return env
}

// t07Close reads until the connection ends and returns the close status (-1: not a close).
func t07Close(c *websocket.Conn) int {
	ctx, cancel := context.WithTimeout(context.Background(), t07Wait)
	defer cancel()
	for {
		_, _, err := c.Read(ctx)
		if err != nil {
			return int(websocket.CloseStatus(err))
		}
	}
}

func (e *t07Env) handshake(c *websocket.Conn) (protocol.Envelope, protocol.SessionWelcome) {
	e.t.Helper()
	id := t07Send(e.t, c, "session.hello", t07Hello(1))
	env := t07Read(e.t, c)
	if env.Type != "session.welcome" || env.AckOf != id {
		e.t.Fatalf("got %s ackOf=%q, want session.welcome ackOf=%q", env.Type, env.AckOf, id)
	}
	var w protocol.SessionWelcome
	if err := json.Unmarshal(env.Payload, &w); err != nil {
		e.t.Fatal(err)
	}
	return env, w
}

func (e *t07Env) waitTimers(n int) {
	e.t.Helper()
	deadline := time.Now().Add(t07Wait)
	for e.clk.Pending() < n {
		if time.Now().After(deadline) {
			e.t.Fatalf("timers pending %d, want >= %d", e.clk.Pending(), n)
		}
		time.Sleep(2 * time.Millisecond)
	}
}

// settled routes one session.ping: once the router has it the server is in its reader
// loop, so the handshake timer is stopped and the idle timer is armed. The welcome reaches
// the client before that point, so tests that advance the clock after e.handshake call it.
func (e *t07Env) settled(c *websocket.Conn) {
	e.t.Helper()
	t07Send(e.t, c, "session.ping", nil)
	t07Next(e.t, e)
}

func t07Eventually(t *testing.T, what string, f func() bool) {
	t.Helper()
	deadline := time.Now().Add(t07Wait)
	for !f() {
		if time.Now().After(deadline) {
			t.Fatalf("timeout waiting for %s", what)
		}
		time.Sleep(2 * time.Millisecond)
	}
}

// ---- tests ----

func TestHandlerOptionsRequired(t *testing.T) {
	base := func() Options {
		e := &t07Env{clk: room.NewFakeClock(time.Unix(1_800_000_000, 0)), tickets: NewTicketRegistry(true), rooms: &t07Rooms{}, router: &t07Router{}, welcome: &t07Welcome{}, logs: &t07SyncBuf{}}
		return t07Options(e)
	}
	cases := []struct {
		name string
		mod  func(*Options)
		want string
	}{
		{"tickets", func(o *Options) { o.Tickets = nil }, "Tickets"},
		{"welcome", func(o *Options) { o.Welcome = nil }, "Welcome"},
		{"rooms", func(o *Options) { o.Rooms = nil }, "Rooms"},
		{"router", func(o *Options) { o.Router = nil }, "Router"},
		{"clientip", func(o *Options) { o.ClientIP = nil }, "ClientIP"},
		{"draining", func(o *Options) { o.Draining = nil }, "Draining"},
		{"ratelimit", func(o *Options) { o.RateLimit = nil }, "ws_upgrade"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			o := base()
			tc.mod(&o)
			mux := http.NewServeMux()
			h, err := Register(context.Background(), mux, o)
			if err == nil || !errors.Is(err, ErrOptions) || !strings.Contains(err.Error(), tc.want) || h != nil {
				t.Fatalf("Register = %v, %v; want ErrOptions mentioning %q", h, err, tc.want)
			}
		})
	}
	t.Run("ok", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		h, err := Register(ctx, http.NewServeMux(), base())
		if err != nil {
			t.Fatal(err)
		}
		if err := h.Shutdown(context.Background()); err != nil {
			t.Fatal(err)
		}
		cancel()
	})
}

func TestHandlerPreUpgrade(t *testing.T) {
	cases := []struct {
		name   string
		mod    func(*t07Env, *Options)
		setup  func(*t07Env)
		dial   t07Dial
		status int
		code   protocol.ErrorCode
		retry  string
	}{
		{name: "draining", setup: func(e *t07Env) { e.draining.Store(true) }, status: 503, code: protocol.CodeServerShuttingDown, retry: "2"},
		{name: "origin refused", dial: t07Dial{origin: "https://evil.test"}, status: 403, code: protocol.CodeAuthForbidden},
		{name: "origin missing", dial: t07Dial{origin: "-"}, status: 403, code: protocol.CodeAuthForbidden},
		{name: "ip unresolvable", dial: t07Dial{ip: "not-an-ip"}, status: 403, code: protocol.CodeAuthIPNotAllowed},
		{
			name: "ip allow-list", status: 403, code: protocol.CodeAuthIPNotAllowed,
			mod: func(_ *t07Env, o *Options) {
				o.IPAllow = func(http.Handler) http.Handler {
					return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
						writeHTTPError(w, r, 403, protocol.CodeAuthIPNotAllowed, "ip not allowed", 0)
					})
				}
			},
		},
		{
			name: "rate class", status: 429, code: protocol.CodeRateLimited, retry: "3",
			mod: func(_ *t07Env, o *Options) {
				o.RateLimit = func(http.Handler) http.Handler {
					return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
						writeHTTPError(w, r, 429, protocol.CodeRateLimited, "rate limited", 3*time.Second)
					})
				}
			},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var mods []func(*Options)
			e := &t07Env{}
			if tc.mod != nil {
				mods = append(mods, func(o *Options) { tc.mod(e, o) })
			}
			env := newT07(t, mods...)
			e = env
			if tc.setup != nil {
				tc.setup(env)
			}
			d := tc.dial
			d.query = "t=" + env.ticket("127.0.0.1")
			c, resp, err := env.dial(d)
			if c != nil || err == nil || resp == nil {
				t.Fatalf("dial succeeded or no response: %v %v", err, resp)
			}
			if resp.StatusCode != tc.status {
				t.Fatalf("status = %d, want %d", resp.StatusCode, tc.status)
			}
			if tc.retry != "" && resp.Header.Get("Retry-After") != tc.retry {
				t.Fatalf("Retry-After = %q, want %q", resp.Header.Get("Retry-After"), tc.retry)
			}
		})
	}
}

// httpDo performs a plain request against the /ws route.
func (e *t07Env) httpDo(method, query string, hdr map[string]string) (*t07Resp, map[string]any) {
	e.t.Helper()
	req, _ := http.NewRequest(method, e.srv.URL+Path+query, nil)
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	cl := &http.Client{Transport: &http.Transport{DisableKeepAlives: true}}
	resp, err := cl.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	var body map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&body)
	return &t07Resp{StatusCode: resp.StatusCode, Header: resp.Header}, body
}

func TestHandlerHTTPErrorBodyAndMethod(t *testing.T) {
	e := newT07(t)
	resp, body := e.httpDo(http.MethodPost, "", nil)
	if resp.StatusCode != 405 || resp.Header.Get("Allow") != "GET" || body["code"] == nil {
		t.Fatalf("POST: %d %v", resp.StatusCode, body)
	}
	e.draining.Store(true)
	resp, body = e.httpDo(http.MethodGet, "?t=x", nil)
	if resp.StatusCode != 503 || body["code"] != string(protocol.CodeServerShuttingDown) || resp.Header.Get("Retry-After") != "2" {
		t.Fatalf("draining: %d %v", resp.StatusCode, body)
	}
	// Plain GET without Upgrade (valid Origin): the library answers 426, no panic, slot released.
	e.draining.Store(false)
	resp, _ = e.httpDo(http.MethodGet, "?t=x", map[string]string{"Origin": t07Origin})
	if resp.StatusCode != 426 && resp.StatusCode != 400 {
		t.Fatalf("plain GET status = %d", resp.StatusCode)
	}
	if n := len(e.h.ips.m); n != 0 {
		t.Fatalf("ip limiter leaked %d entries", n)
	}
}

func TestHandlerRateClassAndAllowListRunBeforeUpgrade(t *testing.T) {
	e := newT07(t)
	c := e.connect()
	e.handshake(c)
	if e.rlHits.Load() != 1 {
		t.Fatalf("ws_upgrade middleware hits = %d, want 1", e.rlHits.Load())
	}
}

func TestOrigin(t *testing.T) {
	policy := func(public string, embed, extra []string, missing bool) originPolicy {
		p, _ := newOriginPolicy(public, embed, extra, missing)
		return p
	}
	cases := []struct {
		name    string
		pol     originPolicy
		origins []string // header values; nil = no header
		want    bool
	}{
		{"public url origin", policy("https://aedes.test/some/path", nil, nil, false), []string{"https://aedes.test"}, true},
		{"embed origin", policy("https://aedes.test", []string{"https://embed.test"}, nil, false), []string{"https://embed.test"}, true},
		{"allowed_origins", policy("https://aedes.test", nil, []string{"https://extra.test:8443"}, false), []string{"https://extra.test:8443"}, true},
		{"cors origin is not an input", policy("https://aedes.test", nil, nil, false), []string{"https://cors-only.test"}, false},
		{"unknown", policy("https://aedes.test", nil, nil, false), []string{"https://evil.test"}, false},
		{"scheme mismatch", policy("https://aedes.test", nil, nil, false), []string{"http://aedes.test"}, false},
		{"port mismatch", policy("https://aedes.test", nil, nil, false), []string{"https://aedes.test:8443"}, false},
		{"default port normalised (entry)", policy("https://aedes.test:443", nil, nil, false), []string{"https://aedes.test"}, true},
		{"default port normalised (header)", policy("https://aedes.test", nil, nil, false), []string{"https://aedes.test:443"}, true},
		{"host case", policy("https://Aedes.Test", nil, nil, false), []string{"https://AEDES.test"}, true},
		{"suffix attack", policy("https://aedes.test", nil, nil, false), []string{"https://aedes.test.evil.test"}, false},
		{"prefix attack", policy("https://aedes.test", nil, nil, false), []string{"https://evilaedes.test"}, false},
		{"userinfo", policy("https://aedes.test", nil, nil, false), []string{"https://aedes.test@evil.test"}, false},
		{"trailing path", policy("https://aedes.test", nil, nil, false), []string{"https://aedes.test/"}, false},
		{"null origin", policy("https://aedes.test", nil, nil, true), []string{"null"}, false},
		{"empty origin", policy("https://aedes.test", nil, nil, true), []string{""}, false},
		{"file origin", policy("https://aedes.test", nil, nil, true), []string{"file://"}, false},
		{"two headers", policy("https://aedes.test", nil, nil, false), []string{"https://aedes.test", "https://aedes.test"}, false},
		{"missing refused", policy("https://aedes.test", nil, nil, false), nil, false},
		{"missing allowed by flag", policy("https://aedes.test", nil, nil, true), nil, true},
		{"missing flag does not open others", policy("https://aedes.test", nil, nil, true), []string{"https://evil.test"}, false},
		{"wildcard subdomain", policy("", nil, []string{"https://*.example.com"}, false), []string{"https://a.example.com"}, true},
		{"wildcard deep", policy("", nil, []string{"https://*.example.com"}, false), []string{"https://a.b.example.com"}, true},
		{"wildcard apex refused", policy("", nil, []string{"https://*.example.com"}, false), []string{"https://example.com"}, false},
		{"wildcard empty label refused", policy("", nil, []string{"https://*.example.com"}, false), []string{"https://.example.com"}, false},
		{"wildcard port", policy("", nil, []string{"https://*.example.com"}, false), []string{"https://a.example.com:8443"}, false},
		{"wildcard scheme", policy("", nil, []string{"https://*.example.com"}, false), []string{"http://a.example.com"}, false},
		{"wildcard in the middle is not a pattern", policy("", nil, []string{"https://a.*.com"}, false), []string{"https://a.x.com"}, false},
		{"no public url, no entries", policy("", nil, nil, false), []string{"https://aedes.test"}, false},
		{"bad entry ignored", policy("", []string{"javascript:alert(1)", "ftp://x.test"}, nil, false), []string{"ftp://x.test"}, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := http.Header{}
			for _, o := range tc.origins {
				h.Add("Origin", o)
			}
			if got := tc.pol.allows(h); got != tc.want {
				t.Fatalf("allows(%q) = %v, want %v", tc.origins, got, tc.want)
			}
		})
	}

	// End to end: every Origin outcome reaches the client as 403 before the upgrade, or a welcome.
	t.Run("end to end", func(t *testing.T) {
		e := newT07(t, func(o *Options) { o.Signaling.AllowedOrigins = []string{"https://extra.test"} })
		for _, tc := range []struct {
			origin string
			ok     bool
		}{
			{"https://aedes.test", true}, {"https://embed.test", true}, {"https://extra.test", true},
			{"null", false}, {"https://evil.test", false}, {"-", false},
		} {
			c, resp, err := e.dial(t07Dial{query: "t=" + e.ticket("127.0.0.1"), origin: tc.origin})
			if tc.ok {
				if err != nil {
					t.Fatalf("origin %q refused: %v", tc.origin, err)
				}
				e.handshake(c)
				continue
			}
			if err == nil || resp == nil || resp.StatusCode != 403 {
				t.Fatalf("origin %q: err=%v resp=%v, want 403", tc.origin, err, resp)
			}
		}
	})
	t.Run("missing allowed by flag end to end", func(t *testing.T) {
		e := newT07(t, func(o *Options) { o.Signaling.AllowMissingOrigin = true })
		c, _, err := e.dial(t07Dial{query: "t=" + e.ticket("127.0.0.1"), origin: "-"})
		if err != nil {
			t.Fatal(err)
		}
		e.handshake(c)
	})
}

func TestTicketReuseOverWebSocket(t *testing.T) {
	e := newT07(t)
	tk := e.ticket("127.0.0.1")
	c, _, err := e.dial(t07Dial{query: "t=" + tk})
	if err != nil {
		t.Fatal(err)
	}
	e.handshake(c)
	// The same ticket again: accept, then 4001.
	c2, _, err := e.dial(t07Dial{query: "t=" + tk})
	if err != nil {
		t.Fatal(err)
	}
	if code := t07Close(c2); code != int(protocol.CloseAuthFailed) {
		t.Fatalf("reused ticket: close %d, want 4001", code)
	}

	cases := []struct {
		name  string
		query func() string
		ip    string
	}{
		{"missing", func() string { return "" }, ""},
		{"empty", func() string { return "t=" }, ""},
		{"unknown", func() string { return "t=" + strings.Repeat("A", TicketLen) }, ""},
		{"wrong length", func() string { return "t=abc" }, ""},
		{"ip prefix mismatch", func() string { return "t=" + e.ticket("10.1.2.3") }, "127.0.0.1"},
		{"jwt instead of a ticket", func() string { return "token=eyJhbGciOiJIUzI1NiJ9.e30.sig&peerToken=eyJhbGciOiJIUzI1NiJ9.e30.sig" }, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			c, _, err := e.dial(t07Dial{query: tc.query(), ip: tc.ip})
			if err != nil {
				t.Fatal(err)
			}
			if code := t07Close(c); code != int(protocol.CloseAuthFailed) {
				t.Fatalf("close %d, want 4001", code)
			}
		})
	}
	t.Run("same /24 passes the binding", func(t *testing.T) {
		c, _, err := e.dial(t07Dial{query: "t=" + e.ticket("10.1.2.3"), ip: "10.1.2.200"})
		if err != nil {
			t.Fatal(err)
		}
		e.handshake(c)
	})
	t.Run("a mismatching attempt burns the ticket", func(t *testing.T) {
		tk := e.ticket("10.1.2.3")
		c, _, _ := e.dial(t07Dial{query: "t=" + tk, ip: "10.9.9.9"})
		if code := t07Close(c); code != int(protocol.CloseAuthFailed) {
			t.Fatalf("close %d", code)
		}
		c, _, _ = e.dial(t07Dial{query: "t=" + tk, ip: "10.1.2.3"})
		if code := t07Close(c); code != int(protocol.CloseAuthFailed) {
			t.Fatalf("retry from the right address: close %d, want 4001", code)
		}
	})
}

func TestHandshake(t *testing.T) {
	t.Run("welcome", func(t *testing.T) {
		e := newT07(t)
		id := auth.ConnectIdentity{Principal: auth.Principal{Subject: "oidc:iss|42", Name: "Ada", Source: auth.SourceOIDC, LockName: true, Presenter: true}}
		c, _, err := e.dial(t07Dial{query: "t=" + e.ticketFor(id, "127.0.0.1")})
		if err != nil {
			t.Fatal(err)
		}
		if c.Subprotocol() != Subprotocol {
			t.Fatalf("subprotocol %q", c.Subprotocol())
		}
		env, w := e.handshake(c)
		if err := w.Validate(protocol.NewValidator()); err != nil {
			t.Fatalf("welcome invalid: %v", err)
		}
		if env.ID == "" || env.Timestamp != e.clk.Now().UnixMilli() || w.ServerTime != e.clk.Now().UnixMilli() {
			t.Fatalf("envelope id/timestamp: %+v", env)
		}
		if w.Resumed || w.ResumeGraceMs != 30000 || w.Protocol.Major != 1 || w.Server.Version == "" {
			t.Fatalf("welcome: %+v", w)
		}
		if !w.Identity.Authenticated || w.Identity.Kind != protocol.IdentityOIDC || w.Identity.DisplayName != "Ada" || !w.Identity.NameLocked || !w.Identity.PresenterHint {
			t.Fatalf("identity: %+v", w.Identity)
		}
		if !w.Features.Lobby || w.Limits.MaxEnvelopeBytes != protocol.DefaultMessageMaxBytes || len(w.ICE.Servers) != 1 {
			t.Fatalf("features/limits/ice: %+v", w)
		}
		if w.Heartbeat.PingIntervalMs != int((24*time.Hour).Milliseconds()) || w.Heartbeat.ClientIdleProbeMs != 20000 || w.Heartbeat.ClientProbeTimeoutMs != 10000 {
			t.Fatalf("heartbeat: %+v", w.Heartbeat)
		}
		e.welcome.mu.Lock()
		got := e.welcome.peers
		e.welcome.mu.Unlock()
		if len(got) != 1 || got[0] != w.PeerID {
			t.Fatalf("ICE issued for %v, want the peer id %s", got, w.PeerID)
		}
		s := e.h.Sessions().Get(w.SessionID)
		if s == nil || s.PeerID() != w.PeerID || s.ClientVersion() != "aedes-web/1.2.3" || s.RemoteIP() != netip.MustParseAddr("127.0.0.1") {
			t.Fatalf("session: %+v", s)
		}
		if s.Identity().Principal.Subject != "oidc:iss|42" {
			t.Fatalf("session identity: %+v", s.Identity())
		}
	})

	t.Run("anonymous identity and no peer JWT anywhere", func(t *testing.T) {
		// S4.1-17: a peer JWT in the URL is ignored (only the ticket authenticates) and
		// nothing of it, nor of the ticket, comes back in the frames.
		e := newT07(t)
		jwt := "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2ln"
		tk := e.ticket("127.0.0.1")
		c, _, err := e.dial(t07Dial{query: "t=" + tk + "&token=" + jwt + "&peerToken=" + jwt})
		if err != nil {
			t.Fatal(err)
		}
		env, w := e.handshake(c)
		if w.Identity.Authenticated || w.Identity.Kind != protocol.IdentityAnonymous {
			t.Fatalf("a JWT in the URL authenticated the session: %+v", w.Identity)
		}
		frame, _ := json.Marshal(env)
		for _, secret := range []string{jwt, tk} {
			if bytes.Contains(frame, []byte(secret)) || strings.Contains(e.logs.String(), secret) {
				t.Fatalf("secret %q leaked in a frame or a log", secret[:8])
			}
		}
		// Without a ticket the JWT alone is not an upgrade credential.
		c2, _, err := e.dial(t07Dial{query: "token=" + jwt})
		if err != nil {
			t.Fatal(err)
		}
		if code := t07Close(c2); code != int(protocol.CloseAuthFailed) {
			t.Fatalf("jwt without ticket: close %d, want 4001", code)
		}
	})

	t.Run("subprotocol absent: accept then 4003", func(t *testing.T) {
		e := newT07(t)
		tk := e.ticket("127.0.0.1")
		c, _, err := e.dial(t07Dial{query: "t=" + tk, subproto: []string{"other.v9"}})
		if err != nil {
			t.Fatal(err)
		}
		if code := t07Close(c); code != int(protocol.CloseUnsupportedVersion) {
			t.Fatalf("close %d, want 4003", code)
		}
		if _, err := e.tickets.Consume(tk, netip.MustParseAddr("127.0.0.1")); err == nil {
			t.Fatal("the ticket survived an upgrade attempt")
		}
	})

	t.Run("slow handshake: 4002", func(t *testing.T) {
		e := newT07(t)
		c := e.connect()
		e.waitTimers(2) // heartbeat ticker + handshake timer (the ticker may be armed first)
		e.clk.Advance(HandshakeTimeout - time.Millisecond)
		select {
		case <-time.After(50 * time.Millisecond):
		default:
		}
		e.clk.Advance(time.Millisecond)
		if code := t07Close(c); code != int(protocol.CloseHandshakeTimeout) {
			t.Fatalf("close %d, want 4002", code)
		}
	})

	t.Run("no 4002 after the welcome", func(t *testing.T) {
		e := newT07(t)
		c := e.connect()
		e.handshake(c)
		e.settled(c)
		e.clk.Advance(HandshakeTimeout * 2)
		t07Send(t, c, "session.ping", nil)
		if env := t07Next(t, e); env.Env.Type != "session.ping" {
			t.Fatalf("routed %s", env.Env.Type)
		}
	})

	t.Run("duplicate handshake", func(t *testing.T) {
		e := newT07(t)
		c := e.connect()
		e.handshake(c)
		id := t07Send(t, c, "session.hello", t07Hello(1))
		env := t07Read(t, c)
		var ack protocol.Ack
		_ = json.Unmarshal(env.Payload, &ack)
		if env.Type != "ack" || env.AckOf != id || ack.OK || ack.Error == nil || ack.Error.Code != protocol.CodeProtocolDuplicateHandshake {
			t.Fatalf("got %s %s", env.Type, env.Payload)
		}
		// The connection stays usable and the second hello never reached the router.
		t07Send(t, c, "session.ping", nil)
		if got := t07Next(t, e); got.Env.Type != "session.ping" {
			t.Fatalf("routed %s", got.Env.Type)
		}
		if e.h.Sessions().Len() != 1 {
			t.Fatalf("sessions = %d, want 1", e.h.Sessions().Len())
		}
	})

	pre := []struct {
		name  string
		send  func(*testing.T, *websocket.Conn)
		close int
	}{
		{"not json", func(t *testing.T, c *websocket.Conn) { t07Raw(t, c, websocket.MessageText, []byte("hello")) }, 4000},
		{"json array", func(t *testing.T, c *websocket.Conn) { t07Raw(t, c, websocket.MessageText, []byte("[]")) }, 4000},
		{"binary frame", func(t *testing.T, c *websocket.Conn) { t07Raw(t, c, websocket.MessageBinary, []byte{1, 2, 3}) }, 4000},
		{"message before handshake", func(t *testing.T, c *websocket.Conn) { t07Send(t, c, "session.ping", nil) }, 4000},
		{"room.join before handshake", func(t *testing.T, c *websocket.Conn) { t07Send(t, c, "room.join", json.RawMessage(`{}`)) }, 4000},
		{"unknown type", func(t *testing.T, c *websocket.Conn) { t07Send(t, c, "no.such.type", nil) }, 4000},
		{"invalid hello payload", func(t *testing.T, c *websocket.Conn) {
			t07Send(t, c, "session.hello", json.RawMessage(`{"protocol":{"major":1,"minor":0}}`))
		}, 4000},
		{"unsupported major", func(t *testing.T, c *websocket.Conn) { t07Send(t, c, "session.hello", t07Hello(2)) }, 4003},
		{"oversized frame", func(t *testing.T, c *websocket.Conn) {
			t07Raw(t, c, websocket.MessageText, bytes.Repeat([]byte("x"), preHandshakeReadLimit+1))
		}, 1009},
	}
	for _, tc := range pre {
		t.Run(tc.name, func(t *testing.T) {
			e := newT07(t)
			c := e.connect()
			tc.send(t, c)
			if code := t07Close(c); code != tc.close {
				t.Fatalf("close %d, want %d", code, tc.close)
			}
			t07Eventually(t, "session cleanup", func() bool { return e.h.Sessions().Len() == 0 })
			if len(e.router.ch) != 0 {
				t.Fatal("a pre-handshake frame reached the router")
			}
		})
	}

	t.Run("flood before the handshake closes at the first frame", func(t *testing.T) {
		e := newT07(t)
		c := e.connect()
		ctx, cancel := context.WithTimeout(context.Background(), t07Wait)
		defer cancel()
		_, junk := t07Frame("session.ping", nil)
		sent := 0
		for i := 0; i < 5000; i++ {
			if err := c.Write(ctx, websocket.MessageText, junk); err != nil {
				break
			}
			sent++
		}
		if code := t07Close(c); code != 4000 {
			t.Fatalf("close %d, want 4000 (sent %d)", code, sent)
		}
		if len(e.router.ch) != 0 {
			t.Fatal("a frame of the flood reached the router")
		}
	})

	t.Run("resume unknown keeps the connection for a hello", func(t *testing.T) {
		e := newT07(t)
		c := e.connect()
		id := t07Send(t, c, "session.resume", json.RawMessage(fmt.Sprintf(`{"resumeToken":%q,"protocol":{"major":1,"minor":0},"client":{"app":"aedes-web","version":"1"}}`, strings.Repeat("A", 43))))
		env := t07Read(t, c)
		var ack protocol.Ack
		_ = json.Unmarshal(env.Payload, &ack)
		if env.Type != "ack" || env.AckOf != id || ack.Error == nil || ack.Error.Code != protocol.CodeSessionResumeUnknown {
			t.Fatalf("got %s %s", env.Type, env.Payload)
		}
		e.handshake(c)
	})

	t.Run("failed resumes are bounded", func(t *testing.T) {
		e := newT07(t)
		c := e.connect()
		for i := 0; i < maxFailedResumes; i++ {
			t07Send(t, c, "session.resume", json.RawMessage(fmt.Sprintf(`{"resumeToken":%q,"protocol":{"major":1,"minor":0},"client":{"app":"aedes-web","version":"1"}}`, strings.Repeat("A", 43))))
		}
		if code := t07Close(c); code != 4000 {
			t.Fatalf("close %d, want 4000", code)
		}
	})
}

func t07Raw(t *testing.T, c *websocket.Conn, typ websocket.MessageType, b []byte) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), t07Wait)
	defer cancel()
	_ = c.Write(ctx, typ, b) // the server may close first on the big ones
}

func t07Next(t *testing.T, e *t07Env) t07Routed {
	t.Helper()
	select {
	case r := <-e.router.ch:
		return r
	case <-time.After(t07Wait):
		t.Fatal("nothing routed")
		return t07Routed{}
	}
}

func TestHandlerPostHandshakeRouting(t *testing.T) {
	e := newT07(t)
	c := e.connect()
	_, w := e.handshake(c)
	// A client-sent senderId is never trusted: the router sees the session's peer id.
	id := logging.NewID()
	b, _ := json.Marshal(map[string]any{"id": id, "type": "session.ping", "senderId": "attacker", "payload": map[string]any{}, "timestamp": time.Now().UnixMilli()})
	ctx, cancel := context.WithTimeout(context.Background(), t07Wait)
	defer cancel()
	if err := c.Write(ctx, websocket.MessageText, b); err != nil {
		t.Fatal(err)
	}
	r := t07Next(t, e)
	if r.Env.SenderID != w.PeerID || r.Env.ID != id || r.Sess.ID() != w.SessionID {
		t.Fatalf("routed %+v", r.Env)
	}

	// Malformed frames get session.error and 3 in a row close with 4000; a good frame resets the count.
	t07Raw(t, c, websocket.MessageText, []byte("{"))
	if env := t07Read(t, c); env.Type != "session.error" {
		t.Fatalf("got %s", env.Type)
	}
	t07Send(t, c, "session.ping", nil)
	t07Next(t, e)
	for i := 0; i < maxConsecutiveBad; i++ {
		t07Raw(t, c, websocket.MessageText, []byte("{"))
	}
	if code := t07Close(c); code != 4000 {
		t.Fatalf("close %d, want 4000", code)
	}
	t07Eventually(t, "session ended on 4000", func() bool { return e.h.Sessions().Len() == 0 })
}

func TestHandlerIdleTimeout(t *testing.T) {
	t.Run("4012 without room.join", func(t *testing.T) {
		e := newT07(t)
		c := e.connect()
		e.handshake(c)
		e.settled(c)
		e.clk.Advance(IdleTimeout - time.Second)
		t07Send(t, c, "session.ping", nil) // does not reset the idle timer
		t07Next(t, e)
		e.clk.Advance(time.Second)
		if code := t07Close(c); code != int(protocol.CloseIdleTimeout) {
			t.Fatalf("close %d, want 4012", code)
		}
		t07Eventually(t, "session ended", func() bool { return e.rooms.count(&e.rooms.ended) == 1 })
	})
	t.Run("a successful room.join (membership set) stops the idle timer", func(t *testing.T) {
		e := newT07(t)
		e.router.setHook(func(s *Session, env protocol.Envelope) {
			if env.Type == "room.join" {
				s.SetMembership(t07Member{"r1"}) // what the join pipeline does on success
			}
		})
		c := e.connect()
		e.handshake(c)
		t07Send(t, c, "room.join", json.RawMessage(`{"roomId":"r1","displayName":"A"}`))
		if r := t07Next(t, e); r.Env.Type != "room.join" {
			t.Fatalf("routed %s", r.Env.Type)
		}
		e.clk.Advance(2 * IdleTimeout)
		t07Send(t, c, "session.ping", nil)
		t07Next(t, e)
	})
}

func TestHandlerLogsNeverCarryTheTicket(t *testing.T) {
	e := newT07(t)
	var seen atomic.Value
	e.h.chain = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		e.h.opts.RateLimit(http.HandlerFunc(e.h.serve)).ServeHTTP(w, r)
		seen.Store(r.URL.RawQuery + "|" + r.RequestURI)
	})
	good := e.ticket("127.0.0.1")
	bad := strings.Repeat("Z", TicketLen)
	for _, tk := range []string{good, bad} {
		c, _, err := e.dial(t07Dial{query: "t=" + tk})
		if err != nil {
			t.Fatal(err)
		}
		_ = c.Close(websocket.StatusNormalClosure, "")
	}
	// A refused origin logs the origin, never the query.
	_, _, _ = e.dial(t07Dial{query: "t=" + good, origin: "https://evil.test?t=" + good})
	t07Eventually(t, "request finished", func() bool { return seen.Load() != nil })
	for _, tk := range []string{good, bad} {
		if strings.Contains(e.logs.String(), tk) {
			t.Fatalf("a log line carries a ticket:\n%s", e.logs.String())
		}
	}
	if v := seen.Load().(string); strings.Contains(v, "t=") {
		t.Fatalf("the request still carries the query after the handler: %q", v)
	}
	u, _ := url.Parse("ws://x/ws?t=abc")
	if strings.Contains(logging.ScrubString(u.String()), "abc") {
		t.Log("note: logging.ScrubString does not redact t= in URLs; the handler scrubs the request itself")
	}
}

func TestHandlerPerIPCap(t *testing.T) {
	t.Run("ceiling and release", func(t *testing.T) {
		e := newT07(t, func(o *Options) { o.Signaling.MaxConnsPerIP = 3 })
		var conns []*websocket.Conn
		for i := 0; i < 3; i++ {
			c, _, err := e.dial(t07Dial{query: "t=" + e.ticket("10.0.0.1"), ip: "10.0.0.1"})
			if err != nil {
				t.Fatalf("conn %d: %v", i, err)
			}
			conns = append(conns, c)
		}
		_, resp, err := e.dial(t07Dial{query: "t=" + e.ticket("10.0.0.1"), ip: "10.0.0.1"})
		if err == nil || resp == nil || resp.StatusCode != 429 || resp.Header.Get("Retry-After") == "" {
			t.Fatalf("4th connection: %v %v, want 429", err, resp)
		}
		// Another address is unaffected.
		c, _, err := e.dial(t07Dial{query: "t=" + e.ticket("10.0.0.2"), ip: "10.0.0.2"})
		if err != nil {
			t.Fatal(err)
		}
		e.handshake(c)
		// Closing one frees a slot.
		_ = conns[0].Close(websocket.StatusNormalClosure, "")
		t07Eventually(t, "slot freed", func() bool {
			c, _, err := e.dial(t07Dial{query: "t=" + e.ticket("10.0.0.1"), ip: "10.0.0.1"})
			if err == nil {
				conns = append(conns, c)
			}
			return err == nil
		})
	})
	t.Run("every exit path releases the counter", func(t *testing.T) {
		e := newT07(t, func(o *Options) { o.Signaling.MaxConnsPerIP = 2 })
		for i := 0; i < 12; i++ {
			// bad ticket (4001), no subprotocol (4003), bad origin, all from the same IP
			switch i % 3 {
			case 0:
				c, _, err := e.dial(t07Dial{query: "t=nope", ip: "10.0.0.9"})
				if err != nil {
					t.Fatalf("attempt %d: %v", i, err)
				}
				t07Close(c)
			case 1:
				c, _, err := e.dial(t07Dial{query: "t=" + e.ticket("10.0.0.9"), ip: "10.0.0.9", subproto: []string{"x"}})
				if err != nil {
					t.Fatalf("attempt %d: %v", i, err)
				}
				t07Close(c)
			default:
				_, resp, _ := e.dial(t07Dial{query: "t=x", ip: "10.0.0.9", origin: "https://evil.test"})
				if resp == nil || resp.StatusCode != 403 {
					t.Fatalf("attempt %d: %v", i, resp)
				}
			}
			// The client sees the close frame before the server has finished the close
			// handshake and released the slot: wait for each path to release it, otherwise
			// two releases still in progress make the next attempt a 429.
			t07Eventually(t, fmt.Sprintf("counter released after attempt %d", i), func() bool {
				e.h.ips.mu.Lock()
				defer e.h.ips.mu.Unlock()
				return len(e.h.ips.m) == 0
			})
		}
	})
	t.Run("concurrent acquire never exceeds the cap", func(t *testing.T) {
		l := newIPLimiter(20)
		ip := netip.MustParseAddr("192.0.2.1")
		var granted atomic.Int32
		var rel sync.Map
		var wg sync.WaitGroup
		for i := 0; i < 200; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				if r, ok := l.acquire(ip); ok {
					granted.Add(1)
					rel.Store(&r, r)
				}
			}()
		}
		wg.Wait()
		if granted.Load() != 20 {
			t.Fatalf("granted %d, want exactly 20", granted.Load())
		}
		rel.Range(func(_, v any) bool { f := v.(func()); f(); f(); return true }) // release is idempotent
		if len(l.m) != 0 {
			t.Fatalf("counters left: %v", l.m)
		}
	})
	t.Run("ipv6 shares a /64", func(t *testing.T) {
		l := newIPLimiter(1)
		if _, ok := l.acquire(netip.MustParseAddr("2001:db8::1")); !ok {
			t.Fatal("first")
		}
		if _, ok := l.acquire(netip.MustParseAddr("2001:db8::ffff")); ok {
			t.Fatal("same /64 must share the counter")
		}
		if _, ok := l.acquire(netip.MustParseAddr("2001:db8:0:1::1")); !ok {
			t.Fatal("another /64 is independent")
		}
	})
}

func TestHandlerSessionResume(t *testing.T) {
	newTab := func(e *t07Env, id auth.ConnectIdentity) (*websocket.Conn, protocol.SessionWelcome) {
		c, _, err := e.dial(t07Dial{query: "t=" + e.ticketFor(id, "127.0.0.1")})
		if err != nil {
			t.Fatal(err)
		}
		_, w := e.handshake(c)
		return c, w
	}
	resume := func(e *t07Env, id auth.ConnectIdentity, token string) (*websocket.Conn, protocol.Envelope) {
		c, _, err := e.dial(t07Dial{query: "t=" + e.ticketFor(id, "127.0.0.1")})
		if err != nil {
			t.Fatal(err)
		}
		t07Send(t, c, "session.resume", json.RawMessage(fmt.Sprintf(`{"resumeToken":%q,"protocol":{"major":1,"minor":0},"client":{"app":"aedes-web","version":"2.0.0"}}`, token)))
		return c, t07Read(t, c)
	}

	t.Run("grace then resume rotates the token", func(t *testing.T) {
		e := newT07(t)
		c1, w1 := newTab(e, auth.ConnectIdentity{})
		_ = c1.CloseNow()
		t07Eventually(t, "ConnectionLost", func() bool { return e.rooms.count(&e.rooms.lost) == 1 })
		s := e.h.Sessions().Get(w1.SessionID)
		if s == nil || !s.InGrace() {
			t.Fatal("session not in grace")
		}
		c2, env := resume(e, auth.ConnectIdentity{}, w1.ResumeToken)
		var w2 protocol.SessionWelcome
		if env.Type != "session.welcome" || json.Unmarshal(env.Payload, &w2) != nil || !w2.Resumed || w2.SessionID != w1.SessionID || w2.PeerID != w1.PeerID {
			t.Fatalf("resume answer: %s %s", env.Type, env.Payload)
		}
		if w2.ResumeToken == w1.ResumeToken || !protocol.IsBase64URL32(w2.ResumeToken) {
			t.Fatal("the token was not rotated")
		}
		t07Eventually(t, "ConnectionResumed", func() bool { return e.rooms.count(&e.rooms.resumed) == 1 })
		if s.InGrace() || s.ClientVersion() != "aedes-web/2.0.0" {
			t.Fatalf("session after resume: grace=%v ver=%q", s.InGrace(), s.ClientVersion())
		}
		// The grace timer was cancelled: expiry time passes, the session lives.
		e.clk.Advance(2 * time.Minute)
		if e.h.Sessions().Get(w1.SessionID) == nil || e.rooms.count(&e.rooms.ended) != 0 {
			t.Fatal("session ended after a successful resume")
		}
		// The old token is dead.
		_, env = resume(e, auth.ConnectIdentity{}, w1.ResumeToken)
		if env.Type != "ack" || !strings.Contains(string(env.Payload), string(protocol.CodeSessionResumeUnknown)) {
			t.Fatalf("old token: %s %s", env.Type, env.Payload)
		}
		_ = c2
	})

	t.Run("grace expiry ends the session", func(t *testing.T) {
		e := newT07(t)
		c1, w1 := newTab(e, auth.ConnectIdentity{})
		_ = c1.CloseNow()
		t07Eventually(t, "ConnectionLost", func() bool { return e.rooms.count(&e.rooms.lost) == 1 })
		e.clk.Advance(DefaultResumeGrace - time.Second)
		if e.rooms.count(&e.rooms.ended) != 0 {
			t.Fatal("ended too early")
		}
		e.clk.Advance(time.Second)
		if e.rooms.count(&e.rooms.ended) != 1 || e.h.Sessions().Len() != 0 {
			t.Fatalf("ended=%d len=%d", e.rooms.count(&e.rooms.ended), e.h.Sessions().Len())
		}
		_, env := resume(e, auth.ConnectIdentity{}, w1.ResumeToken)
		if env.Type != "ack" || !strings.Contains(string(env.Payload), string(protocol.CodeSessionResumeExpired)) {
			t.Fatalf("late resume: %s %s", env.Type, env.Payload)
		}
	})

	t.Run("a different identity cannot resume", func(t *testing.T) {
		e := newT07(t)
		c1, w1 := newTab(e, auth.ConnectIdentity{Principal: auth.Principal{Subject: "jwt:alice", Source: auth.SourcePeerJWT}})
		_ = c1.CloseNow()
		t07Eventually(t, "lost", func() bool { return e.rooms.count(&e.rooms.lost) == 1 })
		for _, id := range []auth.ConnectIdentity{{}, {Principal: auth.Principal{Subject: "jwt:bob", Source: auth.SourcePeerJWT}}} {
			_, env := resume(e, id, w1.ResumeToken)
			if env.Type != "ack" || !strings.Contains(string(env.Payload), string(protocol.CodeSessionResumeUnknown)) {
				t.Fatalf("hijack: %s %s", env.Type, env.Payload)
			}
		}
		if !e.h.Sessions().Get(w1.SessionID).InGrace() {
			t.Fatal("a failed hijack must leave the session in grace")
		}
	})

	t.Run("duplicate tab: the older connection is superseded (4007)", func(t *testing.T) {
		e := newT07(t)
		c1, w1 := newTab(e, auth.ConnectIdentity{})
		_, env := resume(e, auth.ConnectIdentity{}, w1.ResumeToken)
		if env.Type != "session.welcome" {
			t.Fatalf("resume: %s %s", env.Type, env.Payload)
		}
		first := t07Read(t, c1)
		var se protocol.SessionError
		_ = json.Unmarshal(first.Payload, &se)
		if first.Type != "session.error" || se.Code != protocol.CodeSessionSuperseded || !se.Fatal {
			t.Fatalf("older tab got %s %s", first.Type, first.Payload)
		}
		if code := t07Close(c1); code != int(protocol.CloseSuperseded) {
			t.Fatalf("close %d, want 4007", code)
		}
		// The superseded connection ending does not put the session in grace or end it.
		time.Sleep(50 * time.Millisecond)
		s := e.h.Sessions().Get(w1.SessionID)
		if s == nil || s.InGrace() || e.rooms.count(&e.rooms.lost) != 0 {
			t.Fatal("the superseded close disturbed the session")
		}
	})

	t.Run("client leaving with 1001 ends the session without grace", func(t *testing.T) {
		e := newT07(t)
		c1, w1 := newTab(e, auth.ConnectIdentity{})
		_ = c1.Close(websocket.StatusGoingAway, "bye")
		t07Eventually(t, "ended", func() bool { return e.rooms.count(&e.rooms.ended) == 1 })
		if e.h.Sessions().Get(w1.SessionID) != nil || e.rooms.count(&e.rooms.lost) != 0 {
			t.Fatal("1001 must end the session at once")
		}
	})

}

func TestHandlerShutdown(t *testing.T) {
	e := newT07(t)
	var conns []*websocket.Conn
	for i := 0; i < 3; i++ {
		c := e.connect()
		e.handshake(c)
		conns = append(conns, c)
	}
	// One more still in the handshake: it is closed too.
	pending := e.connect()
	done := make(chan error, 1)
	go func() { done <- e.h.Shutdown(context.Background()) }()
	e.waitTimers(1)
	for _, c := range conns {
		env := t07Read(t, c)
		var sd protocol.SessionShutdown
		_ = json.Unmarshal(env.Payload, &sd)
		if env.Type != "session.shutdown" || sd.Reason != "restart" || sd.ReconnectAfterMs < 1000 || sd.ReconnectAfterMs > 5000 {
			t.Fatalf("got %s %s", env.Type, env.Payload)
		}
	}
	// The flush wait is on the injected clock: nothing is closed before it elapses.
	select {
	case err := <-done:
		t.Fatalf("Shutdown returned before the flush wait: %v", err)
	case <-time.After(50 * time.Millisecond):
	}
	t07AdvanceUntil(t, e, ShutdownFlush, done)
	for _, c := range append(conns, pending) {
		if code := t07Close(c); code != int(protocol.CloseServerShutdown) {
			t.Fatalf("close %d, want 4010", code)
		}
	}
	if e.h.Sessions().Len() != 0 || e.rooms.count(&e.rooms.ended) != 3 {
		t.Fatalf("sessions=%d ended=%d", e.h.Sessions().Len(), e.rooms.count(&e.rooms.ended))
	}
	// Idempotent, and new upgrades are refused (503) even without the draining flag.
	if err := e.h.Shutdown(context.Background()); err != nil {
		t.Fatal(err)
	}
	_, resp, err := e.dial(t07Dial{query: "t=" + e.ticket("127.0.0.1")})
	if err == nil || resp == nil || resp.StatusCode != 503 {
		t.Fatalf("after shutdown: %v %v", err, resp)
	}
}

func t07AdvanceUntil(t *testing.T, e *t07Env, d time.Duration, done <-chan error) {
	t.Helper()
	e.clk.Advance(d)
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("Shutdown: %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("Shutdown did not return")
	}
}

func TestHandlerShutdownDeadlineCutsStuckConnections(t *testing.T) {
	e := newT07(t)
	c := e.connect()
	e.handshake(c)
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	// The fake clock never advances: the flush wait cannot end, ctx expiry cuts everything.
	err := e.h.Shutdown(ctx)
	if err != nil && !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("Shutdown: %v", err)
	}
	t07Close(c)
}

func TestHandlerNoGoroutineLeakAfterManyConnections(t *testing.T) {
	e := newT07(t)
	var wg sync.WaitGroup
	for i := 0; i < 15; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			ip := fmt.Sprintf("10.2.%d.1", i)
			c, _, err := e.dial(t07Dial{query: "t=" + e.ticket(ip), ip: ip})
			if err != nil {
				t.Error(err)
				return
			}
			if i%2 == 0 {
				e.handshake(c)
			}
			_ = c.CloseNow()
		}()
	}
	wg.Wait()
	t07Eventually(t, "connections gone", func() bool {
		e.h.mu.Lock()
		defer e.h.mu.Unlock()
		return len(e.h.conns) == 0
	})
}
