package room_test

import (
	"bytes"
	"errors"
	"log/slog"
	"runtime"
	"sync"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/room/roomtest"
)

// Tests of the family of hubs of a breakout session: the grace, the time limit, the full queues of R12, the watchdog, the
// rebuild, the shutdown, the ejection and what the manager shows. The names carry the Breakout prefix.

// boBlock stops the goroutine of hub until the returned function is called (a hub that is stuck in a command).
func boBlock(t *testing.T, hub room.RoomHub) (release func()) {
	t.Helper()
	gate := make(chan struct{})
	started := make(chan struct{})
	cmd, reply := room.ExecCmd(func(room.HubAccess) {
		close(started)
		<-gate
	})
	if err := hub.Submit(bg(), cmd); err != nil {
		t.Fatal(err)
	}
	<-started
	var once sync.Once
	rel := func() {
		once.Do(func() {
			close(gate)
			if _, err := room.Await(bg(), hub, reply); err != nil {
				t.Errorf("blocked command: %v", err)
			}
		})
	}
	t.Cleanup(rel)
	return rel
}

// boFill fills the queue of a hub whose goroutine is blocked, until a TrySubmit is refused.
func boFill(t *testing.T, hub room.RoomHub) {
	t.Helper()
	for range 10000 {
		if err := hub.TrySubmit(room.Sync{Reply: room.NewReply[struct{}]()}); err != nil {
			if !errors.Is(err, room.ErrHubBusy) {
				t.Fatal(err)
			}
			return
		}
	}
	t.Fatal("the queue never filled up")
}

func (b *boEnv) hubNamed(id string) room.RoomHub {
	b.t.Helper()
	h, ok := b.h.Manager.Get(room.RoomID(id))
	if !ok {
		b.t.Fatalf("no hub %s", id)
	}
	return h
}

// ---- the grace ----

func TestBreakoutMoveOrderIsBufferedForAMemberInItsGraceAndReplayedOnResume(t *testing.T) {
	b := newBO(t, room.Config{})
	c := b.cast()
	b.mustOpen(c.host, []string{"A"}, 0, true, nil)
	sink, rep := b.grLose(b.main, c.g1)
	if rep.Err != nil {
		t.Fatalf("lost: %+v", rep.Err)
	}
	o := b.do(c.host, func(m room.MemberCmd) room.Command {
		return room.BreakoutMoveCmd{MemberCmd: m, Target: c.g1.pid, RoomIndex: 0}
	})
	if r := boResult[protocol.BreakoutMoveResult](t, o); !r.Moved {
		t.Fatal("not moved")
	}
	if n, _ := sink.Buffered(); n != 1 {
		t.Fatalf("the grace buffer holds %d frames, want the order", n)
	}
	nc := roomtest.NewFakeConn("conn-g1-2")
	if rep := b.grResume(b.main, c.g1, nc); rep.Err != nil {
		t.Fatalf("resume: %+v", rep.Err)
	}
	got := grTypes(t, nc, 0)
	if len(got) != 2 || got[0] != "room.joined" || got[1] != "breakout.move" {
		t.Fatalf("frames after the resume = %v", got)
	}
}

func TestBreakoutMoveOrderOfAMemberInGraceInASubRoomGoesThroughItsHub(t *testing.T) {
	b := newBO(t, room.Config{})
	c := b.cast()
	b.mustOpen(c.host, []string{"A"}, 0, true, map[string]int{string(c.g1.pid): 0})
	b.mustFollow(c.g1, b.lastMove(c.g1))
	sub := b.where[c.g1]
	sink, _ := b.grLose(sub, c.g1)
	if o := b.do(c.host, func(m room.MemberCmd) room.Command { return room.BreakoutCloseCmd{MemberCmd: m} }); o.Err != nil {
		t.Fatal(o.Err)
	}
	b.settle()
	if n, _ := sink.Buffered(); n != 1 {
		t.Fatalf("the sub-hub buffered %d frames, want the order back to the main room", n)
	}
	nc := roomtest.NewFakeConn("conn-g1-3")
	if rep := b.grResume(sub, c.g1, nc); rep.Err != nil {
		t.Fatal(rep.Err)
	}
	got := grTypes(t, nc, 0)
	if len(got) != 2 || got[1] != "breakout.move" {
		t.Fatalf("frames = %v", got)
	}
}

// ---- the time limit of the main room reaches the family ----

