package room_test

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// Tests of the metadata of the file transfers (P2-T22, files.go). Helpers carry the fm prefix.

func fmID(n int) string { return strings.Repeat("0", 31) + string(rune('a'+n)) } // 32 hex characters

func fmPlain(name string) json.RawMessage {
	b, _ := json.Marshal(protocol.FileMeta{Name: name, Size: 1234, Mime: "application/pdf"})
	return b
}

func fmMeta(id string, target room.PeerID, meta json.RawMessage) func(room.MemberCmd) room.Command {
	return func(b room.MemberCmd) room.Command {
		return room.FileMetaCmd{MemberCmd: b, Target: target, Meta: protocol.FileMetaMsg{TransferID: id, Meta: meta}}
	}
}

func (e *jtEnv) fmSend(hub room.RoomHub, from *jtClient, id string, target room.PeerID) rlOut {
	e.t.Helper()
	return e.t22Request(hub, from, fmMeta(id, target, fmPlain("report.pdf")))
}

func (e *jtEnv) fmAbort(hub room.RoomHub, from *jtClient, id string) rlOut {
	e.t.Helper()
	return e.t22Event(hub, from, func(b room.MemberCmd) room.Command {
		return room.FileAbortCmd{MemberCmd: b, Abort: protocol.FileAbort{TransferID: id}}
	})
}

func (e *jtEnv) fmReceiveAbort(hub room.RoomHub, from, to *jtClient, id string) rlOut {
	e.t.Helper()
	return e.t22Event(hub, from, func(b room.MemberCmd) room.Command {
		return room.FileReceiveAbortCmd{MemberCmd: b, Target: to.pid, Abort: protocol.FileReceiveAbort{TransferID: id}}
	})
}

func fmDelivered(t testing.TB, o rlOut) int {
	t.Helper()
	ack := t22OK(t, o)
	var res protocol.FileMetaResult
	if err := json.Unmarshal(ack.Result, &res); err != nil {
		t.Fatalf("ack.result = %s: %v", ack.Result, err)
	}
	return res.Delivered
}

func fmRecords(t testing.TB, hub room.RoomHub) (n int) {
	run(t, hub, func(h room.HubAccess) { n = h.FileRecords() })
	return n
}

