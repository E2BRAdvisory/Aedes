package room_test

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// Tests of the breakout rooms (P2-T19). Helpers carry the bo prefix. The hubs are driven through their commands, the family
// (a main hub and its sub-hubs) through the real manager, the time through the FakeClock of the harness.

// boEnv is a jtEnv with the main room "room-a" and the place of every client (the hub it is a member of).
type boEnv struct {
	*jtEnv
	main  room.RoomHub
	where map[*jtClient]room.RoomHub
	names map[string]string // peer id -> name, for readable failures
	boSid string            // the session id of the last mustOpen
}

func newBO(t *testing.T, cfg room.Config, mod ...func(*jtEnv, *room.Deps)) *boEnv {
	t.Helper()
	if cfg.IdleTTL == 0 {
		cfg.IdleTTL = 48 * time.Hour
	}
	e := newJT(t, cfg, mod...)
	return &boEnv{jtEnv: e, main: e.hub("room-a"), where: map[*jtClient]room.RoomHub{}, names: map[string]string{}}
}

// add joins a new client to the main room, one second after the previous one.
func (b *boEnv) add(name string, ident auth.ConnectIdentity) *jtClient {
	b.t.Helper()
	c := b.client(name)
	c.ident = ident
	b.h.Clock.Advance(time.Second)
	if o := b.join(b.main, c); o.Err != nil || o.Res.Type != "room.joined" {
		b.t.Fatalf("join %s: %+v", name, o)
	}
	b.where[c] = b.main
	b.names[string(c.pid)] = name
	return c
}

// tick lets the throttle window of breakout.state pass and the family settle.
func (b *boEnv) tick() {
	b.t.Helper()
	b.settle() // the reports first: a flush timer that fires before them would leave the next push a window away
	b.h.Clock.Advance(room.BreakoutTimings.Throttle)
	b.settle()
}

// do submits a member command of c to the hub c is in.
func (b *boEnv) do(c *jtClient, build func(m room.MemberCmd) room.Command) rlOut {
	b.t.Helper()
	return b.rlSubmit(b.where[c], c, build)
}

func (b *boEnv) open(c *jtClient, rooms []string, minutes int, allowReturn bool, assign map[string]int) rlOut {
	b.t.Helper()
	return b.do(c, func(m room.MemberCmd) room.Command {
		return room.BreakoutOpenCmd{MemberCmd: m, Rooms: rooms, DurationMin: minutes, AllowReturn: allowReturn, Assignments: assign}
	})
}

func (b *boEnv) mustOpen(c *jtClient, rooms []string, minutes int, allowReturn bool, assign map[string]int) protocol.BreakoutOpenResult {
	b.t.Helper()
	o := b.open(c, rooms, minutes, allowReturn, assign)
	if o.Err != nil {
		b.t.Fatalf("open: %+v", o.Err)
	}
	b.settle()
	res := boResult[protocol.BreakoutOpenResult](b.t, o)
	b.boSid = res.SessionID
	return res
}

// boResult decodes the result of an ack.
func boResult[T any](t testing.TB, o rlOut) T {
	t.Helper()
	if o.Err != nil || o.Res.Type != "ack" {
		t.Fatalf("answer = %+v", o)
	}
	env := jtEnvelope(t, o.Res.Frame)
	ack := jtDecode[protocol.Ack](t, env.Payload)
	var v T
	if len(ack.Result) > 0 {
		if err := json.Unmarshal(ack.Result, &v); err != nil {
			t.Fatalf("result: %v", err)
		}
	}
	return v
}

// children are the sub-hubs the manager lists, by id.
func (b *boEnv) children() []room.RoomHub {
	b.t.Helper()
	sum, err := b.h.Manager.Snapshot(bg())
	if err != nil {
		b.t.Fatal(err)
	}
	var out []room.RoomHub
	for _, s := range sum {
		if s.Breakout {
			if h, ok := b.h.Manager.Get(s.ID); ok {
				out = append(out, h)
			}
		}
	}
	return out
}

// settle lets the commands between the hubs of the family run: every hub is synchronised, three rounds (a report to the
// parent, its snapshot back to the children, what that causes).
func (b *boEnv) settle() {
	b.t.Helper()
	for range 3 {
		if h, ok := b.h.Manager.Get("room-a"); ok {
			b.syncUnlessClosed(h)
		}
		for _, h := range b.children() {
			b.syncUnlessClosed(h)
		}
	}
}

// syncUnlessClosed is roomtest.Sync for a hub that may close while the test looks at it (a sub-room that its parent has just
// told to close): a hub that is gone has nothing left to settle.
func (b *boEnv) syncUnlessClosed(h room.RoomHub) {
	b.t.Helper()
	ctx, cancel := ctxTimeout(5 * time.Second)
	defer cancel()
	reply := room.NewReply[struct{}]()
	if err := h.Submit(ctx, room.Sync{Reply: reply}); err != nil {
		if errors.Is(err, room.ErrHubClosed) {
			return
		}
		b.t.Fatalf("sync submit: %v", err)
	}
	if _, err := room.Await(ctx, h, reply); err != nil && !errors.Is(err, room.ErrHubClosed) {
		b.t.Fatalf("sync await: %v", err)
	}
}

func (b *boEnv) moves(c *jtClient) []protocol.BreakoutMoveOrder {
	b.t.Helper()
	var out []protocol.BreakoutMoveOrder
	for _, env := range jtOfType(b.t, c.conn, "breakout.move") {
		out = append(out, jtDecode[protocol.BreakoutMoveOrder](b.t, env.Payload))
	}
	return out
}

func (b *boEnv) lastMove(c *jtClient) protocol.BreakoutMoveOrder {
	b.t.Helper()
	m := b.moves(c)
	if len(m) == 0 {
		b.t.Fatalf("%s got no breakout.move", c.join.DisplayName)
	}
	return m[len(m)-1]
}

func (b *boEnv) states(c *jtClient) []protocol.BreakoutStatePush {
	b.t.Helper()
	var out []protocol.BreakoutStatePush
	for _, env := range jtOfType(b.t, c.conn, "breakout.state") {
		out = append(out, jtDecode[protocol.BreakoutStatePush](b.t, env.Payload))
	}
	return out
}

func (b *boEnv) lastState(c *jtClient) protocol.BreakoutStatePush {
	b.t.Helper()
	s := b.states(c)
	if len(s) == 0 {
		b.t.Fatalf("%s got no breakout.state", c.join.DisplayName)
	}
	return s[len(s)-1]
}

