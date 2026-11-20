package signaling

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

func TestRouterOptionsRequired(t *testing.T) {
	if _, err := NewMessageRouter(MessageRouterOptions{}); !errors.Is(err, ErrMessageRouterOptions) {
		t.Fatalf("a router without a dispatcher: err = %v", err)
	}
	rt, err := NewMessageRouter(MessageRouterOptions{Dispatcher: &t09Disp{}})
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if recover() == nil {
			t.Fatal("Handle for a type that is not registered did not panic")
		}
	}()
	rt.Handle("no.such.type", func(context.Context, Inbound, *Reply) {})
}

// TestRouterStateViolation is stage 5 as a table: the coarse auth level of the type against
// the membership of the session and the roomId of the envelope.
func TestRouterStateViolation(t *testing.T) {
	member := t07Member{"r1"}
	for _, tc := range []struct {
		name string
		typ  protocol.MessageType
		m    Membership
		room string
		want protocol.ErrorCode // "" = passes
	}{
		{"session level needs no room", "session.ping", nil, "", ""},
		{"session level ignores a roomId", "room.join", nil, "whatever", ""},
		{"member level without membership", "poll.vote", nil, "r1", protocol.CodeRoomNotJoined},
		{"member level, member, right room", "poll.vote", member, "r1", ""},
		{"member level, member, other room", "poll.vote", member, "r2", protocol.CodeRoomMismatch},
		{"member level, member, no roomId", "poll.vote", member, "", protocol.CodeRoomMismatch},
		{"member level, waiting", "poll.vote", t09Waiting{"r1"}, "r1", protocol.CodeRoomNotJoined},
		{"presenter level is a coarse member check", "room.lock", member, "r1", ""},
		{"presenter level without membership", "room.lock", nil, "r1", protocol.CodeRoomNotJoined},
		{"host level, member", "moderation.role.set", member, "r1", ""},
		{"lobby or member level, member", "room.leave", member, "r1", ""},
		{"lobby or member level, waiting", "room.leave", t09Waiting{"r1"}, "r1", ""},
		{"lobby or member level, waiting, other room", "room.leave", t09Waiting{"r1"}, "r2", protocol.CodeRoomMismatch},
		{"lobby or member level, nobody", "room.leave", nil, "r1", protocol.CodeRoomNotJoined},
		{"a second handshake", "session.hello", nil, "", protocol.CodeProtocolDuplicateHandshake},
	} {
		t.Run(tc.name, func(t *testing.T) {
			spec, ok := protocol.Lookup(protocol.C2S, tc.typ)
			if !ok {
				t.Fatalf("%s is not registered", tc.typ)
			}
			s, _ := t09Session(t)
			if tc.m != nil {
				s.SetMembership(tc.m)
			}
			got := stateViolation(spec, s, protocol.Envelope{Type: tc.typ, RoomID: tc.room})
			switch {
			case tc.want == "" && got != nil:
				t.Fatalf("refused with %s", got.Code)
			case tc.want != "" && (got == nil || got.Code != tc.want):
				t.Fatalf("got %v, want %s", got, tc.want)
			}
		})
	}
	t.Run("an ended session is not ready", func(t *testing.T) {
		s, _ := t09Session(t)
		s.SetMembership(member)
		spec, _ := protocol.Lookup(protocol.C2S, "poll.vote")
		sreg := NewSessionRegistry(room.NewFakeClock(time.Unix(1, 0)))
		s2, _, _ := sreg.Create(s.Identity(), s.RemoteIP(), &t07Conn{}, "")
		sreg.End(s2)
		if got := stateViolation(spec, s2, protocol.Envelope{Type: "poll.vote", RoomID: "r1"}); got == nil || got.Code != protocol.CodeProtocolNotReady {
			t.Fatalf("got %v", got)
		}
	})
}

