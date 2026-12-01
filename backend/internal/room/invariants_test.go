package room_test

import (
	"errors"
	"fmt"
	"math/rand/v2"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"go.uber.org/goleak"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/room/roomtest"
)

// The concurrency invariants R1 to R13 of 01 section 3.10, each as a named test (TestInvariantR<n>_...), and the property
// test that runs random sequences of commands against a family of hubs (TestInvariantRandomSequences). Time passes only
// through the FakeClock and the hubs are synchronised with Sync: nothing here sleeps. Helpers carry the inv prefix.

// ---- helpers ----

// invRun is run for a hub that may close while the test looks at it: false when it did.
func invRun(t testing.TB, h room.RoomHub, fn func(room.HubAccess)) bool {
	t.Helper()
	cmd, reply := room.ExecCmd(fn)
	if err := h.Submit(bg(), cmd); err != nil {
		if errors.Is(err, room.ErrHubClosed) {
			return false
		}
		t.Fatalf("submit: %v", err)
	}
	ctx, cancel := ctxTimeout(5 * time.Second)
	defer cancel()
	rep, err := room.Await(ctx, h, reply)
	if err != nil {
		if errors.Is(err, room.ErrHubClosed) || errors.Is(err, room.ErrRoomGone) { // a sub-room that closed while idle
			return false
		}
		t.Fatalf("await: %v", err)
	}
	if rep.Err != nil {
		t.Fatalf("exec failed: %+v", rep.Err)
	}
	return true
}

// invMemberCmd sends a member command of c and waits for the answer. Unlike rlSubmit it reports errors instead of failing the
// test, so that goroutines other than the test's own may use it.
func (e *jtEnv) invMemberCmd(hub room.RoomHub, c *jtClient, request bool, build func(room.MemberCmd) room.Command) (room.Reply[room.MemberResult], error) {
	ch := room.NewReply[room.MemberResult]()
	base := room.MemberCmd{Session: c.sid, ID: jtUUID("01893333", e.seq.Add(1)), Reply: ch, Request: request}
	if err := hub.Submit(bg(), build(base)); err != nil {
		return room.Reply[room.MemberResult]{}, err
	}
	return room.Await(bg(), hub, ch)
}

// invJoin is e.join for a goroutine other than the test's own.
func (e *jtEnv) invJoin(hub room.RoomHub, c *jtClient) (joinOutcome, error) {
	cmd, ch := c.cmd(jtUUID("01892222", e.seq.Add(1)))
	if err := hub.Submit(bg(), cmd); err != nil {
		return joinOutcome{}, err
	}
	rep, err := room.Await(bg(), hub, ch)
	return joinOutcome{Res: rep.Value, Err: rep.Err}, err
}

// invLeave is e.leave for a goroutine other than the test's own.
func (e *jtEnv) invLeave(hub room.RoomHub, c *jtClient, reason protocol.LeaveReason) error {
	ch := room.NewReply[struct{}]()
	if err := hub.Submit(bg(), room.LeaveCmd{Session: c.sid, Reason: reason, Reply: ch}); err != nil {
		return err
	}
	rep, err := room.Await(bg(), hub, ch)
	if err != nil {
		return err
	}
	if rep.Err != nil {
		return fmt.Errorf("leave: %+v", rep.Err)
	}
	return nil
}

// invEnv reads a positive integer from the environment, def when the variable is not set.
func invEnv(t testing.TB, name string, def uint64) uint64 {
	t.Helper()
	s := os.Getenv(name)
	if s == "" {
		return def
	}
	v, err := strconv.ParseUint(s, 10, 32)
	if err != nil || v == 0 {
		t.Fatalf("%s=%q: want a positive integer", name, s)
	}
	return v
}

// invWithin runs fn and fails the test, explicitly, when it has not returned after d: a hub that blocks shows up as this message
// and not as the timeout of the whole run.
func invWithin(t testing.TB, d time.Duration, what string, fn func()) {
	t.Helper()
	done := make(chan struct{})
	go func() {
		defer close(done)
		fn()
	}()
	select {
	case <-done:
	case <-time.After(d):
		t.Fatalf("%s: no answer within %s", what, d)
	}
}

// invShutdown stops the manager of the harness as the process does and returns when it is done: the hubs with members wait one
// flush interval of the fake clock, which is advanced until the shutdown returns.
func invShutdown(t testing.TB, h *roomtest.Harness) {
	t.Helper()
	ctx, cancel := ctxTimeout(30 * time.Second)
	defer cancel()
	res := make(chan error, 1)
	go func() { res <- h.Manager.Shutdown(ctx, "invariant suite") }()
	for {
		select {
		case err := <-res:
			if err != nil {
				t.Fatalf("shutdown: %v", err)
			}
			return
		case <-time.After(time.Millisecond):
			h.Clock.Advance(time.Second)
		}
	}
}

// invPairing checks R2 on the events of a run: for every (room, peer) the events alternate peer.joined and peer.left, a left
// names the session of its joined, and nothing is left open. It returns the counts.
func invPairing(t testing.TB, evs []room.Event) (joined, left int) {
	t.Helper()
	return invPairingFail(t.Fatalf, evs)
}

// invPairingFail is invPairing with the failure reporter of the caller (the property test adds the trace of its operations).
func invPairingFail(fatalf func(string, ...any), evs []room.Event) (joined, left int) {
	type key struct {
		room room.RoomID
		peer room.PeerID
	}
	open := map[key]room.SessionID{}
	for i, ev := range evs {
		switch e := ev.(type) {
		case room.PeerJoined:
			k := key{e.Room(), e.Peer}
			if s, dup := open[k]; dup {
				fatalf("event %d: peer.joined twice for %v without a peer.left (sessions %s, %s)", i, k, s, e.Session)
			}
			open[k] = e.Session
			joined++
		case room.PeerLeft:
			k := key{e.Room(), e.Peer}
			s, ok := open[k]
			if !ok {
				fatalf("event %d: peer.left for %v (reason %s) without a peer.joined", i, k, e.Reason)
			}
			if s != e.Session {
				fatalf("event %d: peer.left of %v names the session %s, the join was %s", i, k, e.Session, s)
			}
			delete(open, k)
			left++
		}
	}
	if len(open) != 0 {
		fatalf("memberships without a peer.left at the end: %v", open)
	}
	return joined, left
}

// ---- R1: room state is accessed only from hub.run ----