// subTicket gives c a ticket of the open session for the sub-hub sub, as the parent would have minted it (for the tests that cannot
// ask the parent: its queue is full, it is rebuilt). A sub-room takes nobody without one.
func (b *boEnv) subTicket(sub room.RoomHub, c *jtClient) {
	b.t.Helper()
	tok, _, err := b.tokens.IssueBreakoutTicket(auth.BreakoutClaims{Room: string(sub.ID()), Main: "room-a", SessionID: b.boSid, UUID: c.uuid})
	if err != nil {
		b.t.Fatal(err)
	}
	c.join.BreakoutTicket = tok
}

// follow does what the signaling layer does with a move order: the atomic move, leave (moved) then join with the ticket.
func (b *boEnv) follow(c *jtClient, ord protocol.BreakoutMoveOrder) joinOutcome {
	b.t.Helper()
	from := b.where[c]
	if e := b.leave(from, c, protocol.LeaveMoved); e != nil {
		b.t.Fatalf("leave: %+v", e)
	}
	to, ok := b.h.Manager.Get(room.RoomID(ord.RoomID))
	if !ok {
		b.t.Fatalf("no hub for the order %s", ord.RoomName)
	}
	c.join.BreakoutTicket = ord.Ticket
	o := b.join(to, c)
	if o.Err == nil && o.Res.Type == "room.joined" {
		b.where[c] = to
	}
	b.tick()
	return o
}

func (b *boEnv) mustFollow(c *jtClient, ord protocol.BreakoutMoveOrder) protocol.RoomJoined {
	b.t.Helper()
	o := b.follow(c, ord)
	if o.Err != nil || o.Res.Type != "room.joined" {
		b.t.Fatalf("follow: type=%s err=%+v denied=%+v", o.Res.Type, o.Err, o.Res.Denied)
	}
	return jtDecodeJoined(b.t, o.Res.Frame)
}

// flat: a presenter, a host and guests, the usual cast.
type boCast struct {
	host, pres, g1, g2 *jtClient
}

func (b *boEnv) cast() boCast {
	b.t.Helper()
	return boCast{
		host: b.add("Host", rsAnon), pres: b.add("Pres", rsPresenter()),
		g1: b.add("G1", rsAnon), g2: b.add("G2", rsAnon),
	}
}

func boCode(t testing.TB, o rlOut, code protocol.ErrorCode) {
	t.Helper()
	if o.Err == nil || o.Err.Code != code {
		t.Fatalf("answer = %+v err=%+v, want %s", o.Res.Type, o.Err, code)
	}
}

func boIDOf(t testing.TB, id string) protocol.BreakoutRef {
	t.Helper()
	ref, ok := protocol.ParseBreakoutID(id)
	if !ok {
		t.Fatalf("%q is not a breakout id", id)
	}
	return ref
}

// ---- open ----

func TestBreakoutOpenCreatesTheRoomsMovesTheAssignedAndTicketsTheOthers(t *testing.T) {
	b := newBO(t, room.Config{})
	c := b.cast()
	marks := rlMark(c.host, c.pres, c.g1, c.g2)
	res := b.mustOpen(c.host, []string{"Alpha", ""}, 20, true, map[string]int{string(c.g1.pid): 0, string(c.g2.pid): 1})
	if res.SessionID == "" || len(res.Rooms) != 2 || res.Rooms[0].Name != "Alpha" || res.Rooms[1].Name != "Room 2" || res.Skipped != nil {
		t.Fatalf("result = %+v", res)
	}
	// the sub-hubs exist, linked to the main room, with ids of the grammar and a 12 hex suffix
	kids := b.children()
	if len(kids) != 2 {
		t.Fatalf("%d sub-hubs", len(kids))
	}
	seen := map[int]bool{}
	for _, k := range kids {
		ref := boIDOf(t, string(k.ID()))
		if ref.Main != "room-a" || len(ref.Suffix) != 12 {
			t.Fatalf("id = %s", k.ID())
		}
		seen[ref.Index] = true
	}
	if !seen[1] || !seen[2] {
		t.Fatalf("indices = %v", seen)
	}
	if n := jtCountEvents(b.h.Events.Events(), "room.created"); n != 3 {
		t.Fatalf("room.created events = %d, want main + 2", n)
	}
	// every assigned member got its order with a ticket for its own sub-room
	for i, g := range []*jtClient{c.g1, c.g2} {
		ords := b.moves(g)
		if len(ords) != 1 {
			t.Fatalf("g%d: %d orders", i+1, len(ords))
		}
		o := ords[0]
		ref := boIDOf(t, o.RoomID)
		if o.Reason != protocol.BreakoutMoveHost || o.IsMain || o.Ticket == "" || ref.Index != i+1 || o.ExpiresAt != b.h.Clock.Now().Add(auth.BreakoutTicketTTL).UnixMilli() {
			t.Fatalf("order = %+v", o)
		}
		if i == 0 && o.RoomName != "Alpha" {
			t.Fatalf("room name = %q", o.RoomName)
		}
	}
	// the members that stay get a ticket for the main room
	for _, m := range []*jtClient{c.host, c.pres} {
		tk := jtOfType(t, m.conn, "breakout.ticket")
		if len(tk) != 1 {
			t.Fatalf("%s: %d tickets", m.join.DisplayName, len(tk))
		}
		p := jtDecode[protocol.BreakoutTicket](t, tk[0].Payload)
		if p.RoomID != "room-a" || p.Ticket == "" {
			t.Fatalf("ticket = %+v", p)
		}
	}
	if len(jtOfType(t, c.g1.conn, "breakout.ticket")) != 0 {
		t.Fatal("an assigned member got a main-room ticket")
	}
	// state: the managers see the lists, the guests do not; everybody is told "opened"
	for _, m := range []*jtClient{c.host, c.pres} {
		st := b.lastState(m)
		if st.Reason != protocol.BreakoutReasonOpened || !st.State.Active || !st.State.IsManager || !st.State.IsMain || len(st.State.Rooms) != 2 || len(st.State.MainMembers) != 4 {
			t.Fatalf("%s state = %+v", m.join.DisplayName, st)
		}
		if st.State.EndsAt != b.h.Clock.Now().Add(20*time.Minute).UnixMilli() || !st.State.AllowReturn {
			t.Fatalf("state times = %+v", st.State)
		}
	}
	for _, g := range []*jtClient{c.g1, c.g2} {
		st := b.states(g)[0]
		if st.Reason != protocol.BreakoutReasonOpened || !st.State.Active || st.State.IsManager || len(st.State.Rooms) != 0 || st.State.MainMembers != nil {
			t.Fatalf("guest state = %+v", st)
		}
	}
	// the pushes the request caused precede its ack on the connection of the opener
	types := jtTypes(t, c.host.conn)[marks[0]:]
	if types[len(types)-1] != "ack" || types[0] != "breakout.state" {
		t.Fatalf("frames of the opener = %v", types)
	}
}

