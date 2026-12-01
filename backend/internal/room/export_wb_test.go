package room

import (
	"fmt"
	"strings"
)

// Test-only access to the whiteboard of a hub (P2-T20). Everything here runs on the hub goroutine, through
// ExecCmd, like production handlers.

// WbStats is the size of the whiteboard state of a hub.
type WbStats struct {
	Version                                        uint64
	Objects, Bytes, Undo, Redo, HistBytes, Streams int
	Saved                                          bool
}

// WbStats reads the state of the board (the zero value for a room that never used one).
func (a HubAccess) WbStats() WbStats {
	b := a.h.st.wb
	if b == nil {
		return WbStats{Saved: a.h.st.hasSaved}
	}
	return WbStats{
		Version: b.version, Objects: len(b.objs), Bytes: b.bytes, Undo: len(b.undo), Redo: len(b.redo),
		HistBytes: b.histBytes, Streams: len(b.streams), Saved: a.h.st.hasSaved,
	}
}

// WbSeed puts n objects of size bytes each on the board, authored by author, without any push (a way to
// reach the quotas without n round trips). Ids are seed-1, seed-2, ...
func (a HubAccess) WbSeed(n, size int, author PeerID) {
	b := a.h.board()
	head, tail := `{"type":"rect","p":"`, `"}`
	raw := []byte(head + strings.Repeat("a", max(0, size-len(head)-len(tail))) + tail)
	for range n {
		b.zseq++
		b.version++
		o := &wbObj{id: fmt.Sprintf("seed-%d", b.zseq), size: len(raw), ver: b.version, z: b.zseq, authorID: author, authorName: "Seed"}
		o.body = wbBody(o.id, o.authorID, o.authorName, raw)
		b.put(o)
	}
	a.h.wbSyncSaved(b)
}

// WbCompose freezes the board and composes every part, as a snapshot would: the number of parts, the total
// bytes and the largest frame.
func (a HubAccess) WbCompose() (parts, total, largest int) {
	s := a.h.board().freeze(a.h, false)
	for i := range s.parts {
		f := s.frame(a.h, i)
		total += len(f)
		largest = max(largest, len(f))
	}
	return len(s.parts), total, largest
}

// PublishMembers republishes the member snapshot and the rebuild seed (what every membership change does).
func (a HubAccess) PublishMembers() { a.h.publishMembers() }

// WbSeedIsTheBoard reports whether the rebuild seed holds the very board of the hub (a reference, not a copy).
func (a HubAccess) WbSeedIsTheBoard() bool {
	return a.h.st.wb != nil && a.h.st.lastGood.wb == a.h.st.wb
}

// WbPoison leaves the board half mutated, as a panic in the middle of a mutation would, and panics.
func (a HubAccess) WbPoison() {
	b := a.h.board()
	b.dirty = true
	b.bytes = -1
	b.version = 0
	panic("boom in the middle of a whiteboard mutation")
}

// WbHeldMax are the bounds of the live frames that wait behind a snapshot in flight.
func WbHeldMax() (frames, bytes int) { return wbHeldMaxFrames, wbHeldMaxBytes }

// WbQuotaConstants are the limits the hub applies, for the tests that name them.
func WbQuotaConstants() (maxHistory int, pointerGap, burstGap int64, burstBytes int) {
	return wbHistoryMax, int64(wbPointerMinGap), int64(wbBurstGap), wbBurstBytes
}
