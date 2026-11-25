package signaling

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// Tests of the moderation.* requests (dispatch_moderation.go), P2-T15. Names of helpers carry the t15 prefix.

// t15Room joins the named clients to roomID, each with its own clientUuid (the helpers of the other tests
// give every client the same one, which a ban would then hit for everybody), and drains what the joins pushed.
// The first one is the host of the new room.
func (x *t13) t15Room(roomID string, names ...string) []*t09Client {
	x.t.Helper()
	cs := make([]*t09Client, len(names))
	for i, n := range names {
		cs[i] = x.dial()
		cs[i].send("room.join", roomID, "", t10JoinPayload(n, t15UUID(n)))
		cs[i].recvType("room.joined")
	}
	for _, c := range cs {
		c.sync()
	}
	return cs
}

// t15UUID is the clientUuid of the client of that name: a join "again" under the name is the same browser.
func t15UUID(name string) int {
	n := 0
	for _, r := range name {
		n = n*31 + int(r)
	}
	return 1000 + n%100000
}

// t15Frames reads the frames up to and including the ack of id as short lines.
func (cl *t09Client) t15FramesUntilAck(id string, names map[string]string) []string {
	cl.t.Helper()
	var out []string
	for {
		env := cl.recv()
		if env.AckOf == id {
			return append(out, "ack")
		}
		out = append(out, t15Line(cl.t, env, names))
	}
}

// t15Sync is what the client has been sent since its last sync, as short lines.
func (cl *t09Client) t15Sync(names map[string]string) []string {
	cl.t.Helper()
	var out []string
	for _, env := range cl.sync() {
		out = append(out, t15Line(cl.t, env, names))
	}
	return out
}

func t15Decode(t *testing.T, raw []byte, v any) {
	t.Helper()
	if err := json.Unmarshal(raw, v); err != nil {
		t.Fatalf("result: %v: %s", err, raw)
	}
}

func t15Line(t *testing.T, env protocol.Envelope, names map[string]string) string {
	switch env.Type {
	case "room.peer.left":
		p := jtDecode[protocol.RoomPeerLeft](t, env.Payload)
		return "left:" + names[p.PeerID] + ":" + string(p.Reason)
	case "session.kicked":
		p := jtDecode[protocol.SessionKicked](t, env.Payload)
		return fmt.Sprintf("kicked:%s:%v", p.Kind, p.Banned)
	}
	if env.SenderID != "" {
		return string(env.Type) + ":from=" + names[env.SenderID]
	}
	return string(env.Type)
}

