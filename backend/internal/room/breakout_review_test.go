package room_test

import (
	"fmt"
	"runtime"
	"sync/atomic"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/room/roomtest"
)

// Tests of the corrections that followed the review of P2-T19 (R1 to R7, the time limit reason, the captions). Names carry the
// Breakout prefix; the helpers are those of breakout_test.go.

func boDenied(t testing.TB, o joinOutcome, reason protocol.DenyReason, detail string) {
	t.Helper()
	if o.Err != nil || o.Res.Type != "room.denied" || o.Res.Denied == nil || o.Res.Denied.Reason != reason || o.Res.Denied.Detail != detail {
		t.Fatalf("join = %v, want room.denied{%s %q}", o, reason, detail)
	}
}

// sameBrowser is a new session of the browser of c (same clientUuid): what a member that reloads or comes back is.
func (b *boEnv) sameBrowser(c *jtClient, name string) *jtClient {
	n := b.client(name)
	n.uuid, n.join.ClientUUID = c.uuid, c.uuid
	return n
}

func (b *boEnv) ban(by, target *jtClient) {
	b.t.Helper()
	o := b.do(by, func(m room.MemberCmd) room.Command { return room.BanCmd{MemberCmd: m, Target: target.pid} })
	if o.Err != nil {
		b.t.Fatalf("ban: %+v", o.Err)
	}
	b.settle()
}

func (b *boEnv) closeSession(by *jtClient) {
	b.t.Helper()
	if o := b.do(by, func(m room.MemberCmd) room.Command { return room.BreakoutCloseCmd{MemberCmd: m} }); o.Err != nil {
		b.t.Fatalf("close: %+v", o.Err)
	}
	b.settle()
}

// ---- R1: a sub-room takes only members with a ticket, and a ban holds in the whole family ----

func TestBreakoutASubRoomTakesNobodyWithoutATicket(t *testing.T) {
	b := newBO(t, room.Config{})
	c := b.cast()
	b.mustOpen(c.host, []string{"A"}, 0, true, map[string]int{string(c.g1.pid): 0, string(c.g2.pid): 0})
	ord := b.lastMove(c.g1)
	sub := b.hubNamed(ord.RoomID)
	b.mustFollow(c.g1, ord)
	b.mustFollow(c.g2, b.lastMove(c.g2))
	// the id of the room is not a capability: a stranger, and a member of the session that knows it, are refused
	boDenied(t, b.join(sub, b.client("Stranger")), protocol.DenyUnauthorized, "breakout_ticket")
	boDenied(t, b.join(sub, c.pres), protocol.DenyUnauthorized, "breakout_ticket")

	// a member banned in the main room does not come back through the room it knows
	if o := b.do(c.g1, func(m room.MemberCmd) room.Command { return room.BreakoutReturnCmd{MemberCmd: m} }); o.Err != nil {
		t.Fatalf("return: %+v", o.Err)
	}
	b.settle()
	b.mustFollow(c.g1, b.lastMove(c.g1))
	b.ban(c.host, c.g1)
	boDenied(t, b.join(b.main, b.sameBrowser(c.g1, "Again")), protocol.DenyBanned, "")
	boDenied(t, b.join(sub, b.sameBrowser(c.g1, "Again2")), protocol.DenyUnauthorized, "breakout_ticket")

	// after the close, in the window of the return, the room of the member that stayed in it is open to the tickets of the
	// session and to nobody else
	b.closeSession(c.host)
	if _, ok := b.h.Manager.Get(sub.ID()); !ok {
		t.Fatal("the sub-room is gone while a member is in it")
	}
	boDenied(t, b.join(sub, b.client("Late")), protocol.DenyUnauthorized, "breakout_ticket")
}

