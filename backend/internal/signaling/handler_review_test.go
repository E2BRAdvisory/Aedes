package signaling

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

func t07BadResume(t *testing.T, c *websocket.Conn) {
	t.Helper()
	t07Send(t, c, "session.resume", json.RawMessage(fmt.Sprintf(`{"resumeToken":%q,"protocol":{"major":1,"minor":0},"client":{"app":"aedes-web","version":"1"}}`, strings.Repeat("A", 43))))
}

func TestHandlerIdleNeedsASuccessfulJoin(t *testing.T) {
	e := newT07(t)
	c := e.connect()
	e.handshake(c)
	e.waitTimers(2)
	// A room.join that produces no membership (denied, wrong password...) does not stop the timer.
	t07Send(t, c, "room.join", json.RawMessage(`{}`))
	t07Next(t, e)
	e.clk.Advance(IdleTimeout)
	if code := t07Close(c); code != int(protocol.CloseIdleTimeout) {
		t.Fatalf("close %d, want 4012", code)
	}
}

func TestHandlerIdleStoppedByMembershipOnly(t *testing.T) {
	e := newT07(t)
	c := e.connect()
	_, w := e.handshake(c)
	e.settled(c) // the idle timer exists, so SetMembership below has a timer to stop
	e.clk.Advance(IdleTimeout - time.Second)
	e.h.Sessions().Get(w.SessionID).SetMembership(t07Member{"r"}) // join succeeded later
	e.clk.Advance(time.Hour)
	t07Send(t, c, "session.ping", nil)
	t07Next(t, e)
}

func TestHandlerFailedResumeCap(t *testing.T) {
	e := newT07(t)
	c := e.connect()
	for i := 0; i < maxFailedResumes-1; i++ {
		t07BadResume(t, c)
		if env := t07Read(t, c); env.Type != "ack" {
			t.Fatalf("got %s", env.Type)
		}
	}
	e.handshake(c) // still open after cap-1 failures
}

func TestHandlerSessionExpiredAfterFailedResume(t *testing.T) {
	e := newT07(t)
	c := e.connect()
	e.waitTimers(2) // heartbeat ticker + handshake timer (the ticker may be armed first)
	e.clk.Advance(5 * time.Second)
	t07BadResume(t, c)
	if env := t07Read(t, c); env.Type != "ack" {
		t.Fatalf("got %s", env.Type)
	}
	// The absolute upgrade timer (at 10 s) is gone: it must not fire as 4002.
	e.clk.Advance(5 * time.Second)
	t07BadResume(t, c) // a new attempt restarts the 10 s
	t07Read(t, c)
	e.clk.Advance(HandshakeTimeout - time.Second)
	e.clk.Advance(time.Second)
	if code := t07Close(c); code != int(protocol.CloseSessionExpired) {
		t.Fatalf("close %d, want 4011", code)
	}
}

