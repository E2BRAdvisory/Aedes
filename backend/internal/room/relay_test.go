package room_test

import (
	"bytes"
	"encoding/json"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/room/roomtest"
)

// Tests of the relays and of the member-command base (P2-T13). Helpers carry the rl prefix.

// rlOut is what a member command answered.
type rlOut struct {
	ID  string
	Res room.MemberResult
	Err *protocol.ErrorBody
}

// rlRoom joins the named clients in order (the first one is the host of a fresh room).
func (e *jtEnv) rlRoom(hub room.RoomHub, names ...string) []*jtClient {
	e.t.Helper()
	out := make([]*jtClient, len(names))
	for i, n := range names {
		out[i] = e.client(n)
		e.mustJoin(hub, out[i])
	}
	return out
}

// rlSubmit sends a member command of c to hub and waits for the answer. Remember is recorded on c.
func (e *jtEnv) rlSubmit(hub room.RoomHub, c *jtClient, build func(base room.MemberCmd) room.Command) rlOut {
	e.t.Helper()
	return e.rlSend(hub, c, true, build)
}

// rlEvent is rlSubmit for an event (no response).
func (e *jtEnv) rlEvent(hub room.RoomHub, c *jtClient, build func(base room.MemberCmd) room.Command) rlOut {
	e.t.Helper()
	return e.rlSend(hub, c, false, build)
}

func (e *jtEnv) rlSend(hub room.RoomHub, c *jtClient, request bool, build func(base room.MemberCmd) room.Command) rlOut {
	e.t.Helper()
	id, ch := e.rlStart(hub, c, request, build)
	rep, err := room.Await(bg(), hub, ch)
	if err != nil {
		e.t.Fatalf("await: %v", err)
	}
	return rlOut{ID: id, Res: rep.Value, Err: rep.Err}
}

// rlStart submits a member command and returns the channel of its answer without waiting for it.
func (e *jtEnv) rlStart(hub room.RoomHub, c *jtClient, request bool, build func(base room.MemberCmd) room.Command) (string, chan room.Reply[room.MemberResult]) {
	e.t.Helper()
	id := jtUUID("01893333", e.seq.Add(1))
	ch := room.NewReply[room.MemberResult]()
	base := room.MemberCmd{
		Session: c.sid, ID: id, Reply: ch, Request: request,
		Remember: func(f []byte) {
			c.remembered = append(c.remembered, f)
			c.framesAtRemember = append(c.framesAtRemember, len(c.conn.Frames()))
		},
	}
	if err := hub.Submit(bg(), build(base)); err != nil {
		e.t.Fatalf("submit: %v", err)
	}
	return id, ch
}

// rlMark is the number of frames each client holds now.
func rlMark(cs ...*jtClient) []int {
	out := make([]int, len(cs))
	for i, c := range cs {
		out[i] = len(c.conn.Frames())
	}
	return out
}

// rlSince decodes the frames c received after the first n.
func rlSince(t testing.TB, c *jtClient, n int) []protocol.Envelope {
	t.Helper()
	fr := jtFrames(t, c.conn)
	if n > len(fr) {
		t.Fatalf("mark %d beyond %d frames", n, len(fr))
	}
	return fr[n:]
}

// rlQuiet requires that none of the clients received a frame since its mark.
func rlQuiet(t testing.TB, cs []*jtClient, marks []int) {
	t.Helper()
	for i, c := range cs {
		if got := rlSince(t, c, marks[i]); len(got) != 0 {
			t.Fatalf("%s received %d unexpected frames: %v", c.join.DisplayName, len(got), jtTypes(t, c.conn)[marks[i]:])
		}
	}
}

func rlRelay(typ protocol.MessageType, to *jtClient, p protocol.Payload) func(room.MemberCmd) room.Command {
	return func(b room.MemberCmd) room.Command {
		return room.RelayCmd{MemberCmd: b, Type: typ, Target: to.pid, Payload: p}
	}
}

const rlSDP = "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\n"

func rlOffer() *protocol.WebRTCOffer {
	return &protocol.WebRTCOffer{Gen: 1, SDP: rlSDP, Transceivers: map[string]protocol.TransceiverRole{"0": protocol.TransceiverMic}}
}

// rlBuf is a goroutine-safe log sink.
type rlBuf struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (w *rlBuf) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.b.Write(p)
}

func (w *rlBuf) String() string {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.b.String()
}

// ---- webrtc.* ----

