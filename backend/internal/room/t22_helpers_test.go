package room_test

import (
	"encoding/json"
	"log/slog"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// Helpers of the tests of the relays with server rules (P2-T22: captions, files, player, geo). Names carry the t22 prefix.

// t22Join joins a client; a presenter has the presenter mark of a verified identity. The first joiner of a fresh
// room is its host either way.
func (e *jtEnv) t22Join(hub room.RoomHub, name string, presenter bool) *jtClient {
	e.t.Helper()
	c := e.client(name)
	if presenter {
		c.ident = jtPresenterIdentity("sub-" + name)
	}
	e.mustJoin(hub, c)
	return c
}

// t22Room joins a host (presenter-level) and then guests.
func (e *jtEnv) t22Room(hub room.RoomHub, host string, guests ...string) []*jtClient {
	e.t.Helper()
	out := []*jtClient{e.t22Join(hub, host, false)}
	for _, g := range guests {
		out = append(out, e.t22Join(hub, g, false))
	}
	return out
}

// t22Request runs a member command as a request and an event as an event.
func (e *jtEnv) t22Request(hub room.RoomHub, c *jtClient, build func(room.MemberCmd) room.Command) rlOut {
	e.t.Helper()
	return e.rlSubmit(hub, c, build)
}

func (e *jtEnv) t22Event(hub room.RoomHub, c *jtClient, build func(room.MemberCmd) room.Command) rlOut {
	e.t.Helper()
	return e.rlEvent(hub, c, build)
}

// t22OK requires a successful request with ack{ok:true} and returns the ack.
func t22OK(t testing.TB, o rlOut) protocol.Ack {
	t.Helper()
	if o.Err != nil || o.Res.Type != "ack" {
		t.Fatalf("not acknowledged: type=%q err=%+v", o.Res.Type, o.Err)
	}
	var ack protocol.Ack
	if err := json.Unmarshal(jtEnvelope(t, o.Res.Frame).Payload, &ack); err != nil || !ack.OK {
		t.Fatalf("ack = %+v err=%v", ack, err)
	}
	return ack
}

// t22Done requires an event that completed without a failure.
func t22Done(t testing.TB, o rlOut) {
	t.Helper()
	if o.Err != nil || o.Res.Frame != nil {
		t.Fatalf("event: err=%+v res=%+v", o.Err, o.Res)
	}
}

// t22Want requires a failure with the code.
func t22Want(t testing.TB, o rlOut, code protocol.ErrorCode) {
	t.Helper()
	if o.Err == nil || o.Err.Code != code {
		t.Fatalf("err = %+v, want %s", o.Err, code)
	}
}

// t22One requires exactly one frame of type typ since the mark and no other frame, and returns it.
func t22One(t testing.TB, c *jtClient, mark int, typ protocol.MessageType) protocol.Envelope {
	t.Helper()
	got := rlSince(t, c, mark)
	if len(got) != 1 || got[0].Type != typ {
		t.Fatalf("%s received %v, want exactly one %s", c.join.DisplayName, jtTypes(t, c.conn)[mark:], typ)
	}
	return got[0]
}

// t22Late joins a late member and returns its snapshot.
func (e *jtEnv) t22Late(hub room.RoomHub, name string) protocol.RoomJoined {
	e.t.Helper()
	return e.mustJoin(hub, e.client(name))
}

// t22Rebuild forces a rebuild of the hub (five panics) and returns its successor, after the members got the fresh snapshot.
func (e *jtEnv) t22Rebuild(old room.RoomHub, id room.RoomID) room.RoomHub {
	e.t.Helper()
	for range 5 {
		panicOnce(e.t, old)
	}
	waitDone(e.t, old)
	cur := mustGet(e.t, e.h, id)
	run(e.t, cur, func(room.HubAccess) {})
	return cur
}

// t22Logs makes a debug logger that records every line.
func t22Logs(logs *rlBuf) func(*jtEnv, *room.Deps) {
	return func(_ *jtEnv, d *room.Deps) {
		d.Logger = slog.New(slog.NewTextHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
	}
}

func t22ID(n int64) string { return jtUUID("01894444", n) }

// t22Sealed is a sealed wrapper (the hub never opens it, so the bytes only have to be recognisable).
func t22Sealed(tag string) json.RawMessage {
	return json.RawMessage(`{"enc":"A256GCM","iv":"AAAAAAAAAAAAAAAA","ct":"` + tag + `"}`)
}
