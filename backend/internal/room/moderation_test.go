package room_test

import (
	"encoding/json"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/room/roomtest"
)

// Tests of the moderation actions, the removals and the recording notice (P2-T15): moderation.go.
// Helpers carry the mt prefix. Every frame a client receives is read back from its FakeConn.

// mtRoom is a room with the host H (the first joiner), the presenter P (an OIDC presenter) and the guests
// G1 and G2, each one second after the previous.
type mtRoom struct {
	*rsEnv
	host, pres, g1, g2 *jtClient
}

func newMT(t *testing.T, cfg room.Config, mod ...func(*jtEnv, *room.Deps)) *mtRoom {
	t.Helper()
	e := newJT(t, cfg, mod...)
	r := &mtRoom{rsEnv: &rsEnv{jtEnv: e, hub: e.hub("room-a"), names: map[string]string{}}}
	r.host = r.add("H", rsAnon)
	r.pres = r.add("P", rsPresenter())
	r.g1 = r.add("G1", rsAnon)
	r.g2 = r.add("G2", rsAnon)
	return r
}

// mod submits a member command of c.
func (r *mtRoom) mod(c *jtClient, b func(room.MemberCmd) room.Command) rlOut {
	r.t.Helper()
	return r.rlSubmit(r.hub, c, b)
}

func (r *mtRoom) action(c, target *jtClient, typ protocol.MessageType, payload protocol.Payload) rlOut {
	r.t.Helper()
	var to room.PeerID
	if target != nil {
		to = target.pid
	}
	return r.mod(c, func(b room.MemberCmd) room.Command {
		return room.ModActionCmd{MemberCmd: b, Type: typ, Target: to, Payload: payload}
	})
}

func (r *mtRoom) kick(c, target *jtClient, reason string) rlOut {
	r.t.Helper()
	return r.mod(c, func(b room.MemberCmd) room.Command {
		return room.KickCmd{MemberCmd: b, Target: target.pid, Reason: reason}
	})
}

func (r *mtRoom) ban(c, target *jtClient, reason string) rlOut {
	r.t.Helper()
	return r.mod(c, func(b room.MemberCmd) room.Command {
		return room.BanCmd{MemberCmd: b, Target: target.pid, Reason: reason}
	})
}

func (r *mtRoom) eject(c *jtClient, reason string) rlOut {
	r.t.Helper()
	return r.mod(c, func(b room.MemberCmd) room.Command { return room.EjectAllCmd{MemberCmd: b, Reason: reason} })
}

func (r *mtRoom) notice(c *jtClient, active bool, text string) rlOut {
	r.t.Helper()
	return r.mod(c, func(b room.MemberCmd) room.Command {
		return room.RecordingNoticeCmd{MemberCmd: b, Notice: protocol.RecordingNotice{Active: active, Text: text}}
	})
}

// result decodes ack.result of a successful answer.
func mtResult(t *testing.T, o rlOut) protocol.ModerationResult {
	t.Helper()
	if o.Err != nil {
		t.Fatalf("the request failed: %+v", o.Err)
	}
	ack := jtDecode[protocol.Ack](t, jtEnvelope(t, o.Res.Frame).Payload)
	if !ack.OK {
		t.Fatalf("ack = %+v", ack)
	}
	var res protocol.ModerationResult
	if len(ack.Result) > 0 {
		res = jtDecode[protocol.ModerationResult](t, ack.Result)
	}
	return res
}

func mtCode(t *testing.T, o rlOut, want protocol.ErrorCode) {
	t.Helper()
	if o.Err == nil || o.Err.Code != want {
		t.Fatalf("answer = %+v err = %+v, want %s", o.Res.Type, o.Err, want)
	}
}

func (r *mtRoom) name(id string) string {
	if n, ok := r.names[id]; ok {
		return n
	}
	return "?" + id
}

// seen renders the frames c received after its mark, one short line each.
func (r *mtRoom) seen(c *jtClient, since int) []string {
	r.t.Helper()
	var out []string
	for _, env := range rlSince(r.t, c, since) {
		switch {
		case env.AckOf != "":
			out = append(out, "ack")
		case env.Type == "room.peer.left":
			p := jtDecode[protocol.RoomPeerLeft](r.t, env.Payload)
			out = append(out, "left:"+r.name(p.PeerID)+":"+string(p.Reason))
		case env.Type == "session.kicked":
			p := jtDecode[protocol.SessionKicked](r.t, env.Payload)
			out = append(out, fmt.Sprintf("kicked:%s:banned=%v", p.Kind, p.Banned))
		case strings.HasPrefix(string(env.Type), "moderation."):
			out = append(out, fmt.Sprintf("%s from=%s", env.Type, r.name(env.SenderID)))
		default:
			out = append(out, string(env.Type))
		}
	}
	return out
}

// join makes a new session with the same clientUuid as c (a rejoin of the same browser).
func (r *mtRoom) rejoin(c *jtClient, ident auth.ConnectIdentity) joinOutcome {
	r.t.Helper()
	n := r.client(c.join.DisplayName + "-again")
	n.uuid, n.join.ClientUUID, n.ident = c.uuid, c.uuid, ident
	return r.join(r.hub, n)
}

// fresh makes a new session with a new clientUuid and the given identity.
func (r *mtRoom) fresh(name string, ident auth.ConnectIdentity) joinOutcome {
	r.t.Helper()
	n := r.client(name)
	n.ident = ident
	return r.join(r.hub, n)
}

func (r *mtRoom) isMember(c *jtClient) bool {
	_, ok := r.h.Manager.Member(r.hub.ID(), c.pid)
	return ok
}

// ---- mute, hide, stop_screen, noise_suppression ----

var mtActions = []struct {
	typ     protocol.MessageType
	payload func() protocol.Payload
}{
	{"moderation.mute", func() protocol.Payload { return &protocol.ModerationMute{} }},
	{"moderation.hide", func() protocol.Payload { return &protocol.ModerationHide{} }},
	{"moderation.stop_screen", func() protocol.Payload { return &protocol.ModerationStopScreen{} }},
	{"moderation.noise_suppression", func() protocol.Payload { return &protocol.ModerationNoiseSuppression{Enabled: true} }},
}

// One target: only the target gets the copy (senderId = the moderator, the id of the request, the target in the
// envelope), the others and the sender get nothing but the ack, and ack.result lists the target.
func TestModerationActionDeliveredToTheTargetOnly(t *testing.T) {
	for _, tc := range mtActions {
		t.Run(string(tc.typ), func(t *testing.T) {
			r := newMT(t, room.Config{})
			m := rlMark(r.host, r.pres, r.g1, r.g2)
			o := r.action(r.pres, r.g1, tc.typ, tc.payload())
			res := mtResult(t, o)
			if len(res.Affected) != 1 || res.Affected[0] != string(r.g1.pid) || res.Banned {
				t.Fatalf("result = %+v", res)
			}
			rlQuiet(t, []*jtClient{r.host, r.g2}, []int{m[0], m[3]})
			if got := r.seen(r.pres, m[1]); len(got) != 1 || got[0] != "ack" {
				t.Fatalf("the moderator saw %v", got)
			}
			got := rlSince(t, r.g1, m[2])
			if len(got) != 1 || got[0].Type != tc.typ || got[0].SenderID != string(r.pres.pid) || got[0].TargetPeerID != string(r.g1.pid) || got[0].ID != o.ID {
				t.Fatalf("the target received %+v", got)
			}
			if tc.typ == "moderation.noise_suppression" {
				if p := jtDecode[protocol.ModerationNoiseSuppression](t, got[0].Payload); !p.Enabled {
					t.Fatalf("payload = %+v", p)
				}
			}
		})
	}
}