// TestRouterRefusals drives stages 3 to 7 through a real connection: every refusal is an ack
// for a request and a session.error for an event, the dispatcher never sees the message and
// the connection stays usable.
func TestRouterRefusals(t *testing.T) {
	peer := logging.NewID()
	big := strings.Repeat("a", protocol.DefaultMessageMaxBytes)
	for _, tc := range []struct {
		name    string
		member  Membership
		typ     protocol.MessageType
		room    string
		target  string
		payload any
		code    protocol.ErrorCode
		field   string
	}{
		{"request before joining", nil, "poll.vote", t09Room, "", t09Vote(), protocol.CodeRoomNotJoined, ""},
		{"request for another room", t07Member{t09Room}, "poll.vote", "other", "", t09Vote(), protocol.CodeRoomMismatch, "/roomId"},
		{"request without roomId", t07Member{t09Room}, "poll.vote", "", "", t09Vote(), protocol.CodeRoomMismatch, "/roomId"},
		{"waiting session sends a member request", t09Waiting{t09Room}, "poll.vote", t09Room, "", t09Vote(), protocol.CodeRoomNotJoined, ""},
		{"request with a target it must not have", t07Member{t09Room}, "poll.vote", t09Room, peer, t09Vote(), protocol.CodeProtocolInvalidEnvelope, "/targetPeerId"},
		{"request without the target it needs", t07Member{t09Room}, "moderation.kick", t09Room, "", map[string]any{}, protocol.CodeProtocolInvalidEnvelope, "/targetPeerId"},
		{"event without the target it needs", t07Member{t09Room}, "webrtc.restart", t09Room, "", map[string]any{"gen": 1, "reason": "resync"}, protocol.CodeProtocolInvalidEnvelope, "/targetPeerId"},
		{"event for another room", t07Member{t09Room}, "peer.status", "other", "", map[string]any{"media": map[string]any{"audio": true}}, protocol.CodeRoomMismatch, "/roomId"},
		{"password check of a malformed room id", nil, "room.password.check", "..", "", map[string]any{"password": "x"}, protocol.CodeRoomInvalidID, "/roomId"},
		{"invalid request payload", t07Member{t09Room}, "poll.vote", t09Room, "", map[string]any{"pollId": "nope", "option": 0}, protocol.CodeProtocolInvalidPayload, "/payload/pollId"},
		{"request payload of the wrong shape", t07Member{t09Room}, "poll.vote", t09Room, "", map[string]any{"pollId": 7}, protocol.CodeProtocolInvalidPayload, "/payload"},
		{"invalid event payload", t07Member{t09Room}, "wb.pointer", t09Room, "", map[string]any{"x": 1e12, "y": 0, "active": true}, protocol.CodeProtocolInvalidPayload, "/payload/x"},
		{"request over the size of its type", t07Member{t09Room}, "poll.vote", t09Room, "", map[string]any{"pollId": logging.NewID(), "option": 0, "pad": big}, protocol.CodeProtocolTooLarge, ""},
		{"event over the size of its type", t07Member{t09Room}, "peer.status", t09Room, "", map[string]any{"media": map[string]any{"audio": true}, "pad": big}, protocol.CodeProtocolTooLarge, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			x := newT09(t)
			cl := x.dial()
			if tc.member != nil {
				cl.setMember(tc.member)
			}
			id := cl.send(tc.typ, tc.room, tc.target, tc.payload)
			spec, _ := protocol.Lookup(protocol.C2S, tc.typ)
			if spec.Class == protocol.ClassRequest {
				if body := cl.wantFailure(id, tc.code); tc.field != "" && body.Field != tc.field {
					t.Fatalf("field %q, want %q", body.Field, tc.field)
				}
			} else {
				env := cl.recv()
				se := t09SessionError(t, env)
				if se.Code != tc.code || se.RefID != id || se.RefType != tc.typ || se.Fatal || env.AckOf != "" {
					t.Fatalf("session.error %+v ackOf=%q, want %s for %s", se, env.AckOf, tc.code, id)
				}
				if tc.field != "" && se.Field != tc.field {
					t.Fatalf("field %q, want %q", se.Field, tc.field)
				}
			}
			cl.requireQuiet()
			if n := x.disp.count(); n != 0 {
				t.Fatalf("the hub saw %d refused messages", n)
			}
		})
	}
}

func t09JoinPayload() map[string]any {
	return map[string]any{"displayName": "Ann", "clientUuid": "0190a5c2-7e00-7000-8000-000000000003", "media": map[string]any{}, "client": map[string]any{}}
}

// TestRouterJoinInvalidRoom: a join of an invalid room is a typed room.denied{invalid_room}
// (02 section 5.3.1 step 1, 01 section 3.6 step 0), not an ack failure: the client has a branch
// for it. It is still a violation, and the invalid id is not echoed.
func TestRouterJoinInvalidRoom(t *testing.T) {
	if spec, _ := protocol.Lookup(protocol.C2S, "room.join"); !slices.Contains(spec.Responses, "room.denied") {
		t.Fatal("room.denied is not a typed response of room.join")
	}
	x := newT09(t)
	cl := x.dial()
	for _, id := range []string{"api", "bad id!", "", "..", strings.Repeat("a", 65)} {
		reqID := cl.send("room.join", id, "", t09JoinPayload())
		env := cl.recv()
		var denied protocol.RoomDenied
		if env.Type != "room.denied" || env.AckOf != reqID || env.RoomID != "" || json.Unmarshal(env.Payload, &denied) != nil || denied.Reason != protocol.DenyInvalidRoom {
			t.Fatalf("join of %q answered %s ackOf=%q room=%q %s", id, env.Type, env.AckOf, env.RoomID, env.Payload)
		}
		x.clk.Advance(time.Second) // room.join: 1 per second, burst 3
	}
	if x.disp.count() != 0 {
		t.Fatal("an invalid join reached the hub")
	}
}

