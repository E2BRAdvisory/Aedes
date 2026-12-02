//go:build loadgen

package main

import (
	"math"
	"sort"
	"sync"
	"sync/atomic"
	"time"
)

// A log-linear histogram of durations: bucket i covers (growth^(i-1), growth^i] microseconds, so a
// quantile is exact to about 4 percent at every magnitude from 1 us to well over a minute, with a fixed
// footprint and lock-free recording (the load clients record from thousands of goroutines).
const (
	histBuckets = 520
	histGrowth  = 1.04
)

var histLogGrowth = math.Log(histGrowth)

type hist struct {
	b   [histBuckets]atomic.Int64
	n   atomic.Int64
	max atomic.Int64 // microseconds
}

func histIndex(us float64) int {
	if us <= 1 {
		return 0
	}
	i := int(math.Ceil(math.Log(us) / histLogGrowth))
	if i >= histBuckets {
		return histBuckets - 1
	}
	return i
}

func (h *hist) add(d time.Duration) {
	if d < 0 {
		d = 0
	}
	us := d.Microseconds()
	h.b[histIndex(float64(us))].Add(1)
	h.n.Add(1)
	for {
		cur := h.max.Load()
		if us <= cur || h.max.CompareAndSwap(cur, us) {
			return
		}
	}
}

func (h *hist) count() int64 { return h.n.Load() }

// quantile returns the upper bound of the bucket that holds the q-th fraction of the samples (0 when empty).
func (h *hist) quantile(q float64) time.Duration {
	total := h.n.Load()
	if total == 0 {
		return 0
	}
	rank := int64(math.Ceil(q * float64(total)))
	if rank < 1 {
		rank = 1
	}
	var seen int64
	for i := range h.b {
		seen += h.b[i].Load()
		if seen >= rank {
			mx := time.Duration(h.max.Load()) * time.Microsecond
			up := time.Duration(math.Pow(histGrowth, float64(i)) * float64(time.Microsecond))
			if i == histBuckets-1 || up > mx {
				return mx
			}
			return up
		}
	}
	return time.Duration(h.max.Load()) * time.Microsecond
}

// LatencySummary is the serialised form of a histogram.
type LatencySummary struct {
	Count int64   `json:"count"`
	P50ms float64 `json:"p50_ms"`
	P90ms float64 `json:"p90_ms"`
	P99ms float64 `json:"p99_ms"`
	MaxMs float64 `json:"max_ms"`
}

func ms(d time.Duration) float64 { return math.Round(float64(d)/float64(time.Millisecond)*1000) / 1000 }

func (h *hist) summary() LatencySummary {
	return LatencySummary{
		Count: h.count(),
		P50ms: ms(h.quantile(0.50)), P90ms: ms(h.quantile(0.90)), P99ms: ms(h.quantile(0.99)),
		MaxMs: ms(time.Duration(h.max.Load()) * time.Microsecond),
	}
}

// counters are the event counts of a run. Every field is safe for concurrent use.
type counters struct {
	sessionsStarted atomic.Int64 // first connection of a session attempted
	joined          atomic.Int64 // room.joined received (first joins and rejoins)
	resumed         atomic.Int64 // session.resume answered with resumed:true
	connectFailed   atomic.Int64 // mint, dial, hello or join failed
	unexpectedClose atomic.Int64 // a connection ended without the load generator asking for it
	mintRetried     atomic.Int64 // a mint answered 429 or 503 and was repeated
	ackTimeouts     atomic.Int64 // a request got no ack within ackTimeout
	serverBusy      atomic.Int64 // server.busy seen as ack error or session.error
	rateLimited     atomic.Int64 // rate.limited seen as ack error or session.error
	droppedReplies  atomic.Int64 // an answer to a relay the session had no room to queue

	sent sync.Map // message type -> *atomic.Int64
	recv sync.Map
	errs sync.Map // error code -> *atomic.Int64
}

func bump(m *sync.Map, key string) {
	if v, ok := m.Load(key); ok {
		v.(*atomic.Int64).Add(1)
		return
	}
	v, _ := m.LoadOrStore(key, new(atomic.Int64))
	v.(*atomic.Int64).Add(1)
}

func snapshotMap(m *sync.Map) map[string]int64 {
	out := map[string]int64{}
	m.Range(func(k, v any) bool {
		out[k.(string)] = v.(*atomic.Int64).Load()
		return true
	})
	return out
}

func sortedKeys(m map[string]int64) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}
