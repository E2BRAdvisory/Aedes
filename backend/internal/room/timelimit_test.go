package room_test

import (
	"context"
	"errors"
	"fmt"
	"sync/atomic"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/room/roomtest"
)

// Tests of the room time limit (P2-T17). Helpers carry the tl prefix.

const tlRoom = room.RoomID("room-a")

type tlEnv struct {
	*jtEnv
	rm room.RoomHub // the hub of tlRoom (the embedded jtEnv has a method called hub)
}

func newTL(t *testing.T, cfg room.Config, mod ...func(*jtEnv, *room.Deps)) *tlEnv {
	t.Helper()
	e := newJT(t, cfg, mod...)
	return &tlEnv{jtEnv: e, rm: e.hub(tlRoom)}
}

var tlSeq atomic.Int64

// tlPresenter is a presenter-level identity (the presenter claim of a verified identity).
func tlPresenter() auth.ConnectIdentity {
	return jtPresenterIdentity(fmt.Sprintf("oidc:i|tl%d", tlSeq.Add(1)))
}

// tlJoin joins a new client; durationSec 0 leaves the parameter out.
func (e *tlEnv) tlJoin(name string, ident auth.ConnectIdentity, durationSec int) *jtClient {
	e.t.Helper()
	c := e.client(name)
	c.ident = ident
	c.join.DurationSec = durationSec
	e.mustJoin(e.rm, c)
	return c
}

func tlStarted(t testing.TB, c *jtClient, from int) []protocol.TimeLimitState {
	t.Helper()
	var out []protocol.TimeLimitState
	for _, env := range jtFrames(t, c.conn)[from:] {
		if env.Type == "room.timelimit.started" {
			s := jtDecode[protocol.TimeLimitState](t, env.Payload)
			if err := s.Validate(protocol.NewValidator()); err != nil {
				t.Fatalf("started does not validate: %v", err)
			}
			if err := s.CheckInvariants(protocol.NewValidator()); err != nil {
				t.Fatalf("started breaks an invariant: %v", err)
			}
			out = append(out, s)
		}
	}
	return out
}

func tlEnded(t testing.TB, c *jtClient, from int) []protocol.TimeLimitEnded {
	t.Helper()
	var out []protocol.TimeLimitEnded
	for _, env := range jtFrames(t, c.conn)[from:] {
		if env.Type == "room.timelimit.ended" {
			e := jtDecode[protocol.TimeLimitEnded](t, env.Payload)
			if err := e.CheckInvariants(protocol.NewValidator()); err != nil {
				t.Fatalf("ended breaks an invariant: %v", err)
			}
			out = append(out, e)
		}
	}
	return out
}

func tlInfo(t testing.TB, hub room.RoomHub) (info room.TimeLimitInfo) {
	t.Helper()
	run(t, hub, func(a room.HubAccess) { info = a.TimeLimit() })
	return info
}

func tlMs(d time.Duration) int64 { return d.Milliseconds() }

// tlFlush lets the clock run through whatever is left of the limit, deterministically: the hub handles what the clock
// fired (Sync), then the clock runs 15 s (the grace the first firing armed, wherever the hub met it) twice, so that a
// deadline that fires and the grace it arms are both run out whatever the order in which the hub met them. The limit
// is "closed" after it; the hub is alive. Tests that call it keep the reaper out of the way (a huge ReaperInterval).
func (e *tlEnv) tlFlush() {
	e.t.Helper()
	roomtest.Sync(e.t, e.rm)
	for range 2 {
		e.h.Clock.Advance(15 * time.Second)
		roomtest.Sync(e.t, e.rm)
	}
}

// tlNoReaper is a Config whose reaper never ticks inside a test: only ReapNow reaps.
var tlNoReaper = room.Config{ReaperInterval: 1000 * time.Hour}

// ---- the start ----

// The first presenter-level member with a durationSec starts the limit; a presenter without one does not use up the slot.
// room.timelimit.started reaches everybody, the starter included, AFTER its room.joined (and the others after the
// room.peer.joined); the starter's own snapshot was built before the start.
func TestTimeLimitStartsWithTheFirstPresenterDuration(t *testing.T) {
	e := newTL(t, room.Config{})
	a := e.tlJoin("Alice", auth.ConnectIdentity{}, 0) // first joiner: host, no duration
	b := e.tlJoin("Bob", auth.ConnectIdentity{}, 0)
	if tlInfo(t, e.rm).Active {
		t.Fatal("a limit started without a duration")
	}
	e.h.Clock.Advance(10 * time.Second)
	c := e.client("Carol")
	c.ident, c.join.DurationSec = tlPresenter(), 600
	joined := e.mustJoin(e.rm, c)
	if joined.Room.TimeLimit != nil {
		t.Fatalf("the starter's snapshot already shows the limit: %+v", joined.Room.TimeLimit)
	}
	now := e.h.Clock.Now()
	want := protocol.TimeLimitState{DurationMs: 600_000, EndsAt: now.Add(600 * time.Second).UnixMilli(), RemainingMs: 600_000}
	if ty := jtTypes(t, c.conn); len(ty) < 2 || ty[len(ty)-2] != "room.joined" || ty[len(ty)-1] != "room.timelimit.started" {
		t.Fatalf("starter frames = %v, want room.joined then room.timelimit.started", ty)
	}
	for i, cl := range []*jtClient{a, b} {
		ty := jtTypes(t, cl.conn)
		if n := len(ty); ty[n-2] != "room.peer.joined" || ty[n-1] != "room.timelimit.started" {
			t.Fatalf("member %d frames = %v, want room.peer.joined then room.timelimit.started", i, ty)
		}
	}
	for _, cl := range []*jtClient{a, b, c} {
		got := tlStarted(t, cl, 0)
		if len(got) != 1 || got[0] != want {
			t.Fatalf("%s: started = %+v, want exactly %+v", cl.join.DisplayName, got, want)
		}
	}
	if in := tlInfo(t, e.rm); !in.Active || in.Reached || in.Pending || !in.Seeded {
		t.Fatalf("state after the start = %+v", in)
	}
}

