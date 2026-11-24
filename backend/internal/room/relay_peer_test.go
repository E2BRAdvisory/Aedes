package room_test

import (
	"bytes"
	"encoding/json"
	"fmt"
	"reflect"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/room/roomtest"
)

// Tests of peer.status, peer.rename, chat.relay and chat.room_emoji (P2-T13).

// ---- peer.status ----

func rlStatus(p protocol.PeerMediaPatch) func(room.MemberCmd) room.Command {
	return func(b room.MemberCmd) room.Command { return room.PeerStatusCmd{MemberCmd: b, Media: p} }
}

func rlUpdated(t testing.TB, env protocol.Envelope) protocol.RoomPeerUpdated {
	t.Helper()
	if env.Type != "room.peer.updated" {
		t.Fatalf("type = %s", env.Type)
	}
	return jtDecode[protocol.RoomPeerUpdated](t, env.Payload)
}

// Every flag of the media state is applied, pushed alone to every member including the sender, and
// visible in the member snapshot and to a late joiner.
func TestPeerStatusEveryFlagIsPushedToEveryoneIncludingTheSender(t *testing.T) {
	// the join media is hasAudio, hasVideo and audio on: the patches below flip each flag
	flags := []struct {
		name  string
		patch protocol.PeerMediaPatch
		check func(m protocol.PeerMedia) bool
	}{
		{"hasAudio", protocol.PeerMediaPatch{HasAudio: rlBool(false)}, func(m protocol.PeerMedia) bool { return !m.HasAudio }},
		{"hasVideo", protocol.PeerMediaPatch{HasVideo: rlBool(false)}, func(m protocol.PeerMedia) bool { return !m.HasVideo }},
		{"audio", protocol.PeerMediaPatch{Audio: rlBool(false)}, func(m protocol.PeerMedia) bool { return !m.Audio }},
		{"video", protocol.PeerMediaPatch{Video: rlBool(true)}, func(m protocol.PeerMedia) bool { return m.Video }},
		{"screen", protocol.PeerMediaPatch{Screen: rlBool(true)}, func(m protocol.PeerMedia) bool { return m.Screen }},
		{"hand", protocol.PeerMediaPatch{Hand: rlBool(true)}, func(m protocol.PeerMedia) bool { return m.Hand }},
		{"rec", protocol.PeerMediaPatch{Rec: rlBool(true)}, func(m protocol.PeerMedia) bool { return m.Rec }},
		{"privacy", protocol.PeerMediaPatch{Privacy: rlBool(true)}, func(m protocol.PeerMedia) bool { return m.Privacy }},
	}
	for _, tc := range flags {
		t.Run(tc.name, func(t *testing.T) {
			e := newJT(t, room.Config{})
			hub := e.hub("room-a")
			cs := e.rlRoom(hub, "Alice", "Bob", "Carol")
			a := cs[0]
			m := rlMark(cs...)
			if o := e.rlSubmit(hub, a, rlStatus(tc.patch)); o.Err != nil || o.Res.Frame != nil {
				t.Fatalf("an event has no response: %+v %+v", o.Res, o.Err)
			}
			for i, c := range cs { // the sender too
				got := rlSince(t, c, m[i])
				if len(got) != 1 {
					t.Fatalf("%s got %v", c.join.DisplayName, jtTypes(t, c.conn)[m[i]:])
				}
				up := rlUpdated(t, got[0])
				if up.PeerID != string(a.pid) || !reflect.DeepEqual(up.Changes, protocol.PeerChanges{Media: &tc.patch}) {
					t.Fatalf("update = %+v", up)
				}
				if got[0].SenderID != "" || got[0].AckOf != "" {
					t.Fatalf("a push has no senderId and no ackOf: %+v", got[0])
				}
			}
			mi, ok := e.h.Manager.Member("room-a", a.pid)
			if !ok || !tc.check(mi.Media) {
				t.Fatalf("snapshot media = %+v", mi.Media)
			}
			// a late joiner sees the flag in its snapshot
			dan := e.client("Dan")
			j := e.mustJoin(hub, dan)
			var self *protocol.PeerInfo
			for i := range j.Peers {
				if j.Peers[i].PeerID == string(a.pid) {
					self = &j.Peers[i]
				}
			}
			if self == nil || !tc.check(self.Media) {
				t.Fatalf("room.joined shows %+v", self)
			}
		})
	}
}