func TestBreakoutABanHoldsInTheWholeFamily(t *testing.T) {
	t.Run("a ban of the main room reaches its sub-rooms", func(t *testing.T) {
		b := newBO(t, room.Config{})
		c := b.cast()
		b.mustOpen(c.host, []string{"A"}, 0, true, nil)
		sub := b.children()[0]
		b.ban(c.host, c.g1)
		x := b.sameBrowser(c.g1, "X")
		b.subTicket(sub, x) // whatever it holds, the ban is checked after the ticket
		boDenied(t, b.join(sub, x), protocol.DenyBanned, "")
	})
	t.Run("a ban that existed before the session is copied to the new sub-rooms", func(t *testing.T) {
		b := newBO(t, room.Config{})
		c := b.cast()
		b.ban(c.host, c.g1)
		b.mustOpen(c.host, []string{"A"}, 0, true, nil)
		sub := b.children()[0]
		x := b.sameBrowser(c.g1, "X")
		b.subTicket(sub, x)
		boDenied(t, b.join(sub, x), protocol.DenyBanned, "")
	})
	t.Run("a ban of a sub-room reaches the main room and its siblings", func(t *testing.T) {
		b := newBO(t, room.Config{})
		c := b.cast()
		b.mustOpen(c.host, []string{"A", "B"}, 0, true, map[string]int{string(c.host.pid): 0, string(c.g1.pid): 0})
		b.mustFollow(c.host, b.lastMove(c.host))
		b.mustFollow(c.g1, b.lastMove(c.g1))
		var other room.RoomHub
		for _, h := range b.children() {
			if h != b.where[c.host] {
				other = h
			}
		}
		b.ban(c.host, c.g1) // the host bans it in the sub-room A
		boDenied(t, b.join(b.main, b.sameBrowser(c.g1, "Again")), protocol.DenyBanned, "")
		x := b.sameBrowser(c.g1, "X")
		b.subTicket(other, x)
		boDenied(t, b.join(other, x), protocol.DenyBanned, "")
	})
}

// ---- R2: a sub-room whose parent has forgotten it, or is gone, does not live for good ----

func TestBreakoutALostCloseOrderDoesNotLeaveASubRoomRunning(t *testing.T) {
	// the reaper of the fake clock never ticks by itself here: the test asks it (room.ReapNow)
	b := newBO(t, room.Config{HubQueue: 8, IdleTTL: time.Minute, ReaperInterval: 1000 * time.Hour})
	c := b.cast()
	b.mustOpen(c.host, []string{"A", "B"}, 0, true, map[string]int{string(c.g1.pid): 1})
	b.mustFollow(c.g1, b.lastMove(c.g1))
	var subA room.RoomHub
	for _, h := range b.children() {
		if h != b.where[c.g1] {
			subA = h
		}
	}
	release := boBlock(t, subA)
	boFill(t, subA)
	if o := b.do(c.host, func(m room.MemberCmd) room.Command { return room.BreakoutCloseCmd{MemberCmd: m} }); o.Err != nil {
		t.Fatalf("close: %+v", o.Err) // A is empty: its close order goes to a queue that stays full
	}
	for range 200 { // the parent gives up after 60 attempts
		b.h.Clock.Advance(time.Second)
		roomtest.Sync(t, b.main)
	}
	release()
	for range 5 {
		b.h.Clock.Advance(time.Second)
		roomtest.Sync(t, b.main)
	}
	select { // a close order that did arrive would prove nothing
	case <-subA.Done():
		t.Fatal("the close order was not lost: the test does not exercise the case")
	default:
	}
	// the member of B returns and the window ends: the session record is gone, A is still there
	b.settle()
	b.mustFollow(c.g1, b.lastMove(c.g1))
	b.h.Clock.Advance(room.BreakoutTimings.Window + time.Minute)
	roomtest.Sync(t, b.main)
	for range 3 { // the reaper asks every hub, the empty sub-room asks its parent, which tells it to close
		b.h.Clock.Advance(2 * time.Hour)
		room.ReapNow(b.h.Manager)
		roomtest.Sync(t, b.main)
	}
	waitDone(t, subA) // a sub-room whose session ended and whose close order was lost must not run for good
}