func TestBreakoutOpenRefusals(t *testing.T) {
	tests := []struct {
		name  string
		cfg   room.Config
		deps  func(*jtEnv, *room.Deps)
		from  func(*boEnv, boCast) *jtClient
		rooms []string
		min   int
		pre   func(*boEnv, boCast)
		code  protocol.ErrorCode
	}{
		{"a guest", room.Config{}, nil, func(_ *boEnv, c boCast) *jtClient { return c.g1 }, []string{"A"}, 0, nil, protocol.CodeAuthForbidden},
		{"already open", room.Config{}, nil, func(_ *boEnv, c boCast) *jtClient { return c.host }, []string{"A"}, 0,
			func(b *boEnv, c boCast) { b.mustOpen(c.host, []string{"A"}, 0, true, nil) }, protocol.CodeBreakoutAlreadyOpen},
		{"too many rooms for the configuration", room.Config{BreakoutMaxRooms: 2}, nil, func(_ *boEnv, c boCast) *jtClient { return c.host }, []string{"A", "B", "C"}, 0, nil, protocol.CodeProtocolInvalidPayload},
		{"too long for the configuration", room.Config{BreakoutMaxMinutes: 30}, nil, func(_ *boEnv, c boCast) *jtClient { return c.host }, []string{"A"}, 31, nil, protocol.CodeProtocolInvalidPayload},
		{"disabled", room.Config{BreakoutDisabled: true}, nil, func(_ *boEnv, c boCast) *jtClient { return c.host }, []string{"A"}, 0, nil, protocol.CodeServerUnavailable},
		{"no token service", room.Config{}, func(_ *jtEnv, d *room.Deps) { d.Tokens = nil }, func(_ *boEnv, c boCast) *jtClient { return c.host }, []string{"A"}, 0, nil, protocol.CodeServerUnavailable},
		{"inside a breakout room", room.Config{}, nil, nil, []string{"A"}, 0, nil, protocol.CodeBreakoutNested},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			var mod []func(*jtEnv, *room.Deps)
			if tc.deps != nil {
				mod = append(mod, tc.deps)
			}
			b := newBO(t, tc.cfg, mod...)
			c := b.cast()
			if tc.pre != nil {
				tc.pre(b, c)
			}
			from := c.host
			if tc.from != nil {
				from = tc.from(b, c)
			}
			if tc.name == "inside a breakout room" {
				b.mustOpen(c.host, []string{"A"}, 0, true, map[string]int{string(c.pres.pid): 0})
				b.mustFollow(c.pres, b.lastMove(c.pres))
				from = c.pres // a presenter, now in the sub-room
			}
			before := len(b.children())
			boCode(t, b.open(from, tc.rooms, tc.min, true, nil), tc.code)
			if after := len(b.children()); after != before {
				t.Fatalf("a refused open changed the sub-rooms: %d -> %d", before, after)
			}
		})
	}
}

func TestBreakoutOpenAssignmentsToNonMembersAreSkipped(t *testing.T) {
	b := newBO(t, room.Config{LobbyDefault: true})
	h := b.add("Host", rsAnon)
	w := b.client("Waiter")
	if o := b.join(b.main, w); o.Res.Type != "lobby.waiting" {
		t.Fatalf("waiter: %+v", o)
	}
	g := b.add("G", jtVerifiedIdentity("oidc:i|g", "G", false))
	ghost := string(b.client("Ghost").pid)
	res := b.mustOpen(h, []string{"A"}, 0, true, map[string]int{string(w.pid): 0, ghost: 0, string(g.pid): 0})
	if len(res.Skipped) != 2 {
		t.Fatalf("skipped = %v", res.Skipped)
	}
	if got := res.Skipped; got[0] != min(string(w.pid), ghost) || got[1] != max(string(w.pid), ghost) {
		t.Fatalf("skipped = %v", got)
	}
	if len(b.moves(g)) != 1 || len(b.moves(w)) != 0 {
		t.Fatal("only the member is moved")
	}
}

// ---- migration, tickets ----

func TestBreakoutMigrationKeepsTheSessionAndShowsTheNewRoom(t *testing.T) {
	b := newBO(t, room.Config{})
	c := b.cast()
	b.mustOpen(c.host, []string{"Alpha"}, 0, true, map[string]int{string(c.g1.pid): 0})
	ord := b.lastMove(c.g1)
	gm := rlMark(c.host, c.g2)
	j := b.mustFollow(c.g1, ord)
	if j.RoomID != ord.RoomID || j.MainRoomID != "room-a" || j.Self.Role != protocol.RoleGuest {
		t.Fatalf("joined = %+v %+v", j.RoomID, j.Self)
	}
	if j.Breakout == nil || !j.Breakout.Active || j.Breakout.IsMain || j.Breakout.Room == nil || j.Breakout.Room.Name != "Alpha" || j.Breakout.IsManager {
		t.Fatalf("breakout view of the guest = %+v", j.Breakout)
	}
	// the main room saw it leave with reason moved, and the managers see it in the room of the list
	left := false
	for _, e := range rlSince(t, c.g2, gm[1]) {
		if e.Type == "room.peer.left" {
			left = jtDecode[protocol.RoomPeerLeft](t, e.Payload).Reason == protocol.LeaveMoved
		}
	}
	if !left {
		t.Fatal("the others did not see room.peer.left{moved}")
	}
	st := b.lastState(c.host).State
	if len(st.Rooms) != 1 || len(st.Rooms[0].Members) != 1 || st.Rooms[0].Members[0].PeerID != string(c.g1.pid) || len(st.MainMembers) != 3 {
		t.Fatalf("manager state = %+v", st)
	}
	// a guest is not pushed a state on a change of the members (only on open and close): its view of the room is the one of its
	// room.joined (asserted above); a manager that comes to the sub-room is told the room it is in
	if n := len(b.states(c.g1)); n != 1 {
		t.Fatalf("the guest got %d breakout.state pushes, want only the opening one", n)
	}
	if o := b.do(c.host, func(m room.MemberCmd) room.Command {
		return room.BreakoutMoveCmd{MemberCmd: m, Target: c.pres.pid, RoomIndex: 0}
	}); o.Err != nil {
		t.Fatal(o.Err)
	}
	b.mustFollow(c.pres, b.lastMove(c.pres))
	if got := b.lastState(c.pres).State; !got.Active || !got.IsManager || got.Room == nil || got.Room.Index != 0 || len(got.Rooms) != 1 {
		t.Fatalf("state of a manager in the sub-room = %+v", got)
	}
	// the count of the main room includes the members of its sub-rooms
	if n := b.h.Manager.MemberCount("room-a"); n != 4 {
		t.Fatalf("MemberCount = %d, want 4", n)
	}
	if b.h.Manager.IsMember("room-a", c.g1.sid) {
		t.Fatal("still a member of the main room")
	}
}

