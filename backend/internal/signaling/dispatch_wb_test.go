package signaling

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// Tests of the whiteboard over real WebSocket clients, the real router, a real room manager (P2-T20).
// Helpers carry the t20 prefix.

func t20Object(label string) json.RawMessage {
	return json.RawMessage(`{"type":"rect","left":1,"top":2,"label":"` + label + `"}`)
}

// t20Sized is a plaintext object of exactly n bytes that passes the plaintext rules (a string is at most 10 000
// characters: the size is spread over several).
func t20Sized(n int) json.RawMessage {
	head, tail := `{"type":"rect","s":[`, "]}"
	var sb strings.Builder
	sb.WriteString(head)
	left := n - len(head) - len(tail)
	for first := true; left > 0; first = false {
		sep := 0
		if !first {
			sep = 1
		}
		chunk := min(9000, left-sep-2)
		if left-sep-2 <= 9000 {
			chunk = left - sep - 2
		} else if left-sep-2-9000 < 3 { // leave room for a last chunk
			chunk = 8000
		}
		if !first {
			sb.WriteByte(',')
		}
		sb.WriteString(`"` + strings.Repeat("a", chunk) + `"`)
		left -= sep + chunk + 2
	}
	sb.WriteString(tail)
	return json.RawMessage(sb.String())
}

// t20Flush makes the hub process everything the others submitted before (it sends a request that changes
// nothing, peer.rename to the current name) and returns what cl received up to its answer.
func t20Flush(cl *t09Client, name string, others ...*t09Client) []protocol.Envelope {
	cl.t.Helper()
	for _, o := range others {
		o.sync() // what they sent has been submitted to the hub
	}
	id := cl.send("peer.rename", "room-a", "", protocol.PeerRename{DisplayName: name})
	var before []protocol.Envelope
	for {
		env := cl.recv()
		if env.AckOf == id {
			return before
		}
		before = append(before, env)
	}
}

func t20Upsert(cl *t09Client, room, id string, obj json.RawMessage) string {
	cl.t.Helper()
	return cl.send("wb.object.upsert", room, "", protocol.WbObjectUpsert{ObjectID: id, Object: obj})
}

// t20Version reads the ack of reqID and returns its version.
func (cl *t09Client) t20Version(reqID string) uint64 {
	cl.t.Helper()
	ack := cl.recvAck(reqID)
	if !ack.OK {
		cl.t.Fatalf("ack = %+v", ack.Error)
	}
	var v protocol.WbVersionResult
	if err := json.Unmarshal(ack.Result, &v); err != nil {
		cl.t.Fatal(err)
	}
	return v.Version
}

// The push precedes the ack, the other members get the same copy, and a retry of a removal after a resume
// is answered from the dedupe cache: one execution, one push.
func TestWhiteboardOverWebSocketPushBeforeAckAndRemoveRetryAfterResume(t *testing.T) {
	x := newT13(t)
	cs := x.room("room-a", "Alice", "Bob")
	a, b := cs[0], cs[1]

	id := t20Upsert(a, "room-a", "o1", t20Object("one"))
	push := a.recv()
	if push.Type != "wb.object.upsert" || push.AckOf != "" || push.SenderID != a.w.PeerID {
		t.Fatalf("first frame = %s from %q, want the push", push.Type, push.SenderID)
	}
	if up := jtDecode[protocol.WbObjectUpserted](t, push.Payload); up.ObjectID != "o1" || up.Version != 1 || up.AuthorID != a.w.PeerID || up.AuthorName != "Alice" {
		t.Fatalf("copy = %+v", up)
	}
	if v := a.t20Version(id); v != 1 {
		t.Fatalf("version = %d", v)
	}
	if got := b.recvType("wb.object.upsert"); string(got.Payload) != string(push.Payload) {
		t.Fatalf("bob's copy = %s, want %s", got.Payload, push.Payload)
	}

	rmID, frame := a.frame("wb.object.remove", "room-a", "", protocol.WbObjectRemove{ObjectID: "o1"})
	a.write(frame)
	if rm := a.recv(); rm.Type != "wb.object.remove" {
		t.Fatalf("first frame = %s", rm.Type)
	}
	first := a.recv()
	if first.AckOf != rmID || !t09Ack(t, first).OK {
		t.Fatalf("ack = %+v", first)
	}
	b.recvType("wb.object.remove")

	x.drop(a)
	a2 := x.resume(a.w.ResumeToken)
	a2.write(frame) // the client never saw the ack
	again := a2.recv()
	if again.AckOf != rmID || again.Type != "ack" || string(again.Payload) != string(first.Payload) {
		t.Fatalf("the retry got %s %s, want the cached %s", again.Type, again.Payload, first.Payload)
	}
	a2.requireQuiet()
	b.requireQuiet() // executed once: no second push
	// (the hub learns of the new connection of a resumed session with P2-T14: its push to a2 is not expected yet,
	// the ack is re-sent to the connection the session has now)
	id = t20Upsert(a2, "room-a", "o2", t20Object("two"))
	if v := a2.t20Version(id); v != 3 {
		t.Fatalf("version = %d, want 3 (the retry did not run the removal again)", v)
	}
	if up := jtDecode[protocol.WbObjectUpserted](t, b.recvType("wb.object.upsert").Payload); up.ObjectID != "o2" || up.Version != 3 {
		t.Fatalf("bob's copy = %+v", up)
	}
	// a removal of an object that is gone, as a NEW request, is wb.not_found
	rid := a2.send("wb.object.remove", "room-a", "", protocol.WbObjectRemove{ObjectID: "o1"})
	a2.wantFailure(rid, protocol.CodeWBNotFound)
}