// A late joiner finds the limit in room.joined with remainingMs computed when the snapshot is sent.
func TestTimeLimitSnapshotCarriesTheRemainingTime(t *testing.T) {
	e := newTL(t, room.Config{})
	e.tlJoin("Alice", tlPresenter(), 600)
	e.h.Clock.Advance(100 * time.Second)
	j := e.mustJoin(e.rm, e.client("Bob"))
	tl := j.Room.TimeLimit
	if tl == nil || tl.DurationMs != 600_000 || tl.RemainingMs != 500_000 || tl.Reached || tl.EndsAt != roomtest.Epoch.Add(600*time.Second).UnixMilli() {
		t.Fatalf("snapshot limit = %+v", tl)
	}
}

// The first duration wins: a later presenter, with or without a duration, never changes a limit that runs, and
// the one started by the configured room.time_limit is not replaced by a presenter's durationSec either.
func TestTimeLimitFirstDurationWins(t *testing.T) {
	for _, tc := range []struct {
		name  string
		cfg   room.Config
		first int
		want  time.Duration
	}{
		{"join param", room.Config{}, 600, 600 * time.Second},
		{"configured limit", room.Config{TimeLimit: 30 * time.Minute}, 0, 30 * time.Minute},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := newTL(t, tc.cfg)
			a := e.tlJoin("Alice", tlPresenter(), tc.first)
			mark := len(a.conn.Frames())
			b := e.tlJoin("Bob", tlPresenter(), 60)
			if got := tlStarted(t, a, mark); len(got) != 0 {
				t.Fatalf("a second presenter pushed a second limit: %+v", got)
			}
			if got := tlStarted(t, b, 0); len(got) != 0 {
				t.Fatalf("a second presenter got a started push: %+v", got)
			}
			if in := tlInfo(t, e.rm); in.Duration != tc.want {
				t.Fatalf("duration = %v, want %v", in.Duration, tc.want)
			}
			j := e.mustJoin(e.rm, e.client("Carol"))
			if j.Room.TimeLimit == nil || j.Room.TimeLimit.DurationMs != tlMs(tc.want) {
				t.Fatalf("snapshot limit = %+v", j.Room.TimeLimit)
			}
		})
	}
}

// The durationSec of a guest is ignored, and so is the configured limit until a presenter joins.
func TestTimeLimitGuestDoesNotStartIt(t *testing.T) {
	e := newTL(t, room.Config{NoFirstJoinerPresenter: true, TimeLimit: 30 * time.Minute})
	g := e.tlJoin("Guest", auth.ConnectIdentity{}, 60)
	e.tlJoin("Guest2", auth.ConnectIdentity{}, 0)
	if in := tlInfo(t, e.rm); in.Active || in.Pending {
		t.Fatalf("a guest started the limit: %+v", in)
	}
	if got := tlStarted(t, g, 0); len(got) != 0 {
		t.Fatalf("started = %+v", got)
	}
	p := e.tlJoin("Presenter", tlPresenter(), 900)
	if in := tlInfo(t, e.rm); in.Duration != 900*time.Second {
		t.Fatalf("duration = %v, want the presenter's 900 s (not the guest's, not the configured one)", in.Duration)
	}
	if got := tlStarted(t, g, 0); len(got) != 1 || got[0].DurationMs != 900_000 {
		t.Fatalf("guest started = %+v", got)
	}
	_ = p
}

// A guest that joins when the room has no presenter yet cannot start the configured limit; the presenter does.
func TestTimeLimitConfiguredLimitStartsWithThePresenter(t *testing.T) {
	e := newTL(t, room.Config{NoFirstJoinerPresenter: true, TimeLimit: 30 * time.Minute})
	e.tlJoin("Guest", auth.ConnectIdentity{}, 0)
	if tlInfo(t, e.rm).Active {
		t.Fatal("a guest started the configured limit")
	}
	e.tlJoin("Presenter", tlPresenter(), 0)
	if in := tlInfo(t, e.rm); !in.Active || in.Duration != 30*time.Minute {
		t.Fatalf("state = %+v", in)
	}
}