func TestBreakoutTimeLimitReachesTheSubRooms(t *testing.T) {
	b := newBO(t, room.Config{})
	host := b.client("Host")
	host.join.DurationSec = 120
	b.h.Clock.Advance(time.Second)
	b.mustJoin(b.main, host)
	b.where[host] = b.main
	endsAt := b.h.Clock.Now().Add(2 * time.Minute)
	g1, g2 := b.add("G1", rsAnon), b.add("G2", rsAnon)
	b.mustOpen(host, []string{"A"}, 0, true, map[string]int{string(g1.pid): 0, string(g2.pid): 0})
	j := b.mustFollow(g1, b.lastMove(g1))
	if j.Room.TimeLimit == nil || j.Room.TimeLimit.DurationMs != 120000 || j.Room.TimeLimit.Reached {
		t.Fatalf("a sub-room reports the limit of its main room: %+v", j.Room.TimeLimit)
	}
	sub := b.where[g1]
	// the limit is reached: the members of the sub-room are told as well, and nobody joins the sub-room any more
	b.h.Clock.Advance(endsAt.Sub(b.h.Clock.Now()))
	b.settle()
	ended := jtOfType(t, g1.conn, "room.timelimit.ended")
	if len(ended) != 1 || jtDecode[protocol.TimeLimitEnded](t, ended[0].Payload).GraceMs != 15000 {
		t.Fatalf("the sub-room member got %d ended frames", len(ended))
	}
	if e := b.leave(b.main, g2, protocol.LeaveMoved); e != nil { // g2 was ordered to the sub-room and arrives late, with its ticket
		t.Fatal(e)
	}
	g2.join.BreakoutTicket = b.lastMove(g2).Ticket
	o := b.join(sub, g2)
	if o.Res.Type != "room.denied" || o.Res.Denied.Reason != protocol.DenyTimeLimitReached {
		t.Fatalf("a join of a sub-room after the limit: %+v", o)
	}
	// at the end of the grace the family is closed with 4006 and the session is gone
	b.h.Clock.Advance(15 * time.Second)
	b.settle()
	waitDone(t, sub)
	if !hasClose(g1.conn, protocol.CloseRoomClosed) || !hasClose(host.conn, protocol.CloseRoomClosed) {
		t.Fatalf("closes: sub-room member %+v, main member %+v", g1.conn.Closes(), host.conn.Closes())
	}
	if n := len(b.children()); n != 0 {
		t.Fatalf("%d sub-hubs after the end of the limit", n)
	}
}

// ---- R12: no hub waits for another ----

func TestBreakoutAFullQueueOfTheChildNeverStopsTheParent(t *testing.T) {
	b := newBO(t, room.Config{HubQueue: 8})
	c := b.cast()
	b.mustOpen(c.host, []string{"A"}, 0, true, map[string]int{string(c.g1.pid): 0})
	b.mustFollow(c.g1, b.lastMove(c.g1))
	sub := b.where[c.g1]
	g1 := rlMark(c.g1)[0]
	release := boBlock(t, sub)
	boFill(t, sub)

	// the parent answers its members at once, whatever it has to send to the child
	move := b.do(c.host, func(m room.MemberCmd) room.Command {
		return room.BreakoutMoveCmd{MemberCmd: m, Target: c.g1.pid, RoomIndex: -1}
	})
	if r := boResult[protocol.BreakoutMoveResult](t, move); !r.Moved {
		t.Fatal("not moved")
	}
	zero := 0
	if r := boResult[protocol.BreakoutBroadcastResult](t, b.do(c.host, func(m room.MemberCmd) room.Command {
		return room.BreakoutBroadcastCmd{MemberCmd: m, Message: "hello", RoomIndex: &zero}
	})); r.Delivered != 1 {
		t.Fatalf("delivered = %d", r.Delivered)
	}
	roomtest.Sync(t, b.main) // the parent is alive
	// the manager reports the stuck child as busy and still knows it is a breakout room
	sum, err := b.h.Manager.Snapshot(bg())
	if err != nil {
		t.Fatal(err)
	}
	var found bool
	for _, s := range sum {
		if s.ID == sub.ID() {
			found = true
			if !s.Busy || !s.Breakout {
				t.Fatalf("summary = %+v", s)
			}
		}
	}
	if !found {
		t.Fatal("the sub-room is not in the snapshot")
	}
	// the retries keep going on the clock of the parent (50 ms five times, then every second) without a goroutine
	for range 3 {
		b.h.Clock.Advance(room.BreakoutTimings.RetryFast)
		roomtest.Sync(t, b.main)
	}
	if got := len(rlSince(t, c.g1, g1)); got != 0 {
		t.Fatalf("the child delivered %d frames while it was stuck", got)
	}
	release()
	for range 20 { // the next retry of the parent finds room
		b.h.Clock.Advance(room.BreakoutTimings.RetryFast)
		roomtest.Sync(t, b.main)
		roomtest.Sync(t, sub)
		if len(jtOfType(t, c.g1.conn, "breakout.message")) > 0 {
			break
		}
	}
	// FIFO per destination: the order first, then the message
	types := jtTypes(t, c.g1.conn)[g1:]
	var seq []string
	for _, ty := range types {
		if ty == "breakout.move" || ty == "breakout.message" {
			seq = append(seq, ty)
		}
	}
	if len(seq) != 2 || seq[0] != "breakout.move" || seq[1] != "breakout.message" {
		t.Fatalf("what the child delivered, in order: %v (all: %v)", seq, types)
	}
}