// Only what changes is pushed: a flag restated as it is stays out, and a status that changes nothing
// pushes nothing.
func TestPeerStatusPushesOnlyWhatChanged(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.rlRoom(hub, "Alice", "Bob")
	a, b := cs[0], cs[1]
	m := rlMark(a, b)
	// audio is on already, rec is off already, the hand goes up
	e.rlSubmit(hub, a, rlStatus(protocol.PeerMediaPatch{Audio: rlBool(true), Rec: rlBool(false), Hand: rlBool(true)}))
	got := rlSince(t, b, m[1])
	if len(got) != 1 || !reflect.DeepEqual(rlUpdated(t, got[0]).Changes.Media, &protocol.PeerMediaPatch{Hand: rlBool(true)}) {
		t.Fatalf("bob got %v", got)
	}
	m = rlMark(a, b)
	e.rlSubmit(hub, a, rlStatus(protocol.PeerMediaPatch{Hand: rlBool(true), Audio: rlBool(true)}))
	rlQuiet(t, cs, m)
}

// screen:false is a status like any other and reaches everybody; the annotation cleanup behind it is the
// hook of P2-T21 (hub.onScreenStopped), empty today.
func TestPeerStatusScreenStopIsPushed(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.rlRoom(hub, "Alice", "Bob")
	a, b := cs[0], cs[1]
	e.rlSubmit(hub, a, rlStatus(protocol.PeerMediaPatch{Screen: rlBool(true)}))
	m := rlMark(a, b)
	e.rlSubmit(hub, a, rlStatus(protocol.PeerMediaPatch{Screen: rlBool(false)}))
	for i, c := range cs {
		got := rlSince(t, c, m[i])
		if len(got) != 1 || !reflect.DeepEqual(rlUpdated(t, got[0]).Changes.Media, &protocol.PeerMediaPatch{Screen: rlBool(false)}) {
			t.Fatalf("%s got %v", c.join.DisplayName, jtTypes(t, c.conn)[m[i]:])
		}
	}
}

// What a peer changed survives a rebuild of the hub (publishMembers keeps the seed current).
func TestPeerStatusAndRenameSurviveARebuild(t *testing.T) {
	e := newJT(t, room.Config{})
	old := e.hub("room-a")
	cs := e.rlRoom(old, "Alice", "Bob")
	a, b := cs[0], cs[1]
	e.rlSubmit(old, a, rlStatus(protocol.PeerMediaPatch{Hand: rlBool(true), Rec: rlBool(true)}))
	if o := e.rlSubmit(old, a, func(base room.MemberCmd) room.Command {
		return room.RenameCmd{MemberCmd: base, DisplayName: "Alicia"}
	}); o.Err != nil {
		t.Fatal(o.Err)
	}
	m := rlMark(b)
	for range 5 {
		panicOnce(t, old)
	}
	waitDone(t, old)
	roomtest.Sync(t, mustGet(t, e.h, "room-a"))
	got := rlSince(t, b, m[0])
	if len(got) != 1 || got[0].Type != "room.joined" {
		t.Fatalf("bob frames = %v", jtTypes(t, b.conn)[m[0]:])
	}
	j := jtDecode[protocol.RoomJoined](t, got[0].Payload)
	if len(j.Peers) != 1 || j.Peers[0].DisplayName != "Alicia" || !j.Peers[0].Media.Hand || !j.Peers[0].Media.Rec {
		t.Fatalf("after the rebuild: %+v", j.Peers)
	}
}

// ---- peer.rename ----

func rlRename(name string, avatar *string) func(room.MemberCmd) room.Command {
	return func(b room.MemberCmd) room.Command {
		return room.RenameCmd{MemberCmd: b, DisplayName: name, Avatar: avatar}
	}
}

func rlStr(s string) *string { return &s }