// The duration a presenter starts: the join parameter bounded by room.max_duration, else room.time_limit, clamped to 99:59:59.
func TestTimeLimitDuration(t *testing.T) {
	const max = 359999 * time.Second
	for _, tc := range []struct {
		name string
		cfg  room.Config
		sec  int
		want time.Duration // 0: no limit
	}{
		{"nothing configured, nothing asked", room.Config{}, 0, 0},
		{"asked", room.Config{}, 600, 600 * time.Second},
		{"asked, the largest", room.Config{}, 359999, max},
		{"bounded by max_duration", room.Config{MaxDuration: time.Hour}, 7200, time.Hour},
		{"under max_duration", room.Config{MaxDuration: time.Hour}, 60, time.Minute},
		{"configured", room.Config{TimeLimit: 30 * time.Minute}, 0, 30 * time.Minute},
		{"asked wins over configured", room.Config{TimeLimit: 30 * time.Minute}, 60, time.Minute},
		{"configured is clamped", room.Config{TimeLimit: 200 * time.Hour}, 0, max},
		{"configured, tiny", room.Config{TimeLimit: time.Nanosecond}, 0, time.Millisecond},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := newTL(t, tc.cfg)
			a := e.tlJoin("Alice", tlPresenter(), tc.sec)
			in := tlInfo(t, e.rm)
			got := tlStarted(t, a, 0)
			if tc.want == 0 {
				if in.Active || len(got) != 0 {
					t.Fatalf("a limit started: %+v %+v", in, got)
				}
				return
			}
			if !in.Active || in.Duration != tc.want || len(got) != 1 || got[0].DurationMs != tlMs(tc.want) {
				t.Fatalf("state = %+v, started = %+v, want %v", in, got, tc.want)
			}
		})
	}
}

// A breakout sub-room has no limit of its own (it lives inside the limit of its main room).
func TestTimeLimitSubRoomDoesNotStartOne(t *testing.T) {
	e := newTL(t, room.Config{})
	sub := e.hub("room-a~b1-0123456789ab")
	c := e.client("Pia")
	c.ident, c.join.DurationSec = tlPresenter(), 600
	tok, cl, err := e.tokens.IssueBreakoutTicket(auth.BreakoutClaims{Room: string(sub.ID()), Main: "room-a", SessionID: "s", UUID: c.uuid})
	if err != nil {
		t.Fatal(err)
	}
	room.BreakoutAllowTicket(sub, cl)
	c.join.BreakoutTicket = tok
	j := e.mustJoin(sub, c)
	if j.Room.TimeLimit != nil || len(tlStarted(t, c, 0)) != 0 || tlInfo(t, sub).Active {
		t.Fatalf("the sub-room started a limit: %+v", j.Room.TimeLimit)
	}
}

// ---- the start follows the commit ----

type tlFailingTokens struct {
	room.TokenService
	fail *atomic.Bool
}

func (f tlFailingTokens) IssueAPIToken(c auth.APIClaims) (string, auth.APIClaims, error) {
	if f.fail.Load() {
		return "", auth.APIClaims{}, errors.New("no token")
	}
	return f.TokenService.IssueAPIToken(c)
}

// A join that fails after step 15 (the snapshot cannot be built) starts nothing and tells nobody; the decision does
// not outlive the join (another member's join does not apply it) and a retry starts the limit.
func TestTimeLimitIsNotStartedByAJoinThatFails(t *testing.T) {
	var fail atomic.Bool
	e := newTL(t, room.Config{}, func(_ *jtEnv, d *room.Deps) { d.Tokens = tlFailingTokens{TokenService: d.Tokens, fail: &fail} })
	a := e.tlJoin("Alice", auth.ConnectIdentity{}, 0)
	mark := len(a.conn.Frames())
	p := e.client("Pat")
	p.ident, p.join.DurationSec = tlPresenter(), 600
	fail.Store(true)
	if o := e.join(e.rm, p); o.Err == nil {
		t.Fatalf("the join did not fail: %v", o)
	}
	fail.Store(false)
	if in := tlInfo(t, e.rm); in.Active {
		t.Fatalf("a failed join started the limit: %+v", in)
	}
	if len(tlStarted(t, a, mark)) != 0 || len(tlStarted(t, p, 0)) != 0 {
		t.Fatal("somebody was told about a limit that did not start")
	}
	e.tlJoin("Bob", auth.ConnectIdentity{}, 0) // a join of somebody else: the stale decision must not apply
	if tlInfo(t, e.rm).Active {
		t.Fatal("the decision of a failed join was applied to another join")
	}
	e.mustJoin(e.rm, p)
	if in := tlInfo(t, e.rm); !in.Active || in.Duration != 600*time.Second {
		t.Fatalf("the retry did not start the limit: %+v", in)
	}
}

// ---- the expiry ----

