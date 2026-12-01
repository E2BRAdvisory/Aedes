package room_test

import (
	"encoding/json"
	"fmt"
	"log/slog"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/room/roomtest"
)

// Tests of the authoritative whiteboard (P2-T20). Helpers carry the wb prefix.

const wbGap = 250 * time.Millisecond // the pacing gap of the snapshot bursts (wbBurstGap)

func wbRect(label string) json.RawMessage {
	return json.RawMessage(`{"type":"rect","left":1,"top":2,"label":"` + label + `"}`)
}

// wbObjectOf is a plaintext object of exactly n bytes.
func wbObjectOf(n int) json.RawMessage {
	head, tail := `{"type":"rect","p":"`, `"}`
	return json.RawMessage(head + strings.Repeat("a", n-len(head)-len(tail)) + tail)
}

const wbSealed = `{"enc":"A256GCM","iv":"AAAAAAAAAAAAAAAA","ct":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"}`

func wbUpsert(id string, obj json.RawMessage) func(room.MemberCmd) room.Command {
	return func(b room.MemberCmd) room.Command { return room.WbUpsertCmd{MemberCmd: b, ObjectID: id, Object: obj} }
}

func wbRemove(id string) func(room.MemberCmd) room.Command {
	return func(b room.MemberCmd) room.Command { return room.WbRemoveCmd{MemberCmd: b, ObjectID: id} }
}

func wbAction(a protocol.WbAction) func(room.MemberCmd) room.Command {
	return func(b room.MemberCmd) room.Command { return room.WbActionCmd{MemberCmd: b, Action: a} }
}

func wbDo(k protocol.WbActionKind) func(room.MemberCmd) room.Command {
	return wbAction(protocol.WbAction{Action: k})
}

func wbPointer(x, y float64, active bool) func(room.MemberCmd) room.Command {
	return func(b room.MemberCmd) room.Command {
		return room.WbPointerCmd{MemberCmd: b, Pointer: protocol.WbPointer{X: x, Y: y, Active: active}}
	}
}

func wbSnapshotGet(b room.MemberCmd) room.Command { return room.WbSnapshotGetCmd{MemberCmd: b} }

// wbLastRemembered is the last frame the dedupe cache of c was given (the first of a client is its join answer).
func wbLastRemembered(c *jtClient) string {
	if len(c.remembered) == 0 {
		return ""
	}
	return string(c.remembered[len(c.remembered)-1])
}

// wbAsk sends wb.snapshot.get and waits until the hub has queued the parts that follow the ack (the answer
// reaches the caller before them).
func (e *jtEnv) wbAsk(hub room.RoomHub, c *jtClient) rlOut {
	e.t.Helper()
	out := e.rlSubmit(hub, c, wbSnapshotGet)
	roomtest.Sync(e.t, hub)
	return out
}

// wbVersion is the version of the ack of a successful mutation.
func wbVersion(t testing.TB, out rlOut) uint64 {
	t.Helper()
	if out.Err != nil {
		t.Fatalf("request failed: %+v", out.Err)
	}
	env := jtEnvelope(t, out.Res.Frame)
	ack := jtDecode[protocol.Ack](t, env.Payload)
	if !ack.OK || env.AckOf != out.ID {
		t.Fatalf("ack = %+v ackOf=%q, want ok for %q", ack, env.AckOf, out.ID)
	}
	return jtDecode[protocol.WbVersionResult](t, ack.Result).Version
}

func wbFail(t testing.TB, out rlOut, code protocol.ErrorCode) {
	t.Helper()
	if out.Err == nil || out.Err.Code != code {
		t.Fatalf("outcome = %+v, want the failure %s", out.Err, code)
	}
}

// wbParts decodes, validates and returns the wb.snapshot parts that c received after its first n frames.
func wbParts(t testing.TB, c *jtClient, n int) []protocol.WbSnapshot {
	t.Helper()
	var out []protocol.WbSnapshot
	for _, env := range wbEnvs(t, c, n) {
		if env.Type != "wb.snapshot" {
			continue
		}
		s := jtDecode[protocol.WbSnapshot](t, env.Payload)
		if err := s.Validate(protocol.NewValidator()); err != nil {
			t.Fatalf("wb.snapshot part %d does not validate: %v", s.Part, err)
		}
		out = append(out, s)
	}
	return out
}

// wbEnvs decodes the frames that c received after its first n (and only those: a snapshot frame is up to 1 MiB).
func wbEnvs(t testing.TB, c *jtClient, n int) []protocol.Envelope {
	t.Helper()
	fr := c.conn.Frames()
	if n > len(fr) {
		t.Fatalf("mark %d beyond %d frames", n, len(fr))
	}
	out := make([]protocol.Envelope, 0, len(fr)-n)
	for _, f := range fr[n:] {
		out = append(out, jtEnvelope(t, f.Bytes))
	}
	return out
}

// wbTypes lists the types of the frames c received after its first n, read off the head of each frame (the
// envelope starts with "id" and "type") so that a big snapshot frame is not decoded.
func wbTypes(t testing.TB, c *jtClient, n int) []string {
	t.Helper()
	var out []string
	for _, f := range c.conn.Frames()[n:] {
		head := string(f.Bytes[:min(len(f.Bytes), 160)])
		i := strings.Index(head, `"type":"`)
		if i < 0 {
			t.Fatalf("no type in %q", head)
		}
		rest := head[i+len(`"type":"`):]
		out = append(out, rest[:strings.IndexByte(rest, '"')])
	}
	return out
}

func wbStats(t testing.TB, hub room.RoomHub) room.WbStats {
	t.Helper()
	var s room.WbStats
	run(t, hub, func(a room.HubAccess) { s = a.WbStats() })
	return s
}

func TestWhiteboardJoinedCarriesTheMetaAndNothingFollowsOnAnEmptyBoard(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-wb")
	a := e.client("Alice")
	j := e.mustJoin(hub, a)
	if j.Wb != (protocol.WbMeta{}) {
		t.Fatalf("meta of an empty board = %+v", j.Wb)
	}
	if got := jtOfType(t, a.conn, "wb.snapshot"); len(got) != 0 {
		t.Fatalf("an empty board is announced by %d snapshots", len(got))
	}
	// the flags of a board without objects are in the meta of the next joiner, still without parts
	cs := []*jtClient{a}
	e.rlSubmit(hub, a, wbDo(protocol.WbActionLock))
	e.rlSubmit(hub, a, wbAction(protocol.WbAction{Action: protocol.WbActionBgColor, Color: "#102030"}))
	b := e.client("Bob")
	jb := e.mustJoin(hub, b)
	want := protocol.WbMeta{Version: 1, BgColor: "#102030", Locked: true}
	if jb.Wb != want {
		t.Fatalf("meta = %+v, want %+v", jb.Wb, want)
	}
	if got := jtOfType(t, b.conn, "wb.snapshot"); len(got) != 0 {
		t.Fatalf("a board without objects sent %d snapshots", len(got))
	}
	_ = cs
}