func TestInvariantR1_StateIsTouchedOnlyByTheHubGoroutine(t *testing.T) {
	t.Run("no mutex guards room state", func(t *testing.T) {
		// The four files that hold a mutex are the fake-clock, the grace sink (shared with the connection goroutines by design), the
		// worker side of an AI run, and the manager (the map of hubs). A mutex anywhere else would mean state shared with the hub.
		allowed := map[string]string{"clock.go": "the clock", "grace.go": "the grace sink", "aithread.go": "the AI run worker", "manager.go": "the map of hubs"}
		files, err := filepath.Glob("*.go")
		if err != nil {
			t.Fatal(err)
		}
		for _, f := range files {
			if strings.HasSuffix(f, "_test.go") {
				continue
			}
			src, err := os.ReadFile(f)
			if err != nil {
				t.Fatal(err)
			}
			s := string(src)
			if strings.Contains(s, "sync.Mutex") || strings.Contains(s, "sync.RWMutex") || strings.Contains(s, "sync.Map") {
				if _, ok := allowed[f]; !ok {
					t.Errorf("%s uses a mutex or a sync.Map: room state belongs to the hub goroutine", f)
				}
			}
		}
	})
	t.Run("500 clients join, relay, vote and leave concurrently", func(t *testing.T) {
		const clients, inRoom = 500, 48 // the votes of one poll are bounded (64), so not all 500 are in the room at once
		e := newJT(t, room.Config{}, func(e *jtEnv, _ *room.Deps) { e.limits.MaxParticipants = clients + 100 })
		hub := e.hub("room-a")
		anchor := e.client("Anchor")
		e.mustJoin(hub, anchor)
		pollID := e.plCreated(hub, anchor, "q", []string{"a", "b", "c"}, false)
		ice := &protocol.WebRTCIce{Gen: 1, Candidate: "candidate:1"}
		sem := make(chan struct{}, inRoom)
		var wg sync.WaitGroup
		for i := range clients {
			c := e.client(fmt.Sprintf("N%03d", i))
			wg.Add(1)
			go func() {
				defer wg.Done()
				sem <- struct{}{}
				defer func() { <-sem }()
				o, err := e.invJoin(hub, c)
				if err != nil || o.Err != nil || o.Res.Type != "room.joined" {
					t.Errorf("join %d: %v %s", i, err, o)
					return
				}
				for _, step := range []struct {
					request bool
					build   func(room.MemberCmd) room.Command
				}{
					{false, func(m room.MemberCmd) room.Command {
						return room.RelayCmd{MemberCmd: m, Type: "webrtc.ice", Target: anchor.pid, Payload: ice}
					}},
					{true, func(m room.MemberCmd) room.Command {
						return room.PollVoteCmd{MemberCmd: m, PollID: pollID, Option: i % 3}
					}},
					{true, func(m room.MemberCmd) room.Command { return room.PollVoteCmd{MemberCmd: m, PollID: pollID, Option: -1} }},
				} {
					rep, err := e.invMemberCmd(hub, c, step.request, step.build)
					if err != nil || rep.Err != nil {
						t.Errorf("client %d: %v %+v", i, err, rep.Err)
						return
					}
				}
				if err := e.invLeave(hub, c, protocol.LeaveLeft); err != nil {
					t.Errorf("client %d: %v", i, err)
				}
			}()
		}
		wg.Wait()
		var members int
		var rolesErr error
		run(t, hub, func(a room.HubAccess) { members, rolesErr = a.Members(), a.CheckRoles() })
		if members != 1 || rolesErr != nil {
			t.Fatalf("members = %d (want the anchor), roles: %v", members, rolesErr)
		}
		if got := len(jtOfType(t, anchor.conn, "room.peer.joined")); got != clients {
			t.Fatalf("the anchor saw %d room.peer.joined, want %d", got, clients)
		}
		if got := len(jtOfType(t, anchor.conn, "room.peer.left")); got != clients {
			t.Fatalf("the anchor saw %d room.peer.left, want %d", got, clients)
		}
		if got := len(jtOfType(t, anchor.conn, "webrtc.ice")); got != clients {
			t.Fatalf("the anchor got %d relays, want %d", got, clients)
		}
		for _, p := range e.plList(hub, anchor) {
			if p.ID == pollID && p.TotalVotes != 0 {
				t.Fatalf("the poll keeps %d votes after every voter retracted", p.TotalVotes)
			}
		}
	})
}

// ---- R2, R3 and the rest of the model: random sequences of commands ----

// invWorld is a family of hubs (the main room and its breakout sub-rooms) driven by random commands. The model is only what the
// harness needs to choose valid commands; the truth about who is where is always read from the hubs.
type invWorld struct {
	*boEnv
	rng      *rand.Rand
	clients  []*jtClient
	lost     map[*jtClient]time.Time // sessions whose connection was dropped, and when
	moveSeen map[*jtClient]int       // breakout.move frames already followed
	sent     map[[2]room.PeerID]int  // [receiver, sender]: relays that were accepted
	opened   bool
	maxP     int
	trace    []string
}

const invGrace = 30 * time.Second // the resume grace of the signaling registry (the hub only sees the LeaveCmd that ends it)

func (w *invWorld) note(format string, args ...any) {
	w.trace = append(w.trace, fmt.Sprintf(format, args...))
}

// coverage counts the operations of the run that did something, so that a log line shows what the sequences exercised.
func (w *invWorld) coverage() string {
	var parts []string
	for _, k := range []string{" joins: {type=\"room.joined\"", "lobby.waiting", "room.denied", " leaves ", "loses its connection", " resumes ", "the grace of", " kicks ", "lobby.accept", "breakout.open", "breakout.move", "breakout.close", " follows ", " relays "} {
		n := 0
		for _, s := range w.trace {
			if strings.Contains(s, k) {
				n++
			}
		}
		parts = append(parts, fmt.Sprintf("%s=%d", strings.TrimSpace(k), n))
	}
	return strings.Join(parts, " ")
}

func (w *invWorld) failf(format string, args ...any) {
	w.t.Helper()
	from := max(0, len(w.trace)-25)
	w.t.Fatalf("%s\nlast operations:\n  %s", fmt.Sprintf(format, args...), strings.Join(w.trace[from:], "\n  "))
}

func (w *invWorld) hubs() []room.RoomHub {
	return append([]room.RoomHub{w.main}, w.children()...)
}

// locate is the hub c is a member of (a member in its grace included), nil when there is none.
func (w *invWorld) locate(c *jtClient) room.RoomHub {
	for _, h := range w.hubs() {
		if w.h.Manager.IsMember(h.ID(), c.sid) {
			return h
		}
	}
	return nil
}

