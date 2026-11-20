package signaling

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// badStatus is an event that fails stage 7: one violation per send.
func (cl *t09Client) badStatus(n int) {
	for range n {
		cl.send("peer.status", t09Room, "", map[string]any{})
	}
}

// readUntilClose reads frames until the connection ends and returns them with the close code.
func (cl *t09Client) readUntilClose() ([]protocol.Envelope, int) {
	cl.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), t07Wait)
	defer cancel()
	var got []protocol.Envelope
	for {
		_, data, err := cl.c.Read(ctx)
		if err != nil {
			return got, int(websocket.CloseStatus(err))
		}
		env, derr := protocol.DecodeEnvelope(data, protocol.DefaultDecodeLimits)
		if derr != nil {
			cl.t.Fatalf("undecodable frame %q: %v", data, derr)
		}
		got = append(got, env)
	}
}

func TestAbuseViolationWindow(t *testing.T) {
	clk := room.NewFakeClock(time.Unix(1_800_000_000, 0))
	p := newConnPipe(clk, limitConfigOf(config.WSRateLimits{}))
	for i := range 100 {
		if p.violation() {
			t.Fatalf("violation %d is abuse: the threshold is MORE than 100", i+1)
		}
	}
	if !p.violation() {
		t.Fatal("the 101st violation within the window is not abuse")
	}

	p = newConnPipe(clk, limitConfigOf(config.WSRateLimits{}))
	for range 100 {
		p.violation()
	}
	clk.Advance(DefaultViolationWindow + time.Second)
	for i := range 100 {
		if p.violation() {
			t.Fatalf("violation %d after the window is abuse", i+1)
		}
	}
	if !p.violation() {
		t.Fatal("101 violations inside one window after a slide are not abuse")
	}

	// Spread over time they never add up: one per second is far below 100 per minute.
	p = newConnPipe(clk, limitConfigOf(config.WSRateLimits{}))
	for i := range 1000 {
		clk.Advance(time.Second)
		if p.violation() {
			t.Fatalf("violation %d at one per second is abuse", i+1)
		}
	}

	// The threshold and the window come from the configuration.
	p = newConnPipe(clk, limitConfigOf(config.WSRateLimits{ViolationsMax: 2, ViolationWindow: config.Duration(10 * time.Second)}))
	first, second, third := p.violation(), p.violation(), p.violation()
	if first || second || !third {
		t.Fatalf("a threshold of 2 closes on the third violation: %v %v %v", first, second, third)
	}
}

// TestAbuseViolationWindowBoundaries: the count at the edges of the 60 s window, from any
// fractional start, and constant memory whatever violations_max is. The window is never shorter
// than 60 s (a violation younger than that always counts) and never longer than 61 s.
func TestAbuseViolationWindowBoundaries(t *testing.T) {
	burst := func(p *connPipe, n int) (abuse bool) {
		for range n {
			abuse = p.violation()
		}
		return abuse
	}
	type step struct {
		n     int
		after time.Duration // time that passes after the n violations
	}
	for _, off := range []time.Duration{0, 100 * time.Millisecond, 500 * time.Millisecond, 900 * time.Millisecond, 999 * time.Millisecond} {
		for _, tc := range []struct {
			name  string
			steps []step
			want  bool // is the LAST violation abuse
		}{
			{"101 at once", []step{{101, 0}}, true},
			{"100 at once", []step{{100, 0}}, false},
			{"100, then one 59.6 s later: 101 inside 60 s", []step{{100, 59600 * time.Millisecond}, {1, 0}}, true},
			{"100, then one 59.999 s later", []step{{100, 59999 * time.Millisecond}, {1, 0}}, true},
			{"100, then one 61.1 s later: the first hundred have left", []step{{100, 61100 * time.Millisecond}, {1, 0}}, false},
			{"50 + 50 spread over 30 s, then one at 59.9 s", []step{{50, 30 * time.Second}, {50, 29900 * time.Millisecond}, {1, 0}}, true},
			{"50 at 0, 50 at 30 s, one at 61.1 s: only 51 left", []step{{50, 30 * time.Second}, {50, 31100 * time.Millisecond}, {1, 0}}, false},
		} {
			t.Run(fmt.Sprintf("%s (start +%v)", tc.name, off), func(t *testing.T) {
				clk := room.NewFakeClock(time.Unix(1_800_000_000, int64(off)))
				p := newConnPipe(clk, limitConfigOf(config.WSRateLimits{}))
				got := false
				for _, st := range tc.steps {
					got = burst(p, st.n)
					clk.Advance(st.after)
				}
				if got != tc.want {
					t.Fatalf("last violation: abuse=%v, want %v", got, tc.want)
				}
			})
		}
	}

	// A slot is reused every 61 slices: what was counted in it must not survive. 100 violations at
	// t=0 and 100 more at t=122 s land in the same slot (61 x 2 slices of 1 s); the old ones are
	// 122 s old and must not count, the new ones alone are not abuse, one more is.
	for _, off := range []time.Duration{0, 900 * time.Millisecond} {
		t.Run(fmt.Sprintf("a reused slot starts from zero (start +%v)", off), func(t *testing.T) {
			clk := room.NewFakeClock(time.Unix(1_800_000_000, int64(off)))
			p := newConnPipe(clk, limitConfigOf(config.WSRateLimits{}))
			burst(p, 100)
			clk.Advance(2 * violationSlots * time.Second)
			if burst(p, 100) {
				t.Fatal("violations 122 s old were counted: the reused slot was not reset")
			}
			if !burst(p, 1) {
				t.Fatal("101 violations inside one window are not abuse")
			}
		})
	}

	t.Run("memory does not depend on violations_max", func(t *testing.T) {
		clk := room.NewFakeClock(time.Unix(1_800_000_000, 0))
		p := newConnPipe(clk, limitConfigOf(config.WSRateLimits{ViolationsMax: 1 << 20}))
		if allocs := testing.AllocsPerRun(100, func() { p.violation() }); allocs != 0 {
			t.Fatalf("%v allocations per violation", allocs)
		}
	})
}