func TestBreakoutTicketIsBoundToTheClientAndToItsRoom(t *testing.T) {
	b := newBO(t, room.Config{})
	c := b.cast()
	b.mustOpen(c.host, []string{"A", "B"}, 0, true, map[string]int{string(c.g1.pid): 0, string(c.g2.pid): 1})
	ord1, ord2 := b.lastMove(c.g1), b.lastMove(c.g2)
	other, _ := b.h.Manager.Get(room.RoomID(ord2.RoomID))
	// g1's ticket on another room, and on the right room by another client: both denied as a bad ticket
	for name, tc := range map[string]struct {
		hub    room.RoomHub
		ticket string
		who    *jtClient
	}{
		"another room": {other, ord1.Ticket, c.g1},
		"another client": func() struct {
			hub    room.RoomHub
			ticket string
			who    *jtClient
		} {
			h, _ := b.h.Manager.Get(room.RoomID(ord1.RoomID))
			return struct {
				hub    room.RoomHub
				ticket string
				who    *jtClient
			}{h, ord1.Ticket, b.client("Thief")}
		}(),
	} {
		tc.who.join.BreakoutTicket = tc.ticket
		o := b.join(tc.hub, tc.who)
		if o.Res.Type != "room.denied" || o.Res.Denied.Reason != protocol.DenyUnauthorized || o.Res.Denied.Detail != "breakout_ticket" {
			t.Fatalf("%s: %+v", name, o)
		}
	}
}

func TestBreakoutOneLiveTicketPerClientAndRevocation(t *testing.T) {
	b := newBO(t, room.Config{})
	c := b.cast()
	b.mustOpen(c.host, []string{"A", "B"}, 0, true, map[string]int{string(c.g1.pid): 0})
	first := b.lastMove(c.g1)
	// a second order for the same client revokes the first ticket
	o := b.do(c.host, func(m room.MemberCmd) room.Command {
		return room.BreakoutMoveCmd{MemberCmd: m, Target: c.g1.pid, RoomIndex: 1}
	})
	if r := boResult[protocol.BreakoutMoveResult](t, o); !r.Moved {
		t.Fatalf("result = %+v", r)
	}
	b.settle()
	second := b.lastMove(c.g1)
	if second.Ticket == first.Ticket || second.RoomID == first.RoomID {
		t.Fatal("the second order repeats the first")
	}
	oldHub, _ := b.h.Manager.Get(room.RoomID(first.RoomID))
	thief := *c.g1
	thief.join.BreakoutTicket = first.Ticket
	if out := b.join(oldHub, &thief); out.Res.Type != "room.denied" {
		t.Fatalf("the revoked ticket still opens the room: %+v", out)
	}
	b.mustFollow(c.g1, second)
}

// mustFollowBack: g1 asks to return and follows the order (a helper of the revocation test).
func (b *boEnv) mustFollowBack(t *testing.T, g *jtClient) {
	t.Helper()
	o := b.do(g, func(m room.MemberCmd) room.Command { return room.BreakoutReturnCmd{MemberCmd: m} })
	if o.Err != nil {
		t.Fatalf("return: %+v", o.Err)
	}
	b.settle()
}

func TestBreakoutKickRevokesTheTicketsOfTheMember(t *testing.T) {
	for _, where := range []string{"the main room", "a sub-room"} {
		t.Run(where, func(t *testing.T) {
			b := newBO(t, room.Config{})
			c := b.cast()
			b.mustOpen(c.host, []string{"A"}, 0, true, map[string]int{string(c.g1.pid): 0, string(c.pres.pid): 0})
			ord := b.lastMove(c.g1)
			var stored string // the ticket the kicked client keeps in its sessionStorage
			var hubOfTicket room.RoomHub
			if where == "a sub-room" {
				b.mustFollow(c.g1, ord)
				b.mustFollow(c.pres, b.lastMove(c.pres))
				stored, hubOfTicket = ord.Ticket, b.where[c.g1]
			} else {
				tk := jtDecode[protocol.BreakoutTicket](t, jtOfType(t, c.g2.conn, "breakout.ticket")[0].Payload)
				stored, hubOfTicket = tk.Ticket, b.main
				c.g1 = c.g2
			}
			// the presenter kicks it from the hub it is in
			o := b.rlSubmit(b.where[c.g1], b.firstPresenterIn(c, b.where[c.g1]), func(m room.MemberCmd) room.Command {
				return room.KickCmd{MemberCmd: m, Target: c.g1.pid, Reason: "off topic"}
			})
			if o.Err != nil {
				t.Fatalf("kick: %+v", o.Err)
			}
			b.settle()
			again := b.client("Again")
			again.uuid, again.join.ClientUUID = c.g1.uuid, c.g1.uuid
			again.join.BreakoutTicket = stored
			out := b.join(hubOfTicket, again)
			if out.Res.Type != "room.denied" || out.Res.Denied.Detail != "breakout_ticket" {
				t.Fatalf("the ticket of a kicked member still works: %+v", out)
			}
		})
	}
}

// firstPresenterIn is a presenter-level client that is a member of hub.
func (b *boEnv) firstPresenterIn(c boCast, hub room.RoomHub) *jtClient {
	for _, x := range []*jtClient{c.host, c.pres} {
		if b.where[x] == hub {
			return x
		}
	}
	b.t.Fatal("no presenter in that room")
	return nil
}

// ---- moves, join, return ----

