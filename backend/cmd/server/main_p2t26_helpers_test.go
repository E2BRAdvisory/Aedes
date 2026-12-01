package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// P2-T26 wiring tests: a real server (run), real WebSocket clients (coder/websocket over the loopback), the
// rooms and the signaling on the clock of the test. Names carry the t26 prefix.

const (
	t26Origin = "http://127.0.0.1" // server.public_url of testConfig
	t26Wait   = 20 * time.Second   // only the failing path waits for it
)

// t26Rate lifts the per-address limits that a test client would hit (every test connects from 127.0.0.1).
const t26Rate = "ratelimit:\n  http:\n    connect_token: {max: 1000, window: 1m, burst: 1000}\n    ws_upgrade: {max: 1000, window: 1m, burst: 1000}\n"

// t26Turn is TURN with a secret, so that the ICE configuration carries credentials.
const t26Turn = "turn:\n  turn_urls: [\"turn:turn.example.com:3478\"]\n  credential_ttl: 1h\n  secret: "

// t26Proxy as a section makes 127.0.0.1 a trusted proxy: clients must then send X-Forwarded-For.
const t26Proxy = "@proxy"

// t26HashRooms as a section turns log.hash_room_ids on; "@shutdown_timeout=<duration>" (t26Timeout) sets server.shutdown_timeout.
const t26HashRooms = "@hashrooms"

func t26Timeout(d string) string { return "@shutdown_timeout=" + d }

// t26Env is a running server with its fake clock, application and room manager.
type t26Env struct {
	*testServer
	clk   *room.FakeClock
	app   *app
	rooms room.RoomManager
	seq   atomic.Int64
}

// t26Start runs the real server on a fake clock. sections are top-level YAML blocks appended to the test
// configuration; t26Rate and TURN are included unless a section starts with "ratelimit:" / "turn:".
func t26Start(t *testing.T, h hooks, sections ...string) *t26Env {
	t.Helper()
	e := &t26Env{clk: room.NewFakeClock(time.Unix(1_800_000_000, 0))}
	h.Clock = e.clk
	prevApp := h.OnApp
	h.OnApp = func(a *app) {
		e.app, e.rooms = a, a.rooms
		if prevApp != nil {
			prevApp(a)
		}
	}
	rate, turn := t26Rate, t26Turn+randomSecret(t)+"\n"
	var rest []string
	proxy, hash, timeout := "", "", ""
	for _, s := range sections {
		switch {
		case s == t26HashRooms:
			hash = "  hash_room_ids: true\n"
		case strings.HasPrefix(s, "@shutdown_timeout="):
			timeout = strings.TrimPrefix(s, "@shutdown_timeout=")
		case s == t26Proxy:
			proxy = wiringProxy // the clients then name their address in X-Forwarded-For
		case strings.HasPrefix(s, "ratelimit:"):
			rate = s
		case strings.HasPrefix(s, "turn:"):
			turn = s
		default:
			rest = append(rest, s)
		}
	}
	body := rate + turn + strings.Join(rest, "")
	e.testServer = startServerWith(t, func(listen, secret, token string) string {
		cfg := strings.Replace(testConfig(listen, secret, token, body), "  shutdown_timeout: 3s\n", "  shutdown_timeout: 3s\n"+proxy, 1)
		if timeout != "" {
			cfg = strings.Replace(cfg, "shutdown_timeout: 3s", "shutdown_timeout: "+timeout, 1)
		}
		return strings.Replace(cfg, "  format: text\n", "  format: text\n"+hash, 1)
	}, h)
	if e.app == nil {
		t.Fatal("hooks.OnApp was not called")
	}
	return e
}

func (e *t26Env) uuid() string {
	return fmt.Sprintf("11111111-2222-4333-8444-%012d", e.seq.Add(1))
}

// ticket mints a connect ticket for the client address of the test.
func (e *t26Env) ticket(hdr ...string) string {
	e.t.Helper()
	resp, body := e.do(http.MethodPost, "/api/v1/session/connect-token", "{}", hdr...)
	ticket, _ := jsonField(e.t, body, "ticket").(string)
	if resp.StatusCode != http.StatusOK || ticket == "" {
		e.t.Fatalf("connect-token: %d %q", resp.StatusCode, body)
	}
	return ticket
}