func TestBreakoutASubRoomWhoseParentIsGoneClosesItself(t *testing.T) {
	b := newBO(t, room.Config{})
	c := b.cast()
	b.mustOpen(c.host, []string{"A"}, 0, true, map[string]int{string(c.g1.pid): 0, string(c.g2.pid): 0})
	b.mustFollow(c.g1, b.lastMove(c.g1))
	b.mustFollow(c.g2, b.lastMove(c.g2))
	sub := b.where[c.g1]
	restore := room.DetachHub(b.h.Manager, "room-a") // the main room ended: nobody is left to close its sub-rooms
	defer restore()
	if e := b.leave(sub, c.g2, protocol.LeaveLeft); e != nil { // the next report finds no parent
		t.Fatal(e)
	}
	waitDone(t, sub)
	if !hasClose(c.g1.conn, protocol.CloseRoomClosed) {
		t.Fatalf("the member that was left in the room was not closed: %+v", c.g1.conn.Closes())
	}
}

func TestBreakoutAParentThatIsAliveButHasNoSessionTellsAnIdleSubRoomToClose(t *testing.T) {
	b := newBO(t, room.Config{IdleTTL: time.Minute, ReaperInterval: 1000 * time.Hour})
	c := b.cast()
	b.mustOpen(c.host, []string{"A"}, 0, true, nil)
	sub := b.children()[0]
	run(t, b.main, func(a room.HubAccess) { a.BreakoutDropSession() }) // the record is lost, the child was not told
	b.h.Clock.Advance(2 * time.Minute)
	room.ReapNow(b.h.Manager)
	b.settle()
	waitDone(t, sub)
}

// ---- R3: a guest gets the lifecycle pushes of breakout.state and nothing else ----

func TestBreakoutAGuestGetsOnlyTheLifecycleStatePushes(t *testing.T) {
	b := newBO(t, room.Config{})
	c := b.cast()
	b.mustOpen(c.host, []string{"A"}, 0, true, map[string]int{string(c.g1.pid): 0})
	b.tick()
	b.mustFollow(c.g1, b.lastMove(c.g1)) // a change of the members, in the main room and in the sub-room
	b.add("X", rsAnon)
	b.tick()
	if r := boResult[protocol.BreakoutHelpResult](t, b.do(c.g1, func(m room.MemberCmd) room.Command { return room.BreakoutHelpCmd{MemberCmd: m} })); !r.Pending {
		t.Fatal("help not pending")
	}
	b.tick()
	for _, g := range []*jtClient{c.g1, c.g2} {
		pushes := b.states(g)
		if len(pushes) != 1 || pushes[0].Reason != protocol.BreakoutReasonOpened {
			t.Fatalf("%s got %d breakout.state pushes (%+v), want only the opening one", g.join.DisplayName, len(pushes), pushes)
		}
	}
	// the managers are told of every change
	if st := b.lastState(c.host); st.Reason != "" || st.State.Rooms[0].Help == nil || len(st.State.MainMembers) != 4 {
		t.Fatalf("manager push = %+v", st)
	}
	// and everybody is told of the close
	b.closeSession(c.host)
	for _, g := range []*jtClient{c.g1, c.g2} {
		if last := b.lastState(g); last.Reason != protocol.BreakoutReasonClosed || last.State.Active {
			t.Fatalf("%s: last push = %+v", g.join.DisplayName, last)
		}
	}
}

// ---- R4: a member on its way when the session closes still gets its way back ----

