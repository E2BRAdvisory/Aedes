package signaling

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// TestAckTerminalResponse is the terminal response rule of 02 section 3.2: every request gets
// exactly one response, an ack or one of the typed responses its Spec lists; an event gets
// none on success and a coalesced session.error on failure.
func TestAckTerminalResponse(t *testing.T) {
	t.Run("ack with a result", func(t *testing.T) {
		x := newT09(t)
		cl := x.join()
		x.clk.Advance(3 * time.Second)
		x.disp.set(func(_ context.Context, _ Inbound, r *Reply) error { r.OK(map[string]int{"n": 3}); return nil })
		id := cl.vote()
		env := cl.recv()
		a := t09Ack(t, env)
		var res map[string]int
		if env.AckOf != id || !a.OK || a.Error != nil || json.Unmarshal(a.Result, &res) != nil || res["n"] != 3 {
			t.Fatalf("response %s ackOf=%q", env.Payload, env.AckOf)
		}
		if !protocol.IsUUIDv7(env.ID) || env.Timestamp != x.clk.Now().UnixMilli() || env.SenderID != "" || env.RoomID != "" {
			t.Fatalf("envelope %+v", env)
		}
	})

	t.Run("ack without a result", func(t *testing.T) {
		x := newT09(t)
		cl := x.join()
		id := cl.vote()
		env := cl.recv()
		if a := t09Ack(t, env); !a.OK || a.Result != nil || env.AckOf != id {
			t.Fatalf("response %s", env.Payload)
		}
	})

	t.Run("failure", func(t *testing.T) {
		x := newT09(t)
		cl := x.join()
		x.disp.set(func(_ context.Context, _ Inbound, r *Reply) error {
			r.Fail(protocol.ErrorBody{Code: protocol.CodePollClosed, Message: "closed"})
			return nil
		})
		cl.wantFailure(cl.vote(), protocol.CodePollClosed)
	})

	t.Run("a coded error and an uncoded one", func(t *testing.T) {
		x := newT09(t)
		cl := x.join()
		var n atomic.Int32
		x.disp.set(func(_ context.Context, _ Inbound, r *Reply) error {
			if n.Add(1) == 1 {
				r.Err(protocol.NewError(protocol.CodePollNotFound, "", "no such poll"))
			} else {
				r.Err(errors.New("sql: connection reset by peer"))
			}
			return nil
		})
		cl.wantFailure(cl.vote(), protocol.CodePollNotFound)
		if body := cl.wantFailure(cl.vote(), protocol.CodeInternal); strings.Contains(body.Message, "sql") {
			t.Fatalf("an internal detail reached the client: %q", body.Message)
		}
	})

	t.Run("exactly one response however many calls", func(t *testing.T) {
		x := newT09(t)
		cl := x.join()
		x.disp.set(func(_ context.Context, _ Inbound, r *Reply) error {
			r.OK(nil)
			r.Fail(protocol.ErrorBody{Code: protocol.CodeInternal, Message: "late"})
			r.Err(errors.New("later"))
			r.Typed("session.pong", "", protocol.SessionPong{})
			if !r.Done() {
				t.Error("Done is false after a response")
			}
			return nil
		})
		id := cl.vote()
		if a := cl.recvAck(id); !a.OK {
			t.Fatalf("the first response was not the one that counted: %+v", a)
		}
		cl.requireQuiet()
	})

	t.Run("typed responses", func(t *testing.T) {
		x := newT09(t)
		cl := x.dial()
		join := map[string]any{"displayName": "Ann", "clientUuid": "0190a5c2-7e00-7000-8000-000000000003", "media": map[string]any{}, "client": map[string]any{}}
		for _, typ := range []protocol.MessageType{"room.joined", "lobby.waiting", "room.denied"} {
			x.disp.set(func(_ context.Context, _ Inbound, r *Reply) error {
				r.Typed(typ, "r9", map[string]any{"marker": string(typ)})
				return nil
			})
			id := cl.send("room.join", "r9", "", join)
			env := cl.recv()
			if env.Type != typ || env.AckOf != id || env.RoomID != "r9" || !strings.Contains(string(env.Payload), string(typ)) {
				t.Fatalf("got %s ackOf=%q room=%q %s, want %s", env.Type, env.AckOf, env.RoomID, env.Payload, typ)
			}
		}
	})

	t.Run("a typed response the Spec does not list is a failure", func(t *testing.T) {
		x := newT09(t)
		cl := x.join()
		x.disp.set(func(_ context.Context, _ Inbound, r *Reply) error {
			r.Typed("room.joined", t09Room, map[string]any{})
			return nil
		})
		cl.wantFailure(cl.vote(), protocol.CodeInternal)
		cl.requireQuiet()
	})

	t.Run("a result that cannot be encoded is a failure", func(t *testing.T) {
		x := newT09(t)
		cl := x.join()
		x.disp.set(func(_ context.Context, _ Inbound, r *Reply) error { r.OK(make(chan int)); return nil })
		cl.wantFailure(cl.vote(), protocol.CodeInternal)
	})

	t.Run("events", func(t *testing.T) {
		x := newT09(t)
		cl := x.join()
		var fail atomic.Bool
		x.disp.set(func(_ context.Context, _ Inbound, r *Reply) error {
			if fail.Load() {
				r.Fail(protocol.ErrorBody{Code: protocol.CodePeerNotFound, Message: "no such peer"})
			} else {
				r.OK(map[string]int{"ignored": 1})
				r.Typed("session.pong", "", protocol.SessionPong{}) // an event has no typed response either
			}
			return nil
		})
		status := map[string]any{"media": map[string]any{"audio": true}}
		cl.send("peer.status", t09Room, "", status)
		cl.requireQuiet() // success is silent
		if x.disp.count("peer.status") != 1 {
			t.Fatal("the event did not reach the hub")
		}
		fail.Store(true)
		id := cl.send("peer.status", t09Room, "", status)
		se := t09SessionError(t, cl.recv())
		if se.Code != protocol.CodePeerNotFound || se.RefID != id || se.RefType != "peer.status" || se.Fatal {
			t.Fatalf("session.error %+v", se)
		}
	})
}