// t26Refusal is what a test reads of a refused upgrade (the body is already closed).
type t26Refusal struct {
	StatusCode int
	Header     http.Header
}

// dialRaw opens the WebSocket; the Origin is the public one unless hdr says otherwise.
func (e *t26Env) dialRaw(ticket string, hdr ...string) (*websocket.Conn, *t26Refusal, error) {
	e.t.Helper()
	h := http.Header{"Origin": {t26Origin}}
	for i := 0; i+1 < len(hdr); i += 2 {
		h.Set(hdr[i], hdr[i+1])
	}
	ctx, cancel := context.WithTimeout(context.Background(), t26Wait)
	defer cancel()
	c, raw, err := websocket.Dial(ctx, "ws://"+e.addr.String()+"/ws?t="+ticket, &websocket.DialOptions{
		HTTPHeader: h, Subprotocols: []string{"aedes.v1"},
		HTTPClient: &http.Client{Transport: &http.Transport{DisableKeepAlives: true}},
	})
	var resp *t26Refusal
	if raw != nil {
		resp = &t26Refusal{StatusCode: raw.StatusCode, Header: raw.Header}
		if raw.Body != nil {
			_ = raw.Body.Close()
		}
	}
	if c != nil {
		c.SetReadLimit(4 << 20)
		e.t.Cleanup(func() { _ = c.CloseNow() })
	}
	return c, resp, err
}

// t26Client is one WebSocket session of a test.
type t26Client struct {
	t       *testing.T
	e       *t26Env
	ws      *websocket.Conn
	name    string
	welcome protocol.SessionWelcome
	roomID  string
	// skipped are the frames that wait() went past, in order (a test may look for what it did not wait for).
	skipped []protocol.Envelope
}

// connect dials with a fresh ticket and completes session.hello.
func (e *t26Env) connect(name string, hdr ...string) *t26Client {
	e.t.Helper()
	ws, _, err := e.dialRaw(e.ticket(hdr...), hdr...)
	if err != nil {
		e.t.Fatalf("%s: dial: %v", name, err)
	}
	c := &t26Client{t: e.t, e: e, ws: ws, name: name}
	id := c.send("session.hello", "", "", map[string]any{
		"protocol": map[string]int{"major": 1, "minor": 0},
		"client":   map[string]string{"app": "aedes-web", "version": "1.0.0", "browser": "Chrome"},
	})
	env := c.wait("session.welcome")
	if env.AckOf != id {
		e.t.Fatalf("%s: welcome ackOf %q, want %q", name, env.AckOf, id)
	}
	c.decode(env, &c.welcome)
	return c
}

func (c *t26Client) decode(env protocol.Envelope, into any) {
	c.t.Helper()
	if err := json.Unmarshal(env.Payload, into); err != nil {
		c.t.Fatalf("%s: decode %s: %v (%s)", c.name, env.Type, err, env.Payload)
	}
}

// send writes one envelope and returns its id.
func (c *t26Client) send(typ protocol.MessageType, roomID, target string, payload any) string {
	c.t.Helper()
	raw, err := json.Marshal(payload)
	if err != nil {
		c.t.Fatal(err)
	}
	id := logging.NewID()
	b, err := json.Marshal(protocol.Envelope{ID: id, Type: typ, RoomID: roomID, TargetPeerID: target, Payload: raw, Timestamp: time.Now().UnixMilli()})
	if err != nil {
		c.t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), t26Wait)
	defer cancel()
	if err := c.ws.Write(ctx, websocket.MessageText, b); err != nil {
		c.t.Fatalf("%s: write %s: %v", c.name, typ, err)
	}
	return id
}

// next reads one envelope.
func (c *t26Client) next() protocol.Envelope {
	c.t.Helper()
	env, err := c.read()
	if err != nil {
		c.t.Fatalf("%s: read: %v", c.name, err)
	}
	return env
}

