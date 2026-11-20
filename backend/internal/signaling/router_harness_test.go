package signaling

import (
	"context"
	"encoding/json"
	"fmt"
	"net/netip"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// Harness of the router tests (P2-T09): the real handler and real WebSocket clients over
// httptest, the real MessageRouter, a scripted Dispatcher in place of the hub and the fake
// clock of the t07 harness. Names carry the t09 prefix.

const t09Room = "r1"

// t09Disp is the scripted Dispatcher.
type t09Disp struct {
	mu    sync.Mutex
	calls []Inbound
	fn    func(ctx context.Context, in Inbound, r *Reply) error
}

func (d *t09Disp) Dispatch(ctx context.Context, in Inbound, r *Reply) error {
	d.mu.Lock()
	d.calls = append(d.calls, in)
	fn := d.fn
	d.mu.Unlock()
	if fn != nil {
		return fn(ctx, in, r)
	}
	r.OK(nil)
	return nil
}

func (d *t09Disp) set(fn func(ctx context.Context, in Inbound, r *Reply) error) {
	d.mu.Lock()
	d.fn = fn
	d.mu.Unlock()
}

// count is the number of dispatched messages, of the given types when any is named.
func (d *t09Disp) count(types ...protocol.MessageType) int {
	d.mu.Lock()
	defer d.mu.Unlock()
	if len(types) == 0 {
		return len(d.calls)
	}
	n := 0
	for _, c := range d.calls {
		for _, t := range types {
			if c.Env.Type == t {
				n++
			}
		}
	}
	return n
}

func (d *t09Disp) at(i int) Inbound {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.calls[i]
}

func (d *t09Disp) wait(t *testing.T, n int) {
	t.Helper()
	t07Eventually(t, fmt.Sprintf("%d dispatched messages", n), func() bool { return d.count() >= n })
}

// t09 is the environment: the t07 server with the real router.
type t09 struct {
	*t07Env
	disp *t09Disp
	rt   *MessageRouter
}

func newT09(t *testing.T, mod ...func(*Options)) *t09 {
	t.Helper()
	x := &t09{disp: &t09Disp{}}
	install := func(o *Options) {
		rt, err := NewMessageRouter(MessageRouterOptions{Dispatcher: x.disp, Clock: o.Clock, Logger: o.Logger, ICE: o.Welcome})
		if err != nil {
			t.Fatal(err)
		}
		x.rt = rt
		o.Router = rt
	}
	x.t07Env = newT07(t, append([]func(*Options){install}, mod...)...)
	return x
}

// t09Client is one WebSocket client of a handshaken session.
type t09Client struct {
	t *testing.T
	x *t09
	c *websocket.Conn
	w protocol.SessionWelcome
	n int
}

// dial opens a connection, runs the handshake and waits until the server is in its
// post-handshake loop (the sentinel answer proves it).
func (x *t09) dial() *t09Client {
	x.t.Helper()
	c := x.connect()
	_, w := x.handshake(c)
	cl := &t09Client{t: x.t, x: x, c: c, w: w}
	cl.sync()
	return cl
}

// join is dial plus the room membership that a successful room.join would have set.
func (x *t09) join() *t09Client {
	x.t.Helper()
	cl := x.dial()
	cl.setMember(t07Member{t09Room})
	return cl
}

func (cl *t09Client) sess() *Session { return cl.x.h.Sessions().Get(cl.w.SessionID) }

func (cl *t09Client) setMember(m Membership) {
	cl.t.Helper()
	s := cl.sess()
	if s == nil {
		cl.t.Fatal("no session")
	}
	s.SetMembership(m)
}

type t09Waiting struct{ room string }

func (m t09Waiting) RoomID() string { return m.room }
func (t09Waiting) Waiting() bool    { return true }

func (cl *t09Client) frame(typ protocol.MessageType, roomID, target string, payload any) (string, []byte) {
	var raw json.RawMessage
	if payload != nil {
		b, err := json.Marshal(payload)
		if err != nil {
			cl.t.Fatal(err)
		}
		raw = b
	}
	id := logging.NewID()
	b, err := json.Marshal(protocol.Envelope{ID: id, Type: typ, RoomID: roomID, TargetPeerID: target, Payload: raw, Timestamp: 42})
	if err != nil {
		cl.t.Fatal(err)
	}
	return id, b
}

func (cl *t09Client) write(b []byte) {
	cl.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), t07Wait)
	defer cancel()
	if err := cl.c.Write(ctx, websocket.MessageText, b); err != nil {
		cl.t.Fatalf("write: %v", err)
	}
}

func (cl *t09Client) send(typ protocol.MessageType, roomID, target string, payload any) string {
	cl.t.Helper()
	id, b := cl.frame(typ, roomID, target, payload)
	cl.write(b)
	return id
}

func t09Vote() map[string]any { return map[string]any{"pollId": logging.NewID(), "option": 0} }

// vote sends a valid poll.vote for the room and returns its id.
func (cl *t09Client) vote() string { return cl.send("poll.vote", t09Room, "", t09Vote()) }

func (cl *t09Client) recv() protocol.Envelope { cl.t.Helper(); return t07Read(cl.t, cl.c) }