func TestBreakoutAMemberOnItsWayWhenTheSessionClosesGetsItsWayBack(t *testing.T) {
	b := newBO(t, room.Config{})
	c := b.cast()
	b.mustOpen(c.host, []string{"A"}, 0, true, map[string]int{string(c.g1.pid): 0})
	ord := b.lastMove(c.g1)
	if e := b.leave(b.main, c.g1, protocol.LeaveMoved); e != nil { // out of the main room, not in the sub-room yet
		t.Fatal(e)
	}
	b.settle()
	b.closeSession(c.host)
	sub, ok := b.h.Manager.Get(room.RoomID(ord.RoomID))
	if !ok {
		t.Fatal("the sub-room closed although a member is on its way to it")
	}
	// it arrives with the ticket it was given: the room takes it and orders it back at once
	c.g1.join.BreakoutTicket = ord.Ticket
	o := b.join(sub, c.g1)
	if o.Err != nil || o.Res.Type != "room.joined" {
		t.Fatalf("join of the sub-room after the close: %v", o)
	}
	b.where[c.g1] = sub
	b.tick()
	back := b.lastMove(c.g1)
	if !back.IsMain || back.Reason != protocol.BreakoutMoveClosed || back.Ticket == "" || back.Ticket == ord.Ticket || back.RoomID != "room-a" {
		t.Fatalf("order back = %+v", back)
	}
	// the way back works, and the sub-room closes behind it
	b.mustFollow(c.g1, back)
	b.tick()
	if n := len(b.children()); n != 0 {
		t.Fatalf("%d sub-hubs left", n)
	}
	// a ticket that was used, of a member that left the family, is not kept: nothing is waited for
	b2 := newBO(t, room.Config{})
	c2 := b2.cast()
	b2.mustOpen(c2.host, []string{"A"}, 0, true, map[string]int{string(c2.g1.pid): 0})
	b2.mustFollow(c2.g1, b2.lastMove(c2.g1))
	if e := b2.leave(b2.where[c2.g1], c2.g1, protocol.LeaveLeft); e != nil {
		t.Fatal(e)
	}
	b2.settle()
	b2.closeSession(c2.host)
	if n := len(b2.children()); n != 0 {
		t.Fatalf("%d sub-hubs kept for a member that had arrived and left", n)
	}
}

// ---- R5: the family counts for max_participants; the manager lists go when the snapshot would not fit ----

func TestBreakoutTheFamilyCountsForTheMaximumOfParticipants(t *testing.T) {
	b := newBO(t, room.Config{}, func(e *jtEnv, _ *room.Deps) { e.limits.MaxParticipants = 4 })
	c := b.cast() // the room is full
	b.mustOpen(c.host, []string{"A"}, 0, true, map[string]int{string(c.g1.pid): 0, string(c.g2.pid): 0})
	b.mustFollow(c.g1, b.lastMove(c.g1))
	b.mustFollow(c.g2, b.lastMove(c.g2))
	// two are in the main room and two in the sub-room: there is no place for a fifth although the main room has only two
	boDenied(t, b.join(b.main, b.client("Fifth")), protocol.DenyFull, "")
	// a member that comes back with its ticket is not an addition, even when its old session is still counted in the sub-room (a
	// reload: the new session arrives before the grace of the old one is over)
	if o := b.do(c.g1, func(m room.MemberCmd) room.Command { return room.BreakoutReturnCmd{MemberCmd: m} }); o.Err != nil {
		t.Fatalf("return: %+v", o.Err)
	}
	b.settle()
	re := b.sameBrowser(c.g1, "G1 again")
	re.join.BreakoutTicket = b.lastMove(c.g1).Ticket
	if o := b.join(b.main, re); o.Err != nil || o.Res.Type != "room.joined" {
		t.Fatalf("the return with a ticket of a family that is full: %v", o)
	}
	boDenied(t, b.join(b.main, b.client("Sixth")), protocol.DenyFull, "") // three in the main room, two in the sub-room
}

