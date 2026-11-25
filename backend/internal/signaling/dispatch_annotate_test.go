package signaling

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// Tests of the screen-share annotations over real WebSocket clients, the real router and a real room manager
// (P2-T21). Helpers carry the t21 prefix.

const (
	t21Shape = `{"tool":"pencil","color":"#112233","width":0.01,"points":[{"x":0.1,"y":0.1},{"x":0.2,"y":0.2}]}`
	t21Text  = `{"text":"hello","x":0.5,"y":0.5,"color":"#112233","fontSize":16,"bold":false,"italic":false,"underline":false,"strikethrough":false,"boxWidth":0.3,"textAlign":"left","backgroundColor":"transparent","rotation":0}`
)

// t21Share makes cl share its screen and drains what every client got for it.
func t21Share(cl *t09Client, all ...*t09Client) {
	cl.t.Helper()
	on := true
	cl.send("peer.status", "room-a", "", protocol.PeerStatus{Media: protocol.PeerMediaPatch{Screen: &on}})
	for _, c := range all {
		c.recvType("room.peer.updated")
		c.sync()
	}
}

// t21Request sends a request and returns its id and frame.
func (cl *t09Client) t21Request(typ protocol.MessageType, payload any) string {
	cl.t.Helper()
	return cl.send(typ, "room-a", "", payload)
}

// t21Do sends a request of cl, requires its ok ack, and returns the copy that the other member got.
func t21Do(cl, other *t09Client, typ protocol.MessageType, payload any) protocol.Envelope {
	cl.t.Helper()
	id := cl.t21Request(typ, payload)
	if a := cl.recvAck(id); !a.OK {
		cl.t.Fatalf("%s: ack = %+v", typ, a.Error)
	}
	env := other.recvType(typ)
	if env.SenderID != cl.w.PeerID || env.ID != id {
		cl.t.Fatalf("%s: copy from %q id %q, want %q %q", typ, env.SenderID, env.ID, cl.w.PeerID, id)
	}
	return env
}

// All 15 types of 02 section 5.11 go through the real router (validation, registry, class) and the hub, and reach the
// other member as the copy the hub encoded; the live ones are events (no ack), the others requests.
func TestAnnotateOverWebSocketCoversTheFifteenTypes(t *testing.T) {
	x := newT13(t)
	cs := x.room("room-a", "Alice", "Bob")
	a, b := cs[0], cs[1]
	t21Share(a, a, b)
	target := protocol.AnnotateTarget{ScreenOwnerID: a.w.PeerID}
	shape, text := json.RawMessage(t21Shape), json.RawMessage(t21Text)
	seen := map[protocol.MessageType]bool{}
	do := func(cl, other *t09Client, typ protocol.MessageType, payload any) protocol.Envelope {
		seen[typ] = true
		return t21Do(cl, other, typ, payload)
	}
	live := func(typ protocol.MessageType, payload any) protocol.Envelope {
		seen[typ] = true
		b.send(typ, "room-a", "", payload)
		return a.recvType(typ)
	}

	// the three live types: events, no ack, a copy with the drawer
	if env := live("annotate.stroke", protocol.AnnotateStroke{AnnotateTarget: target, Stroke: json.RawMessage(`{"points":[{"x":0.1,"y":0.1}],"tool":"pen"}`), End: true}); jtDecode[protocol.AnnotateStroke](t, env.Payload).DrawerID != b.w.PeerID {
		t.Fatalf("stroke copy = %s", env.Payload)
	}
	live("annotate.laser", protocol.AnnotateLaser{AnnotateTarget: target, Point: json.RawMessage(`{"x":0.3,"y":0.4}`)})
	live("annotate.text.draft", protocol.AnnotateText{AnnotateTarget: target, AnnotationID: "t1", Text: json.RawMessage(strings.Replace(t21Text, `"hello"`, `""`, 1))}) // a draft may be empty
	b.requireQuiet()

	// stored by the drawer
	do(b, a, "annotate.shape.create", protocol.AnnotateShapeCreate{AnnotateTarget: target, AnnotationID: "s1", Shape: shape})
	do(b, a, "annotate.shape.move", protocol.AnnotateShapeMove{AnnotateTarget: target, AnnotationID: "s1", Points: json.RawMessage(`[{"x":0.5,"y":0.5},{"x":0.6,"y":0.6}]`)})
	do(b, a, "annotate.text.create", protocol.AnnotateText{AnnotateTarget: target, AnnotationID: "t1", Text: text})
	do(b, a, "annotate.text.update", protocol.AnnotateText{AnnotateTarget: target, AnnotationID: "t1", Text: text})
	do(b, a, "annotate.text.move", protocol.AnnotateTextMove{AnnotateTarget: target, AnnotationID: "t1", Pos: json.RawMessage(`{"x":0.2,"y":0.2}`)})

	// the owner: permissions (a push to itself too), erase, undo of the erase, clear
	id := a.t21Request("annotate.permissions", protocol.AnnotatePermissions{AnnotateTarget: target, Allowed: false})
	seen["annotate.permissions"] = true
	a.recvType("annotate.permissions")
	a.recvAck(id)
	if p := jtDecode[protocol.AnnotatePermissions](t, b.recvType("annotate.permissions").Payload); p.Allowed {
		t.Fatalf("permissions copy = %+v", p)
	}
	do(a, b, "annotate.shape.delete", protocol.AnnotateRef{AnnotateTarget: target, AnnotationID: "s1"})
	do(a, b, "annotate.text.delete", protocol.AnnotateRef{AnnotateTarget: target, AnnotationID: "t1"})
	if env := do(a, b, "annotate.shape.restore", protocol.AnnotateShapeCreate{AnnotateTarget: target, AnnotationID: "s1", Shape: shape, DrawerID: b.w.PeerID}); jtDecode[protocol.AnnotateShapeCreate](t, env.Payload).DrawerID != b.w.PeerID {
		t.Fatalf("restore copy = %s", env.Payload)
	}
	do(a, b, "annotate.text.restore", protocol.AnnotateText{AnnotateTarget: target, AnnotationID: "t1", Text: text, DrawerID: b.w.PeerID})
	// drawing is off, but Bob still clears his own shapes
	if p := jtDecode[protocol.AnnotateClear](t, do(b, a, "annotate.shape.clear", protocol.AnnotateClear{AnnotateTarget: target}).Payload); p.ClearAll || p.DrawerID != b.w.PeerID {
		t.Fatalf("shape.clear copy = %+v", p)
	}
	do(a, b, "annotate.text.clear", protocol.AnnotateClear{AnnotateTarget: target})

	if len(seen) != 15 {
		t.Fatalf("exercised %d types, want 15: %v", len(seen), seen)
	}
	a.requireQuiet()
	b.requireQuiet()
}