func TestWhiteboardOverWebSocketLateJoinerGetsOneSnapshotAndTheOthersNone(t *testing.T) {
	x := newT13(t)
	cs := x.room("room-a", "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	for _, id := range []string{"o1", "o2"} {
		rid := t20Upsert(a, "room-a", id, t20Object(id))
		a.recvType("wb.object.upsert")
		a.t20Version(rid)
	}
	for _, o := range []*t09Client{b, c} {
		o.recvType("wb.object.upsert")
		o.recvType("wb.object.upsert")
	}
	d := x.dial()
	d.join("room-a", "Dave")
	joined := d.recvType("room.joined")
	if j := jtDecode[protocol.RoomJoined](t, joined.Payload); j.Wb.Version != 2 || j.Wb.ObjectCount != 2 {
		t.Fatalf("meta = %+v", j.Wb)
	}
	snap := d.recv()
	if snap.Type != "wb.snapshot" || snap.AckOf != "" || snap.RoomID != "room-a" {
		t.Fatalf("frame after the room.joined = %s, want wb.snapshot", snap.Type)
	}
	s := jtDecode[protocol.WbSnapshot](t, snap.Payload)
	if err := s.Validate(protocol.NewValidator()); err != nil || s.Part != 1 || s.Parts != 1 || len(s.Objects) != 2 || s.Meta == nil || s.Version != 2 {
		t.Fatalf("snapshot = %+v (%v)", s, err)
	}
	d.requireQuiet() // exactly one
	for _, o := range []*t09Client{a, b, c} {
		for _, f := range o.sync() {
			if f.Type == "wb.snapshot" {
				t.Fatal("a member that was already in the room received a snapshot")
			}
		}
	}
}

func TestWhiteboardOverWebSocketSnapshotGetAnswersBeforeTheParts(t *testing.T) {
	x := newT13(t)
	cs := x.room("room-a", "Alice", "Bob")
	a, b := cs[0], cs[1]
	rid := t20Upsert(a, "room-a", "o1", t20Object("one"))
	a.recvType("wb.object.upsert")
	a.t20Version(rid)
	b.recvType("wb.object.upsert")

	gid := b.send("wb.snapshot.get", "room-a", "", protocol.WbSnapshotGet{})
	ack := b.recv()
	if ack.AckOf != gid || !t09Ack(t, ack).OK {
		t.Fatalf("first frame = %s %s, want the ack", ack.Type, ack.Payload)
	}
	var res protocol.WbSnapshotGetResult
	if err := json.Unmarshal(t09Ack(t, ack).Result, &res); err != nil || res.Parts != 1 || res.Version != 1 {
		t.Fatalf("result = %+v (%v)", res, err)
	}
	part := b.recv()
	if p := jtDecode[protocol.WbSnapshot](t, part.Payload); part.Type != "wb.snapshot" || p.SnapshotID != res.SnapshotID || len(p.Objects) != 1 {
		t.Fatalf("part = %s %s", part.Type, part.Payload)
	}
	b.requireQuiet()
	a.requireQuiet()
}