func (w *invWorld) name(c *jtClient) string { return c.join.DisplayName }

// refresh brings the model back in line with the hubs: where everybody is, and who is no longer in its grace.
func (w *invWorld) refresh() {
	for _, c := range w.clients {
		h := w.locate(c)
		if h == nil {
			delete(w.where, c)
			delete(w.lost, c)
			continue
		}
		w.where[c] = h
	}
}

// check verifies R3 and the consistency of every hub: the participant limit, the roles, the lobby, nobody a member of two hubs
// and no member that the model does not know.
func (w *invWorld) check() {
	w.t.Helper()
	total := 0
	for _, h := range w.hubs() {
		var n int
		var rolesErr, lobbyErr error
		if !invRun(w.t, h, func(a room.HubAccess) { n, rolesErr, lobbyErr = a.Members(), a.CheckRoles(), a.LobbyCheck() }) {
			continue
		}
		if n > w.maxP {
			w.failf("R3: %s has %d members, the limit is %d", h.ID(), n, w.maxP)
		}
		if rolesErr != nil {
			w.failf("%s: roles: %v", h.ID(), rolesErr)
		}
		if lobbyErr != nil {
			w.failf("%s: lobby: %v", h.ID(), lobbyErr)
		}
		total += n
	}
	located := 0
	for _, c := range w.clients {
		in := 0
		for _, h := range w.hubs() {
			if w.h.Manager.IsMember(h.ID(), c.sid) {
				in++
			}
		}
		if in > 1 {
			w.failf("%s is a member of %d hubs", w.name(c), in)
		}
		located += in
	}
	if total != located {
		w.failf("the hubs hold %d members, %d clients are members", total, located)
	}
}

func (w *invWorld) hostOf(h room.RoomHub) *jtClient {
	var id room.PeerID
	if !invRun(w.t, h, func(a room.HubAccess) { id = a.HostID() }) {
		return nil
	}
	for _, c := range w.clients {
		if c.pid == id && w.where[c] == h && w.lost[c].IsZero() {
			return c
		}
	}
	return nil
}

// membersOf are the clients that are members of h and online.
func (w *invWorld) membersOf(h room.RoomHub) []*jtClient {
	var out []*jtClient
	for _, c := range w.clients {
		if w.where[c] == h && w.lost[c].IsZero() {
			out = append(out, c)
		}
	}
	return out
}

func (w *invWorld) pick(cs []*jtClient) *jtClient {
	if len(cs) == 0 {
		return nil
	}
	return cs[w.rng.IntN(len(cs))]
}

// followMoves does what the clients do with the orders they were sent: they go where the hubs told them to.
func (w *invWorld) followMoves() {
	for _, c := range w.clients {
		if w.where[c] == nil || !w.lost[c].IsZero() {
			continue
		}
		if mv := w.moves(c); len(mv) > w.moveSeen[c] {
			w.moveSeen[c] = len(mv)
			if mv[len(mv)-1].RoomID != string(w.where[c].ID()) {
				w.note("%s follows the order to %s", w.name(c), mv[len(mv)-1].RoomName)
				o := w.follow(c, mv[len(mv)-1])
				w.note("  -> %s", o)
			}
		}
	}
}