// No target: every member except the sender gets a copy; a presenter's request spares the host, the host's does not.
func TestModerationActionOnAllButTheSender(t *testing.T) {
	r := newMT(t, room.Config{})
	m := rlMark(r.host, r.pres, r.g1, r.g2)
	res := mtResult(t, r.action(r.pres, nil, "moderation.mute", &protocol.ModerationMute{}))
	if want := []string{string(r.g1.pid), string(r.g2.pid)}; fmt.Sprint(res.Affected) != fmt.Sprint(want) {
		t.Fatalf("a presenter muting all: affected = %v, want %v (the host is spared)", res.Affected, want)
	}
	rlQuiet(t, []*jtClient{r.host}, m[:1])
	for _, c := range []*jtClient{r.g1, r.g2} {
		if got := r.seen(c, m[map[*jtClient]int{r.g1: 2, r.g2: 3}[c]]); len(got) != 1 || got[0] != "moderation.mute from=P" {
			t.Fatalf("%s saw %v", r.name(string(c.pid)), got)
		}
	}
	m = rlMark(r.host, r.pres, r.g1, r.g2)
	res = mtResult(t, r.action(r.host, nil, "moderation.hide", &protocol.ModerationHide{}))
	if len(res.Affected) != 3 {
		t.Fatalf("the host hiding all: affected = %v", res.Affected)
	}
	for i, c := range []*jtClient{r.pres, r.g1, r.g2} {
		if got := r.seen(c, m[i+1]); len(got) != 1 || got[0] != "moderation.hide from=H" {
			t.Fatalf("%s saw %v", r.name(string(c.pid)), got)
		}
	}
	if got := r.seen(r.host, m[0]); len(got) != 1 || got[0] != "ack" {
		t.Fatalf("the sender saw %v", got)
	}
}

// All, with nobody to reach: a success with an empty (not null) list.
func TestModerationActionOnAllWithNobodyLeft(t *testing.T) {
	e := newRS(t, room.Config{})
	h := e.add("H", rsAnon)
	o := e.rlSubmit(e.hub, h, func(b room.MemberCmd) room.Command {
		return room.ModActionCmd{MemberCmd: b, Type: "moderation.mute", Payload: &protocol.ModerationMute{}}
	})
	if o.Err != nil || !strings.Contains(string(jtEnvelope(t, o.Res.Frame).Payload), `"affected":[]`) {
		t.Fatalf("answer = %+v %s", o.Err, jtEnvelope(t, o.Res.Frame).Payload)
	}
}

// Who may do what to whom, for every request of the family.
func TestModerationRules(t *testing.T) {
	type req struct {
		name string
		do   func(r *mtRoom, from, to *jtClient) rlOut
	}
	reqs := []req{
		{"mute", func(r *mtRoom, from, to *jtClient) rlOut {
			return r.action(from, to, "moderation.mute", &protocol.ModerationMute{})
		}},
		{"hide", func(r *mtRoom, from, to *jtClient) rlOut {
			return r.action(from, to, "moderation.hide", &protocol.ModerationHide{})
		}},
		{"stop_screen", func(r *mtRoom, from, to *jtClient) rlOut {
			return r.action(from, to, "moderation.stop_screen", &protocol.ModerationStopScreen{})
		}},
		{"noise_suppression", func(r *mtRoom, from, to *jtClient) rlOut {
			return r.action(from, to, "moderation.noise_suppression", &protocol.ModerationNoiseSuppression{})
		}},
		{"kick", func(r *mtRoom, from, to *jtClient) rlOut { return r.kick(from, to, "") }},
		{"ban", func(r *mtRoom, from, to *jtClient) rlOut { return r.ban(from, to, "") }},
	}
	for _, rq := range reqs {
		t.Run(rq.name, func(t *testing.T) {
			// a guest has no authority over anybody
			r := newMT(t, room.Config{})
			m := rlMark(r.host, r.pres, r.g2)
			mtCode(t, rq.do(r, r.g1, r.g2), protocol.CodeAuthForbidden)
			mtCode(t, rq.do(r, r.g1, r.pres), protocol.CodeAuthForbidden)
			rlQuiet(t, []*jtClient{r.host, r.pres, r.g2}, m)
			// a presenter cannot touch the host
			mtCode(t, rq.do(r, r.pres, r.host), protocol.CodeAuthForbidden)
			rlQuiet(t, []*jtClient{r.host, r.g2}, []int{m[0], m[2]})
			if !r.isMember(r.host) {
				t.Fatal("the host is gone")
			}
			// nobody targets themselves
			mtCode(t, rq.do(r, r.pres, r.pres), protocol.CodePeerSelfTarget)
			mtCode(t, rq.do(r, r.host, r.host), protocol.CodePeerSelfTarget)
			// a peer that is not in this room
			xc := r.client("X")
			r.mustJoin(r.jtEnv.hub("room-b"), xc)
			mtCode(t, rq.do(r, r.pres, xc), protocol.CodePeerNotFound)
			// the host may target a presenter and a guest
			if o := rq.do(r, r.host, r.pres); o.Err != nil {
				t.Fatalf("the host on a presenter: %+v", o.Err)
			}
			if o := rq.do(r, r.host, r.g2); o.Err != nil {
				t.Fatalf("the host on a guest: %+v", o.Err)
			}
		})
	}
}

// A waiter of the lobby is no member: not a target of any action.
func TestModerationWaiterOfTheLobbyIsNoTarget(t *testing.T) {
	e := newRS(t, room.Config{LobbyDefault: true})
	h := e.add("H", rsAnon)
	w := e.client("W")
	if o := e.join(e.hub, w); o.Res.Type != "lobby.waiting" {
		t.Fatalf("waiter: %+v", o)
	}
	rr := &mtRoom{rsEnv: e, host: h}
	mtCode(t, rr.kick(h, w, ""), protocol.CodePeerNotFound)
	mtCode(t, rr.ban(h, w, ""), protocol.CodePeerNotFound)
	mtCode(t, rr.action(h, w, "moderation.mute", &protocol.ModerationMute{}), protocol.CodePeerNotFound)
	if len(w.conn.Closes()) != 0 {
		t.Fatalf("the waiter's connection was closed: %+v", w.conn.Closes())
	}
}

// ---- kick ----

// mtConn records, in one shared log, what the hub does to a connection: the order of session.kicked and the close.
type mtConn struct {
	*roomtest.FakeConn
	mu  *sync.Mutex
	log *[]string
}

func (c mtConn) Send(f room.OutboundFrame) bool {
	var env protocol.Envelope
	typ := "?"
	if err := json.Unmarshal(f.Bytes, &env); err == nil {
		typ = string(env.Type)
	}
	c.mu.Lock()
	*c.log = append(*c.log, "send:"+typ)
	c.mu.Unlock()
	return c.FakeConn.Send(f)
}

func (c mtConn) Close(code protocol.CloseCode, reason string) {
	c.mu.Lock()
	*c.log = append(*c.log, fmt.Sprintf("close:%d:%s", code, reason))
	c.mu.Unlock()
	c.FakeConn.Close(code, reason)
}