// TestAbuseThresholdCloses4009: more than 100 violations within 60 s end the connection with
// 4009 after a fatal session.error; the session ends at once (D-11), no grace.
func TestAbuseThresholdCloses4009(t *testing.T) {
	x := newT09(t)
	cl := x.join()
	cl.badStatus(101)
	frames, code := cl.readUntilClose()
	if code != int(protocol.CloseAbuse) {
		t.Fatalf("close %d, want 4009", code)
	}
	var fatal *protocol.SessionError
	for _, env := range frames {
		if se := t09SessionError(t, env); se.Fatal {
			fatal = &se
		}
	}
	if fatal == nil || fatal.Code != protocol.CodeRateLimited {
		t.Fatalf("no fatal session.error before the close: %v", t09Types(frames))
	}
	t07Eventually(t, "the session ended without grace", func() bool { return x.rooms.count(&x.rooms.ended) == 1 })
	if x.rooms.count(&x.rooms.lost) != 0 || x.h.Sessions().Len() != 0 {
		t.Fatal("the session of an abusive client was kept in grace")
	}
}

// TestAbuseExactlyTheThresholdIsTolerated: 100 violations are not "more than 100".
func TestAbuseExactlyTheThresholdIsTolerated(t *testing.T) {
	x := newT09(t)
	cl := x.join()
	cl.badStatus(100)
	cl.sync() // still served
	cl.badStatus(1)
	if _, code := cl.readUntilClose(); code != int(protocol.CloseAbuse) {
		t.Fatalf("close %d, want 4009 at the 101st", code)
	}
}

// TestAbuseWindowSlides: violations older than the window no longer count.
func TestAbuseWindowSlides(t *testing.T) {
	x := newT09(t)
	cl := x.join()
	cl.badStatus(100)
	cl.sync()
	x.clk.Advance(DefaultViolationWindow + time.Second)
	cl.badStatus(100)
	cl.sync() // the first hundred are out of the window: still served
	cl.badStatus(1)
	if _, code := cl.readUntilClose(); code != int(protocol.CloseAbuse) {
		t.Fatalf("close %d, want 4009: 101 inside one window", code)
	}
}

// TestAbuseConfiguredThreshold: ratelimit.ws.violations_max and violation_window are honoured.
func TestAbuseConfiguredThreshold(t *testing.T) {
	x := newT09(t, func(o *Options) {
		o.WSLimits = config.WSRateLimits{ViolationsMax: 5, ViolationWindow: config.Duration(10 * time.Second)}
	})
	cl := x.join()
	cl.badStatus(5)
	cl.sync()
	cl.badStatus(1)
	if _, code := cl.readUntilClose(); code != int(protocol.CloseAbuse) {
		t.Fatalf("close %d, want 4009", code)
	}
}