// At the deadline every member gets room.timelimit.ended{graceMs:15000, disconnectAt} once; nobody is closed yet and the
// joins are denied with time_limit_reached, during the grace and after it begins, and leave no trace.
func TestTimeLimitEndedIsPushedAndJoinsAreDenied(t *testing.T) {
	e := newTL(t, room.Config{})
	a := e.tlJoin("Alice", tlPresenter(), 60)
	b := e.tlJoin("Bob", auth.ConnectIdentity{}, 0)
	mark := rlMark(a, b)
	e.h.Clock.Advance(59 * time.Second)
	roomtest.Sync(t, e.rm)
	if len(tlEnded(t, a, mark[0])) != 0 {
		t.Fatal("ended before the deadline")
	}
	e.h.Clock.Advance(time.Second)
	roomtest.Sync(t, e.rm)
	disc := e.h.Clock.Now().Add(15 * time.Second).UnixMilli()
	for i, c := range []*jtClient{a, b} {
		got := tlEnded(t, c, mark[i])
		if len(got) != 1 || got[0].GraceMs != 15000 || got[0].DisconnectAt != disc {
			t.Fatalf("%s: ended = %+v, want one with disconnectAt %d", c.join.DisplayName, got, disc)
		}
		if len(c.conn.Closes()) != 0 {
			t.Fatalf("%s closed at the deadline: %v", c.join.DisplayName, c.conn.Closes())
		}
	}
	if in := tlInfo(t, e.rm); !in.Reached || in.DisconnectAt.UnixMilli() != disc {
		t.Fatalf("state = %+v", in)
	}
	for range 2 { // the denial is not a one-off, and a denied join leaves no member
		e.h.Clock.Advance(3 * time.Second)
		c := e.client("Late")
		o := e.join(e.rm, c)
		if o.Res.Type != "room.denied" || o.Res.Denied == nil || o.Res.Denied.Reason != protocol.DenyTimeLimitReached {
			t.Fatalf("join during the grace: %v", o)
		}
		if e.h.Manager.IsMember(tlRoom, c.sid) {
			t.Fatal("a denied join became a member")
		}
	}
}

// After the grace every connection is closed with 4006 and leaves with PeerLeft{time_limit}, but the hub lives on, empty,
// with the limit reached: a join right after the close (the "rejoin" a client offers after a 4006) is denied, the room
// is not "new", and only the reaper destroys it, after room.idle_ttl, with RoomClosed{time_limit}. The room that is
// created after that under the same id is a new one, without the limit.
func TestTimeLimitClosesEveryoneAndTheEmptyRoomWaitsForTheReaper(t *testing.T) {
	e := newTL(t, room.Config{LobbyDefault: true, ReaperInterval: 1000 * time.Hour})
	a := e.tlJoin("Alice", tlPresenter(), 60) // a presenter skips the lobby
	w := e.client("Waiter")
	if o := e.join(e.rm, w); o.Res.Type != "lobby.waiting" {
		t.Fatalf("the guest did not wait: %v", o)
	}
	b := e.tlJoin("Bob", tlPresenter(), 0)
	e.h.Clock.Advance(60 * time.Second)
	roomtest.Sync(t, e.rm)
	e.h.Clock.Advance(14 * time.Second)
	roomtest.Sync(t, e.rm)
	for _, c := range []*jtClient{a, b, w} {
		if len(c.conn.Closes()) != 0 {
			t.Fatalf("%s closed before the end of the grace", c.join.DisplayName)
		}
	}
	e.h.Clock.Advance(time.Second)
	roomtest.Sync(t, e.rm)
	for _, c := range []*jtClient{a, b, w} {
		cl := c.conn.Closes()
		if len(cl) != 1 || cl[0].Code != protocol.CloseRoomClosed {
			t.Fatalf("%s closes = %v, want one 4006", c.join.DisplayName, cl)
		}
	}
	evs := e.h.Events.Wait(t, 5) // created, 2 joined, 2 left
	for _, ev := range evs {
		if x, ok := ev.(room.PeerLeft); ok && x.Reason != protocol.LeaveTimeLimit {
			t.Fatalf("PeerLeft reason = %q", x.Reason)
		}
	}
	if jtCountEvents(evs, "peer.left") != 2 || jtCountEvents(evs, "room.closed") != 0 {
		t.Fatalf("events = %v", e.h.Events.Names())
	}
	// The hub lives on, empty, expired: nobody gets in, nobody is "first", the member counts are zero.
	if e.h.Manager.MemberCount(tlRoom) != 0 {
		t.Fatal("members left in the closed room")
	}
	var fresh bool
	var host room.PeerID
	run(t, e.rm, func(h room.HubAccess) { fresh, host = h.IsFresh(), h.HostID() })
	if fresh {
		t.Fatal("an expired room is \"new\"")
	}
	if host != "" {
		t.Fatalf("the closed room still names a host: %s", host)
	}
	for range 2 {
		o := e.join(e.rm, e.client("Rejoin"))
		if o.Res.Type != "room.denied" || o.Res.Denied == nil || o.Res.Denied.Reason != protocol.DenyTimeLimitReached {
			t.Fatalf("join after the close: %v", o)
		}
		e.h.Clock.Advance(10 * time.Second)
	}
	// The reaper takes it after idle_ttl (1 min from the close), not before.
	room.ReapNow(e.h.Manager)
	if _, ok := e.h.Manager.Get(tlRoom); !ok {
		t.Fatal("the reaper closed the room before idle_ttl")
	}
	e.h.Clock.Advance(time.Minute)
	room.ReapNow(e.h.Manager)
	waitDone(t, e.rm)
	evs = e.h.Events.Wait(t, 6)
	var closed []room.RoomClosed
	for _, ev := range evs {
		if x, ok := ev.(room.RoomClosed); ok {
			closed = append(closed, x)
		}
	}
	if len(closed) != 1 || closed[0].Reason != room.CloseReasonTimeLimit {
		t.Fatalf("RoomClosed events = %+v, want one with reason time_limit", closed)
	}
	if _, ok := e.h.Manager.Get(tlRoom); ok {
		t.Fatal("the room is still in the manager")
	}
	delete(e.hubs, tlRoom)
	again := e.hub(tlRoom)
	c := e.client("Carol")
	j := e.mustJoin(again, c)
	if j.Room.TimeLimit != nil || tlInfo(t, again).Active || len(tlStarted(t, c, 0)) != 0 {
		t.Fatalf("the new room inherited the limit: %+v", j.Room.TimeLimit)
	}
}