func TestBreakoutMoveJoinAndReturnAnswers(t *testing.T) {
	b := newBO(t, room.Config{})
	c := b.cast()
	b.mustOpen(c.host, []string{"A", "B"}, 0, false, map[string]int{string(c.g1.pid): 0})
	b.mustFollow(c.g1, b.lastMove(c.g1))
	move := func(from, target *jtClient, idx int) rlOut {
		return b.do(from, func(m room.MemberCmd) room.Command {
			return room.BreakoutMoveCmd{MemberCmd: m, Target: target.pid, RoomIndex: idx}
		})
	}
	// the manager of the main room moves a member of a sub-room: it is told where, with a ticket
	m0 := len(b.moves(c.g1))
	if r := boResult[protocol.BreakoutMoveResult](t, move(c.host, c.g1, 1)); !r.Moved {
		t.Fatalf("moved = %v", r.Moved)
	}
	b.settle()
	if len(b.moves(c.g1)) != m0+1 {
		t.Fatal("the member of the sub-room got no order (it goes through its own hub)")
	}
	// already there: nothing happens
	if r := boResult[protocol.BreakoutMoveResult](t, move(c.host, c.g1, 0)); r.Moved {
		t.Fatal("a member that is in the room was moved")
	}
	// the refusals
	boCode(t, move(c.g2, c.g1, 0), protocol.CodeAuthForbidden)
	boCode(t, move(c.host, c.host, 0), protocol.CodePeerSelfTarget)
	boCode(t, move(c.host, b.client("Ghost"), 0), protocol.CodePeerNotFound)
	boCode(t, move(c.host, c.g2, 5), protocol.CodeBreakoutRoomNotFound)
	boCode(t, move(c.host, c.g2, -2), protocol.CodeBreakoutRoomNotFound)
	// a presenter moves itself, to a room and to the main room
	if o := b.do(c.pres, func(m room.MemberCmd) room.Command { return room.BreakoutJoinCmd{MemberCmd: m, RoomIndex: 1} }); o.Err != nil {
		t.Fatalf("join: %+v", o.Err)
	}
	if ord := b.lastMove(c.pres); ord.Reason != protocol.BreakoutMoveSelf || ord.IsMain {
		t.Fatalf("order = %+v", ord)
	}
	boCode(t, b.do(c.pres, func(m room.MemberCmd) room.Command { return room.BreakoutJoinCmd{MemberCmd: m, RoomIndex: 9} }), protocol.CodeBreakoutRoomNotFound)
	boCode(t, b.do(c.g2, func(m room.MemberCmd) room.Command { return room.BreakoutJoinCmd{MemberCmd: m, RoomIndex: 0} }), protocol.CodeAuthForbidden)
	// return: a guest may not when allowReturn is off, from the main room nobody returns
	ret := func(who *jtClient) rlOut {
		return b.do(who, func(m room.MemberCmd) room.Command { return room.BreakoutReturnCmd{MemberCmd: m} })
	}
	boCode(t, ret(c.g1), protocol.CodeBreakoutReturnNotAllowed)
	boCode(t, ret(c.g2), protocol.CodeAuthForbidden)
}

func TestBreakoutReturnWhenAllowedAndForPresenters(t *testing.T) {
	b := newBO(t, room.Config{})
	c := b.cast()
	b.mustOpen(c.host, []string{"A"}, 0, true, map[string]int{string(c.g1.pid): 0, string(c.pres.pid): 0})
	b.mustFollow(c.g1, b.lastMove(c.g1))
	b.mustFollow(c.pres, b.lastMove(c.pres))
	b.mustFollowBack(t, c.g1)
	ord := b.lastMove(c.g1)
	if !ord.IsMain || ord.Reason != protocol.BreakoutMoveSelf || ord.RoomID != "room-a" || ord.Ticket == "" {
		t.Fatalf("order = %+v", ord)
	}
	j := b.mustFollow(c.g1, ord)
	if j.RoomID != "room-a" || j.Breakout == nil || !j.Breakout.IsMain {
		t.Fatalf("back in the main room: %+v", j.Breakout)
	}
	// with allowReturn off a presenter returns anyway
	b2 := newBO(t, room.Config{})
	c2 := b2.cast()
	b2.mustOpen(c2.host, []string{"A"}, 0, false, map[string]int{string(c2.pres.pid): 0})
	b2.mustFollow(c2.pres, b2.lastMove(c2.pres))
	b2.mustFollowBack(t, c2.pres)
	if !b2.lastMove(c2.pres).IsMain {
		t.Fatal("a presenter could not return")
	}
}

// ---- broadcast, help ----

func TestBreakoutBroadcast(t *testing.T) {
	b := newBO(t, room.Config{})
	c := b.cast()
	b.mustOpen(c.host, []string{"A", "B"}, 0, true, map[string]int{string(c.g1.pid): 0})
	b.mustFollow(c.g1, b.lastMove(c.g1))
	send := func(from *jtClient, msg string, idx *int) rlOut {
		return b.do(from, func(m room.MemberCmd) room.Command {
			return room.BreakoutBroadcastCmd{MemberCmd: m, Message: msg, RoomIndex: idx}
		})
	}
	msgs := func(who *jtClient) []protocol.BreakoutMessage {
		var out []protocol.BreakoutMessage
		for _, e := range jtOfType(t, who.conn, "breakout.message") {
			out = append(out, jtDecode[protocol.BreakoutMessage](t, e.Payload))
		}
		return out
	}
	// to everybody, main room included
	if r := boResult[protocol.BreakoutBroadcastResult](t, send(c.host, "five minutes", nil)); r.Delivered != 4 {
		t.Fatalf("delivered = %d", r.Delivered)
	}
	b.settle()
	for _, who := range []*jtClient{c.host, c.pres, c.g1, c.g2} {
		got := msgs(who)
		if len(got) != 1 || got[0].Message != "five minutes" || got[0].FromName != "Host" || got[0].FromPeerID != string(c.host.pid) {
			t.Fatalf("%s got %+v", who.join.DisplayName, got)
		}
	}
	// to one room, from a presenter in a sub-room it goes through the parent
	zero, minus := 0, -1
	if r := boResult[protocol.BreakoutBroadcastResult](t, send(c.host, "only A", &zero)); r.Delivered != 1 {
		t.Fatalf("delivered = %d", r.Delivered)
	}
	if r := boResult[protocol.BreakoutBroadcastResult](t, send(c.host, "only main", &minus)); r.Delivered != 3 {
		t.Fatalf("delivered = %d", r.Delivered)
	}
	b.settle()
	if len(msgs(c.g1)) != 2 || len(msgs(c.g2)) != 2 {
		t.Fatalf("g1 %d g2 %d", len(msgs(c.g1)), len(msgs(c.g2)))
	}
	nine := 9
	boCode(t, send(c.host, "x", &nine), protocol.CodeBreakoutRoomNotFound)
	boCode(t, send(c.g2, "x", nil), protocol.CodeAuthForbidden)
}

