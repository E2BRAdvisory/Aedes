package room_test

import (
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/room/roomtest"
)

// Safety net, deferred answers and events of the member-command base (P2-T13, review 1).

// A handler that returns without answering is answered internal and logged, without payload.
func TestRelayMemberUnansweredHandlerIsAnsweredInternal(t *testing.T) {
	var logs rlBuf
	e := newJT(t, room.Config{}, func(_ *jtEnv, d *room.Deps) {
		d.Logger = slog.New(slog.NewTextHandler(&logs, nil))
	})
	hub := e.hub("room-a")
	a := e.rlRoom(hub, "Alice")[0]
	o := e.rlSubmit(hub, a, func(b room.MemberCmd) room.Command {
		return rlProbe(b, func(p *room.MemberProbe) { p.Sender() }) // forgot to answer
	})
	if o.Err == nil || o.Err.Code != protocol.CodeInternal {
		t.Fatalf("err = %+v", o.Err)
	}
	roomtest.Sync(t, hub)
	if got := logs.String(); !strings.Contains(got, "member_unanswered") || !strings.Contains(got, o.ID) {
		t.Fatalf("log = %s", got)
	}
	// answered branches are not logged again
	logs.mu.Lock()
	logs.b.Reset()
	logs.mu.Unlock()
	e.rlSubmit(hub, a, func(b room.MemberCmd) room.Command {
		return rlProbe(b, func(p *room.MemberProbe) {
			if p.Sender() {
				p.Respond(nil)
			}
		})
	})
	roomtest.Sync(t, hub)
	if strings.Contains(logs.String(), "member_unanswered") {
		t.Fatalf("an answered command was logged: %s", logs.String())
	}
}

// respond on an event queues no ack.
func TestRelayMemberRespondOnAnEventQueuesNoAck(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	a := e.rlRoom(hub, "Alice")[0]
	m := rlMark(a)
	for name, fn := range map[string]func(*room.MemberProbe){
		"respond": func(p *room.MemberProbe) { p.Respond(nil) },
		"respondTyped": func(p *room.MemberProbe) {
			p.RespondTyped("room.denied", protocol.RoomDenied{Reason: protocol.DenyFull})
		},
	} {
		o := e.rlEvent(hub, a, func(b room.MemberCmd) room.Command {
			return rlProbe(b, func(p *room.MemberProbe) {
				if p.Sender() {
					fn(p)
				}
			})
		})
		if o.Err == nil || o.Err.Code != protocol.CodeInternal || o.Res.Frame != nil {
			t.Fatalf("%s: %+v %+v", name, o.Err, o.Res)
		}
	}
	rlQuiet(t, []*jtClient{a}, m)
}