func TestRelayWebRTCDeliversToTheTargetOnly(t *testing.T) {
	cases := []struct {
		typ     protocol.MessageType
		payload protocol.Payload
	}{
		{"webrtc.offer", rlOffer()},
		{"webrtc.answer", &protocol.WebRTCAnswer{Gen: 1, SDP: rlSDP}},
		{"webrtc.ice", &protocol.WebRTCIce{Gen: 1, Candidate: "candidate:1 1 udp 2130706431 10.0.0.1 9 typ host"}},
		{"webrtc.restart", &protocol.WebRTCRestart{Gen: 2, Reason: protocol.RestartRebuild}},
	}
	for _, tc := range cases {
		t.Run(string(tc.typ), func(t *testing.T) {
			e := newJT(t, room.Config{})
			hub := e.hub("room-a")
			cs := e.rlRoom(hub, "Alice", "Bob", "Carol")
			a, b, c := cs[0], cs[1], cs[2]
			m := rlMark(a, b, c)

			o := e.rlSubmit(hub, a, rlRelay(tc.typ, b, tc.payload))
			if o.Err != nil || o.Res.Type != "" || o.Res.Frame != nil {
				t.Fatalf("an event has no response: %+v %+v", o.Res, o.Err)
			}
			rlQuiet(t, []*jtClient{a, c}, []int{m[0], m[2]})
			got := rlSince(t, b, m[1])
			if len(got) != 1 {
				t.Fatalf("bob got %v", jtTypes(t, b.conn)[m[1]:])
			}
			env := got[0]
			want, _ := json.Marshal(tc.payload)
			if env.Type != tc.typ || env.SenderID != string(a.pid) || env.TargetPeerID != string(b.pid) || env.RoomID != "room-a" ||
				env.ID != o.ID || env.AckOf != "" || env.Timestamp != roomtest.Epoch.UnixMilli() || !bytes.Equal(env.Payload, want) {
				t.Fatalf("copy = %+v\npayload %s\nwant    %s", env, env.Payload, want)
			}
		})
	}
}

// The copy is encoded from the struct, with the server's sender, and never escapes HTML: a body of
// "<" would otherwise become six times larger than the budget of its type.
func TestRelayCopyIsEncodedFromTheStruct(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.rlRoom(hub, "Alice", "Bob")
	a, b := cs[0], cs[1]
	m := rlMark(b)
	off := rlOffer()
	off.SDP = rlSDP + "a=x:<&>\r\n"
	if o := e.rlSubmit(hub, a, rlRelay("webrtc.offer", b, off)); o.Err != nil {
		t.Fatalf("%+v", o.Err)
	}
	raw := b.conn.Frames()[m[0]].Bytes
	esc := string(rune(92)) + "u00"
	if bytes.Contains(raw, []byte(esc+"3c")) || bytes.Contains(raw, []byte(esc+"26")) || !bytes.Contains(raw, []byte("a=x:<&>")) {
		t.Fatalf("HTML was escaped: %s", raw)
	}
	var env protocol.Envelope
	if err := json.Unmarshal(raw, &env); err != nil || env.SenderID != string(a.pid) {
		t.Fatalf("env = %+v err=%v", env, err)
	}
	got := jtDecode[protocol.WebRTCOffer](t, env.Payload)
	if got.SDP != off.SDP || got.Gen != 1 {
		t.Fatalf("payload = %+v", got)
	}
}

func TestRelayTargetRules(t *testing.T) {
	e := newJT(t, room.Config{LobbyDefault: true})
	hub := e.hub("room-a")
	host := e.client("Alice")
	e.mustJoin(hub, host)
	bob := e.client("Bob")
	bob.ident = jtVerifiedIdentity("oidc:i|2", "Bob", false)
	e.mustJoin(hub, bob)
	wendy := e.client("Wendy") // waits in the lobby: not a member
	if o := e.join(hub, wendy); o.Res.Type != "lobby.waiting" {
		t.Fatalf("wendy = %+v", o)
	}
	stranger := e.client("Stranger") // a session that never joined
	m := rlMark(host, bob, wendy)

	cases := []struct {
		name   string
		from   *jtClient
		target room.PeerID
		want   protocol.ErrorCode
	}{
		{"unknown peer", host, "01895555-0000-7000-8000-000000000001", protocol.CodePeerNotFound},
		{"empty target", host, "", protocol.CodePeerNotFound},
		{"the sender itself", host, host.pid, protocol.CodePeerSelfTarget},
		{"a peer in the lobby", host, wendy.pid, protocol.CodePeerNotFound},
		{"a session that is not a member", stranger, bob.pid, protocol.CodeRoomNotJoined},
		{"a waiter as sender", wendy, bob.pid, protocol.CodeRoomNotJoined},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			o := e.rlSubmit(hub, tc.from, func(b room.MemberCmd) room.Command {
				return room.RelayCmd{MemberCmd: b, Type: "webrtc.ice", Target: tc.target, Payload: &protocol.WebRTCIce{Gen: 1, Candidate: "x"}}
			})
			if o.Err == nil || o.Err.Code != tc.want {
				t.Fatalf("err = %+v, want %s", o.Err, tc.want)
			}
			if o.Res.Frame != nil {
				t.Fatal("a failure carries no response frame")
			}
		})
	}
	// nothing was delivered anywhere: not even the push of an error
	for i, c := range []*jtClient{host, bob} {
		if got := rlSince(t, c, m[i]); len(got) != 0 {
			t.Fatalf("%s: %v", c.join.DisplayName, jtTypes(t, c.conn)[m[i]:])
		}
	}
}