// EndSession is what hub.endSession calls on a connection that can end its session (P2-T14): logged as the close it is.
func (c mtConn) EndSession(code protocol.CloseCode, reason string) {
	c.mu.Lock()
	*c.log = append(*c.log, fmt.Sprintf("close:%d:%s", code, reason))
	c.mu.Unlock()
	c.FakeConn.EndSession(code, reason)
}

// joinOrdered joins a new member whose connection records the order of what it is sent and closed with.
func (r *mtRoom) joinOrdered(name string) (*jtClient, func() []string) {
	r.t.Helper()
	c := r.client(name)
	var mu sync.Mutex
	var log []string
	oc := mtConn{FakeConn: c.conn, mu: &mu, log: &log}
	cmd, ch := c.cmd(fmt.Sprintf("01892222-0000-7000-8000-%012d", r.seq.Add(1)))
	cmd.Session.Conn = oc
	if err := r.hub.Submit(bg(), cmd); err != nil {
		r.t.Fatal(err)
	}
	rep, err := room.Await(bg(), r.hub, ch)
	if err != nil || rep.Err != nil || rep.Value.Type != "room.joined" {
		r.t.Fatalf("join: %+v %v", rep, err)
	}
	r.names[string(c.pid)] = name
	return c, func() []string {
		mu.Lock()
		defer mu.Unlock()
		return append([]string(nil), log...)
	}
}

// A kick removes the membership in the same command, queues session.kicked and only then closes with 4004; the
// others hear room.peer.left{kicked} before the ack of the moderator; the target does not hear its own departure.
func TestKickRemovesAtOnceAndFlushesBeforeClosing(t *testing.T) {
	r := newMT(t, room.Config{})
	v, log := r.joinOrdered("V")
	m := rlMark(r.host, r.pres, r.g1, v)
	res := mtResult(t, r.kick(r.pres, v, "off topic"))
	if len(res.Affected) != 1 || res.Affected[0] != string(v.pid) || res.Banned {
		t.Fatalf("result = %+v", res)
	}
	// the membership is gone when the answer arrives: the hub did it in the command, there is no timer
	if r.isMember(v) {
		t.Fatal("the kicked member is still a member")
	}
	// session.kicked is queued first, then the close; the close carries 4004 and the name of the code
	got := log()
	if n := len(got); n < 2 || got[n-2] != "send:session.kicked" || got[n-1] != "close:4004:kicked" {
		t.Fatalf("what the connection was done, in order: %v", got)
	}
	kicked := jtOfType(t, v.conn, "session.kicked")
	if len(kicked) != 1 {
		t.Fatalf("session.kicked frames = %d", len(kicked))
	}
	sk := jtDecode[protocol.SessionKicked](t, kicked[0].Payload)
	if sk.Kind != protocol.KickKindKick || sk.By != string(r.pres.pid) || sk.ByName != "P" || sk.Reason != "off topic" || sk.Banned {
		t.Fatalf("session.kicked = %+v", sk)
	}
	if err := sk.Validate(protocol.NewValidator()); err != nil {
		t.Fatalf("session.kicked does not validate: %v", err)
	}
	if kicked[0].AckOf != "" {
		t.Fatal("session.kicked is a push")
	}
	// the target is not told about its own departure
	for _, s := range r.seen(v, m[3]) {
		if strings.HasPrefix(s, "left:") {
			t.Fatalf("the target saw %q", s)
		}
	}
	// the others: room.peer.left{kicked}, then (the moderator) the ack
	for _, c := range []*jtClient{r.host, r.g1} {
		if got := r.seen(c, m[map[*jtClient]int{r.host: 0, r.g1: 2}[c]]); len(got) != 1 || got[0] != "left:V:kicked" {
			t.Fatalf("%s saw %v", r.name(string(c.pid)), got)
		}
	}
	if got := r.seen(r.pres, m[1]); len(got) != 2 || got[0] != "left:V:kicked" || got[1] != "ack" {
		t.Fatalf("the moderator saw %v, want the departure before the ack", got)
	}
	// the event: one PeerLeft, reason kicked
	evs := r.h.Events.Wait(t, 1+5+1)
	var left []room.PeerLeft
	for _, e := range evs {
		if pl, ok := e.(room.PeerLeft); ok {
			left = append(left, pl)
		}
	}
	if len(left) != 1 || left[0].Peer != v.pid || left[0].Reason != protocol.LeaveKicked {
		t.Fatalf("PeerLeft events = %+v", left)
	}
	// the session of the target is no member any more: a request of it is room.not_joined
	mtCode(t, r.rlSubmit(r.hub, v, func(b room.MemberCmd) room.Command {
		return room.ModActionCmd{MemberCmd: b, Type: "moderation.mute", Payload: &protocol.ModerationMute{}}
	}), protocol.CodeRoomNotJoined)
	// a kick is no ban: the same browser can come back
	if o := r.rejoin(v, rsAnon); o.Res.Type != "room.joined" {
		t.Fatalf("rejoin after a kick: %+v", o)
	}
}

// The host and presenters can be kicked by the host; a presenter kicks a presenter.
func TestKickPresenterLevelTargets(t *testing.T) {
	r := newMT(t, room.Config{})
	p2 := r.add("P2", rsPresenter())
	res := mtResult(t, r.kick(r.pres, p2, ""))
	if len(res.Affected) != 1 || r.isMember(p2) {
		t.Fatalf("result = %+v member=%v", res, r.isMember(p2))
	}
	if !hasClose(p2.conn, protocol.CloseKicked) {
		t.Fatalf("closes = %+v", p2.conn.Closes())
	}
	mtResult(t, r.kick(r.host, r.pres, ""))
	if r.isMember(r.pres) {
		t.Fatal("the presenter was not kicked by the host")
	}
}

// After a hand-over the old host is a presenter: it can no longer touch the new host, and the new host can kick it
// without a re-election (the host did not leave).
func TestKickAfterAHandOver(t *testing.T) {
	r := newMT(t, room.Config{})
	o := r.mod(r.host, func(b room.MemberCmd) room.Command {
		return room.RoleSetCmd{MemberCmd: b, Target: r.pres.pid, Role: protocol.RoleHost}
	})
	if o.Err != nil {
		t.Fatal(o.Err)
	}
	mtCode(t, r.kick(r.host, r.pres, ""), protocol.CodeAuthForbidden)
	mtResult(t, r.kick(r.pres, r.host, ""))
	if got := r.hostName(); got != "P" || r.isMember(r.host) {
		t.Fatalf("host = %q, old host a member: %v", got, r.isMember(r.host))
	}
}

// A member that cannot keep up does not stop the removal of the target, and the answer still comes.
func TestKickSlowTargetDoesNotBlockTheHub(t *testing.T) {
	r := newMT(t, room.Config{})
	r.g1.conn.SetSendOK(false)
	res := mtResult(t, r.kick(r.pres, r.g1, ""))
	if len(res.Affected) != 1 || r.isMember(r.g1) {
		t.Fatalf("result = %+v member = %v", res, r.isMember(r.g1))
	}
	// The refused Send of session.kicked closes the connection with 4008 first, and on a real connection the first code
	// wins on the wire: the client sees 4008. What must NOT depend on that is the fate of the session: modClose is
	// hub.endSession, which asks the connection to END the session (room.SessionEnder), so the signaling layer gives it
	// no grace and the resume token is dead (signaling: TestKickOfAMemberWithAFullQueueIsNotResumable end to end). The fake
	// records every call, in order: 4008 first, then the end of the session with 4004.
	closes := r.g1.conn.Closes()
	if len(closes) < 2 || closes[0].Code != protocol.CloseSlowConsumer || closes[len(closes)-1].Code != protocol.CloseKicked {
		t.Fatalf("closes = %+v", closes)
	}
	if ends := r.g1.conn.Ends(); len(ends) != 1 || ends[0].Code != protocol.CloseKicked {
		t.Fatalf("the session of the kicked member was not ended: %+v", ends)
	}
}