func TestRenamePushesTheChangeToEveryoneBeforeTheAck(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.rlRoom(hub, "Alice", "Bob")
	a, b := cs[0], cs[1]
	m := rlMark(a, b)
	o := e.rlSubmit(hub, a, rlRename("Alicia", rlStr("https://example.com/a.png")))
	if o.Err != nil || o.Res.Type != "ack" {
		t.Fatalf("%+v %+v", o.Res, o.Err)
	}
	want := protocol.PeerChanges{DisplayName: rlStr("Alicia"), Avatar: rlStr("https://example.com/a.png")}
	for i, c := range cs {
		got := rlSince(t, c, m[i])
		if up := rlUpdated(t, got[0]); up.PeerID != string(a.pid) || !reflect.DeepEqual(up.Changes, want) {
			t.Fatalf("%s: %+v", c.join.DisplayName, up)
		}
		if (i == 0) != (len(got) == 2) { // the ack goes to the sender only
			t.Fatalf("%s frames = %v", c.join.DisplayName, jtTypes(t, c.conn)[m[i]:])
		}
	}
	mi, _ := e.h.Manager.Member("room-a", a.pid)
	if mi.Name != "Alicia" || mi.Avatar != "https://example.com/a.png" {
		t.Fatalf("snapshot = %+v", mi)
	}
	// the avatar alone, and clearing it
	m = rlMark(a, b)
	e.rlSubmit(hub, a, rlRename("Alicia", rlStr("")))
	up := rlUpdated(t, rlSince(t, b, m[1])[0])
	if up.Changes.DisplayName != nil || up.Changes.Avatar == nil || *up.Changes.Avatar != "" {
		t.Fatalf("clearing the avatar: %+v", up.Changes)
	}
	// nothing changes: a success, nothing is pushed
	m = rlMark(a, b)
	if o := e.rlSubmit(hub, a, rlRename("Alicia", nil)); o.Err != nil {
		t.Fatal(o.Err)
	}
	if got := jtTypes(t, a.conn)[m[0]:]; len(got) != 1 || got[0] != "ack" {
		t.Fatalf("alice frames = %v", got)
	}
	rlQuiet(t, []*jtClient{b}, m[1:])
}

func TestRenameOfAVerifiedNameIsRefused(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	vera := e.client("Whoever")
	vera.ident = jtVerifiedIdentity("oidc:i|7", "Vera", true)
	e.mustJoin(hub, vera)
	bob := e.client("Bob")
	e.mustJoin(hub, bob)
	m := rlMark(vera, bob)
	o := e.rlSubmit(hub, vera, rlRename("Vera Rossi", nil))
	if o.Err == nil || o.Err.Code != protocol.CodePeerNameLocked {
		t.Fatalf("%+v", o.Err)
	}
	// the avatar does not get around the lock: the request is refused as a whole
	if o := e.rlSubmit(hub, vera, rlRename("Vera", rlStr("https://example.com/v.png"))); o.Err == nil || o.Err.Code != protocol.CodePeerNameLocked {
		t.Fatalf("avatar of a verified name: %+v", o.Err)
	}
	if mi, _ := e.h.Manager.Member("room-a", vera.pid); mi.Name != "Vera" || mi.Avatar != "" {
		t.Fatalf("the name changed: %q", mi.Name)
	}
	rlQuiet(t, []*jtClient{vera, bob}, m)
	// a peer whose identity does not pin the name may rename
	if o := e.rlSubmit(hub, bob, rlRename("Bobby", nil)); o.Err != nil {
		t.Fatalf("%+v", o.Err)
	}
}

func TestRenameUniqueness(t *testing.T) {
	for _, dup := range []bool{false, true} {
		t.Run(fmt.Sprintf("allow duplicates=%v", dup), func(t *testing.T) {
			e := newJT(t, room.Config{AllowDuplicateNames: dup, LobbyDefault: true})
			hub := e.hub("room-a")
			alice, bob := e.client("Alice"), e.client("Bob")
			e.mustJoin(hub, alice)
			bob.ident = jtVerifiedIdentity("oidc:i|8", "Bob", false)
			e.mustJoin(hub, bob)
			wendy := e.client("Wendy")
			if o := e.join(hub, wendy); o.Res.Type != "lobby.waiting" {
				t.Fatalf("%+v", o)
			}
			for _, name := range []string{"bob", "BOB", "wendy"} { // a member and a waiter, case-insensitive
				o := e.rlSubmit(hub, alice, rlRename(name, nil))
				if dup != (o.Err == nil) || (o.Err != nil && o.Err.Code != protocol.CodeRoomNameTaken) {
					t.Fatalf("rename to %q: %+v", name, o.Err)
				}
				if o.Err == nil {
					e.rlSubmit(hub, alice, rlRename("Alice", nil))
				}
			}
			// the own name in another case is not a clash with oneself
			if o := e.rlSubmit(hub, alice, rlRename("ALICE", nil)); o.Err != nil {
				t.Fatalf("%+v", o.Err)
			}
			if mi, _ := e.h.Manager.Member("room-a", alice.pid); !dup && mi.Name != "ALICE" {
				t.Fatalf("name = %q", mi.Name)
			}
		})
	}
}

// ---- chat.relay ----