// R11: a relay never crosses rooms. The target is looked up in the member table of the hub that runs
// the command, which has no way to see another room.
func TestCrossRoomRelayIsRefused(t *testing.T) {
	e := newJT(t, room.Config{})
	ha, hb := e.hub("room-a"), e.hub("room-b")
	ra := e.rlRoom(ha, "Alice", "Bob")
	rb := e.rlRoom(hb, "Xenia", "Yan")
	a, x, y := ra[0], rb[0], rb[1]
	mx, my, ma := rlMark(x), rlMark(y), rlMark(a)

	t.Run("a target of another room is peer.not_found", func(t *testing.T) {
		for _, typ := range []protocol.MessageType{"webrtc.offer", "webrtc.answer", "webrtc.ice", "webrtc.restart"} {
			o := e.rlSubmit(ha, a, rlRelay(typ, x, &protocol.WebRTCIce{Gen: 1, Candidate: "c"}))
			if o.Err == nil || o.Err.Code != protocol.CodePeerNotFound {
				t.Fatalf("%s: %+v", typ, o.Err)
			}
		}
	})
	t.Run("a chat relay to a peer of another room", func(t *testing.T) {
		o := e.rlSubmit(ha, a, rlChat(x.pid, nil, rlPlain("hi", false)))
		if o.Err == nil || o.Err.Code != protocol.CodePeerNotFound {
			t.Fatalf("%+v", o.Err)
		}
	})
	t.Run("a recipients list naming peers of another room reaches nobody", func(t *testing.T) {
		o := e.rlSubmit(ha, a, rlChat("", []string{string(x.pid), string(y.pid)}, rlPlain("hi", false)))
		if o.Err != nil || rlDelivered(t, o) != 0 {
			t.Fatalf("%+v %+v", o.Err, o.Res)
		}
	})
	t.Run("the session of room a is not a member of room b", func(t *testing.T) {
		o := e.rlSubmit(hb, a, rlRelay("webrtc.ice", y, &protocol.WebRTCIce{Gen: 1, Candidate: "c"}))
		if o.Err == nil || o.Err.Code != protocol.CodeRoomNotJoined {
			t.Fatalf("%+v", o.Err)
		}
	})
	rlQuiet(t, []*jtClient{x, y}, []int{mx[0], my[0]})
	if got := jtTypes(t, a.conn)[ma[0]:]; len(got) != 1 || got[0] != "ack" { // only the ack of the chat relay with a zero count
		t.Fatalf("alice frames = %v", got)
	}
}