func TestOriginSingleDecision(t *testing.T) {
	var mu sync.Mutex
	var accepted []string
	e := newT07(t, func(o *Options) {})
	orig := e.h.accept
	e.h.accept = func(w http.ResponseWriter, r *http.Request, ao *websocket.AcceptOptions) (*websocket.Conn, error) {
		mu.Lock()
		accepted = append(accepted, r.Header.Get("Origin"))
		mu.Unlock()
		if !e.h.origins.allows(r.Header) {
			t.Errorf("Accept reached with a refused Origin %q", r.Header.Get("Origin"))
		}
		return orig(w, r, ao)
	}
	for _, tc := range []struct {
		origin string
		ok     bool
	}{
		{"https://aedes.test:443", true}, // explicit default port: ours accepts, no second verdict
		{"https://aedes.test:8443", false},
		{"https://aedes.test", true},
		{"http://aedes.test", false},
	} {
		c, resp, err := e.dial(t07Dial{query: "t=" + e.ticket("127.0.0.1"), origin: tc.origin})
		if tc.ok {
			if err != nil {
				t.Fatalf("%s refused: %v", tc.origin, err)
			}
			e.handshake(c)
			continue
		}
		if err == nil || resp == nil || resp.StatusCode != 403 {
			t.Fatalf("%s: %v %v", tc.origin, err, resp)
		}
	}
	// A refused Origin carries the registry body, not the library's plain text.
	rr, body := e.httpDo(http.MethodGet, "?t=x", map[string]string{"Origin": "https://evil.test", "Connection": "Upgrade", "Upgrade": "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ=="})
	if rr.StatusCode != 403 || body["code"] != string(protocol.CodeAuthForbidden) {
		t.Fatalf("refused body: %d %v", rr.StatusCode, body)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(accepted) != 2 {
		t.Fatalf("Accept called %d times (%v), want only for the 2 allowed origins", len(accepted), accepted)
	}
}

func TestHandlerSupersededConnectionIsNotRouted(t *testing.T) {
	e := newT07(t)
	c1, w1 := t07Tab(e)
	c2, _, err := e.dial(t07Dial{query: "t=" + e.ticketFor(auth.ConnectIdentity{}, "127.0.0.1")})
	if err != nil {
		t.Fatal(err)
	}
	t07Send(t, c2, "session.resume", json.RawMessage(fmt.Sprintf(`{"resumeToken":%q,"protocol":{"major":1,"minor":0},"client":{"app":"aedes-web","version":"1"}}`, w1.ResumeToken)))
	if env := t07Read(t, c2); env.Type != "session.welcome" {
		t.Fatalf("got %s", env.Type)
	}
	// c1 is superseded but may still have frames in flight.
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	_, b := t07Frame("webrtc.offer", json.RawMessage(`{}`))
	for i := 0; i < 5; i++ {
		_ = c1.Write(ctx, websocket.MessageText, b)
	}
	t07Close(c1)
	t07Send(t, c2, "session.ping", nil)
	r := t07Next(t, e)
	if r.Env.Type != "session.ping" {
		t.Fatalf("a frame of the superseded connection was routed: %s", r.Env.Type)
	}
	if len(e.router.ch) != 0 {
		t.Fatal("extra frames routed")
	}
}

func t07Tab(e *t07Env) (*websocket.Conn, protocol.SessionWelcome) {
	c := e.connect()
	_, w := e.handshake(c)
	return c, w
}

func TestHandlerFailedResumeWelcomeNotifiesRooms(t *testing.T) {
	e := newT07(t)
	c1, w1 := t07Tab(e)
	_ = c1.CloseNow()
	t07Eventually(t, "first loss", func() bool { return e.rooms.count(&e.rooms.lost) == 1 })
	// The welcome of the resume cannot be sent: the bound connection is closed while it is built.
	e.welcome.mu.Lock()
	e.welcome.onICE = func() {
		if s := e.h.Sessions().Get(w1.SessionID); s != nil && s.Conn() != nil {
			s.Conn().Close(protocol.CloseProtocolError, "x")
		}
	}
	e.welcome.mu.Unlock()
	c2, _, err := e.dial(t07Dial{query: "t=" + e.ticket("127.0.0.1")})
	if err != nil {
		t.Fatal(err)
	}
	t07Send(t, c2, "session.resume", json.RawMessage(fmt.Sprintf(`{"resumeToken":%q,"protocol":{"major":1,"minor":0},"client":{"app":"aedes-web","version":"1"}}`, w1.ResumeToken)))
	t07Eventually(t, "second loss notified", func() bool { return e.rooms.count(&e.rooms.lost) == 2 })
	if s := e.h.Sessions().Get(w1.SessionID); s == nil || !s.InGrace() {
		t.Fatal("session must be back in grace")
	}
}

func TestHandlerWelcomeMinorIsTheLowerOne(t *testing.T) {
	for _, tc := range []struct{ c, s, want int }{{0, 0, 0}, {5, 0, 0}, {1, 3, 1}, {3, 3, 3}, {9, 3, 3}} {
		if got := negotiateMinor(tc.c, tc.s); got != tc.want {
			t.Errorf("negotiateMinor(%d,%d) = %d, want %d", tc.c, tc.s, got, tc.want)
		}
	}
	e := newT07(t)
	c := e.connect()
	id := t07Send(t, c, "session.hello", json.RawMessage(`{"protocol":{"major":1,"minor":7},"client":{"app":"aedes-web","version":"1"}}`))
	env := t07Read(t, c)
	var w protocol.SessionWelcome
	_ = json.Unmarshal(env.Payload, &w)
	if env.AckOf != id || w.Protocol.Major != 1 || w.Protocol.Minor != protocol.ProtocolMinor {
		t.Fatalf("welcome protocol %+v", w.Protocol)
	}
}

func TestHandlerPanicClosesWith1011AndKeepsTheSessionInGrace(t *testing.T) {
	e := newT07(t)
	e.router.panic = "session.ping"
	c, w := t07Tab(e)
	t07Send(t, c, "session.ping", nil)
	if code := t07Close(c); code != int(protocol.CloseInternalError) {
		t.Fatalf("close %d, want 1011", code)
	}
	t07Eventually(t, "grace", func() bool { return e.rooms.count(&e.rooms.lost) == 1 })
	if s := e.h.Sessions().Get(w.SessionID); s == nil || !s.InGrace() {
		t.Fatal("02 section 3.7: after a recovered panic the session enters grace")
	}
	if strings.Contains(e.logs.String(), "boom") {
		t.Fatal("the panic value must not be logged")
	}
}