func (c *t26Client) read() (protocol.Envelope, error) {
	ctx, cancel := context.WithTimeout(context.Background(), t26Wait)
	defer cancel()
	_, data, err := c.ws.Read(ctx)
	if err != nil {
		return protocol.Envelope{}, err
	}
	var env protocol.Envelope
	if err := json.Unmarshal(data, &env); err != nil {
		return protocol.Envelope{}, fmt.Errorf("decode %q: %w", data, err)
	}
	return env, nil
}

// wait reads until a frame of one of the types arrives; the frames before it are kept in skipped.
func (c *t26Client) wait(types ...protocol.MessageType) protocol.Envelope {
	c.t.Helper()
	for {
		env := c.next()
		for _, typ := range types {
			if env.Type == typ {
				return env
			}
		}
		c.skipped = append(c.skipped, env)
	}
}

// closeCode reads until the connection ends and returns the close status (-1: not a close frame).
func (c *t26Client) closeCode() int {
	c.t.Helper()
	for {
		if _, err := c.read(); err != nil {
			return int(websocket.CloseStatus(err))
		}
	}
}

// joinPayload is the room.join of a test peer.
func (e *t26Env) joinPayload(name string) protocol.RoomJoin {
	return protocol.RoomJoin{
		DisplayName: name, ClientUUID: e.uuid(),
		Media:  protocol.PeerMedia{HasAudio: true, HasVideo: true, Audio: true, Video: true},
		Client: protocol.PeerClient{OS: "macOS 15.1", Browser: "Chrome 131", Device: protocol.DeviceDesktop},
	}
}

// join sends room.join and returns the typed answer (room.joined, room.denied or lobby.waiting) or the failing ack.
func (c *t26Client) join(roomID string, p protocol.RoomJoin) protocol.Envelope {
	c.t.Helper()
	id := c.send("room.join", roomID, "", p)
	for {
		env := c.next()
		if env.AckOf == id {
			if env.Type == "room.joined" {
				c.roomID = roomID
			}
			return env
		}
		c.skipped = append(c.skipped, env)
	}
}

// mustJoin joins and fails the test unless the answer is room.joined.
func (c *t26Client) mustJoin(roomID string, p protocol.RoomJoin) protocol.RoomJoined {
	c.t.Helper()
	env := c.join(roomID, p)
	if env.Type != "room.joined" {
		c.t.Fatalf("%s: join %s answered %s %s", c.name, roomID, env.Type, env.Payload)
	}
	var j protocol.RoomJoined
	c.decode(env, &j)
	return j
}

// peerID is the id of the session, from the welcome.
func (c *t26Client) peerID() string { return c.welcome.PeerID }

// offer is a valid webrtc.offer to target.
func t26Offer() map[string]any {
	return map[string]any{"gen": 1, "sdp": "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\n", "transceivers": map[string]string{}}
}

// advanceUntil steps the fake clock by d every few milliseconds until done is closed: the flush waits of the
// shutdown run on it and the code under test creates its timers at moments the test cannot observe.
func (e *t26Env) advanceUntil(d time.Duration, done <-chan struct{}) {
	e.t.Helper()
	e.advanceWithin(d, 0, done)
}

// advanceWithin is advanceUntil that stops moving the clock once limit of fake time has passed (0: no limit) and then only
// waits for done. A test that holds something in flight with a timer of its own (the 30 s ack timeout of a translation) uses it,
// so that the fake clock cannot fire that timer while the shutdown is still running on the real one.
func (e *t26Env) advanceWithin(d, limit time.Duration, done <-chan struct{}) {
	e.t.Helper()
	deadline := time.After(t26Wait)
	var moved time.Duration
	for {
		select {
		case <-done:
			return
		case <-deadline:
			e.t.Fatal("timeout while driving the fake clock")
		case <-time.After(5 * time.Millisecond):
			if limit == 0 || moved < limit {
				e.clk.Advance(d)
				moved += d
			}
		}
	}
}