func TestBreakoutTheManagerListsGoFirstWhenTheSnapshotDoesNotFit(t *testing.T) {
	b := newBO(t, room.Config{})
	c := b.cast()
	b.mustOpen(c.host, []string{"A"}, 0, true, nil)
	late := b.client("Late")
	late.ident = rsPresenter()
	j := b.mustJoin(b.main, late)
	if j.Breakout == nil || len(j.Breakout.MainMembers) == 0 {
		t.Fatalf("the manager view of a normal room is not there: %+v", j.Breakout)
	}
	huge := *j.Breakout
	huge.MainMembers = make([]protocol.BreakoutMember, 3000) // far above any family a max_participants allows
	for i := range huge.MainMembers {
		huge.MainMembers[i] = protocol.BreakoutMember{PeerID: string(c.host.pid), DisplayName: fmt.Sprintf("%0360d", i)}
	}
	j.Breakout = &huge
	var frame []byte
	var err error
	run(t, b.main, func(a room.HubAccess) { frame, err = a.BreakoutEncodeJoined(j) })
	if err != nil || len(frame) > protocol.OutboundEnvelopeMaxBytes {
		t.Fatalf("encodeJoined: %d bytes, err %v: a join must not fail because of a manager list", len(frame), err)
	}
	got := jtDecodeJoined(t, frame)
	if got.Breakout == nil || !got.Breakout.Active || len(got.Breakout.MainMembers) != 0 || len(got.Breakout.Rooms) != 0 {
		t.Fatalf("breakout view after the fallback = %+v", got.Breakout)
	}
}

// ---- R6: what the mutations of the review left alive ----

// registerChild refuses to create a sub-room while the manager closes (M19): a breakout.open that was already in the queue of
// the hub when the shutdown began is answered server.shutting_down and leaves no sub-hub behind.
func TestBreakoutOpenThatReachesTheHubAfterTheShutdownBeganIsRefused(t *testing.T) {
	b := newBO(t, room.Config{})
	c := b.cast()
	release := boBlock(t, b.main)
	_, ch := b.rlStart(b.main, c.host, true, func(m room.MemberCmd) room.Command {
		return room.BreakoutOpenCmd{MemberCmd: m, Rooms: []string{"A"}, AllowReturn: true}
	})
	res := make(chan error, 1)
	go func() { res <- b.h.Manager.Shutdown(bg(), "bye") }()
	deadline := time.Now().Add(5 * time.Second)
	for { // the manager is closing as soon as it refuses new rooms
		_, _, err := b.h.Manager.GetOrCreate(bg(), "probe-room", true, room.CreateOptions{})
		if err != nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the manager never began to close")
		}
		time.Sleep(time.Millisecond)
	}
	release()
	ctx, cancel := ctxTimeout(5 * time.Second)
	defer cancel()
	rep, err := room.Await(ctx, b.main, ch)
	if err != nil || rep.Err == nil || rep.Err.Code != protocol.CodeServerShuttingDown {
		t.Fatalf("answer of the open = %+v %v, want server.shutting_down", rep, err)
	}
	for end := time.Now().Add(5 * time.Second); ; { // the flush of the shutdown runs on the clock of the hub
		select {
		case err := <-res:
			if err != nil {
				t.Fatalf("shutdown: %v", err)
			}
		default:
			if time.Now().After(end) {
				t.Fatal("the shutdown did not end")
			}
			b.h.Clock.Advance(time.Second)
			runtime.Gosched()
			continue
		}
		break
	}
	if n := room.RoomCount(b.h.Manager); n != 0 {
		t.Fatalf("%d hubs after the shutdown", n)
	}
}

// A sub-hub that is rebuilt while its seed says it reported nobody is restored under the lock of the manager: it must not talk to
// the manager there (M32). Its parent hears from it after the restore.
func TestBreakoutASubRoomRebuiltWithAStaleReportDoesNotCallTheManagerUnderItsLock(t *testing.T) {
	b := newBO(t, room.Config{PanicLimit: 1})
	c := b.cast()
	b.mustOpen(c.host, []string{"A"}, 0, true, map[string]int{string(c.g1.pid): 0})
	b.mustFollow(c.g1, b.lastMove(c.g1))
	sub := b.where[c.g1]
	run(t, sub, func(a room.HubAccess) { a.BreakoutForgetReport() })
	nh := boRebuild(t, b, sub.ID()) // fails after 5 s if the manager lock is taken twice
	b.where[c.g1] = nh
	b.settle()
	var n int
	run(t, b.main, func(a room.HubAccess) { n = a.BreakoutChildMembers() })
	if n != 1 {
		t.Fatalf("the parent counts %d members in the sub-rooms, want 1", n)
	}
	if o := b.do(c.g1, func(m room.MemberCmd) room.Command { return room.BreakoutReturnCmd{MemberCmd: m} }); o.Err != nil {
		t.Fatalf("return from the rebuilt sub-room: %+v", o.Err)
	}
}