// TestAbuseWhatIsNotAViolation: unknown types (forward compatibility) and droppable messages
// over their limit are answered or dropped and never add up to a close; neither do refusals
// of stage 5 (not joined, wrong room), which the specification does not count.
func TestAbuseWhatIsNotAViolation(t *testing.T) {
	x := newT09(t)
	cl := x.join()
	ptr := map[string]any{"x": 1, "y": 2, "active": true}
	// Each batch is within the message bucket (200 per second): what is measured is the
	// violation count, not the flood protection.
	// (The sync before each advance makes sure the server has read the batch first.)
	for range 120 {
		cl.send("wb.pointer", t09Room, "", ptr)
	}
	cl.sync()
	x.clk.Advance(time.Second)
	for range 120 {
		cl.send("future.thing", "", "", nil)
	}
	cl.sync()
	x.clk.Advance(time.Second)
	for range 120 {
		cl.send("poll.vote", "other-room", "", t09Vote()) // room.mismatch
	}
	cl.sync()
	x.clk.Advance(time.Second)
	// Had any of those 360 counted, 100 real violations on top would have closed the connection.
	cl.badStatus(100)
	cl.sync()
}

// TestAbuseOversizedFramesCount: a frame over the limit of its type is answered and counts.
func TestAbuseOversizedFramesCount(t *testing.T) {
	x := newT09(t)
	cl := x.join()
	pad := strings.Repeat("a", 2200) // webrtc.ice is limited to 2 KiB
	for range 101 {
		cl.send("webrtc.ice", t09Room, "", map[string]any{"gen": 1, "candidate": "", "pad": pad})
	}
	frames, code := cl.readUntilClose()
	if code != int(protocol.CloseAbuse) {
		t.Fatalf("close %d, want 4009", code)
	}
	if se := t09SessionError(t, frames[0]); se.Code != protocol.CodeProtocolTooLarge {
		t.Fatalf("first answer %+v", se)
	}
}

// TestAbuseOversizedDroppableCounts: a frame over the size limit of its type is a violation even
// when the type is droppable and a bucket refuses it. The probe: with the byte bucket spent, 150
// wb.pointer of 100 KiB (the limit of the type is 64 KiB) end in 4009 and are each answered; they
// must not be a free stream that the server scans to the end for ever.
func TestAbuseOversizedDroppableCounts(t *testing.T) {
	x := newT09(t, func(o *Options) { o.WSLimits = config.WSRateLimits{BytesPerSecond: 1000, BurstBytes: 2000} })
	cl := x.join()
	pad := strings.Repeat("a", 100<<10)
	for range 150 {
		_, b := cl.frame("wb.pointer", t09Room, "", map[string]any{"x": 1, "y": 2, "active": true, "pad": pad})
		t07Raw(t, cl.c, websocket.MessageText, b) // the server may have closed already
	}
	frames, code := cl.readUntilClose()
	if code != int(protocol.CloseAbuse) {
		t.Fatalf("close %d, want 4009", code)
	}
	if len(frames) == 0 || t09SessionError(t, frames[0]).Code != protocol.CodeRateLimited {
		t.Fatalf("the first refusal was not answered: %v", t09Types(frames))
	}
	if x.disp.count() != 0 {
		t.Fatal("an oversized pointer reached the hub")
	}
}

// TestAbuseDroppableFloodEndsIn4009: droppable frames within their limit that a bucket refuses are
// dropped without an answer, but one in DroppableRefusalsPerViolation counts: a sustained hostile
// flood is closed with 4009 after a bounded number of frames, while an honest client that loses a
// few pointers is not touched.
func TestAbuseDroppableFloodEndsIn4009(t *testing.T) {
	small := func(o *Options) { o.WSLimits = config.WSRateLimits{BytesPerSecond: 1000, BurstBytes: 400} }
	ptr := func(cl *t09Client) {
		_, b := cl.frame("wb.pointer", t09Room, "", map[string]any{"x": 1, "y": 2, "active": true})
		t07Raw(cl.t, cl.c, websocket.MessageText, b)
	}

	t.Run("hostile flood", func(t *testing.T) {
		x := newT09(t, small)
		cl := x.join()
		limit := (DefaultViolationsMax + 1) * DroppableRefusalsPerViolation // the bound, plus what the bucket let through
		for range limit + 10 {
			ptr(cl)
		}
		if _, code := cl.readUntilClose(); code != int(protocol.CloseAbuse) {
			t.Fatalf("close %d, want 4009 within %d droppable frames", code, limit+10)
		}
		if n := x.disp.count("wb.pointer"); n > 4 {
			t.Fatalf("%d pointers got through a byte bucket of 400 bytes", n)
		}
	})

	t.Run("an honest client that loses a few pointers", func(t *testing.T) {
		// The bucket holds the sentinel of dial, three pointers and the next sentinel; three more
		// pointers are refused: fewer than DroppableRefusalsPerViolation, so no violation at all.
		x := newT09(t, func(o *Options) { o.WSLimits = config.WSRateLimits{BytesPerSecond: 1000, BurstBytes: 600} })
		cl := x.join()
		for range 6 {
			ptr(cl)
		}
		cl.requireQuiet()
		if n := x.disp.count("wb.pointer"); n != 3 {
			t.Fatalf("%d pointers admitted, want 3", n)
		}
		// Still not close to the threshold after many such episodes: each one counts once in
		// DroppableRefusalsPerViolation refusals, far below 100 violations in a minute.
		for range 5 {
			x.clk.Advance(time.Second)
			for range 6 {
				ptr(cl)
			}
			cl.requireQuiet()
		}
	})

	t.Run("the counter", func(t *testing.T) {
		clk := room.NewFakeClock(time.Unix(1_800_000_000, 0))
		p := newConnPipe(clk, limitConfigOf(config.WSRateLimits{}))
		for i := 1; i <= 3*DroppableRefusalsPerViolation; i++ {
			if got, want := p.droppableRefused(), i%DroppableRefusalsPerViolation == 0; got != want {
				t.Fatalf("refusal %d: counts=%v, want %v", i, got, want)
			}
		}
	})
}