// TestRouterJoinRoomIDs: a join names its room in the envelope; a main id and a breakout id pass
// (the hub decides whether the room exists), whatever the membership of the session.
func TestRouterJoinRoomIDs(t *testing.T) {
	x := newT09(t)
	cl := x.dial()
	for _, id := range []string{"progetto-alpha", "A1", "main~b1-0123456789ab", "0190a5c2-7e00-7000-8000-000000000003"} {
		cl.recvAckOK(cl.send("room.join", id, "", t09JoinPayload()))
		x.clk.Advance(time.Second) // room.join: 1 per second, burst 3
	}
	if x.disp.count("room.join") != 4 {
		t.Fatalf("%d joins reached the hub, want 4", x.disp.count("room.join"))
	}
}

// TestRouterUnknownTypeNeverCloses: forward compatibility. An unknown type is answered with
// protocol.unknown_type, is not a violation and never ends the connection, however many come.
func TestRouterUnknownTypeNeverCloses(t *testing.T) {
	x := newT09(t)
	cl := x.dial()
	for i := range 20 {
		id := cl.send(protocol.MessageType(fmt.Sprintf("future.thing%d", i)), t09Room, "", map[string]any{"a": 1})
		se := t09SessionError(t, cl.recv())
		if se.Code != protocol.CodeProtocolUnknownType || se.RefID != id || se.Fatal {
			t.Fatalf("session.error %+v", se)
		}
	}
	// An unknown type is also a well-formed frame: it resets the count of consecutive malformed
	// ones, so two bad frames, one unknown type and two more bad frames do not make three in a row.
	malformed := func() {
		x.clk.Advance(SessionErrorCoalesce) // the session.error of bad JSON is coalesced per second
		t07Raw(t, cl.c, websocket.MessageText, []byte("{"))
		if se := t09SessionError(t, cl.recv()); se.Code != protocol.CodeProtocolBadJSON {
			t.Fatalf("code %s", se.Code)
		}
	}
	for range maxConsecutiveBad - 1 {
		malformed()
	}
	cl.send("future.thing", "", "", nil)
	t09SessionError(t, cl.recv())
	for range maxConsecutiveBad - 1 {
		malformed()
	}
	cl.requireQuiet()
	if x.disp.count() != 0 {
		t.Fatal("an unknown type reached the hub")
	}
}

// TestRouterDispatchInbound: what the hub receives is what the router made of the frame,
// never what the client said (senderId, timestamp, payload bytes).
func TestRouterDispatchInbound(t *testing.T) {
	x := newT09(t)
	cl := x.join()
	x.clk.Advance(1234 * time.Millisecond)
	want := x.clk.Now().UnixMilli()

	pollID := logging.NewID()
	id := logging.NewID()
	b, _ := json.Marshal(map[string]any{
		"id": id, "type": "poll.vote", "roomId": t09Room, "senderId": "attacker", "timestamp": 7,
		"payload": map[string]any{"pollId": pollID, "option": 2, "ignored": "field"},
	})
	cl.write(b)
	cl.recvAck(id)

	in := x.disp.at(0)
	if in.Env.SenderID != cl.w.PeerID || in.Env.Timestamp != want || in.Env.ID != id || in.Env.RoomID != t09Room {
		t.Fatalf("envelope %+v", in.Env)
	}
	if in.Env.Payload != nil {
		t.Fatalf("the raw payload reached the hub: %s", in.Env.Payload)
	}
	vote, ok := in.Payload.(*protocol.PollVote)
	if !ok || vote.PollID != pollID || vote.Option != 2 {
		t.Fatalf("payload %#v", in.Payload)
	}
	if in.Spec.Type != "poll.vote" || in.Session.PeerID() != cl.w.PeerID || in.Conn == nil {
		t.Fatalf("inbound %+v", in)
	}

	// A relay: the target is kept for the hub to check, the sender is still the session's.
	target := logging.NewID()
	cl.send("webrtc.restart", t09Room, target, map[string]any{"gen": 1, "reason": "resync"})
	x.disp.wait(t, 2)
	in = x.disp.at(1)
	if in.Env.TargetPeerID != target || in.Env.SenderID != cl.w.PeerID {
		t.Fatalf("relay envelope %+v", in.Env)
	}
}