// step runs one random operation.
func (w *invWorld) step(i uint64) {
	t := w.t
	var out, online, away, anywhere []*jtClient // not in a room; members with a connection; members in their grace; members
	for _, x := range w.clients {
		switch {
		case w.where[x] == nil:
			out = append(out, x)
		case w.lost[x].IsZero():
			online = append(online, x)
			anywhere = append(anywhere, x)
		default:
			away = append(away, x)
			anywhere = append(anywhere, x)
		}
	}
	switch op := w.rng.IntN(100); {
	case op < 20: // join the main room
		c := w.pick(out)
		if c == nil {
			return
		}
		w.h.Clock.Advance(time.Second)
		c.join.BreakoutTicket = "" // a client that comes back to the main room by itself has dropped the ticket of the sub-room it was in
		o := w.join(w.main, c)
		w.note("%s joins: %s", w.name(c), o)
		switch {
		case o.Err == nil && (o.Res.Type == "room.joined" || o.Res.Type == "lobby.waiting"):
		case o.Err == nil && o.Res.Type == "room.denied" && o.Res.Denied.Reason == protocol.DenyFull:
		case o.Err != nil && o.Err.Code == protocol.CodeRoomAlreadyJoined: // a waiter that asks again
		default:
			w.failf("join: unexpected outcome %s", o)
		}
	case op < 30: // leave
		c := w.pick(anywhere)
		if c == nil {
			return
		}
		h := w.where[c]
		w.note("%s leaves %s", w.name(c), h.ID())
		if err := w.leave(h, c, protocol.LeaveLeft); err != nil {
			w.failf("leave: %+v", err)
		}
		delete(w.lost, c)
	case op < 40: // the connection is lost
		c := w.pick(online)
		if c == nil {
			return
		}
		h := w.where[c]
		w.note("%s loses its connection in %s", w.name(c), h.ID())
		if _, rep := w.grLose(h, c); rep.Err != nil {
			w.failf("conn lost: %+v", rep.Err)
		}
		w.lost[c] = w.h.Clock.Now()
	case op < 52: // resume
		c := w.pick(away)
		if c == nil {
			return
		}
		h := w.where[c]
		nc := roomtest.NewFakeConn(fmt.Sprintf("%s-r%d", c.conn.ID(), i))
		w.note("%s resumes in %s", w.name(c), h.ID())
		if rep := w.grResume(h, c, nc); rep.Err != nil {
			w.failf("resume: %+v", rep.Err)
		}
		c.conn = nc
		delete(w.lost, c)
	case op < 60: // a presenter-level member kicks another
		hubs := w.hubs()
		h := hubs[w.rng.IntN(len(hubs))]
		actor := w.hostOf(h)
		if actor == nil {
			return
		}
		target := w.pick(slices.DeleteFunc(w.membersOf(h), func(x *jtClient) bool { return x == actor }))
		if target == nil {
			return
		}
		o := w.rlSubmit(h, actor, func(m room.MemberCmd) room.Command {
			return room.KickCmd{MemberCmd: m, Target: target.pid, Reason: "invariant"}
		})
		w.note("%s kicks %s in %s: err=%+v", w.name(actor), w.name(target), h.ID(), o.Err)
		if o.Err != nil && o.Err.Code != protocol.CodeAuthForbidden {
			w.failf("kick: %+v", o.Err)
		}
	case op < 68: // the lobby: switch it, or admit the first waiter
		actor := w.hostOf(w.main)
		if actor == nil {
			return
		}
		var waiting []room.PeerID
		run(t, w.main, func(a room.HubAccess) { waiting = a.LobbyIDs() })
		if len(waiting) == 0 || w.rng.IntN(4) == 0 {
			on := w.rng.IntN(3) == 0
			o := w.rlSubmit(w.main, actor, func(m room.MemberCmd) room.Command { return room.LobbySetCmd{MemberCmd: m, Enabled: on} })
			w.note("lobby.set %v: err=%+v", on, o.Err)
			if o.Err != nil {
				w.failf("lobby.set: %+v", o.Err)
			}
			return
		}
		o := w.rlSubmit(w.main, actor, func(m room.MemberCmd) room.Command { return room.LobbyAcceptCmd{MemberCmd: m, Target: waiting[0]} })
		w.note("lobby.accept %s: err=%+v", waiting[0], o.Err)
		if o.Err != nil {
			w.failf("lobby.accept: %+v", o.Err)
		}
	case op < 80: // breakout: open, move, close
		actor := w.hostOf(w.main)
		if actor == nil {
			return
		}
		switch {
		case !w.opened:
			if len(w.membersOf(w.main)) < 2 {
				return
			}
			o := w.open(actor, []string{"A", "B"}, 0, true, nil)
			w.note("breakout.open: err=%+v", o.Err)
			w.opened = o.Err == nil
			w.settle()
		case w.rng.IntN(6) == 0:
			o := w.do(actor, func(m room.MemberCmd) room.Command { return room.BreakoutCloseCmd{MemberCmd: m} })
			w.note("breakout.close: err=%+v", o.Err)
			w.opened = o.Err != nil
			w.settle()
			w.followMoves()
		default:
			target := w.pick(slices.DeleteFunc(slices.Clone(online), func(x *jtClient) bool { return x == actor }))
			if target == nil {
				return
			}
			idx := w.rng.IntN(3) - 1
			o := w.do(actor, func(m room.MemberCmd) room.Command {
				return room.BreakoutMoveCmd{MemberCmd: m, Target: target.pid, RoomIndex: idx}
			})
			w.note("breakout.move %s to %d: err=%+v", w.name(target), idx, o.Err)
			w.settle()
			w.followMoves()
		}
	case op < 90: // a relay: inside the room it is delivered, across rooms it is peer.not_found
		from, to := w.pick(online), w.pick(anywhere)
		if from == nil || to == nil || from == to {
			return
		}
		hub := w.where[from]
		o := w.rlEvent(hub, from, rlRelay("webrtc.ice", to, &protocol.WebRTCIce{Gen: 1, Candidate: "c"}))
		same := w.where[to] == hub
		w.note("%s relays to %s (same hub: %v): err=%+v", w.name(from), w.name(to), same, o.Err)
		switch {
		case same && o.Err == nil:
			w.sent[[2]room.PeerID{to.pid, from.pid}]++
		case !same && o.Err != nil && o.Err.Code == protocol.CodePeerNotFound:
		default:
			w.failf("R11: relay (same hub %v) answered %+v", same, o.Err)
		}
	default: // time passes; the grace of the sessions that never came back ends
		d := time.Duration(1+w.rng.IntN(45)) * time.Second
		if w.rng.IntN(8) == 0 {
			d = 16 * time.Minute // longer than the wait in the lobby
		}
		w.h.Clock.Advance(d)
		w.note("time +%s", d)
		for _, h := range w.hubs() {
			invRun(t, h, func(room.HubAccess) {})
		}
		w.refresh()
		for _, x := range w.clients {
			at, ok := w.lost[x]
			if !ok || w.h.Clock.Now().Sub(at) < invGrace {
				continue
			}
			w.note("the grace of %s ends", w.name(x))
			if err := w.leave(w.where[x], x, protocol.LeaveTimeout); err != nil {
				w.failf("grace end: %+v", err)
			}
			delete(w.lost, x)
		}
	}
}

// TestInvariantRandomSequences runs random commands (join, leave, connection lost, resume, kick, lobby admit, breakout move,
// relay, time, and at the end the shutdown) against a family of hubs and checks, after every step: R3, the roles, the lobby and
// the membership; and at the end: R2 (every membership has one peer.joined and one peer.left), R8 and R11.
func TestInvariantRandomSequences(t *testing.T) {
	seeds, steps := uint64(12), uint64(260)
	if testing.Short() {
		seeds, steps = 4, 160
	}
	// To go deeper, or to replay one failure (the name of the subtest is the seed): AEDES_INV_SEEDS, AEDES_INV_STEPS, AEDES_INV_SEED_FIRST.
	seeds = invEnv(t, "AEDES_INV_SEEDS", seeds)
	steps = invEnv(t, "AEDES_INV_STEPS", steps)
	first := invEnv(t, "AEDES_INV_SEED_FIRST", 1)
	for seed := first; seed < first+seeds; seed++ {
		t.Run(fmt.Sprintf("seed%d", seed), func(t *testing.T) {
			const maxParticipants = 4
			b := newBO(t, room.Config{EventQueue: 1 << 16}, func(e *jtEnv, _ *room.Deps) { e.limits.MaxParticipants = maxParticipants })
			w := &invWorld{
				boEnv: b, rng: rand.New(rand.NewPCG(seed, 2810)), maxP: maxParticipants,
				lost: map[*jtClient]time.Time{}, moveSeen: map[*jtClient]int{}, sent: map[[2]room.PeerID]int{},
			}
			for i := range 9 {
				w.clients = append(w.clients, b.client(fmt.Sprintf("C%d", i)))
			}
			for i := range steps {
				w.refresh()
				w.step(i)
				w.settle()
				w.refresh()
				w.check()
			}
			hubs := w.hubs()

			// R11: whatever arrived came from a member of the same hub, and never more than was accepted
			for _, c := range w.clients {
				got := map[string]int{}
				for _, env := range jtOfType(t, c.conn, "webrtc.ice") {
					got[env.SenderID]++
				}
				for from, n := range got {
					if n > w.sent[[2]room.PeerID{c.pid, room.PeerID(from)}] {
						w.failf("R11: %s got %d relays from %s, %d were accepted", w.name(c), n, from, w.sent[[2]room.PeerID{c.pid, room.PeerID(from)}])
					}
				}
			}

			// the shutdown: every membership ends exactly once
			w.note("shutdown")
			invShutdown(t, b.h)
			for _, h := range hubs {
				if err := h.Submit(bg(), room.Sync{}); !errors.Is(err, room.ErrHubClosed) { // R8
					w.failf("R8: Submit to %s after the shutdown = %v", h.ID(), err)
				}
			}
			if d := b.h.Metrics.EventsDropped.Load(); d != 0 {
				w.failf("%d events were dropped: the check of the pairing would be incomplete", d)
			}
			joined, left := invPairingFail(w.failf, b.h.Events.Events())
			if joined != left {
				w.failf("%d peer.joined, %d peer.left", joined, left)
			}
			t.Logf("seed %d: %d memberships, %d hubs; %s", seed, joined, len(hubs), w.coverage())
		})
	}
}