func TestBreakoutAFullQueueOfTheParentNeverStopsTheChild(t *testing.T) {
	b := newBO(t, room.Config{HubQueue: 8})
	c := b.cast()
	b.mustOpen(c.host, []string{"A"}, 0, true, map[string]int{string(c.g1.pid): 0})
	b.mustFollow(c.g1, b.lastMove(c.g1))
	sub := b.where[c.g1]
	release := boBlock(t, b.main)
	boFill(t, b.main)

	// a request that only the parent can decide is refused at once, never waited for
	done := make(chan rlOut, 1)
	go func() {
		done <- b.rlSubmit(sub, c.g1, func(m room.MemberCmd) room.Command { return room.BreakoutHelpCmd{MemberCmd: m} })
	}()
	select {
	case o := <-done:
		boCode(t, o, protocol.CodeServerBusy)
	case <-time.After(5 * time.Second):
		t.Fatal("the child waited for a parent whose queue is full")
	}
	// the child serves its own members and reports the change when the parent has room
	x := b.client("X")
	b.subTicket(sub, x)
	b.mustJoin(sub, x)
	b.where[x] = sub
	roomtest.Sync(t, sub)
	for range 3 {
		b.h.Clock.Advance(room.BreakoutTimings.RetryFast)
		roomtest.Sync(t, sub)
	}
	release()
	for range 20 {
		b.h.Clock.Advance(room.BreakoutTimings.RetryFast)
		roomtest.Sync(t, sub)
		roomtest.Sync(t, b.main)
		var n int
		run(t, b.main, func(a room.HubAccess) { n = a.BreakoutChildMembers() })
		if n == 2 {
			return
		}
	}
	t.Fatal("the parent never learned about the member that joined the child while its queue was full")
}

func TestBreakoutAForwardedRequestThatNobodyAnswersEndsAsBusy(t *testing.T) {
	b := newBO(t, room.Config{})
	c := b.cast()
	b.mustOpen(c.host, []string{"A"}, 0, true, map[string]int{string(c.g1.pid): 0})
	b.mustFollow(c.g1, b.lastMove(c.g1))
	sub := b.where[c.g1]
	release := boBlock(t, b.main) // takes the forward, never answers
	id, ch := b.rlStart(sub, c.g1, true, func(m room.MemberCmd) room.Command { return room.BreakoutHelpCmd{MemberCmd: m} })
	_ = id
	roomtest.Sync(t, sub) // the forward is out and the answer deferred
	b.h.Clock.Advance(room.BreakoutTimings.Forward - time.Millisecond)
	roomtest.Sync(t, sub)
	select {
	case <-ch:
		t.Fatal("answered before the watchdog")
	default:
	}
	b.h.Clock.Advance(time.Millisecond)
	roomtest.Sync(t, sub)
	ctx, cancel := ctxTimeout(5 * time.Second)
	defer cancel()
	rep, err := room.Await(ctx, sub, ch)
	if err != nil || rep.Err == nil || rep.Err.Code != protocol.CodeServerBusy {
		t.Fatalf("answer = %+v %v", rep, err)
	}
	release()
	roomtest.Sync(t, b.main)
	roomtest.Sync(t, sub)
	// the late answer of the parent changes nothing visible: the request has its one answer
	select {
	case r := <-ch:
		t.Fatalf("a second answer: %+v", r)
	default:
	}
}

// ---- rebuild and shutdown ----