func TestBreakoutHelp(t *testing.T) {
	b := newBO(t, room.Config{})
	c := b.cast()
	b.mustOpen(c.host, []string{"A", "B"}, 0, true, map[string]int{string(c.g1.pid): 0, string(c.g2.pid): 0})
	b.mustFollow(c.g1, b.lastMove(c.g1))
	b.mustFollow(c.g2, b.lastMove(c.g2))
	help := func(who *jtClient) rlOut {
		return b.do(who, func(m room.MemberCmd) room.Command { return room.BreakoutHelpCmd{MemberCmd: m} })
	}
	hm := rlMark(c.host, c.pres)
	if r := boResult[protocol.BreakoutHelpResult](t, help(c.g1)); !r.Pending {
		t.Fatal("not pending")
	}
	b.settle()
	for i, m := range []*jtClient{c.host, c.pres} { // every manager is told
		var got []protocol.BreakoutHelpNotice
		for _, e := range rlSince(t, m, hm[i]) {
			if e.Type == "breakout.help" {
				got = append(got, jtDecode[protocol.BreakoutHelpNotice](t, e.Payload))
			}
		}
		if len(got) != 1 || got[0].RoomIndex != 0 || got[0].RoomName != "A" || got[0].PeerName != "G1" {
			t.Fatalf("%s got %+v", m.join.DisplayName, got)
		}
	}
	// one pending request per room
	boCode(t, help(c.g2), protocol.CodeBreakoutHelpPending)
	// the state shows it to the managers and tells the requester
	b.h.Clock.Advance(room.BreakoutTimings.Throttle)
	b.settle()
	st := b.lastState(c.host).State
	if st.Rooms[0].Help == nil || st.Rooms[0].Help.PeerName != "G1" || st.Rooms[1].Help != nil {
		t.Fatalf("rooms = %+v", st.Rooms)
	}
	// the requester is not pushed a state (a guest gets only the lifecycle ones): its own view says it asked
	if got := len(b.states(c.g1)); got != 1 {
		t.Fatalf("the requester got %d breakout.state pushes", got)
	}
	if v := boResult[protocol.BreakoutState](t, b.do(c.g1, func(m room.MemberCmd) room.Command { return room.BreakoutStateCmd{MemberCmd: m} })); !v.HelpRequested {
		t.Fatal("the view of the requester does not say it asked")
	}
	// a presenter that is in the room refuses the request; one that enters settles it
	boCode(t, help(c.host), protocol.CodeAuthForbidden)
	b.mustFollow(c.pres, func() protocol.BreakoutMoveOrder {
		if o := b.do(c.host, func(m room.MemberCmd) room.Command {
			return room.BreakoutMoveCmd{MemberCmd: m, Target: c.pres.pid, RoomIndex: 0}
		}); o.Err != nil {
			t.Fatal(o.Err)
		}
		return b.lastMove(c.pres)
	}())
	b.h.Clock.Advance(room.BreakoutTimings.Throttle)
	b.settle()
	if st := b.lastState(c.host).State; st.Rooms[0].Help != nil {
		t.Fatal("the request was not settled by the presenter that entered the room")
	}
	boCode(t, help(c.g2), protocol.CodeBreakoutPresenterPresent)
}

// ---- close, the return window ----

func TestBreakoutCloseOrdersEverybodyBackAndRevokesTheRoomTickets(t *testing.T) {
	b := newBO(t, room.Config{})
	c := b.cast()
	b.mustOpen(c.host, []string{"A", "B"}, 0, true, map[string]int{string(c.g1.pid): 0})
	ord := b.lastMove(c.g1)
	b.mustFollow(c.g1, ord)
	subHub := b.where[c.g1]
	m0 := rlMark(c.host, c.g2)
	o := b.do(c.host, func(m room.MemberCmd) room.Command { return room.BreakoutCloseCmd{MemberCmd: m} })
	if o.Err != nil {
		t.Fatalf("close: %+v", o.Err)
	}
	b.settle()
	back := b.lastMove(c.g1)
	if !back.IsMain || back.Reason != protocol.BreakoutMoveClosed || back.RoomID != "room-a" || back.Ticket == "" {
		t.Fatalf("order = %+v", back)
	}
	// the state goes inactive in every room, with the reason
	for _, who := range []*jtClient{c.host, c.g2, c.g1} {
		st := b.lastState(who)
		if st.State.Active || st.Reason != protocol.BreakoutReasonClosed {
			t.Fatalf("%s state = %+v", who.join.DisplayName, st)
		}
	}
	_ = m0
	// the second room was empty: it is gone at once; the one with a member lives on (the return window)
	if n := len(b.children()); n != 1 {
		t.Fatalf("%d sub-hubs after the close, want 1", n)
	}
	// the ticket of the sub-room died with the session, the one to the main room works
	late := *c.g2
	late.join.BreakoutTicket = ord.Ticket
	if out := b.join(subHub, &late); out.Res.Type != "room.denied" {
		t.Fatalf("a sub-room ticket after the close: %+v", out)
	}
	j := b.mustFollow(c.g1, back)
	if j.RoomID != "room-a" {
		t.Fatal("the return failed")
	}
	if j.Breakout != nil {
		t.Fatalf("breakout view after the close = %+v", j.Breakout)
	}
	// the session is over: another one may open
	b.mustOpen(c.host, []string{"C"}, 0, true, nil)
}

