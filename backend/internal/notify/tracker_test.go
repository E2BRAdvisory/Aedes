package notify

import (
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
)

func TestEmailTrackerFirstJoinSemantics(t *testing.T) {
	tr := NewFirstJoinTracker()
	if !tr.First("r") {
		t.Fatal("first join of a room is not first")
	}
	for range 3 {
		if tr.First("r") {
			t.Fatal("a later join (or a rejoin, or a return from a breakout) is first")
		}
	}
	if !tr.First("other") {
		t.Fatal("rooms are independent")
	}
	tr.Closed("nobody") // unknown room: ignored
	tr.Closed("r")
	if !tr.First("r") {
		t.Fatal("a conversation that starts after the room was closed alerts again")
	}
	if tr.First("other") {
		t.Fatal("closing one room forgot another")
	}
}

// Concurrent joins into a new room: exactly one is the first, however they interleave.
func TestEmailTrackerExactlyOneFirstUnderConcurrency(t *testing.T) {
	for round := range 50 {
		tr := NewFirstJoinTracker()
		room := fmt.Sprintf("room-%d", round)
		var firsts atomic.Int64
		var wg sync.WaitGroup
		start := make(chan struct{})
		for range 64 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				if tr.First(room) {
					firsts.Add(1)
				}
			}()
		}
		close(start)
		wg.Wait()
		if firsts.Load() != 1 {
			t.Fatalf("round %d: %d first joins, want exactly 1", round, firsts.Load())
		}
	}
}

func TestEmailTrackerStateIsBounded(t *testing.T) {
	tr := NewFirstJoinTracker()
	for i := range 1000 {
		r := fmt.Sprintf("r%d", i)
		tr.First(r)
		tr.Closed(r)
	}
	if tr.Rooms() != 0 {
		t.Fatalf("%d rooms retained after RoomClosed", tr.Rooms())
	}
	// Lost RoomClosed events: the cap bounds the memory.
	for i := range 3 * MaxTrackedRooms {
		tr.First(fmt.Sprintf("leak%d", i))
		if tr.Rooms() > MaxTrackedRooms {
			t.Fatalf("%d rooms tracked, cap %d", tr.Rooms(), MaxTrackedRooms)
		}
	}
}