// ---- R2 and R3 in a fixed script and under concurrency ----

// R2 in a scripted run: every way out of a membership (leave, kick, a grace that ends, a move, the shutdown) emits one peer.left.
func TestInvariantR2_JoinedAndLeftAreEmittedOncePerMembership(t *testing.T) {
	b := newBO(t, room.Config{EventQueue: 1 << 12})
	c := b.cast() // host, presenter, g1, g2
	b.mustOpen(c.host, []string{"A"}, 0, true, map[string]int{string(c.g2.pid): 0})
	b.mustFollow(c.g2, b.lastMove(c.g2)) // a move: left of the main room, joined of the sub-room
	if o := b.rlSubmit(b.main, c.host, func(m room.MemberCmd) room.Command {
		return room.KickCmd{MemberCmd: m, Target: c.g1.pid}
	}); o.Err != nil { // kick
		t.Fatal(o.Err)
	}
	if _, rep := b.grLose(b.main, c.pres); rep.Err != nil {
		t.Fatal(rep.Err)
	}
	b.h.Clock.Advance(invGrace)
	if err := b.leave(b.main, c.pres, protocol.LeaveTimeout); err != nil { // the end of the grace
		t.Fatal(err)
	}
	if err := b.leave(b.main, c.host, protocol.LeaveLeft); err != nil { // leave
		t.Fatal(err)
	}
	b.settle()
	invShutdown(t, b.h) // g2 is still in the sub-room
	joined, left := invPairing(t, b.h.Events.Events())
	if joined != 5 || left != 5 { // host, pres, g1, g2 in the main room, g2 in the sub-room
		t.Fatalf("%d peer.joined, %d peer.left, want 5 each", joined, left)
	}
}

// R3 under concurrency: twelve clients ask for three places at the same time.
func TestInvariantR3_ParticipantLimitHoldsUnderConcurrentJoins(t *testing.T) {
	const asking, places = 12, 3
	e := newJT(t, room.Config{}, func(e *jtEnv, _ *room.Deps) { e.limits.MaxParticipants = places })
	hub := e.hub("room-a")
	var joined, full atomic.Int32
	start := make(chan struct{})
	var wg sync.WaitGroup
	for i := range asking {
		c := e.client(fmt.Sprintf("J%02d", i))
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			o, err := e.invJoin(hub, c)
			switch {
			case err != nil || o.Err != nil:
				t.Errorf("join: %v %s", err, o)
			case o.Res.Type == "room.joined":
				joined.Add(1)
			case o.Res.Type == "room.denied" && o.Res.Denied.Reason == protocol.DenyFull:
				full.Add(1)
			default:
				t.Errorf("join: %s", o)
			}
		}()
	}
	close(start)
	wg.Wait()
	var members int
	run(t, hub, func(a room.HubAccess) { members = a.Members() })
	if joined.Load() != places || full.Load() != asking-places || members != places {
		t.Fatalf("joined %d, denied as full %d, members %d; want %d, %d, %d", joined.Load(), full.Load(), members, places, asking-places, places)
	}
}

// ---- R4: one first joiner presenter ----

func TestInvariantR4_OneFirstJoinerPresenterUnderConcurrentJoins(t *testing.T) {
	const joiners = 100
	e := newJT(t, room.Config{}, func(e *jtEnv, _ *room.Deps) { e.limits.MaxParticipants = joiners + 8 })
	hub := e.hub("room-a")
	start := make(chan struct{})
	var wg sync.WaitGroup
	for i := range joiners {
		c := e.client(fmt.Sprintf("P%03d", i))
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			if o, err := e.invJoin(hub, c); err != nil || o.Err != nil || o.Res.Type != "room.joined" {
				t.Errorf("join %d: %v %s", i, err, o)
			}
		}()
	}
	close(start)
	wg.Wait()
	// the one after them sees everybody else with the role the hub gave
	last := e.client("Last")
	j := e.mustJoin(hub, last)
	if len(j.Peers) != joiners {
		t.Fatalf("the snapshot lists %d peers, want %d", len(j.Peers), joiners)
	}
	var hosts, presenters int
	var host protocol.PeerInfo
	for _, p := range j.Peers {
		switch p.Role {
		case protocol.RoleHost:
			hosts++
			host = p
		case protocol.RolePresenter:
			presenters++
		}
	}
	if j.Self.Role != protocol.RoleGuest || hosts != 1 || presenters != 0 {
		t.Fatalf("hosts = %d, presenters = %d, role of the last = %s: want exactly one presenter-level member, the first joiner", hosts, presenters, j.Self.Role)
	}
	var hostID room.PeerID
	var rolesErr error
	run(t, hub, func(a room.HubAccess) { hostID, rolesErr = a.HostID(), a.CheckRoles() })
	if rolesErr != nil || string(hostID) != host.PeerID {
		t.Fatalf("hostID = %s (roles: %v), the snapshot says %s", hostID, rolesErr, host.PeerID)
	}
}

// ---- R5: one vote per peer per poll ----