func t09Ack(t *testing.T, env protocol.Envelope) protocol.Ack {
	t.Helper()
	if env.Type != "ack" {
		t.Fatalf("got %s %s, want an ack", env.Type, env.Payload)
	}
	var a protocol.Ack
	if err := json.Unmarshal(env.Payload, &a); err != nil {
		t.Fatal(err)
	}
	return a
}

func t09SessionError(t *testing.T, env protocol.Envelope) protocol.SessionError {
	t.Helper()
	if env.Type != "session.error" {
		t.Fatalf("got %s %s, want session.error", env.Type, env.Payload)
	}
	var se protocol.SessionError
	if err := json.Unmarshal(env.Payload, &se); err != nil {
		t.Fatal(err)
	}
	return se
}

// recvAck reads one frame and requires an ack for reqID.
func (cl *t09Client) recvAck(reqID string) protocol.Ack {
	cl.t.Helper()
	env := cl.recv()
	if env.AckOf != reqID {
		cl.t.Fatalf("got %s ackOf=%q %s, want an ack of %q", env.Type, env.AckOf, env.Payload, reqID)
	}
	return t09Ack(cl.t, env)
}

// wantFailure reads the ack of reqID and requires ok=false with the code.
func (cl *t09Client) wantFailure(reqID string, code protocol.ErrorCode) protocol.ErrorBody {
	cl.t.Helper()
	a := cl.recvAck(reqID)
	if a.OK || a.Error == nil || a.Error.Code != code {
		cl.t.Fatalf("ack = %+v %+v, want failure %s", a, a.Error, code)
	}
	return *a.Error
}

// sync sends a message of a type the server does not know and reads until the answer to it.
// The connection is processed strictly in order, so everything the server sent for the
// earlier messages is in the returned slice, and nothing else: it is how a test asserts that
// something was NOT sent, without sleeping. An unknown type is neither rate limited per
// type, nor a violation, nor coalesced (each sentinel has its own type).
func (cl *t09Client) sync() []protocol.Envelope {
	cl.t.Helper()
	cl.n++
	id := cl.send(protocol.MessageType(fmt.Sprintf("zz.sync%d", cl.n)), "", "", nil)
	var before []protocol.Envelope
	for {
		env := cl.recv()
		if env.Type == "session.error" {
			if se := t09SessionError(cl.t, env); se.RefID == id {
				return before
			}
		}
		before = append(before, env)
	}
}

// requireQuiet fails when the server sent anything since the last sync.
func (cl *t09Client) requireQuiet() {
	cl.t.Helper()
	if got := cl.sync(); len(got) != 0 {
		cl.t.Fatalf("unexpected frames: %v", t09Types(got))
	}
}

func t09Types(envs []protocol.Envelope) []string {
	out := make([]string, len(envs))
	for i, e := range envs {
		out[i] = string(e.Type)
	}
	return out
}

// t09Session builds a registry session bound to a throw-away connection (unit tests).
func t09Session(t *testing.T) (*Session, *room.FakeClock) {
	t.Helper()
	clk := room.NewFakeClock(time.Unix(1_800_000_000, 0))
	r := NewSessionRegistry(clk)
	s, _, err := r.Create(auth.ConnectIdentity{}, netip.MustParseAddr("192.0.2.1"), &t07Conn{}, "")
	if err != nil {
		t.Fatal(err)
	}
	return s, clk
}

// t09Rec is a room.PeerConn that records what is sent to it.
type t09Rec struct {
	mu     sync.Mutex
	frames []protocol.Envelope
	closed []protocol.CloseCode
}

func (*t09Rec) ID() room.ConnID      { return "rec" }
func (*t09Rec) RemoteIP() netip.Addr { return netip.Addr{} }
func (r *t09Rec) Close(c protocol.CloseCode, _ string) {
	r.mu.Lock()
	r.closed = append(r.closed, c)
	r.mu.Unlock()
}
func (r *t09Rec) Send(f room.OutboundFrame) bool {
	var env protocol.Envelope
	if err := json.Unmarshal(f.Bytes, &env); err != nil {
		return false
	}
	r.mu.Lock()
	r.frames = append(r.frames, env)
	r.mu.Unlock()
	return true
}

func (r *t09Rec) got() []protocol.Envelope {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]protocol.Envelope(nil), r.frames...)
}

// t09ResumedSession returns a session that was bound to a, dropped into grace and resumed on b,
// as it is after a reconnect while a's reader goroutine is still finishing.
func t09ResumedSession(t *testing.T, a, b room.PeerConn) (*Session, *room.FakeClock) {
	t.Helper()
	clk := room.NewFakeClock(time.Unix(1_800_000_000, 0))
	reg := NewSessionRegistry(clk)
	s, tok, err := reg.Create(auth.ConnectIdentity{}, netip.MustParseAddr("192.0.2.1"), a, "")
	if err != nil {
		t.Fatal(err)
	}
	s.SetMembership(t07Member{t09Room})
	reg.Detach(s, a, true)
	if _, _, old, err := reg.Resume(tok, auth.ConnectIdentity{}, b, ""); err != nil || old != nil {
		t.Fatalf("resume: old=%v err=%v", old, err)
	}
	return s, clk
}