// A member in its resume grace has no connection to tell: it is removed, and nothing is sent on the dead one (S2).
func TestKickMemberInGraceIsRemovedWithoutASend(t *testing.T) {
	r := newMT(t, room.Config{})
	run(t, r.hub, func(a room.HubAccess) { a.SetConnection(r.g1.pid, protocol.ConnReconnecting) })
	n := len(r.g1.conn.Frames())
	res := mtResult(t, r.kick(r.pres, r.g1, ""))
	if len(res.Affected) != 1 || r.isMember(r.g1) {
		t.Fatalf("result = %+v member = %v", res, r.isMember(r.g1))
	}
	if got := len(r.g1.conn.Frames()); got != n {
		t.Fatalf("%d frames were queued on the connection of a member in grace", got-n)
	}
}

// ---- ban ----

func TestBanByClientUUID(t *testing.T) {
	r := newMT(t, room.Config{})
	m := rlMark(r.host, r.pres, r.g1, r.g2)
	res := mtResult(t, r.ban(r.pres, r.g1, "spam"))
	if len(res.Affected) != 1 || res.Affected[0] != string(r.g1.pid) || !res.Banned {
		t.Fatalf("result = %+v", res)
	}
	if got := r.seen(r.g1, m[2]); len(got) < 1 || got[len(got)-1] != "kicked:ban:banned=true" {
		t.Fatalf("the target saw %v", got)
	}
	sk := jtDecode[protocol.SessionKicked](t, jtOfType(t, r.g1.conn, "session.kicked")[0].Payload)
	if sk.Reason != "spam" || sk.By != string(r.pres.pid) {
		t.Fatalf("session.kicked = %+v", sk)
	}
	if !hasClose(r.g1.conn, protocol.CloseBanned) || hasClose(r.g1.conn, protocol.CloseKicked) {
		t.Fatalf("closes = %+v", r.g1.conn.Closes())
	}
	for _, c := range []*jtClient{r.host, r.g2} {
		if got := r.seen(c, m[map[*jtClient]int{r.host: 0, r.g2: 3}[c]]); len(got) != 1 || got[0] != "left:G1:banned" {
			t.Fatalf("%s saw %v", r.name(string(c.pid)), got)
		}
	}
	// the same browser is denied, with no detail, whatever the identity it brings (it has none)
	o := r.rejoin(r.g1, rsAnon)
	if o.Res.Type != "room.denied" || o.Res.Denied == nil || o.Res.Denied.Reason != protocol.DenyBanned || o.Res.Denied.Detail != "" {
		t.Fatalf("rejoin: %+v", o)
	}
	// somebody else is not
	if o := r.fresh("Other", rsAnon); o.Res.Type != "room.joined" {
		t.Fatalf("a stranger: %+v", o)
	}
	// the PeerLeft event says banned
	evs := r.h.Events.Wait(t, 1+5+1)
	for _, e := range evs {
		if pl, ok := e.(room.PeerLeft); ok && (pl.Peer != r.g1.pid || pl.Reason != protocol.LeaveBanned) {
			t.Fatalf("PeerLeft = %+v", pl)
		}
	}
}

// A verified identity that comes back with a new clientUuid is denied by its identity; the same subject string from
// another kind of provider is another identity.
func TestBanByVerifiedIdentity(t *testing.T) {
	r := newMT(t, room.Config{})
	v := r.add("V", jtVerifiedIdentity("oidc:https://idp.test|42", "Vera", false))
	mtResult(t, r.ban(r.host, v, ""))
	seq := 0
	for name, tc := range map[string]struct {
		ident auth.ConnectIdentity
		deny  bool
	}{
		"same subject, new clientUuid": {jtVerifiedIdentity("oidc:https://idp.test|42", "Vera", false), true},
		"another subject":              {jtVerifiedIdentity("oidc:https://idp.test|43", "Vera", false), false},
		"anonymous":                    {rsAnon, false},
		"the same string from a peer JWT": {auth.ConnectIdentity{Principal: auth.Principal{
			Subject: "oidc:https://idp.test|42", Source: auth.SourcePeerJWT, Rooms: []string{"*"}}}, false},
	} {
		t.Run(name, func(t *testing.T) {
			seq++
			o := r.fresh(fmt.Sprintf("Vx%d", seq), tc.ident)
			if tc.deny {
				if o.Res.Type != "room.denied" || o.Res.Denied.Reason != protocol.DenyBanned {
					t.Fatalf("join: %+v", o)
				}
				return
			}
			if o.Res.Type != "room.joined" {
				t.Fatalf("join: %+v", o)
			}
		})
	}
}

// A ban of a presenter-level target is a kick: banned:false, session.kicked of kind kick, 4004, nothing recorded.
func TestBanPresenterLevelTargetFallsBackToKick(t *testing.T) {
	r := newMT(t, room.Config{})
	m := rlMark(r.host, r.pres)
	res := mtResult(t, r.ban(r.host, r.pres, "x"))
	if len(res.Affected) != 1 || res.Banned {
		t.Fatalf("result = %+v", res)
	}
	if got := r.seen(r.pres, m[1]); got[len(got)-1] != "kicked:kick:banned=false" {
		t.Fatalf("the target saw %v", got)
	}
	if !hasClose(r.pres.conn, protocol.CloseKicked) || hasClose(r.pres.conn, protocol.CloseBanned) {
		t.Fatalf("closes = %+v", r.pres.conn.Closes())
	}
	if got := r.seen(r.host, m[0]); len(got) != 2 || got[0] != "left:P:kicked" {
		t.Fatalf("the host saw %v", got)
	}
	var n int
	run(t, r.hub, func(a room.HubAccess) { n = a.ModBansLen() })
	if n != 0 {
		t.Fatalf("%d bans recorded for a presenter", n)
	}
	// the presenter's browser and identity are free to come back
	if o := r.rejoin(r.pres, jtPresenterIdentity("oidc:i|again")); o.Res.Type != "room.joined" {
		t.Fatalf("rejoin: %+v", o)
	}
}