func TestInvariantR5_OneVotePerPeerPerPoll(t *testing.T) {
	seeds := uint64(6)
	if testing.Short() {
		seeds = 2
	}
	const members, polls, options = 12, 3, 3
	for seed := uint64(1); seed <= seeds; seed++ {
		t.Run(fmt.Sprintf("seed%d", seed), func(t *testing.T) {
			e, hub, cs := plSetup(t, room.Config{}, plNames(members)...)
			rng := rand.New(rand.NewPCG(seed, 77))
			ids := make([]string, polls)
			for p := range ids {
				ids[p] = e.plCreated(hub, cs[0], fmt.Sprintf("q%d", p), []string{"a", "b", "c"}, p == 1)
			}
			model := make([]map[int]int, polls) // poll -> voter -> option
			for p := range model {
				model[p] = map[int]int{}
			}
			closed := -1
			verify := func(step int) {
				for _, c := range cs {
					for _, v := range e.plList(hub, c) {
						p := slices.Index(ids, v.ID)
						if p < 0 {
							t.Fatalf("step %d: unknown poll %s", step, v.ID)
						}
						voter := slices.Index(cs, c)
						want := -1
						if o, ok := model[p][voter]; ok {
							want = o
						}
						counts := make([]int, options)
						for _, o := range model[p] {
							counts[o]++
						}
						if v.MyVote != want || v.TotalVotes != len(model[p]) || !slices.Equal(plCounts(v), counts) || v.Open != (p != closed) {
							t.Fatalf("step %d: poll %d as seen by voter %d: myVote %d total %d counts %v open %v; model: myVote %d total %d counts %v",
								step, p, voter, v.MyVote, v.TotalVotes, plCounts(v), v.Open, want, len(model[p]), counts)
						}
					}
				}
			}
			for step := range 400 {
				if step == 250 {
					plAck(t, e.plClose(hub, cs[0], ids[2]))
					closed = 2
				}
				voter, p, opt := rng.IntN(members), rng.IntN(polls), rng.IntN(options+3)-2 // -2 and 3, 4 are invalid; -1 retracts
				o := e.plVote(hub, cs[voter], ids[p], opt)
				switch {
				case p == closed:
					plWant(t, o, protocol.CodePollClosed)
				case opt < -1 || opt >= options:
					plWant(t, o, protocol.CodePollInvalidOption)
				default:
					plAck(t, o)
					if opt == -1 {
						delete(model[p], voter)
					} else {
						model[p][voter] = opt
					}
				}
				if step%40 == 0 {
					verify(step)
				}
			}
			verify(400)
		})
	}
}

// ---- R6: stale timers never mutate state ----

func TestInvariantR6_StaleTimersNeverMutateState(t *testing.T) {
	t.Run("a rescheduled or cancelled timer does not fire at its old deadline", func(t *testing.T) {
		h := roomtest.NewHarness(t, room.Config{IdleTTL: 24 * time.Hour}) // the room must outlive the hour that passes below
		hub := newHub(t, h, "r1")
		fired := 0
		run(t, hub, func(a room.HubAccess) {
			a.Handle(room.TimerUser, func() { fired++ })
			a.Schedule(room.TimerUser, 10*time.Second)
			a.Schedule(room.TimerUser, 30*time.Second) // replaces the first
		})
		count := func() (n int) { run(t, hub, func(room.HubAccess) { n = fired }); return }
		h.Clock.Advance(15 * time.Second) // past the first deadline
		roomtest.Sync(t, hub)
		if n := count(); n != 0 {
			t.Fatalf("the replaced timer fired (%d)", n)
		}
		h.Clock.Advance(20 * time.Second) // past the second
		roomtest.Sync(t, hub)
		if n := count(); n != 1 {
			t.Fatalf("the timer fired %d times, want 1", n)
		}
		run(t, hub, func(a room.HubAccess) {
			a.Schedule(room.TimerUser, 10*time.Second)
			a.Cancel(room.TimerUser)
		})
		h.Clock.Advance(time.Hour)
		roomtest.Sync(t, hub)
		if n := count(); n != 1 {
			t.Fatalf("a cancelled timer fired (%d)", n)
		}
	})
	t.Run("a firing already queued when the timer is replanned is ignored", func(t *testing.T) {
		h := roomtest.NewHarness(t, room.Config{IdleTTL: 24 * time.Hour})
		hub := newHub(t, h, "r1")
		var fired atomic.Int32
		run(t, hub, func(a room.HubAccess) {
			a.Handle(room.TimerUser, func() { fired.Add(1) })
			a.Schedule(room.TimerUser, 10*time.Second)
			// the hub is busy in this command: the clock fires the callback, which queues the firing, and only then the
			// timer is replanned: when the hub dequeues the firing, its generation is old
			h.Clock.Advance(10 * time.Second)
			a.Schedule(room.TimerUser, 30*time.Second)
		})
		roomtest.Sync(t, hub) // processes the queued firing
		if n := fired.Load(); n != 0 {
			t.Fatalf("the firing queued before the replan ran the handler (%d)", n)
		}
		h.Clock.Advance(29 * time.Second) // 1 s before the new deadline
		roomtest.Sync(t, hub)
		if n := fired.Load(); n != 0 {
			t.Fatalf("the timer fired before its new deadline (%d)", n)
		}
		h.Clock.Advance(time.Second)
		roomtest.Sync(t, hub)
		if n := fired.Load(); n != 1 {
			t.Fatalf("the timer fired %d times at its new deadline, want 1", n)
		}
	})
	t.Run("the lobby wait follows the waiter that is first now", func(t *testing.T) {
		x := newLB(t, lbOpts{cfg: room.Config{LobbyMaxWait: 10 * time.Minute}})
		w1 := x.wait("W1") // its wait ends at +10 min
		x.h.Clock.Advance(4 * time.Minute)
		w2 := x.wait("W2") // ends at +14 min
		if err := x.leave(x.hub, w1, protocol.LeaveLeft); err != nil {
			t.Fatal(err)
		}
		x.h.Clock.Advance(7 * time.Minute) // +11 min: the deadline that W1 had is behind us
		roomtest.Sync(t, x.hub)
		if len(x.waiting()) != 1 || len(jtOfType(t, w2.conn, "lobby.rejected")) != 0 {
			t.Fatalf("the stale timer of the departed waiter ended the wait of W2: waiting %v", x.waiting())
		}
		x.h.Clock.Advance(4 * time.Minute) // +15 min
		roomtest.Sync(t, x.hub)
		if len(x.waiting()) != 0 || len(jtOfType(t, w2.conn, "lobby.rejected")) != 1 {
			t.Fatalf("the wait of W2 did not end at its own deadline: waiting %v", x.waiting())
		}
	})
}

// ---- R7: the hub never blocks on a slow consumer or on bcrypt ----