// The delivered copy: author, name and version come from the hub, the push precedes the ack, and the sender
// receives its own copy (02 section 5.10).
func TestWhiteboardUpsertStampsTheAuthorFromTheSessionAndPushesBeforeTheAck(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-wb")
	cs := e.rlRoom(hub, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	marks := rlMark(cs...)
	// the object carries keys that claim another author: the hub neither reads nor trusts them
	obj := json.RawMessage(`{"type":"rect","authorId":"someone-else","authorName":"Mallory","version":99}`)
	out := e.rlSubmit(hub, b, wbUpsert("o1", obj))
	if v := wbVersion(t, out); v != 1 {
		t.Fatalf("version = %d", v)
	}
	got := wbEnvs(t, b, marks[1])
	if len(got) != 2 || got[0].Type != "wb.object.upsert" || got[1].Type != "ack" || got[1].AckOf != out.ID {
		t.Fatalf("frames of the sender = %v, want the push and then the ack", wbTypes(t, b, marks[1]))
	}
	if got[0].SenderID != string(b.pid) || got[0].AckOf != "" || got[0].RoomID != "room-wb" {
		t.Fatalf("push envelope = %+v", got[0])
	}
	up := jtDecode[protocol.WbObjectUpserted](t, got[0].Payload)
	if up.ObjectID != "o1" || up.Version != 1 || up.AuthorID != string(b.pid) || up.AuthorName != "Bob" || string(up.Object) != string(obj) {
		t.Fatalf("copy = %+v", up)
	}
	for _, o := range []*jtClient{a, c} {
		fr := wbEnvs(t, o, marks[map[*jtClient]int{a: 0, c: 2}[o]])
		if len(fr) != 1 || fr[0].Type != "wb.object.upsert" || string(fr[0].Payload) != string(got[0].Payload) {
			t.Fatalf("%s received %v", o.join.DisplayName, jtTypes(t, o.conn))
		}
	}
	if wbLastRemembered(b) != string(out.Res.Frame) {
		t.Fatal("the ack was not handed to the dedupe cache")
	}
	// a second upsert of the same id replaces it (same place), a new id adds one; versions are monotonic
	if v := wbVersion(t, e.rlSubmit(hub, a, wbUpsert("o1", wbRect("v2")))); v != 2 {
		t.Fatalf("replace = %d", v)
	}
	if v := wbVersion(t, e.rlSubmit(hub, c, wbUpsert("o2", wbRect("x")))); v != 3 {
		t.Fatalf("add = %d", v)
	}
	if st := wbStats(t, hub); st.Objects != 2 || st.Version != 3 || !st.Saved {
		t.Fatalf("stats = %+v", st)
	}
}

// Fix 4: a late joiner gets exactly ONE snapshot, from the hub, right after the room.joined; the others get none.
func TestWhiteboardLateJoinerGetsExactlyOneSnapshotAmongFivePeers(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-wb")
	cs := e.rlRoom(hub, "Alice", "Bob", "Carol", "Dave")
	for i, id := range []string{"o1", "o2", "o3"} {
		e.rlSubmit(hub, cs[i], wbUpsert(id, wbRect(id)))
	}
	e.rlSubmit(hub, cs[0], wbUpsert("o1", wbRect("again"))) // replaced in place: the paint order is by first insert
	marks := rlMark(cs...)
	f := e.client("Erin")
	j := e.mustJoin(hub, f)
	if j.Wb.ObjectCount != 3 || j.Wb.Version != 4 {
		t.Fatalf("meta = %+v", j.Wb)
	}
	types := jtTypes(t, f.conn)
	if len(types) != 2 || types[0] != "room.joined" || types[1] != "wb.snapshot" {
		t.Fatalf("frames of the joiner = %v, want room.joined and one wb.snapshot", types)
	}
	parts := wbParts(t, f, 0)
	if len(parts) != 1 || parts[0].Part != 1 || parts[0].Parts != 1 || parts[0].Meta == nil || parts[0].Version != 4 || parts[0].Meta.ObjectCount != 3 {
		t.Fatalf("snapshot = %+v", parts)
	}
	var ids []string
	for _, o := range parts[0].Objects {
		ids = append(ids, o.ObjectID)
	}
	if strings.Join(ids, ",") != "o1,o2,o3" {
		t.Fatalf("objects = %v, want the paint order o1,o2,o3", ids)
	}
	if o := parts[0].Objects[0]; o.Version != 4 || o.AuthorID != string(cs[0].pid) || o.AuthorName != "Alice" || !strings.Contains(string(o.Object), "again") {
		t.Fatalf("o1 = %+v", o)
	}
	for i, o := range cs {
		for _, ty := range wbTypes(t, o, marks[i]) {
			if ty == "wb.snapshot" {
				t.Fatalf("%s received a snapshot", o.join.DisplayName)
			}
		}
	}
	// the snapshot is not part of the cache of the join retry: only the room.joined is
	if len(f.remembered) != 1 {
		t.Fatalf("%d frames remembered for the join", len(f.remembered))
	}
}

// wb.snapshot.get: the ack comes first and tells the number of parts; every part is below 1 MiB with whole
// objects, numbered, with the meta in the first only. Only the ack is remembered.
func TestWhiteboardSnapshotGetAnswersThenSendsTheParts(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-wb")
	cs := e.rlRoom(hub, "Alice", "Bob")
	a, b := cs[0], cs[1]
	run(t, hub, func(h room.HubAccess) { h.WbSeed(8, 300<<10, a.pid) }) // 2.4 MiB: three parts
	mark := rlMark(b)[0]
	out := e.wbAsk(hub, b)
	env := jtEnvelope(t, out.Res.Frame)
	res := jtDecode[protocol.WbSnapshotGetResult](t, jtDecode[protocol.Ack](t, env.Payload).Result)
	if res.Parts < 3 || res.Version != 8 || res.SnapshotID == "" {
		t.Fatalf("result = %+v", res)
	}
	fr := wbEnvs(t, b, mark)
	if fr[0].Type != "ack" || fr[0].AckOf != out.ID {
		t.Fatalf("first frame = %s, want the ack before the parts", fr[0].Type)
	}
	// 2 MiB is a burst: the rest follows one gap later
	e.h.Clock.Advance(wbGap)
	roomtest.Sync(t, hub)
	parts := wbParts(t, b, mark)
	if len(parts) != res.Parts {
		t.Fatalf("%d parts, the ack said %d", len(parts), res.Parts)
	}
	seen := 0
	for i, p := range parts {
		if p.SnapshotID != res.SnapshotID || p.Version != res.Version || p.Part != i+1 || p.Parts != res.Parts || (p.Part == 1) != (p.Meta != nil) || len(p.Objects) == 0 {
			t.Fatalf("part %d = %+v", i+1, p)
		}
		seen += len(p.Objects)
	}
	if seen != 8 {
		t.Fatalf("%d objects over the parts, want 8", seen)
	}
	for _, f := range b.conn.Frames() {
		if len(f.Bytes) > protocol.OutboundEnvelopeMaxBytes {
			t.Fatalf("a frame of %d bytes", len(f.Bytes))
		}
	}
	if len(b.remembered) != 2 || wbLastRemembered(b) != string(out.Res.Frame) { // the join answer and the ack
		t.Fatalf("remembered %d frames: only the ack may be cached, not the parts", len(b.remembered))
	}
}

func TestWhiteboardSnapshotOfAnEmptyBoardIsOnePartWithAnEmptyList(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-wb")
	a := e.rlRoom(hub, "Alice")[0]
	mark := rlMark(a)[0]
	e.wbAsk(hub, a)
	fr := a.conn.Frames()[mark:]
	if len(fr) != 2 || !strings.Contains(string(fr[1].Bytes), `"objects":[]`) {
		t.Fatalf("frames = %d, the part must carry an empty list, not null: %s", len(fr), fr[len(fr)-1].Bytes)
	}
	if p := wbParts(t, a, mark); len(p) != 1 || p[0].Parts != 1 || p[0].Meta == nil {
		t.Fatalf("parts = %+v", p)
	}
}

// A board over a burst: the first parts leave at once, the rest one gap later, the live frames wait behind the
// last part (the parts are contiguous), and they arrive in order after it.
func TestWhiteboardLargeSnapshotIsPacedAndLiveFramesWaitBehindIt(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-wb")
	cs := e.rlRoom(hub, "Alice", "Bob")
	a, b := cs[0], cs[1]
	run(t, hub, func(h room.HubAccess) { h.WbSeed(12, 300<<10, a.pid) }) // 3.6 MiB: four parts
	mark := rlMark(b)[0]
	e.wbAsk(hub, b)
	first := len(wbParts(t, b, mark))
	if first < 1 || first >= 4 {
		t.Fatalf("%d parts in the first burst, want some but not all of 4", first)
	}
	if st := wbStats(t, hub); st.Streams != 1 {
		t.Fatalf("streams = %d", st.Streams)
	}
	e.rlSubmit(hub, a, wbUpsert("live-1", wbRect("1"))) // while the snapshot is in flight
	e.rlSubmit(hub, a, wbUpsert("live-2", wbRect("2")))
	for _, ty := range wbTypes(t, b, mark) {
		if ty == "wb.object.upsert" {
			t.Fatal("a live frame overtook the parts of the snapshot")
		}
	}
	e.h.Clock.Advance(wbGap)
	roomtest.Sync(t, hub)
	types := wbTypes(t, b, mark)
	want := []string{"ack", "wb.snapshot", "wb.snapshot", "wb.snapshot", "wb.snapshot", "wb.object.upsert", "wb.object.upsert"}
	if strings.Join(types, " ") != strings.Join(want, " ") {
		t.Fatalf("frames = %v, want %v", types, want)
	}
	if st := wbStats(t, hub); st.Streams != 0 {
		t.Fatalf("streams = %d after the last part", st.Streams)
	}
	ups := jtOfType(t, b.conn, "wb.object.upsert")
	if v1, v2 := jtDecode[protocol.WbObjectUpserted](t, ups[0].Payload).Version, jtDecode[protocol.WbObjectUpserted](t, ups[1].Payload).Version; v1 != 13 || v2 != 14 {
		t.Fatalf("versions after the snapshot = %d,%d, want 13,14 (the snapshot is at 12)", v1, v2)
	}
}

// A member that cannot keep up while a snapshot is in flight is closed (4008), the stream is dropped and
// the room goes on: nothing accumulates.
func TestWhiteboardMemberWhoFallsBehindDuringASnapshotIsClosed(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-wb")
	cs := e.rlRoom(hub, "Alice", "Bob")
	a, b := cs[0], cs[1]
	run(t, hub, func(h room.HubAccess) { h.WbSeed(12, 300<<10, a.pid) })
	e.wbAsk(hub, b)
	maxFrames, _ := room.WbHeldMax()
	for i := range maxFrames + 1 { // more frames than the wait behind a snapshot may hold
		e.rlSubmit(hub, a, wbUpsert(fmt.Sprintf("live-%d", i), wbRect("x")))
	}
	if !hasClose(b.conn, protocol.CloseSlowConsumer) || e.h.Metrics.SendsDropped.Load() == 0 {
		t.Fatalf("closes = %+v dropped = %d", b.conn.Closes(), e.h.Metrics.SendsDropped.Load())
	}
	if st := wbStats(t, hub); st.Streams != 0 {
		t.Fatalf("streams = %d, the stream of a closed member must go", st.Streams)
	}
	if hasClose(a.conn, protocol.CloseSlowConsumer) {
		t.Fatal("the healthy member was closed")
	}
}

func TestWhiteboardSlowMemberIsClosedAndTheRoomIsNotSlowed(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-wb")
	cs := e.rlRoom(hub, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	b.conn.SetSendOK(false)
	mark := rlMark(c)[0]
	if v := wbVersion(t, e.rlSubmit(hub, a, wbUpsert("o1", wbRect("x")))); v != 1 {
		t.Fatalf("version = %d", v)
	}
	if !hasClose(b.conn, protocol.CloseSlowConsumer) {
		t.Fatalf("closes = %+v", b.conn.Closes())
	}
	if got := wbTypes(t, c, mark); len(got) != 1 || got[0] != "wb.object.upsert" {
		t.Fatalf("carol received %v", got)
	}
}

func TestWhiteboardQuotas(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-wb")
	a := e.rlRoom(hub, "Alice")[0]

	// one object: 512 KiB exactly is stored, one byte more is wb.too_large and changes nothing
	if v := wbVersion(t, e.rlSubmit(hub, a, wbUpsert("fits", wbObjectOf(protocol.WbObjectMaxBytes)))); v != 1 {
		t.Fatalf("version = %d", v)
	}
	wbFail(t, e.rlSubmit(hub, a, wbUpsert("big", wbObjectOf(protocol.WbObjectMaxBytes+1))), protocol.CodeWBTooLarge)
	wbFail(t, e.rlSubmit(hub, a, wbUpsert("empty", nil)), protocol.CodeProtocolInvalidPayload)
	wbFail(t, e.rlSubmit(hub, a, wbUpsert("junk", json.RawMessage(`{"type":`))), protocol.CodeProtocolInvalidPayload)
	wbFail(t, e.rlSubmit(hub, a, wbUpsert("num", json.RawMessage("123"))), protocol.CodeProtocolInvalidPayload)
	wbFail(t, e.rlSubmit(hub, a, wbUpsert("list", json.RawMessage("[{}]"))), protocol.CodeProtocolInvalidPayload)
	if st := wbStats(t, hub); st.Objects != 1 || st.Version != 1 {
		t.Fatalf("stats after the refusals = %+v", st)
	}

	// the budget of the room: 16 MiB of objects, counted on what was transmitted
	run(t, hub, func(h room.HubAccess) { h.WbSeed(30, 512<<10, a.pid) }) // 15 MiB + the 512 KiB above = 15.5 MiB
	if st := wbStats(t, hub); st.Bytes != 31*protocol.WbObjectMaxBytes {
		t.Fatalf("bytes = %d", st.Bytes)
	}
	e.rlSubmit(hub, a, wbUpsert("last", wbObjectOf(protocol.WbObjectMaxBytes))) // exactly 16 MiB: allowed
	wbFail(t, e.rlSubmit(hub, a, wbUpsert("over", wbRect("x"))), protocol.CodeWBTooLarge)
	// replacing an object counts its new size only: a smaller one makes room
	if out := e.rlSubmit(hub, a, wbUpsert("last", wbRect("small"))); out.Err != nil {
		t.Fatalf("replace by a smaller object: %+v", out.Err)
	}
	if out := e.rlSubmit(hub, a, wbUpsert("over", wbRect("x"))); out.Err != nil {
		t.Fatalf("object after the room made space: %+v", out.Err)
	}

	// the count: 5000 objects
	hub2 := e.hub("room-count")
	b := e.rlRoom(hub2, "Bea")[0]
	run(t, hub2, func(h room.HubAccess) { h.WbSeed(protocol.WbObjectsMax, 64, b.pid) })
	wbFail(t, e.rlSubmit(hub2, b, wbUpsert("one-more", wbRect("x"))), protocol.CodeWBObjectLimit)
	if out := e.rlSubmit(hub2, b, wbUpsert("seed-1", wbRect("replaced"))); out.Err != nil {
		t.Fatalf("replacing an object at the quota: %+v", out.Err)
	}
	if out := e.rlSubmit(hub2, b, wbRemove("seed-2")); out.Err != nil {
		t.Fatalf("remove at the quota: %+v", out.Err)
	}
	if out := e.rlSubmit(hub2, b, wbUpsert("one-more", wbRect("x"))); out.Err != nil {
		t.Fatalf("add after a removal: %+v", out.Err)
	}
}

// A sealed object is opaque: stored and handed on byte for byte, and neither it nor a plaintext one is logged.
func TestWhiteboardSealedObjectIsStoredOpaqueAndNeverLogged(t *testing.T) {
	var logs rlBuf
	e := newJT(t, room.Config{}, func(_ *jtEnv, d *room.Deps) {
		d.Logger = slog.New(slog.NewTextHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
	})
	hub := e.hub("room-wb")
	cs := e.rlRoom(hub, "Alice", "Bob")
	a, b := cs[0], cs[1]
	e.rlSubmit(hub, a, wbUpsert("s1", json.RawMessage(wbSealed)))
	secret := wbRect("TOP-SECRET-LABEL")
	e.rlSubmit(hub, a, wbUpsert("p1", secret))
	e.rlSubmit(hub, a, wbUpsert("bad", json.RawMessage(`{"enc":"TOP-SECRET-LABEL"`))) // refused
	mark := rlMark(b)[0]
	e.wbAsk(hub, b)
	parts := wbParts(t, b, mark)
	if len(parts) != 1 || len(parts[0].Objects) != 2 || string(parts[0].Objects[0].Object) != wbSealed || string(parts[0].Objects[1].Object) != string(secret) {
		t.Fatalf("snapshot = %+v", parts)
	}
	if s := logs.String(); strings.Contains(s, "TOP-SECRET-LABEL") || strings.Contains(s, "AAAAAAAAAAAAAAAA") {
		t.Fatalf("object content in the log: %s", s)
	}
}

func TestWhiteboardLockBlocksMutationsAndPointersOfNonPresenters(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-wb")
	cs := e.rlRoom(hub, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	e.rlSubmit(hub, a, wbUpsert("o1", wbRect("a")))
	e.rlSubmit(hub, a, wbAction(protocol.WbAction{Action: protocol.WbActionParticipantNames, Enabled: wbTrue()}))
	e.rlSubmit(hub, a, wbDo(protocol.WbActionLock))
	marks := rlMark(cs...)

	wbFail(t, e.rlSubmit(hub, b, wbUpsert("o2", wbRect("b"))), protocol.CodeWBLocked)
	wbFail(t, e.rlSubmit(hub, b, wbUpsert("o1", wbRect("overwritten"))), protocol.CodeWBLocked)
	wbFail(t, e.rlSubmit(hub, b, wbRemove("o1")), protocol.CodeWBLocked)
	wbFail(t, e.rlEvent(hub, b, wbPointer(1, 2, true)), protocol.CodeWBLocked)
	rlQuiet(t, []*jtClient{a, c}, []int{marks[0], marks[2]})
	if st := wbStats(t, hub); st.Objects != 1 || st.Version != 1 {
		t.Fatalf("stats = %+v: a refused mutation changed the board", st)
	}

	// the host is presenter-level: it still draws and points while the board is locked
	if out := e.rlSubmit(hub, a, wbUpsert("o2", wbRect("a2"))); out.Err != nil {
		t.Fatalf("host upsert: %+v", out.Err)
	}
	if out := e.rlEvent(hub, a, wbPointer(1, 2, true)); out.Err != nil {
		t.Fatalf("host pointer: %+v", out.Err)
	}
	// unlocked again, a guest may
	e.rlSubmit(hub, a, wbDo(protocol.WbActionUnlock))
	if out := e.rlSubmit(hub, b, wbUpsert("o3", wbRect("b"))); out.Err != nil {
		t.Fatalf("guest upsert after unlock: %+v", out.Err)
	}
	if out := e.rlSubmit(hub, b, wbRemove("o3")); out.Err != nil {
		t.Fatalf("guest remove after unlock: %+v", out.Err)
	}
}

func wbTrue() *bool { v := true; return &v }

// An object that is not on the board is wb.not_found; the removal that succeeded was handed to the dedupe cache,
// so that a retry of the same id is answered from there (see the signaling test) and never reaches the hub.
func TestWhiteboardRemove(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-wb")
	cs := e.rlRoom(hub, "Alice", "Bob")
	a, b := cs[0], cs[1]
	e.rlSubmit(hub, a, wbUpsert("o1", wbRect("a")))
	marks := rlMark(cs...)
	out := e.rlSubmit(hub, b, wbRemove("o1"))
	if v := wbVersion(t, out); v != 2 {
		t.Fatalf("version = %d", v)
	}
	got := wbEnvs(t, a, marks[0])
	if len(got) != 1 || got[0].Type != "wb.object.remove" || got[0].SenderID != string(b.pid) {
		t.Fatalf("alice received %v", jtTypes(t, a.conn)[marks[0]:])
	}
	if rm := jtDecode[protocol.WbObjectRemoved](t, got[0].Payload); rm.ObjectID != "o1" || rm.Version != 2 {
		t.Fatalf("copy = %+v", rm)
	}
	if wbLastRemembered(b) != string(out.Res.Frame) {
		t.Fatal("the ack of the removal was not remembered")
	}
	marks = rlMark(cs...)
	wbFail(t, e.rlSubmit(hub, b, wbRemove("o1")), protocol.CodeWBNotFound) // a new request for an object that is gone
	wbFail(t, e.rlSubmit(hub, b, wbRemove("never-was")), protocol.CodeWBNotFound)
	rlQuiet(t, cs, marks)
	if st := wbStats(t, hub); st.Version != 2 || st.Objects != 0 || st.Saved {
		t.Fatalf("stats = %+v: the board is empty again and the room is no longer saved", st)
	}
}

func TestWhiteboardActions(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-wb")
	cs := e.rlRoom(hub, "Alice", "Bob")
	a, b := cs[0], cs[1]
	marks := rlMark(cs...)
	// presenter-level only, decided on the role in the hub's table
	for _, k := range []protocol.WbActionKind{protocol.WbActionOpen, protocol.WbActionLock, protocol.WbActionClear, protocol.WbActionUndo} {
		wbFail(t, e.rlSubmit(hub, b, wbDo(k)), protocol.CodeAuthForbidden)
	}
	wbFail(t, e.rlSubmit(hub, b, wbAction(protocol.WbAction{Action: protocol.WbActionBgColor, Color: "#000000"})), protocol.CodeAuthForbidden)
	rlQuiet(t, cs, marks)

	// bgcolor is a mutation (version + 1) delivered to everybody, the sender included
	out := e.rlSubmit(hub, a, wbAction(protocol.WbAction{Action: protocol.WbActionBgColor, Color: "#a1B2c3"}))
	if v := wbVersion(t, out); v != 1 {
		t.Fatalf("bgcolor version = %d", v)
	}
	for i, c := range cs {
		fr := wbEnvs(t, c, marks[i])
		if len(fr) == 0 || fr[0].Type != "wb.action" || fr[0].SenderID != string(a.pid) {
			t.Fatalf("%s received %v", c.join.DisplayName, jtTypes(t, c.conn)[marks[i]:])
		}
		if act := jtDecode[protocol.WbAction](t, fr[0].Payload); act.Action != protocol.WbActionBgColor || act.Color != "#a1B2c3" || act.Version != 1 {
			t.Fatalf("action = %+v", act)
		}
	}
	wbFail(t, e.rlSubmit(hub, a, wbAction(protocol.WbAction{Action: protocol.WbActionBgColor, Color: "red"})), protocol.CodeProtocolInvalidPayload)
	wbFail(t, e.rlSubmit(hub, a, wbDo(protocol.WbActionParticipantNames)), protocol.CodeProtocolInvalidPayload)
	wbFail(t, e.rlSubmit(hub, a, wbDo("explode")), protocol.CodeProtocolInvalidPayload)

	// the flags are relayed without a version and are in the meta of the next joiner
	marks = rlMark(cs...)
	for _, k := range []protocol.WbActionKind{protocol.WbActionOpen, protocol.WbActionLock} {
		if v := wbVersion(t, e.rlSubmit(hub, a, wbDo(k))); v != 1 {
			t.Fatalf("%s moved the version to %d", k, v)
		}
	}
	e.rlSubmit(hub, a, wbAction(protocol.WbAction{Action: protocol.WbActionParticipantNames, Enabled: wbTrue()}))
	fr := wbEnvs(t, b, marks[1])
	if len(fr) != 3 {
		t.Fatalf("bob received %v", jtTypes(t, b.conn)[marks[1]:])
	}
	if act := jtDecode[protocol.WbAction](t, fr[2].Payload); act.Action != protocol.WbActionParticipantNames || act.Enabled == nil || !*act.Enabled || act.Version != 0 {
		t.Fatalf("participant_names = %+v", act)
	}
	j := e.mustJoin(hub, e.client("Carol"))
	if want := (protocol.WbMeta{Version: 1, BgColor: "#a1B2c3", Locked: true, ParticipantNames: true, Open: true}); j.Wb != want {
		t.Fatalf("meta = %+v, want %+v", j.Wb, want)
	}
	e.rlSubmit(hub, a, wbDo(protocol.WbActionClose))
	e.rlSubmit(hub, a, wbDo(protocol.WbActionUnlock))
	e.rlSubmit(hub, a, wbAction(protocol.WbAction{Action: protocol.WbActionParticipantNames, Enabled: new(bool)}))
	j = e.mustJoin(hub, e.client("Dave"))
	if want := (protocol.WbMeta{Version: 1, BgColor: "#a1B2c3"}); j.Wb != want {
		t.Fatalf("meta = %+v, want %+v", j.Wb, want)
	}
}

func TestWhiteboardPointer(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-wb")
	cs := e.rlRoom(hub, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	marks := rlMark(cs...)
	// participant names off: no pointer is relayed
	wbFail(t, e.rlEvent(hub, b, wbPointer(1, 2, true)), protocol.CodeWBPointerDisabled)
	rlQuiet(t, cs, marks)

	e.rlSubmit(hub, a, wbAction(protocol.WbAction{Action: protocol.WbActionParticipantNames, Enabled: wbTrue()}))
	marks = rlMark(cs...)
	if out := e.rlEvent(hub, b, wbPointer(10.5, -20, true)); out.Err != nil {
		t.Fatalf("pointer: %+v", out.Err)
	}
	for _, o := range []*jtClient{a, c} {
		fr := wbEnvs(t, o, marks[map[*jtClient]int{a: 0, c: 2}[o]])
		if len(fr) != 1 || fr[0].Type != "wb.pointer" || fr[0].SenderID != string(b.pid) || fr[0].ID == "" {
			t.Fatalf("%s received %v", o.join.DisplayName, jtTypes(t, o.conn))
		}
		if p := jtDecode[protocol.WbPointer](t, fr[0].Payload); p != (protocol.WbPointer{X: 10.5, Y: -20, Active: true}) {
			t.Fatalf("pointer = %+v", p)
		}
	}
	rlQuiet(t, []*jtClient{b}, []int{marks[1]}) // the sender does not get its own pointer
	for _, f := range c.conn.Frames()[marks[2]:] {
		if !f.Droppable {
			t.Fatal("a pointer must be droppable under back-pressure")
		}
	}

	// 25 ms on the hub clock between two active pointers of a member: the excess is dropped silently
	marks = rlMark(cs...)
	if out := e.rlEvent(hub, b, wbPointer(1, 1, true)); out.Err != nil {
		t.Fatalf("dropped pointer must not fail: %+v", out.Err)
	}
	rlQuiet(t, cs, marks)
	e.h.Clock.Advance(24 * time.Millisecond)
	e.rlEvent(hub, b, wbPointer(2, 2, true))
	rlQuiet(t, cs, marks)
	e.h.Clock.Advance(time.Millisecond)
	e.rlEvent(hub, b, wbPointer(3, 3, true))
	if got := wbTypes(t, c, marks[2]); len(got) != 1 {
		t.Fatalf("carol received %v after the gap", got)
	}
	// another member is not throttled by it, and the pointer being hidden (active=false) always passes
	e.rlEvent(hub, c, wbPointer(4, 4, true))
	e.rlEvent(hub, b, wbPointer(0, 0, false))
	if got := wbTypes(t, a, marks[0]); len(got) != 3 {
		t.Fatalf("alice received %v", got)
	}
}

// Undo and redo are the room's own history: one version per step, the inverse delivered as an ordinary
// upsert or remove, and a new mutation drops the redo.
func TestWhiteboardUndoRedoWalksTheRoomHistory(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-wb")
	cs := e.rlRoom(hub, "Alice", "Bob")
	a, b := cs[0], cs[1]
	e.rlSubmit(hub, b, wbUpsert("o1", wbRect("one")))  // v1 by Bob
	e.rlSubmit(hub, a, wbUpsert("o2", wbRect("two")))  // v2
	e.rlSubmit(hub, a, wbUpsert("o1", wbRect("one'"))) // v3: replaces Bob's content
	e.rlSubmit(hub, a, wbRemove("o2"))                 // v4

	step := func(k protocol.WbActionKind, wantVersion uint64) []protocol.Envelope {
		t.Helper()
		m := rlMark(b)[0]
		if v := wbVersion(t, e.rlSubmit(hub, a, wbDo(k))); v != wantVersion {
			t.Fatalf("%s: version %d, want %d", k, v, wantVersion)
		}
		return wbEnvs(t, b, m)
	}
	// undo the removal of o2: the toast, then the object back, at the new version, by its first author
	fr := step(protocol.WbActionUndo, 5)
	if len(fr) != 2 || fr[0].Type != "wb.action" || fr[1].Type != "wb.object.upsert" {
		t.Fatalf("frames = %v", wbTypes(t, b, len(jtFrames(t, b.conn))-len(fr)))
	}
	if act := jtDecode[protocol.WbAction](t, fr[0].Payload); act.Action != protocol.WbActionUndo || act.Version != 0 {
		t.Fatalf("toast = %+v", act)
	}
	if up := jtDecode[protocol.WbObjectUpserted](t, fr[1].Payload); up.ObjectID != "o2" || up.Version != 5 || up.AuthorID != string(a.pid) || !strings.Contains(string(up.Object), "two") {
		t.Fatalf("restored = %+v", up)
	}
	// undo the replacement of o1: the previous content comes back with its own author (Bob)
	fr = step(protocol.WbActionUndo, 6)
	if up := jtDecode[protocol.WbObjectUpserted](t, fr[1].Payload); up.ObjectID != "o1" || up.Version != 6 || up.AuthorID != string(b.pid) || !strings.Contains(string(up.Object), `"one"`) {
		t.Fatalf("restored o1 = %+v", up)
	}
	// undo the creation of o2: it is removed
	fr = step(protocol.WbActionUndo, 7)
	if fr[1].Type != "wb.object.remove" || jtDecode[protocol.WbObjectRemoved](t, fr[1].Payload) != (protocol.WbObjectRemoved{ObjectID: "o2", Version: 7}) {
		t.Fatalf("frames = %s %s", fr[1].Type, fr[1].Payload)
	}
	// redo goes forward again
	fr = step(protocol.WbActionRedo, 8)
	if fr[0].Type != "wb.action" || jtDecode[protocol.WbAction](t, fr[0].Payload).Action != protocol.WbActionRedo || fr[1].Type != "wb.object.upsert" || jtDecode[protocol.WbObjectUpserted](t, fr[1].Payload).ObjectID != "o2" {
		t.Fatalf("redo = %s %s", fr[0].Payload, fr[1].Payload)
	}
	if st := wbStats(t, hub); st.Undo != 2 || st.Redo != 2 {
		t.Fatalf("stats = %+v", st)
	}
	// a new mutation drops the redo history; with nothing to redo or undo the answer is the current version
	e.rlSubmit(hub, b, wbUpsert("o9", wbRect("new"))) // v9
	m := rlMark(a, b)
	if v := wbVersion(t, e.rlSubmit(hub, a, wbDo(protocol.WbActionRedo))); v != 9 {
		t.Fatalf("redo with nothing to redo moved the version to %d", v)
	}
	rlQuiet(t, []*jtClient{b}, m[1:])
	if st := wbStats(t, hub); st.Redo != 0 {
		t.Fatalf("redo = %d after a new mutation", st.Redo)
	}
	// the board is what the history says
	mk := rlMark(b)[0]
	e.wbAsk(hub, b)
	var ids []string
	for _, o := range wbParts(t, b, mk)[0].Objects {
		ids = append(ids, o.ObjectID)
	}
	if strings.Join(ids, ",") != "o1,o2,o9" {
		t.Fatalf("board = %v", ids)
	}
}

// A clear is ONE mutation of the history; its undo restores the whole board as one new version, delivered as a
// snapshot (one push per object would not fit the queues), and its redo clears again.
func TestWhiteboardUndoAfterClearRestoresTheBoardWithOneSnapshot(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-wb")
	cs := e.rlRoom(hub, "Alice", "Bob")
	a, b := cs[0], cs[1]
	for _, id := range []string{"o1", "o2", "o3"} {
		e.rlSubmit(hub, b, wbUpsert(id, wbRect(id)))
	}
	m := rlMark(b)[0]
	if v := wbVersion(t, e.rlSubmit(hub, a, wbDo(protocol.WbActionClear))); v != 4 {
		t.Fatalf("clear version = %d", v)
	}
	fr := wbEnvs(t, b, m)
	if len(fr) != 1 || fr[0].Type != "wb.action" {
		t.Fatalf("frames = %v", wbTypes(t, b, m))
	}
	if act := jtDecode[protocol.WbAction](t, fr[0].Payload); act.Action != protocol.WbActionClear || act.Version != 4 {
		t.Fatalf("clear = %+v", act)
	}
	if st := wbStats(t, hub); st.Objects != 0 || st.Saved || st.Undo != 4 {
		t.Fatalf("stats = %+v", st)
	}
	wbFail2 := e.rlSubmit(hub, a, wbDo(protocol.WbActionClear)) // clearing an empty board is not a mutation
	if v := wbVersion(t, wbFail2); v != 4 {
		t.Fatalf("clear of an empty board moved the version to %d", v)
	}
	if st := wbStats(t, hub); st.Undo != 4 {
		t.Fatalf("undo depth = %d: an empty clear must not be recorded", st.Undo)
	}

	ma, mb := rlMark(a)[0], rlMark(b)[0]
	if v := wbVersion(t, e.rlSubmit(hub, a, wbDo(protocol.WbActionUndo))); v != 5 {
		t.Fatalf("undo version = %d", v)
	}
	for _, c := range []struct {
		cl *jtClient
		at int
	}{{a, ma}, {b, mb}} {
		types := wbTypes(t, c.cl, c.at)
		if c.cl == a {
			types = types[:len(types)-1] // the ack
		}
		if strings.Join(types, " ") != "wb.action wb.snapshot" {
			t.Fatalf("%s received %v", c.cl.join.DisplayName, types)
		}
		parts := wbParts(t, c.cl, c.at)
		if len(parts) != 1 || parts[0].Version != 5 || len(parts[0].Objects) != 3 || parts[0].Objects[0].ObjectID != "o1" || parts[0].Objects[0].Version != 5 || parts[0].Objects[0].AuthorID != string(b.pid) {
			t.Fatalf("snapshot = %+v", parts)
		}
	}
	if st := wbStats(t, hub); st.Objects != 3 || !st.Saved {
		t.Fatalf("stats = %+v", st)
	}
	mb = rlMark(b)[0]
	if v := wbVersion(t, e.rlSubmit(hub, a, wbDo(protocol.WbActionRedo))); v != 6 {
		t.Fatalf("redo version = %d", v)
	}
	fr = wbEnvs(t, b, mb)
	if len(fr) != 2 || jtDecode[protocol.WbAction](t, fr[0].Payload).Action != protocol.WbActionRedo || jtDecode[protocol.WbAction](t, fr[1].Payload) != (protocol.WbAction{Action: protocol.WbActionClear, Version: 6}) {
		t.Fatalf("redo frames = %v", wbTypes(t, b, mb))
	}
}

func TestWhiteboardHistoryKeepsTheLastHundredMutations(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-wb")
	a := e.rlRoom(hub, "Alice")[0]
	max, _, _, _ := room.WbQuotaConstants()
	for i := range max + 5 {
		e.rlSubmit(hub, a, wbUpsert(fmt.Sprintf("o%d", i), wbRect("x")))
	}
	if st := wbStats(t, hub); st.Undo != max || st.Objects != max+5 {
		t.Fatalf("stats = %+v", st)
	}
	for range max {
		e.rlSubmit(hub, a, wbDo(protocol.WbActionUndo))
	}
	if st := wbStats(t, hub); st.Objects != 5 || st.Undo != 0 || st.Redo != max {
		t.Fatalf("stats = %+v: the five oldest creations are beyond the history", st)
	}
}

// The bytes the history keeps alive are bounded too: the oldest entries go first, the newest is kept.
func TestWhiteboardHistoryBytesAreBounded(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-wb")
	a := e.rlRoom(hub, "Alice")[0]
	for i := range 36 { // 36 replacements of one 512 KiB object: 18 MiB of history if nothing were dropped
		if out := e.rlSubmit(hub, a, wbUpsert("o", wbObjectOf(protocol.WbObjectMaxBytes))); out.Err != nil {
			t.Fatalf("upsert %d: %+v", i, out.Err)
		}
	}
	st := wbStats(t, hub)
	if st.HistBytes > protocol.WbRoomMaxBytes+2*protocol.WbObjectMaxBytes || st.Undo >= 36 || st.Undo < 2 {
		t.Fatalf("stats = %+v", st)
	}
}

// ---- the rebuild seed ----

// The seed of a rebuild holds the very board, not a copy of its bytes: republishing the members' snapshot (which
// every membership change does) with a 16 MiB board costs next to nothing.
func TestWhiteboardRebuildSeedSharesTheBoardAndCopiesNoBytes(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-wb")
	a := e.rlRoom(hub, "Alice")[0]
	run(t, hub, func(h room.HubAccess) { h.WbSeed(32, 512<<10, a.pid) }) // 16 MiB
	var shared bool
	var allocated uint64
	run(t, hub, func(h room.HubAccess) {
		var before, after runtime.MemStats
		runtime.ReadMemStats(&before)
		for range 200 {
			h.PublishMembers()
		}
		runtime.ReadMemStats(&after)
		allocated = after.TotalAlloc - before.TotalAlloc
		shared = h.WbSeedIsTheBoard()
	})
	if !shared {
		t.Fatal("the seed does not hold the board of the hub")
	}
	if allocated > 4<<20 {
		t.Fatalf("200 publications allocated %d bytes with a 16 MiB board: the seed copies it", allocated)
	}
}

func TestWhiteboardSurvivesTheRebuildOfTheHub(t *testing.T) {
	e := newJT(t, room.Config{PanicLimit: 1})
	old := e.hub("room-wb")
	cs := e.rlRoom(old, "Alice", "Bob")
	a, b := cs[0], cs[1]
	e.rlSubmit(old, a, wbUpsert("o1", wbRect("one")))
	e.rlSubmit(old, b, wbUpsert("o2", wbRect("two")))
	e.rlSubmit(old, a, wbAction(protocol.WbAction{Action: protocol.WbActionBgColor, Color: "#112233"}))
	e.rlSubmit(old, a, wbDo(protocol.WbActionLock))
	marks := rlMark(cs...)
	panicOnce(t, old)
	waitDone(t, old)
	cur := mustGet(t, e.h, "room-wb")
	roomtest.Sync(t, cur)
	if e.h.Metrics.Rebuilds.Load() != 1 {
		t.Fatalf("rebuilds = %d", e.h.Metrics.Rebuilds.Load())
	}
	for i, c := range cs {
		types := wbTypes(t, c, marks[i])
		if strings.Join(types, " ") != "room.joined wb.snapshot" {
			t.Fatalf("%s after the rebuild: %v", c.join.DisplayName, types)
		}
		j := jtDecode[protocol.RoomJoined](t, wbEnvs(t, c, marks[i])[0].Payload)
		if want := (protocol.WbMeta{Version: 3, ObjectCount: 2, BgColor: "#112233", Locked: true}); j.Wb != want {
			t.Fatalf("meta = %+v, want %+v", j.Wb, want)
		}
		if p := wbParts(t, c, marks[i]); len(p) != 1 || len(p[0].Objects) != 2 {
			t.Fatalf("snapshot = %+v", p)
		}
	}
	// the successor keeps working on the same board: versions go on, the history and the lock are intact
	wbFail(t, e.rlSubmit(cur, b, wbUpsert("o3", wbRect("x"))), protocol.CodeWBLocked)
	if v := wbVersion(t, e.rlSubmit(cur, a, wbUpsert("o3", wbRect("x")))); v != 4 {
		t.Fatalf("version after the rebuild = %d", v)
	}
	if v := wbVersion(t, e.rlSubmit(cur, a, wbDo(protocol.WbActionUndo))); v != 5 {
		t.Fatalf("undo after the rebuild = %d", v)
	}
	if st := wbStats(t, cur); st.Objects != 2 || st.Streams != 0 {
		t.Fatalf("stats = %+v", st)
	}
}

// A command that panicked in the middle of a mutation leaves the board half changed: the next command repairs
// what is derived from the objects (totals, version floor, order) and drops the history.
func TestWhiteboardRepairsABoardLeftHalfMutatedByAPanic(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-wb")
	a := e.rlRoom(hub, "Alice")[0]
	e.rlSubmit(hub, a, wbUpsert("o1", wbRect("one")))
	e.rlSubmit(hub, a, wbUpsert("o2", wbRect("two")))
	cmd, reply := room.ExecCmd(func(h room.HubAccess) { h.WbPoison() })
	if err := hub.Submit(bg(), cmd); err != nil {
		t.Fatal(err)
	}
	if rep, err := room.Await(bg(), hub, reply); err != nil || rep.Err == nil {
		t.Fatalf("the poisoned command must fail: %+v %v", rep, err)
	}
	if v := wbVersion(t, e.rlSubmit(hub, a, wbUpsert("o3", wbRect("three")))); v != 3 {
		t.Fatalf("version after the repair = %d, want 3 (never below an object's)", v)
	}
	st := wbStats(t, hub)
	if st.Objects != 3 || st.Bytes <= 0 || st.Undo != 1 || st.Redo != 0 {
		t.Fatalf("stats = %+v", st)
	}
}

// A room with a non-empty board is not new when somebody joins it empty (hasSaved): the first joiner is not made
// host. Once the board is empty again the room is new again.
func TestWhiteboardKeepsTheRoomFromBeingNewWhileItHoldsObjects(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-wb")
	a := e.client("Alice")
	e.mustJoin(hub, a)
	e.rlSubmit(hub, a, wbUpsert("o1", wbRect("x")))
	if o := e.leave(hub, a, protocol.LeaveLeft); o != nil {
		t.Fatalf("leave: %+v", o)
	}
	b := e.client("Bob")
	if j := e.mustJoin(hub, b); j.Self.Role != protocol.RoleGuest || j.Room.HostID != "" {
		t.Fatalf("joiner of a room that holds a board: role %s host %q, want a guest and no host", j.Self.Role, j.Room.HostID)
	}
	if got := jtOfType(t, b.conn, "wb.snapshot"); len(got) != 1 {
		t.Fatalf("snapshots = %d", len(got))
	}
	e.rlSubmit(hub, b, wbRemove("o1"))
	e.leave(hub, b, protocol.LeaveLeft)
	c := e.client("Carol")
	if j := e.mustJoin(hub, c); j.Self.Role != protocol.RoleHost {
		t.Fatalf("joiner of an empty room: role %s, want host", j.Self.Role)
	}
}

// ---- cost ----

// Composing a snapshot is one allocation per part, whatever the number of objects: the cost on the hub is a
// concatenation, not an encoding per object (02 section 5.10, costo sull'hub).
func TestWhiteboardSnapshotComposeAllocationsDoNotGrowWithObjects(t *testing.T) {
	measure := func(n, size int) (allocs float64, parts, total, largest int) {
		e := newJT(t, room.Config{})
		hub := e.hub("room-wb")
		a := e.rlRoom(hub, "Alice")[0]
		run(t, hub, func(h room.HubAccess) {
			h.WbSeed(n, size, a.pid)
			allocs = testing.AllocsPerRun(5, func() { parts, total, largest = h.WbCompose() })
		})
		return
	}
	// AllocsPerRun counts every allocation of the process: a goroutine of the runtime or of the race detector can add a few
	// to one run, so each side keeps the lowest of three measurements (the property is about the hub's own allocations)
	lowest := func(n, size int) (allocs float64, parts, total, largest int) {
		allocs = -1
		for range 3 {
			a, p, tt, l := measure(n, size)
			if allocs < 0 || a < allocs {
				allocs, parts, total, largest = a, p, tt, l
			}
		}
		return
	}
	few, partsFew, _, _ := lowest(40, 100<<10)       // 4 MB in 40 objects
	many, partsMany, tot, big := lowest(4000, 1<<10) // the same bytes in 4000 objects
	if big > protocol.OutboundEnvelopeMaxBytes {
		t.Fatalf("a part of %d bytes", big)
	}
	if partsFew < 4 || partsMany < 4 {
		t.Fatalf("parts = %d, %d", partsFew, partsMany)
	}
	if budget := few + 4*float64(partsMany); many > budget || many > 20*float64(partsMany)+32 {
		t.Fatalf("allocations: %.0f for 40 objects, %.0f for 4000 (%d parts, %d bytes)", few, many, partsMany, tot)
	}
}

// BenchmarkWhiteboardSnapshotCompose measures what the hub spends to compose every part of a snapshot of the
// largest board (16 MiB), as 32 objects of 512 KiB and as 5000 small ones.
func BenchmarkWhiteboardSnapshotCompose(b *testing.B) {
	for _, c := range []struct {
		name    string
		n, size int
	}{{"32x512KiB", 32, 512 << 10}, {"5000x3KiB", 5000, 3 << 10}} {
		b.Run(c.name, func(b *testing.B) {
			h := roomtest.NewHarness(b, room.Config{})
			hub := newHub(b, h, "bench")
			addPeer(b, hub, "p", "s")
			run(b, hub, func(a room.HubAccess) {
				a.WbSeed(c.n, c.size, "p")
				b.ReportAllocs()
				b.ResetTimer()
				var total int
				for range b.N {
					_, total, _ = a.WbCompose()
				}
				b.SetBytes(int64(total))
			})
		})
	}
}