// A room that ran out its grace and emptied is not "new" for the rest of its life, but an empty room whose limit never
// ran out is (and keeps its running limit): the control of the test above.
func TestTimeLimitFreshnessOfAnEmptyRoom(t *testing.T) {
	e := newTL(t, tlNoReaper)
	a := e.tlJoin("Alice", tlPresenter(), 60)
	if err := e.leave(e.rm, a, protocol.LeaveLeft); err != nil {
		t.Fatalf("leave: %+v", err)
	}
	var fresh bool
	run(t, e.rm, func(h room.HubAccess) { fresh = h.IsFresh() })
	if !fresh {
		t.Fatal("an emptied room with a limit that still runs is not new")
	}
	e.h.Clock.Advance(60 * time.Second)
	roomtest.Sync(t, e.rm)
	run(t, e.rm, func(h room.HubAccess) { fresh = h.IsFresh() })
	if fresh {
		t.Fatal("an empty room whose limit is reached is new")
	}
}

// A clock that jumps far beyond the deadline (and beyond the grace) still produces ONE ended, ONE close and ONE PeerLeft
// per member, whatever the order in which the hub meets the firings, and no RoomClosed (the hub is alive).
func TestTimeLimitFiresExactlyOnceWhenTheClockJumps(t *testing.T) {
	e := newTL(t, tlNoReaper)
	a := e.tlJoin("Alice", tlPresenter(), 60)
	b := e.tlJoin("Bob", auth.ConnectIdentity{}, 0)
	e.h.Clock.Advance(24 * time.Hour)
	e.tlFlush()
	e.h.Clock.Advance(time.Hour)
	roomtest.Sync(t, e.rm)
	for _, c := range []*jtClient{a, b} {
		if got := tlEnded(t, c, 0); len(got) != 1 {
			t.Fatalf("%s: %d ended frames", c.join.DisplayName, len(got))
		}
		if cl := c.conn.Closes(); len(cl) != 1 || cl[0].Code != protocol.CloseRoomClosed {
			t.Fatalf("%s closes = %v", c.join.DisplayName, cl)
		}
	}
	evs := e.h.Events.Wait(t, 5)
	if n := jtCountEvents(evs, "peer.left"); n != 2 {
		t.Fatalf("%d PeerLeft events: %v", n, e.h.Events.Names())
	}
	if n := jtCountEvents(e.h.Events.Events(), "room.closed"); n != 0 {
		t.Fatalf("%d RoomClosed events", n)
	}
}

// The grace counts from the moment the hub processes the deadline, not from the deadline: when the clock jumps far past
// it the members still get the full 15 s (disconnectAt = now + 15 s), and the close comes then, not at once.
func TestTimeLimitGraceCountsFromTheProcessingOfTheDeadline(t *testing.T) {
	e := newTL(t, tlNoReaper)
	a := e.tlJoin("Alice", tlPresenter(), 60)
	mark := len(a.conn.Frames())
	run(t, e.rm, func(room.HubAccess) { e.h.Clock.Advance(24 * time.Hour) }) // the firing is queued behind this command
	roomtest.Sync(t, e.rm)
	got := tlEnded(t, a, mark)
	want := e.h.Clock.Now().Add(15 * time.Second).UnixMilli()
	if len(got) != 1 || got[0].DisconnectAt != want {
		t.Fatalf("ended = %+v, want one with disconnectAt %d (the clock now + 15 s)", got, want)
	}
	if in := tlInfo(t, e.rm); in.EndsAt.Add(15*time.Second).UnixMilli() == want {
		t.Fatal("the test does not tell the deadline from the processing of it")
	}
	e.h.Clock.Advance(14 * time.Second)
	roomtest.Sync(t, e.rm)
	if len(a.conn.Closes()) != 0 {
		t.Fatal("closed before the 15 s of the grace")
	}
	e.h.Clock.Advance(time.Second)
	roomtest.Sync(t, e.rm)
	if cl := a.conn.Closes(); len(cl) != 1 || cl[0].Code != protocol.CloseRoomClosed {
		t.Fatalf("closes = %v", cl)
	}
}