func TestInvariantR7_HubNeverBlocksOnASlowConsumerOrOnBcrypt(t *testing.T) {
	t.Run("a slow consumer is closed with 4008 and the room keeps serving", func(t *testing.T) {
		e := newJT(t, room.Config{})
		hub := e.hub("room-a")
		cs := e.rlRoom(hub, "Host", "Slow", "Fast")
		cs[1].conn.SetSendOK(false)
		for i := range 5 { // each poll is a push to everybody
			e.plCreated(hub, cs[0], fmt.Sprintf("q%d", i), []string{"a", "b"}, false)
		}
		if !hasClose(cs[1].conn, protocol.CloseSlowConsumer) {
			t.Fatalf("the slow consumer was not closed with 4008: %+v", cs[1].conn.Closes())
		}
		if len(jtOfType(t, cs[2].conn, "poll.update")) != 5 || len(cs[2].conn.Closes()) != 0 {
			t.Fatalf("the fast member got %d poll.update, closes %+v", len(jtOfType(t, cs[2].conn, "poll.update")), cs[2].conn.Closes())
		}
		if e.h.Metrics.SendsDropped.Load() == 0 {
			t.Fatal("the failed sends were not counted")
		}
		roomtest.Sync(t, hub)
	})
	t.Run("a parked bcrypt comparison does not stop the hub", func(t *testing.T) {
		x := newAC(t, acOpts{})
		hub, host := x.acRoom("room-a")
		guest := x.client("Guest")
		x.mustJoin(hub, guest)
		x.mustAck(x.lock(hub, host, "pw"))
		x.pool.HoldVerify()
		j := x.startJoin(hub, x.client("Bob"), "pw")
		x.pool.WaitHeld()
		// commands of other members, a Sync and a relay are served while the comparison is held
		x.mustAck(x.rlSubmit(hub, guest, func(m room.MemberCmd) room.Command { return room.RenameCmd{MemberCmd: m, DisplayName: "Gus"} }))
		if o := x.rlEvent(hub, guest, rlRelay("webrtc.ice", host, &protocol.WebRTCIce{Gen: 1, Candidate: "c"})); o.Err != nil {
			t.Fatalf("relay: %+v", o.Err)
		}
		roomtest.Sync(t, hub)
		j.pending(t)
		x.pool.ReleaseVerify()
		acWantJoined(t, j.wait(t))
	})
}

// ---- R8: Submit after termination returns ErrHubClosed, never panics ----

func TestInvariantR8_SubmitAfterTerminationIsErrHubClosedUnderRace(t *testing.T) {
	h := roomtest.NewHarness(t, room.Config{HubQueue: 4})
	var hubs []room.RoomHub
	for i := range 4 {
		hubs = append(hubs, newHub(t, h, room.RoomID(fmt.Sprintf("r%d", i))))
	}
	var wg sync.WaitGroup
	for _, hub := range hubs {
		for range 4 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for {
					select {
					case <-hub.Done():
						// the hub has finished: every later attempt says so
						if err := hub.Submit(bg(), room.Sync{}); !errors.Is(err, room.ErrHubClosed) {
							t.Errorf("Submit after Done = %v", err)
						}
						if err := hub.TrySubmit(room.Sync{}); !errors.Is(err, room.ErrHubClosed) {
							t.Errorf("TrySubmit after Done = %v", err)
						}
						return
					default:
					}
					reply := room.NewReply[struct{}]()
					ctx, cancel := ctxTimeout(time.Second)
					err := hub.Submit(ctx, room.Sync{Reply: reply})
					if err == nil {
						_, err = room.Await(ctx, hub, reply)
					}
					cancel()
					if err != nil && !errors.Is(err, room.ErrHubClosed) && !errors.Is(err, room.ErrHubBusy) {
						t.Errorf("Submit/Await = %v", err)
						return
					}
					if err := hub.TrySubmit(room.Sync{}); err != nil && !errors.Is(err, room.ErrHubClosed) && !errors.Is(err, room.ErrHubBusy) {
						t.Errorf("TrySubmit = %v", err)
						return
					}
				}
			}()
		}
	}
	runtime.Gosched()
	invShutdown(t, h)
	wg.Wait()
	for _, hub := range hubs {
		waitDone(t, hub)
	}
}

// ---- R9: no goroutine leaks after room close, connection close and shutdown ----

func TestInvariantR9_NoGoroutineSurvivesTheShutdown(t *testing.T) {
	opt := goleak.IgnoreCurrent() // what other tests of the package left alive is not this test's
	b := newBO(t, room.Config{})
	c := b.cast()
	b.mustOpen(c.host, []string{"A"}, 0, true, map[string]int{string(c.g1.pid): 0})
	b.mustFollow(c.g1, b.lastMove(c.g1))
	if _, rep := b.grLose(b.main, c.g2); rep.Err != nil { // a member in its grace
		t.Fatal(rep.Err)
	}
	if _, _, err := b.h.Manager.GetOrCreate(bg(), "other", true, room.CreateOptions{}); err != nil { // an empty room
		t.Fatal(err)
	}
	invShutdown(t, b.h)
	goleak.VerifyNone(t, opt) // the manager, the hubs, the reaper and the event pump end with Shutdown (VerifyNone retries for a while)
}

// ---- R10: the reaper never deletes a hub that has members or a newer hub ----

func TestInvariantR10_ReaperNeverRemovesAHubWithMembers(t *testing.T) {
	h := roomtest.NewHarness(t, room.Config{IdleTTL: time.Millisecond, ReaperInterval: time.Millisecond})
	add := func(id room.RoomID, peer string) (rep room.Reply[struct{}], err error) {
		conn := roomtest.NewFakeConn("c-" + peer)
		return room.Request(bg(), h.Manager, id, true, room.CreateOptions{}, func(r chan room.Reply[struct{}]) room.Command {
			return room.ExecCmdReply(func(a room.HubAccess) { a.AddPeer(room.PeerID(peer), room.SessionID(peer), conn) }, r)
		})
	}
	if rep, err := add("keep", "anchor"); err != nil || rep.Err != nil {
		t.Fatalf("anchor: %v %+v", err, rep.Err)
	}
	keep, _ := h.Manager.Get("keep")

	stop := make(chan struct{})
	ticks := make(chan struct{})
	go func() { // the reaper ticks every millisecond of fake time, as fast as the machine goes
		defer close(ticks)
		for {
			select {
			case <-stop:
				return
			default:
				h.Clock.Advance(time.Millisecond)
				runtime.Gosched()
			}
		}
	}()
	var wg sync.WaitGroup
	for w := range 12 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			id := room.RoomID(fmt.Sprintf("room-%d", w%3)) // three rooms under contention
			for i := range 100 {
				peer := fmt.Sprintf("w%d-%d", w, i)
				if rep, err := add(id, peer); err != nil || rep.Err != nil {
					t.Errorf("admission lost (no ErrRoomNotFound is allowed for a creator): %v %+v", err, rep.Err)
					return
				}
				if !h.Manager.IsMember(id, room.SessionID(peer)) {
					t.Errorf("member %s vanished right after the join", peer)
					return
				}
				_, _ = room.Request(bg(), h.Manager, id, true, room.CreateOptions{}, func(r chan room.Reply[struct{}]) room.Command {
					return room.ExecCmdReply(func(a room.HubAccess) { a.RemovePeer(room.PeerID(peer), protocol.LeaveLeft) }, r)
				})
			}
		}()
	}
	wg.Wait()
	close(stop)
	<-ticks
	select {
	case <-keep.Done():
		t.Fatal("the reaper closed the hub that has a member")
	default:
	}
	if got, ok := h.Manager.Get("keep"); !ok || got != keep || !h.Manager.IsMember("keep", "anchor") {
		t.Fatal("the anchor was lost: the hub or its member is gone")
	}
}

