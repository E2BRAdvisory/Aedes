package room

import (
	"fmt"
	"strings"
)

// Test-only access to the annotation state of a hub (P2-T21). It runs on the hub goroutine, through ExecCmd.

// AnnStats is the size of the annotation state of a hub.
type AnnStats struct {
	Shapes, Texts, Bytes, Items, Disabled int
	// Consistent: the counters agree with the items.
	Consistent bool
}

// AnnStats reads the state (the zero value for a room that never used annotations).
func (a HubAccess) AnnStats() AnnStats {
	s := a.h.st.ann
	if s == nil {
		return AnnStats{Consistent: true}
	}
	var shapes, texts, bytes int
	for _, it := range s.items {
		bytes += it.size
		if it.text {
			texts++
		} else {
			shapes++
		}
	}
	return AnnStats{
		Shapes: s.shapes, Texts: s.texts, Bytes: s.bytes, Items: len(s.items), Disabled: len(s.disabled),
		Consistent: shapes == s.shapes && texts == s.texts && bytes == s.bytes,
	}
}

// AnnSeed stores n annotations of about size bytes each on the screen of owner, drawn by drawer, without any
// push (a way to reach the quotas without n round trips). Ids are seed-1, seed-2, ...
func (a HubAccess) AnnSeed(n int, text bool, owner, drawer PeerID, size int) {
	s := a.h.annotations()
	head, tail := `{"k":"`, `"}`
	body := []byte(head + strings.Repeat("a", max(0, size-len(head)-len(tail))) + tail)
	for range n {
		s.seq++
		it := &annObj{owner: owner, drawer: drawer, id: fmt.Sprintf("seed-%d", s.seq), text: text, body: body, seq: s.seq}
		it.size = annCost(it.id, body)
		s.add(it)
	}
}

// AnnSetBytesMax lowers the byte budget of the stored annotations.
func (a HubAccess) AnnSetBytesMax(n int) { a.h.annotations().bytesMax = n }

// AnnSeedIsState reports whether the rebuild seed holds the very state of the hub (a reference, not a copy).
func (a HubAccess) AnnSeedIsState() bool {
	return a.h.st.ann != nil && a.h.st.lastGood.ann == a.h.st.ann
}

// AnnBody is the stored body of an annotation (nil when there is none).
func (a HubAccess) AnnBody(owner PeerID, id string) []byte {
	if s := a.h.st.ann; s != nil {
		if it := s.items[annKey{owner, id}]; it != nil {
			return append([]byte(nil), it.body...)
		}
	}
	return nil
}

// AnnSkew breaks the counters, as a panic in the middle of a mutation could.
func (a HubAccess) AnnSkew() {
	s := a.h.annotations()
	s.shapes, s.texts, s.bytes = 99999, 99999, 1<<30
}

// AnnConstants are the numbers of the budget, for the tests that name them.
func AnnConstants() (itemOverhead, bytesMax int) { return annItemOverhead, annBytesMax }

// AnnCost is what an annotation of this id and body counts against the byte budget.
func AnnCost(id string, body []byte) int { return annCost(id, body) }

// AnnTombs is the number of tombs (erased annotations a restore may bring back).
func (a HubAccess) AnnTombs() int {
	if s := a.h.st.ann; s != nil {
		return len(s.tombs)
	}
	return 0
}

// AnnSetTombsMax lowers the bound of the tombs.
func (a HubAccess) AnnSetTombsMax(n int) { a.h.annotations().tombsMax = n }