func boRebuild(t *testing.T, b *boEnv, id room.RoomID) room.RoomHub {
	t.Helper()
	old := b.hubNamed(string(id))
	cmd, reply := room.ExecCmd(func(room.HubAccess) { panic("boom") })
	if err := old.Submit(bg(), cmd); err != nil {
		t.Fatal(err)
	}
	if _, err := room.Await(bg(), old, reply); err != nil {
		t.Fatal(err)
	}
	select {
	case <-old.Done():
	case <-time.After(5 * time.Second):
		t.Fatal("the hub was not rebuilt")
	}
	nh := b.hubNamed(string(id))
	if nh == old {
		t.Fatal("the manager still holds the old hub")
	}
	roomtest.Sync(t, nh)
	return nh
}

func TestBreakoutSessionSurvivesTheRebuildOfTheMainHub(t *testing.T) {
	b := newBO(t, room.Config{PanicLimit: 1})
	c := b.cast()
	b.mustOpen(c.host, []string{"A"}, 5, true, map[string]int{string(c.g1.pid): 0})
	b.mustFollow(c.g1, b.lastMove(c.g1))
	endsAt := b.h.Clock.Now().Add(5*time.Minute - room.BreakoutTimings.Throttle)
	_ = endsAt
	nh := boRebuild(t, b, "room-a")
	b.main = nh
	for _, who := range []*jtClient{c.host, c.pres, c.g2} {
		b.where[who] = nh
	}
	b.settle()
	// the children are still there and reach the successor: a new member of the sub-room is seen by the parent
	x := b.client("X")
	b.subTicket(b.where[c.g1], x)
	b.mustJoin(b.where[c.g1], x)
	b.where[x] = b.where[c.g1]
	b.settle()
	var n int
	run(t, nh, func(a room.HubAccess) { n = a.BreakoutChildMembers() })
	if n != 2 {
		t.Fatalf("the successor sees %d members in the sub-rooms, want 2", n)
	}
	// the tickets, the help and the close work on the restored session
	if st := boResult[protocol.BreakoutState](t, b.do(c.host, func(m room.MemberCmd) room.Command { return room.BreakoutStateCmd{MemberCmd: m} })); !st.Active || len(st.Rooms) != 1 {
		t.Fatalf("state = %+v", st)
	}
	// the end timer was re-armed from the absolute time
	b.h.Clock.Advance(5 * time.Minute)
	b.settle()
	if back := b.lastMove(c.g1); back.Reason != protocol.BreakoutMoveTimeout || !back.IsMain {
		t.Fatalf("order after the rebuild = %+v", back)
	}
}

func TestBreakoutSubRoomReportsAgainAfterItsOwnRebuild(t *testing.T) {
	b := newBO(t, room.Config{PanicLimit: 1})
	c := b.cast()
	b.mustOpen(c.host, []string{"A"}, 0, true, map[string]int{string(c.g1.pid): 0})
	b.mustFollow(c.g1, b.lastMove(c.g1))
	sub := b.where[c.g1]
	nh := boRebuild(t, b, sub.ID())
	b.where[c.g1] = nh
	b.settle()
	// still a member of the sub-room, still counted by the parent, and the room still takes the members of the session
	if !b.h.Manager.IsMember(nh.ID(), c.g1.sid) || b.h.Manager.MemberCount("room-a") != 4 {
		t.Fatal("the member or the count was lost")
	}
	ord := b.lastMove(c.g1)
	if o := b.do(c.g1, func(m room.MemberCmd) room.Command { return room.BreakoutReturnCmd{MemberCmd: m} }); o.Err != nil {
		t.Fatalf("return from the rebuilt sub-room: %+v", o.Err)
	}
	if b.lastMove(c.g1).Ticket == ord.Ticket {
		t.Fatal("no new order")
	}
}

func TestBreakoutShutdownReachesTheSubRooms(t *testing.T) {
	b := newBO(t, room.Config{})
	c := b.cast()
	b.mustOpen(c.host, []string{"A", "B"}, 0, true, map[string]int{string(c.g1.pid): 0, string(c.g2.pid): 1})
	b.mustFollow(c.g1, b.lastMove(c.g1))
	b.mustFollow(c.g2, b.lastMove(c.g2))
	res := make(chan error, 1)
	go func() { res <- b.h.Manager.Shutdown(bg(), "bye") }()
	for {
		select {
		case err := <-res:
			if err != nil {
				t.Fatalf("shutdown: %v", err)
			}
			if n := room.RoomCount(b.h.Manager); n != 0 {
				t.Fatalf("%d hubs left", n)
			}
			for _, g := range []*jtClient{c.g1, c.g2, c.host} {
				if len(jtOfType(t, g.conn, "session.shutdown")) != 1 || !hasClose(g.conn, protocol.CloseServerShutdown) {
					t.Fatalf("%s: frames %v closes %+v", g.join.DisplayName, jtTypes(t, g.conn), g.conn.Closes())
				}
			}
			return
		default:
			b.h.Clock.Advance(time.Second)
			runtime.Gosched()
		}
	}
}

