package room_test

import (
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

// Tests of the screen-share annotations (P2-T21). Helpers carry the an prefix. A room is Alice (host), Bob and
// Carol; Alice shares her screen unless a test says otherwise.

const (
	anShapeJSON = `{"tool":"pencil","color":"#112233","width":0.01,"points":[{"x":0.1,"y":0.1},{"x":0.2,"y":0.2}]}`
	anTextJSON  = `{"text":"hello","x":0.5,"y":0.5,"color":"#112233","fontSize":16,"bold":false,"italic":false,"underline":false,"strikethrough":false,"boxWidth":0.3,"textAlign":"left","backgroundColor":"transparent","rotation":0}`
)

// anSealed is a sealed body whose ciphertext has n base64url characters (n a multiple of 4, at least 24).
func anSealed(n int) json.RawMessage {
	return json.RawMessage(`{"enc":"A256GCM","iv":"AAAAAAAAAAAAAAAA","ct":"` + strings.Repeat("A", n) + `"}`)
}

// anLive are the three relay-only types: events, not requests.
var anLive = map[protocol.MessageType]bool{"annotate.stroke": true, "annotate.laser": true, "annotate.text.draft": true}

// anRoom joins the named clients and makes the first one share its screen.
func anRoom(t *testing.T, cfg room.Config, names ...string) (*jtEnv, room.RoomHub, []*jtClient) {
	t.Helper()
	e := newJT(t, cfg)
	hub := e.hub("room-a")
	cs := e.rlRoom(hub, names...)
	anShare(e, hub, cs[0], true)
	return e, hub, cs
}

func anShare(e *jtEnv, hub room.RoomHub, c *jtClient, on bool) {
	e.t.Helper()
	if o := e.rlSubmit(hub, c, rlStatus(protocol.PeerMediaPatch{Screen: rlBool(on)})); o.Err != nil {
		e.t.Fatalf("peer.status: %+v", o.Err)
	}
}

func anT(owner *jtClient) protocol.AnnotateTarget {
	return protocol.AnnotateTarget{ScreenOwnerID: string(owner.pid)}
}

// anDo sends one annotate.* message of c (an event for the live types, a request for the others).
func anDo(e *jtEnv, hub room.RoomHub, c *jtClient, typ protocol.MessageType, p protocol.Payload) rlOut {
	e.t.Helper()
	build := func(b room.MemberCmd) room.Command { return room.AnnotateCmd{MemberCmd: b, Type: typ, Payload: p} }
	if anLive[typ] {
		return e.rlEvent(hub, c, build)
	}
	return e.rlSubmit(hub, c, build)
}

func anOK(t testing.TB, o rlOut) {
	t.Helper()
	if o.Err != nil {
		t.Fatalf("request failed: %+v", o.Err)
	}
}

func anFail(t testing.TB, o rlOut, code protocol.ErrorCode) {
	t.Helper()
	if o.Err == nil || o.Err.Code != code {
		t.Fatalf("outcome = %+v, want the failure %s", o.Err, code)
	}
}

func (e *jtEnv) anShapeCreate(hub room.RoomHub, by, owner *jtClient, id, body string) rlOut {
	return anDo(e, hub, by, "annotate.shape.create", &protocol.AnnotateShapeCreate{AnnotateTarget: anT(owner), AnnotationID: id, Shape: json.RawMessage(body)})
}

func (e *jtEnv) anTextCreate(hub room.RoomHub, by, owner *jtClient, id, body string) rlOut {
	return anDo(e, hub, by, "annotate.text.create", &protocol.AnnotateText{AnnotateTarget: anT(owner), AnnotationID: id, Text: json.RawMessage(body)})
}

func (e *jtEnv) anDelete(hub room.RoomHub, by, owner *jtClient, typ protocol.MessageType, id string) rlOut {
	return anDo(e, hub, by, typ, &protocol.AnnotateRef{AnnotateTarget: anT(owner), AnnotationID: id})
}

func anStats(t testing.TB, hub room.RoomHub) room.AnnStats {
	t.Helper()
	var s room.AnnStats
	run(t, hub, func(h room.HubAccess) { s = h.AnnStats() })
	if !s.Consistent {
		t.Fatalf("the counters disagree with the items: %+v", s)
	}
	return s
}

// anGot are the annotate.* frames c received after its mark (the rest, such as peer updates, is not of interest).
func anGot(t testing.TB, c *jtClient, mark int) []protocol.Envelope {
	t.Helper()
	var out []protocol.Envelope
	for _, env := range rlSince(t, c, mark) {
		if strings.HasPrefix(string(env.Type), "annotate.") {
			out = append(out, env)
		}
	}
	return out
}

// anOnly requires exactly one annotate frame of the type and returns it.
func anOnly(t testing.TB, c *jtClient, mark int, typ protocol.MessageType) protocol.Envelope {
	t.Helper()
	got := anGot(t, c, mark)
	if len(got) != 1 || got[0].Type != typ {
		t.Fatalf("%s received %v, want exactly one %s", c.join.DisplayName, anTypes(got), typ)
	}
	return got[0]
}

func anTypes(envs []protocol.Envelope) []string {
	out := make([]string, len(envs))
	for i, e := range envs {
		out[i] = string(e.Type)
	}
	return out
}

// anJoined joins a late client and returns its room.joined.
func anJoined(e *jtEnv, hub room.RoomHub, name string) protocol.RoomJoined {
	e.t.Helper()
	return e.mustJoin(hub, e.client(name))
}

// anFrames are the frames of c with their droppable flag, after the mark.
func anFrames(c *jtClient, mark int) []room.OutboundFrame { return c.conn.Frames()[mark:] }

// ---- the screen and the permission ----

// Every type of the family needs a screen owner that is a member and shares its screen.
func TestAnnotateEveryTypeNeedsASharingOwner(t *testing.T) {
	e, hub, cs := anRoom(t, room.Config{}, "Alice", "Bob", "Carol")
	a, b := cs[0], cs[1]
	target := anT(a)
	body, text := json.RawMessage(anShapeJSON), json.RawMessage(anTextJSON)
	point := json.RawMessage(`{"x":0.1,"y":0.2}`)
	msgs := map[protocol.MessageType]protocol.Payload{
		"annotate.permissions":   &protocol.AnnotatePermissions{AnnotateTarget: target, Allowed: false},
		"annotate.stroke":        &protocol.AnnotateStroke{AnnotateTarget: target, Stroke: json.RawMessage(`{"points":[{"x":0.1,"y":0.1}],"tool":"pen"}`)},
		"annotate.laser":         &protocol.AnnotateLaser{AnnotateTarget: target, Point: point},
		"annotate.shape.create":  &protocol.AnnotateShapeCreate{AnnotateTarget: target, AnnotationID: "s1", Shape: body},
		"annotate.shape.restore": &protocol.AnnotateShapeCreate{AnnotateTarget: target, AnnotationID: "s1", Shape: body, DrawerID: string(b.pid)},
		"annotate.shape.move":    &protocol.AnnotateShapeMove{AnnotateTarget: target, AnnotationID: "s1", Points: json.RawMessage(`[{"x":0.1,"y":0.1},{"x":0.3,"y":0.3}]`)},
		"annotate.shape.delete":  &protocol.AnnotateRef{AnnotateTarget: target, AnnotationID: "s1"},
		"annotate.shape.clear":   &protocol.AnnotateClear{AnnotateTarget: target},
		"annotate.text.draft":    &protocol.AnnotateText{AnnotateTarget: target, AnnotationID: "t1", Text: text},
		"annotate.text.create":   &protocol.AnnotateText{AnnotateTarget: target, AnnotationID: "t1", Text: text},
		"annotate.text.restore":  &protocol.AnnotateText{AnnotateTarget: target, AnnotationID: "t1", Text: text, DrawerID: string(b.pid)},
		"annotate.text.update":   &protocol.AnnotateText{AnnotateTarget: target, AnnotationID: "t1", Text: text},
		"annotate.text.move":     &protocol.AnnotateTextMove{AnnotateTarget: target, AnnotationID: "t1", Pos: point},
		"annotate.text.delete":   &protocol.AnnotateRef{AnnotateTarget: target, AnnotationID: "t1"},
		"annotate.text.clear":    &protocol.AnnotateClear{AnnotateTarget: target},
	}
	if len(msgs) != 15 {
		t.Fatalf("the table has %d types, want the 15 of 02 section 5.11", len(msgs))
	}
	anShare(e, hub, a, false)
	for typ, p := range msgs {
		for _, by := range []*jtClient{a, b} { // the owner itself is not exempt
			m := rlMark(a, b, cs[2])
			anFail(t, anDo(e, hub, by, typ, p), protocol.CodeAnnotateNotSharing)
			if got := append(anGot(t, a, m[0]), append(anGot(t, b, m[1]), anGot(t, cs[2], m[2])...)...); len(got) != 0 {
				t.Fatalf("%s from %s reached members: %v", typ, by.join.DisplayName, anTypes(got))
			}
		}
	}
	// a screen owner that is not a member of the room is no screen either
	ghost := &jtClient{pid: "01891111-0000-7000-8000-00000000ffff", join: protocol.RoomJoin{DisplayName: "Ghost"}}
	anFail(t, anDo(e, hub, b, "annotate.shape.create", &protocol.AnnotateShapeCreate{AnnotateTarget: anT(ghost), AnnotationID: "s1", Shape: body}), protocol.CodeAnnotateNotSharing)
	if s := anStats(t, hub); s.Items != 0 || s.Disabled != 0 {
		t.Fatalf("nothing may be stored: %+v", s)
	}
}

// A message of a session that is not a member answers room.not_joined and reaches nobody.
func TestAnnotateNonMemberIsRefused(t *testing.T) {
	e, hub, cs := anRoom(t, room.Config{}, "Alice", "Bob")
	outsider := e.client("Outsider") // never joined
	m := rlMark(cs...)
	anFail(t, e.anShapeCreate(hub, outsider, cs[0], "s1", anShapeJSON), protocol.CodeRoomNotJoined)
	anFail(t, anDo(e, hub, outsider, "annotate.stroke", &protocol.AnnotateStroke{AnnotateTarget: anT(cs[0]), Stroke: json.RawMessage(`{}`)}), protocol.CodeRoomNotJoined)
	rlQuiet(t, cs, m)
}

// Strokes, laser points and text drafts go to the other members only, as droppable frames that carry the real
// drawer (never the one the payload names), and nothing is stored.
func TestAnnotateLiveTypesAreRelayedDroppableAndNeverStored(t *testing.T) {
	e, hub, cs := anRoom(t, room.Config{}, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	cases := []struct {
		typ protocol.MessageType
		p   protocol.Payload
	}{
		{"annotate.stroke", &protocol.AnnotateStroke{AnnotateTarget: anT(a), Stroke: json.RawMessage(`{"points":[{"x":0.1,"y":0.1}],"tool":"pen"}`), End: true, DrawerID: string(c.pid)}},
		{"annotate.laser", &protocol.AnnotateLaser{AnnotateTarget: anT(a), Point: json.RawMessage(`{"x":0.1,"y":0.2}`), DrawerID: string(c.pid)}},
		{"annotate.text.draft", &protocol.AnnotateText{AnnotateTarget: anT(a), AnnotationID: "t1", Text: json.RawMessage(anTextJSON), DrawerID: string(c.pid)}},
	}
	for _, tc := range cases {
		t.Run(string(tc.typ), func(t *testing.T) {
			m := rlMark(cs...)
			o := anDo(e, hub, b, tc.typ, tc.p)
			anOK(t, o)
			if o.Res.Frame != nil {
				t.Fatalf("an event has no response: %+v", o.Res)
			}
			if got := anGot(t, b, m[1]); len(got) != 0 {
				t.Fatalf("the sender received %v", anTypes(got))
			}
			for _, to := range []*jtClient{a, c} {
				i := 0
				if to == c {
					i = 2
				}
				env := anOnly(t, to, m[i], tc.typ)
				if env.SenderID != string(b.pid) || env.ID != o.ID {
					t.Fatalf("%s: copy from %q id %q, want %q %q", to.join.DisplayName, env.SenderID, env.ID, b.pid, o.ID)
				}
				var drawer string
				switch tc.typ {
				case "annotate.stroke":
					drawer = jtDecode[protocol.AnnotateStroke](t, env.Payload).DrawerID
				case "annotate.laser":
					drawer = jtDecode[protocol.AnnotateLaser](t, env.Payload).DrawerID
				default:
					drawer = jtDecode[protocol.AnnotateText](t, env.Payload).DrawerID
				}
				if drawer != string(b.pid) {
					t.Fatalf("drawerId = %q, want the session's peer %q (the payload said %q)", drawer, b.pid, c.pid)
				}
				if f := anFrames(to, m[i]); len(f) != 1 || !f[0].Droppable {
					t.Fatalf("the copy must be a droppable frame: %+v", f)
				}
			}
		})
	}
	if s := anStats(t, hub); s.Items != 0 {
		t.Fatalf("a live type was stored: %+v", s)
	}
	if j := anJoined(e, hub, "Late"); len(j.Annotations.Shapes)+len(j.Annotations.Texts) != 0 {
		t.Fatalf("the replay holds %+v", j.Annotations)
	}
}

// While the owner has drawing turned off only the owner can use the live types and create annotations; turning it on
// again lifts it. A drawer keeps the right to edit and delete what it drew.
func TestAnnotatePermissionsGateDrawingNotEditing(t *testing.T) {
	e, hub, cs := anRoom(t, room.Config{}, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	anOK(t, e.anShapeCreate(hub, b, a, "mine", anShapeJSON))
	anOK(t, anDo(e, hub, a, "annotate.permissions", &protocol.AnnotatePermissions{AnnotateTarget: anT(a), Allowed: false}))

	stroke := &protocol.AnnotateStroke{AnnotateTarget: anT(a), Stroke: json.RawMessage(`{"points":[{"x":0.1,"y":0.1}],"tool":"pen"}`)}
	m := rlMark(cs...)
	anFail(t, anDo(e, hub, b, "annotate.stroke", stroke), protocol.CodeAnnotateForbidden)
	anFail(t, anDo(e, hub, b, "annotate.laser", &protocol.AnnotateLaser{AnnotateTarget: anT(a), Point: json.RawMessage(`{"x":0.1,"y":0.2}`)}), protocol.CodeAnnotateForbidden)
	anFail(t, anDo(e, hub, b, "annotate.text.draft", &protocol.AnnotateText{AnnotateTarget: anT(a), AnnotationID: "t", Text: json.RawMessage(anTextJSON)}), protocol.CodeAnnotateForbidden)
	anFail(t, e.anShapeCreate(hub, b, a, "other", anShapeJSON), protocol.CodeAnnotateForbidden)
	anFail(t, e.anTextCreate(hub, c, a, "other", anTextJSON), protocol.CodeAnnotateForbidden)
	rlQuiet(t, cs, m)
	// the owner is not bound by its own switch
	anOK(t, anDo(e, hub, a, "annotate.stroke", stroke))
	anOK(t, e.anShapeCreate(hub, a, a, "owner", anShapeJSON))
	// a drawer edits and deletes its own, and clears its own shapes
	anOK(t, anDo(e, hub, b, "annotate.shape.move", &protocol.AnnotateShapeMove{AnnotateTarget: anT(a), AnnotationID: "mine", Points: json.RawMessage(`[{"x":0.4,"y":0.4},{"x":0.5,"y":0.5}]`)}))
	anOK(t, anDo(e, hub, b, "annotate.shape.clear", &protocol.AnnotateClear{AnnotateTarget: anT(a)}))
	if s := anStats(t, hub); s.Shapes != 1 { // only the owner's shape is left
		t.Fatalf("stats = %+v", s)
	}
	// the switch is per owner: Bob shares too and Carol may draw on his screen
	anShare(e, hub, b, true)
	anOK(t, e.anShapeCreate(hub, c, b, "on-bobs", anShapeJSON))
	// and back on
	anOK(t, anDo(e, hub, a, "annotate.permissions", &protocol.AnnotatePermissions{AnnotateTarget: anT(a), Allowed: true}))
	anOK(t, e.anShapeCreate(hub, b, a, "again", anShapeJSON))
}

// annotate.permissions is the owner's, reaches every member including the sender before the ack, and is replayed.
func TestAnnotatePermissionsOwnerOnlyPushedToAllAndReplayed(t *testing.T) {
	e, hub, cs := anRoom(t, room.Config{}, "Alice", "Bob", "Carol")
	a, b := cs[0], cs[1]
	off := &protocol.AnnotatePermissions{AnnotateTarget: anT(a), Allowed: false}
	m := rlMark(cs...)
	anFail(t, anDo(e, hub, b, "annotate.permissions", off), protocol.CodeAnnotateForbidden)
	rlQuiet(t, cs, m)

	o := anDo(e, hub, a, "annotate.permissions", off)
	anOK(t, o)
	got := rlSince(t, a, m[0])
	if len(got) != 2 || got[0].Type != "annotate.permissions" || got[1].Type != "ack" || got[1].AckOf != o.ID {
		t.Fatalf("the owner received %v, want the push and then the ack", jtTypes(t, a.conn)[m[0]:])
	}
	for i, c := range cs[1:] {
		env := anOnly(t, c, m[i+1], "annotate.permissions")
		if p := jtDecode[protocol.AnnotatePermissions](t, env.Payload); p.Allowed || p.ScreenOwnerID != string(a.pid) || env.SenderID != string(a.pid) {
			t.Fatalf("copy = %+v from %q", p, env.SenderID)
		}
	}
	if j := anJoined(e, hub, "Late"); len(j.Annotations.Disabled) != 1 || j.Annotations.Disabled[0] != string(a.pid) {
		t.Fatalf("replay = %+v", j.Annotations)
	}
	// idempotent: the same value again is a success
	anOK(t, anDo(e, hub, a, "annotate.permissions", off))
	if s := anStats(t, hub); s.Disabled != 1 {
		t.Fatalf("stats = %+v", s)
	}
	anOK(t, anDo(e, hub, a, "annotate.permissions", &protocol.AnnotatePermissions{AnnotateTarget: anT(a), Allowed: true}))
	if j := anJoined(e, hub, "Later"); len(j.Annotations.Disabled) != 0 {
		t.Fatalf("replay = %+v", j.Annotations)
	}
}

// ---- stored annotations ----

// A create is stored under screenOwnerId:annotationId with the drawer taken from the session, pushed to
// every member except the sender (before the sender's ack), refused as a duplicate, and replayed to a late joiner.
func TestAnnotateCreateStoresPushesAndReplays(t *testing.T) {
	e, hub, cs := anRoom(t, room.Config{}, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	m := rlMark(cs...)
	spoof := &protocol.AnnotateShapeCreate{AnnotateTarget: anT(a), AnnotationID: "s1", Shape: json.RawMessage(anShapeJSON), DrawerID: string(c.pid)}
	o := anDo(e, hub, b, "annotate.shape.create", spoof)
	anOK(t, o)
	if o.Res.Type != "ack" || o.Res.Frame == nil {
		t.Fatalf("a create is a request: %+v", o.Res)
	}
	if got := rlSince(t, b, m[1]); len(got) != 1 || got[0].Type != "ack" || got[0].AckOf != o.ID {
		t.Fatalf("the sender received %v, want the ack only", jtTypes(t, b.conn)[m[1]:])
	}
	for i, to := range []*jtClient{a, c} {
		idx := []int{0, 2}[i]
		env := anOnly(t, to, m[idx], "annotate.shape.create")
		p := jtDecode[protocol.AnnotateShapeCreate](t, env.Payload)
		if p.DrawerID != string(b.pid) || p.AnnotationID != "s1" || p.ScreenOwnerID != string(a.pid) || env.SenderID != string(b.pid) || env.ID != o.ID {
			t.Fatalf("copy = %+v from %q id %q", p, env.SenderID, env.ID)
		}
		if f := anFrames(to, m[idx]); f[0].Droppable {
			t.Fatal("a stored annotation must not be droppable")
		}
	}
	// the same id again, by anybody, on the same screen
	anFail(t, e.anShapeCreate(hub, b, a, "s1", anShapeJSON), protocol.CodeAnnotateExists)
	anFail(t, e.anShapeCreate(hub, c, a, "s1", anShapeJSON), protocol.CodeAnnotateExists)
	// one id space: a text cannot take the id of a shape
	anFail(t, e.anTextCreate(hub, c, a, "s1", anTextJSON), protocol.CodeAnnotateExists)
	// the same id on another screen is another key
	anShare(e, hub, b, true)
	anOK(t, e.anShapeCreate(hub, c, b, "s1", anShapeJSON))
	anOK(t, e.anTextCreate(hub, c, a, "t1", anTextJSON))

	j := anJoined(e, hub, "Late")
	if len(j.Annotations.Shapes) != 2 || len(j.Annotations.Texts) != 1 {
		t.Fatalf("replay = %+v", j.Annotations)
	}
	s0, s1, tx := j.Annotations.Shapes[0], j.Annotations.Shapes[1], j.Annotations.Texts[0]
	if s0.ScreenOwnerID != string(a.pid) || s0.AnnotationID != "s1" || s0.DrawerID != string(b.pid) || string(s0.Shape) != anShapeJSON {
		t.Fatalf("first shape = %+v", s0)
	}
	if s1.ScreenOwnerID != string(b.pid) || s1.DrawerID != string(c.pid) {
		t.Fatalf("second shape = %+v", s1)
	}
	if tx.DrawerID != string(c.pid) || string(tx.Text) != anTextJSON {
		t.Fatalf("text = %+v", tx)
	}
}

// The replay is never null: an empty room gives three empty arrays on the wire.
func TestAnnotateReplayIsNeverNull(t *testing.T) {
	e, hub, _ := anRoom(t, room.Config{}, "Alice")
	c := e.client("Late")
	o := e.join(hub, c)
	if o.Err != nil {
		t.Fatal(o.Err)
	}
	var raw struct {
		Payload struct {
			Annotations json.RawMessage `json:"annotations"`
		} `json:"payload"`
	}
	if err := json.Unmarshal(o.Res.Frame, &raw); err != nil {
		t.Fatal(err)
	}
	if got := string(raw.Payload.Annotations); got != `{"disabled":[],"shapes":[],"texts":[]}` {
		t.Fatalf("annotations on the wire = %s", got)
	}
}

// Who may edit what: the owner of the screen and the drawer of the annotation, nobody else; a missing
// annotation is annotate.not_found, a shape is not a text.
func TestAnnotateEditAuthorization(t *testing.T) {
	type edit struct {
		name string
		typ  protocol.MessageType
		text bool
		p    func(owner *jtClient) protocol.Payload
	}
	pts := json.RawMessage(`[{"x":0.4,"y":0.4},{"x":0.5,"y":0.5}]`)
	pos := json.RawMessage(`{"x":0.9,"y":0.9}`)
	edits := []edit{
		{"shape.move", "annotate.shape.move", false, func(o *jtClient) protocol.Payload {
			return &protocol.AnnotateShapeMove{AnnotateTarget: anT(o), AnnotationID: "x", Points: pts}
		}},
		{"shape.delete", "annotate.shape.delete", false, func(o *jtClient) protocol.Payload {
			return &protocol.AnnotateRef{AnnotateTarget: anT(o), AnnotationID: "x"}
		}},
		{"text.update", "annotate.text.update", true, func(o *jtClient) protocol.Payload {
			return &protocol.AnnotateText{AnnotateTarget: anT(o), AnnotationID: "x", Text: json.RawMessage(anTextJSON)}
		}},
		{"text.move", "annotate.text.move", true, func(o *jtClient) protocol.Payload {
			return &protocol.AnnotateTextMove{AnnotateTarget: anT(o), AnnotationID: "x", Pos: pos}
		}},
		{"text.delete", "annotate.text.delete", true, func(o *jtClient) protocol.Payload {
			return &protocol.AnnotateRef{AnnotateTarget: anT(o), AnnotationID: "x"}
		}},
	}
	for _, ed := range edits {
		for _, who := range []struct {
			name string
			idx  int // 0 owner Alice, 1 drawer Bob, 2 third party Carol
			ok   bool
		}{{"owner", 0, true}, {"drawer", 1, true}, {"third party", 2, false}} {
			t.Run(ed.name+"/"+who.name, func(t *testing.T) {
				e, hub, cs := anRoom(t, room.Config{}, "Alice", "Bob", "Carol")
				a, b := cs[0], cs[1]
				if ed.text {
					anOK(t, e.anTextCreate(hub, b, a, "x", anTextJSON))
				} else {
					anOK(t, e.anShapeCreate(hub, b, a, "x", anShapeJSON))
				}
				m := rlMark(cs...)
				o := anDo(e, hub, cs[who.idx], ed.typ, ed.p(a))
				if who.ok {
					anOK(t, o)
					// pushed to the two members that are not the sender
					for i, c := range cs {
						if i == who.idx {
							continue
						}
						anOnly(t, c, m[i], ed.typ)
					}
					return
				}
				anFail(t, o, protocol.CodeAnnotateForbidden)
				rlQuiet(t, cs, m)
			})
		}
		t.Run(ed.name+"/missing and wrong kind", func(t *testing.T) {
			e, hub, cs := anRoom(t, room.Config{}, "Alice", "Bob")
			a, b := cs[0], cs[1]
			anFail(t, anDo(e, hub, a, ed.typ, ed.p(a)), protocol.CodeAnnotateNotFound)
			// "x" exists, but as the other kind
			if ed.text {
				anOK(t, e.anShapeCreate(hub, b, a, "x", anShapeJSON))
			} else {
				anOK(t, e.anTextCreate(hub, b, a, "x", anTextJSON))
			}
			anFail(t, anDo(e, hub, a, ed.typ, ed.p(a)), protocol.CodeAnnotateNotFound)
		})
	}
}

// A text update replaces the whole body and keeps the drawer: the copy names the drawer of the text, not the
// owner that edited it.
func TestAnnotateTextUpdateReplacesTheBodyAndKeepsTheDrawer(t *testing.T) {
	e, hub, cs := anRoom(t, room.Config{}, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	anOK(t, e.anTextCreate(hub, b, a, "t1", anTextJSON))
	updated := strings.Replace(anTextJSON, "hello", "changed", 1)
	m := rlMark(cs...)
	anOK(t, anDo(e, hub, a, "annotate.text.update", &protocol.AnnotateText{AnnotateTarget: anT(a), AnnotationID: "t1", Text: json.RawMessage(updated), DrawerID: string(c.pid)}))
	env := anOnly(t, b, m[1], "annotate.text.update")
	if p := jtDecode[protocol.AnnotateText](t, env.Payload); p.DrawerID != string(b.pid) || string(p.Text) != updated || env.SenderID != string(a.pid) {
		t.Fatalf("copy = %+v from %q", p, env.SenderID)
	}
	if j := anJoined(e, hub, "Late"); len(j.Annotations.Texts) != 1 || string(j.Annotations.Texts[0].Text) != updated || j.Annotations.Texts[0].DrawerID != string(b.pid) {
		t.Fatalf("replay = %+v", j.Annotations.Texts)
	}
}

// A move of a plaintext annotation is merged into the stored body, so that a late joiner replays the new place; a
// sealed one cannot be merged: it is relayed and the replay keeps the last body (a gap of the spec, in the file head).
func TestAnnotateMoveMergesPlaintextAndCannotMergeSealed(t *testing.T) {
	t.Run("plaintext", func(t *testing.T) {
		e, hub, cs := anRoom(t, room.Config{}, "Alice", "Bob")
		a, b := cs[0], cs[1]
		anOK(t, e.anShapeCreate(hub, b, a, "s1", anShapeJSON))
		anOK(t, e.anTextCreate(hub, b, a, "t1", anTextJSON))
		anOK(t, anDo(e, hub, b, "annotate.shape.move", &protocol.AnnotateShapeMove{AnnotateTarget: anT(a), AnnotationID: "s1", Points: json.RawMessage(`[{"x":0.7,"y":0.7},{"x":0.8,"y":0.8}]`)}))
		anOK(t, anDo(e, hub, a, "annotate.text.move", &protocol.AnnotateTextMove{AnnotateTarget: anT(a), AnnotationID: "t1", Pos: json.RawMessage(`{"x":0.25,"y":0.75}`)}))
		j := anJoined(e, hub, "Late")
		var shape protocol.ShapeBody
		if err := json.Unmarshal(j.Annotations.Shapes[0].Shape, &shape); err != nil || len(shape.Points) != 2 || shape.Points[0].X != 0.7 || shape.Points[1].Y != 0.8 || shape.Tool != "pencil" || shape.Color != "#112233" {
			t.Fatalf("shape after the move = %s (%v)", j.Annotations.Shapes[0].Shape, err)
		}
		var text protocol.TextBody
		if err := json.Unmarshal(j.Annotations.Texts[0].Text, &text); err != nil || text.X != 0.25 || text.Y != 0.75 || text.Text != "hello" || text.FontSize != 16 {
			t.Fatalf("text after the move = %s (%v)", j.Annotations.Texts[0].Text, err)
		}
		if s := anStats(t, hub); s.Items != 2 || s.Shapes != 1 || s.Texts != 1 {
			t.Fatalf("stats = %+v", s)
		}
	})
	t.Run("sealed", func(t *testing.T) {
		e, hub, cs := anRoom(t, room.Config{}, "Alice", "Bob")
		a, b := cs[0], cs[1]
		sealed := string(anSealed(64))
		anOK(t, e.anShapeCreate(hub, b, a, "s1", sealed))
		m := rlMark(a)
		anOK(t, anDo(e, hub, b, "annotate.shape.move", &protocol.AnnotateShapeMove{AnnotateTarget: anT(a), AnnotationID: "s1", Points: anSealed(32)}))
		anOnly(t, a, m[0], "annotate.shape.move") // live receivers see it
		if j := anJoined(e, hub, "Late"); string(j.Annotations.Shapes[0].Shape) != sealed {
			t.Fatalf("the replay of a sealed shape changed: %s", j.Annotations.Shapes[0].Shape)
		}
		// plaintext move of a sealed shape: not mergeable either
		anOK(t, anDo(e, hub, b, "annotate.shape.move", &protocol.AnnotateShapeMove{AnnotateTarget: anT(a), AnnotationID: "s1", Points: json.RawMessage(`[{"x":0.1,"y":0.1},{"x":0.3,"y":0.3}]`)}))
		if b := run1(t, hub, func(h room.HubAccess) []byte { return h.AnnBody(room.PeerID(a.pid), "s1") }); string(b) != sealed {
			t.Fatalf("stored body = %s", b)
		}
	})
}

// run1 is run with a result.
func run1[T any](t testing.TB, hub room.RoomHub, fn func(room.HubAccess) T) T {
	t.Helper()
	var out T
	run(t, hub, func(h room.HubAccess) { out = fn(h) })
	return out
}

// An owner re-creates an erased annotation on behalf of its drawer (the undo of an erase); nobody else may; a
// restore needs a free id; a text is restored only for a drawer that is still a member.
func TestAnnotateRestoreByTheOwnerOnBehalfOfTheDrawer(t *testing.T) {
	e, hub, cs := anRoom(t, room.Config{}, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	anOK(t, e.anShapeCreate(hub, b, a, "s1", anShapeJSON))
	anOK(t, e.anTextCreate(hub, b, a, "t1", anTextJSON))
	anOK(t, e.anDelete(hub, a, a, "annotate.shape.delete", "s1")) // the owner erases Bob's shape
	anOK(t, e.anDelete(hub, a, a, "annotate.text.delete", "t1"))
	if s := anStats(t, hub); s.Items != 0 {
		t.Fatalf("stats = %+v", s)
	}
	shape := &protocol.AnnotateShapeCreate{AnnotateTarget: anT(a), AnnotationID: "s1", Shape: json.RawMessage(anShapeJSON), DrawerID: string(b.pid)}
	text := &protocol.AnnotateText{AnnotateTarget: anT(a), AnnotationID: "t1", Text: json.RawMessage(anTextJSON), DrawerID: string(b.pid)}
	// not the owner: forbidden, also the drawer itself
	m := rlMark(cs...)
	anFail(t, anDo(e, hub, b, "annotate.shape.restore", shape), protocol.CodeAnnotateForbidden)
	anFail(t, anDo(e, hub, c, "annotate.text.restore", text), protocol.CodeAnnotateForbidden)
	rlQuiet(t, cs, m)

	o := anDo(e, hub, a, "annotate.shape.restore", shape)
	anOK(t, o)
	for i, to := range []*jtClient{b, c} {
		env := anOnly(t, to, m[i+1], "annotate.shape.restore")
		if p := jtDecode[protocol.AnnotateShapeCreate](t, env.Payload); p.DrawerID != string(b.pid) || env.SenderID != string(a.pid) {
			t.Fatalf("restore copy = %+v from %q", p, env.SenderID)
		}
	}
	anOK(t, anDo(e, hub, a, "annotate.text.restore", text))
	anFail(t, anDo(e, hub, a, "annotate.shape.restore", shape), protocol.CodeAnnotateExists)

	j := anJoined(e, hub, "Late")
	if len(j.Annotations.Shapes) != 1 || j.Annotations.Shapes[0].DrawerID != string(b.pid) || len(j.Annotations.Texts) != 1 || j.Annotations.Texts[0].DrawerID != string(b.pid) {
		t.Fatalf("replay = %+v", j.Annotations)
	}
	// the restored shape belongs to Bob again: Bob may delete it, Carol may not
	anFail(t, e.anDelete(hub, c, a, "annotate.shape.delete", "s1"), protocol.CodeAnnotateForbidden)
	anOK(t, e.anDelete(hub, b, a, "annotate.shape.delete", "s1"))

	// a text for a drawer that is gone is refused, a shape for one is accepted
	anOK(t, e.anTextCreate(hub, c, a, "t2", anTextJSON))
	anOK(t, e.anShapeCreate(hub, c, a, "s2", anShapeJSON))
	anOK(t, e.anDelete(hub, a, a, "annotate.text.delete", "t2"))
	anOK(t, e.anDelete(hub, a, a, "annotate.shape.delete", "s2"))
	if err := e.leave(hub, c, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	ghostText := &protocol.AnnotateText{AnnotateTarget: anT(a), AnnotationID: "t2", Text: json.RawMessage(anTextJSON), DrawerID: string(c.pid)}
	anFail(t, anDo(e, hub, a, "annotate.text.restore", ghostText), protocol.CodePeerNotFound)
	ghostShape := &protocol.AnnotateShapeCreate{AnnotateTarget: anT(a), AnnotationID: "s2", Shape: json.RawMessage(anShapeJSON), DrawerID: string(c.pid)}
	anOK(t, anDo(e, hub, a, "annotate.shape.restore", ghostShape))
}

// shape.clear: the owner clears every shape of the screen (clearAll), anybody else only its own (clearAll false,
// drawerId = the sender); texts are not touched; text.clear is the owner's and leaves the shapes.
func TestAnnotateClearRules(t *testing.T) {
	setup := func(t *testing.T) (*jtEnv, room.RoomHub, []*jtClient) {
		e, hub, cs := anRoom(t, room.Config{}, "Alice", "Bob", "Carol")
		a, b, c := cs[0], cs[1], cs[2]
		anOK(t, e.anShapeCreate(hub, b, a, "b1", anShapeJSON))
		anOK(t, e.anShapeCreate(hub, b, a, "b2", anShapeJSON))
		anOK(t, e.anShapeCreate(hub, c, a, "c1", anShapeJSON))
		anOK(t, e.anShapeCreate(hub, a, a, "a1", anShapeJSON))
		anOK(t, e.anTextCreate(hub, b, a, "bt", anTextJSON))
		anShare(e, hub, c, true)
		anOK(t, e.anShapeCreate(hub, b, c, "elsewhere", anShapeJSON)) // another screen
		return e, hub, cs
	}
	t.Run("a participant clears only its own", func(t *testing.T) {
		e, hub, cs := setup(t)
		a, b, c := cs[0], cs[1], cs[2]
		m := rlMark(cs...)
		anOK(t, anDo(e, hub, b, "annotate.shape.clear", &protocol.AnnotateClear{AnnotateTarget: anT(a), DrawerID: string(c.pid), ClearAll: true}))
		for _, i := range []int{0, 2} {
			env := anOnly(t, cs[i], m[i], "annotate.shape.clear")
			if p := jtDecode[protocol.AnnotateClear](t, env.Payload); p.ClearAll || p.DrawerID != string(b.pid) || p.ScreenOwnerID != string(a.pid) {
				t.Fatalf("copy = %+v (the payload's drawerId and clearAll must not be believed)", p)
			}
			if strings.Contains(string(env.Payload), "clearAll") {
				t.Fatalf("clearAll false must be omitted: %s", env.Payload)
			}
		}
		j := anJoined(e, hub, "Late")
		var left []string
		for _, s := range j.Annotations.Shapes {
			left = append(left, s.AnnotationID)
		}
		if strings.Join(left, ",") != "c1,a1,elsewhere" || len(j.Annotations.Texts) != 1 {
			t.Fatalf("left = %v texts = %d", left, len(j.Annotations.Texts))
		}
	})
	t.Run("the owner clears the screen", func(t *testing.T) {
		e, hub, cs := setup(t)
		a, b := cs[0], cs[1]
		m := rlMark(cs...)
		anOK(t, anDo(e, hub, a, "annotate.shape.clear", &protocol.AnnotateClear{AnnotateTarget: anT(a)}))
		env := anOnly(t, b, m[1], "annotate.shape.clear")
		if p := jtDecode[protocol.AnnotateClear](t, env.Payload); !p.ClearAll || p.DrawerID != string(a.pid) {
			t.Fatalf("copy = %+v", p)
		}
		j := anJoined(e, hub, "Late")
		if len(j.Annotations.Shapes) != 1 || j.Annotations.Shapes[0].AnnotationID != "elsewhere" || len(j.Annotations.Texts) != 1 {
			t.Fatalf("replay = %+v", j.Annotations)
		}
	})
	t.Run("text.clear is the owner's", func(t *testing.T) {
		e, hub, cs := setup(t)
		a, b := cs[0], cs[1]
		m := rlMark(cs...)
		anFail(t, anDo(e, hub, b, "annotate.text.clear", &protocol.AnnotateClear{AnnotateTarget: anT(a)}), protocol.CodeAnnotateForbidden)
		rlQuiet(t, cs, m)
		anOK(t, anDo(e, hub, a, "annotate.text.clear", &protocol.AnnotateClear{AnnotateTarget: anT(a)}))
		anOnly(t, b, m[1], "annotate.text.clear")
		j := anJoined(e, hub, "Late")
		if len(j.Annotations.Texts) != 0 || len(j.Annotations.Shapes) != 5 {
			t.Fatalf("replay = %d shapes, %d texts", len(j.Annotations.Shapes), len(j.Annotations.Texts))
		}
	})
	t.Run("nothing to clear is a success", func(t *testing.T) {
		e, hub, cs := anRoom(t, room.Config{}, "Alice", "Bob")
		anOK(t, anDo(e, hub, cs[1], "annotate.shape.clear", &protocol.AnnotateClear{AnnotateTarget: anT(cs[0])}))
	})
}

// ---- quotas ----

// The quotas are the 500 shapes and 200 texts of the spec when the configuration says nothing, and the
// configured ones otherwise; a removal frees a place; the count of shapes and of texts are separate.
func TestAnnotateQuotas(t *testing.T) {
	t.Run("defaults", func(t *testing.T) {
		e, hub, cs := anRoom(t, room.Config{}, "Alice", "Bob")
		a, b := cs[0], cs[1]
		run(t, hub, func(h room.HubAccess) {
			h.AnnSeed(protocol.AnnotateShapesMax, false, room.PeerID(a.pid), room.PeerID(b.pid), 100)
			h.AnnSeed(protocol.AnnotateTextsMax, true, room.PeerID(a.pid), room.PeerID(b.pid), 100)
		})
		m := rlMark(cs...)
		anFail(t, e.anShapeCreate(hub, b, a, "one-more", anShapeJSON), protocol.CodeAnnotateLimitReached)
		anFail(t, e.anTextCreate(hub, b, a, "one-more", anTextJSON), protocol.CodeAnnotateLimitReached)
		rlQuiet(t, cs, m)
		if s := anStats(t, hub); s.Shapes != 500 || s.Texts != 200 {
			t.Fatalf("stats = %+v", s)
		}
		anOK(t, e.anDelete(hub, a, a, "annotate.shape.delete", "seed-1"))
		anOK(t, e.anShapeCreate(hub, b, a, "fits-now", anShapeJSON))
		anFail(t, e.anShapeCreate(hub, b, a, "full-again", anShapeJSON), protocol.CodeAnnotateLimitReached)
		// a restore (of the shape erased above, which is Bob's) takes a place like a create
		anFail(t, anDo(e, hub, a, "annotate.shape.restore", &protocol.AnnotateShapeCreate{AnnotateTarget: anT(a), AnnotationID: "seed-1", Shape: json.RawMessage(anShapeJSON), DrawerID: string(b.pid)}), protocol.CodeAnnotateLimitReached)
	})
	t.Run("configured", func(t *testing.T) {
		e, hub, cs := anRoom(t, room.Config{AnnotationShapesMax: 2, AnnotationTextsMax: 1}, "Alice", "Bob")
		a, b := cs[0], cs[1]
		anOK(t, e.anShapeCreate(hub, b, a, "s1", anShapeJSON))
		anOK(t, e.anShapeCreate(hub, b, a, "s2", anShapeJSON))
		anFail(t, e.anShapeCreate(hub, b, a, "s3", anShapeJSON), protocol.CodeAnnotateLimitReached)
		anOK(t, e.anTextCreate(hub, b, a, "t1", anTextJSON)) // texts have their own count
		anFail(t, e.anTextCreate(hub, b, a, "t2", anTextJSON), protocol.CodeAnnotateLimitReached)
		// the quota is per room, not per screen
		anShare(e, hub, b, true)
		anFail(t, e.anShapeCreate(hub, a, b, "s4", anShapeJSON), protocol.CodeAnnotateLimitReached)
		// an update or a move does not count as a new annotation
		anOK(t, anDo(e, hub, b, "annotate.text.update", &protocol.AnnotateText{AnnotateTarget: anT(a), AnnotationID: "t1", Text: json.RawMessage(anTextJSON)}))
	})
}

// The byte budget keeps room.joined under its cap: a body that does not fit is annotate.limit_reached, so are an
// update and a move that grow past it, a shrinking one is accepted, and a removal frees the bytes.
func TestAnnotateByteBudget(t *testing.T) {
	e, hub, cs := anRoom(t, room.Config{}, "Alice", "Bob")
	a, b := cs[0], cs[1]
	overhead, _ := room.AnnConstants()
	const budget = 4000
	run(t, hub, func(h room.HubAccess) { h.AnnSetBytesMax(budget) })

	big := string(anSealed(2000))
	cost := overhead + len("s1") + len(big)
	anOK(t, e.anShapeCreate(hub, b, a, "s1", big))
	if s := anStats(t, hub); s.Bytes != cost {
		t.Fatalf("bytes = %d, want %d (overhead + id + body)", s.Bytes, cost)
	}
	anFail(t, e.anShapeCreate(hub, b, a, "s2", string(anSealed(2000))), protocol.CodeAnnotateLimitReached)
	anFail(t, e.anTextCreate(hub, b, a, "t1", string(anSealed(2000))), protocol.CodeAnnotateLimitReached)
	anOK(t, e.anShapeCreate(hub, b, a, "s3", string(anSealed(600)))) // a smaller one still fits
	// an update that would grow past the budget
	anOK(t, e.anTextCreate(hub, b, a, "t2", string(anSealed(24))))
	anFail(t, anDo(e, hub, b, "annotate.text.update", &protocol.AnnotateText{AnnotateTarget: anT(a), AnnotationID: "t2", Text: anSealed(3000)}), protocol.CodeAnnotateLimitReached)
	// a plaintext move that makes the stored plaintext body longer
	anOK(t, e.anShapeCreate(hub, b, a, "p1", anShapeJSON))
	room1 := anStats(t, hub).Bytes
	run(t, hub, func(h room.HubAccess) { h.AnnSetBytesMax(room1 + 10) })
	var many strings.Builder
	many.WriteString(`[{"x":0.1,"y":0.1}`)
	for range 40 {
		many.WriteString(`,{"x":0.123456,"y":0.654321}`)
	}
	many.WriteString(`]`)
	anFail(t, anDo(e, hub, b, "annotate.shape.move", &protocol.AnnotateShapeMove{AnnotateTarget: anT(a), AnnotationID: "p1", Points: json.RawMessage(many.String())}), protocol.CodeAnnotateLimitReached)
	if got := anStats(t, hub).Bytes; got != room1 {
		t.Fatalf("a refused move changed the bytes: %d -> %d", room1, got)
	}
	// a shrinking update is accepted and frees the difference
	before := anStats(t, hub).Bytes
	anOK(t, e.anDelete(hub, b, a, "annotate.shape.delete", "s1"))
	if got := anStats(t, hub).Bytes; got != before-cost {
		t.Fatalf("bytes after the delete = %d, want %d", got, before-cost)
	}
	run(t, hub, func(h room.HubAccess) { h.AnnSetBytesMax(budget) })
	anOK(t, e.anShapeCreate(hub, b, a, "s4", big)) // the freed bytes can be used again
}

// The budget is what keeps room.joined under its cap: a room whose stored annotations sit at the budget (the
// largest shapes the quota allows) still joins as a frame under 1 MiB that validates and replays everything.
func TestAnnotateReplayAtTheBudgetFitsRoomJoined(t *testing.T) {
	e, hub, cs := anRoom(t, room.Config{}, "Alice", "Bob")
	a, b := cs[0], cs[1]
	_, budget := room.AnnConstants()
	n, filled := 0, 0
	for {
		o := e.anShapeCreate(hub, b, a, fmt.Sprintf("big-%d", n), string(anSealed(40<<10)))
		if o.Err != nil {
			anFail(t, o, protocol.CodeAnnotateLimitReached)
			break
		}
		n++
		filled = anStats(t, hub).Bytes
	}
	if n < 5 || filled > budget || budget-filled > 48<<10 {
		t.Fatalf("%d shapes stored, %d of %d bytes: the budget is not what limits the room", n, filled, budget)
	}
	c := e.client("Late")
	o := e.join(hub, c)
	if o.Err != nil {
		t.Fatal(o.Err)
	}
	j := jtDecodeJoined(t, o.Res.Frame) // validates and checks the invariants
	if len(j.Annotations.Shapes) != n {
		t.Fatalf("replayed %d shapes, stored %d", len(j.Annotations.Shapes), n)
	}
	if len(o.Res.Frame) > budget+(64<<10) || len(o.Res.Frame) >= protocol.OutboundEnvelopeMaxBytes {
		t.Fatalf("room.joined is %d bytes for a budget of %d", len(o.Res.Frame), budget)
	}
}

// A body that is missing or over the size of its type is refused by the hub even though the router checks it too.
func TestAnnotateBodyChecksAreRepeatedByTheHub(t *testing.T) {
	e, hub, cs := anRoom(t, room.Config{}, "Alice", "Bob")
	a, b := cs[0], cs[1]
	anFail(t, e.anShapeCreate(hub, b, a, "s", ``), protocol.CodeProtocolInvalidPayload)
	anFail(t, e.anShapeCreate(hub, b, a, "s", `null`), protocol.CodeProtocolInvalidPayload)
	anFail(t, e.anShapeCreate(hub, b, a, "s", string(anSealed(protocol.AnnotateShapeMaxBytes))), protocol.CodeProtocolTooLarge)
	anFail(t, e.anTextCreate(hub, b, a, "t", string(anSealed(protocol.DefaultMessageMaxBytes))), protocol.CodeProtocolTooLarge)
	anOK(t, e.anShapeCreate(hub, b, a, "s", anShapeJSON))
	anFail(t, anDo(e, hub, b, "annotate.shape.move", &protocol.AnnotateShapeMove{AnnotateTarget: anT(a), AnnotationID: "s"}), protocol.CodeProtocolInvalidPayload)
	if s := anStats(t, hub); s.Items != 1 {
		t.Fatalf("stats = %+v", s)
	}
}

// ---- cleanup ----

// peer.status{screen:false} drops the permissions and every annotation of that screen, silently, and leaves the other
// screens alone; stating it again is harmless.
func TestAnnotateScreenStopDropsThatScreen(t *testing.T) {
	e, hub, cs := anRoom(t, room.Config{}, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	anShare(e, hub, b, true)
	anOK(t, anDo(e, hub, a, "annotate.permissions", &protocol.AnnotatePermissions{AnnotateTarget: anT(a), Allowed: false}))
	anOK(t, anDo(e, hub, b, "annotate.permissions", &protocol.AnnotatePermissions{AnnotateTarget: anT(b), Allowed: false}))
	anOK(t, e.anShapeCreate(hub, a, a, "a-shape", anShapeJSON))
	anOK(t, e.anTextCreate(hub, a, a, "a-text", anTextJSON))
	anOK(t, e.anShapeCreate(hub, b, b, "b-shape", anShapeJSON))
	anOK(t, e.anTextCreate(hub, b, b, "b-text", anTextJSON))

	m := rlMark(cs...)
	anShare(e, hub, a, false)
	for i, cl := range cs {
		if got := anGot(t, cl, m[i]); len(got) != 0 {
			t.Fatalf("%s received %v: the cleanup of a stopped screen is silent", cl.join.DisplayName, anTypes(got))
		}
	}
	j := anJoined(e, hub, "Late")
	if len(j.Annotations.Shapes) != 1 || j.Annotations.Shapes[0].ScreenOwnerID != string(b.pid) || len(j.Annotations.Texts) != 1 ||
		len(j.Annotations.Disabled) != 1 || j.Annotations.Disabled[0] != string(b.pid) {
		t.Fatalf("replay = %+v", j.Annotations)
	}
	anShare(e, hub, a, false) // a status that changes nothing is no error and no cleanup
	anFail(t, e.anShapeCreate(hub, c, a, "late", anShapeJSON), protocol.CodeAnnotateNotSharing)
	// sharing again starts with a clean screen: the owner's switch is back on
	anShare(e, hub, a, true)
	anOK(t, e.anShapeCreate(hub, c, a, "fresh", anShapeJSON))
	if s := anStats(t, hub); s.Disabled != 1 {
		t.Fatalf("stats = %+v", s)
	}
}

// The owner leaving takes its screen's annotations and permissions with it, silently; the texts the leaver drew
// elsewhere are removed with a push each, its shapes stay.
func TestAnnotateLeaveCleansTheOwnerSilentlyAndTheDrawersTextsWithPushes(t *testing.T) {
	e, hub, cs := anRoom(t, room.Config{}, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	anShare(e, hub, c, true)
	anOK(t, anDo(e, hub, a, "annotate.permissions", &protocol.AnnotatePermissions{AnnotateTarget: anT(a), Allowed: false}))
	anOK(t, e.anShapeCreate(hub, a, a, "a-shape", anShapeJSON))
	anOK(t, e.anTextCreate(hub, a, a, "a-text", anTextJSON))
	// Bob draws on Carol's screen: two texts and a shape; Carol draws one text on Bob's... (Bob does not share)
	anOK(t, e.anTextCreate(hub, b, c, "b-text-1", anTextJSON))
	anOK(t, e.anTextCreate(hub, b, c, "b-text-2", anTextJSON))
	anOK(t, e.anShapeCreate(hub, b, c, "b-shape", anShapeJSON))
	anOK(t, e.anTextCreate(hub, c, c, "c-text", anTextJSON))

	t.Run("a drawer leaves", func(t *testing.T) {
		m := rlMark(a, c)
		if err := e.leave(hub, b, protocol.LeaveLeft); err != nil {
			t.Fatal(err)
		}
		for i, cl := range []*jtClient{a, c} {
			got := anGot(t, cl, m[i])
			if len(got) != 2 {
				t.Fatalf("%s received %v, want two annotate.text.delete", cl.join.DisplayName, anTypes(got))
			}
			for _, f := range anFrames(cl, m[i]) {
				if f.Droppable {
					t.Fatal("the removal of a departed drawer's text must not be droppable: a client under backpressure would keep an orphan")
				}
			}
			for k, want := range []string{"b-text-1", "b-text-2"} {
				p := jtDecode[protocol.AnnotateRef](t, got[k].Payload)
				if got[k].Type != "annotate.text.delete" || p.AnnotationID != want || p.ScreenOwnerID != string(c.pid) {
					t.Fatalf("push %d = %s %+v", k, got[k].Type, p)
				}
			}
		}
		j := anJoined(e, hub, "Late")
		ids := func(shapes bool) string {
			var out []string
			if shapes {
				for _, s := range j.Annotations.Shapes {
					out = append(out, s.AnnotationID)
				}
			} else {
				for _, s := range j.Annotations.Texts {
					out = append(out, s.AnnotationID)
				}
			}
			return strings.Join(out, ",")
		}
		if ids(true) != "a-shape,b-shape" || ids(false) != "a-text,c-text" {
			t.Fatalf("after the drawer left: shapes %s texts %s", ids(true), ids(false))
		}
	})
	t.Run("an owner leaves", func(t *testing.T) {
		m := rlMark(a)
		if err := e.leave(hub, c, protocol.LeaveLeft); err != nil {
			t.Fatal(err)
		}
		if got := anGot(t, a, m[0]); len(got) != 0 {
			t.Fatalf("the cleanup of a departed screen is silent, got %v", anTypes(got))
		}
		j := anJoined(e, hub, "Later")
		if len(j.Annotations.Shapes) != 1 || j.Annotations.Shapes[0].AnnotationID != "a-shape" || len(j.Annotations.Texts) != 1 || len(j.Annotations.Disabled) != 1 {
			t.Fatalf("replay = %+v", j.Annotations)
		}
	})
	t.Run("the screen owner leaves with its permissions", func(t *testing.T) {
		if err := e.leave(hub, a, protocol.LeaveLeft); err != nil {
			t.Fatal(err)
		}
		if s := anStats(t, hub); s.Items != 0 || s.Disabled != 0 {
			t.Fatalf("stats = %+v", s)
		}
	})
}

// A member in its resume grace keeps its annotation ownership (02 section 4.6): nothing is cleaned until it really
// leaves; it is not sent the pushes meanwhile (the replay of its resume has them), and its room.joined shows the state.
func TestAnnotateMemberInGraceKeepsOwnershipAndIsNotSentFrames(t *testing.T) {
	e, hub, cs := anRoom(t, room.Config{}, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	anOK(t, e.anShapeCreate(hub, b, a, "s1", anShapeJSON))
	anOK(t, e.anTextCreate(hub, a, a, "t1", anTextJSON))
	run(t, hub, func(h room.HubAccess) { h.SetConnection(room.PeerID(a.pid), protocol.ConnReconnecting) })
	m := rlMark(cs...)
	anOK(t, e.anShapeCreate(hub, c, a, "s2", anShapeJSON))
	anOK(t, anDo(e, hub, c, "annotate.stroke", &protocol.AnnotateStroke{AnnotateTarget: anT(a), Stroke: json.RawMessage(`{"points":[{"x":0.1,"y":0.1}],"tool":"pen"}`)}))
	if got := anGot(t, a, m[0]); len(got) != 0 {
		t.Fatalf("a member in grace was sent %v", anTypes(got))
	}
	if got := anGot(t, b, m[1]); len(got) != 2 || got[0].Type != "annotate.shape.create" || got[1].Type != "annotate.stroke" {
		t.Fatalf("bob received %v, want the shape and the stroke", anTypes(got))
	}
	if s := anStats(t, hub); s.Shapes != 2 || s.Texts != 1 {
		t.Fatalf("stats = %+v: ownership must survive the grace", s)
	}
	run(t, hub, func(h room.HubAccess) { h.SetConnection(room.PeerID(a.pid), protocol.ConnOnline) })
	if j := anJoined(e, hub, "Late"); len(j.Annotations.Shapes) != 2 {
		t.Fatalf("replay = %+v", j.Annotations)
	}
}

// ---- rebuild ----

// The annotations are part of the last consistent state of the hub: after a rebuild every member gets them in the
// fresh room.joined, the seed holds the very state (a reference), and the successor goes on with the same quotas.
func TestAnnotateSurviveTheRebuildOfTheHub(t *testing.T) {
	e := newJT(t, room.Config{PanicLimit: 1, AnnotationShapesMax: 3})
	old := e.hub("room-a")
	cs := e.rlRoom(old, "Alice", "Bob")
	a, b := cs[0], cs[1]
	anShare(e, old, a, true)
	anOK(t, anDo(e, old, a, "annotate.permissions", &protocol.AnnotatePermissions{AnnotateTarget: anT(a), Allowed: false}))
	anOK(t, e.anShapeCreate(old, a, a, "s1", anShapeJSON))
	anOK(t, e.anShapeCreate(old, a, a, "s2", anShapeJSON))
	anOK(t, e.anTextCreate(old, a, a, "t1", anTextJSON))
	if !run1(t, old, func(h room.HubAccess) bool { return h.AnnSeedIsState() }) {
		t.Fatal("the rebuild seed does not hold the state of the hub")
	}
	marks := rlMark(cs...)
	panicOnce(t, old)
	waitDone(t, old)
	cur := mustGet(t, e.h, "room-a")
	roomtest.Sync(t, cur)
	if e.h.Metrics.Rebuilds.Load() != 1 {
		t.Fatalf("rebuilds = %d", e.h.Metrics.Rebuilds.Load())
	}
	for i, cl := range cs {
		var joined *protocol.RoomJoined
		for _, env := range rlSince(t, cl, marks[i]) {
			if env.Type == "room.joined" {
				j := jtDecode[protocol.RoomJoined](t, env.Payload)
				joined = &j
			}
		}
		if joined == nil || len(joined.Annotations.Shapes) != 2 || len(joined.Annotations.Texts) != 1 || len(joined.Annotations.Disabled) != 1 {
			t.Fatalf("%s: room.joined after the rebuild = %+v", cl.join.DisplayName, joined)
		}
	}
	// the successor enforces the same permissions and quota, and keeps working on the same state
	anFail(t, e.anShapeCreate(cur, b, a, "x", anShapeJSON), protocol.CodeAnnotateForbidden)
	anOK(t, e.anShapeCreate(cur, a, a, "s3", anShapeJSON))
	anFail(t, e.anShapeCreate(cur, a, a, "s4", anShapeJSON), protocol.CodeAnnotateLimitReached)
	anOK(t, e.anDelete(cur, a, a, "annotate.shape.delete", "s1"))
	if s := anStats(t, cur); s.Shapes != 2 || s.Texts != 1 {
		t.Fatalf("stats = %+v", s)
	}
}

// The seed of the successor holds the state again, so that a second rebuild (and a membership change in between,
// which republishes the seed) does not lose the annotations either.
func TestAnnotateSurviveTwoRebuildsInARow(t *testing.T) {
	e := newJT(t, room.Config{PanicLimit: 1})
	hub := e.hub("room-a")
	cs := e.rlRoom(hub, "Alice", "Bob")
	a, b := cs[0], cs[1]
	anShare(e, hub, a, true)
	anOK(t, e.anShapeCreate(hub, b, a, "s1", anShapeJSON))
	for round := 1; round <= 2; round++ {
		panicOnce(t, hub)
		waitDone(t, hub)
		hub = mustGet(t, e.h, "room-a")
		roomtest.Sync(t, hub)
		if got := e.h.Metrics.Rebuilds.Load(); got != int64(round) {
			t.Fatalf("rebuilds = %d, want %d", got, round)
		}
		if !run1(t, hub, func(h room.HubAccess) bool { return h.AnnSeedIsState() }) {
			t.Fatalf("round %d: the seed of the successor does not hold the state", round)
		}
		if s := anStats(t, hub); s.Shapes != 1 {
			t.Fatalf("round %d: stats = %+v", round, s)
		}
	}
	if j := anJoined(e, hub, "Late"); len(j.Annotations.Shapes) != 1 {
		t.Fatalf("replay = %+v", j.Annotations)
	}
}

// The successor recomputes the counters from the items: a state that a panic left half done cannot skew its quota.
func TestAnnotateSuccessorRecomputesTheCounters(t *testing.T) {
	e := newJT(t, room.Config{PanicLimit: 1})
	old := e.hub("room-a")
	cs := e.rlRoom(old, "Alice", "Bob")
	a, b := cs[0], cs[1]
	anShare(e, old, a, true)
	anOK(t, e.anShapeCreate(old, b, a, "s1", anShapeJSON))
	run(t, old, func(h room.HubAccess) { h.AnnSkew() })
	panicOnce(t, old)
	waitDone(t, old)
	cur := mustGet(t, e.h, "room-a")
	roomtest.Sync(t, cur)
	if s := anStats(t, cur); s.Shapes != 1 { // anStats also requires that the counters match the items
		t.Fatalf("stats = %+v", s)
	}
	anOK(t, e.anShapeCreate(cur, b, a, "s2", anShapeJSON))
}

// ---- the hub is never blocked, nothing is logged ----

// A recipient whose queue is full is closed with 4008 and the others are served.
func TestAnnotateSlowRecipientIsClosedAndDoesNotStopTheHub(t *testing.T) {
	e, hub, cs := anRoom(t, room.Config{}, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	b.conn.SetSendOK(false)
	m := rlMark(c)
	anOK(t, e.anShapeCreate(hub, a, a, "s1", anShapeJSON))
	anOK(t, anDo(e, hub, a, "annotate.laser", &protocol.AnnotateLaser{AnnotateTarget: anT(a), Point: json.RawMessage(`{"x":0.1,"y":0.2}`)}))
	if !hasClose(b.conn, protocol.CloseSlowConsumer) || e.h.Metrics.SendsDropped.Load() == 0 {
		t.Fatalf("closes=%v dropped=%d", b.conn.Closes(), e.h.Metrics.SendsDropped.Load())
	}
	if got := anGot(t, c, m[0]); len(got) != 2 {
		t.Fatalf("carol received %v", anTypes(got))
	}
}

// A body, a drawing or a text never reaches a log line or a printed command, on the failing paths either.
func TestAnnotateDoesNotLogOrPrintTheContent(t *testing.T) {
	const canary = "CANARY-ANNOTATION-7c2e"
	var logs rlBuf
	e := newJT(t, room.Config{}, func(_ *jtEnv, d *room.Deps) {
		d.Logger = slog.New(slog.NewTextHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
	})
	hub := e.hub("room-a")
	cs := e.rlRoom(hub, "Alice", "Bob")
	a, b := cs[0], cs[1]
	anShare(e, hub, a, true)
	text := strings.Replace(anTextJSON, "hello", canary, 1)
	anOK(t, e.anTextCreate(hub, b, a, "t1", text))
	anFail(t, e.anTextCreate(hub, b, a, "t1", text), protocol.CodeAnnotateExists)
	anOK(t, anDo(e, hub, b, "annotate.text.update", &protocol.AnnotateText{AnnotateTarget: anT(a), AnnotationID: "t1", Text: json.RawMessage(text)}))
	anOK(t, anDo(e, hub, b, "annotate.text.draft", &protocol.AnnotateText{AnnotateTarget: anT(a), AnnotationID: "t1", Text: json.RawMessage(text)}))
	// a payload of the wrong type reaches the log line of the failure
	anFail(t, anDo(e, hub, b, "annotate.shape.create", &protocol.AnnotateText{AnnotateTarget: anT(a), AnnotationID: "x", Text: json.RawMessage(text)}), protocol.CodeInternal)
	anFail(t, anDo(e, hub, b, "annotate.nonsense", &protocol.AnnotateText{Text: json.RawMessage(text)}), protocol.CodeInternal)
	roomtest.Sync(t, hub)
	if !strings.Contains(logs.String(), "annotate_command") {
		t.Fatalf("the failure was not logged:\n%s", logs.String())
	}
	if strings.Contains(logs.String(), canary) {
		t.Fatalf("a body reached the log:\n%s", logs.String())
	}
	cmd := room.AnnotateCmd{Type: "annotate.text.create", Payload: &protocol.AnnotateText{Text: json.RawMessage(text)}}
	for _, c := range []any{cmd, &cmd} {
		for _, f := range []string{"%v", "%+v", "%#v", "%s"} {
			if s := fmt.Sprintf(f, c); strings.Contains(s, canary) {
				t.Fatalf("%T printed with %s shows the body: %s", c, f, s)
			}
		}
		var buf rlBuf
		slog.New(slog.NewTextHandler(&buf, nil)).Info("x", "cmd", c)
		if strings.Contains(buf.String(), canary) {
			t.Fatalf("%T logged as a slog value shows the body: %s", c, buf.String())
		}
	}
}

// Members drawing at the same time from several goroutines leave a consistent state: the counters match the items,
// the quota holds, and every member got every annotation of the others (the sender of a push excluded).
func TestAnnotateConcurrentDrawersKeepTheStateConsistent(t *testing.T) {
	e, hub, cs := anRoom(t, room.Config{AnnotationShapesMax: 40}, "Alice", "Bob", "Carol", "Dave")
	a := cs[0]
	const each = 15 // 3 drawers x 15 = 45 attempts for 40 places
	var wg sync.WaitGroup
	var mu sync.Mutex
	stored, refused := 0, 0
	for _, d := range cs[1:] {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range each {
				id, ch := e.rlStart(hub, d, true, func(b room.MemberCmd) room.Command {
					return room.AnnotateCmd{MemberCmd: b, Type: "annotate.shape.create", Payload: &protocol.AnnotateShapeCreate{
						AnnotateTarget: anT(a), AnnotationID: fmt.Sprintf("%s-%d", d.join.DisplayName, i), Shape: json.RawMessage(anShapeJSON)}}
				})
				rep, err := room.Await(bg(), hub, ch)
				_ = id
				mu.Lock()
				switch {
				case err != nil:
					t.Errorf("await: %v", err)
				case rep.Err == nil:
					stored++
				case rep.Err.Code == protocol.CodeAnnotateLimitReached:
					refused++
				default:
					t.Errorf("unexpected failure %+v", rep.Err)
				}
				mu.Unlock()
			}
		}()
	}
	wg.Wait()
	if stored != 40 || refused != 5 {
		t.Fatalf("stored %d refused %d, want 40 and 5", stored, refused)
	}
	if s := anStats(t, hub); s.Shapes != 40 {
		t.Fatalf("stats = %+v", s)
	}
	roomtest.Sync(t, hub)
	creates := func(c *jtClient) int { return len(anGot(t, c, 0)) }
	if got := creates(a); got != 40 {
		t.Fatalf("the owner received %d of the 40", got)
	}
}

// A message that reaches the hub for a type that is not an annotation, or with a payload of another type, is answered
// internal (never left unanswered).
func TestAnnotateUnknownTypeAndMismatchedPayloadAreInternalErrors(t *testing.T) {
	e, hub, cs := anRoom(t, room.Config{}, "Alice", "Bob")
	a, b := cs[0], cs[1]
	anFail(t, anDo(e, hub, b, "annotate.shape.delete", &protocol.AnnotateText{AnnotateTarget: anT(a)}), protocol.CodeInternal)
	anFail(t, anDo(e, hub, b, "annotate.stroke", nil), protocol.CodeInternal)
	if s := anStats(t, hub); s.Items != 0 {
		t.Fatalf("stats = %+v", s)
	}
}

// ---- the wire cost, the last stage of encodeJoined, the tombs (review 1) ----

// The cost of an annotation is the length of its body as room.joined writes it: json.Marshal turns <, > and & into
// six bytes and U+2028 / U+2029 into six bytes for three.
func TestAnnotateCostIsTheLengthOnTheWire(t *testing.T) {
	overhead, _ := room.AnnConstants()
	for _, body := range []string{
		anShapeJSON, anTextJSON,
		`{"text":"<<<>>>&&&"}`,
		`{"text":"a b c"}`,
		"{\"text\":\"a b c<\"}",
		`{"text":"\n\t\u0000 \u007f é 😀"}`,
		"{\"text\":\"\xff\xfe broken\"}",
		string(anSealed(64)),
	} {
		wire, err := json.Marshal(json.RawMessage(body))
		if err != nil {
			t.Fatalf("%q: %v", body, err)
		}
		if got, want := room.AnnCost("id", []byte(body)), overhead+len("id")+len(wire); got != want {
			t.Errorf("%q: cost %d, want %d (overhead + id + the %d bytes json.Marshal writes)", body, got, want, len(wire))
		}
	}
}

// A member cannot make the room unreachable with text that grows when it is encoded: texts full of "<" are
// stopped by the byte budget (not by the count), and the join that follows replays every one of them under 1 MiB.
func TestAnnotateTextFullOfHTMLCharactersStaysWithinRoomJoined(t *testing.T) {
	for _, ch := range []string{"<", ">", "&", " "} {
		t.Run(fmt.Sprintf("%U", []rune(ch)[0]), func(t *testing.T) {
			e, hub, cs := anRoom(t, room.Config{}, "Alice", "Bob")
			a, b := cs[0], cs[1]
			body := strings.Replace(anTextJSON, `"hello"`, `"`+strings.Repeat(ch, 1000)+`"`, 1)
			n := 0
			for ; n < protocol.AnnotateTextsMax; n++ {
				o := e.anTextCreate(hub, b, a, fmt.Sprintf("t-%d", n), body)
				if o.Err != nil {
					anFail(t, o, protocol.CodeAnnotateLimitReached)
					break
				}
			}
			if n == 0 || n >= protocol.AnnotateTextsMax {
				t.Fatalf("%d texts stored: the byte budget must be what stops it", n)
			}
			o := e.join(hub, e.client("Late"))
			if o.Err != nil {
				t.Fatalf("the join failed: %+v", o.Err)
			}
			j := jtDecodeJoined(t, o.Res.Frame)
			if len(j.Annotations.Texts) != n { // not the fallback: the budget already kept the snapshot in
				t.Fatalf("replayed %d of %d texts", len(j.Annotations.Texts), n)
			}
			if len(o.Res.Frame) >= protocol.OutboundEnvelopeMaxBytes {
				t.Fatalf("room.joined is %d bytes", len(o.Res.Frame))
			}
		})
	}
}

// When the snapshot is over the cap even without avatars because of the annotations, the join still succeeds, with the
// annotations left out (the owners with drawing off are kept, the slices are empty) and a Warn line with the counts only.
func TestAnnotateJoinNeverFailsBecauseOfTheAnnotations(t *testing.T) {
	const canary = "CANARY-ANNOTATION-fallback"
	var logs rlBuf
	e := newJT(t, room.Config{}, func(_ *jtEnv, d *room.Deps) {
		d.Logger = slog.New(slog.NewTextHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
	})
	hub := e.hub("room-a")
	cs := e.rlRoom(hub, "Alice", "Bob")
	a, b := cs[0], cs[1]
	anShare(e, hub, a, true)
	anOK(t, anDo(e, hub, a, "annotate.permissions", &protocol.AnnotatePermissions{AnnotateTarget: anT(a), Allowed: false}))
	anOK(t, e.anTextCreate(hub, a, a, "t1", strings.Replace(anTextJSON, "hello", canary, 1)))
	// a state the budget would not allow (a bug elsewhere, a bigger rest): 12 shapes of 100 KiB
	run(t, hub, func(h room.HubAccess) {
		h.AnnSetBytesMax(8 << 20)
		h.AnnSeed(12, false, room.PeerID(a.pid), room.PeerID(b.pid), 100<<10)
	})
	c := e.client("Late")
	o := e.join(hub, c)
	if o.Err != nil || o.Res.Type != "room.joined" {
		t.Fatalf("the join failed: %+v %+v", o.Err, o.Res.Denied)
	}
	j := jtDecodeJoined(t, o.Res.Frame)
	if len(j.Annotations.Shapes) != 0 || len(j.Annotations.Texts) != 0 || len(j.Annotations.Disabled) != 1 || j.Annotations.Disabled[0] != string(a.pid) {
		t.Fatalf("annotations = %+v, want none and the owner with drawing off", j.Annotations)
	}
	if len(o.Res.Frame) >= protocol.OutboundEnvelopeMaxBytes {
		t.Fatalf("room.joined is %d bytes", len(o.Res.Frame))
	}
	if !strings.Contains(logs.String(), "join_snapshot_annotations_dropped") || !strings.Contains(logs.String(), "shapes=12") || !strings.Contains(logs.String(), "texts=1") {
		t.Fatalf("no line with the counts:\n%s", logs.String())
	}
	if strings.Contains(logs.String(), canary) {
		t.Fatalf("a body reached the log:\n%s", logs.String())
	}
	// the state itself is untouched: only the snapshot left it out
	if s := anStats(t, hub); s.Shapes != 12 || s.Texts != 1 {
		t.Fatalf("stats = %+v", s)
	}
}

// A restore undoes an erase: it needs the tomb of the annotation, with the same drawer and kind. Without one the owner
// cannot attribute a shape that never existed to somebody else.
func TestAnnotateRestoreNeedsTheTombOfAnErase(t *testing.T) {
	e, hub, cs := anRoom(t, room.Config{}, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	shape := func(id string, drawer *jtClient) protocol.Payload {
		return &protocol.AnnotateShapeCreate{AnnotateTarget: anT(a), AnnotationID: id, Shape: json.RawMessage(anShapeJSON), DrawerID: string(drawer.pid)}
	}
	text := func(id string, drawer *jtClient) protocol.Payload {
		return &protocol.AnnotateText{AnnotateTarget: anT(a), AnnotationID: id, Text: json.RawMessage(anTextJSON), DrawerID: string(drawer.pid)}
	}
	m := rlMark(cs...)
	anFail(t, anDo(e, hub, a, "annotate.shape.restore", shape("never", b)), protocol.CodeAnnotateNotFound)
	anFail(t, anDo(e, hub, a, "annotate.text.restore", text("never", b)), protocol.CodeAnnotateNotFound)
	rlQuiet(t, cs, m)

	anOK(t, e.anShapeCreate(hub, b, a, "s1", anShapeJSON))
	anOK(t, e.anTextCreate(hub, b, a, "t1", anTextJSON))
	anOK(t, e.anDelete(hub, b, a, "annotate.shape.delete", "s1")) // erased by its drawer: the owner can undo it too
	anOK(t, e.anDelete(hub, a, a, "annotate.text.delete", "t1"))
	if n := run1(t, hub, func(h room.HubAccess) int { return h.AnnTombs() }); n != 2 {
		t.Fatalf("tombs = %d", n)
	}
	// another drawer, or another kind, is not the erase that happened
	anFail(t, anDo(e, hub, a, "annotate.shape.restore", shape("s1", c)), protocol.CodeAnnotateForbidden)
	anFail(t, anDo(e, hub, a, "annotate.text.restore", text("s1", b)), protocol.CodeAnnotateForbidden)
	anFail(t, anDo(e, hub, a, "annotate.shape.restore", shape("t1", b)), protocol.CodeAnnotateForbidden)
	anOK(t, anDo(e, hub, a, "annotate.shape.restore", shape("s1", b)))
	anOK(t, anDo(e, hub, a, "annotate.text.restore", text("t1", b)))
	// the tomb is consumed, and a live annotation is "exists", not "not_found"
	if n := run1(t, hub, func(h room.HubAccess) int { return h.AnnTombs() }); n != 0 {
		t.Fatalf("tombs = %d after the restores", n)
	}
	anFail(t, anDo(e, hub, a, "annotate.shape.restore", shape("s1", b)), protocol.CodeAnnotateExists)
	// erased again, restored again
	anOK(t, e.anDelete(hub, a, a, "annotate.shape.delete", "s1"))
	anOK(t, anDo(e, hub, a, "annotate.shape.restore", shape("s1", b)))

	// a clear leaves a tomb for each shape it removed (and only for the removed ones)
	anOK(t, e.anShapeCreate(hub, c, a, "c1", anShapeJSON))
	anOK(t, anDo(e, hub, b, "annotate.shape.clear", &protocol.AnnotateClear{AnnotateTarget: anT(a)})) // Bob's own: s1
	anOK(t, anDo(e, hub, a, "annotate.shape.restore", shape("s1", b)))
	anFail(t, anDo(e, hub, a, "annotate.shape.restore", shape("c1", c)), protocol.CodeAnnotateExists) // Carol's was not cleared
	anOK(t, anDo(e, hub, a, "annotate.shape.clear", &protocol.AnnotateClear{AnnotateTarget: anT(a)}))
	anOK(t, anDo(e, hub, a, "annotate.shape.restore", shape("c1", c)))
	anOK(t, anDo(e, hub, a, "annotate.text.clear", &protocol.AnnotateClear{AnnotateTarget: anT(a)}))
	anOK(t, anDo(e, hub, a, "annotate.text.restore", text("t1", b)))
	anOK(t, anDo(e, hub, a, "annotate.shape.restore", shape("s1", b)))

	// a create on a tombstoned id consumes the tomb: the old erase can no longer be undone over the new annotation
	anOK(t, e.anDelete(hub, a, a, "annotate.shape.delete", "s1"))
	anOK(t, e.anShapeCreate(hub, c, a, "s1", anShapeJSON))
	anOK(t, e.anDelete(hub, a, a, "annotate.shape.delete", "s1")) // erased now as Carol's
	anFail(t, anDo(e, hub, a, "annotate.shape.restore", shape("s1", b)), protocol.CodeAnnotateForbidden)
}

// The tombs go with the screen (screen:false, and the owner leaving) and are bounded: over the bound the oldest goes.
func TestAnnotateTombsAreDroppedWithTheScreenAndBounded(t *testing.T) {
	e, hub, cs := anRoom(t, room.Config{}, "Alice", "Bob")
	a, b := cs[0], cs[1]
	restore := func(id string) rlOut {
		return anDo(e, hub, a, "annotate.shape.restore", &protocol.AnnotateShapeCreate{AnnotateTarget: anT(a), AnnotationID: id, Shape: json.RawMessage(anShapeJSON), DrawerID: string(b.pid)})
	}
	anOK(t, e.anShapeCreate(hub, b, a, "s1", anShapeJSON))
	anOK(t, e.anDelete(hub, a, a, "annotate.shape.delete", "s1"))
	anShare(e, hub, a, false)
	anShare(e, hub, a, true)
	if n := run1(t, hub, func(h room.HubAccess) int { return h.AnnTombs() }); n != 0 {
		t.Fatalf("tombs = %d after the screen stopped", n)
	}
	anFail(t, restore("s1"), protocol.CodeAnnotateNotFound)

	run(t, hub, func(h room.HubAccess) { h.AnnSetTombsMax(2) })
	for _, id := range []string{"x1", "x2", "x3"} {
		anOK(t, e.anShapeCreate(hub, b, a, id, anShapeJSON))
		anOK(t, e.anDelete(hub, a, a, "annotate.shape.delete", id))
	}
	if n := run1(t, hub, func(h room.HubAccess) int { return h.AnnTombs() }); n != 2 {
		t.Fatalf("tombs = %d, want the bound of 2", n)
	}
	anFail(t, restore("x1"), protocol.CodeAnnotateNotFound) // the oldest went
	anOK(t, restore("x2"))
	anOK(t, restore("x3"))
	// the tombs of a screen go when its owner leaves too
	anOK(t, e.anDelete(hub, a, a, "annotate.shape.delete", "x2"))
	if err := e.leave(hub, a, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	if n := run1(t, hub, func(h room.HubAccess) int { return h.AnnTombs() }); n != 0 {
		t.Fatalf("tombs = %d after the owner left", n)
	}
}
