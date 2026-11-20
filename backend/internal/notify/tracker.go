package notify

import "sync"

// MaxTrackedRooms bounds FirstJoinTracker when RoomClosed events are lost (the manager drops
// events when its queue is full): past it the tracker forgets everything it knows, which can
// cost a repeated alert but never unbounded memory.
const MaxTrackedRooms = 10000

// FirstJoinTracker decides which join is "the first of a room": the first one seen for a
// room since the room was created. It is fed by the room events in the order the manager
// delivers them and is safe for concurrent use: with any number of concurrent First calls for
// the same room exactly one returns true (check and insertion are one critical section).
//
// The unit is the life of the hub (RoomCreated .. RoomClosed), not "the room is empty": a
// member who leaves and comes back, a room whose members all move to breakout rooms and
// return, or a reconnection, are the same conversation and never repeat the alert. Closed
// ends the life of the room, so a conversation that starts after the reaper closed the empty
// room alerts again.
type FirstJoinTracker struct {
	mu    sync.Mutex
	rooms map[string]struct{}
}

// NewFirstJoinTracker returns an empty tracker.
func NewFirstJoinTracker() *FirstJoinTracker {
	return &FirstJoinTracker{rooms: map[string]struct{}{}}
}

// First records a join in room and reports whether it is the first since the room was
// created (or since Closed).
func (t *FirstJoinTracker) First(room string) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	if _, seen := t.rooms[room]; seen {
		return false
	}
	if len(t.rooms) >= MaxTrackedRooms {
		clear(t.rooms)
	}
	t.rooms[room] = struct{}{}
	return true
}

// Closed forgets room: the next join is a first join again.
func (t *FirstJoinTracker) Closed(room string) {
	t.mu.Lock()
	delete(t.rooms, room)
	t.mu.Unlock()
}

// Rooms returns the number of rooms being tracked (tests and diagnostics).
func (t *FirstJoinTracker) Rooms() int {
	t.mu.Lock()
	defer t.mu.Unlock()
	return len(t.rooms)
}