// Without a target the meta goes to every other member and the ack says how many.
func TestFileMetaBroadcastReachesTheOthersAndAcksDelivered(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.t22Room(hub, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	m := rlMark(a, b, c)
	o := e.fmSend(hub, a, fmID(1), "")
	if n := fmDelivered(t, o); n != 2 {
		t.Fatalf("delivered = %d, want 2", n)
	}
	for i, cl := range []*jtClient{b, c} {
		env := t22One(t, cl, m[i+1], "file.meta")
		got := jtDecode[protocol.FileMetaMsg](t, env.Payload)
		if env.SenderID != string(a.pid) || env.ID != o.ID || env.TargetPeerID != "" || got.TransferID != fmID(1) || string(got.Meta) != string(fmPlain("report.pdf")) {
			t.Fatalf("%s copy = %+v %s", cl.join.DisplayName, env, env.Payload)
		}
	}
	if got := rlSince(t, a, m[0]); len(got) != 1 || got[0].AckOf != o.ID {
		t.Fatalf("the sender got %v, want its ack only", jtTypes(t, a.conn)[m[0]:])
	}
	// alone in the room: delivered 0, still a success
	lone := newJT(t, room.Config{})
	lh := lone.hub("room-a")
	if n := fmDelivered(t, lone.fmSend(lh, lone.t22Join(lh, "Zed", false), fmID(1), "")); n != 0 {
		t.Fatalf("delivered = %d, want 0", n)
	}
}

// A private meta goes to its target only, with the target in the copy; self and unknown targets are refused.
func TestFileMetaPrivateGoesToTheTargetOnly(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.t22Room(hub, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	m := rlMark(a, b, c)
	if n := fmDelivered(t, e.fmSend(hub, a, fmID(1), b.pid)); n != 1 {
		t.Fatalf("delivered = %d, want 1", n)
	}
	env := t22One(t, b, m[1], "file.meta")
	if env.TargetPeerID != string(b.pid) || env.SenderID != string(a.pid) {
		t.Fatalf("copy = %+v", env)
	}
	rlQuiet(t, []*jtClient{c}, []int{m[2]})
	t22Want(t, e.fmSend(hub, a, fmID(2), a.pid), protocol.CodePeerSelfTarget)
	if err := e.leave(hub, c, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	t22Want(t, e.fmSend(hub, a, fmID(3), c.pid), protocol.CodePeerNotFound)
	if n := fmRecords(t, hub); n != 1 {
		t.Fatalf("records = %d: a refused meta left a record", n)
	}
}

// A sealed meta is relayed byte for byte; the hub never opens it, and no log line carries a file name.
func TestFileMetaSealedIsRelayedVerbatimAndNamesAreNotLogged(t *testing.T) {
	var logs rlBuf
	e := newJT(t, room.Config{}, t22Logs(&logs))
	hub := e.hub("room-a")
	cs := e.t22Room(hub, "Alice", "Bob")
	a, b := cs[0], cs[1]
	sealed := t22Sealed("c2VhbGVk")
	m := rlMark(b)
	t22OK(t, e.t22Request(hub, a, fmMeta(fmID(1), "", sealed)))
	env := t22One(t, b, m[0], "file.meta")
	if got := jtDecode[protocol.FileMetaMsg](t, env.Payload); string(got.Meta) != string(sealed) {
		t.Fatalf("meta = %s", got.Meta)
	}
	const name = "quarterly-secret-figures.xlsx"
	t22OK(t, e.t22Request(hub, a, fmMeta(fmID(2), "", fmPlain(name))))
	t22Done(t, e.fmReceiveAbort(hub, b, a, fmID(2)))
	t22Done(t, e.fmAbort(hub, a, fmID(2)))
	t22Want(t, e.fmSend(hub, a, fmID(3), a.pid), protocol.CodePeerSelfTarget)
	if strings.Contains(logs.String(), "secret-figures") || strings.Contains(logs.String(), ".xlsx") {
		t.Fatalf("a file name was logged: %s", logs.String())
	}
}

// file.abort reaches the SAME recipients as the meta: a member who joined after it is not told, a private transfer
// names its target, and the record ends with the abort.
func TestFileMetaAbortReachesTheSameRecipients(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.t22Room(hub, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	fmDelivered(t, e.fmSend(hub, a, fmID(1), ""))
	fmDelivered(t, e.fmSend(hub, a, fmID(2), b.pid))
	d := e.t22Join(hub, "Dave", false) // joined after the metas

	m := rlMark(a, b, c, d)
	o := e.fmAbort(hub, a, fmID(1))
	t22Done(t, o)
	for i, cl := range []*jtClient{b, c} {
		env := t22One(t, cl, m[i+1], "file.abort")
		if env.SenderID != string(a.pid) || env.ID != o.ID || env.TargetPeerID != "" || jtDecode[protocol.FileAbort](t, env.Payload).TransferID != fmID(1) {
			t.Fatalf("%s copy = %+v", cl.join.DisplayName, env)
		}
	}
	rlQuiet(t, []*jtClient{a, d}, []int{m[0], m[3]})
	if n := fmRecords(t, hub); n != 1 {
		t.Fatalf("records = %d, want 1 (the private transfer)", n)
	}
	t22Done(t, e.fmAbort(hub, a, fmID(1))) // the record is gone: nothing is delivered twice
	rlQuiet(t, []*jtClient{b, c}, []int{m[1] + 1, m[2] + 1})

	m = rlMark(a, b, c, d)
	t22Done(t, e.fmAbort(hub, a, fmID(2)))
	env := t22One(t, b, m[1], "file.abort")
	if env.TargetPeerID != string(b.pid) {
		t.Fatalf("private abort copy = %+v", env)
	}
	rlQuiet(t, []*jtClient{c, d}, []int{m[2], m[3]})
	if n := fmRecords(t, hub); n != 0 {
		t.Fatalf("records = %d", n)
	}
}

// An abort for a transfer the hub has no record of delivers nothing and is not an error; only the sender of a
// transfer can abort it; a recipient that has left is skipped.
func TestFileMetaAbortOfAnUnknownTransferDeliversNothing(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.t22Room(hub, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	t22Done(t, e.fmAbort(hub, a, fmID(1))) // never announced
	fmDelivered(t, e.fmSend(hub, a, fmID(2), ""))
	m := rlMark(a, b, c)
	t22Done(t, e.fmAbort(hub, b, fmID(2))) // Bob is not its sender
	rlQuiet(t, cs, m)
	if err := e.leave(hub, c, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	m = rlMark(a, b)
	t22Done(t, e.fmAbort(hub, a, fmID(2)))
	t22One(t, b, m[1], "file.abort")
}

func (e *jtEnv) fmAbortTo(hub room.RoomHub, from *jtClient, id string, target room.PeerID) rlOut {
	e.t.Helper()
	return e.t22Event(hub, from, func(b room.MemberCmd) room.Command {
		return room.FileAbortCmd{MemberCmd: b, Target: target, Abort: protocol.FileAbort{TransferID: id}}
	})
}

// With a record the record decides: a targetPeerId that names somebody else is not trusted.
func TestFileMetaAbortWithARecordIgnoresATargetOfTheClient(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.t22Room(hub, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	fmDelivered(t, e.fmSend(hub, a, fmID(1), b.pid))
	m := rlMark(b, c)
	t22Done(t, e.fmAbortTo(hub, a, fmID(1), c.pid))
	t22One(t, b, m[0], "file.abort")
	rlQuiet(t, []*jtClient{c}, []int{m[1]})
}

// Without a record (the offer went by DataChannel only) the fallback abort reaches the member the sender names, alone,
// with the target in the copy; self and non-members are refused like any targeted relay; without a target nobody is told.
func TestFileMetaAbortWithoutARecordReachesTheNamedTarget(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.t22Room(hub, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	m := rlMark(a, b, c)
	o := e.fmAbortTo(hub, a, fmID(1), b.pid)
	t22Done(t, o)
	env := t22One(t, b, m[1], "file.abort")
	if env.SenderID != string(a.pid) || env.TargetPeerID != string(b.pid) || env.ID != o.ID || jtDecode[protocol.FileAbort](t, env.Payload).TransferID != fmID(1) {
		t.Fatalf("copy = %+v", env)
	}
	rlQuiet(t, []*jtClient{a, c}, []int{m[0], m[2]})
	if n := fmRecords(t, hub); n != 0 {
		t.Fatalf("records = %d: an abort created a record", n)
	}

	t22Want(t, e.fmAbortTo(hub, a, fmID(1), a.pid), protocol.CodePeerSelfTarget)
	if err := e.leave(hub, c, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	t22Want(t, e.fmAbortTo(hub, a, fmID(1), c.pid), protocol.CodePeerNotFound)

	m = rlMark(a, b)
	t22Done(t, e.fmAbortTo(hub, a, fmID(1), "")) // nobody to tell
	rlQuiet(t, []*jtClient{a, b}, m)
}

// The record does not survive a rebuild of the hub: the fallback abort with a target still reaches its target.
func TestFileMetaAbortAfterARebuildStillReachesTheTarget(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.t22Room(hub, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	fmDelivered(t, e.fmSend(hub, a, fmID(1), ""))
	cur := e.t22Rebuild(hub, "room-a")
	if n := fmRecords(t, cur); n != 0 {
		t.Fatalf("records after the rebuild = %d", n)
	}
	m := rlMark(a, b, c)
	t22Done(t, e.fmAbort(cur, a, fmID(1))) // no record, no target: nobody to tell
	rlQuiet(t, cs, m)
	t22Done(t, e.fmAbortTo(cur, a, fmID(1), c.pid))
	t22One(t, c, m[2], "file.abort")
	rlQuiet(t, []*jtClient{b}, []int{m[1]})
}

// file.receive_abort goes to the sender only. The target is required; when the hub knows the transfer the
// canceller must be one of its recipients; without a record it is relayed all the same.
func TestFileMetaReceiveAbortGoesToTheSenderOnly(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.t22Room(hub, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	fmDelivered(t, e.fmSend(hub, a, fmID(1), b.pid)) // private to Bob

	m := rlMark(a, b, c)
	o := e.fmReceiveAbort(hub, b, a, fmID(1))
	t22Done(t, o)
	env := t22One(t, a, m[0], "file.receive_abort")
	if env.SenderID != string(b.pid) || env.TargetPeerID != string(a.pid) || env.ID != o.ID || jtDecode[protocol.FileReceiveAbort](t, env.Payload).TransferID != fmID(1) {
		t.Fatalf("copy = %+v", env)
	}
	rlQuiet(t, []*jtClient{b, c}, []int{m[1], m[2]})

	// Carol was never told of that transfer
	t22Want(t, e.fmReceiveAbort(hub, c, a, fmID(1)), protocol.CodeAuthForbidden)
	rlQuiet(t, []*jtClient{a}, []int{m[0] + 1})

	// no record (the offer went by DataChannel only): relayed
	m = rlMark(a)
	t22Done(t, e.fmReceiveAbort(hub, c, a, fmID(9)))
	t22One(t, a, m[0], "file.receive_abort")

	// the target is required, a member, and not the sender
	t22Want(t, e.t22Event(hub, b, func(base room.MemberCmd) room.Command {
		return room.FileReceiveAbortCmd{MemberCmd: base, Abort: protocol.FileReceiveAbort{TransferID: fmID(1)}}
	}), protocol.CodePeerNotFound)
	t22Want(t, e.fmReceiveAbort(hub, b, b, fmID(1)), protocol.CodePeerSelfTarget)
}

// A second meta of the same transfer (to a member who joined later) adds its recipients to the record.
func TestFileMetaRepeatedMetaMergesRecipients(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.t22Room(hub, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	fmDelivered(t, e.fmSend(hub, a, fmID(1), b.pid))
	fmDelivered(t, e.fmSend(hub, a, fmID(1), c.pid))
	if n := fmRecords(t, hub); n != 1 {
		t.Fatalf("records = %d, want 1", n)
	}
	m := rlMark(b, c)
	t22Done(t, e.fmAbort(hub, a, fmID(1)))
	t22One(t, b, m[0], "file.abort")
	t22One(t, c, m[1], "file.abort")
}

// The records are bounded: the oldest of the sender, then of the room, make room for the new one, which is delivered
// all the same.
func TestFileMetaRecordsAreBounded(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.t22Room(hub, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	run(t, hub, func(h room.HubAccess) { h.SetFileBounds(4, 2) })
	for i := 1; i <= 3; i++ {
		if n := fmDelivered(t, e.fmSend(hub, a, fmID(i), "")); n != 2 {
			t.Fatalf("transfer %d delivered to %d", i, n)
		}
	}
	if n := fmRecords(t, hub); n != 2 {
		t.Fatalf("records = %d, want 2 (per sender)", n)
	}
	m := rlMark(b)
	t22Done(t, e.fmAbort(hub, a, fmID(1))) // evicted
	rlQuiet(t, []*jtClient{b}, m)
	t22Done(t, e.fmAbort(hub, a, fmID(3)))
	t22One(t, b, m[0], "file.abort")

	// room bound: 4 records over two senders, the fifth evicts the oldest of the room
	for i := 4; i <= 5; i++ {
		fmDelivered(t, e.fmSend(hub, a, fmID(i), ""))
	}
	fmDelivered(t, e.fmSend(hub, b, fmID(6), ""))
	fmDelivered(t, e.fmSend(hub, b, fmID(7), ""))
	if n := fmRecords(t, hub); n != 4 {
		t.Fatalf("records = %d, want 4 (per room)", n)
	}
	fmDelivered(t, e.fmSend(hub, c, fmID(8), ""))
	if n := fmRecords(t, hub); n != 4 {
		t.Fatalf("records = %d, want 4 after the eviction", n)
	}
	m = rlMark(b)
	t22Done(t, e.fmAbort(hub, a, fmID(4))) // the oldest of the room was evicted
	rlQuiet(t, []*jtClient{b}, m)
}

// A record expires after 6 hours, checked when a file command touches the records, and ends with its sender.
func TestFileMetaRecordsExpireAndEndWithTheirSender(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.t22Room(hub, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	fmDelivered(t, e.fmSend(hub, a, fmID(1), ""))
	e.h.Clock.Advance(room.FileTTL - time.Second)
	m := rlMark(b)
	fmDelivered(t, e.fmSend(hub, a, fmID(2), "")) // keeps the old record: still live
	t22One(t, b, m[0], "file.meta")
	if n := fmRecords(t, hub); n != 2 {
		t.Fatalf("records = %d, want 2", n)
	}
	e.h.Clock.Advance(time.Second)
	m = rlMark(b)
	t22Done(t, e.fmAbort(hub, a, fmID(1))) // expired
	rlQuiet(t, []*jtClient{b}, m)
	if n := fmRecords(t, hub); n != 1 {
		t.Fatalf("records = %d, want 1", n)
	}
	fmDelivered(t, e.fmSend(hub, c, fmID(3), ""))
	if err := e.leave(hub, a, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	if n := fmRecords(t, hub); n != 1 {
		t.Fatalf("records = %d, want 1 (the sender of the other left)", n)
	}
}