// A join that reaches the hub while the firing of the deadline is still queued finds the limit reached: the expiry
// runs at once (the room is told first), the queued firing is stale and does not tell it again or shorten the grace.
func TestTimeLimitDeadlinePassedButFiringQueued(t *testing.T) {
	e := newTL(t, room.Config{})
	a := e.tlJoin("Alice", tlPresenter(), 60)
	mark := len(a.conn.Frames())
	var reached bool
	run(t, e.rm, func(h room.HubAccess) {
		e.h.Clock.Advance(60 * time.Second) // the firing is queued behind this command
		reached = h.TimeLimitReachedNow()
	})
	if !reached {
		t.Fatal("the deadline passed but the limit is not reached")
	}
	roomtest.Sync(t, e.rm)
	if got := tlEnded(t, a, mark); len(got) != 1 {
		t.Fatalf("%d ended frames", len(got))
	}
	if len(a.conn.Closes()) != 0 {
		t.Fatal("the queued firing ended the grace")
	}
	e.h.Clock.Advance(15 * time.Second)
	roomtest.Sync(t, e.rm)
	if got := tlEnded(t, a, mark); len(got) != 1 {
		t.Fatalf("%d ended frames after the close", len(got))
	}
	if cl := a.conn.Closes(); len(cl) != 1 || cl[0].Code != protocol.CloseRoomClosed {
		t.Fatalf("closes = %v", cl)
	}
}

// A join that is queued behind the end of the grace is not retried on a fresh room (the hub lives on): it is denied
// with time_limit_reached like every join after the limit.
func TestTimeLimitJoinQueuedBehindTheEndIsDenied(t *testing.T) {
	e := newTL(t, room.Config{})
	e.tlJoin("Alice", tlPresenter(), 60)
	release := make(chan struct{})
	first, firstReply := room.ExecCmd(func(h room.HubAccess) {
		<-release
		h.TimeLimitFire() // the deadline
		h.TimeLimitFire() // the end of the grace
	})
	c := e.client("Late")
	join, joinReply := c.cmd("01892222-0000-7000-8000-000000009999")
	if err := e.rm.Submit(bg(), first); err != nil {
		t.Fatal(err)
	}
	if err := e.rm.Submit(bg(), join); err != nil {
		t.Fatal(err)
	}
	close(release)
	ctx, cancel := context.WithTimeout(bg(), 5*time.Second)
	defer cancel()
	if _, err := room.Await(ctx, e.rm, firstReply); err != nil {
		t.Fatalf("first: %v", err)
	}
	rep, err := room.Await(ctx, e.rm, joinReply)
	if err != nil || rep.Err != nil {
		t.Fatalf("join: %+v %v", rep.Err, err)
	}
	if rep.Value.Type != "room.denied" || rep.Value.Denied == nil || rep.Value.Denied.Reason != protocol.DenyTimeLimitReached {
		t.Fatalf("join = %+v, want room.denied time_limit_reached", rep.Value)
	}
	select {
	case <-e.rm.Done():
		t.Fatal("the hub ended with the grace")
	default:
	}
}

// A room that is shutting down is left to its shutdown: a grace that ends meanwhile does not close the members with 4006.
func TestTimeLimitGraceEndingDuringAShutdownLeavesItToTheShutdown(t *testing.T) {
	e := newTL(t, room.Config{ShutdownFlush: time.Second})
	a := e.tlJoin("Alice", tlPresenter(), 60)
	e.h.Clock.Advance(60 * time.Second)
	roomtest.Sync(t, e.rm) // reached; the grace ends at +15 s
	e.h.Clock.Advance(14500 * time.Millisecond)
	roomtest.Sync(t, e.rm)
	if err := e.rm.Submit(bg(), room.ShutdownCmd{}); err != nil { // the flush ends at +15.5 s, after the grace
		t.Fatal(err)
	}
	roomtest.Sync(t, e.rm)
	e.h.Clock.Advance(500 * time.Millisecond) // the grace is due now
	roomtest.Sync(t, e.rm)
	if cl := a.conn.Closes(); len(cl) != 0 {
		t.Fatalf("the grace closed a room that was shutting down: %v", cl)
	}
	e.h.Clock.Advance(time.Second)
	waitDone(t, e.rm)
	if cl := a.conn.Closes(); len(cl) != 1 || cl[0].Code != protocol.CloseServerShutdown {
		t.Fatalf("closes = %v, want one 4010", cl)
	}
}

// A request whose answer is deferred (the lock being hashed) when the grace ends: the sender is closed meanwhile, and
// when the hash comes back the request is answered room.not_joined and nothing is applied.
func TestTimeLimitEndWhileALockIsBeingHashed(t *testing.T) {
	x := newAC(t, acOpts{cfg: room.Config{TimeLimit: time.Minute}})
	hub, host := x.acRoom("room-a")
	x.pool.HoldHash()
	_, ch := x.rlStart(hub, host, true, func(b room.MemberCmd) room.Command { return room.LockCmd{MemberCmd: b, Password: "pw"} })
	x.pool.WaitHeld()
	x.h.Clock.Advance(60 * time.Second)
	roomtest.Sync(t, hub)
	x.h.Clock.Advance(15 * time.Second)
	roomtest.Sync(t, hub)
	if cl := host.conn.Closes(); len(cl) != 1 || cl[0].Code != protocol.CloseRoomClosed {
		t.Fatalf("host closes = %v", cl)
	}
	x.pool.ReleaseHash()
	rep, err := room.Await(bg(), hub, ch)
	if err != nil {
		t.Fatalf("await: %v", err)
	}
	if rep.Err == nil || rep.Err.Code != protocol.CodeRoomNotJoined {
		t.Fatalf("answer = %+v, want room.not_joined", rep)
	}
	if locked, _, _, _ := acState(t, hub); locked {
		t.Fatal("the lock was applied to a room that had ended")
	}
}

// ---- the limit and the life of the room ----

