package signaling

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// Tests of the broadcast AI over the socket (P3-T12): ai.request and ai.cancel through the router, the dispatcher and a
// real room manager. Helpers carry the t12 prefix.

type t12Runner struct {
	mu    sync.Mutex
	reqs  []room.AIRunRequest
	emits []func(room.AIEvent)
	stops int
	err   error
}

func (r *t12Runner) Start(_ context.Context, req room.AIRunRequest, emit func(room.AIEvent)) (func(), error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.err != nil {
		return nil, r.err
	}
	r.reqs = append(r.reqs, req)
	r.emits = append(r.emits, emit)
	return func() { r.mu.Lock(); r.stops++; r.mu.Unlock() }, nil
}

func (r *t12Runner) request(i int) room.AIRunRequest {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.reqs[i]
}

func (r *t12Runner) emit(i int, ev room.AIEvent) {
	r.mu.Lock()
	e := r.emits[i]
	r.mu.Unlock()
	e(ev)
}

func (r *t12Runner) stopped() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.stops
}

func t12Policy() protocol.AIPolicy {
	return protocol.AIPolicy{
		Enabled: true, BroadcastAllowed: true, PrivateAllowed: true,
		BroadcastProviders: []protocol.AIPolicyProvider{{ID: "local", Name: "Local LLM", DefaultModel: "m1", Models: []string{"m1"}}},
	}
}

// newT12 is newT13 with a runner and a policy in the room deps.
func newT12(t *testing.T, runner room.AIRunner) *t13 {
	t.Helper()
	pol, err := auth.NewAccessPolicy(t10Open())
	if err != nil {
		t.Fatal(err)
	}
	kr, err := auth.NewKeyring(t10Secret)
	if err != nil {
		t.Fatal(err)
	}
	tokens, err := auth.NewServiceTokens(kr)
	if err != nil {
		t.Fatal(err)
	}
	x := &t13{}
	ctx, cancel := context.WithCancel(context.Background())
	rooms := &t13Rooms{t07Rooms: &t07Rooms{}}
	install := func(o *Options) {
		x.mgr = room.NewManager(ctx, room.Deps{
			Clock: o.Clock, Tokens: tokens, Logger: o.Logger, AI: runner, AIPolicy: t12Policy,
		}, room.Config{IdleTTL: 48 * time.Hour})
		d, err := NewHubDispatcher(ctx, HubDispatcherOptions{
			Rooms: x.mgr, Policy: func() *auth.AccessPolicy { return pol },
			Limits: func() room.RoomLimits { return room.RoomLimits{MaxParticipants: 8} },
			Clock:  o.Clock, Logger: o.Logger,
		})
		if err != nil {
			t.Fatal(err)
		}
		x.disp = d
		rooms.disp.Store(d)
		rt, err := NewMessageRouter(MessageRouterOptions{Dispatcher: d, Clock: o.Clock, Logger: o.Logger, ICE: o.Welcome})
		if err != nil {
			t.Fatal(err)
		}
		o.Router, o.Rooms = rt, rooms
		x.t09 = &t09{disp: &t09Disp{}, rt: rt}
	}
	env := newT07(t, install)
	env.rooms = rooms.t07Rooms
	x.t07Env = env
	t.Cleanup(func() {
		x.disp.Close()
		sctx, c := context.WithTimeout(context.Background(), 20*time.Second)
		defer c()
		done := make(chan struct{})
		go func() { _ = x.mgr.Shutdown(sctx, "test cleanup"); close(done) }()
		for stop := false; !stop; {
			select {
			case <-done:
				stop = true
			case <-time.After(5 * time.Millisecond):
				env.clk.Advance(time.Second)
			}
		}
		cancel()
	})
	return x
}