func TestBreakoutReturnWindowEndsAndClosesTheMembersThatStayed(t *testing.T) {
	b := newBO(t, room.Config{})
	c := b.cast()
	b.mustOpen(c.host, []string{"A"}, 0, true, map[string]int{string(c.g1.pid): 0})
	b.mustFollow(c.g1, b.lastMove(c.g1))
	sub := b.where[c.g1]
	if o := b.do(c.host, func(m room.MemberCmd) room.Command { return room.BreakoutCloseCmd{MemberCmd: m} }); o.Err != nil {
		t.Fatal(o.Err)
	}
	b.settle()
	b.h.Clock.Advance(room.BreakoutTimings.Window - time.Second)
	b.settle()
	if hasClose(c.g1.conn, protocol.CloseRoomClosed) {
		t.Fatal("closed before the end of the window")
	}
	// the ticket to the main room still works inside the window; a ticket that is used after it does not
	main := b.lastMove(c.g1)
	b.h.Clock.Advance(2 * time.Second)
	b.settle()
	waitDone(t, sub)
	if !hasClose(c.g1.conn, protocol.CloseRoomClosed) {
		t.Fatalf("closes = %+v", c.g1.conn.Closes())
	}
	late := b.client("Late")
	late.uuid, late.join.ClientUUID = c.g1.uuid, c.g1.uuid
	late.join.BreakoutTicket = main.Ticket
	if o := b.join(b.main, late); o.Res.Type != "room.denied" {
		t.Fatalf("a main-room ticket after the window: %+v", o)
	}
	var closed []room.Event
	for end := time.Now().Add(5 * time.Second); len(closed) == 0 && time.Now().Before(end); time.Sleep(time.Millisecond) { // the events reach the sink on their own goroutine
		for _, e := range b.h.Events.Events() {
			if rc, ok := e.(room.RoomClosed); ok && rc.Reason == room.CloseReasonBreakout {
				closed = append(closed, e)
			}
		}
	}
	if len(closed) != 1 {
		t.Fatalf("breakout_closed events = %d", len(closed))
	}
}

// ---- timers ----

func TestBreakoutEndWarningAndTimeout(t *testing.T) {
	b := newBO(t, room.Config{})
	c := b.cast()
	b.mustOpen(c.host, []string{"A"}, 3, true, map[string]int{string(c.g1.pid): 0})
	endsAt := b.h.Clock.Now().Add(3 * time.Minute)
	b.mustFollow(c.g1, b.lastMove(c.g1))
	b.h.Clock.Advance(endsAt.Add(-time.Minute - time.Second).Sub(b.h.Clock.Now()))
	b.settle()
	if len(jtOfType(t, c.host.conn, "breakout.warning")) != 0 {
		t.Fatal("warned too early")
	}
	b.h.Clock.Advance(time.Second)
	b.settle()
	for _, who := range []*jtClient{c.host, c.g2, c.g1} { // every room, sub-rooms included
		w := jtOfType(t, who.conn, "breakout.warning")
		if len(w) != 1 {
			t.Fatalf("%s got %d warnings", who.join.DisplayName, len(w))
		}
		p := jtDecode[protocol.BreakoutWarning](t, w[0].Payload)
		if p.EndsAt != endsAt.UnixMilli() || p.RemainingMs != 60000 {
			t.Fatalf("warning = %+v", p)
		}
	}
	b.h.Clock.Advance(time.Minute)
	b.settle()
	back := b.lastMove(c.g1)
	if !back.IsMain || back.Reason != protocol.BreakoutMoveTimeout {
		t.Fatalf("order = %+v", back)
	}
	if st := b.lastState(c.g2); st.Reason != protocol.BreakoutReasonTimeout || st.State.Active {
		t.Fatalf("state = %+v", st)
	}
}

func TestBreakoutWithoutDurationNeverEnds(t *testing.T) {
	b := newBO(t, room.Config{})
	c := b.cast()
	b.mustOpen(c.host, []string{"A"}, 0, true, map[string]int{string(c.g1.pid): 0})
	b.mustFollow(c.g1, b.lastMove(c.g1))
	b.h.Clock.Advance(24 * time.Hour)
	b.settle()
	if len(jtOfType(t, c.g1.conn, "breakout.warning")) != 0 || len(b.moves(c.g1)) != 1 {
		t.Fatal("an unlimited session ended")
	}
	if st := b.lastState(c.host).State; !st.Active || st.EndsAt != 0 {
		t.Fatalf("state = %+v", st)
	}
}

func TestBreakoutIdleClosesWhenEveryRoomIsEmpty(t *testing.T) {
	b := newBO(t, room.Config{IdleTTL: 48 * time.Hour})
	c := b.cast()
	b.mustOpen(c.host, []string{"A"}, 0, true, map[string]int{string(c.g1.pid): 0})
	b.mustFollow(c.g1, b.lastMove(c.g1))
	// everybody leaves
	for _, who := range []*jtClient{c.host, c.pres, c.g2, c.g1} {
		if e := b.leave(b.where[who], who, protocol.LeaveLeft); e != nil {
			t.Fatal(e)
		}
	}
	b.settle()
	b.h.Clock.Advance(room.BreakoutTimings.Idle - time.Second)
	b.settle()
	if n := len(b.children()); n != 1 {
		t.Fatalf("closed before 60 s: %d sub-hubs", n)
	}
	// somebody comes back: the clock restarts
	back := b.client("Back")
	b.mustJoin(b.main, back)
	b.where[back] = b.main
	b.h.Clock.Advance(2 * time.Second)
	b.settle()
	if n := len(b.children()); n != 1 {
		t.Fatalf("a session with a member was closed as idle: %d sub-hubs", n)
	}
	if e := b.leave(b.main, back, protocol.LeaveLeft); e != nil {
		t.Fatal(e)
	}
	b.settle()
	b.h.Clock.Advance(room.BreakoutTimings.Idle)
	b.settle()
	if n := len(b.children()); n != 0 {
		t.Fatalf("%d sub-hubs after the idle close", n)
	}
	if h, ok := b.h.Manager.Get("room-a"); ok {
		var live bool
		run(t, h, func(a room.HubAccess) { live = a.BreakoutSessionExists() })
		if live {
			t.Fatal("the session record is still there")
		}
	}
}

func TestBreakoutOrphanDropsTheSavedMainState(t *testing.T) {
	b := newBO(t, room.Config{})
	c := b.cast()
	b.mustOpen(c.host, []string{"A"}, 0, true, map[string]int{
		string(c.host.pid): 0, string(c.pres.pid): 0, string(c.g1.pid): 0, string(c.g2.pid): 0,
	})
	for _, who := range []*jtClient{c.host, c.pres, c.g1, c.g2} {
		b.mustFollow(who, b.lastMove(who))
	}
	saved := func() int {
		var n int
		run(t, b.main, func(a room.HubAccess) { n = a.BreakoutSavedRoles() })
		return n
	}
	if saved() != 2 { // the host and the presenter left with reason moved
		t.Fatalf("saved roles = %d, want 2", saved())
	}
	// an empty main room is not idle while it has a session: the reaper leaves it alone
	b.h.Clock.Advance(room.BreakoutTimings.Orphan - time.Second)
	room.ReapNow(b.h.Manager)
	b.settle()
	if _, ok := b.h.Manager.Get("room-a"); !ok || saved() != 2 {
		t.Fatal("the main room was reaped or lost its saved state before the TTL")
	}
	b.h.Clock.Advance(time.Second)
	b.settle()
	if saved() != 0 {
		t.Fatalf("saved roles after the orphan TTL = %d", saved())
	}
}