// TestRouterNormalisesPayload: the hub gets the normalised struct (the router decodes with
// the registry's one validation path).
func TestRouterNormalisesPayload(t *testing.T) {
	x := newT09(t)
	cl := x.dial()
	id := cl.send("room.join", "any-room", "", map[string]any{
		"displayName": "  Zoe\u200b  ", "clientUuid": "0190a5c2-7e00-7000-8000-000000000003", "media": map[string]any{}, "client": map[string]any{},
	})
	cl.recvAck(id)
	join, ok := x.disp.at(0).Payload.(*protocol.RoomJoin)
	if !ok || join.DisplayName != "Zoe" {
		t.Fatalf("payload %#v", x.disp.at(0).Payload)
	}
}

func TestRouterSessionPing(t *testing.T) {
	x := newT09(t)
	cl := x.dial()
	x.clk.Advance(5 * time.Second)
	id := cl.send("session.ping", "", "", nil)
	env := cl.recv()
	var pong protocol.SessionPong
	if env.Type != "session.pong" || env.AckOf != id || json.Unmarshal(env.Payload, &pong) != nil || pong.ServerTime != x.clk.Now().UnixMilli() {
		t.Fatalf("got %s ackOf=%q %s", env.Type, env.AckOf, env.Payload)
	}
	if x.disp.count() != 0 {
		t.Fatal("session.ping reached the hub")
	}
}

// TestRouterOffHubAI: translate.request and transcribe.request are never hub commands. Until
// the AI task registers its handlers they answer "disabled", and Handle replaces them.
func TestRouterOffHubAI(t *testing.T) {
	x := newT09(t)
	cl := x.join()
	tr := map[string]any{"text": "ciao", "targetLanguage": "en"}
	id := cl.send("translate.request", t09Room, "", tr)
	cl.wantFailure(id, protocol.CodeTranslateDisabled)
	id = cl.send("transcribe.request", t09Room, "", map[string]any{"audio": "AAAA", "mimeType": "audio/webm", "durationMs": 100})
	cl.wantFailure(id, protocol.CodeTranscribeDisabled)

	x.rt.Handle("translate.request", func(_ context.Context, in Inbound, reply *Reply) {
		req := in.Payload.(*protocol.TranslateRequest)
		reply.OK(protocol.TranslateResult{Text: strings.ToUpper(req.Text), TargetLanguage: req.TargetLanguage})
	})
	id = cl.send("translate.request", t09Room, "", tr)
	a := cl.recvAck(id)
	var res protocol.TranslateResult
	if !a.OK || json.Unmarshal(a.Result, &res) != nil || res.Text != "CIAO" {
		t.Fatalf("ack %+v result %s", a, a.Result)
	}
	if x.disp.count() != 0 {
		t.Fatal("an off-hub type reached the hub")
	}
	x.rt.Handle("translate.request", nil) // removing the handler sends the type to the dispatcher
	id = cl.send("translate.request", t09Room, "", tr)
	if a := cl.recvAck(id); !a.OK {
		t.Fatalf("ack %+v", a)
	}
	if x.disp.count("translate.request") != 1 {
		t.Fatal("the dispatcher did not get the type back")
	}
}

// TestRouterDispatchErrors maps what a dispatcher returns to what the client sees, and
// checks that nothing internal leaks.
func TestRouterDispatchErrors(t *testing.T) {
	for _, tc := range []struct {
		name string
		err  error
		code protocol.ErrorCode
	}{
		{"hub busy", room.ErrHubBusy, protocol.CodeServerBusy},
		{"hub busy with its cause", fmt.Errorf("%w: %w", room.ErrHubBusy, context.DeadlineExceeded), protocol.CodeServerBusy},
		{"submit budget spent", context.DeadlineExceeded, protocol.CodeServerBusy},
		{"room closed while idle", room.ErrRoomGone, protocol.CodeServerBusy},
		{"hub closed", room.ErrHubClosed, protocol.CodeServerShuttingDown},
		{"draining", fmt.Errorf("join: %w", room.ErrServerDraining), protocol.CodeServerShuttingDown},
		{"a domain code", protocol.NewError(protocol.CodePollClosed, "", "closed"), protocol.CodePollClosed},
		{"an uncoded error", errors.New("dial tcp 10.0.0.7:5432: connection refused"), protocol.CodeInternal},
	} {
		t.Run(tc.name, func(t *testing.T) {
			x := newT09(t)
			cl := x.join()
			x.disp.set(func(context.Context, Inbound, *Reply) error { return tc.err })
			id := cl.vote()
			body := cl.wantFailure(id, tc.code)
			if strings.Contains(body.Message, "10.0.0.7") || strings.Contains(body.Message, "refused") {
				t.Fatalf("an internal detail reached the client: %q", body.Message)
			}
		})
	}
}