// R12 for real: both queues are full of work that makes each hub send to the other, then both are released at once. Nobody waits
// for anybody, and what was sent arrives once and in order.
func TestBreakoutBothQueuesFullOfWorkForTheOtherHubThenReleased(t *testing.T) {
	b := newBO(t, room.Config{HubQueue: 8})
	c := b.cast()
	b.mustOpen(c.host, []string{"A"}, 0, true, map[string]int{string(c.g1.pid): 0, string(c.g2.pid): 0})
	b.mustFollow(c.g1, b.lastMove(c.g1))
	b.mustFollow(c.g2, b.lastMove(c.g2))
	sub := b.where[c.g1]
	relP, relC := boBlock(t, b.main), boBlock(t, sub)
	zero := 0
	const messages = 6
	for i := range messages { // the parent has to tell the child six times
		b.rlStart(b.main, c.host, true, func(m room.MemberCmd) room.Command {
			return room.BreakoutBroadcastCmd{MemberCmd: m, Message: fmt.Sprintf("m%d", i), RoomIndex: &zero}
		})
	}
	// the child has to tell the parent that a member left and another came
	leave := room.NewReply[struct{}]()
	if err := sub.Submit(bg(), room.LeaveCmd{Session: c.g2.sid, Reason: protocol.LeaveLeft, Reply: leave}); err != nil {
		t.Fatal(err)
	}
	x := b.client("X")
	b.subTicket(sub, x)
	jcmd, jch := x.cmd("01892222-0000-7000-8000-000000009999")
	if err := sub.Submit(bg(), jcmd); err != nil {
		t.Fatal(err)
	}
	boFill(t, b.main)
	boFill(t, sub)
	relC()
	relP()
	done := make(chan struct{})
	go func() {
		defer close(done)
		for range 100 {
			b.h.Clock.Advance(room.BreakoutTimings.RetryFast)
			roomtest.Sync(t, sub)
			roomtest.Sync(t, b.main)
			var n int
			run(t, b.main, func(a room.HubAccess) { n = a.BreakoutChildMembers() })
			if n == 2 && len(jtOfType(t, c.g1.conn, "breakout.message")) == messages {
				return
			}
		}
	}()
	select {
	case <-done:
	case <-time.After(20 * time.Second):
		t.Fatal("the hubs wait for each other")
	}
	if rep := <-jch; rep.Err != nil || rep.Value.Type != "room.joined" {
		t.Fatalf("join of X: %+v", rep)
	}
	got := jtOfType(t, c.g1.conn, "breakout.message")
	if len(got) != messages {
		t.Fatalf("g1 got %d messages, want %d", len(got), messages)
	}
	for i, env := range got {
		if m := jtDecode[protocol.BreakoutMessage](t, env.Payload).Message; m != fmt.Sprintf("m%d", i) {
			t.Fatalf("message %d is %q: out of order or repeated", i, m)
		}
	}
	var n int
	run(t, b.main, func(a room.HubAccess) { n = a.BreakoutChildMembers() })
	if n != 2 {
		t.Fatalf("the parent counts %d members in the sub-room, want g1 and X", n)
	}
}

// A room that is gone is not a room of the session (M31): breakout.move, join and broadcast name it room_not_found.
func TestBreakoutARoomThatIsGoneIsNotAvailable(t *testing.T) {
	b := newBO(t, room.Config{})
	c := b.cast()
	b.mustOpen(c.host, []string{"A", "B"}, 0, true, nil)
	run(t, b.main, func(a room.HubAccess) { a.BreakoutMarkGone(0) })
	zero := 0
	for name, build := range map[string]func(room.MemberCmd) room.Command{
		"move": func(m room.MemberCmd) room.Command {
			return room.BreakoutMoveCmd{MemberCmd: m, Target: c.g1.pid, RoomIndex: 0}
		},
		"join": func(m room.MemberCmd) room.Command { return room.BreakoutJoinCmd{MemberCmd: m, RoomIndex: 0} },
		"broadcast": func(m room.MemberCmd) room.Command {
			return room.BreakoutBroadcastCmd{MemberCmd: m, Message: "x", RoomIndex: &zero}
		},
	} {
		t.Run(name, func(t *testing.T) { boCode(t, b.do(c.host, build), protocol.CodeBreakoutRoomNotFound) })
	}
}