// The payload of a relay is never parsed or logged, and a command printed by mistake does not show it.
func TestRelayDoesNotLogOrPrintThePayload(t *testing.T) {
	const canary = "CANARY-SDP-5f1c0d"
	var logs rlBuf
	e := newJT(t, room.Config{}, func(_ *jtEnv, d *room.Deps) {
		d.Logger = slog.New(slog.NewTextHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
	})
	hub := e.hub("room-a")
	cs := e.rlRoom(hub, "Alice", "Bob")
	a, b := cs[0], cs[1]
	off := rlOffer()
	off.SDP = rlSDP + "a=ice-ufrag:" + canary + "\r\n"
	if o := e.rlSubmit(hub, a, rlRelay("webrtc.offer", b, off)); o.Err != nil {
		t.Fatal(o.Err)
	}
	// the failing paths too
	e.rlSubmit(hub, a, rlRelay("webrtc.offer", e.client("Nobody"), off))
	e.rlSubmit(hub, a, rlRelay("webrtc.offer", a, off))
	roomtest.Sync(t, hub)
	if strings.Contains(logs.String(), canary) {
		t.Fatalf("the payload reached the log:\n%s", logs.String())
	}
	cmds := []any{
		room.RelayCmd{Type: "webrtc.offer", Payload: off},
		&room.RelayCmd{Type: "webrtc.offer", Payload: off},
		room.ChatRelayCmd{Relay: protocol.ChatRelay{Body: json.RawMessage(`{"text":"` + canary + `"}`)}},
	}
	for _, c := range cmds {
		for _, f := range []string{"%v", "%+v", "%#v", "%s"} {
			if s := fmt.Sprintf(f, c); strings.Contains(s, canary) {
				t.Fatalf("%T printed with %s shows the payload: %s", c, f, s)
			}
		}
		var buf rlBuf
		slog.New(slog.NewTextHandler(&buf, nil)).Info("x", "cmd", c)
		if strings.Contains(buf.String(), canary) {
			t.Fatalf("%T logged as a slog value shows the payload: %s", c, buf.String())
		}
	}
}

// A target whose queue is full is closed with 4008 and does not slow the room down: the hub goes on and
// the others are served.
func TestRelaySlowTargetIsClosedAndDoesNotStopTheHub(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.rlRoom(hub, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	b.conn.SetSendOK(false)
	m := rlMark(c)
	if o := e.rlSubmit(hub, a, rlRelay("webrtc.ice", b, &protocol.WebRTCIce{Gen: 1, Candidate: "c"})); o.Err != nil {
		t.Fatalf("the sender is not told about the slow recipient: %+v", o.Err)
	}
	if !hasClose(b.conn, protocol.CloseSlowConsumer) || e.h.Metrics.SendsDropped.Load() != 1 {
		t.Fatalf("closes=%v dropped=%d", b.conn.Closes(), e.h.Metrics.SendsDropped.Load())
	}
	if o := e.rlSubmit(hub, a, rlRelay("webrtc.ice", c, &protocol.WebRTCIce{Gen: 1, Candidate: "c2"})); o.Err != nil {
		t.Fatal(o.Err)
	}
	if got := rlSince(t, c, m[0]); len(got) != 1 || got[0].Type != "webrtc.ice" {
		t.Fatalf("carol got %v", jtTypes(t, c.conn)[m[0]:])
	}
}

// A member in its resume grace gets no frame on its dead connection: the relay is kept in the grace buffer
// (hub.relayTo marks it, the sink of the session keeps it) and replayed after the snapshot of the resume
// (P2-T14; the old expectation, delivery as for any member, held only while nothing put a member in grace).
func TestGraceRelayToAMemberInGraceIsBufferedNotSentToTheDeadConnection(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.rlRoom(hub, "Alice", "Bob")
	a, b := cs[0], cs[1]
	g, _ := e.grLose(hub, b)
	m := rlMark(b)
	o := e.rlSubmit(hub, a, rlRelay("webrtc.restart", b, &protocol.WebRTCRestart{Gen: 1, Reason: protocol.RestartICEFailed}))
	if o.Err != nil {
		t.Fatal(o.Err)
	}
	if got := rlSince(t, b, m[0]); len(got) != 0 {
		t.Fatalf("the dead connection of bob got %v", jtTypes(t, b.conn)[m[0]:])
	}
	if n, _ := g.Buffered(); n != 1 {
		t.Fatalf("%d relays buffered, want 1", n)
	}
	nb := roomtest.NewFakeConn("conn-b2")
	e.grResume(hub, b, nb)
	if got := jtTypes(t, nb); len(got) != 2 || got[0] != "room.joined" || got[1] != "webrtc.restart" {
		t.Fatalf("after the resume bob got %v", got)
	}
}

// The relays of one sender reach a recipient in the order the sender sent them, also while another
// sender writes to the same recipient (02 section 3.6 rule 4).
func TestRelayKeepsTheOrderOfEachSender(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.rlRoom(hub, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	m := rlMark(b)
	const n = 40
	ids := map[*jtClient][]string{}
	var mu sync.Mutex
	var wg sync.WaitGroup
	for _, from := range []*jtClient{a, c} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range n {
				o := e.rlSubmit(hub, from, rlRelay("webrtc.ice", b, &protocol.WebRTCIce{Gen: 1, Candidate: fmt.Sprintf("c%d", i)}))
				if o.Err != nil {
					t.Errorf("relay %d: %+v", i, o.Err)
					return
				}
				mu.Lock()
				ids[from] = append(ids[from], o.ID)
				mu.Unlock()
			}
		}()
	}
	wg.Wait()
	got := rlSince(t, b, m[0])
	if len(got) != 2*n {
		t.Fatalf("bob got %d frames, want %d", len(got), 2*n)
	}
	seen := map[string][]string{}
	for _, env := range got {
		seen[env.SenderID] = append(seen[env.SenderID], env.ID)
	}
	for _, from := range []*jtClient{a, c} {
		if fmt.Sprint(seen[string(from.pid)]) != fmt.Sprint(ids[from]) {
			t.Fatalf("%s: order differs\n got %v\nwant %v", from.join.DisplayName, seen[string(from.pid)], ids[from])
		}
	}
}

// ---- the member-command base ----

// The answer of a request is queued after the pushes it caused and after Remember (the dedupe cache), on
// the connection of the sender, in that order.
func TestRelayMemberAnswerComesAfterThePushesAndRemember(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.rlRoom(hub, "Alice", "Bob")
	a, b := cs[0], cs[1]
	m := rlMark(a, b)
	nr := len(a.remembered) // the join remembered its own answer already
	o := e.rlSubmit(hub, a, func(base room.MemberCmd) room.Command {
		return room.RenameCmd{MemberCmd: base, DisplayName: "Alicia"}
	})
	if o.Err != nil || o.Res.Type != "ack" || o.Res.Conn != room.PeerConn(a.conn) {
		t.Fatalf("%+v %+v", o.Res, o.Err)
	}
	got := rlSince(t, a, m[0])
	if len(got) != 2 || got[0].Type != "room.peer.updated" || got[1].Type != "ack" {
		t.Fatalf("alice frames = %v, want the push before the ack", jtTypes(t, a.conn)[m[0]:])
	}
	if got[1].AckOf != o.ID || got[1].RoomID != "room-a" {
		t.Fatalf("ack = %+v", got[1])
	}
	if ack := jtDecode[protocol.Ack](t, got[1].Payload); !ack.OK || ack.Result != nil || ack.Error != nil {
		t.Fatalf("ack payload = %+v", ack)
	}
	if len(a.remembered) != nr+1 || a.framesAtRemember[nr] != m[0]+1 {
		t.Fatalf("Remember ran with %v frames queued (want the push only), calls=%d", a.framesAtRemember, len(a.remembered)-nr)
	}
	if !bytes.Equal(a.remembered[nr], a.conn.Frames()[m[0]+1].Bytes) || !bytes.Equal(o.Res.Frame, a.remembered[nr]) {
		t.Fatal("the remembered frame is not the one on the wire")
	}
	if got := jtTypes(t, b.conn)[m[1]:]; len(got) != 1 || got[0] != "room.peer.updated" {
		t.Fatalf("bob frames = %v", got)
	}
}

func rlProbe(base room.MemberCmd, fn func(*room.MemberProbe)) room.Command {
	return room.ProbeMemberCmd{MemberCmd: base, Fn: fn}
}

func TestRelayMemberHelpers(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	host := e.client("Host")
	e.mustJoin(hub, host)
	pres := e.client("Pres")
	pres.ident = jtPresenterIdentity("oidc:i|2")
	e.mustJoin(hub, pres)
	guest := e.client("Guest")
	e.mustJoin(hub, guest)

	level := func(c *jtClient, need func(*room.MemberProbe) bool) *protocol.ErrorBody {
		return e.rlSubmit(hub, c, func(b room.MemberCmd) room.Command {
			return rlProbe(b, func(p *room.MemberProbe) {
				if p.Sender() && need(p) {
					p.Complete()
				}
			})
		}).Err
	}
	presenter := func(p *room.MemberProbe) bool { return p.NeedPresenter() }
	isHost := func(p *room.MemberProbe) bool { return p.NeedHost() }
	for _, tc := range []struct {
		name string
		c    *jtClient
		need func(*room.MemberProbe) bool
		want protocol.ErrorCode
	}{
		{"host is presenter-level", host, presenter, ""},
		{"presenter is presenter-level", pres, presenter, ""},
		{"guest is not presenter-level", guest, presenter, protocol.CodeAuthForbidden},
		{"host is host", host, isHost, ""},
		{"presenter is not host", pres, isHost, protocol.CodeAuthForbidden},
		{"guest is not host", guest, isHost, protocol.CodeAuthForbidden},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := level(tc.c, tc.need)
			if (tc.want == "") != (err == nil) || (err != nil && err.Code != tc.want) {
				t.Fatalf("err = %+v, want %q", err, tc.want)
			}
		})
	}

	t.Run("a result and typed responses", func(t *testing.T) {
		m := rlMark(host)
		o := e.rlSubmit(hub, host, func(b room.MemberCmd) room.Command {
			return rlProbe(b, func(p *room.MemberProbe) {
				if p.Sender() {
					p.Respond(map[string]int{"n": 3})
				}
			})
		})
		ack := jtDecode[protocol.Ack](t, rlSince(t, host, m[0])[0].Payload)
		if o.Err != nil || !ack.OK || string(ack.Result) != `{"n":3}` {
			t.Fatalf("%+v %+v", o.Err, ack)
		}
		m = rlMark(host)
		o = e.rlSubmit(hub, host, func(b room.MemberCmd) room.Command {
			return rlProbe(b, func(p *room.MemberProbe) {
				if p.Sender() {
					p.RespondTyped("room.denied", protocol.RoomDenied{Reason: protocol.DenyFull})
				}
			})
		})
		env := rlSince(t, host, m[0])[0]
		if o.Err != nil || o.Res.Type != "room.denied" || env.Type != "room.denied" || env.AckOf != o.ID {
			t.Fatalf("%+v %+v %+v", o.Err, o.Res, env)
		}
	})
	t.Run("an unencodable result fails before any push", func(t *testing.T) {
		m := rlMark(host, guest)
		pushed := false
		o := e.rlSubmit(hub, host, func(b room.MemberCmd) room.Command {
			return rlProbe(b, func(p *room.MemberProbe) {
				if p.Sender() {
					p.Respond(make(chan int), func() { pushed = true })
				}
			})
		})
		if o.Err == nil || o.Err.Code != protocol.CodeInternal || pushed {
			t.Fatalf("err=%+v pushed=%v", o.Err, pushed)
		}
		rlQuiet(t, []*jtClient{host, guest}, m)
	})
	t.Run("a panic in a handler is answered internal and the hub goes on", func(t *testing.T) {
		before := e.h.Metrics.Panics.Load()
		o := e.rlSubmit(hub, host, func(b room.MemberCmd) room.Command {
			return rlProbe(b, func(*room.MemberProbe) { panic("boom") })
		})
		if o.Err == nil || o.Err.Code != protocol.CodeInternal || e.h.Metrics.Panics.Load() != before+1 {
			t.Fatalf("err=%+v panics=%d", o.Err, e.h.Metrics.Panics.Load())
		}
		roomtest.Sync(t, hub)
	})
}

