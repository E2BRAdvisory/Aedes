package signaling

import (
	"context"
	"encoding/json"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// resume opens a new connection and resumes the session of token. The membership of the
// session lives on the session, so the new connection is still in the room.
func (x *t09) resume(token string) *t09Client {
	x.t.Helper()
	c, _, err := x.t07Env.dial(t07Dial{query: "t=" + x.ticketFor(auth.ConnectIdentity{}, "127.0.0.1")})
	if err != nil {
		x.t.Fatal(err)
	}
	t07Send(x.t, c, "session.resume", json.RawMessage(fmt.Sprintf(`{"resumeToken":%q,"protocol":{"major":1,"minor":0},"client":{"app":"aedes-web","version":"2.0.0"}}`, token)))
	env := t07Read(x.t, c)
	var w protocol.SessionWelcome
	if env.Type != "session.welcome" || json.Unmarshal(env.Payload, &w) != nil || !w.Resumed {
		x.t.Fatalf("resume answered %s %s", env.Type, env.Payload)
	}
	cl := &t09Client{t: x.t, x: x, c: c, w: w}
	cl.sync()
	return cl
}

// drop kills the connection without a close handshake and waits for the grace to begin.
func (x *t09) drop(cl *t09Client) {
	x.t.Helper()
	n := x.rooms.count(&x.rooms.lost)
	_ = cl.c.CloseNow()
	t07Eventually(x.t, "the session in grace", func() bool { return x.rooms.count(&x.rooms.lost) == n+1 })
}

// TestDedupeRequestReturnsCachedResponse: a duplicate request id gets the cached response
// again (same ackOf, same payload, a fresh timestamp) and is executed once. A duplicate
// costs no token of the type bucket: the retry is the same logical request.
func TestDedupeRequestReturnsCachedResponse(t *testing.T) {
	x := newT09(t)
	cl := x.join()
	x.disp.set(func(_ context.Context, _ Inbound, r *Reply) error { r.OK(map[string]int{"n": 1}); return nil })
	id, frame := cl.frame("poll.vote", t09Room, "", t09Vote())
	cl.write(frame)
	first := cl.recv()
	x.clk.Advance(5 * time.Second)
	for range 10 { // the type bucket has a burst of 3: ten duplicates would be refused if they were charged
		cl.write(frame)
		again := cl.recv()
		if again.AckOf != id || again.Type != "ack" || string(again.Payload) != string(first.Payload) || again.ID != first.ID {
			t.Fatalf("duplicate answered %s ackOf=%q %s, want the cached %s", again.Type, again.AckOf, again.Payload, first.Payload)
		}
		if again.Timestamp != x.clk.Now().UnixMilli() || again.Timestamp <= first.Timestamp {
			t.Fatalf("timestamp %d, want the fresh %d (first %d)", again.Timestamp, x.clk.Now().UnixMilli(), first.Timestamp)
		}
	}
	if n := x.disp.count(); n != 1 {
		t.Fatalf("the request was executed %d times", n)
	}
}

// TestDedupeTypedResponseIsCached: the cached response of a typed answer is the typed frame.
func TestDedupeTypedResponseIsCached(t *testing.T) {
	x := newT09(t)
	cl := x.dial()
	id, frame := cl.frame("session.ping", "", "", nil)
	cl.write(frame)
	first := cl.recv()
	cl.write(frame)
	again := cl.recv()
	if first.Type != "session.pong" || again.Type != "session.pong" || again.AckOf != id || string(again.Payload) != string(first.Payload) {
		t.Fatalf("first %s %s, again %s %s", first.Type, first.Payload, again.Type, again.Payload)
	}
}

// TestDedupeEventIsDroppedSilently: a duplicate event is dropped without an answer.
func TestDedupeEventIsDroppedSilently(t *testing.T) {
	x := newT09(t)
	cl := x.join()
	_, frame := cl.frame("peer.status", t09Room, "", map[string]any{"media": map[string]any{"audio": true}})
	for range 5 {
		cl.write(frame)
	}
	cl.requireQuiet()
	if n := x.disp.count(); n != 1 {
		t.Fatalf("the event reached the hub %d times", n)
	}
}

// TestDedupeInFlightDuplicateIsDropped: while the first execution has not answered, a
// duplicate is dropped; the answer arrives once, when the first execution finishes.
func TestDedupeInFlightDuplicateIsDropped(t *testing.T) {
	x := newT09(t)
	cl := x.join()
	var held atomic.Pointer[Reply]
	x.disp.set(func(_ context.Context, _ Inbound, r *Reply) error { held.Store(r); return nil })
	id, frame := cl.frame("poll.vote", t09Room, "", t09Vote())
	cl.write(frame)
	x.disp.wait(t, 1)
	cl.write(frame)
	cl.requireQuiet()
	held.Load().OK(nil)
	cl.recvAck(id)
	cl.requireQuiet()
	if x.disp.count() != 1 {
		t.Fatal("the duplicate was executed")
	}
}

// TestDedupeWindowExpires: after 120 s the id is forgotten and the message runs again.
func TestDedupeWindowExpires(t *testing.T) {
	x := newT09(t)
	cl := x.join()
	id, frame := cl.frame("poll.vote", t09Room, "", t09Vote())
	cl.write(frame)
	cl.recvAck(id)
	x.clk.Advance(DedupeWindow - time.Second)
	cl.write(frame)
	cl.recvAck(id)
	if x.disp.count() != 1 {
		t.Fatalf("executed %d times inside the window", x.disp.count())
	}
	x.clk.Advance(2 * time.Second)
	cl.write(frame)
	cl.recvAck(id)
	if x.disp.count() != 2 {
		t.Fatalf("executed %d times after the window, want 2", x.disp.count())
	}
}

// TestDedupeSurvivesResume: the cache belongs to the session: a request answered on a
// connection that then dropped is answered from the cache when the client retries it on the
// resumed one, and it is not executed again (effectively-once).
func TestDedupeSurvivesResume(t *testing.T) {
	x := newT09(t)
	cl := x.join()
	x.disp.set(func(_ context.Context, _ Inbound, r *Reply) error { r.OK(map[string]int{"n": 7}); return nil })
	id, frame := cl.frame("poll.vote", t09Room, "", t09Vote())
	cl.write(frame)
	first := cl.recv()
	x.drop(cl)

	cl2 := x.resume(cl.w.ResumeToken)
	cl2.write(frame)
	again := cl2.recv()
	if again.AckOf != id || string(again.Payload) != string(first.Payload) {
		t.Fatalf("retry answered %s %s, want the cached %s", again.Type, again.Payload, first.Payload)
	}
	if x.disp.count() != 1 {
		t.Fatalf("the retry was executed (%d)", x.disp.count())
	}
}

// TestDedupeInFlightAtDisconnect: a request that was running when the connection dropped is
// answered on the connection that resumes the session; a retry that arrives before the answer
// is dropped, one that arrives after it gets the cached copy.
func TestDedupeInFlightAtDisconnect(t *testing.T) {
	x := newT09(t)
	cl := x.join()
	var held atomic.Pointer[Reply]
	x.disp.set(func(_ context.Context, _ Inbound, r *Reply) error { held.Store(r); return nil })
	id, frame := cl.frame("poll.vote", t09Room, "", t09Vote())
	cl.write(frame)
	x.disp.wait(t, 1)
	x.drop(cl)

	cl2 := x.resume(cl.w.ResumeToken)
	cl2.write(frame) // the retry races the answer: dropped, the original is still running
	cl2.requireQuiet()
	held.Load().OK(map[string]int{"n": 9})
	first := cl2.recv()
	if first.AckOf != id {
		t.Fatalf("answered %s ackOf=%q", first.Type, first.AckOf)
	}
	cl2.write(frame)
	again := cl2.recv()
	if again.AckOf != id || string(again.Payload) != string(first.Payload) {
		t.Fatalf("late retry answered %s %s, want the cached %s", again.Type, again.Payload, first.Payload)
	}
	if x.disp.count() != 1 {
		t.Fatalf("executed %d times", x.disp.count())
	}
}

// TestDedupeNotCachedWhenDispatchRefused: a message the hub did not accept was not executed,
// so its id is forgotten and a retry runs (the "busy" answer is not replayed).
func TestDedupeNotCachedWhenDispatchRefused(t *testing.T) {
	x := newT09(t)
	cl := x.join()
	var n atomic.Int32
	x.disp.set(func(_ context.Context, _ Inbound, r *Reply) error {
		if n.Add(1) == 1 {
			return room.ErrHubBusy
		}
		r.OK(nil)
		return nil
	})
	id, frame := cl.frame("poll.vote", t09Room, "", t09Vote())
	cl.write(frame)
	cl.wantFailure(id, protocol.CodeServerBusy)
	cl.write(frame)
	if a := cl.recvAck(id); !a.OK {
		t.Fatalf("the retry got %+v", a)
	}
	if x.disp.count() != 2 {
		t.Fatalf("dispatched %d times, want 2", x.disp.count())
	}
}

// TestDedupeRefusedMessagesAreNotRemembered: a message refused at a stage before dispatch
// (here the rate limit) is not in the cache: sent again with the same id once the bucket has
// refilled, it runs.
func TestDedupeRefusedMessagesAreNotRemembered(t *testing.T) {
	x := newT09(t)
	cl := x.join()
	for range 3 {
		cl.recvAckOK(cl.vote())
	}
	id, frame := cl.frame("poll.vote", t09Room, "", t09Vote())
	cl.write(frame)
	cl.wantFailure(id, protocol.CodeRateLimited)
	x.clk.Advance(100 * time.Millisecond)
	cl.write(frame)
	cl.recvAckOK(id)
	if x.disp.count() != 4 {
		t.Fatalf("dispatched %d, want 4", x.disp.count())
	}
}

func (cl *t09Client) recvAckOK(id string) {
	cl.t.Helper()
	if a := cl.recvAck(id); !a.OK {
		cl.t.Fatalf("ack of %s: %+v %+v", id, a, a.Error)
	}
}

func TestDedupeCacheForget(t *testing.T) {
	clk := room.NewFakeClock(time.Unix(1_800_000_000, 0))
	d := NewDedupeCache(clk)
	d.Remember("a", []byte("x"))
	d.Remember("b", nil)
	d.Forget("a")
	d.Forget("missing")
	if _, seen := d.Lookup("a"); seen || d.Len() != 1 {
		t.Fatalf("a still known (len %d)", d.Len())
	}
	if _, seen := d.Lookup("b"); !seen {
		t.Fatal("Forget removed another id")
	}
	if d.bytes != 0 {
		t.Fatalf("cached bytes %d after Forget", d.bytes)
	}
}

func TestDedupeClaim(t *testing.T) {
	clk := room.NewFakeClock(time.Unix(1_800_000_000, 0))
	t.Run("the first claim wins and later ones see it in flight", func(t *testing.T) {
		d := NewDedupeCache(clk)
		if _, r := d.Claim("a"); r != Claimed {
			t.Fatalf("a fresh id: %v", r)
		}
		if resp, r := d.Claim("a"); r != ClaimSeen || resp != nil {
			t.Fatalf("second claim: %v resp=%q, want in flight", r, resp)
		}
		d.Remember("a", []byte("r"))
		if resp, r := d.Claim("a"); r != ClaimSeen || string(resp) != "r" {
			t.Fatalf("after Remember: %v resp=%q", r, resp)
		}
		d.Forget("a")
		if _, r := d.Claim("a"); r != Claimed {
			t.Fatalf("a forgotten id: %v", r)
		}
	})
	t.Run("concurrent claims have one winner", func(t *testing.T) {
		d := NewDedupeCache(clk)
		for i := range 200 {
			id := fmt.Sprint("id", i)
			var won atomic.Int32
			var wg sync.WaitGroup
			start := make(chan struct{})
			for range 8 {
				wg.Add(1)
				go func() {
					defer wg.Done()
					<-start
					if _, r := d.Claim(id); r == Claimed {
						won.Add(1)
					}
					d.Forget(fmt.Sprint("other", i)) // unrelated traffic on the same lock
				}()
			}
			close(start)
			wg.Wait()
			if won.Load() != 1 {
				t.Fatalf("%d winners for %s", won.Load(), id)
			}
			d.Remember(id, nil) // settle: the pending bound is not what this test is about
		}
	})
	t.Run("an id in flight is never evicted for size, a settled one is", func(t *testing.T) {
		d := NewDedupeCache(clk)
		d.Claim("running")
		for i := range 2 * DedupeMaxEntries {
			d.Remember(fmt.Sprint("done", i), []byte("x"))
		}
		if _, seen := d.Lookup("running"); !seen {
			t.Fatal("the request in flight was evicted: its retry would run a second time")
		}
		if _, seen := d.Lookup("done0"); seen {
			t.Fatal("the oldest settled id was not evicted")
		}
		if d.Len() > DedupeMaxEntries+1 {
			t.Fatalf("%d entries, bound %d (+1 pending)", d.Len(), DedupeMaxEntries)
		}
		// Bytes: a large response evicts settled entries, never the pending one.
		d.Remember("big", make([]byte, DedupeMaxBytes))
		if _, seen := d.Lookup("running"); !seen {
			t.Fatal("the request in flight was evicted by bytes")
		}
		// Like any entry, it leaves with the window.
		clk.Advance(DedupeWindow + time.Second)
		if _, seen := d.Lookup("running"); seen {
			t.Fatal("a pending claim outlived the window")
		}
	})
	t.Run("pending claims have their own bound", func(t *testing.T) {
		d := NewDedupeCache(clk)
		for i := range DedupeMaxPending {
			if _, r := d.Claim(fmt.Sprint("p", i)); r != Claimed {
				t.Fatalf("claim %d: %v", i, r)
			}
		}
		if _, r := d.Claim("one-too-many"); r != ClaimFull {
			t.Fatalf("claim past the bound: %v, want ClaimFull", r)
		}
		if _, seen := d.Lookup("one-too-many"); seen {
			t.Fatal("a refused claim left a trace")
		}
		if _, r := d.Claim("p0"); r != ClaimSeen { // a duplicate of a pending id is not "full"
			t.Fatalf("duplicate of a pending id: %v", r)
		}
		d.Remember("p0", nil)
		if _, r := d.Claim("fits-now"); r != Claimed {
			t.Fatalf("claim after a settle: %v", r)
		}
		d.Forget("p1")
		if _, r := d.Claim("fits-again"); r != Claimed {
			t.Fatalf("claim after a forget: %v", r)
		}
		// Stale pending claims are swept when the bound is reached.
		clk.Advance(DedupeWindow + time.Second)
		if _, r := d.Claim("after-window"); r != Claimed {
			t.Fatalf("claim after the window: %v", r)
		}
		if d.Len() != 1 {
			t.Fatalf("%d entries after the sweep, want 1", d.Len())
		}
	})
}

// TestDedupeConcurrentRetryAcrossConnections: after a resume the old and the new connection of a
// session can both deliver the same request id (the retry races the original). Whatever the
// interleaving, the message is dispatched once.
func TestDedupeConcurrentRetryAcrossConnections(t *testing.T) {
	s, clk := t09Session(t)
	s.SetMembership(t07Member{t09Room})
	disp := &t09Disp{}
	rt, err := NewMessageRouter(MessageRouterOptions{Dispatcher: disp, Clock: clk})
	if err != nil {
		t.Fatal(err)
	}
	for i := range 300 {
		id := logging.NewID()
		payload := t09Vote()
		var wg sync.WaitGroup
		start := make(chan struct{})
		for range 2 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				t09Route(t, rt, s, &t07Conn{}, id, "poll.vote", payload) // each with its own connection
			}()
		}
		close(start)
		wg.Wait()
		if got := disp.count(); got != i+1 {
			t.Fatalf("after %d ids the hub saw %d messages", i+1, got)
		}
	}
}
