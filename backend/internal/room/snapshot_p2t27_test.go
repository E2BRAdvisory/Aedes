package room_test

import (
	"runtime"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/room/roomtest"
)

// P2-T27: the snapshot deadline is shared and the hubs are awaited in sorted order. When it fires
// while the first (busy) hub is being waited for, the answers of the healthy hubs after it are
// already queued: they must be reported, not turned into Busy by a random choice of select.
func TestManagerSnapshotKeepsTheAnswerOfAHealthyHubAfterABusyOne(t *testing.T) {
	h := roomtest.NewHarness(t, room.Config{SnapshotTimeout: 10 * time.Millisecond})
	stuck := newHub(t, h, "a-stuck")
	healthy := newHub(t, h, "z-healthy")
	addPeer(t, healthy, "p", "s")
	release := make(chan struct{})
	started := make(chan struct{})
	block, _ := room.ExecCmd(func(room.HubAccess) { close(started); <-release })
	_ = stuck.Submit(bg(), block)
	<-started
	defer close(release)

	// Without the fix the healthy hub is lost half of the time: 40 rounds make a pass by luck
	// a one in a trillion event.
	for i := range 40 {
		p0 := h.Clock.Pending()
		done := make(chan []room.RoomSummary, 1)
		go func() {
			got, _ := h.Manager.Snapshot(bg())
			done <- got
		}()
		// Snapshot queues the query on every hub and only then arms its deadline: once a new timer
		// is pending, both queries are queued. After Sync the healthy hub has answered; only then
		// does the (shared) deadline fire, so the outcome does not depend on scheduling.
		for h.Clock.Pending() == p0 {
			runtime.Gosched()
		}
		roomtest.Sync(t, healthy)
		h.Clock.Advance(20 * time.Millisecond)
		got := <-done
		if len(got) != 2 || !got[0].Busy || got[0].ID != "a-stuck" || got[1].Busy || got[1].ID != "z-healthy" || got[1].Members != 1 {
			t.Fatalf("round %d: snapshot = %+v, want the first hub busy and the second one answered", i, got)
		}
	}
}