// TestRouterSubmitBudget: the 250 ms submit budget runs on the injected clock and is exactly
// 250 ms: the submit context is open one millisecond before, closed at the deadline, and the
// request ends in server.busy; the timer is gone afterwards.
func TestRouterSubmitBudget(t *testing.T) {
	x := newT09(t)
	cl := x.join()
	entered, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	free := func() { once.Do(func() { close(release) }) }
	defer free() // a failed assertion must not leave the dispatcher blocked
	var submit atomic.Pointer[context.Context]
	x.disp.set(func(ctx context.Context, _ Inbound, _ *Reply) error {
		submit.Store(&ctx)
		close(entered)
		<-release
		return fmt.Errorf("%w: %w", room.ErrHubBusy, ctx.Err())
	})
	pending := x.clk.Pending()
	id := cl.vote()
	<-entered
	ctx := *submit.Load()
	x.clk.Advance(SubmitTimeout - time.Millisecond)
	if err := ctx.Err(); err != nil {
		t.Fatalf("the submit context is closed 1 ms before the 250 ms budget: %v", err)
	}
	x.clk.Advance(time.Millisecond)
	if ctx.Err() == nil {
		t.Fatal("the submit context is still open at 250 ms")
	}
	free()
	cl.wantFailure(id, protocol.CodeServerBusy)
	cl.requireQuiet()
	if got := x.clk.Pending(); got != pending {
		t.Fatalf("timers pending %d, want %d: the submit timer was not stopped", got, pending)
	}
}

// t09Route drives the router directly with a fake connection, without a WebSocket.
func t09Route(t *testing.T, rt *MessageRouter, s *Session, c room.PeerConn, id string, typ protocol.MessageType, payload any) {
	t.Helper()
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	rt.Route(context.Background(), s, c, protocol.Envelope{ID: id, Type: typ, RoomID: t09Room, Payload: raw})
}

// TestRouterPanicForgetsTheClaim: a handler that panics ends the connection (the handler
// recovers it) and answers nothing; the id must not stay "in flight", or the retry after the
// resume would be dropped for good.
func TestRouterPanicForgetsTheClaim(t *testing.T) {
	s, clk := t09Session(t)
	s.SetMembership(t07Member{t09Room})
	rt, err := NewMessageRouter(MessageRouterOptions{Dispatcher: &t09Disp{}, Clock: clk})
	if err != nil {
		t.Fatal(err)
	}
	rt.Handle("poll.vote", func(context.Context, Inbound, *Reply) { panic("boom") })
	id := logging.NewID()
	func() {
		defer func() {
			if recover() == nil {
				t.Error("the panic did not propagate to the connection goroutine")
			}
		}()
		t09Route(t, rt, s, &t07Conn{}, id, "poll.vote", t09Vote())
	}()
	if _, seen := s.Dedupe().Lookup(id); seen {
		t.Fatal("the id of a request that panicked is still remembered")
	}
	var runs int
	rt.Handle("poll.vote", func(_ context.Context, _ Inbound, r *Reply) { runs++; r.OK(nil) })
	t09Route(t, rt, s, &t07Conn{}, id, "poll.vote", t09Vote())
	if runs != 1 {
		t.Fatalf("the retry ran %d times, want 1", runs)
	}
}

// TestRouterSubmitBudgetIsPerMessage: a dispatcher that answers in time is not cut by a
// budget left over from an earlier message.
func TestRouterSubmitBudgetIsPerMessage(t *testing.T) {
	x := newT09(t)
	cl := x.join()
	for range 3 {
		id := cl.vote()
		if a := cl.recvAck(id); !a.OK {
			t.Fatalf("ack %+v", a)
		}
		x.clk.Advance(SubmitTimeout)
	}
}