// TestAckLessRequestsNeverCrash: a client that sends requests and never reads the answers
// (MiroTalk crashed on a missing callback) harms nothing: the responses are plain enqueued
// frames and the connection keeps working.
func TestAckLessRequestsNeverCrash(t *testing.T) {
	x := newT09(t)
	cl := x.join()
	var ids []string
	for range 3 {
		ids = append(ids, cl.vote())
	}
	ids = append(ids, cl.send("room.leave", t09Room, "", nil)) // a request with no payload at all
	ids = append(ids, cl.send("session.ping", "", "", nil))
	for range 10 {
		cl.send("peer.status", t09Room, "", map[string]any{"media": map[string]any{"hand": true}})
	}
	got := cl.sync()
	if len(got) != len(ids) {
		t.Fatalf("frames %v, want %d responses", t09Types(got), len(ids))
	}
	for i, env := range got {
		if env.AckOf != ids[i] {
			t.Fatalf("response %d answers %q, want %q", i, env.AckOf, ids[i])
		}
	}
}

// TestAckReplyAfterConnectionGone: a Reply used after its connection is gone, or after the
// session ended, is harmless.
func TestAckReplyAfterConnectionGone(t *testing.T) {
	x := newT09(t)
	cl := x.join()
	sess := cl.sess()
	var mu sync.Mutex
	var replies []*Reply
	x.disp.set(func(_ context.Context, _ Inbound, r *Reply) error {
		mu.Lock()
		replies = append(replies, r)
		mu.Unlock()
		return nil
	})
	cl.vote()
	cl.send("peer.status", t09Room, "", map[string]any{"media": map[string]any{"audio": true}})
	x.disp.wait(t, 2)
	_ = cl.c.CloseNow()
	t07Eventually(t, "the session in grace", func() bool { return x.rooms.count(&x.rooms.lost) == 1 })
	mu.Lock()
	vote, status := replies[0], replies[1]
	mu.Unlock()
	vote.OK(map[string]int{"n": 1}) // no connection: nothing to send, nothing to crash
	status.Fail(protocol.ErrorBody{Code: protocol.CodePeerNotFound, Message: "gone"})
	if !vote.Done() || !status.Done() {
		t.Fatal("the replies were not recorded as done")
	}
	x.clk.Advance(DefaultResumeGrace)
	t07Eventually(t, "the session ended", func() bool { return x.rooms.count(&x.rooms.ended) == 1 })
	x.disp.set(nil)
	late := &Reply{rt: x.rt, sess: sess, pipe: newConnPipe(x.clk, limitConfigOf(x.h.opts.WSLimits)), id: "x", typ: "poll.vote", request: true}
	late.OK(nil)
}