// A banned browser that is a presenter by configuration is let in (02 5.3.1 step 7), whichever way it is.
func TestBanExemptionsOfPresenters(t *testing.T) {
	ticket := func(r *mtRoom, c *jtClient) {
		tok, cl, err := r.tokens.IssueBreakoutTicket(auth.BreakoutClaims{Room: "room-a", Main: "room-a", SessionID: "s", UUID: c.uuid, Presenter: true})
		if err != nil {
			t.Fatal(err)
		}
		room.BreakoutAllowTicket(r.hub, cl)
		c.join.BreakoutTicket = tok
	}
	for _, tc := range []struct {
		name  string
		ident auth.ConnectIdentity
		prep  func(*mtRoom, *jtClient)
		let   bool
	}{
		{"a guest with the same browser", rsAnon, nil, false},
		{"a host user", jtHostUser(), nil, true},
		{"the presenter mark of a verified identity", jtPresenterIdentity("oidc:i|presenter"), nil, true},
		{"a peer JWT with the presenter claim", auth.ConnectIdentity{Principal: auth.Principal{Subject: "jwt:p", Source: auth.SourcePeerJWT, Rooms: []string{"*"}, Presenter: true}}, nil, true},
		{"the presenter service token of this room", auth.ConnectIdentity{PresenterRoom: "room-a"}, nil, true},
		{"the presenter service token of another room", auth.ConnectIdentity{PresenterRoom: "room-b"}, nil, false},
		{"a presenter breakout ticket", rsAnon, ticket, true},
		{"the mark on an anonymous principal", auth.ConnectIdentity{Principal: auth.Principal{Presenter: true}}, nil, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := newMT(t, room.Config{})
			mtResult(t, r.ban(r.host, r.g1, ""))
			n := r.client("Back")
			n.uuid, n.join.ClientUUID, n.ident = r.g1.uuid, r.g1.uuid, tc.ident
			if tc.prep != nil {
				tc.prep(r, n)
			}
			o := r.join(r.hub, n)
			if tc.let && o.Res.Type != "room.joined" || !tc.let && (o.Res.Type != "room.denied" || o.Res.Denied.Reason != protocol.DenyBanned) {
				t.Fatalf("join: %+v", o)
			}
		})
	}
}

// Being the first joiner of a room is no exemption: the ban list of a live room still holds (a rebuilt or
// busy room, an empty room that has not been reaped yet).
func TestBanFirstJoinerIsNotExempt(t *testing.T) {
	r := newMT(t, room.Config{})
	mtResult(t, r.ban(r.pres, r.g1, ""))
	for _, c := range []*jtClient{r.host, r.pres, r.g2} {
		if err := r.leave(r.hub, c, protocol.LeaveLeft); err != nil {
			t.Fatal(err)
		}
	}
	if o := r.rejoin(r.g1, rsAnon); o.Res.Type != "room.denied" {
		t.Fatalf("first joiner of the emptied room: %+v", o)
	}
}

// The ban is recorded in the command that removes the member: a rejoin that was queued behind it is denied.
func TestBanRacingRejoinIsDenied(t *testing.T) {
	r := newMT(t, room.Config{})
	n := r.client("Racer")
	n.uuid, n.join.ClientUUID = r.g1.uuid, r.g1.uuid
	_, banCh := r.rlStart(r.hub, r.pres, true, func(b room.MemberCmd) room.Command {
		return room.BanCmd{MemberCmd: b, Target: r.g1.pid}
	})
	joinCmd, joinCh := n.cmd("01892222-0000-7000-8000-00000000f001")
	if err := r.hub.Submit(bg(), joinCmd); err != nil {
		t.Fatal(err)
	}
	if rep, err := room.Await(bg(), r.hub, banCh); err != nil || rep.Err != nil {
		t.Fatalf("ban: %+v %v", rep, err)
	}
	rep, err := room.Await(bg(), r.hub, joinCh)
	if err != nil || rep.Err != nil || rep.Value.Type != "room.denied" || rep.Value.Denied.Reason != protocol.DenyBanned {
		t.Fatalf("racing join: %+v %v", rep, err)
	}
}

// The list holds room.bans_max entries (500 by default). A ban that does not fit is a kick: nothing is added,
// nothing is dropped (dropping the oldest would be a silent unban), banned:false, session.kicked of kind kick, 4004.
func TestBanListFullFallsBackToAKick(t *testing.T) {
	assertKick := func(t *testing.T, r *mtRoom, target *jtClient, res protocol.ModerationResult) {
		t.Helper()
		if len(res.Affected) != 1 || res.Banned || r.isMember(target) {
			t.Fatalf("result = %+v member = %v", res, r.isMember(target))
		}
		sk := jtDecode[protocol.SessionKicked](t, jtOfType(t, target.conn, "session.kicked")[0].Payload)
		if sk.Kind != protocol.KickKindKick || sk.Banned || !hasClose(target.conn, protocol.CloseKicked) || hasClose(target.conn, protocol.CloseBanned) {
			t.Fatalf("session.kicked = %+v closes = %+v", sk, target.conn.Closes())
		}
	}
	t.Run("default", func(t *testing.T) {
		r := newMT(t, room.Config{})
		var max int
		run(t, r.hub, func(a room.HubAccess) { max = a.ModBansMax(); a.ModSeedBans(max) })
		if max != 500 {
			t.Fatalf("bans_max = %d", max)
		}
		assertKick(t, r, r.g1, mtResult(t, r.ban(r.pres, r.g1, "")))
		var n int
		var first bool
		run(t, r.hub, func(a room.HubAccess) { n = a.ModBansLen(); first = a.ModFirstBanIs(0) })
		if n != 500 || !first {
			t.Fatalf("after the 501st ban: %d entries, the oldest is still there: %v", n, first)
		}
		if o := r.rejoin(r.g1, rsAnon); o.Res.Type != "room.joined" {
			t.Fatalf("a kick is no ban: %+v", o)
		}
	})
	t.Run("configured", func(t *testing.T) {
		r := newMT(t, room.Config{BansMax: 2})
		mtResult(t, r.ban(r.pres, r.g1, ""))
		mtResult(t, r.ban(r.pres, r.g2, ""))
		g3 := r.add("G3", rsAnon)
		assertKick(t, r, g3, mtResult(t, r.ban(r.pres, g3, "")))
		var n int
		run(t, r.hub, func(a room.HubAccess) { n = a.ModBansLen() })
		if n != 2 {
			t.Fatalf("entries = %d", n)
		}
		for _, c := range []*jtClient{r.g1, r.g2} {
			if o := r.rejoin(c, rsAnon); o.Res.Type != "room.denied" {
				t.Fatalf("an earlier ban was lost: %+v", o)
			}
		}
		if o := r.rejoin(g3, rsAnon); o.Res.Type != "room.joined" {
			t.Fatalf("the member kicked for a full list is free to come back: %+v", o)
		}
	})
	t.Run("an entry already in the list needs no room", func(t *testing.T) {
		r := newMT(t, room.Config{BansMax: 1})
		id := jtVerifiedIdentity("oidc:i|77", "V", false)
		v := r.add("V", id)
		v2 := r.client("V2") // the same browser and identity in a second session
		v2.uuid, v2.join.ClientUUID, v2.ident = v.uuid, v.uuid, id
		r.mustJoin(r.hub, v2)
		mtResult(t, r.ban(r.host, v, ""))
		if res := mtResult(t, r.ban(r.host, v2, "")); !res.Banned {
			t.Fatalf("a ban that is in the list already must stay a ban: %+v", res)
		}
		var n int
		run(t, r.hub, func(a room.HubAccess) { n = a.ModBansLen() })
		if n != 1 {
			t.Fatalf("entries = %d", n)
		}
	})
}

