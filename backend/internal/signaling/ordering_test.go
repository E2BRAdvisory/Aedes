package signaling

import (
	"context"
	"fmt"
	"sync"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// push queues a server push on the connection, as a hub does while it executes a command.
func t09Push(t *testing.T, x *t09, c room.PeerConn, n int) {
	t.Helper()
	b, err := encodeFrame(x.clk, "poll.update", "", t09Room, map[string]int{"n": n})
	if err != nil {
		t.Error(err)
		return
	}
	if !c.Send(room.OutboundFrame{Bytes: b}) {
		t.Error("push not queued")
	}
}

// TestResponseOrdering is 02 section 3.6 rule 6: the terminal response of a request is
// enqueued after the pushes that the request caused, so that the client state is already
// updated when its promise resolves. A hub queues its pushes while it runs the command and
// answers afterwards; the connection queue is one FIFO and a Reply enqueues only when called.
func TestResponseOrdering(t *testing.T) {
	const pushes = 5
	check := func(t *testing.T, cl *t09Client, id string) {
		t.Helper()
		for i := range pushes {
			env := cl.recv()
			if env.Type != "poll.update" || env.AckOf != "" {
				t.Fatalf("frame %d is %s ackOf=%q, want the push before the ack", i, env.Type, env.AckOf)
			}
		}
		cl.recvAckOK(id)
		cl.requireQuiet()
	}

	t.Run("answered from the dispatcher", func(t *testing.T) {
		x := newT09(t)
		cl := x.join()
		x.disp.set(func(_ context.Context, in Inbound, r *Reply) error {
			for i := range pushes {
				t09Push(t, x, in.Conn, i)
			}
			r.OK(nil)
			return nil
		})
		check(t, cl, cl.vote())
	})

	t.Run("answered later from another goroutine", func(t *testing.T) {
		x := newT09(t)
		cl := x.join()
		var wg sync.WaitGroup
		x.disp.set(func(_ context.Context, in Inbound, r *Reply) error {
			wg.Add(1)
			go func() { // the hub: pushes while it executes, then completes the reply
				defer wg.Done()
				for i := range pushes {
					t09Push(t, x, in.Conn, i)
				}
				r.OK(nil)
			}()
			return nil
		})
		check(t, cl, cl.vote())
		wg.Wait()
	})

	t.Run("a typed response", func(t *testing.T) {
		x := newT09(t)
		cl := x.dial()
		x.disp.set(func(_ context.Context, in Inbound, r *Reply) error {
			for i := range pushes {
				t09Push(t, x, in.Conn, i)
			}
			r.Typed("room.joined", t09Room, map[string]string{"k": "v"})
			return nil
		})
		id := cl.send("room.join", t09Room, "", map[string]any{
			"displayName": "Ann", "clientUuid": "0190a5c2-7e00-7000-8000-000000000003", "media": map[string]any{}, "client": map[string]any{},
		})
		for i := range pushes {
			if env := cl.recv(); env.Type != "poll.update" {
				t.Fatalf("frame %d is %s", i, env.Type)
			}
		}
		if env := cl.recv(); env.Type != "room.joined" || env.AckOf != id {
			t.Fatalf("got %s ackOf=%q", env.Type, env.AckOf)
		}
	})

	t.Run("responses keep the order of the replies", func(t *testing.T) {
		x := newT09(t)
		cl := x.join()
		var ids []string
		for i := range 3 {
			ids = append(ids, cl.send("annotate.shape.delete", t09Room, "", map[string]any{"screenOwnerId": cl.w.PeerID, "annotationId": fmt.Sprintf("a:%d", i)}))
		}
		got := cl.sync()
		if len(got) != 3 {
			t.Fatalf("frames %v", t09Types(got))
		}
		for i, env := range got {
			if env.AckOf != ids[i] {
				t.Fatalf("response %d answers %q, want %q", i, env.AckOf, ids[i])
			}
		}
	})

	t.Run("the cached copy of a response follows the pushes of the retry", func(t *testing.T) {
		x := newT09(t)
		cl := x.join()
		x.disp.set(func(_ context.Context, in Inbound, r *Reply) error { r.OK(nil); return nil })
		id, frame := cl.frame("poll.vote", t09Room, "", t09Vote())
		cl.write(frame)
		cl.recvAckOK(id)
		t09Push(t, x, cl.sess().Conn(), 1) // something the hub pushed in between
		cl.write(frame)
		if env := cl.recv(); env.Type != "poll.update" {
			t.Fatalf("got %s first", env.Type)
		}
		cl.recvAckOK(id)
		if x.disp.count() != 1 {
			t.Fatal("the retry was executed")
		}
	})
}

// compile-time check: the production types satisfy the handler's interface and the port.
var (
	_ Router     = (*MessageRouter)(nil)
	_ Dispatcher = DispatcherFunc(nil)
)