// rlPlain is the canonical plaintext body of a chat message.
func rlPlain(text string, private bool) json.RawMessage {
	b, err := json.Marshal(protocol.ChatBody{MsgID: "01893333-0000-7000-8000-00000000abcd", Text: text, Kind: protocol.ChatKindText, Private: private})
	if err != nil {
		panic(err)
	}
	return b
}

const rlSealed = `{"enc":"A256GCM","iv":"AAAAAAAAAAAAAAAA","ct":"c2VhbGVkLWJvZHk","kid":"0a1b2c3d"}`

func rlChat(target room.PeerID, recipients []string, body json.RawMessage) func(room.MemberCmd) room.Command {
	return func(b room.MemberCmd) room.Command {
		return room.ChatRelayCmd{MemberCmd: b, Target: target, Relay: protocol.ChatRelay{Body: body, Recipients: recipients}}
	}
}

func rlIDs(cs ...*jtClient) []string {
	out := make([]string, len(cs))
	for i, c := range cs {
		out[i] = string(c.pid)
	}
	return out
}

// rlDelivered reads ack.result.delivered from the frame the hub queued.
func rlDelivered(t testing.TB, o rlOut) int {
	t.Helper()
	var env protocol.Envelope
	if err := json.Unmarshal(o.Res.Frame, &env); err != nil {
		t.Fatalf("frame: %v", err)
	}
	ack := jtDecode[protocol.Ack](t, env.Payload)
	if !ack.OK {
		t.Fatalf("ack = %+v", ack)
	}
	return jtDecode[protocol.ChatRelayResult](t, ack.Result).Delivered
}