// A session that left, or that is in the lobby, is not a member: the hub says so, whatever the caller thinks.
func TestRelayMemberCommandOfANonMember(t *testing.T) {
	e := newJT(t, room.Config{LobbyDefault: true})
	hub := e.hub("room-a")
	host, gone := e.client("Host"), e.client("Gone")
	e.mustJoin(hub, host)
	gone.ident = jtVerifiedIdentity("oidc:i|9", "Gone", false)
	e.mustJoin(hub, gone)
	waiter := e.client("Waiter")
	if o := e.join(hub, waiter); o.Res.Type != "lobby.waiting" {
		t.Fatalf("%+v", o)
	}
	if err := e.leave(hub, gone, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	for name, c := range map[string]*jtClient{"left": gone, "waiting": waiter} {
		m := rlMark(host)
		for _, build := range []func(room.MemberCmd) room.Command{
			func(b room.MemberCmd) room.Command {
				return room.PeerStatusCmd{MemberCmd: b, Media: protocol.PeerMediaPatch{Hand: rlBool(true)}}
			},
			func(b room.MemberCmd) room.Command { return room.RenameCmd{MemberCmd: b, DisplayName: "Zed"} },
			func(b room.MemberCmd) room.Command {
				return room.RoomEmojiCmd{MemberCmd: b, Emoji: protocol.ChatRoomEmoji{Emoji: "x"}}
			},
			rlChat("", nil, rlPlain("x", false)),
		} {
			if o := e.rlSubmit(hub, c, build); o.Err == nil || o.Err.Code != protocol.CodeRoomNotJoined {
				t.Fatalf("%s: %+v", name, o.Err)
			}
		}
		if got := rlSince(t, host, m[0]); len(got) != 0 {
			t.Fatalf("%s: the host saw %v", name, jtTypes(t, host.conn)[m[0]:])
		}
	}
}

func rlBool(v bool) *bool { return &v }