// A deferred answer is given later by another command; the sender is resolved again, and a sender
// that left meanwhile gets room.not_joined and no frame on a connection that is not its own.
func TestRelayMemberDeferredAnswer(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.rlRoom(hub, "Alice", "Bob")
	a, b := cs[0], cs[1]

	start := func(c *jtClient) (room.MemberCmd, chan room.Reply[room.MemberResult], string) {
		saved := make(chan room.MemberCmd, 1)
		id, ch := e.rlStart(hub, c, true, func(base room.MemberCmd) room.Command {
			return rlProbe(base, func(p *room.MemberProbe) {
				if p.Sender() {
					saved <- p.Defer()
				}
			})
		})
		return <-saved, ch, id
	}
	answer := func(saved room.MemberCmd) {
		run(t, hub, func(h room.HubAccess) {
			p := h.Probe(saved)
			if p.Resume() && p.Sender() {
				p.Respond(map[string]int{"ok": 1})
			}
		})
	}

	m := rlMark(a)
	saved, ch, id := start(a)
	roomtest.Sync(t, hub)
	select {
	case r := <-ch:
		t.Fatalf("answered before the work was done: %+v", r)
	default:
	}
	if got := rlSince(t, a, m[0]); len(got) != 0 {
		t.Fatalf("frames before the answer: %v", jtTypes(t, a.conn)[m[0]:])
	}
	answer(saved)
	rep, err := room.Await(bg(), hub, ch)
	if err != nil || rep.Err != nil || rep.Value.Type != "ack" {
		t.Fatalf("%+v %v", rep, err)
	}
	if got := rlSince(t, a, m[0]); len(got) != 1 || got[0].AckOf != id {
		t.Fatalf("alice frames = %v", jtTypes(t, a.conn)[m[0]:])
	}

	// the sender leaves before the answer
	saved, ch, _ = start(b)
	if err := e.leave(hub, b, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	mb := rlMark(a, b)
	answer(saved)
	rep, err = room.Await(bg(), hub, ch)
	if err != nil || rep.Err == nil || rep.Err.Code != protocol.CodeRoomNotJoined {
		t.Fatalf("%+v %v", rep, err)
	}
	rlQuiet(t, []*jtClient{a, b}, mb)
}

// A deferred reply still pending when the hub terminates, or is rebuilt, is answered by the hub: the
// request does not hang.
func TestRelayMemberDeferredPendingAtTheEndOfTheHub(t *testing.T) {
	pending := func(e *jtEnv, hub room.RoomHub, c *jtClient) chan room.Reply[room.MemberResult] {
		_, ch := e.rlStart(hub, c, true, func(base room.MemberCmd) room.Command {
			return rlProbe(base, func(p *room.MemberProbe) {
				if p.Sender() {
					p.Defer()
				}
			})
		})
		roomtest.Sync(t, hub)
		return ch
	}
	t.Run("shutdown", func(t *testing.T) {
		e := newJT(t, room.Config{})
		hub := e.hub("room-a")
		a := e.rlRoom(hub, "Alice")[0]
		ch := pending(e, hub, a)
		if err := hub.Submit(bg(), room.ShutdownCmd{}); err != nil {
			t.Fatal(err)
		}
		roomtest.Sync(t, hub)
		e.h.Clock.Advance(time.Second) // the flush timer was armed by the command that Sync waited for
		waitDone(t, hub)
		select {
		case r := <-ch:
			if r.Err == nil || r.Err.Code != protocol.CodeServerShuttingDown {
				t.Fatalf("%+v", r)
			}
		default:
			t.Fatal("the deferred request was never answered")
		}
	})
	t.Run("rebuild", func(t *testing.T) {
		e := newJT(t, room.Config{})
		old := e.hub("room-a")
		a := e.rlRoom(old, "Alice")[0]
		ch := pending(e, old, a)
		for range 5 {
			panicOnce(t, old)
		}
		waitDone(t, old)
		select {
		case r := <-ch:
			if r.Err == nil || r.Err.Code != protocol.CodeServerBusy {
				t.Fatalf("%+v", r)
			}
		default:
			t.Fatal("the deferred request was never answered")
		}
	})
	t.Run("answered replies are not failed again", func(t *testing.T) {
		e := newJT(t, room.Config{})
		hub := e.hub("room-a")
		a := e.rlRoom(hub, "Alice")[0]
		saved := make(chan room.MemberCmd, 1)
		_, ch := e.rlStart(hub, a, true, func(base room.MemberCmd) room.Command {
			return rlProbe(base, func(p *room.MemberProbe) {
				if p.Sender() {
					saved <- p.Defer()
				}
			})
		})
		cmd := <-saved
		run(t, hub, func(h room.HubAccess) {
			p := h.Probe(cmd)
			if p.Resume() && p.Sender() {
				p.Respond(nil)
			}
		})
		if r := <-ch; r.Err != nil {
			t.Fatalf("%+v", r)
		}
		for range 5 {
			panicOnce(t, hub)
		}
		waitDone(t, hub)
		select {
		case r := <-ch:
			t.Fatalf("a second answer: %+v", r)
		default:
		}
	})
}

// rlDefer starts a request whose handler defers its answer and returns the saved command and the channel.
func rlDefer(t *testing.T, e *jtEnv, hub room.RoomHub, c *jtClient, after func(*room.MemberProbe)) (room.MemberCmd, chan room.Reply[room.MemberResult], string) {
	t.Helper()
	saved := make(chan room.MemberCmd, 1)
	id, ch := e.rlStart(hub, c, true, func(base room.MemberCmd) room.Command {
		return rlProbe(base, func(p *room.MemberProbe) {
			if p.Sender() {
				saved <- p.Defer()
				if after != nil {
					after(p)
				}
			}
		})
	})
	return <-saved, ch, id
}

func rlAcksOf(t testing.TB, c *jtClient, from int, id string) int {
	t.Helper()
	n := 0
	for _, env := range rlSince(t, c, from) {
		if env.AckOf == id {
			n++
		}
	}
	return n
}

// After a rebuild the command of the re-entry lands on the successor hub, which does not hold the deferred
// reply: the gate is closed, the request got its one answer (server.busy) from the old hub and gets no other, even
// from a caller that forgot the gate.
func TestRelayMemberDeferredAfterARebuildIsAnsweredOnce(t *testing.T) {
	e := newJT(t, room.Config{})
	old := e.hub("room-a")
	a := e.rlRoom(old, "Alice")[0]
	cmd, ch, id := rlDefer(t, e, old, a, nil)
	roomtest.Sync(t, old)
	m := rlMark(a)
	for range 5 {
		panicOnce(t, old)
	}
	waitDone(t, old)
	if r := <-ch; r.Err == nil || r.Err.Code != protocol.CodeServerBusy {
		t.Fatalf("first answer %+v", r)
	}
	succ := mustGet(t, e.h, "room-a")
	roomtest.Sync(t, succ)
	var gate, forced bool
	run(t, succ, func(h room.HubAccess) {
		p := h.Probe(cmd)
		gate = p.Resume()
		if gate && p.Sender() {
			p.Respond(nil)
		}
	})
	run(t, succ, func(h room.HubAccess) { // a caller that forgot the gate
		p := h.Probe(cmd)
		forced = p.Sender()
		p.Respond(nil)
		p.Refuse(&protocol.ErrorBody{Code: protocol.CodeInternal, Message: "x"})
	})
	if gate || !forced {
		t.Fatalf("gate=%v", gate)
	}
	if n := rlAcksOf(t, a, m[0], id); n != 0 {
		t.Fatalf("%d frames queued by the successor for a request already answered", n)
	}
	select {
	case r := <-ch:
		t.Fatalf("a second terminal answer: %+v", r)
	default:
	}
}

// The gate opens once: a second re-entry does nothing, and a second answer queues nothing.
func TestRelayMemberDeferredGateOpensOnce(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	a := e.rlRoom(hub, "Alice")[0]
	cmd, ch, id := rlDefer(t, e, hub, a, nil)
	m := rlMark(a)
	first := func() bool {
		var ok bool
		run(t, hub, func(h room.HubAccess) {
			p := h.Probe(cmd)
			if ok = p.Resume(); ok && p.Sender() {
				p.Respond(nil)
			}
		})
		return ok
	}
	if !first() {
		t.Fatal("the gate is closed on the first re-entry")
	}
	if first() {
		t.Fatal("the gate opened twice")
	}
	run(t, hub, func(h room.HubAccess) { // and without the gate
		p := h.Probe(cmd)
		if p.Sender() {
			p.Respond(nil)
		}
	})
	if r := <-ch; r.Err != nil || r.Value.Type != "ack" {
		t.Fatalf("%+v", r)
	}
	if n := rlAcksOf(t, a, m[0], id); n != 1 {
		t.Fatalf("%d acks for the request, want 1", n)
	}
}

// A handler that panics after deferReply is answered internal once, and its deferral is over.
func TestRelayMemberDeferredHandlerPanicIsAnsweredOnce(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	a := e.rlRoom(hub, "Alice")[0]
	cmd, ch, id := rlDefer(t, e, hub, a, func(*room.MemberProbe) { panic("boom") })
	r := <-ch
	if r.Err == nil || r.Err.Code != protocol.CodeInternal {
		t.Fatalf("%+v", r)
	}
	roomtest.Sync(t, hub)
	m := rlMark(a)
	var gate bool
	run(t, hub, func(h room.HubAccess) {
		p := h.Probe(cmd)
		gate = p.Resume()
		if p.Sender() {
			p.Respond(nil) // without the gate, whatever it does
		}
	})
	if gate || rlAcksOf(t, a, m[0], id) != 0 {
		t.Fatalf("gate=%v acks=%d", gate, rlAcksOf(t, a, m[0], id))
	}
	// the end of the hub (the handler's panic was the first of five) finds no deferred entry left to fail a second time
	for range 4 {
		panicOnce(t, hub)
	}
	waitDone(t, hub)
	select {
	case r := <-ch:
		t.Fatalf("a second terminal answer: %+v", r)
	default:
	}
}

// The safety net is bound to the command being executed: an earlier answered command does not hide a
// silent one, and answering a saved deferred command does not count for the one that runs.
func TestRelayMemberUnansweredAfterAnAnsweredOne(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	a := e.rlRoom(hub, "Alice")[0]
	if o := e.rlSubmit(hub, a, func(b room.MemberCmd) room.Command {
		return rlProbe(b, func(p *room.MemberProbe) {
			if p.Sender() {
				p.Respond(nil)
			}
		})
	}); o.Err != nil {
		t.Fatal(o.Err)
	}
	o := e.rlSubmit(hub, a, func(b room.MemberCmd) room.Command {
		return rlProbe(b, func(p *room.MemberProbe) { p.Sender() })
	})
	if o.Err == nil || o.Err.Code != protocol.CodeInternal {
		t.Fatalf("a silent command after an answered one: %+v", o.Err)
	}
	// a handler that answers somebody else's deferred command and forgets its own
	cmd, dch, _ := rlDefer(t, e, hub, a, nil)
	o = e.rlSubmit(hub, a, func(b room.MemberCmd) room.Command {
		return rlProbe(b, func(p *room.MemberProbe) {
			other := p.Other(cmd)
			if other.Resume() && other.Sender() {
				other.Respond(nil)
			}
			p.Sender() // and forgets its own
		})
	})
	if o.Err == nil || o.Err.Code != protocol.CodeInternal {
		t.Fatalf("own command forgotten: %+v", o.Err)
	}
	if r := <-dch; r.Err != nil || r.Value.Type != "ack" {
		t.Fatalf("the deferred one: %+v", r)
	}
}

// A handler may defer and then refuse in the same exec (a work queue that is full): that is the one answer,
// the gate of the deferral is closed and the registry is empty.
func TestRelayMemberDeferThenRefuseInTheSameExec(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	a := e.rlRoom(hub, "Alice")[0]
	busy := &protocol.ErrorBody{Code: protocol.CodeServerBusy, Message: "queue full"}
	var saved room.MemberCmd
	o := e.rlSubmit(hub, a, func(b room.MemberCmd) room.Command {
		return rlProbe(b, func(p *room.MemberProbe) {
			if p.Sender() {
				saved = p.Defer()
				p.Refuse(busy)
			}
		})
	})
	if o.Err == nil || o.Err.Code != protocol.CodeServerBusy {
		t.Fatalf("answer = %+v", o.Err)
	}
	var gate bool
	var count int
	m := rlMark(a)
	run(t, hub, func(h room.HubAccess) {
		count = h.DeferredCount()
		p := h.Probe(saved)
		gate = p.Resume()
		if p.Sender() {
			p.Respond(nil) // a late worker that forgot the gate
		}
	})
	if gate || count != 0 || rlAcksOf(t, a, m[0], o.ID) != 0 {
		t.Fatalf("gate=%v registry=%d acks=%d", gate, count, rlAcksOf(t, a, m[0], o.ID))
	}
}

// The gate opens once even before the answer: a second re-entry while the first has not answered yet is refused.
func TestRelayMemberDeferredTwoReentriesBeforeTheAnswer(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	a := e.rlRoom(hub, "Alice")[0]
	cmd, ch, id := rlDefer(t, e, hub, a, nil)
	m := rlMark(a)
	var first, second bool
	run(t, hub, func(h room.HubAccess) {
		first = h.Probe(cmd).Resume()
		second = h.Probe(cmd).Resume()
	})
	if !first || second {
		t.Fatalf("first=%v second=%v", first, second)
	}
	run(t, hub, func(h room.HubAccess) {
		p := h.Probe(cmd)
		if p.Sender() {
			p.Respond(nil)
		}
	})
	if r := <-ch; r.Err != nil || rlAcksOf(t, a, m[0], id) != 1 {
		t.Fatalf("%+v acks=%d", r, rlAcksOf(t, a, m[0], id))
	}
}

// One deferral per request: a second deferReply is logged and changes nothing; the request is still answered
// once, through the one gate.
func TestRelayMemberDeferTwiceIsHarmless(t *testing.T) {
	var logs rlBuf
	e := newJT(t, room.Config{}, func(_ *jtEnv, d *room.Deps) {
		d.Logger = slog.New(slog.NewTextHandler(&logs, nil))
	})
	hub := e.hub("room-a")
	a := e.rlRoom(hub, "Alice")[0]
	cmd, ch, id := rlDefer(t, e, hub, a, func(p *room.MemberProbe) { p.Defer() })
	m := rlMark(a)
	var count int
	var first, second bool
	run(t, hub, func(h room.HubAccess) {
		count = h.DeferredCount()
		first = h.Probe(cmd).Resume()
		second = h.Probe(cmd).Resume()
		p := h.Probe(cmd)
		if p.Sender() {
			p.Respond(nil)
		}
	})
	if count != 1 || !first || second {
		t.Fatalf("registry=%d first=%v second=%v", count, first, second)
	}
	if r := <-ch; r.Err != nil || rlAcksOf(t, a, m[0], id) != 1 {
		t.Fatalf("%+v", r)
	}
	if !strings.Contains(logs.String(), "member_defer_twice") {
		t.Fatalf("the second deferral is not visible in the log: %s", logs.String())
	}
}