// An empty room keeps its limit while the hub lives (nobody restarts it by leaving and coming back), and the
// reaper takes the limit with the hub: its timer is stopped and the next room of that name is new.
func TestTimeLimitStaysWhileTheRoomIsEmptyAndGoesWithTheHub(t *testing.T) {
	// The reaper's own ticker is out of the way (a huge interval): only the pass of ReapNow takes timers, and it
	// has stopped its deadline timer when it returns, so Pending counts exactly the timers the hubs hold.
	e := newTL(t, room.Config{ReaperInterval: 1000 * time.Hour})
	base := e.h.Clock.Pending() // the ticker of the reaper
	a := e.tlJoin("Alice", tlPresenter(), 600)
	if p := e.h.Clock.Pending(); p != base+1 {
		t.Fatalf("pending timers = %d, want %d (the limit)", p, base+1)
	}
	if err := e.leave(e.rm, a, protocol.LeaveLeft); err != nil {
		t.Fatalf("leave: %+v", err)
	}
	e.h.Clock.Advance(30 * time.Second)
	bob := e.client("Bob")
	j := e.mustJoin(e.rm, bob) // inside the idle period: the same room
	if tl := j.Room.TimeLimit; tl == nil || tl.RemainingMs != 570_000 {
		t.Fatalf("the limit of the emptied room: %+v", tl)
	}
	if err := e.leave(e.rm, bob, protocol.LeaveLeft); err != nil {
		t.Fatalf("leave: %+v", err)
	}
	e.h.Clock.Advance(2 * time.Minute)
	room.ReapNow(e.h.Manager)
	waitDone(t, e.rm)
	if p := e.h.Clock.Pending(); p != base {
		t.Fatalf("pending timers after the close = %d, want %d: the limit timer outlived the hub", p, base)
	}
	delete(e.hubs, tlRoom)
	fresh := e.hub(tlRoom)
	if j := e.mustJoin(fresh, e.client("Carol")); j.Room.TimeLimit != nil {
		t.Fatalf("a new room with the limit of the old one: %+v", j.Room.TimeLimit)
	}
}

// ---- the rebuild ----

func tlRebuild(t *testing.T, e *tlEnv) room.RoomHub {
	t.Helper()
	old := e.rm
	for range 5 {
		panicOnce(t, old)
	}
	waitDone(t, old)
	cur := mustGet(t, e.h, tlRoom)
	roomtest.Sync(t, cur)
	if e.h.Metrics.Rebuilds.Load() != 1 {
		t.Fatalf("rebuilds = %d", e.h.Metrics.Rebuilds.Load())
	}
	e.rm = cur
	e.hubs[tlRoom] = cur
	return cur
}

// The limit is part of the last consistent state: it survives a rebuild (also when a member joined after it started), the
// members get it in the fresh room.joined with the time that is left, and the successor fires it exactly once.
func TestTimeLimitSurvivesARebuild(t *testing.T) {
	e := newTL(t, room.Config{})
	a := e.tlJoin("Alice", tlPresenter(), 600)
	b := e.tlJoin("Bob", auth.ConnectIdentity{}, 0) // a membership change after the start republishes the seed
	e.h.Clock.Advance(100 * time.Second)
	mark := rlMark(a, b)
	cur := tlRebuild(t, e)
	for i, c := range []*jtClient{a, b} {
		var joined *protocol.RoomJoined
		for _, f := range c.conn.Frames()[mark[i]:] {
			if jtEnvelope(t, f.Bytes).Type == "room.joined" {
				j := jtDecodeJoined(t, f.Bytes)
				joined = &j
			}
		}
		if joined == nil || joined.Room.TimeLimit == nil || joined.Room.TimeLimit.RemainingMs != 500_000 || joined.Room.TimeLimit.Reached {
			t.Fatalf("%s: limit after the rebuild = %+v", c.join.DisplayName, joined)
		}
	}
	e.h.Clock.Advance(500 * time.Second)
	roomtest.Sync(t, cur)
	for i, c := range []*jtClient{a, b} {
		if got := tlEnded(t, c, mark[i]); len(got) != 1 {
			t.Fatalf("%s: %d ended frames from the successor", c.join.DisplayName, len(got))
		}
	}
}

// A rebuild during the grace keeps the grace: the successor closes the room when what was left of it has passed.
func TestTimeLimitGraceSurvivesARebuild(t *testing.T) {
	e := newTL(t, room.Config{})
	a := e.tlJoin("Alice", tlPresenter(), 60)
	e.h.Clock.Advance(60 * time.Second)
	roomtest.Sync(t, e.rm)
	e.h.Clock.Advance(10 * time.Second)
	roomtest.Sync(t, e.rm)
	mark := len(a.conn.Frames())
	cur := tlRebuild(t, e)
	var reannounced *protocol.RoomJoined
	for _, f := range a.conn.Frames()[mark:] {
		if jtEnvelope(t, f.Bytes).Type == "room.joined" {
			j := jtDecodeJoined(t, f.Bytes)
			reannounced = &j
		}
	}
	if reannounced == nil || reannounced.Room.TimeLimit == nil || !reannounced.Room.TimeLimit.Reached || reannounced.Room.TimeLimit.RemainingMs != 0 {
		t.Fatalf("limit after the rebuild = %+v", reannounced)
	}
	if got := tlEnded(t, a, mark); len(got) != 0 {
		t.Fatal("the successor told the room again")
	}
	e.h.Clock.Advance(4 * time.Second)
	roomtest.Sync(t, cur)
	if len(a.conn.Closes()) != 0 {
		t.Fatal("closed before the end of what was left of the grace")
	}
	e.h.Clock.Advance(time.Second)
	roomtest.Sync(t, cur)
	if cl := a.conn.Closes(); len(cl) != 1 || cl[0].Code != protocol.CloseRoomClosed {
		t.Fatalf("closes = %v", cl)
	}
}