// The rules for the source of an image are the protocol's, enforced before the hub: nothing that is refused
// is stored or forwarded, and what is allowed goes through.
func TestWhiteboardOverWebSocketImageSourceRules(t *testing.T) {
	x := newT13(t)
	cs := x.room("room-a", "Alice", "Bob")
	a, b := cs[0], cs[1]
	const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="
	img := func(src string) json.RawMessage {
		b, _ := json.Marshal(map[string]any{"type": "image", "src": src, "left": 0, "top": 0})
		return b
	}
	for _, c := range []struct {
		name, src string
		ok        bool
	}{
		{"png data url", png, true},
		{"https url", "https://example.com/a.png", true},
		{"svg data url", "data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+", false},
		{"data url with html", "data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==", false},
		{"plain http", "http://example.com/a.png", false},
		{"loopback literal", "https://127.0.0.1/a.png", false},
		{"private literal", "https://10.0.0.5/a.png", false},
		{"localhost", "https://localhost/a.png", false},
		{"javascript", "javascript:alert(1)", false},
		{"png with a lying prefix", "data:image/png;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PHN2Zz4=", false},
	} {
		id := t20Upsert(a, "room-a", "img", img(c.src))
		if c.ok {
			a.recvType("wb.object.upsert")
			a.t20Version(id)
			b.recvType("wb.object.upsert")
			continue
		}
		a.wantFailure(id, protocol.CodeProtocolInvalidPayload)
		if got := b.sync(); len(got) != 0 {
			t.Fatalf("%s: bob received %v", c.name, t09Types(got))
		}
	}
	// the reserved keys are stripped from what the clients get, and the author is the session
	id := t20Upsert(a, "room-a", "res", json.RawMessage(`{"type":"rect","wbAuthor":"x","authorId":"someone","authorName":"Mallory","version":99}`))
	push := a.recvType("wb.object.upsert")
	a.t20Version(id)
	up := jtDecode[protocol.WbObjectUpserted](t, push.Payload)
	if up.AuthorID != a.w.PeerID || up.AuthorName != "Alice" || strings.Contains(string(up.Object), "Mallory") || strings.Contains(string(up.Object), "wbAuthor") {
		t.Fatalf("copy = %s", push.Payload)
	}
}

func TestWhiteboardOverWebSocketObjectOver512KiBIsTooLarge(t *testing.T) {
	x := newT13(t)
	cs := x.room("room-a", "Alice", "Bob")
	a, b := cs[0], cs[1]
	id := t20Upsert(a, "room-a", "big", t20Sized(protocol.WbObjectMaxBytes+1))
	a.wantFailure(id, protocol.CodeWBTooLarge)
	if got := b.sync(); len(got) != 0 {
		t.Fatalf("bob received %v", t09Types(got))
	}
	// exactly the limit goes through
	fits := t20Sized(protocol.WbObjectMaxBytes)
	if len(fits) != protocol.WbObjectMaxBytes || len(t20Sized(protocol.WbObjectMaxBytes+1)) != protocol.WbObjectMaxBytes+1 {
		t.Fatalf("t20Sized is off: %d", len(fits))
	}
	id = t20Upsert(a, "room-a", "fits", fits)
	a.recvType("wb.object.upsert")
	a.t20Version(id)
	if up := jtDecode[protocol.WbObjectUpserted](t, b.recvType("wb.object.upsert").Payload); len(up.Object) != protocol.WbObjectMaxBytes {
		t.Fatalf("the copy of the largest object is %d bytes", len(up.Object))
	}
}

// Nothing crosses rooms and nothing is accepted from a session that is not a member.
func TestWhiteboardOverWebSocketStaysInItsRoom(t *testing.T) {
	x := newT13(t)
	a := x.room("room-a", "Alice")[0]
	xe := x.room("room-b", "Xenia")[0]
	id := t20Upsert(a, "room-a", "o1", t20Object("a"))
	a.recvType("wb.object.upsert")
	a.t20Version(id)
	xe.requireQuiet()
	// an envelope that names another room than the one of the session
	id = t20Upsert(a, "room-b", "o2", t20Object("b"))
	a.wantFailure(id, protocol.CodeRoomMismatch)
	xe.requireQuiet()
	// a connection that never joined
	n := x.dial()
	id = n.send("wb.snapshot.get", "room-a", "", protocol.WbSnapshotGet{})
	n.wantFailure(id, protocol.CodeRoomNotJoined)
	id = t20Upsert(n, "room-a", "o3", t20Object("n"))
	n.wantFailure(id, protocol.CodeRoomNotJoined)
	a.requireQuiet()
}

