package room_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/room/roomtest"
)

func TestMain(m *testing.M) { roomtest.VerifyTestMain(m) }

func bg() context.Context { return context.Background() }

// run executes fn on the hub goroutine and waits for it.
func run(t testing.TB, h room.RoomHub, fn func(room.HubAccess)) {
	t.Helper()
	cmd, reply := room.ExecCmd(fn)
	if err := h.Submit(bg(), cmd); err != nil {
		t.Fatalf("submit: %v", err)
	}
	ctx, cancel := context.WithTimeout(bg(), 5*time.Second)
	defer cancel()
	rep, err := room.Await(ctx, h, reply)
	if err != nil {
		t.Fatalf("await: %v", err)
	}
	if rep.Err != nil {
		t.Fatalf("exec failed: %+v", rep.Err)
	}
}

func newHub(t testing.TB, h *roomtest.Harness, id room.RoomID) room.RoomHub {
	t.Helper()
	hub, _, err := h.Manager.GetOrCreate(bg(), id, true, room.CreateOptions{})
	if err != nil {
		t.Fatalf("GetOrCreate: %v", err)
	}
	return hub
}

func addPeer(t testing.TB, hub room.RoomHub, id, session string) *roomtest.FakeConn {
	t.Helper()
	c := roomtest.NewFakeConn("conn-" + id)
	run(t, hub, func(a room.HubAccess) { a.AddPeer(room.PeerID(id), room.SessionID(session), c) })
	return c
}

func waitDone(t testing.TB, hub room.RoomHub) {
	t.Helper()
	select {
	case <-hub.Done():
	case <-time.After(5 * time.Second):
		t.Fatalf("hub %s did not finish", hub.ID())
	}
}

func hasClose(c *roomtest.FakeConn, code protocol.CloseCode) bool {
	for _, x := range c.Closes() {
		if x.Code == code {
			return true
		}
	}
	return false
}

func ctxTimeout(d time.Duration) (context.Context, context.CancelFunc) {
	return context.WithTimeout(bg(), d)
}

func isErr(err, target error) bool { return errors.Is(err, target) }

func count(s []string, v string) int {
	n := 0
	for _, x := range s {
		if x == v {
			n++
		}
	}
	return n
}