// The whole path of a broadcast request over real sockets: the ack before the first chunk, the chunks and the end for
// both members, the cancel by the requester, and the refusal of a guest.
func TestAIBroadcastOverWebSocket(t *testing.T) {
	rn := &t12Runner{}
	x := newT12(t, rn)
	cs := x.room("room-a", "Alice", "Bob")
	a, b := cs[0], cs[1]

	id := a.send("ai.request", "room-a", "", protocol.AIRequest{Prompt: "What is 2+2?", ProviderID: "local"})
	first := a.recv()
	if first.AckOf != id {
		t.Fatalf("first frame = %s ackOf=%q, want the ack of the request before the first chunk", first.Type, first.AckOf)
	}
	ack := t09Ack(t, first)
	var res protocol.AIRequestResult
	if !ack.OK || json.Unmarshal(ack.Result, &res) != nil || res.RequestID != id || res.ProviderID != "local" || res.Model != "m1" {
		t.Fatalf("ack = %+v %s", ack, ack.Result)
	}
	for _, c := range []*t09Client{a, b} {
		hdr := jtDecode[protocol.AIChunk](t, c.recvType("ai.chunk").Payload)
		if hdr.Seq != 0 || hdr.RequestID != id || hdr.RequesterName != "Alice" || hdr.ProviderName != "Local LLM" || hdr.Prompt != "What is 2+2?" || hdr.RequestedBy != a.w.PeerID {
			t.Fatalf("header = %+v", hdr)
		}
	}
	rq := rn.request(0)
	if rq.RoomID != "room-a" || string(rq.RequestedBy) != a.w.PeerID || rq.RequesterName != "Alice" || rq.Prompt != "What is 2+2?" {
		t.Fatalf("the runner got %#v", rq)
	}

	rn.emit(0, room.AIEvent{RequestID: id, Delta: "Four"})
	for _, c := range []*t09Client{a, b} {
		if ch := jtDecode[protocol.AIChunk](t, c.recvType("ai.chunk").Payload); ch.Seq != 1 || ch.Delta != "Four" {
			t.Fatalf("chunk = %+v", ch)
		}
	}

	// a guest cannot cancel the run of somebody else
	bid := b.send("ai.cancel", "room-a", "", protocol.AICancel{RequestID: id})
	b.wantFailure(bid, protocol.CodeAuthForbidden)
	// the requester can
	cid := a.send("ai.cancel", "room-a", "", protocol.AICancel{RequestID: id})
	if e := a.recvType("ai.error"); jtDecode[protocol.AIError](t, e.Payload).Code != protocol.CodeAICancelled {
		t.Fatalf("error = %s", e.Payload)
	}
	if ack := a.recvAck(cid); !ack.OK || string(ack.Result) != "{}" {
		t.Fatalf("cancel ack = %+v %s", ack, ack.Result)
	}
	if e := b.recvType("ai.error"); jtDecode[protocol.AIError](t, e.Payload).RequestID != id {
		t.Fatalf("bob error = %s", e.Payload)
	}
	if rn.stopped() != 1 {
		t.Fatalf("the runner was stopped %d times", rn.stopped())
	}
	// late events are dropped: nothing reaches the clients
	rn.emit(0, room.AIEvent{RequestID: id, Done: true, Text: "late"})
	a.requireQuiet()
	b.requireQuiet()
}

// A request whose payload requestId is not the envelope id never reaches the hub.
func TestAIBroadcastRequestIDMustBeTheEnvelopeID(t *testing.T) {
	rn := &t12Runner{}
	x := newT12(t, rn)
	a := x.room("room-a", "Alice")[0]
	id := a.send("ai.request", "room-a", "", protocol.AIRequest{Prompt: "q", RequestID: "01893333-0000-7000-8000-00000000ffff"})
	body := a.wantFailure(id, protocol.CodeProtocolInvalidPayload)
	if body.Field != "/payload/requestId" {
		t.Fatalf("field = %q", body.Field)
	}
	if len(rn.reqs) != 0 {
		t.Fatal("the runner was started")
	}
	// the same id as the envelope is accepted: sent as the payload of a frame whose id is known up front
	rid := "01893333-0000-7000-8000-0000000000bb"
	payload, _ := json.Marshal(protocol.AIRequest{Prompt: "q", RequestID: rid})
	frame, _ := json.Marshal(protocol.Envelope{ID: rid, Type: "ai.request", RoomID: "room-a", Payload: payload, Timestamp: 1})
	a.write(frame)
	if ack := a.recvAck(rid); !ack.OK {
		t.Fatalf("ack = %+v", ack.Error)
	}
}