// End to end with real WebSocket clients: a copy to the target with the moderator as sender, the host-only
// results, and the refusals the hub gives from its own member table.
func TestModerationActionsOverWebSocket(t *testing.T) {
	x := newT13(t)
	cs := x.t15Room("room-a", "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]

	id := a.send("moderation.mute", "room-a", b.w.PeerID, protocol.ModerationMute{})
	ack := a.recvAck(id)
	var res protocol.ModerationResult
	t15Decode(t, ack.Result, &res)
	if !ack.OK || len(res.Affected) != 1 || res.Affected[0] != b.w.PeerID {
		t.Fatalf("ack = %+v result = %+v", ack, res)
	}
	got := b.recvType("moderation.mute")
	if got.SenderID != a.w.PeerID || got.TargetPeerID != b.w.PeerID || got.ID != id {
		t.Fatalf("the copy = %+v", got)
	}
	c.requireQuiet()
	a.requireQuiet()

	// no target: everybody else
	id = a.send("moderation.noise_suppression", "room-a", "", protocol.ModerationNoiseSuppression{Enabled: true})
	ack = a.recvAck(id)
	t15Decode(t, ack.Result, &res)
	if !ack.OK || len(res.Affected) != 2 {
		t.Fatalf("ack = %+v result = %+v", ack, res)
	}
	for _, cl := range []*t09Client{b, c} {
		env := cl.recvType("moderation.noise_suppression")
		if p := jtDecode[protocol.ModerationNoiseSuppression](t, env.Payload); !p.Enabled || env.SenderID != a.w.PeerID {
			t.Fatalf("copy = %+v %s", env, env.Payload)
		}
	}

	// a guest has no authority; the hub says so, nothing is delivered
	id = b.send("moderation.hide", "room-a", c.w.PeerID, protocol.ModerationHide{})
	b.wantFailure(id, protocol.CodeAuthForbidden)
	id = b.send("moderation.kick", "room-a", c.w.PeerID, protocol.ModerationKick{})
	b.wantFailure(id, protocol.CodeAuthForbidden)
	id = b.send("moderation.eject_all", "room-a", "", protocol.ModerationEjectAll{})
	b.wantFailure(id, protocol.CodeAuthForbidden)
	id = b.send("moderation.recording_notice", "room-a", "", protocol.ModerationRecordingNotice{Active: true})
	b.wantFailure(id, protocol.CodeAuthForbidden)
	// the host is not a target of itself; a peer that is not there is not found
	id = a.send("moderation.mute", "room-a", a.w.PeerID, protocol.ModerationMute{})
	a.wantFailure(id, protocol.CodePeerSelfTarget)
	id = a.send("moderation.hide", "room-a", "01890000-0000-7000-8000-00000000dead", protocol.ModerationHide{})
	a.wantFailure(id, protocol.CodePeerNotFound)
	// the router, not the hub, refuses a kick without a target
	id = a.send("moderation.kick", "room-a", "", protocol.ModerationKick{})
	a.wantFailure(id, protocol.CodeProtocolInvalidEnvelope)
	for _, cl := range cs {
		cl.requireQuiet()
	}
}

// A kick over the wire: session.kicked, then the close 4004 on the target's socket; the others hear the
// departure before the ack; the membership is gone when the ack arrives.
func TestKickOverWebSocket(t *testing.T) {
	x := newT13(t)
	cs := x.t15Room("room-a", "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	names := map[string]string{a.w.PeerID: "Alice", b.w.PeerID: "Bob", c.w.PeerID: "Carol"}

	id := a.send("moderation.kick", "room-a", b.w.PeerID, protocol.ModerationKick{Reason: "off topic"})
	t12Equal(t, "the moderator", a.t15FramesUntilAck(id, names), "left:Bob:kicked", "ack")
	if _, ok := x.mgr.Member("room-a", room.PeerID(b.w.PeerID)); ok {
		t.Fatal("the kicked member is still a member when the ack arrived")
	}
	t12Equal(t, "the others", c.t15Sync(names), "left:Bob:kicked")
	frames, code := b.readUntilClose()
	if code != int(protocol.CloseKicked) {
		t.Fatalf("close code = %d, want 4004", code)
	}
	var kicked []protocol.SessionKicked
	for _, env := range frames {
		if env.Type == "session.kicked" {
			kicked = append(kicked, jtDecode[protocol.SessionKicked](t, env.Payload))
		}
	}
	if len(kicked) != 1 || kicked[0].Kind != protocol.KickKindKick || kicked[0].By != a.w.PeerID || kicked[0].Reason != "off topic" || kicked[0].Banned {
		t.Fatalf("session.kicked frames = %+v among %v", kicked, t09Types(frames))
	}
}

// A ban over the wire: 4005, and the same browser is denied when it tries again, whatever session it comes with.
func TestBanOverWebSocket(t *testing.T) {
	x := newT13(t)
	cs := x.t15Room("room-a", "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	names := map[string]string{a.w.PeerID: "Alice", b.w.PeerID: "Bob", c.w.PeerID: "Carol"}

	id := a.send("moderation.ban", "room-a", b.w.PeerID, protocol.ModerationBan{})
	if got := a.t15FramesUntilAck(id, names); fmt.Sprint(got) != "[left:Bob:banned ack]" {
		t.Fatalf("the moderator saw %v", got)
	}
	t12Equal(t, "the others", c.t15Sync(names), "left:Bob:banned")
	frames, code := b.readUntilClose()
	if code != int(protocol.CloseBanned) {
		t.Fatalf("close code = %d, want 4005", code)
	}
	var banned bool
	for _, env := range frames {
		if env.Type == "session.kicked" {
			sk := jtDecode[protocol.SessionKicked](t, env.Payload)
			banned = sk.Kind == protocol.KickKindBan && sk.Banned
		}
	}
	if !banned {
		t.Fatalf("no session.kicked{ban} among %v", t09Types(frames))
	}
	again := x.dial() // the same browser, a new session
	again.send("room.join", "room-a", "", t10JoinPayload("Bob", t15UUID("Bob")))
	env := again.recvType("room.denied")
	if d := jtDecode[protocol.RoomDenied](t, env.Payload); d.Reason != protocol.DenyBanned {
		t.Fatalf("denied = %+v", d)
	}
	other := x.dial()
	other.send("room.join", "room-a", "", t10JoinPayload("Dave", t15UUID("Dave")))
	other.recvType("room.joined")
}

// eject_all over the wire: everybody else gets session.kicked and 4004, the sender stays and sees one
// departure per member before the ack.
func TestEjectAllOverWebSocket(t *testing.T) {
	x := newT13(t)
	cs := x.t15Room("room-a", "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	names := map[string]string{a.w.PeerID: "Alice", b.w.PeerID: "Bob", c.w.PeerID: "Carol"}

	id := a.send("moderation.eject_all", "room-a", "", protocol.ModerationEjectAll{Reason: "over"})
	if got := a.t15FramesUntilAck(id, names); fmt.Sprint(got) != "[left:Bob:ejected left:Carol:ejected ack]" {
		t.Fatalf("the moderator saw %v", got)
	}
	for _, cl := range []*t09Client{b, c} {
		frames, code := cl.readUntilClose()
		last := frames[len(frames)-1]
		if code != int(protocol.CloseKicked) || last.Type != "session.kicked" || jtDecode[protocol.SessionKicked](t, last.Payload).Kind != protocol.KickKindEjectAll {
			t.Fatalf("close = %d, frames = %v", code, t09Types(frames))
		}
	}
	if _, ok := x.mgr.Member("room-a", room.PeerID(a.w.PeerID)); !ok {
		t.Fatal("the sender was removed")
	}
	a.requireQuiet()
}

// The recording notice over the wire: everybody including the sender, the push before the ack, and
// room.joined carries it for a member who comes later.
func TestRecordingNoticeOverWebSocket(t *testing.T) {
	x := newT13(t)
	cs := x.t15Room("room-a", "Alice", "Bob")
	a, b := cs[0], cs[1]
	names := map[string]string{a.w.PeerID: "Alice", b.w.PeerID: "Bob"}
	id := a.send("moderation.recording_notice", "room-a", "", protocol.ModerationRecordingNotice{Active: true, Text: "Recording"})
	t12Equal(t, "the sender", a.t15FramesUntilAck(id, names), "moderation.recording_notice:from=Alice", "ack")
	t12Equal(t, "the other", b.t15Sync(names), "moderation.recording_notice:from=Alice")
	late := x.dial()
	late.send("room.join", "room-a", "", t10JoinPayload("Late", t15UUID("Late")))
	j := jtDecode[protocol.RoomJoined](t, late.recvType("room.joined").Payload)
	if j.RecordingNotice == nil || !j.RecordingNotice.Active || j.RecordingNotice.Text != "Recording" {
		t.Fatalf("room.joined.recordingNotice = %+v", j.RecordingNotice)
	}
}

// The command that reaches the hub carries the session, the id, the target of the envelope and the
// payload the router decoded, for every type of the family.
func TestModerationCommandsCarryTheRequest(t *testing.T) {
	const target = "01895555-0000-7000-8000-000000000001"
	for _, tc := range []struct {
		typ     protocol.MessageType
		target  string
		payload protocol.Payload
		check   func(t *testing.T, c room.Command)
	}{
		{"moderation.mute", target, &protocol.ModerationMute{}, func(t *testing.T, c room.Command) {
			a, ok := c.(room.ModActionCmd)
			if !ok || a.Type != "moderation.mute" || a.Target != target || a.Reply == nil || !a.Request || a.Remember == nil || a.Session == "" || a.ID != "req-1" {
				t.Fatalf("%T %+v", c, c)
			}
		}},
		{"moderation.hide", "", &protocol.ModerationHide{}, func(t *testing.T, c room.Command) {
			if a, ok := c.(room.ModActionCmd); !ok || a.Type != "moderation.hide" || a.Target != "" {
				t.Fatalf("%T %+v", c, c)
			}
		}},
		{"moderation.stop_screen", target, &protocol.ModerationStopScreen{}, func(t *testing.T, c room.Command) {
			if a, ok := c.(room.ModActionCmd); !ok || a.Type != "moderation.stop_screen" {
				t.Fatalf("%T %+v", c, c)
			}
		}},
		{"moderation.noise_suppression", "", &protocol.ModerationNoiseSuppression{Enabled: true}, func(t *testing.T, c room.Command) {
			a, ok := c.(room.ModActionCmd)
			p, _ := a.Payload.(*protocol.ModerationNoiseSuppression)
			if !ok || a.Type != "moderation.noise_suppression" || p == nil || !p.Enabled {
				t.Fatalf("%T %+v", c, c)
			}
		}},
		{"moderation.kick", target, &protocol.ModerationKick{Reason: "r"}, func(t *testing.T, c room.Command) {
			if k, ok := c.(room.KickCmd); !ok || k.Target != target || k.Reason != "r" || k.ID != "req-1" {
				t.Fatalf("%T %+v", c, c)
			}
		}},
		{"moderation.ban", target, &protocol.ModerationBan{Reason: "b"}, func(t *testing.T, c room.Command) {
			if k, ok := c.(room.BanCmd); !ok || k.Target != target || k.Reason != "b" {
				t.Fatalf("%T %+v", c, c)
			}
		}},
		{"moderation.eject_all", "", &protocol.ModerationEjectAll{Reason: "e"}, func(t *testing.T, c room.Command) {
			if k, ok := c.(room.EjectAllCmd); !ok || k.Reason != "e" {
				t.Fatalf("%T %+v", c, c)
			}
		}},
		{"moderation.recording_notice", "", &protocol.ModerationRecordingNotice{Active: true, Text: "t"}, func(t *testing.T, c room.Command) {
			if k, ok := c.(room.RecordingNoticeCmd); !ok || !k.Notice.Active || k.Notice.Text != "t" {
				t.Fatalf("%T %+v", c, c)
			}
		}},
	} {
		t.Run(string(tc.typ), func(t *testing.T) {
			u := newT13Unit(t)
			in, reply := u.msg(t, u.sess, tc.typ, "req-1", "room-a", tc.target, tc.payload)
			if err := u.d.Dispatch(context.Background(), in, reply); err != nil {
				t.Fatal(err)
			}
			c := <-u.hub.cmds
			tc.check(t, c)
		})
	}
}

// A payload of another type is a bug of the caller, answered internal and never submitted.
func TestModerationWrongPayloadIsInternal(t *testing.T) {
	for _, typ := range []protocol.MessageType{
		"moderation.mute", "moderation.hide", "moderation.stop_screen", "moderation.noise_suppression",
		"moderation.kick", "moderation.ban", "moderation.eject_all", "moderation.recording_notice",
	} {
		t.Run(string(typ), func(t *testing.T) {
			u := newT13Unit(t)
			in, reply := u.msg(t, u.sess, typ, "req-1", "room-a", "01895555-0000-7000-8000-000000000001", &protocol.PeerRename{DisplayName: "x"})
			err := u.d.Dispatch(context.Background(), in, reply)
			if ce := codedOf(err); ce == nil || ce.Code != protocol.CodeInternal {
				t.Fatalf("err = %v", err)
			}
			if len(u.hub.cmds) != 0 {
				t.Fatal("a command reached the hub")
			}
		})
	}
}