// A rebuild of the expired, emptied room keeps the limit reached: the join is still denied, the successor does not run
// the end again (nothing is armed) and the room is not "new".
func TestTimeLimitClosedRoomSurvivesARebuild(t *testing.T) {
	e := newTL(t, tlNoReaper)
	a := e.tlJoin("Alice", tlPresenter(), 60)
	e.h.Clock.Advance(60 * time.Second)
	e.tlFlush()
	if len(a.conn.Closes()) != 1 {
		t.Fatalf("closes = %v", a.conn.Closes())
	}
	base := e.h.Clock.Pending()
	cur := tlRebuild(t, e)
	in := tlInfo(t, cur)
	if !in.Active || !in.Reached || !in.Closed || !in.Seeded {
		t.Fatalf("state after the rebuild = %+v", in)
	}
	if p := e.h.Clock.Pending(); p > base {
		t.Fatalf("the successor armed a timer for a closed limit: %d > %d", p, base)
	}
	if o := e.join(cur, e.client("Late")); o.Res.Denied == nil || o.Res.Denied.Reason != protocol.DenyTimeLimitReached {
		t.Fatalf("join after the rebuild: %v", o)
	}
	var fresh bool
	run(t, cur, func(h room.HubAccess) { fresh = h.IsFresh() })
	if fresh {
		t.Fatal("an expired room is new after a rebuild")
	}
	if cl := a.conn.Closes(); len(cl) != 1 {
		t.Fatalf("closes after the rebuild = %v", cl)
	}
}

// A limit whose deadline passed while the hub was being rebuilt (its firing died with the old hub) fires as soon as the
// successor runs.
func TestTimeLimitDeadlineBeforeTheRebuildFiresInTheSuccessor(t *testing.T) {
	e := newTL(t, tlNoReaper)
	a := e.tlJoin("Alice", tlPresenter(), 30)
	old := e.rm
	for range 4 {
		panicOnce(t, old)
	}
	last, reply := room.ExecCmd(func(room.HubAccess) {
		e.h.Clock.Advance(50 * time.Second) // past the deadline, inside the 60 s window of the panics
		panic("boom")
	})
	if err := old.Submit(bg(), last); err != nil {
		t.Fatal(err)
	}
	_, _ = room.Await(bg(), old, reply)
	waitDone(t, old)
	cur := mustGet(t, e.h, tlRoom)
	e.rm = cur
	e.tlFlush()
	if got := tlEnded(t, a, 0); len(got) != 1 {
		t.Fatalf("%d ended frames", len(got))
	}
	if cl := a.conn.Closes(); len(cl) != 1 || cl[0].Code != protocol.CloseRoomClosed {
		t.Fatalf("closes = %v", cl)
	}
}

// room.password.check on a room whose limit is reached answers like on an unknown room ({locked:false, ok:false}), with no
// bcrypt and no charge on the limiter, during the grace (members still inside) and after it (expired, empty): a user must
// not type the password of a room that will deny the join. The probe changes nothing: the lock of the room is untouched.
func TestTimeLimitPasswordCheckOfAnExpiredRoomIsAsAnUnknownOne(t *testing.T) {
	x := newAC(t, acOpts{cfg: room.Config{TimeLimit: time.Minute, ReaperInterval: 1000 * time.Hour}})
	hub, host := x.acRoom("room-a")
	x.mustAck(x.lock(hub, host, "pw"))
	probe := func(phase string) {
		t.Helper()
		for _, pw := range []string{"", "pw", "wrong"} {
			v, e := x.check(hub, x.client("Probe"), pw)
			if e != nil || v != (protocol.RoomPasswordCheckResult{}) {
				t.Fatalf("%s: check(%q) = %+v %+v, want the answer for an unknown room", phase, pw, v, e)
			}
		}
		if x.pool.verifies.Load() != 0 || x.lim.Len() != 0 {
			t.Fatalf("%s: the probe reached bcrypt (%d) or the limiter (%d keys)", phase, x.pool.verifies.Load(), x.lim.Len())
		}
		if locked, _, _, _ := acState(t, hub); !locked {
			t.Fatalf("%s: the probe cleared the lock", phase)
		}
	}
	v, e := x.check(hub, x.client("Before"), "")
	if e != nil || !v.Locked {
		t.Fatalf("control: a locked live room answers %+v %+v", v, e)
	}
	x.h.Clock.Advance(60 * time.Second)
	roomtest.Sync(t, hub) // reached, members still inside
	probe("grace")
	x.h.Clock.Advance(15 * time.Second)
	roomtest.Sync(t, hub) // closed, empty
	probe("expired and empty")
}