// A ticket of another session does not open a room of this one, whatever else it says right (M28).
func TestBreakoutATicketOfAnotherSessionDoesNotOpenTheRoom(t *testing.T) {
	b := newBO(t, room.Config{})
	c := b.cast()
	b.mustOpen(c.host, []string{"A"}, 0, true, nil)
	sub := b.children()[0]
	x := b.client("X")
	tok, _, err := b.tokens.IssueBreakoutTicket(auth.BreakoutClaims{Room: string(sub.ID()), Main: "room-a", SessionID: "another-session", UUID: x.uuid})
	if err != nil {
		t.Fatal(err)
	}
	x.join.BreakoutTicket = tok
	boDenied(t, b.join(sub, x), protocol.DenyUnauthorized, "breakout_ticket")
}

// ---- R7: the hold of a restored hub ends even when the first act fails ----

type boPanicTurn struct{ armed atomic.Bool }

func (*boPanicTurn) Issue(room.PeerID, time.Time) ([]protocol.ICEServer, time.Time) {
	return nil, time.Time{}
}

func (p *boPanicTurn) ICE(room.PeerID, time.Time) protocol.ICEConfig {
	if p.armed.Load() {
		panic("turn issuer exploded")
	}
	return protocol.ICEConfig{}
}

func TestBreakoutAPanicInTheSnapshotOfARebuiltHubDoesNotLeaveItOnHold(t *testing.T) {
	turn := &boPanicTurn{}
	b := newBO(t, room.Config{PanicLimit: 2}, func(_ *jtEnv, d *room.Deps) { d.Turn = turn })
	c := b.cast()
	b.mustOpen(c.host, []string{"A"}, 0, true, map[string]int{string(c.g1.pid): 0})
	b.mustFollow(c.g1, b.lastMove(c.g1))
	old := b.hubNamed("room-a")
	turn.armed.Store(true) // the room.joined of the first member of the successor panics
	for range 2 {
		cmd, reply := room.ExecCmd(func(room.HubAccess) { panic("boom") })
		if err := old.Submit(bg(), cmd); err != nil {
			t.Fatal(err)
		}
		if _, err := room.Await(bg(), old, reply); err != nil {
			t.Fatal(err)
		}
	}
	select {
	case <-old.Done():
	case <-time.After(5 * time.Second):
		t.Fatal("the hub was not rebuilt")
	}
	nh := b.hubNamed("room-a")
	roomtest.Sync(t, nh)
	turn.armed.Store(false)
	for _, who := range []*jtClient{c.host, c.pres, c.g2} {
		b.where[who] = nh
	}
	b.main = nh
	var hold bool
	run(t, nh, func(a room.HubAccess) { hold = a.BreakoutHold() })
	if hold {
		t.Fatal("the restored hub is still on hold: nothing is sent to its sub-rooms")
	}
	zero := 0
	if r := boResult[protocol.BreakoutBroadcastResult](t, b.do(c.host, func(m room.MemberCmd) room.Command {
		return room.BreakoutBroadcastCmd{MemberCmd: m, Message: "after", RoomIndex: &zero}
	})); r.Delivered != 1 {
		t.Fatalf("delivered = %d", r.Delivered)
	}
	b.settle()
	if len(jtOfType(t, c.g1.conn, "breakout.message")) != 1 {
		t.Fatal("the sub-room never got the message of the rebuilt parent")
	}
}

// ---- the sub-rooms that the time limit of the main room closes ----