// What the router refuses never reaches the hub or the other members, and the drawer is the session's peer whatever the
// payload says.
func TestAnnotateOverWebSocketRouterRulesAndSpoofedDrawer(t *testing.T) {
	x := newT13(t)
	cs := x.room("room-a", "Alice", "Bob")
	a, b := cs[0], cs[1]
	t21Share(a, a, b)
	target := protocol.AnnotateTarget{ScreenOwnerID: a.w.PeerID}

	bad := strings.Replace(t21Shape, `"pencil"`, `"laser-cannon"`, 1)
	id := b.t21Request("annotate.shape.create", protocol.AnnotateShapeCreate{AnnotateTarget: target, AnnotationID: "s1", Shape: json.RawMessage(bad)})
	b.wantFailure(id, protocol.CodeProtocolInvalidPayload)
	id = a.t21Request("annotate.shape.restore", protocol.AnnotateShapeCreate{AnnotateTarget: target, AnnotationID: "s1", Shape: json.RawMessage(t21Shape)}) // no drawerId
	a.wantFailure(id, protocol.CodeProtocolInvalidPayload)
	id = b.t21Request("annotate.text.create", protocol.AnnotateText{AnnotateTarget: target, AnnotationID: "bad id!", Text: json.RawMessage(t21Text)})
	b.wantFailure(id, protocol.CodeProtocolInvalidPayload)
	id = b.t21Request("annotate.shape.create", protocol.AnnotateShapeCreate{AnnotateTarget: protocol.AnnotateTarget{ScreenOwnerID: "not-a-peer"}, AnnotationID: "s1", Shape: json.RawMessage(t21Shape)})
	b.wantFailure(id, protocol.CodeProtocolInvalidPayload)
	if got := a.sync(); len(got) != 0 {
		t.Fatalf("alice received %v", t09Types(got))
	}

	// the drawer named in the payload is ignored
	env := t21Do(b, a, "annotate.shape.create", protocol.AnnotateShapeCreate{AnnotateTarget: target, AnnotationID: "s2", Shape: json.RawMessage(t21Shape), DrawerID: a.w.PeerID})
	if p := jtDecode[protocol.AnnotateShapeCreate](t, env.Payload); p.DrawerID != b.w.PeerID {
		t.Fatalf("drawerId = %q, want Bob's %q", p.DrawerID, b.w.PeerID)
	}
	// the hub's domain errors come back as acks, for a live type as a session.error
	id = b.t21Request("annotate.shape.create", protocol.AnnotateShapeCreate{AnnotateTarget: target, AnnotationID: "s2", Shape: json.RawMessage(t21Shape)})
	b.wantFailure(id, protocol.CodeAnnotateExists)
	id = a.t21Request("annotate.permissions", protocol.AnnotatePermissions{AnnotateTarget: target, Allowed: false})
	a.recvType("annotate.permissions")
	a.recvAck(id)
	b.recvType("annotate.permissions")
	b.send("annotate.laser", "room-a", "", protocol.AnnotateLaser{AnnotateTarget: target, Point: json.RawMessage(`{"x":0.3,"y":0.4}`)})
	if se := b.recvSessionErrorOf("annotate.laser"); se.Code != protocol.CodeAnnotateForbidden {
		t.Fatalf("session.error = %+v", se)
	}
	id = b.t21Request("annotate.permissions", protocol.AnnotatePermissions{AnnotateTarget: target, Allowed: true})
	b.wantFailure(id, protocol.CodeAnnotateForbidden)
}