// ---- eject, the reaper, the manager ----

func TestBreakoutEjectAllReachesTheSubRoomsAndRevokesTheirTickets(t *testing.T) {
	b := newBO(t, room.Config{})
	c := b.cast()
	b.mustOpen(c.host, []string{"A"}, 0, true, map[string]int{string(c.g1.pid): 0})
	ord := b.lastMove(c.g1)
	b.mustFollow(c.g1, ord)
	sub := b.where[c.g1]
	o := b.do(c.host, func(m room.MemberCmd) room.Command { return room.EjectAllCmd{MemberCmd: m, Reason: "end"} })
	if o.Err != nil {
		t.Fatalf("eject: %+v", o.Err)
	}
	b.settle()
	kicked := jtOfType(t, c.g1.conn, "session.kicked")
	if len(kicked) != 1 || jtDecode[protocol.SessionKicked](t, kicked[0].Payload).Kind != protocol.KickKindEjectAll || !hasClose(c.g1.conn, protocol.CloseKicked) {
		t.Fatalf("the member of the sub-room was not ejected: %v %+v", jtTypes(t, c.g1.conn), c.g1.conn.Closes())
	}
	again := b.client("Again")
	again.uuid, again.join.ClientUUID = c.g1.uuid, c.g1.uuid
	again.join.BreakoutTicket = ord.Ticket
	if out := b.join(sub, again); out.Res.Type != "room.denied" {
		t.Fatalf("an ejected client came back through its ticket: %+v", out)
	}
}

func TestBreakoutSubRoomsAreNotReapedWhileTheSessionLives(t *testing.T) {
	b := newBO(t, room.Config{IdleTTL: time.Minute})
	c := b.cast()
	b.mustOpen(c.host, []string{"A", "B"}, 0, true, nil)
	before := room.RoomCount(b.h.Manager)
	b.h.Clock.Advance(20 * time.Minute)
	room.ReapNow(b.h.Manager)
	b.settle()
	if got := room.RoomCount(b.h.Manager); got != before || before != 3 {
		t.Fatalf("hubs = %d, want %d (the main room and its 2 sub-rooms)", got, before)
	}
}

func TestBreakoutMainRoomWithAllMembersInSubRoomsIsActive(t *testing.T) {
	b := newBO(t, room.Config{})
	c := b.cast()
	b.mustOpen(c.host, []string{"A"}, 0, true, map[string]int{
		string(c.host.pid): 0, string(c.pres.pid): 0, string(c.g1.pid): 0, string(c.g2.pid): 0,
	})
	for _, who := range []*jtClient{c.host, c.pres, c.g1, c.g2} {
		b.mustFollow(who, b.lastMove(who))
	}
	if n := b.h.Manager.MemberCount("room-a"); n != 4 {
		t.Fatalf("MemberCount of the main room = %d, want its 4 members in the sub-room", n)
	}
	sum, err := b.h.Manager.Snapshot(bg())
	if err != nil {
		t.Fatal(err)
	}
	var main, sub *room.RoomSummary
	for i := range sum {
		if sum[i].Breakout {
			sub = &sum[i]
		} else {
			main = &sum[i]
		}
	}
	if main == nil || sub == nil || main.Members != 0 || sub.Members != 4 || main.Children != 1 {
		t.Fatalf("summaries = %+v %+v", main, sub)
	}
}

// ---- secrets ----

type boLogBuf struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *boLogBuf) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *boLogBuf) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