// TestRouterConcurrentReplies: replies come from goroutines of the dispatcher at the same
// time as the reader goes on (race detector).
func TestRouterConcurrentReplies(t *testing.T) {
	x := newT09(t)
	cl := x.join()
	var wg sync.WaitGroup
	x.disp.set(func(_ context.Context, in Inbound, r *Reply) error {
		wg.Add(1)
		go func() {
			defer wg.Done()
			r.OK(map[string]string{"id": in.Env.ID})
		}()
		return nil
	})
	const n = 40
	ids := make(map[string]bool, n)
	for range n {
		ids[cl.send("annotate.shape.delete", t09Room, "", map[string]any{"screenOwnerId": cl.w.PeerID, "annotationId": "a:1"})] = true
	}
	for range n {
		env := cl.recv()
		if !ids[env.AckOf] {
			t.Fatalf("unexpected response %s ackOf=%q", env.Type, env.AckOf)
		}
		delete(ids, env.AckOf)
		var a protocol.Ack
		var res map[string]string
		if err := json.Unmarshal(env.Payload, &a); err != nil || !a.OK || json.Unmarshal(a.Result, &res) != nil || res["id"] != env.AckOf {
			t.Fatalf("response %s", env.Payload)
		}
	}
	wg.Wait()
}

// TestRouterSessionErrorCoalescing: a session.error is sent at most once per second per
// (code, type); another type or another second gets its own.
func TestRouterSessionErrorCoalescing(t *testing.T) {
	x := newT09(t)
	cl := x.join()
	bad := map[string]any{} // peer.status without a media flag is invalid
	for range 5 {
		cl.send("peer.status", t09Room, "", bad)
	}
	got := cl.sync()
	if len(got) != 1 || t09SessionError(t, got[0]).Code != protocol.CodeProtocolInvalidPayload {
		t.Fatalf("frames %v, want one session.error", t09Types(got))
	}
	// Another type has its own slot.
	cl.send("wb.pointer", t09Room, "", map[string]any{"x": 1e12, "y": 0, "active": true})
	if got := cl.sync(); len(got) != 1 {
		t.Fatalf("frames %v, want one session.error", t09Types(got))
	}
	// A second later the same (code, type) goes out again.
	x.clk.Advance(SessionErrorCoalesce)
	cl.send("peer.status", t09Room, "", bad)
	cl.send("peer.status", t09Room, "", bad)
	if got := cl.sync(); len(got) != 1 {
		t.Fatalf("frames %v, want one session.error", t09Types(got))
	}
	// Requests are never coalesced: each one is owed its ack.
	for range 3 {
		id := cl.send("poll.vote", t09Room, "", map[string]any{"pollId": "x", "option": 0})
		cl.wantFailure(id, protocol.CodeProtocolInvalidPayload)
	}
}

func TestRouterConnPipeCoalescerIsBounded(t *testing.T) {
	clk := room.NewFakeClock(time.Unix(1_800_000_000, 0))
	p := newConnPipe(clk, limitConfigOf(config.WSRateLimits{}))
	sent := 0
	for i := range maxCoalesceKeys * 3 {
		if p.emitError(protocol.CodeProtocolInvalidPayload, protocol.MessageType(fmt.Sprintf("x.t%d", i))) {
			sent++
		}
	}
	if sent != maxCoalesceKeys || len(p.lastErr) > maxCoalesceKeys {
		t.Fatalf("sent %d, table %d, want %d", sent, len(p.lastErr), maxCoalesceKeys)
	}
	clk.Advance(SessionErrorCoalesce)
	if !p.emitError(protocol.CodeProtocolInvalidPayload, "x.again") {
		t.Fatal("the table was not swept after a second")
	}
}

// TestICERefresh: session.ice_refresh answers with fresh ICE servers and TURN credentials for
// the session's own peer, on the server clock, without a hub; the type has its own limit.
func TestICERefresh(t *testing.T) {
	x := newT09(t)
	cl := x.dial() // the welcome carried the first ICE configuration
	if len(x.welcome.peers) != 1 || x.welcome.peers[0] != cl.w.PeerID {
		t.Fatalf("welcome issued ICE for %v", x.welcome.peers)
	}
	var expires []int64
	for i := range 2 {
		x.clk.Advance(61 * time.Second) // the limit is one per minute
		id := cl.send("session.ice_refresh", "", "", nil)
		a := cl.recvAck(id)
		var ice protocol.ICEConfig
		if !a.OK || json.Unmarshal(a.Result, &ice) != nil || len(ice.Servers) == 0 {
			t.Fatalf("refresh %d: ack %+v result %s", i, a, a.Result)
		}
		expires = append(expires, ice.ExpiresAt)
		if want := x.clk.Now().Add(time.Hour).UnixMilli(); ice.ExpiresAt != want {
			t.Fatalf("expiresAt %d, want %d (issued at the server time)", ice.ExpiresAt, want)
		}
	}
	if expires[1] <= expires[0] {
		t.Fatalf("the second refresh was not fresh: %v", expires)
	}
	if len(x.welcome.peers) != 3 || x.welcome.peers[2] != cl.w.PeerID {
		t.Fatalf("ICE was issued for %v, want the session's peer each time", x.welcome.peers)
	}
	if x.disp.count() != 0 {
		t.Fatal("session.ice_refresh reached the hub")
	}
	// every(60, 2): a burst of two (one token is left after the two spaced refreshes above), then
	// refused with the wait.
	cl.recvAckOK(cl.send("session.ice_refresh", "", "", nil))
	if body := cl.wantFailure(cl.send("session.ice_refresh", "", "", nil), protocol.CodeRateLimited); body.RetryAfterMs != 60000 {
		t.Fatalf("retryAfterMs %d, want 60000", body.RetryAfterMs)
	}
}