func TestBreakoutSubRoomsClosedByTheTimeLimitCloseAsTimeLimit(t *testing.T) {
	b := newBO(t, room.Config{})
	host := b.client("Host")
	host.join.DurationSec = 120
	b.h.Clock.Advance(time.Second)
	b.mustJoin(b.main, host)
	b.where[host] = b.main
	endsAt := b.h.Clock.Now().Add(2 * time.Minute)
	g1 := b.add("G1", rsAnon)
	b.mustOpen(host, []string{"A"}, 0, true, map[string]int{string(g1.pid): 0})
	b.mustFollow(g1, b.lastMove(g1))
	sub := b.where[g1]
	b.h.Clock.Advance(endsAt.Sub(b.h.Clock.Now()))
	b.settle()
	b.h.Clock.Advance(15 * time.Second)
	b.settle()
	waitDone(t, sub)
	var reasons []string
	for end := time.Now().Add(5 * time.Second); len(reasons) == 0 && time.Now().Before(end); time.Sleep(time.Millisecond) { // the events reach the sink on their own goroutine
		for _, e := range b.h.Events.Events() {
			if rc, ok := e.(room.RoomClosed); ok && rc.Room() == sub.ID() {
				reasons = append(reasons, rc.Reason)
			}
		}
	}
	if len(reasons) != 1 || reasons[0] != room.CloseReasonTimeLimit {
		t.Fatalf("RoomClosed reasons of the sub-room = %v, want [%s]", reasons, room.CloseReasonTimeLimit)
	}
}

// ---- the captions of the main room while the presenters are in the sub-rooms ----

func TestBreakoutCaptionsOfTheMainRoomSurviveThePresentersThatMove(t *testing.T) {
	setup := func(t *testing.T) (*boEnv, boCast) {
		b := newBO(t, room.Config{})
		c := b.cast()
		o := b.do(c.host, func(m room.MemberCmd) room.Command {
			return room.CaptionStartCmd{MemberCmd: m, Request: protocol.CaptionRequestStart{Language: "en-US", Engine: protocol.CaptionEngineWebSpeech}}
		})
		if o.Err != nil {
			t.Fatalf("captions: %+v", o.Err)
		}
		// both presenter-level members go to the sub-room: nobody who can stop the captions is left in the main room
		b.mustOpen(c.host, []string{"A"}, 0, true, map[string]int{string(c.host.pid): 0, string(c.pres.pid): 0})
		b.mustFollow(c.host, b.lastMove(c.host))
		b.mustFollow(c.pres, b.lastMove(c.pres))
		return b, c
	}
	stops := func(t *testing.T, g *jtClient) int { return len(jtOfType(t, g.conn, "caption.stop")) }
	joinedCaptions := func(b *boEnv) bool {
		return b.mustJoin(b.main, b.client("Late")).Captions != nil
	}
	t.Run("they stay while the session lives", func(t *testing.T) {
		b, c := setup(t)
		if stops(t, c.g2) != 0 || !joinedCaptions(b) {
			t.Fatalf("the captions were ended by the departure of the presenters (stops %d)", stops(t, c.g2))
		}
	})
	t.Run("they end with the session when no presenter came back", func(t *testing.T) {
		b, c := setup(t)
		b.closeSession(c.host)
		b.h.Clock.Advance(room.BreakoutTimings.Window)
		b.settle()
		if stops(t, c.g2) != 1 || joinedCaptions(b) {
			t.Fatalf("stops %d: the captions stayed requested with nobody to stop them", stops(t, c.g2))
		}
	})
	t.Run("they stay when a presenter came back", func(t *testing.T) {
		b, c := setup(t)
		b.closeSession(c.host)
		b.mustFollow(c.host, b.lastMove(c.host))
		b.h.Clock.Advance(room.BreakoutTimings.Window)
		b.settle()
		if stops(t, c.g2) != 0 || !joinedCaptions(b) {
			t.Fatalf("stops %d: a presenter is back, the captions are its to stop", stops(t, c.g2))
		}
	})
}