func TestWhiteboardOverWebSocketLockPointerAndPresenterActions(t *testing.T) {
	x := newT13(t)
	cs := x.room("room-a", "Alice", "Bob")
	a, b := cs[0], cs[1]

	// the actions are for presenters: the guest is refused, nothing is relayed
	id := b.send("wb.action", "room-a", "", protocol.WbAction{Action: protocol.WbActionLock})
	b.wantFailure(id, protocol.CodeAuthForbidden)
	a.requireQuiet()

	// pointers need the participant names
	b.send("wb.pointer", "room-a", "", protocol.WbPointer{X: 1, Y: 2, Active: true})
	if got := b.recvSessionErrorOf("wb.pointer"); got.Code != protocol.CodeWBPointerDisabled {
		t.Fatalf("session.error = %+v", got)
	}
	en := true
	id = a.send("wb.action", "room-a", "", protocol.WbAction{Action: protocol.WbActionParticipantNames, Enabled: &en})
	a.recvType("wb.action")
	a.t20Version(id)
	b.recvType("wb.action")
	a.send("wb.pointer", "room-a", "", protocol.WbPointer{X: 10, Y: 20, Active: true})
	ptr := b.recvType("wb.pointer")
	if ptr.SenderID != a.w.PeerID || jtDecode[protocol.WbPointer](t, ptr.Payload) != (protocol.WbPointer{X: 10, Y: 20, Active: true}) {
		t.Fatalf("pointer = %+v %s", ptr, ptr.Payload)
	}
	if got := t20Pointers(t20Flush(a, "Alice")); len(got) != 0 {
		t.Fatalf("the pointer was echoed to its owner: %+v", got) // not echoed
	}

	// 25 ms between two active pointers: the second one is dropped, silently; after the gap it passes
	b.send("wb.pointer", "room-a", "", protocol.WbPointer{X: 1, Y: 1, Active: true})
	b.send("wb.pointer", "room-a", "", protocol.WbPointer{X: 2, Y: 2, Active: true})
	if got := t20Pointers(t20Flush(a, "Alice", b)); len(got) != 1 || got[0].X != 1 {
		t.Fatalf("pointers = %+v, want only the first", got)
	}
	x.clk.Advance(25 * time.Millisecond)
	b.send("wb.pointer", "room-a", "", protocol.WbPointer{X: 3, Y: 3, Active: true})
	if got := t20Pointers(t20Flush(a, "Alice", b)); len(got) != 1 || got[0].X != 3 {
		t.Fatalf("pointers after the gap = %+v", got)
	}

	// out of range is the router's refusal, the hub never sees it
	b.send("wb.pointer", "room-a", "", map[string]any{"x": 1e6, "y": 0, "active": true})
	if got := b.recvSessionErrorOf("wb.pointer"); got.Code != protocol.CodeProtocolInvalidPayload {
		t.Fatalf("session.error = %+v", got)
	}

	// lock: the guest can neither draw, remove nor point; the host can
	oid := t20Upsert(a, "room-a", "o1", t20Object("a"))
	a.recvType("wb.object.upsert")
	a.t20Version(oid)
	b.recvType("wb.object.upsert")
	id = a.send("wb.action", "room-a", "", protocol.WbAction{Action: protocol.WbActionLock})
	a.recvType("wb.action")
	a.t20Version(id)
	b.recvType("wb.action")
	b.wantFailure(t20Upsert(b, "room-a", "o2", t20Object("b")), protocol.CodeWBLocked)
	b.wantFailure(b.send("wb.object.remove", "room-a", "", protocol.WbObjectRemove{ObjectID: "o1"}), protocol.CodeWBLocked)
	b.send("wb.pointer", "room-a", "", protocol.WbPointer{X: 5, Y: 5, Active: true})
	if got := b.recvSessionErrorOf("wb.pointer"); got.Code != protocol.CodeWBLocked {
		t.Fatalf("session.error = %+v", got)
	}
	if got := t20Pointers(t20Flush(a, "Alice", b)); len(got) != 0 {
		t.Fatalf("a locked pointer was relayed: %+v", got)
	}
	x.clk.Advance(time.Second)
	a.send("wb.pointer", "room-a", "", protocol.WbPointer{X: 7, Y: 7, Active: true})
	if got := t20Pointers(t20Flush(b, "Bob", a)); len(got) != 1 || got[0].X != 7 {
		t.Fatalf("host pointer = %+v", got)
	}
	// undo / redo / clear reach everybody
	id = a.send("wb.action", "room-a", "", protocol.WbAction{Action: protocol.WbActionClear})
	a.recvType("wb.action")
	a.t20Version(id)
	if act := jtDecode[protocol.WbAction](t, b.recvType("wb.action").Payload); act.Action != protocol.WbActionClear || act.Version != 2 {
		t.Fatalf("clear = %+v", act)
	}
}

// recvSessionErrorOf reads frames until the session.error that refers to a message of type typ.
func (cl *t09Client) recvSessionErrorOf(typ protocol.MessageType) protocol.SessionError {
	cl.t.Helper()
	for range 40 {
		env := cl.recv()
		if env.Type != "session.error" {
			continue
		}
		if se := t09SessionError(cl.t, env); se.RefType == typ {
			return se
		}
	}
	cl.t.Fatalf("no session.error for %s", typ)
	return protocol.SessionError{}
}

func t20Pointers(frames []protocol.Envelope) []protocol.WbPointer {
	var out []protocol.WbPointer
	for _, f := range frames {
		if f.Type == "wb.pointer" {
			var p protocol.WbPointer
			if json.Unmarshal(f.Payload, &p) == nil {
				out = append(out, p)
			}
		}
	}
	return out
}