// Refusals reach the client as the ack, with the code the hub chose.
func TestAIBroadcastRefusalsOverWebSocket(t *testing.T) {
	rn := &t12Runner{err: &protocol.CodedError{Code: protocol.CodeRateLimited, Message: "AI request rate exceeded", RetryAfterMs: 1500}}
	x := newT12(t, rn)
	a := x.room("room-a", "Alice")[0]
	id := a.send("ai.request", "room-a", "", protocol.AIRequest{Prompt: "q"})
	if body := a.wantFailure(id, protocol.CodeRateLimited); body.RetryAfterMs != 1500 {
		t.Fatalf("retryAfterMs = %d", body.RetryAfterMs)
	}
	id = a.send("ai.request", "room-a", "", protocol.AIRequest{Prompt: "q", ProviderID: "nope"})
	a.wantFailure(id, protocol.CodeAIProviderUnknown)
	// a session that is not in the room: the router refuses before any hub is asked
	out := x.dial()
	id = out.send("ai.request", "room-a", "", protocol.AIRequest{Prompt: "q"})
	out.wantFailure(id, protocol.CodeRoomNotJoined)
	id = out.send("ai.cancel", "room-a", "", protocol.AICancel{RequestID: "01893333-0000-7000-8000-0000000000cc"})
	out.wantFailure(id, protocol.CodeRoomNotJoined)
}

// ---- unit: what the command carries ----

func TestAIBroadcastDispatchCarriesTheRequest(t *testing.T) {
	u := newT13Unit(t)
	req := &protocol.AIRequest{Prompt: "q", ProviderID: "p", Model: "m", Excerpt: []protocol.AIExcerptLine{{PeerID: "x", Text: "t", At: 5}}}
	in, reply := u.msg(t, u.sess, "ai.request", "req-ai", "room-a", "", req)
	if err := u.d.Dispatch(context.Background(), in, reply); err != nil {
		t.Fatal(err)
	}
	var cmd room.AIRequestCmd
	select {
	case c := <-u.hub.cmds:
		var ok bool
		if cmd, ok = c.(room.AIRequestCmd); !ok {
			t.Fatalf("the hub got %T", c)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no command")
	}
	if cmd.ID != "req-ai" || !cmd.Request || cmd.Session != room.SessionID(u.sess.ID()) || cmd.Remember == nil ||
		cmd.Req.Prompt != "q" || cmd.Req.ProviderID != "p" || cmd.Req.Model != "m" || len(cmd.Req.Excerpt) != 1 {
		t.Fatalf("command = %+v", cmd)
	}
	in2, reply2 := u.msg(t, u.sess, "ai.cancel", "req-cancel", "room-a", "", &protocol.AICancel{RequestID: "rid"})
	if err := u.d.Dispatch(context.Background(), in2, reply2); err != nil {
		t.Fatal(err)
	}
	select {
	case c := <-u.hub.cmds:
		cc, ok := c.(room.AICancelCmd)
		if !ok || cc.RequestID != "rid" || cc.ID != "req-cancel" || !cc.Request {
			t.Fatalf("command = %#v", c)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no command")
	}
	_, _ = reply, reply2 // nobody answers: the dispatcher is closed by the cleanup of the unit
}

func TestAIBroadcastDispatchRefusesAMismatchedRequestID(t *testing.T) {
	u := newT13Unit(t)
	in, reply := u.msg(t, u.sess, "ai.request", "req-ai", "room-a", "", &protocol.AIRequest{Prompt: "q", RequestID: "other"})
	err := u.d.Dispatch(context.Background(), in, reply)
	var ce *protocol.CodedError
	if !errors.As(err, &ce) || ce.Code != protocol.CodeProtocolInvalidPayload || ce.Field != "/payload/requestId" {
		t.Fatalf("err = %v", err)
	}
	select {
	case c := <-u.hub.cmds:
		t.Fatalf("the hub got %T", c)
	default:
	}
}