// TestRouterNeverLogsPayloads: SDP, ICE candidates, chat text, AI prompts and file names never
// reach a log line, whatever becomes of the message: accepted, refused at any stage, unknown,
// oversized, or failed by the dispatcher with an error that carries them.
func TestRouterNeverLogsPayloads(t *testing.T) {
	const canary = "CANARY-9d41f7"
	x := newT09(t)
	cl := x.join()
	peer := logging.NewID()
	pad := strings.Repeat("a", 3000)
	frames := []struct {
		typ     protocol.MessageType
		room    string
		target  string
		payload map[string]any
	}{
		{"webrtc.offer", "other-room", peer, map[string]any{"gen": 1, "sdp": "v=0\r\na=" + canary, "transceivers": map[string]any{}}}, // stage 5
		{"webrtc.offer", t09Room, peer, map[string]any{"gen": 0, "sdp": "v=0\r\na=" + canary}},                                        // stage 7
		{"webrtc.ice", t09Room, peer, map[string]any{"gen": 1, "candidate": "candidate:" + canary}},                                   // accepted
		{"webrtc.ice", t09Room, peer, map[string]any{"gen": 1, "candidate": canary, "pad": pad}},                                      // too large
		{"chat.relay", t09Room, "", map[string]any{"body": map[string]any{"text": canary, "id": "not-a-uuid"}}},                       // stage 7
		{"chat.relay", "other-room", "", map[string]any{"body": map[string]any{"text": canary}}},                                      // stage 5
		{"ai.request", t09Room, "", map[string]any{"prompt": canary}},                                                                 // accepted
		{"ai.request", t09Room, "", map[string]any{"prompt": 7, "x": canary}},                                                         // stage 7
		{"file.meta", t09Room, "", map[string]any{"meta": map[string]any{"name": canary + ".exe", "size": -1}}},                       // stage 7
		{"no.such.type", t09Room, "", map[string]any{"text": canary}},                                                                 // unknown
	}
	for _, f := range frames {
		cl.send(f.typ, f.room, f.target, f.payload)
	}
	// A dispatcher failure that carries the payload in its message.
	x.disp.set(func(_ context.Context, in Inbound, r *Reply) error {
		return fmt.Errorf("hub: %v", in.Payload)
	})
	cl.send("poll.vote", t09Room, "", map[string]any{"pollId": logging.NewID(), "option": 0})
	// And over the rate limit.
	for range 30 {
		cl.send("webrtc.restart", t09Room, peer, map[string]any{"gen": 1, "reason": canary})
	}
	got := cl.sync()
	for _, env := range got {
		if strings.Contains(string(env.Payload), canary) {
			t.Fatalf("a payload came back to the client: %s", env.Payload)
		}
	}
	logs := x.logs.String()
	if !strings.Contains(logs, "message refused") {
		t.Fatal("the test saw no refusal in the log: it checks nothing")
	}
	if strings.Contains(logs, canary) || strings.Contains(logs, "candidate:") || strings.Contains(logs, "v=0") {
		t.Fatalf("a payload reached the log:\n%s", logs)
	}
}

