package room_test

import (
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/room/roomtest"
)

// FuzzSubmitDuringShutdown (R8): any interleaving of Submit/TrySubmit with room
// shutdown, idle close and manager shutdown never panics, never hangs, and a
// closed hub answers ErrHubClosed.
func FuzzSubmitDuringShutdown(f *testing.F) {
	f.Add([]byte{0, 1, 2, 3, 4, 5})
	f.Add([]byte{4, 0, 0, 0, 5})
	f.Add([]byte{3, 3, 1, 1, 4, 2, 5})
	f.Fuzz(func(t *testing.T, ops []byte) {
		if len(ops) > 64 {
			ops = ops[:64]
		}
		h := roomtest.NewHarness(t, room.Config{HubQueue: 16, IdleTTL: time.Second})
		hub, _, err := h.Manager.GetOrCreate(bg(), "r", true, room.CreateOptions{})
		if err != nil {
			t.Fatal(err)
		}
		for _, op := range ops {
			switch op % 6 {
			case 0:
				_ = hub.TrySubmit(room.Sync{})
			case 1:
				ctx, cancel := ctxTimeout(time.Millisecond)
				_ = hub.Submit(ctx, room.Sync{})
				cancel()
			case 2:
				_ = hub.TrySubmit(room.ShutdownCmd{})
			case 3:
				h.Clock.Advance(time.Second)
			case 4:
				_ = hub.TrySubmit(room.CloseIfIdle{Reply: room.NewReply[bool]()})
			case 5:
				ctx, cancel := ctxTimeout(50 * time.Millisecond)
				_ = h.Manager.Shutdown(ctx, "fuzz")
				cancel()
			}
		}
		_ = h.Manager.Shutdown(bg(), "end")
		waitDone(t, hub)
		if err := hub.Submit(bg(), room.Sync{}); !isErr(err, room.ErrHubClosed) {
			t.Fatalf("Submit on a closed hub = %v", err)
		}
		if err := hub.TrySubmit(room.Sync{}); !isErr(err, room.ErrHubClosed) {
			t.Fatalf("TrySubmit on a closed hub = %v", err)
		}
	})
}