// ---- R11: relays never cross rooms ----

func TestInvariantR11_RelayNeverCrossesRoomsOrHubsOfTheFamily(t *testing.T) {
	t.Run("two rooms", func(t *testing.T) {
		e := newJT(t, room.Config{})
		ha, hb := e.hub("room-a"), e.hub("room-b")
		a := e.rlRoom(ha, "Alice", "Bob")
		x := e.rlRoom(hb, "Xenia")[0]
		mark := rlMark(x, a[1])
		o := e.rlEvent(ha, a[0], rlRelay("webrtc.offer", x, rlOffer()))
		if o.Err == nil || o.Err.Code != protocol.CodePeerNotFound {
			t.Fatalf("relay to a peer of another room: %+v", o.Err)
		}
		rlQuiet(t, []*jtClient{x, a[1]}, mark)
		if o := e.rlEvent(ha, a[0], rlRelay("webrtc.offer", a[1], rlOffer())); o.Err != nil { // inside the room it works
			t.Fatalf("relay inside the room: %+v", o.Err)
		}
	})
	t.Run("the main room and a sub-room of its session", func(t *testing.T) {
		b := newBO(t, room.Config{})
		c := b.cast()
		b.mustOpen(c.host, []string{"A"}, 0, true, map[string]int{string(c.g1.pid): 0})
		b.mustFollow(c.g1, b.lastMove(c.g1))
		mark := rlMark(c.g1, c.g2)
		for _, from := range []*jtClient{c.host, c.g2} { // main -> sub-room
			o := b.rlEvent(b.main, from, rlRelay("webrtc.ice", c.g1, &protocol.WebRTCIce{Gen: 1, Candidate: "c"}))
			if o.Err == nil || o.Err.Code != protocol.CodePeerNotFound {
				t.Fatalf("main -> sub-room: %+v", o.Err)
			}
		}
		o := b.rlEvent(b.where[c.g1], c.g1, rlRelay("webrtc.ice", c.g2, &protocol.WebRTCIce{Gen: 1, Candidate: "c"})) // sub-room -> main
		if o.Err == nil || o.Err.Code != protocol.CodePeerNotFound {
			t.Fatalf("sub-room -> main: %+v", o.Err)
		}
		rlQuiet(t, []*jtClient{c.g1, c.g2}, mark)
	})
}

// ---- R12: parent and child hubs cannot deadlock ----

func TestInvariantR12_FullQueueOfTheChildNeverStopsTheParent(t *testing.T) {
	b := newBO(t, room.Config{HubQueue: 8})
	c := b.cast()
	b.mustOpen(c.host, []string{"A"}, 0, true, map[string]int{string(c.g1.pid): 0})
	b.mustFollow(c.g1, b.lastMove(c.g1))
	sub := b.where[c.g1]
	mark := rlMark(c.g1)[0]
	release := boBlock(t, sub)
	boFill(t, sub)
	zero := 0
	// the parent answers at once, however much it has to tell the child
	var bc, relay rlOut
	invWithin(t, 5*time.Second, "R12: the parent while the queue of the child is full", func() {
		bc = b.do(c.host, func(m room.MemberCmd) room.Command {
			return room.BreakoutBroadcastCmd{MemberCmd: m, Message: "hello", RoomIndex: &zero}
		})
		relay = b.rlEvent(b.main, c.host, rlRelay("webrtc.ice", c.g2, &protocol.WebRTCIce{Gen: 1, Candidate: "c"}))
	})
	if r := boResult[protocol.BreakoutBroadcastResult](t, bc); r.Delivered != 1 {
		t.Fatalf("delivered = %d", r.Delivered)
	}
	if relay.Err != nil {
		t.Fatalf("the parent stopped serving its own members: %+v", relay.Err)
	}
	roomtest.Sync(t, b.main) // bounded by 5 s inside
	if got := len(rlSince(t, c.g1, mark)); got != 0 {
		t.Fatalf("the stuck child delivered %d frames", got)
	}
	release()
	for range 20 { // the retries of the parent run on its clock
		b.h.Clock.Advance(room.BreakoutTimings.RetryFast)
		roomtest.Sync(t, b.main)
		roomtest.Sync(t, sub)
		if len(jtOfType(t, c.g1.conn, "breakout.message")) > 0 {
			return
		}
	}
	t.Fatal("what the parent had to tell the child never arrived after the child drained its queue")
}

// ---- R13: the event sink never blocks a hub ----

func TestInvariantR13_BlockedEventSinkNeverBlocksTheHub(t *testing.T) {
	e := newJT(t, room.Config{EventQueue: 4})
	e.h.Events.Block = make(chan struct{}) // set before the first event: the pump reads it only when one arrives
	t.Cleanup(func() { close(e.h.Events.Block) })
	hub := e.hub("room-a")
	cs := e.rlRoom(hub, "A", "B", "C")
	invWithin(t, 10*time.Second, "R13: joins and leaves while the event sink blocks", func() {
		for i := range 40 { // 80 more events against a queue of four and a sink that never returns
			c := e.client(fmt.Sprintf("D%02d", i))
			e.mustJoin(hub, c)
			if err := e.leave(hub, c, protocol.LeaveLeft); err != nil {
				t.Errorf("leave: %+v", err)
				return
			}
		}
	})
	roomtest.Sync(t, hub) // bounded by 5 s inside
	var members int
	run(t, hub, func(a room.HubAccess) { members = a.Members() })
	if members != len(cs) {
		t.Fatalf("members = %d, want %d", members, len(cs))
	}
	if e.h.Metrics.EventsDropped.Load() == 0 {
		t.Fatal("no event was dropped although the sink never returns")
	}
	if got := len(jtOfType(t, cs[0].conn, "room.peer.joined")); got != 2+40 {
		t.Fatalf("the members saw %d room.peer.joined, want %d: the hub went on with the room", got, 2+40)
	}
}