// The Warn of a full list names the capacity and nothing about the target: no clientUuid, no subject, no name,
// no address (canary values), and the whole log of the test is free of them.
func TestBanListFullLogCarriesNoIdentity(t *testing.T) {
	var logs rlBuf
	r := newMT(t, room.Config{BansMax: 1}, func(_ *jtEnv, d *room.Deps) {
		d.Logger = slog.New(slog.NewTextHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
	})
	const uuid, subject, name = "canary-uuid-7f3a", "canary-subject-9c1d", "CanaryPerson"
	mtResult(t, r.ban(r.pres, r.g1, "")) // the list (1 entry) is full
	n := r.client(name)
	n.uuid, n.join.ClientUUID = uuid, uuid
	n.ident = jtVerifiedIdentity("oidc:https://idp.test|"+subject, name, false)
	r.mustJoin(r.hub, n)
	if res := mtResult(t, r.ban(r.pres, n, "")); res.Banned {
		t.Fatalf("the ban of a full list took effect: %+v", res)
	}
	roomtest.Sync(t, r.hub)
	out := logs.String()
	if !strings.Contains(out, "ban_list_full") {
		t.Fatalf("no ban_list_full in the log:\n%s", out)
	}
	for _, canary := range []string{uuid, subject, name, "127.0.0.1"} {
		if strings.Contains(out, canary) {
			t.Fatalf("the log carries %q:\n%s", canary, out)
		}
	}
}

// room.ban_enabled off (Config.NoBan): moderation.ban is a kick, nothing is recorded, and step 7 denies nobody.
func TestBanDisabledFallsBackToAKickAndDeniesNobody(t *testing.T) {
	r := newMT(t, room.Config{NoBan: true})
	res := mtResult(t, r.ban(r.pres, r.g1, ""))
	if len(res.Affected) != 1 || res.Banned || r.isMember(r.g1) {
		t.Fatalf("result = %+v", res)
	}
	sk := jtDecode[protocol.SessionKicked](t, jtOfType(t, r.g1.conn, "session.kicked")[0].Payload)
	if sk.Kind != protocol.KickKindKick || sk.Banned || !hasClose(r.g1.conn, protocol.CloseKicked) {
		t.Fatalf("session.kicked = %+v closes = %+v", sk, r.g1.conn.Closes())
	}
	var n int
	run(t, r.hub, func(a room.HubAccess) { n = a.ModBansLen() })
	if n != 0 {
		t.Fatalf("%d bans recorded", n)
	}
	// step 7 denies nobody, not even a browser on a list (here put there by the test)
	run(t, r.hub, func(a room.HubAccess) { a.ModAddBan(r.g2.uuid, "") })
	if o := r.rejoin(r.g2, rsAnon); o.Res.Type != "room.joined" {
		t.Fatalf("with the bans off a listed browser was denied: %+v", o)
	}
}

// The control of the test above: with the bans on, the same listed browser is denied.
func TestBanEnabledDeniesAListedBrowser(t *testing.T) {
	r := newMT(t, room.Config{})
	run(t, r.hub, func(a room.HubAccess) { a.ModAddBan(r.g2.uuid, "") })
	if o := r.rejoin(r.g2, rsAnon); o.Res.Type != "room.denied" || o.Res.Denied.Reason != protocol.DenyBanned {
		t.Fatalf("join: %+v", o)
	}
}

// An identity that is not a verified one (a service token carries a subject but grants a capability) is no
// identity of the ban: it is neither recorded nor compared, so only the clientUuid counts.
func TestBanServiceTokenIdentityIsNoSubject(t *testing.T) {
	svc := auth.ConnectIdentity{Principal: auth.Principal{Subject: "svc:capability", Source: auth.SourceServiceToken}}
	r := newMT(t, room.Config{})
	v := r.add("V", svc)
	mtResult(t, r.ban(r.host, v, ""))
	if o := r.fresh("V2", svc); o.Res.Type != "room.joined" {
		t.Fatalf("the same service-token principal under a new clientUuid was denied: %+v", o)
	}
	if o := r.rejoin(v, rsAnon); o.Res.Type != "room.denied" {
		t.Fatalf("the clientUuid still counts: %+v", o)
	}
}

// The ban list survives the rebuild of the hub.
func TestBanSurvivesARebuild(t *testing.T) {
	r := newMT(t, room.Config{})
	v := r.add("V", jtVerifiedIdentity("oidc:i|99", "V", false))
	mtResult(t, r.ban(r.host, r.g1, ""))
	mtResult(t, r.ban(r.host, v, ""))
	old := r.hub
	for range 5 {
		panicOnce(t, old)
	}
	waitDone(t, old)
	r.hub = mustGet(t, r.h, "room-a")
	roomtest.Sync(t, r.hub)
	if o := r.rejoin(r.g1, rsAnon); o.Res.Type != "room.denied" {
		t.Fatalf("after the rebuild, the browser: %+v", o)
	}
	if o := r.fresh("V2", jtVerifiedIdentity("oidc:i|99", "V", false)); o.Res.Type != "room.denied" {
		t.Fatalf("after the rebuild, the identity: %+v", o)
	}
}

// Neither the clientUuid nor the subject of the banned member is in a frame or in the log; the log names the
// action, the actor and the target by peer id.
func TestBanPrivacy(t *testing.T) {
	var logs rlBuf
	r := newMT(t, room.Config{}, func(_ *jtEnv, d *room.Deps) {
		d.Logger = slog.New(slog.NewTextHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
	})
	const subject = "oidc:https://idp.test|secret-subject"
	v := r.add("V", jtVerifiedIdentity(subject, "Vera", false))
	mtResult(t, r.ban(r.pres, v, "zq-reason-text"))
	r.rejoin(v, jtVerifiedIdentity(subject, "Vera", false))
	roomtest.Sync(t, r.hub)
	for _, c := range []*jtClient{r.host, r.pres, r.g1, r.g2, v} {
		for _, f := range c.conn.Frames() {
			if strings.Contains(string(f.Bytes), v.uuid) || strings.Contains(string(f.Bytes), "secret-subject") {
				t.Fatalf("a frame to %s carries the clientUuid or the subject: %s", r.name(string(c.pid)), f.Bytes)
			}
		}
	}
	out := logs.String()
	if strings.Contains(out, v.uuid) || strings.Contains(out, "secret-subject") || strings.Contains(out, "zq-reason-text") {
		t.Fatalf("the log carries a private value:\n%s", out)
	}
	if !strings.Contains(out, "action=ban") || !strings.Contains(out, "actor="+string(r.pres.pid)) || !strings.Contains(out, "target="+string(v.pid)) {
		t.Fatalf("the log does not say who did what:\n%s", out)
	}
}

// ---- eject_all ----

func TestEjectAllByTheHost(t *testing.T) {
	r := newMT(t, room.Config{})
	m := rlMark(r.host, r.pres, r.g1, r.g2)
	res := mtResult(t, r.eject(r.host, "meeting over"))
	want := []string{string(r.pres.pid), string(r.g1.pid), string(r.g2.pid)}
	if fmt.Sprint(res.Affected) != fmt.Sprint(want) || res.Banned {
		t.Fatalf("result = %+v, want %v", res, want)
	}
	for i, c := range []*jtClient{r.pres, r.g1, r.g2} {
		if r.isMember(c) {
			t.Fatalf("%s is still a member", r.name(string(c.pid)))
		}
		kicked := jtOfType(t, c.conn, "session.kicked")
		if len(kicked) != 1 {
			t.Fatalf("%s: session.kicked frames = %d", r.name(string(c.pid)), len(kicked))
		}
		sk := jtDecode[protocol.SessionKicked](t, kicked[0].Payload)
		if sk.Kind != protocol.KickKindEjectAll || sk.Reason != "meeting over" || sk.By != string(r.host.pid) || sk.Banned {
			t.Fatalf("session.kicked = %+v", sk)
		}
		if !hasClose(c.conn, protocol.CloseKicked) {
			t.Fatalf("%s: closes = %+v", r.name(string(c.pid)), c.conn.Closes())
		}
		// session.kicked is the last thing an ejected member is sent: nothing follows it
		if seen := r.seen(c, m[i+1]); len(seen) == 0 || seen[len(seen)-1] != "kicked:eject_all:banned=false" {
			t.Fatalf("%s saw %v, want session.kicked last", r.name(string(c.pid)), seen)
		}
	}
	if got := r.seen(r.host, m[0]); fmt.Sprint(got) != "[left:P:ejected left:G1:ejected left:G2:ejected ack]" {
		t.Fatalf("the sender saw %v", got)
	}
	if !r.isMember(r.host) || len(r.host.conn.Closes()) != 0 {
		t.Fatal("the sender was removed")
	}
	// it is no ban
	if o := r.rejoin(r.g1, rsAnon); o.Res.Type != "room.joined" {
		t.Fatalf("rejoin after an eject_all: %+v", o)
	}
	evs := r.h.Events.Wait(t, 1+5+3)
	n := 0
	for _, e := range evs {
		if pl, ok := e.(room.PeerLeft); ok {
			n++
			if pl.Reason != protocol.LeaveEjected {
				t.Fatalf("PeerLeft = %+v", pl)
			}
		}
	}
	if n != 3 {
		t.Fatalf("PeerLeft events = %d", n)
	}
}

// A presenter's eject_all spares the host.
func TestEjectAllByAPresenterSparesTheHost(t *testing.T) {
	r := newMT(t, room.Config{})
	m := rlMark(r.host, r.pres)
	res := mtResult(t, r.eject(r.pres, ""))
	if fmt.Sprint(res.Affected) != fmt.Sprint([]string{string(r.g1.pid), string(r.g2.pid)}) {
		t.Fatalf("affected = %v", res.Affected)
	}
	if !r.isMember(r.host) || len(r.host.conn.Closes()) != 0 {
		t.Fatal("the host was ejected by a presenter")
	}
	if got := r.seen(r.host, m[0]); fmt.Sprint(got) != "[left:G1:ejected left:G2:ejected]" {
		t.Fatalf("the host saw %v", got)
	}
}

func TestEjectAllWithNobodyElseAndByAGuest(t *testing.T) {
	r := newMT(t, room.Config{})
	mtCode(t, r.eject(r.g1, ""), protocol.CodeAuthForbidden)
	if !r.isMember(r.g2) || !r.isMember(r.pres) {
		t.Fatal("a guest ejected the room")
	}
	e := newRS(t, room.Config{})
	h := e.add("H", rsAnon)
	rr := &mtRoom{rsEnv: e, host: h}
	o := rr.eject(h, "")
	if o.Err != nil || !strings.Contains(string(jtEnvelope(t, o.Res.Frame).Payload), `"affected":[]`) {
		t.Fatalf("answer = %+v %s", o.Err, jtEnvelope(t, o.Res.Frame).Payload)
	}
}

// The waiters of the lobby are told and closed too, and the lobby the presenters see is emptied.
func TestEjectAllClosesTheWaitersOfTheLobby(t *testing.T) {
	e := newRS(t, room.Config{LobbyDefault: true})
	h := e.add("H", rsAnon)
	g := e.add("V", rsVerified()) // verified: not held by the lobby
	w1, w2 := e.client("W1"), e.client("W2")
	for _, w := range []*jtClient{w1, w2} {
		if o := e.join(e.hub, w); o.Res.Type != "lobby.waiting" {
			t.Fatalf("waiter: %+v", o)
		}
		e.names[string(w.pid)] = w.join.DisplayName
	}
	r := &mtRoom{rsEnv: e, host: h, g1: g}
	m := rlMark(h)
	res := mtResult(t, r.eject(h, ""))
	if len(res.Affected) != 1 || res.Affected[0] != string(g.pid) {
		t.Fatalf("affected = %v: the waiters are no members", res.Affected)
	}
	for _, w := range []*jtClient{w1, w2} {
		kicked := jtOfType(t, w.conn, "session.kicked")
		if len(kicked) != 1 || jtDecode[protocol.SessionKicked](t, kicked[0].Payload).Kind != protocol.KickKindEjectAll || !hasClose(w.conn, protocol.CloseKicked) {
			t.Fatalf("%s: kicked=%d closes=%+v", w.join.DisplayName, len(kicked), w.conn.Closes())
		}
	}
	var n int
	run(t, e.hub, func(a room.HubAccess) { n = a.ModLobbyLen() })
	if n != 0 {
		t.Fatalf("the lobby holds %d waiters", n)
	}
	list := jtOfType(t, h.conn, "lobby.list")
	if len(list) == 0 || len(jtDecode[protocol.LobbyList](t, list[len(list)-1].Payload).Entries) != 0 {
		t.Fatalf("the host was not sent the emptied list: %v", r.seen(h, m[0]))
	}
}

// The members of an ejected room can all be slow: the hub is not held up.
func TestEjectAllWithSlowMembers(t *testing.T) {
	r := newMT(t, room.Config{})
	r.g1.conn.SetSendOK(false)
	r.pres.conn.SetSendOK(false)
	res := mtResult(t, r.eject(r.host, ""))
	if len(res.Affected) != 3 || r.isMember(r.g1) || r.isMember(r.pres) || r.isMember(r.g2) {
		t.Fatalf("result = %+v", res)
	}
}

// ---- the recording notice ----

func TestRecordingNoticeIsPushedToEveryoneAndStored(t *testing.T) {
	r := newMT(t, room.Config{})
	m := rlMark(r.host, r.pres, r.g1, r.g2)
	o := r.notice(r.pres, true, "This meeting is recorded")
	if res := mtResult(t, o); len(res.Affected) != 0 {
		t.Fatalf("result = %+v", res)
	}
	for i, c := range []*jtClient{r.host, r.pres, r.g1, r.g2} {
		got := rlSince(t, c, m[i])
		if c == r.pres { // the sender too, the push before the ack
			if len(got) != 2 || got[1].AckOf != o.ID {
				t.Fatalf("the sender saw %v", r.seen(c, m[i]))
			}
		} else if len(got) != 1 {
			t.Fatalf("%s saw %v", r.name(string(c.pid)), r.seen(c, m[i]))
		}
		push := got[0]
		n := jtDecode[protocol.RecordingNotice](t, push.Payload)
		if push.Type != "moderation.recording_notice" || push.SenderID != string(r.pres.pid) || !n.Active || n.Text != "This meeting is recorded" {
			t.Fatalf("%s: %+v %+v", r.name(string(c.pid)), push, n)
		}
	}
	// stored: for a member who comes later
	late := r.client("Late")
	j := r.mustJoin(r.hub, late)
	if j.RecordingNotice == nil || !j.RecordingNotice.Active || j.RecordingNotice.Text != "This meeting is recorded" {
		t.Fatalf("room.joined.recordingNotice = %+v", j.RecordingNotice)
	}
	// a guest may not set it, and nothing changes
	m = rlMark(r.host, r.g2)
	mtCode(t, r.notice(r.g1, false, ""), protocol.CodeAuthForbidden)
	rlQuiet(t, []*jtClient{r.host, r.g2}, m)
	// a presenter-level member clears it; an inactive notice carries no text
	m = rlMark(r.g1)
	mtResult(t, r.notice(r.host, false, "ignored text"))
	got := rlSince(t, r.g1, m[0])
	if len(got) != 1 {
		t.Fatalf("the clear: %v", r.seen(r.g1, m[0]))
	}
	if n := jtDecode[protocol.RecordingNotice](t, got[0].Payload); n.Active || n.Text != "" || got[0].SenderID != string(r.host.pid) {
		t.Fatalf("the clear = %+v from %s", n, got[0].SenderID)
	}
	if j := r.mustJoin(r.hub, r.client("Later")); j.RecordingNotice != nil {
		t.Fatalf("room.joined.recordingNotice after the clear = %+v", j.RecordingNotice)
	}
}

// The notice ends with the member who set it, and only with them.
func TestRecordingNoticeEndsWhenWhoSetItLeaves(t *testing.T) {
	r := newMT(t, room.Config{})
	mtResult(t, r.notice(r.pres, true, "rec"))
	m := rlMark(r.host, r.g1)
	if err := r.leave(r.hub, r.g2, protocol.LeaveLeft); err != nil { // somebody else leaves: nothing changes
		t.Fatal(err)
	}
	if got := r.seen(r.g1, m[1]); fmt.Sprint(got) != "[left:G2:left]" {
		t.Fatalf("g1 saw %v", got)
	}
	m = rlMark(r.host, r.g1)
	if err := r.leave(r.hub, r.pres, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	for i, c := range []*jtClient{r.host, r.g1} {
		got := rlSince(t, c, m[i])
		if len(got) != 2 || got[0].Type != "room.peer.left" || got[1].Type != "moderation.recording_notice" {
			t.Fatalf("%s saw %v", r.name(string(c.pid)), r.seen(c, m[i]))
		}
		if n := jtDecode[protocol.RecordingNotice](t, got[1].Payload); n.Active || got[1].SenderID != "" {
			t.Fatalf("the clear = %+v from %q", n, got[1].SenderID)
		}
	}
	var held *protocol.RecordingNotice
	run(t, r.hub, func(a room.HubAccess) { held, _ = a.ModNotice() })
	if held != nil {
		t.Fatalf("the hub still holds %+v", held)
	}
	if j := r.mustJoin(r.hub, r.client("Late")); j.RecordingNotice != nil {
		t.Fatalf("room.joined.recordingNotice = %+v", j.RecordingNotice)
	}
}

// A kick of who set the notice also ends it; the notice moves to the member who sets it last.
func TestRecordingNoticeOwnership(t *testing.T) {
	r := newMT(t, room.Config{})
	mtResult(t, r.notice(r.pres, true, "from P"))
	mtResult(t, r.notice(r.host, true, "from H")) // the notice is H's now
	if err := r.leave(r.hub, r.pres, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	var held *protocol.RecordingNotice
	var by room.PeerID
	run(t, r.hub, func(a room.HubAccess) { held, by = a.ModNotice() })
	if held == nil || held.Text != "from H" || by != r.host.pid {
		t.Fatalf("held = %+v by %s", held, by)
	}
	p2 := r.add("P2", rsPresenter())
	mtResult(t, r.notice(p2, true, "from P2"))
	mtResult(t, r.kick(r.host, p2, ""))
	run(t, r.hub, func(a room.HubAccess) { held, _ = a.ModNotice() })
	if held != nil {
		t.Fatalf("a kick of who set the notice left %+v", held)
	}
}

func TestRecordingNoticeSurvivesARebuild(t *testing.T) {
	r := newMT(t, room.Config{})
	mtResult(t, r.notice(r.pres, true, "rec"))
	old := r.hub
	m := rlMark(r.g1)
	for range 5 {
		panicOnce(t, old)
	}
	waitDone(t, old)
	r.hub = mustGet(t, r.h, "room-a")
	roomtest.Sync(t, r.hub)
	j := jtDecode[protocol.RoomJoined](t, rlSince(t, r.g1, m[0])[0].Payload)
	if j.RecordingNotice == nil || j.RecordingNotice.Text != "rec" {
		t.Fatalf("after the rebuild: %+v", j.RecordingNotice)
	}
	// and it still ends with who set it
	if err := r.leave(r.hub, r.pres, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	var held *protocol.RecordingNotice
	run(t, r.hub, func(a room.HubAccess) { held, _ = a.ModNotice() })
	if held != nil {
		t.Fatalf("the successor kept %+v", held)
	}
}

// A type that is not one of the four actions is a programming error of the caller, answered internal.
func TestModerationActionWrongTypeIsInternal(t *testing.T) {
	r := newMT(t, room.Config{})
	m := rlMark(r.g1)
	mtCode(t, r.action(r.pres, r.g1, "moderation.kick", &protocol.ModerationKick{}), protocol.CodeInternal)
	rlQuiet(t, []*jtClient{r.g1}, m)
}

// Two presenter-level members record; the one who announced last leaves: the notice stays, with the other
// one, and nothing is pushed (the banner is still true). When the second one leaves too, it is cleared.
func TestRecordingNoticeTwoRecorders(t *testing.T) {
	r := newMT(t, room.Config{})
	rec := true
	for _, c := range []*jtClient{r.pres, r.host} {
		r.rlEvent(r.hub, c, func(b room.MemberCmd) room.Command {
			return room.PeerStatusCmd{MemberCmd: b, Media: protocol.PeerMediaPatch{Rec: &rec}}
		})
		mtResult(t, r.notice(c, true, "rec"))
	}
	m := rlMark(r.pres, r.g1)
	if err := r.leave(r.hub, r.host, protocol.LeaveLeft); err != nil { // the owner of the notice leaves
		t.Fatal(err)
	}
	var held *protocol.RecordingNotice
	var by room.PeerID
	run(t, r.hub, func(a room.HubAccess) { held, by = a.ModNotice() })
	if held == nil || by != r.pres.pid {
		t.Fatalf("held = %+v by %s: the notice must pass to the member who still records", held, by)
	}
	for i, c := range []*jtClient{r.pres, r.g1} {
		for _, env := range rlSince(t, c, m[i]) {
			if env.Type == "moderation.recording_notice" {
				t.Fatalf("%s was sent a notice change while a member still records", r.name(string(c.pid)))
			}
		}
	}
	m = rlMark(r.g1)
	if err := r.leave(r.hub, r.pres, protocol.LeaveLeft); err != nil { // the last recorder leaves
		t.Fatal(err)
	}
	run(t, r.hub, func(a room.HubAccess) { held, _ = a.ModNotice() })
	got := rlSince(t, r.g1, m[0])
	last := got[len(got)-1]
	if held != nil || last.Type != "moderation.recording_notice" || last.SenderID != "" || jtDecode[protocol.RecordingNotice](t, last.Payload).Active {
		t.Fatalf("held = %+v, g1 saw %v", held, r.seen(r.g1, m[0]))
	}
}

// Only members that are presenter-level and still recording inherit the notice: a guest that records, or a
// presenter that has stopped, does not.
func TestRecordingNoticeOnlyARecordingPresenterInherits(t *testing.T) {
	r := newMT(t, room.Config{})
	rec, stop := true, false
	status := func(c *jtClient, v *bool) {
		r.rlEvent(r.hub, c, func(b room.MemberCmd) room.Command {
			return room.PeerStatusCmd{MemberCmd: b, Media: protocol.PeerMediaPatch{Rec: v}}
		})
	}
	status(r.g1, &rec) // a guest records
	status(r.pres, &rec)
	status(r.pres, &stop) // the presenter has stopped
	mtResult(t, r.notice(r.host, true, "rec"))
	if err := r.leave(r.hub, r.host, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	var held *protocol.RecordingNotice
	run(t, r.hub, func(a room.HubAccess) { held, _ = a.ModNotice() })
	if held != nil {
		t.Fatalf("a guest or a stopped presenter kept the notice: %+v", held)
	}
}