// A sealed body goes through opaque, in both directions, and is replayed unchanged to a late joiner; the room.joined of
// the joiner carries the stored annotations and the owners that turned drawing off.
func TestAnnotateOverWebSocketSealedBodyAndReplayToALateJoiner(t *testing.T) {
	x := newT13(t)
	cs := x.room("room-a", "Alice", "Bob")
	a, b := cs[0], cs[1]
	t21Share(a, a, b)
	target := protocol.AnnotateTarget{ScreenOwnerID: a.w.PeerID}
	sealed := json.RawMessage(`{"enc":"A256GCM","iv":"AAAAAAAAAAAAAAAA","ct":"` + strings.Repeat("A", 48) + `"}`)

	env := t21Do(b, a, "annotate.shape.create", protocol.AnnotateShapeCreate{AnnotateTarget: target, AnnotationID: "s1", Shape: sealed})
	if p := jtDecode[protocol.AnnotateShapeCreate](t, env.Payload); string(p.Shape) != string(sealed) {
		t.Fatalf("sealed copy = %s", p.Shape)
	}
	t21Do(b, a, "annotate.text.create", protocol.AnnotateText{AnnotateTarget: target, AnnotationID: "t1", Text: json.RawMessage(t21Text)})
	id := a.t21Request("annotate.permissions", protocol.AnnotatePermissions{AnnotateTarget: target, Allowed: false})
	a.recvType("annotate.permissions")
	a.recvAck(id)
	b.recvType("annotate.permissions")

	d := x.dial()
	d.join("room-a", "Dave")
	j := jtDecode[protocol.RoomJoined](t, d.recvType("room.joined").Payload)
	if len(j.Annotations.Shapes) != 1 || string(j.Annotations.Shapes[0].Shape) != string(sealed) || j.Annotations.Shapes[0].DrawerID != b.w.PeerID ||
		len(j.Annotations.Texts) != 1 || j.Annotations.Texts[0].AnnotationID != "t1" ||
		len(j.Annotations.Disabled) != 1 || j.Annotations.Disabled[0] != a.w.PeerID {
		t.Fatalf("replay = %+v", j.Annotations)
	}
	var want, got map[string]any
	if json.Unmarshal([]byte(t21Text), &want) != nil || json.Unmarshal(j.Annotations.Texts[0].Text, &got) != nil || len(got) != len(want) {
		t.Fatalf("replayed text = %s", j.Annotations.Texts[0].Text)
	}
	if err := j.Validate(protocol.NewValidator()); err != nil {
		t.Fatalf("room.joined does not validate: %v", err)
	}
}

// A request is effectively-once: the client that never saw the ack re-sends the same frame after a resume, the hub
// does not run it twice (no annotate.exists, no second copy for the others).
func TestAnnotateOverWebSocketCreateRetryAfterResumeRunsOnce(t *testing.T) {
	x := newT13(t)
	cs := x.room("room-a", "Alice", "Bob")
	a, b := cs[0], cs[1]
	t21Share(a, a, b)
	target := protocol.AnnotateTarget{ScreenOwnerID: a.w.PeerID}

	id, frame := b.frame("annotate.shape.create", "room-a", "", protocol.AnnotateShapeCreate{AnnotateTarget: target, AnnotationID: "s1", Shape: json.RawMessage(t21Shape)})
	b.write(frame)
	first := b.recv()
	if first.AckOf != id || !t09Ack(t, first).OK {
		t.Fatalf("ack = %+v", first)
	}
	a.recvType("annotate.shape.create")

	x.drop(b)
	b2 := x.resume(b.w.ResumeToken)
	b2.write(frame) // the client never saw the ack
	again := b2.recv()
	if again.AckOf != id || again.Type != "ack" || string(again.Payload) != string(first.Payload) {
		t.Fatalf("the retry got %s %s, want the cached %s", again.Type, again.Payload, first.Payload)
	}
	b2.requireQuiet()
	a.requireQuiet() // executed once: no second copy
}