// TestRouterRefusalAfterClaimGoesToTheCurrentConnection: a message that was claimed and then
// refused (here by the rate limit of the old connection) is answered on the connection the
// session has now, because a retry of the same id on the new connection was dropped as a
// duplicate of the claim. The id is forgotten, so that the retry runs.
func TestRouterRefusalAfterClaimGoesToTheCurrentConnection(t *testing.T) {
	oldC, newC := &t09Rec{}, &t09Rec{}
	s, clk := t09ResumedSession(t, oldC, newC)
	disp := &t09Disp{}
	rt, err := NewMessageRouter(MessageRouterOptions{Dispatcher: disp, Clock: clk})
	if err != nil {
		t.Fatal(err)
	}
	// The old reader's pipe has spent the poll bucket.
	spent := newConnPipe(clk, limitConfigOf(config.WSRateLimits{}))
	spec, _ := protocol.Lookup(protocol.C2S, "poll.vote")
	for range 3 {
		spent.allow(spec, "")
	}
	id := logging.NewID()
	payload, _ := json.Marshal(t09Vote())
	env := protocol.Envelope{ID: id, Type: "poll.vote", RoomID: t09Room, Payload: payload}
	rt.Route(withPipe(context.Background(), spent), s, oldC, env)

	if n := len(oldC.got()); n != 0 {
		t.Fatalf("the refusal went to the connection that is going away (%d frames)", n)
	}
	got := newC.got()
	if len(got) != 1 || got[0].AckOf != id || t09Ack(t, got[0]).Error == nil || t09Ack(t, got[0]).Error.Code != protocol.CodeRateLimited {
		t.Fatalf("the current connection got %v", got)
	}
	// The retry on the new connection is not taken for a duplicate of the refused claim.
	rt.Route(context.Background(), s, newC, env)
	if disp.count() != 1 {
		t.Fatalf("the retry was dispatched %d times, want 1", disp.count())
	}
}

// TestRouterTooManyInFlight: past DedupeMaxPending requests in flight a new one is answered
// server.busy (an event: session.error) without claiming anything and without counting as a
// violation; the ones already running are untouched.
func TestRouterTooManyInFlight(t *testing.T) {
	c := &t09Rec{}
	s, clk := t09Session(t)
	s.SetMembership(t07Member{t09Room})
	disp := &t09Disp{}
	rt, err := NewMessageRouter(MessageRouterOptions{Dispatcher: disp, Clock: clk})
	if err != nil {
		t.Fatal(err)
	}
	for i := range DedupeMaxPending {
		if _, r := s.Dedupe().Claim(fmt.Sprint("running", i)); r != Claimed {
			t.Fatalf("claim %d: %v", i, r)
		}
	}
	pipe := newConnPipe(clk, limitConfigOf(config.WSRateLimits{ViolationsMax: 1}))
	ctx := withPipe(context.Background(), pipe)
	payload, _ := json.Marshal(t09Vote())
	id := logging.NewID()
	rt.Route(ctx, s, c, protocol.Envelope{ID: id, Type: "poll.vote", RoomID: t09Room, Payload: payload})
	rt.Route(ctx, s, c, protocol.Envelope{ID: logging.NewID(), Type: "poll.vote", RoomID: t09Room, Payload: payload})
	// (the connection recorder is not the session's, so look at what the pipe sent through the call)
	if disp.count() != 0 {
		t.Fatal("a request over the in-flight bound reached the hub")
	}
	if _, seen := s.Dedupe().Lookup(id); seen {
		t.Fatal("a refused request left a claim")
	}
	if pipe.violation() { // ViolationsMax 1: the two refusals above were not counted, this is the first
		t.Fatal("refusing for the in-flight bound counted as a violation")
	}
	if got := c.got(); len(got) != 2 || t09Ack(t, got[0]).Error.Code != protocol.CodeServerBusy {
		t.Fatalf("answers %v", got)
	}
	// An event gets a session.error.
	rt.Route(ctx, s, c, protocol.Envelope{ID: logging.NewID(), Type: "peer.status", RoomID: t09Room, Payload: json.RawMessage(`{"media":{"audio":true}}`)})
	got := c.got()
	if len(got) != 3 || t09SessionError(t, got[2]).Code != protocol.CodeServerBusy {
		t.Fatalf("answers %v", got)
	}
}

// TestRouterInvalidJoinIsAViolation: a room.denied{invalid_room} counts towards the abuse
// threshold like the other refusals of the envelope.
func TestRouterInvalidJoinIsAViolation(t *testing.T) {
	x := newT09(t, func(o *Options) { o.WSLimits = config.WSRateLimits{ViolationsMax: 5} })
	cl := x.dial()
	for range 6 {
		cl.send("room.join", "api", "", t09JoinPayload())
	}
	frames, code := cl.readUntilClose()
	if code != int(protocol.CloseAbuse) {
		t.Fatalf("close %d, want 4009 after 6 invalid joins with a threshold of 5", code)
	}
	if len(frames) < 6 || frames[0].Type != "room.denied" {
		t.Fatalf("frames %v", t09Types(frames))
	}
}