// TestAbuseNoRoutingAfterClose: once the close is scheduled (here by the abuse itself) the
// reader discards what is still on the wire: nothing more reaches the router.
func TestAbuseNoRoutingAfterClose(t *testing.T) {
	x := newT09(t)
	cl := x.join()
	cl.badStatus(101)
	for range 5 { // behind the 101st violation on the same connection (the server may have closed already)
		_, b := cl.frame("poll.vote", t09Room, "", t09Vote())
		t07Raw(t, cl.c, websocket.MessageText, b)
	}
	if _, code := cl.readUntilClose(); code != int(protocol.CloseAbuse) {
		t.Fatalf("close %d, want 4009", code)
	}
	if n := x.disp.count(); n != 0 {
		t.Fatalf("%d messages were routed after the close was scheduled", n)
	}
}

// TestAbuseThreeConsecutiveBadJSON: three frames in a row that are not JSON objects end in
// 4000 and the end of the session; a well-formed frame in between resets the count.
func TestAbuseThreeConsecutiveBadJSON(t *testing.T) {
	x := newT09(t)
	cl := x.join()
	bad := func() {
		x.clk.Advance(SessionErrorCoalesce)
		t07Raw(t, cl.c, websocket.MessageText, []byte(`{"id":`))
	}
	bad()
	bad()
	cl.send("session.ping", "", "", nil) // well-formed: resets
	bad()
	bad()
	cl.sync()
	bad()
	bad()
	bad()
	frames, code := cl.readUntilClose()
	if code != int(protocol.CloseProtocolError) {
		t.Fatalf("close %d, want 4000", code)
	}
	if last := frames[len(frames)-1]; t09SessionError(t, last).Code != protocol.CodeProtocolBadJSON || !t09SessionError(t, last).Fatal {
		t.Fatalf("last frame %s %s", last.Type, last.Payload)
	}
	t07Eventually(t, "the session ended on 4000", func() bool { return x.rooms.count(&x.rooms.ended) == 1 })
}

// TestAbuseBadEnvelopeCountsLikeBadJSON: a frame that is JSON but not an envelope is a
// malformed frame too.
func TestAbuseBadEnvelopeCountsLikeBadJSON(t *testing.T) {
	x := newT09(t)
	cl := x.join()
	for range maxConsecutiveBad {
		x.clk.Advance(SessionErrorCoalesce)
		t07Raw(t, cl.c, websocket.MessageText, []byte(`{"id":"nope","type":"session.ping","timestamp":1}`))
	}
	if _, code := cl.readUntilClose(); code != int(protocol.CloseProtocolError) {
		t.Fatalf("close %d, want 4000", code)
	}
}

// TestAbuseAckOfInClientMessage: a client message with ackOf is an invalid envelope.
func TestAbuseAckOfInClientMessage(t *testing.T) {
	x := newT09(t)
	cl := x.join()
	b := `{"id":"0190a5c2-7e00-7000-8000-0000000000a1","type":"poll.vote","roomId":"r1","ackOf":"0190a5c2-7e00-7000-8000-0000000000a2","timestamp":1}`
	cl.write([]byte(b))
	id := "0190a5c2-7e00-7000-8000-0000000000a1"
	cl.wantFailure(id, protocol.CodeProtocolInvalidEnvelope)
	if x.disp.count() != 0 {
		t.Fatal("reached the hub")
	}
}