func TestChatRelayTargetedReachesOnlyTheTarget(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.rlRoom(hub, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	m := rlMark(a, b, c)
	body := rlPlain("psst", true)
	o := e.rlSubmit(hub, a, rlChat(b.pid, nil, body))
	if o.Err != nil || o.Res.Type != "ack" || rlDelivered(t, o) != 1 {
		t.Fatalf("%+v %+v", o.Res, o.Err)
	}
	rlQuiet(t, []*jtClient{c}, []int{m[2]})
	got := rlSince(t, b, m[1])
	if len(got) != 1 {
		t.Fatalf("bob got %v", jtTypes(t, b.conn)[m[1]:])
	}
	env := got[0]
	if env.Type != "chat.relay" || env.SenderID != string(a.pid) || env.TargetPeerID != string(b.pid) || env.ID != o.ID || env.AckOf != "" {
		t.Fatalf("copy = %+v", env)
	}
	if want := `{"body":` + string(body) + `}`; string(env.Payload) != want {
		t.Fatalf("payload = %s\nwant      %s", env.Payload, want)
	}
	// the sender gets its ack and nothing else
	ga := rlSince(t, a, m[0])
	if len(ga) != 1 || ga[0].Type != "ack" || ga[0].AckOf != o.ID {
		t.Fatalf("alice got %v", jtTypes(t, a.conn)[m[0]:])
	}
}

func TestChatRelayToTheListedRecipients(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	other := e.hub("room-b")
	cs := e.rlRoom(hub, "Alice", "Bob", "Carol", "Dan")
	a, b, c, d := cs[0], cs[1], cs[2], cs[3]
	x := e.rlRoom(other, "Xenia")[0]
	m := rlMark(a, b, c, d, x)
	ids := append(rlIDs(b, c, a, b), string(x.pid), "01895555-0000-7000-8000-000000000001") // self, a duplicate, another room, an unknown peer
	o := e.rlSubmit(hub, a, rlChat("", ids, json.RawMessage(rlSealed)))
	if o.Err != nil || rlDelivered(t, o) != 2 {
		t.Fatalf("%+v %+v", o.Res, o.Err)
	}
	for _, i := range []int{1, 2} {
		got := rlSince(t, cs[i], m[i])
		if len(got) != 1 || got[0].Type != "chat.relay" || got[0].TargetPeerID != "" || got[0].SenderID != string(a.pid) {
			t.Fatalf("%s got %v", cs[i].join.DisplayName, jtTypes(t, cs[i].conn)[m[i]:])
		}
		// the list is the sender's routing hint; the body is the sealed value, byte for byte
		if want := `{"body":` + rlSealed + `}`; string(got[0].Payload) != want {
			t.Fatalf("payload = %s", got[0].Payload)
		}
	}
	rlQuiet(t, []*jtClient{d, x}, []int{m[3], m[4]})
	if got := rlSince(t, a, m[0]); len(got) != 1 || got[0].Type != "ack" {
		t.Fatalf("alice got %v", jtTypes(t, a.conn)[m[0]:])
	}
}

// With neither a target nor recipients there is nobody to deliver to: a success with a zero count.
func TestChatRelayWithoutTargetOrRecipientsDeliversNothing(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.rlRoom(hub, "Alice", "Bob")
	m := rlMark(cs[1])
	o := e.rlSubmit(hub, cs[0], rlChat("", nil, rlPlain("hello", false)))
	if o.Err != nil || rlDelivered(t, o) != 0 {
		t.Fatalf("%+v %+v", o.Res, o.Err)
	}
	rlQuiet(t, cs[1:], m)
}

// Fix 3: a private conversation is never relayed to a list, and never without a target.
func TestChatRelayPrivateWithoutATargetIsRefused(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.rlRoom(hub, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	m := rlMark(b, c)
	for name, recipients := range map[string][]string{"no list": nil, "a list": rlIDs(b, c)} {
		o := e.rlSubmit(hub, a, rlChat("", recipients, rlPlain("secret", true)))
		if o.Err == nil || o.Err.Code != protocol.CodeProtocolInvalidPayload || o.Err.Field != "/payload/body/private" {
			t.Fatalf("%s: %+v", name, o.Err)
		}
	}
	rlQuiet(t, []*jtClient{b, c}, m)
	// the same body to its one recipient is delivered
	if o := e.rlSubmit(hub, a, rlChat(b.pid, nil, rlPlain("secret", true))); o.Err != nil || rlDelivered(t, o) != 1 {
		t.Fatalf("%+v", o.Err)
	}
	// a sealed body cannot be read: the hub relays it to the list it is given
	if o := e.rlSubmit(hub, a, rlChat("", rlIDs(c), json.RawMessage(rlSealed))); o.Err != nil || rlDelivered(t, o) != 1 {
		t.Fatalf("%+v", o.Err)
	}
}

func TestChatRelayTargetRulesAndSlowRecipients(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.rlRoom(hub, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	if o := e.rlSubmit(hub, a, rlChat(a.pid, nil, rlPlain("me", false))); o.Err == nil || o.Err.Code != protocol.CodePeerSelfTarget {
		t.Fatalf("self: %+v", o.Err)
	}
	if o := e.rlSubmit(hub, a, rlChat("01895555-0000-7000-8000-000000000001", nil, rlPlain("who", false))); o.Err == nil || o.Err.Code != protocol.CodePeerNotFound {
		t.Fatalf("unknown: %+v", o.Err)
	}
	if o := e.rlSubmit(hub, e.client("Stranger"), rlChat(b.pid, nil, rlPlain("hi", false))); o.Err == nil || o.Err.Code != protocol.CodeRoomNotJoined {
		t.Fatalf("stranger: %+v", o.Err)
	}
	// a recipient that cannot take frames is closed and not counted; the others are served
	b.conn.SetSendOK(false)
	o := e.rlSubmit(hub, a, rlChat("", rlIDs(b, c), rlPlain("all", false)))
	if o.Err != nil || rlDelivered(t, o) != 1 || !hasClose(b.conn, protocol.CloseSlowConsumer) {
		t.Fatalf("%+v delivered closes=%v", o.Err, b.conn.Closes())
	}
}

// ---- chat.room_emoji ----

func TestRelayRoomEmojiReachesEveryoneIncludingTheSender(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.rlRoom(hub, "Alice", "Bob", "Carol")
	a := cs[0]
	m := rlMark(cs...)
	em := protocol.ChatRoomEmoji{Emoji: "\U0001F389", Shortcodes: ":tada:"}
	o := e.rlSubmit(hub, a, func(b room.MemberCmd) room.Command { return room.RoomEmojiCmd{MemberCmd: b, Emoji: em} })
	if o.Err != nil || o.Res.Frame != nil {
		t.Fatalf("an event has no response: %+v %+v", o.Res, o.Err)
	}
	want, _ := json.Marshal(em)
	for i, c := range cs {
		got := rlSince(t, c, m[i])
		if len(got) != 1 {
			t.Fatalf("%s got %v", c.join.DisplayName, jtTypes(t, c.conn)[m[i]:])
		}
		env := got[0]
		if env.Type != "chat.room_emoji" || env.SenderID != string(a.pid) || env.TargetPeerID != "" || env.ID != o.ID || !bytes.Equal(env.Payload, want) {
			t.Fatalf("%s: %+v", c.join.DisplayName, env)
		}
	}
}