func TestBreakoutSavedMainStateIsRestoredAndTheHostKeepsItsSeat(t *testing.T) {
	b := newBO(t, room.Config{})
	c := b.cast()
	b.mustOpen(c.host, []string{"A"}, 0, true, map[string]int{string(c.host.pid): 0, string(c.pres.pid): 0})
	b.mustFollow(c.host, b.lastMove(c.host))
	// the host moved away: a presenter-level member of the main room takes over, a guest never would
	var hostID room.PeerID
	run(t, b.main, func(a room.HubAccess) { hostID = a.HostID() })
	if hostID != c.pres.pid && hostID != "" {
		t.Fatalf("host = %s", hostID)
	}
	b.mustFollow(c.pres, b.lastMove(c.pres))
	// now only guests are left in the main room: nobody is made host
	run(t, b.main, func(a room.HubAccess) { hostID = a.HostID() })
	if hostID != "" {
		t.Fatalf("a guest was made host while the host was away: %s", hostID)
	}
	// both come back through their orders: the roles are what they were
	b.mustFollowBack(t, c.host)
	b.mustFollowBack(t, c.pres)
	b.mustFollow(c.host, b.lastMove(c.host))
	b.mustFollow(c.pres, b.lastMove(c.pres))
	roleOf := func(who *jtClient) protocol.Role {
		mi, _ := b.h.Manager.Member("room-a", who.pid)
		return mi.Role
	}
	if roleOf(c.host) != protocol.RoleHost || roleOf(c.pres) != protocol.RolePresenter {
		t.Fatalf("roles after the return: host=%s pres=%s", roleOf(c.host), roleOf(c.pres))
	}
	if n := func() (n int) { run(t, b.main, func(a room.HubAccess) { n = a.BreakoutSavedRoles() }); return }(); n != 0 {
		t.Fatalf("saved roles after the return = %d", n)
	}
}

// ---- state ----

func TestBreakoutStateRequestIsTheViewOfTheAsker(t *testing.T) {
	b := newBO(t, room.Config{})
	c := b.cast()
	ask := func(who *jtClient) protocol.BreakoutState {
		return boResult[protocol.BreakoutState](t, b.do(who, func(m room.MemberCmd) room.Command { return room.BreakoutStateCmd{MemberCmd: m} }))
	}
	if st := ask(c.g1); st.Active || !st.IsMain || st.Now != b.h.Clock.Now().UnixMilli() {
		t.Fatalf("no session: %+v", st)
	}
	b.mustOpen(c.host, []string{"A"}, 10, true, map[string]int{string(c.g1.pid): 0})
	b.mustFollow(c.g1, b.lastMove(c.g1))
	if st := ask(c.host); !st.Active || !st.IsManager || len(st.Rooms) != 1 || st.Now != b.h.Clock.Now().UnixMilli() {
		t.Fatalf("manager: %+v", st)
	}
	if st := ask(c.g2); !st.Active || st.IsManager || st.Rooms != nil {
		t.Fatalf("member: %+v", st)
	}
	if st := ask(c.g1); !st.Active || st.IsMain || st.Room == nil || st.Room.Name != "A" {
		t.Fatalf("in the sub-room: %+v", st)
	}
}

func TestBreakoutStatePushesAreThrottledTo100ms(t *testing.T) {
	b := newBO(t, room.Config{})
	c := b.cast()
	b.mustOpen(c.host, []string{"A"}, 0, true, nil)
	b.h.Clock.Advance(time.Second)
	b.settle()
	n0 := len(b.states(c.host)) // a manager: the members of a room get no push on a change of the members
	// two changes inside one window: a leading push now and one trailing push when the window ends
	x := b.client("X")
	y := b.client("Y")
	b.mustJoin(b.main, x)
	b.mustJoin(b.main, y)
	b.where[x], b.where[y] = b.main, b.main
	b.settle()
	if got := len(b.states(c.host)) - n0; got != 1 {
		t.Fatalf("pushes inside the window = %d, want 1", got)
	}
	b.h.Clock.Advance(room.BreakoutTimings.Throttle - time.Millisecond)
	b.settle()
	if got := len(b.states(c.host)) - n0; got != 1 {
		t.Fatalf("pushed before the window ended: %d", got)
	}
	b.h.Clock.Advance(time.Millisecond)
	b.settle()
	if got := len(b.states(c.host)) - n0; got != 2 {
		t.Fatalf("pushes after the window = %d, want 2", got)
	}
	if st := b.lastState(c.host).State; len(st.MainMembers) != 6 {
		t.Fatalf("the trailing push is stale: %d members", len(st.MainMembers))
	}
}

func TestBreakoutRoomJoinedBudgetOfTheManagerView(t *testing.T) {
	b := newBO(t, room.Config{}, func(e *jtEnv, _ *room.Deps) { e.limits.MaxParticipants = 64 })
	h := b.add("Host", rsAnon)
	names := make([]string, 20)
	assign := map[string]int{}
	var gs []*jtClient
	for i := range 40 {
		g := b.add(fmt.Sprintf("%s%02d", strings.Repeat("N", 56), i), rsAnon)
		gs = append(gs, g)
		assign[string(g.pid)] = i % 20
	}
	for i := range names {
		names[i] = strings.Repeat("R", 40)
	}
	b.mustOpen(h, names, 0, true, assign)
	for _, g := range gs {
		b.mustFollow(g, b.lastMove(g))
	}
	pres := b.client("Pres")
	pres.ident = rsPresenter()
	o := b.join(b.main, pres)
	if o.Res.Type != "room.joined" {
		t.Fatalf("join: %+v", o)
	}
	j := jtDecodeJoined(t, o.Res.Frame)
	if j.Breakout == nil || len(j.Breakout.Rooms) != 20 {
		t.Fatalf("view = %+v", j.Breakout)
	}
	raw, _ := json.Marshal(j.Breakout)
	if len(raw) > 32<<10 {
		t.Fatalf("the manager view is %d bytes, over its 32 KiB budget", len(raw))
	}
	t.Logf("manager view of 20 rooms and 41 members: %d bytes (budget 32768)", len(raw))
}