func TestBreakoutTicketsAndClientUuidsNeverReachTheLog(t *testing.T) {
	var logs boLogBuf
	b := newBO(t, room.Config{}, func(_ *jtEnv, d *room.Deps) {
		d.Logger = slog.New(slog.NewTextHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
	})
	c := b.cast()
	b.mustOpen(c.host, []string{"A"}, 0, true, map[string]int{string(c.g1.pid): 0})
	ord := b.lastMove(c.g1)
	b.mustFollow(c.g1, ord)
	b.mustFollowBack(t, c.g1)
	back := b.lastMove(c.g1)
	out := logs.String()
	for what, secret := range map[string]string{"ticket": ord.Ticket, "main ticket": back.Ticket, "clientUuid": c.g1.uuid} {
		if secret != "" && bytes.Contains([]byte(out), []byte(secret)) {
			t.Fatalf("the %s is in the log:\n%s", what, out)
		}
	}
}

// ---- the parent trusts the order of the reports, and a saved role is restored by the join ----

func TestBreakoutAStaleReportOfASubRoomIsIgnored(t *testing.T) {
	b := newBO(t, room.Config{})
	c := b.cast()
	b.mustOpen(c.host, []string{"A"}, 0, true, map[string]int{string(c.g1.pid): 0})
	b.mustFollow(c.g1, b.lastMove(c.g1))
	sub := b.where[c.g1]
	count := func() (n int) { run(t, b.main, func(a room.HubAccess) { n = a.BreakoutChildMembers() }); return }
	if count() != 1 {
		t.Fatalf("members in the sub-room = %d", count())
	}
	submit := func(cmd room.Command) {
		t.Helper()
		if err := b.main.Submit(bg(), cmd); err != nil {
			t.Fatal(err)
		}
		roomtest.Sync(t, b.main)
	}
	submit(room.BreakoutReportCmd(sub.ID(), 1)) // older than what the sub-room reported: it is the past, not the state
	if count() != 1 {
		t.Fatal("an out-of-date report replaced the state")
	}
	submit(room.BreakoutReportCmd(sub.ID(), 1<<40)) // newer: it wins
	if count() != 0 {
		t.Fatal("a newer report was not applied")
	}
}

func TestBreakoutTheSavedRoleOfAReturningMemberIsRestoredWhateverTheTicketSays(t *testing.T) {
	b := newBO(t, room.Config{})
	c := b.cast()
	b.mustOpen(c.host, []string{"A"}, 0, true, nil)
	mint := func(who *jtClient) {
		t.Helper()
		// a ticket of the session of the main room that says "guest", registered by the parent as on minting
		tok, cl, err := b.tokens.IssueBreakoutTicket(auth.BreakoutClaims{Room: "room-a", Main: "room-a", SessionID: b.sid(), UUID: who.uuid, Presenter: false})
		if err != nil {
			t.Fatal(err)
		}
		run(t, b.main, func(a room.HubAccess) { a.BreakoutAllowMainTicket(cl) })
		who.join.BreakoutTicket = tok
	}
	saved, plain := b.client("Saved"), b.client("Plain")
	run(t, b.main, func(a room.HubAccess) { a.BreakoutSaveRole(saved.uuid, protocol.RolePresenter) })
	mint(saved)
	mint(plain)
	if j := b.mustJoin(b.main, saved); j.Self.Role != protocol.RolePresenter {
		t.Fatalf("a member with a saved role came back as %s", j.Self.Role)
	}
	if j := b.mustJoin(b.main, plain); j.Self.Role != protocol.RoleGuest {
		t.Fatalf("a member without one came back as %s", j.Self.Role)
	}
	var n int
	run(t, b.main, func(a room.HubAccess) { n = a.BreakoutSavedRoles() })
	if n != 0 {
		t.Fatalf("the saved role was not spent: %d", n)
	}
}

func (b *boEnv) sid() string {
	b.t.Helper()
	var sid string
	run(b.t, b.main, func(a room.HubAccess) { sid = a.BreakoutSessionID() })
	return sid
}

func TestBreakoutSubRoomRebuiltBeforeAnyMemberKeepsItsLinkToTheSession(t *testing.T) {
	b := newBO(t, room.Config{PanicLimit: 1})
	c := b.cast()
	b.mustOpen(c.host, []string{"A"}, 0, true, map[string]int{string(c.g1.pid): 0})
	ord := b.lastMove(c.g1)
	nh := boRebuild(t, b, room.RoomID(ord.RoomID))
	b.settle()
	// the successor still knows its session: the ticket of the order opens it, and the member is seen by the parent
	j := b.mustFollow(c.g1, ord)
	if j.RoomID != ord.RoomID || j.Breakout == nil || !j.Breakout.Active || j.Breakout.Room == nil {
		t.Fatalf("joined = %s %+v", j.RoomID, j.Breakout)
	}
	if b.where[c.g1] != nh {
		t.Fatal("not in the successor")
	}
	var n int
	run(t, b.main, func(a room.HubAccess) { n = a.BreakoutChildMembers() })
	if n != 1 {
		t.Fatalf("the parent counts %d members in the sub-rooms", n)
	}
}
