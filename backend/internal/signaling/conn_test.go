package signaling

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"go.uber.org/goleak"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// ---- a scriptable socket ----

// cnFake is a socket whose Write and Ping can be made to block until their context ends,
// so that deadlines and teardown are driven by fake clocks and never by sleeping.
type cnFake struct {
	mu         sync.Mutex
	written    [][]byte
	closeCode  int
	closeReas  string
	closeCalls int
	closeErr   error
	broken     bool // a cancelled write closed the connection
	nowCalls   int
	readLimit  int64

	blockWrite   atomic.Bool
	writeGate    chan struct{} // when non-nil, Write waits for it (or for ctx)
	writeStarted chan struct{} // receives one token per Write that starts
	panicWrite   atomic.Bool

	blockPing   atomic.Bool
	pingErr     error
	pingStarted chan struct{}
	pings       atomic.Int32
	panicPing   atomic.Bool

	reads  chan cnRead
	closed chan struct{}
	once   sync.Once
}

type cnRead struct {
	typ  websocket.MessageType
	data []byte
	err  error
}

func newCnFake() *cnFake {
	return &cnFake{
		writeStarted: make(chan struct{}, 1024), pingStarted: make(chan struct{}, 1024),
		reads: make(chan cnRead, 16), closed: make(chan struct{}),
	}
}

func (f *cnFake) Read(ctx context.Context) (websocket.MessageType, []byte, error) {
	select {
	case r := <-f.reads:
		return r.typ, r.data, r.err
	case <-ctx.Done():
		return 0, nil, ctx.Err()
	case <-f.closed:
		return 0, nil, errors.New("closed")
	}
}

func (f *cnFake) Write(ctx context.Context, _ websocket.MessageType, p []byte) error {
	if f.panicWrite.Load() {
		panic("write boom")
	}
	select {
	case f.writeStarted <- struct{}{}:
	default:
	}
	if f.blockWrite.Load() {
		<-ctx.Done()
		return f.breakOnCancel(ctx)
	}
	if f.writeGate != nil {
		select {
		case <-f.writeGate:
		case <-ctx.Done():
			return f.breakOnCancel(ctx)
		}
	}
	f.mu.Lock()
	f.written = append(f.written, p)
	f.mu.Unlock()
	return nil
}

// breakOnCancel imitates coder/websocket: cancelling the context of a write that has
// started closes the whole connection, so no close frame can follow.
func (f *cnFake) breakOnCancel(ctx context.Context) error {
	f.mu.Lock()
	f.broken = true
	f.mu.Unlock()
	f.once.Do(func() { close(f.closed) })
	return ctx.Err()
}

func (f *cnFake) Ping(ctx context.Context) error {
	f.pings.Add(1)
	if f.panicPing.Load() {
		panic("ping boom")
	}
	select {
	case f.pingStarted <- struct{}{}:
	default:
	}
	if f.blockPing.Load() {
		<-ctx.Done()
		return ctx.Err()
	}
	return f.pingErr
}

func (f *cnFake) Close(code websocket.StatusCode, reason string) error {
	f.mu.Lock()
	if f.broken {
		f.mu.Unlock()
		return errors.New("use of closed network connection") // nothing reaches the client
	}
	f.closeCalls++
	f.closeCode, f.closeReas = int(code), reason
	f.mu.Unlock()
	f.once.Do(func() { close(f.closed) })
	return f.closeErr
}

func (f *cnFake) CloseNow() error {
	f.mu.Lock()
	f.nowCalls++
	f.mu.Unlock()
	f.once.Do(func() { close(f.closed) })
	return nil
}

func (f *cnFake) SetReadLimit(n int64) { f.mu.Lock(); f.readLimit = n; f.mu.Unlock() }

func (f *cnFake) snapshot() (written [][]byte, closeCode, closeCalls, nowCalls int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([][]byte(nil), f.written...), f.closeCode, f.closeCalls, f.nowCalls
}

// cnTestConn is a conn over a cnFake with fake clocks for the heartbeat and the deadlines.
type cnTestConn struct {
	*conn
	f   *cnFake
	clk *room.FakeClock // heartbeat ticker
	dl  *room.FakeClock // write and ping deadlines
}

func cnNew(t *testing.T, mod ...func(*connParams)) *cnTestConn {
	t.Helper()
	f := newCnFake()
	tc := &cnTestConn{f: f, clk: room.NewFakeClock(time.Unix(1_800_000_000, 0)), dl: room.NewFakeClock(time.Unix(1_800_000_000, 0))}
	p := connParams{ID: "c1", Clock: tc.clk, DeadlineClock: tc.dl}
	for _, m := range mod {
		m(&p)
	}
	ctx, cancel := context.WithCancel(context.Background())
	tc.conn = newConn(ctx, cancel, f, p)
	t.Cleanup(func() { tc.abort(); tc.finishIfStarted() })
	return tc
}

// finishIfStarted waits for the goroutines of a started connection.
func (c *cnTestConn) finishIfStarted() {
	if c.started {
		<-c.writerDone
		<-c.hbDone
	}
}

func cnWait(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timeout waiting for %s", what)
		}
		time.Sleep(time.Millisecond)
	}
}

func cnReceive(t *testing.T, ch <-chan struct{}, what string) {
	t.Helper()
	select {
	case <-ch:
	case <-time.After(5 * time.Second):
		t.Fatalf("timeout waiting for %s", what)
	}
}

func cnDone(t *testing.T, ch <-chan struct{}, what string) {
	t.Helper()
	select {
	case <-ch:
	case <-time.After(5 * time.Second):
		t.Fatalf("timeout waiting for %s", what)
	}
}

func cnClosedCh(c *conn) <-chan struct{} { return c.ctx.Done() }

func cnFrame(n int, droppable bool) room.OutboundFrame {
	return room.OutboundFrame{Bytes: make([]byte, n), Droppable: droppable}
}

// ---- queue ----

func TestConnQueue(t *testing.T) {
	t.Run("a non-droppable frame evicts the oldest droppable", func(t *testing.T) {
		c := cnNew(t, func(p *connParams) { p.MaxMessages = 3 })
		for i, d := range []bool{true, false, true} {
			f := room.OutboundFrame{Bytes: []byte{byte(i)}, Droppable: d}
			if !c.Send(f) {
				t.Fatal("send")
			}
		}
		if !c.Send(room.OutboundFrame{Bytes: []byte{3}}) {
			t.Fatal("a non-droppable frame must evict a droppable one")
		}
		var order []byte
		for {
			f, kind := c.next()
			if kind != nextFrame {
				break
			}
			order = append(order, f.b[0])
		}
		// frame 0 (the oldest droppable) is gone, the rest keeps its order
		if !bytes.Equal(order, []byte{1, 2, 3}) || c.droppedFrames() != 1 {
			t.Fatalf("order %v dropped %d", order, c.droppedFrames())
		}
	})
	t.Run("full of non-droppables: 4008, false, and the queue is discarded", func(t *testing.T) {
		c := cnNew(t, func(p *connParams) { p.MaxMessages = 2 })
		c.Send(cnFrame(1, false))
		c.Send(cnFrame(1, false))
		if c.Send(cnFrame(1, false)) {
			t.Fatal("expected false")
		}
		if code, ok := c.closeCode(); !ok || code != protocol.CloseSlowConsumer {
			t.Fatalf("close %v %v", code, ok)
		}
		if n, b := c.queued(); n != 0 || b != 0 {
			t.Fatalf("queue after 4008: %d msgs %d bytes", n, b)
		}
		if c.Send(cnFrame(1, false)) {
			t.Fatal("Send after close must fail")
		}
	})
	t.Run("message ceiling is 512 by default", func(t *testing.T) {
		c := cnNew(t)
		for i := 0; i < 512; i++ {
			if !c.Send(cnFrame(1, false)) {
				t.Fatalf("frame %d refused", i)
			}
		}
		if c.Send(cnFrame(1, false)) {
			t.Fatal("frame 513 must overflow")
		}
		if code, _ := c.closeCode(); code != protocol.CloseSlowConsumer {
			t.Fatalf("close %v", code)
		}
	})
	t.Run("byte ceiling is 4 MiB by default", func(t *testing.T) {
		c := cnNew(t)
		for i := 0; i < 4; i++ {
			if !c.Send(cnFrame(protocol.OutboundEnvelopeMaxBytes, false)) {
				t.Fatalf("frame %d refused", i)
			}
		}
		if c.Send(cnFrame(1, false)) {
			t.Fatal("the byte budget is spent")
		}
		if code, _ := c.closeCode(); code != protocol.CloseSlowConsumer {
			t.Fatalf("close %v", code)
		}
	})
	t.Run("a droppable frame that does not fit is dropped, not fatal", func(t *testing.T) {
		c := cnNew(t, func(p *connParams) { p.MaxMessages = 1 })
		c.Send(cnFrame(1, false))
		if !c.Send(cnFrame(1, true)) {
			t.Fatal("droppable overflow must not fail")
		}
		if _, closing := c.closeCode(); closing {
			t.Fatal("closed")
		}
		if n, _ := c.queued(); n != 1 || c.droppedFrames() != 1 {
			t.Fatalf("queued %d dropped %d", n, c.droppedFrames())
		}
	})
	t.Run("oversized and empty frames are refused without closing", func(t *testing.T) {
		c := cnNew(t)
		if c.Send(cnFrame(protocol.OutboundEnvelopeMaxBytes+1, false)) || c.Send(room.OutboundFrame{}) {
			t.Fatal("expected false")
		}
		if _, closing := c.closeCode(); closing {
			t.Fatal("must not close")
		}
	})
	t.Run("droppable evictions free bytes, not only slots", func(t *testing.T) {
		c := cnNew(t, func(p *connParams) { p.MaxBytes = 100 })
		c.Send(cnFrame(60, true))
		c.Send(cnFrame(30, false))
		if !c.Send(cnFrame(50, false)) {
			t.Fatal("evicting the 60-byte droppable makes room")
		}
		if n, b := c.queued(); n != 2 || b != 80 {
			t.Fatalf("queued %d msgs %d bytes", n, b)
		}
	})
}

// The hub paces the whiteboard snapshot on the depth of this queue (room.QueueDepther): the real connection must report
// it, and it must say what is queued, not what was ever sent.
func TestConnReportsItsQueueDepthToTheHub(t *testing.T) {
	c := cnNew(t, func(p *connParams) { p.MaxBytes = 100 })
	var qd room.QueueDepther = c.conn
	if m, b := qd.QueueDepth(); m != 0 || b != 0 {
		t.Fatalf("empty queue reports %d msgs %d bytes", m, b)
	}
	c.Send(cnFrame(60, false))
	c.Send(cnFrame(30, true))
	if m, b := qd.QueueDepth(); m != 2 || b != 90 {
		t.Fatalf("queue reports %d msgs %d bytes, want 2 and 90", m, b)
	}
}

func TestConnSharedFramesAreNeverMutated(t *testing.T) {
	shared := []byte(`{"id":"1","type":"chat.relay"}`)
	want := append([]byte(nil), shared...)
	var conns []*cnTestConn
	for i := 0; i < 3; i++ {
		c := cnNew(t, func(p *connParams) { p.MaxMessages = 2 })
		c.Send(room.OutboundFrame{Bytes: shared})
		c.Send(room.OutboundFrame{Bytes: shared, Droppable: true})
		c.Send(room.OutboundFrame{Bytes: shared}) // evicts the droppable
		c.Send(room.OutboundFrame{Bytes: shared}) // overflow: 4008 and the queue is discarded
		conns = append(conns, c)
	}
	if !bytes.Equal(shared, want) {
		t.Fatalf("a shared frame was modified: %q", shared)
	}
	// What the writer wrote is the very same slice, unchanged.
	c := cnNew(t)
	c.Send(room.OutboundFrame{Bytes: shared})
	c.start()
	cnWait(t, "write", func() bool { w, _, _, _ := c.f.snapshot(); return len(w) == 1 })
	if w, _, _, _ := c.f.snapshot(); !bytes.Equal(w[0], want) || &w[0][0] != &shared[0] {
		t.Fatal("the writer must write the shared slice as is")
	}
	if len(conns) != 3 || !bytes.Equal(shared, want) {
		t.Fatal("shared frame changed")
	}
}

func TestConnWriterKeepsOrderAcrossLanes(t *testing.T) {
	c := cnNew(t)
	for i := 0; i < 6; i++ {
		c.Send(room.OutboundFrame{Bytes: []byte{byte(i)}, Droppable: i%2 == 0})
	}
	c.Close(protocol.CloseKicked, "kicked")
	c.start()
	cnWait(t, "close frame", func() bool { _, _, calls, _ := c.f.snapshot(); return calls == 1 })
	w, code, _, _ := c.f.snapshot()
	if len(w) != 6 || code != int(protocol.CloseKicked) {
		t.Fatalf("written %d, close %d", len(w), code)
	}
	for i, b := range w {
		if b[0] != byte(i) {
			t.Fatalf("frame %d out of order: %v", i, w)
		}
	}
}

// ---- close ----

func TestConnCloseIsIdempotentAndFirstCodeWins(t *testing.T) {
	c := cnNew(t)
	c.Close(protocol.CloseAbuse, "a")
	c.Close(protocol.CloseKicked, "b")
	if code, _ := c.closeCode(); code != protocol.CloseAbuse {
		t.Fatalf("code %v", code)
	}
	c.start()
	cnDone(t, c.writerDone, "c.writerDone")
	c.Close(protocol.CloseBanned, "c") // after the end: still a no-op
	c.finish()
	c.finish() // idempotent
	_, code, calls, now := c.f.snapshot()
	if code != int(protocol.CloseAbuse) || calls != 1 || now != 1 {
		t.Fatalf("socket saw close %d x%d, CloseNow x%d: want 4009, 1, 1", code, calls, now)
	}
}

func TestConnSendAfterCloseOrTeardownReturnsFalse(t *testing.T) {
	t.Run("after Close", func(t *testing.T) {
		c := cnNew(t)
		c.Close(protocol.CloseNormal, "bye")
		if c.Send(cnFrame(1, false)) || c.Send(cnFrame(1, true)) {
			t.Fatal("Send after Close must return false")
		}
	})
	t.Run("after abort", func(t *testing.T) {
		c := cnNew(t)
		c.Send(cnFrame(5, false))
		c.abort()
		if c.Send(cnFrame(1, false)) {
			t.Fatal("Send after teardown must return false")
		}
		if n, b := c.queued(); n != 0 || b != 0 {
			t.Fatalf("a torn-down connection holds %d frames / %d bytes", n, b)
		}
		if _, closing := c.closeCode(); closing {
			t.Fatal("a teardown without handshake carries no close code")
		}
	})
}

func TestConnCloseReasonStaysValidAndBounded(t *testing.T) {
	c := cnNew(t)
	c.Close(protocol.CloseKicked, strings.Repeat("è", 100)) // 200 bytes
	c.mu.Lock()
	r := c.reason
	c.mu.Unlock()
	if len(r) > closeReasonMax || strings.ToValidUTF8(r, "") != r {
		t.Fatalf("reason %d bytes, valid=%v", len(r), strings.ToValidUTF8(r, "") == r)
	}
}

func TestConnReaderAndWriterExitTogether(t *testing.T) {
	defer goleak.VerifyNone(t, goleak.IgnoreCurrent())
	t.Run("plain finish with a quiet queue", func(t *testing.T) {
		c := cnNew(t)
		c.start()
		c.finish()
		for _, ch := range []chan struct{}{c.writerDone, c.hbDone} {
			select {
			case <-ch:
			default:
				t.Fatal("finish returned while a goroutine is alive")
			}
		}
		if c.clk.Pending() != 0 || c.dl.Pending() != 0 {
			t.Fatalf("timers left: %d + %d", c.clk.Pending(), c.dl.Pending())
		}
	})
	t.Run("a failing writer takes the reader down", func(t *testing.T) {
		c := cnNew(t)
		c.f.blockWrite.Store(true)
		c.start()
		c.Send(cnFrame(1, false))
		cnReceive(t, c.f.writeStarted, "write start")
		readDone := make(chan error, 1)
		go func() { _, err := c.read(c.ctx); readDone <- err }()
		c.dl.Advance(defaultWriteTimeout) // the write deadline fires
		select {
		case err := <-readDone:
			if err == nil {
				t.Fatal("reader returned no error")
			}
		case <-time.After(5 * time.Second):
			t.Fatal("the reader outlived the writer")
		}
		c.finish()
	})
	t.Run("a finished reader stops the writer blocked in Write", func(t *testing.T) {
		c := cnNew(t)
		c.f.blockWrite.Store(true)
		c.start()
		c.Send(cnFrame(1, false))
		cnReceive(t, c.f.writeStarted, "write start")
		c.finish() // not closing: the context is cancelled and the blocked write ends
		select {
		case <-c.writerDone:
		default:
			t.Fatal("writer alive after finish")
		}
	})
}

func TestConnReadAcceptsTextOnly(t *testing.T) {
	c := cnNew(t)
	c.f.reads <- cnRead{typ: websocket.MessageText, data: []byte("{}")}
	if b, err := c.read(c.ctx); err != nil || string(b) != "{}" {
		t.Fatalf("text frame: %q %v", b, err)
	}
	c.f.reads <- cnRead{typ: websocket.MessageBinary, data: []byte{1}}
	if _, err := c.read(c.ctx); !errors.Is(err, errBinaryFrame) {
		t.Fatalf("binary frame: %v", err)
	}
	if code, ok := c.closeCode(); !ok || code != protocol.CloseProtocolError {
		t.Fatalf("binary frame must close with 4000, got %v %v", code, ok)
	}
}

func TestConnPanicsAreContainedAs1011(t *testing.T) {
	t.Run("writer", func(t *testing.T) {
		c := cnNew(t)
		c.f.panicWrite.Store(true)
		c.start()
		c.Send(cnFrame(1, false))
		cnDone(t, c.writerDone, "c.writerDone")
		if code, ok := c.closeCode(); !ok || code != protocol.CloseInternalError {
			t.Fatalf("close %v %v, want 1011", code, ok)
		}
		// The writer died owning the close frame: the guard sends it itself.
		if _, code, calls, _ := c.f.snapshot(); calls != 1 || code != int(protocol.CloseInternalError) {
			t.Fatalf("socket saw %d close frames, code %d: want one 1011", calls, code)
		}
		<-cnClosedCh(c.conn) // the connection was torn down
		if c.Send(cnFrame(1, false)) {
			t.Fatal("Send after a writer panic must fail")
		}
	})
	t.Run("heartbeat", func(t *testing.T) {
		c := cnNew(t)
		c.f.panicPing.Store(true)
		c.start()
		cnWait(t, "ticker", func() bool { return c.clk.Pending() == 1 })
		c.clk.Advance(defaultPingEvery)
		cnWait(t, "1011 close frame", func() bool {
			_, code, calls, _ := c.f.snapshot()
			return calls == 1 && code == int(protocol.CloseInternalError)
		})
		c.finish()
	})
}

// ---- close flush window (02 section 5.2, R9: flush <= 1 s) ----

func TestConnCloseFlushDeadlineDiscardsTheQueueButLetsTheWriteInFlightFinish(t *testing.T) {
	c := cnNew(t)
	c.f.writeGate = make(chan struct{}) // a client that reads slowly: the first write is in flight
	c.start()
	c.Send(cnFrame(1, false))
	cnReceive(t, c.f.writeStarted, "write start")
	for i := 0; i < 5; i++ {
		c.Send(cnFrame(1, false))
	}
	c.Close(protocol.CloseKicked, "kicked")
	c.dl.Advance(defaultCloseFlush - time.Nanosecond)
	if n, _ := c.queued(); n != 5 {
		t.Fatalf("queue %d frames inside the window, want 5", n)
	}
	c.dl.Advance(time.Nanosecond)
	if n, _ := c.queued(); n != 0 {
		t.Fatalf("%d frames still queued after the flush window", n)
	}
	if _, _, calls, _ := c.f.snapshot(); calls != 0 {
		t.Fatal("the close frame went out while a write was in flight")
	}
	close(c.f.writeGate) // the in-flight frame completes, then the close frame follows at once
	cnDone(t, c.writerDone, "writer")
	w, code, calls, _ := c.f.snapshot()
	if calls != 1 || code != int(protocol.CloseKicked) || len(w) != 1 {
		t.Fatalf("close x%d code %d after %d frames: want the in-flight frame, then one 4004", calls, code, len(w))
	}
}

func TestConnCloseFlushDeadlineNeverCancelsAWriteInFlight(t *testing.T) {
	// The library closes the connection when a started write is cancelled; the fake does
	// the same, so a regression towards interrupting the write loses the close frame.
	c := cnNew(t)
	c.f.writeGate = make(chan struct{})
	c.start()
	c.Send(cnFrame(1, false))
	cnReceive(t, c.f.writeStarted, "write start")
	c.Close(protocol.CloseKicked, "kicked")
	c.dl.Advance(defaultCloseFlush)
	c.f.mu.Lock()
	broken := c.f.broken
	c.f.mu.Unlock()
	if broken || c.ctx.Err() != nil {
		t.Fatal("the flush deadline interrupted the write in flight")
	}
	close(c.f.writeGate)
	cnDone(t, c.writerDone, "writer")
	if _, code, calls, _ := c.f.snapshot(); calls != 1 || code != int(protocol.CloseKicked) {
		t.Fatalf("close x%d code %d, want one 4004", calls, code)
	}
}

func TestConnCloseFlushWriteInFlightStillHasItsWriteDeadline(t *testing.T) {
	c := cnNew(t)
	c.f.blockWrite.Store(true) // a stuck socket
	c.start()
	c.Send(cnFrame(1, false))
	cnReceive(t, c.f.writeStarted, "write start")
	c.Close(protocol.CloseKicked, "kicked")
	c.dl.Advance(defaultCloseFlush)
	select {
	case <-c.writerDone:
		t.Fatal("the writer gave up at the end of the flush window")
	default:
	}
	c.dl.Advance(defaultWriteTimeout - defaultCloseFlush) // the write deadline
	cnDone(t, c.writerDone, "writer")
	if _, _, calls, now := c.f.snapshot(); calls != 0 || now == 0 {
		t.Fatalf("Close x%d CloseNow x%d: a stuck socket ends in a teardown", calls, now)
	}
	if code, _ := c.closeCode(); code != protocol.CloseKicked {
		t.Fatalf("the first code wins, got %v", code)
	}
}

func TestConnCloseFlushGivesUpWhenTheCloseFrameCannotPass(t *testing.T) {
	c := cnNew(t)
	c.f.writeGate = make(chan struct{})
	c.f.closeErr = errors.New("stuck")
	c.start()
	c.Send(cnFrame(1, false))
	cnReceive(t, c.f.writeStarted, "write start")
	c.Close(protocol.CloseKicked, "kicked")
	c.dl.Advance(defaultCloseFlush)
	close(c.f.writeGate)
	cnDone(t, c.writerDone, "writer")
	if _, _, calls, now := c.f.snapshot(); calls != 1 || now == 0 {
		t.Fatalf("Close x%d CloseNow x%d: the failed handshake must end in a teardown", calls, now)
	}
	if c.ctx.Err() == nil {
		t.Fatal("connection still alive")
	}
}

func TestConnCloseFlushTimerIsStoppedWithTheConnection(t *testing.T) {
	c := cnNew(t)
	c.Send(cnFrame(1, false))
	c.Close(protocol.CloseNormal, "bye")
	c.start()
	c.finish()
	if c.dl.Pending() != 0 {
		t.Fatalf("%d deadline timers left", c.dl.Pending())
	}
	if w, _, calls, _ := c.f.snapshot(); len(w) != 1 || calls != 1 {
		t.Fatalf("a close inside the window flushes everything: %d frames, close x%d", len(w), calls)
	}
}

// With a fake deadline clock the flush window never ends: the only thing that can stop
// the reader from routing frames after a Close is the reader itself.
func TestConnReaderDiscardsFramesAfterClose(t *testing.T) {
	dl := room.NewFakeClock(time.Unix(1_800_000_000, 0))
	e := newT07(t, func(o *Options) { o.Signaling.OutboundQueue = config.QueueConfig{Messages: 100_000, Bytes: 1 << 30} })
	e.h.deadlines = dl
	c := e.connect()
	e.handshake(c)
	srv := cnServerConn(t, e)
	frame := bytes.Repeat([]byte("x"), 512<<10)
	for i := 0; i < 64; i++ { // the client does not read: the writer stalls
		srv.Send(room.OutboundFrame{Bytes: frame})
	}
	last, still := -1, 0
	cnWait(t, "a stalled writer", func() bool {
		n, _ := srv.queued()
		if n > 0 && n == last {
			still++
		} else {
			still = 0
		}
		last = n
		time.Sleep(time.Millisecond)
		return still >= 50 && dl.Pending() >= 1 // the write deadline of the frame in flight
	})
	srv.Close(protocol.CloseKicked, "kicked")
	for i := 0; i < 3; i++ {
		t07Send(t, c, "session.ping", nil)
	}
	cnWait(t, "3 inbound frames discarded", func() bool { return srv.inboundDropped() == 3 })
	select {
	case r := <-e.router.ch:
		t.Fatalf("a frame was routed after the close was scheduled: %s", r.Env.Type)
	default:
	}
	dl.Advance(defaultCloseFlush)   // the flush window ends: the queue goes, the write in flight stays
	dl.Advance(defaultWriteTimeout) // its deadline ends the stuck connection
	// Under load the "stalled" writer may only have been descheduled: its frame then
	// completes and the close frame meets the library's own (real) 5 s write timeout, so
	// allow more than t07Wait for the session to end.
	deadline := time.Now().Add(3 * t07Wait)
	for e.rooms.count(&e.rooms.ended) != 1 {
		if time.Now().After(deadline) {
			t.Fatal("timeout waiting for session ended")
		}
		time.Sleep(2 * time.Millisecond)
	}
	_ = c.CloseNow()
}

// The client reads slowly: at the end of the flush window a frame is still in flight. It
// must complete and the close frame must follow, so the client sees 4004 and not 1006.
func TestConnCloseFlushSlowReaderStillSeesTheCloseCode(t *testing.T) {
	dl := room.NewFakeClock(time.Unix(1_800_000_000, 0))
	e := newT07(t, func(o *Options) { o.Signaling.OutboundQueue = config.QueueConfig{Messages: 100_000, Bytes: 1 << 30} })
	e.h.deadlines = dl
	c := e.connect()
	e.handshake(c)
	srv := cnServerConn(t, e)
	frame := bytes.Repeat([]byte("x"), 512<<10)
	for i := 0; i < 64; i++ { // the client does not read yet: the writer stalls inside a frame
		srv.Send(room.OutboundFrame{Bytes: frame})
	}
	last, still := -1, 0
	cnWait(t, "a stalled writer", func() bool {
		n, _ := srv.queued()
		if n > 0 && n == last {
			still++
		} else {
			still = 0
		}
		last = n
		time.Sleep(time.Millisecond)
		return still >= 50 && dl.Pending() >= 1 // the write deadline of the frame in flight
	})
	srv.Close(protocol.CloseKicked, "kicked")
	dl.Advance(defaultCloseFlush) // the queue is discarded, the frame in flight is not interrupted
	if n, _ := srv.queued(); n != 0 {
		t.Fatalf("%d frames still queued", n)
	}
	if got := t07Close(c); got != int(protocol.CloseKicked) { // now the client reads it all
		t.Fatalf("client saw %d, want 4004", got)
	}
	t07Eventually(t, "session ended", func() bool { return e.rooms.count(&e.rooms.ended) == 1 })
}

// cnGateCloseSocket holds the close handshake until released, so that a close stays
// pending (the connection open) while the test talks to the reader.
type cnGateCloseSocket struct {
	socket
	started chan struct{}
	release chan struct{}
}

func (s cnGateCloseSocket) Close(code websocket.StatusCode, reason string) error {
	select {
	case s.started <- struct{}{}:
	default:
	}
	<-s.release
	return s.socket.Close(code, reason)
}

func TestConnReaderDiscardsFramesBeforeTheHandshakeAfterClose(t *testing.T) {
	gate := cnGateCloseSocket{started: make(chan struct{}, 1), release: make(chan struct{})}
	var once sync.Once
	releaseGate := func() { once.Do(func() { close(gate.release) }) }
	e := newT07(t)
	t.Cleanup(releaseGate) // registered last, so it runs before the shutdown of the test server
	e.h.wrapSocket = func(s socket) socket { gate.socket = s; return gate }
	c := e.connect()
	e.waitTimers(2) // heartbeat ticker + handshake timer (the ticker may be armed first)
	e.clk.Advance(HandshakeTimeout)
	cnReceive(t, gate.started, "the 4002 close handshake") // closing, but the socket is still open
	t07Send(t, c, "session.hello", t07Hello(1))
	srv := cnServerConn(t, e)
	cnWait(t, "the hello discarded", func() bool { return srv.inboundDropped() == 1 })
	if n := e.h.Sessions().Len(); n != 0 {
		t.Fatalf("%d sessions created by a hello that arrived after the 4002", n)
	}
	releaseGate()
	if code := t07Close(c); code != int(protocol.CloseHandshakeTimeout) {
		t.Fatalf("client saw %d, want 4002", code)
	}
}

// ---- slow consumers ----

func TestSlowConsumerWriteDeadlineClosesWith4008(t *testing.T) {
	c := cnNew(t, func(p *connParams) { p.WriteTimeout = 7 * time.Second })
	c.f.blockWrite.Store(true)
	c.start()
	c.Send(cnFrame(1, false))
	cnReceive(t, c.f.writeStarted, "write start")
	c.dl.Advance(7*time.Second - time.Nanosecond)
	select {
	case <-c.writerDone:
		t.Fatal("the writer gave up before its deadline")
	default:
	}
	c.dl.Advance(time.Nanosecond)
	cnDone(t, c.writerDone, "c.writerDone")
	if code, ok := c.closeCode(); !ok || code != protocol.CloseSlowConsumer {
		t.Fatalf("close %v %v, want 4008", code, ok)
	}
	if _, _, calls, now := c.f.snapshot(); calls != 0 || now == 0 {
		t.Fatalf("a stuck socket gets no close handshake: Close x%d CloseNow x%d", calls, now)
	}
	if c.Send(cnFrame(1, false)) {
		t.Fatal("Send after 4008 must fail")
	}
}

func TestSlowConsumerWriteInterruptedByTeardownIsNotSlow(t *testing.T) {
	c := cnNew(t)
	c.f.blockWrite.Store(true)
	c.start()
	c.Send(cnFrame(1, false))
	cnReceive(t, c.f.writeStarted, "write start")
	c.abort()
	cnDone(t, c.writerDone, "c.writerDone")
	if code, ok := c.closeCode(); ok {
		t.Fatalf("an interrupted write is not a slow consumer, got close %v", code)
	}
}

func TestSlowConsumerOverflowSendsCloseWithoutDrainingTheQueue(t *testing.T) {
	c := cnNew(t, func(p *connParams) { p.MaxMessages = 4 })
	c.f.writeGate = make(chan struct{})
	c.start()
	c.Send(cnFrame(1, false))
	cnReceive(t, c.f.writeStarted, "first write") // the writer now holds frame 1 and is stalled
	for i := 0; i < 4; i++ {
		if !c.Send(cnFrame(1, false)) {
			t.Fatalf("frame %d refused", i)
		}
	}
	if c.Send(cnFrame(1, false)) {
		t.Fatal("overflow must return false")
	}
	close(c.f.writeGate)
	cnWait(t, "close frame", func() bool { _, _, calls, _ := c.f.snapshot(); return calls == 1 })
	w, code, _, _ := c.f.snapshot()
	if code != int(protocol.CloseSlowConsumer) || len(w) != 1 {
		t.Fatalf("close %d after %d frames: want 4008 right after the frame already in flight", code, len(w))
	}
}

func TestSlowConsumerNeverBlocksTheCaller(t *testing.T) {
	c := cnNew(t, func(p *connParams) { p.MaxMessages = 8 })
	c.f.blockWrite.Store(true) // a socket that never accepts a byte
	c.start()
	done := make(chan struct{})
	go func() {
		defer close(done)
		for i := 0; i < 1000; i++ {
			c.Send(cnFrame(10, i%3 == 0))
		}
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("Send blocked on a stalled client")
	}
	if code, ok := c.closeCode(); !ok || code != protocol.CloseSlowConsumer {
		t.Fatalf("close %v %v", code, ok)
	}
}

// ---- heartbeat ----

func TestHeartbeatPingsEveryInterval(t *testing.T) {
	c := cnNew(t)
	c.start()
	cnWait(t, "ticker", func() bool { return c.clk.Pending() == 1 })
	c.clk.Advance(defaultPingEvery - time.Nanosecond)
	if n := c.f.pings.Load(); n != 0 {
		t.Fatalf("%d pings before the interval", n)
	}
	for want := int32(1); want <= 3; want++ {
		c.clk.Advance(defaultPingEvery)
		cnWait(t, fmt.Sprintf("ping %d", want), func() bool { return c.f.pings.Load() >= want })
	}
	if c.isClosing() || c.ctx.Err() != nil {
		t.Fatal("answered pings must not end the connection")
	}
}

func TestHeartbeatTimeoutTearsDownWithoutCloseHandshake(t *testing.T) {
	c := cnNew(t, func(p *connParams) { p.PongTimeout = 10 * time.Second })
	c.f.blockPing.Store(true)
	c.start()
	cnWait(t, "ticker", func() bool { return c.clk.Pending() == 1 })
	c.clk.Advance(defaultPingEvery)
	cnReceive(t, c.f.pingStarted, "ping")
	c.dl.Advance(10*time.Second - time.Nanosecond)
	if c.ctx.Err() != nil {
		t.Fatal("torn down before the pong deadline")
	}
	c.dl.Advance(time.Nanosecond)
	cnDone(t, c.hbDone, "c.hbDone")
	cnDone(t, c.writerDone, "c.writerDone")
	if c.ctx.Err() == nil {
		t.Fatal("a missed pong must end the connection")
	}
	if _, _, calls, now := c.f.snapshot(); calls != 0 || now == 0 {
		t.Fatalf("no close handshake on a dead peer: Close x%d CloseNow x%d", calls, now)
	}
	if code, ok := c.closeCode(); ok {
		t.Fatalf("a dead peer carries no close code (the session enters grace), got %v", code)
	}
}

func TestHeartbeatFailureWhileWriterIsBlocked(t *testing.T) {
	defer goleak.VerifyNone(t, goleak.IgnoreCurrent())
	c := cnNew(t)
	c.f.blockWrite.Store(true)
	c.f.pingErr = errors.New("broken pipe")
	c.start()
	c.Send(cnFrame(1, false))
	cnReceive(t, c.f.writeStarted, "write start")
	cnWait(t, "ticker", func() bool { return c.clk.Pending() == 1 })
	c.clk.Advance(defaultPingEvery)
	// The write deadline never fires (the deadline clock is not advanced): only the
	// heartbeat can free the writer.
	select {
	case <-c.writerDone:
	case <-time.After(5 * time.Second):
		t.Fatal("a failed ping must free a writer blocked in Write")
	}
	cnDone(t, c.hbDone, "c.hbDone")
	if code, ok := c.closeCode(); ok {
		t.Fatalf("the writer was interrupted, not slow: close %v", code)
	}
}

func TestHeartbeatFailureDuringCloseKeepsTheHandshake(t *testing.T) {
	c := cnNew(t)
	c.f.pingErr = errors.New("late")
	c.Close(protocol.CloseKicked, "kicked")
	if c.ping() {
		t.Fatal("ping must report the failure")
	}
	if c.ctx.Err() != nil || c.isClosing() == false {
		t.Fatal("a close in progress must not be cut short by the heartbeat")
	}
}

func TestHeartbeatStopsWithTheConnection(t *testing.T) {
	c := cnNew(t)
	c.start()
	cnWait(t, "ticker", func() bool { return c.clk.Pending() == 1 })
	c.finish()
	if c.clk.Pending() != 0 {
		t.Fatal("the ticker outlived the connection")
	}
}

// ---- through a real WebSocket ----

// serverConn returns the only live server-side connection of the handler.
func cnServerConn(t *testing.T, e *t07Env) *conn {
	t.Helper()
	var c *conn
	t07Eventually(t, "server connection", func() bool {
		e.h.mu.Lock()
		defer e.h.mu.Unlock()
		for k := range e.h.conns {
			c = k
		}
		return len(e.h.conns) == 1
	})
	return c
}

func TestCloseCodesReachTheClientAndDecideTheSessionsFate(t *testing.T) {
	cases := []struct {
		code protocol.CloseCode
		ends bool // the session ends at once (no grace)
	}{
		{protocol.CloseKicked, true}, {protocol.CloseBanned, true}, {protocol.CloseRoomClosed, true},
		{protocol.CloseAbuse, true}, {protocol.CloseServerShutdown, true}, {protocol.CloseNormal, true},
		{protocol.CloseSuperseded, false}, {protocol.CloseSlowConsumer, false}, {protocol.CloseInternalError, false},
	}
	for _, tc := range cases {
		t.Run(fmt.Sprintf("%d", tc.code), func(t *testing.T) {
			e := newT07(t)
			c := e.connect()
			e.handshake(c)
			srv := cnServerConn(t, e)
			srv.Close(tc.code, tc.code.Name())
			if got := t07Close(c); got != int(tc.code) {
				t.Fatalf("client saw %d, want %d", got, tc.code)
			}
			if tc.ends {
				t07Eventually(t, "session ended", func() bool { return e.rooms.count(&e.rooms.ended) == 1 })
				if n := e.rooms.count(&e.rooms.lost); n != 0 {
					t.Fatalf("%d ConnectionLost for a finished session", n)
				}
				return
			}
			t07Eventually(t, "grace", func() bool { return e.rooms.count(&e.rooms.lost) == 1 })
			if n := e.rooms.count(&e.rooms.ended); n != 0 {
				t.Fatalf("%d SessionEnded for a resumable close", n)
			}
		})
	}
}

func TestCloseCodesChosenByTheClient(t *testing.T) {
	t.Run("1000 and 1001 end the session without grace", func(t *testing.T) {
		for _, code := range []websocket.StatusCode{websocket.StatusNormalClosure, websocket.StatusGoingAway} {
			e := newT07(t)
			c := e.connect()
			e.handshake(c)
			if err := c.Close(code, "bye"); err != nil {
				t.Logf("close: %v", err)
			}
			t07Eventually(t, "session ended", func() bool { return e.rooms.count(&e.rooms.ended) == 1 })
			if n := e.rooms.count(&e.rooms.lost); n != 0 {
				t.Fatalf("code %d: %d ConnectionLost", code, n)
			}
		}
	})
	t.Run("a dropped TCP connection enters grace", func(t *testing.T) {
		e := newT07(t)
		c := e.connect()
		_, w := e.handshake(c)
		_ = c.CloseNow()
		t07Eventually(t, "grace", func() bool { return e.rooms.count(&e.rooms.lost) == 1 })
		if n := e.rooms.count(&e.rooms.ended); n != 0 {
			t.Fatalf("%d SessionEnded for a network loss", n)
		}
		if s := e.h.Sessions().Get(w.SessionID); s == nil || !s.InGrace() {
			t.Fatal("the session must be resumable")
		}
	})
}

func TestCloseCodesBinaryFrameIs4000(t *testing.T) {
	e := newT07(t)
	c := e.connect()
	e.handshake(c)
	t07Raw(t, c, websocket.MessageBinary, []byte{0, 1, 2})
	if code := t07Close(c); code != int(protocol.CloseProtocolError) {
		t.Fatalf("close %d, want 4000", code)
	}
	t07Eventually(t, "session ended", func() bool { return e.rooms.count(&e.rooms.ended) == 1 })
}

func TestCloseCodesBinaryFrameBeforeHandshakeIs4000(t *testing.T) {
	e := newT07(t)
	c := e.connect()
	t07Raw(t, c, websocket.MessageBinary, []byte{0})
	if code := t07Close(c); code != int(protocol.CloseProtocolError) {
		t.Fatalf("close %d, want 4000", code)
	}
}

func TestCloseCodesReadLimit(t *testing.T) {
	t.Run("default limit is 1 MiB + 16 KiB: one byte more closes with 1009 and the session enters grace", func(t *testing.T) {
		const limit = 1_064_960
		e := newT07(t)
		c := e.connect()
		e.handshake(c)
		if got := e.h.maxFrame(); got != limit {
			t.Fatalf("maxFrame %d, want %d", got, limit)
		}
		// Exactly at the limit the frame is read (and rejected as a malformed envelope).
		t07Raw(t, c, websocket.MessageText, bytes.Repeat([]byte("x"), limit))
		if env := t07Read(t, c); env.Type != "session.error" {
			t.Fatalf("got %s", env.Type)
		}
		t07Raw(t, c, websocket.MessageText, bytes.Repeat([]byte("x"), limit+1))
		if code := t07Close(c); code != int(protocol.CloseMessageTooBig) {
			t.Fatalf("close %d, want 1009", code)
		}
		t07Eventually(t, "grace", func() bool { return e.rooms.count(&e.rooms.lost) == 1 })
		if n := e.rooms.count(&e.rooms.ended); n != 0 {
			t.Fatalf("%d SessionEnded: 1009 is resumable", n)
		}
		// The library sent the close itself: afterConn must still name it 1009 (not -1).
		t07Eventually(t, "close_code 1009 in the log", func() bool { return strings.Contains(e.logs.String(), `"close_code":1009`) })
	})
	t.Run("the configured limit applies", func(t *testing.T) {
		e := newT07(t, func(o *Options) { o.Signaling.MaxFrameBytes = 4096 })
		c := e.connect()
		e.handshake(c)
		t07Raw(t, c, websocket.MessageText, bytes.Repeat([]byte("x"), 4097))
		if code := t07Close(c); code != int(protocol.CloseMessageTooBig) {
			t.Fatalf("close %d, want 1009", code)
		}
	})
}

func TestCloseCodesWriteTimeoutIs4008ThroughTheHandler(t *testing.T) {
	// A client that stops reading: the server's writes fill the socket buffers and then
	// block. The deadline clock is fake, so the test decides when the 10 s elapse.
	dl := room.NewFakeClock(time.Unix(1_800_000_000, 0))
	e := newT07(t, func(o *Options) { o.Signaling.OutboundQueue = config.QueueConfig{Messages: 100_000, Bytes: 1 << 30} })
	e.h.deadlines = dl
	c := e.connect()
	e.handshake(c)
	srv := cnServerConn(t, e)
	frame := bytes.Repeat([]byte("x"), 512<<10)
	for i := 0; i < 64; i++ { // 32 MiB: more than the socket buffers of both ends can hold
		srv.Send(room.OutboundFrame{Bytes: frame})
	}
	// Wait until the writer is stuck: frames are queued and the queue no longer shrinks.
	last, still := -1, 0
	cnWait(t, "a stalled writer", func() bool {
		n, _ := srv.queued()
		if n > 0 && n == last {
			still++
		} else {
			still = 0
		}
		last = n
		time.Sleep(time.Millisecond)
		return still >= 50 && dl.Pending() == 1
	})
	dl.Advance(defaultWriteTimeout)
	t07Eventually(t, "4008", func() bool { code, ok := srv.closeCode(); return ok && code == protocol.CloseSlowConsumer })
	t07Eventually(t, "grace", func() bool { return e.rooms.count(&e.rooms.lost) == 1 })
	if n := e.rooms.count(&e.rooms.ended); n != 0 {
		t.Fatalf("%d SessionEnded: 4008 is resumable", n)
	}
	_ = c.CloseNow()
}

// cnPanicSocket panics in Write once armed.
type cnPanicSocket struct {
	socket
	armed *atomic.Bool
}

func (s cnPanicSocket) Write(ctx context.Context, typ websocket.MessageType, p []byte) error {
	if s.armed.Load() {
		panic("write boom")
	}
	return s.socket.Write(ctx, typ, p)
}

func TestCloseCodesWriterPanicReachesTheClientAs1011(t *testing.T) {
	var armed atomic.Bool
	e := newT07(t)
	e.h.wrapSocket = func(s socket) socket { return cnPanicSocket{socket: s, armed: &armed} }
	c := e.connect()
	e.handshake(c)
	armed.Store(true)
	cnServerConn(t, e).Send(room.OutboundFrame{Bytes: []byte(`{"id":"x","type":"session.pong"}`)})
	if code := t07Close(c); code != int(protocol.CloseInternalError) {
		t.Fatalf("client saw %d, want 1011", code)
	}
	t07Eventually(t, "grace", func() bool { return e.rooms.count(&e.rooms.lost) == 1 })
}

func TestHeartbeatThroughTheHandler(t *testing.T) {
	setup := func(t *testing.T) (*t07Env, *room.FakeClock) {
		dl := room.NewFakeClock(time.Unix(1_800_000_000, 0))
		e := newT07(t, func(o *Options) { o.Signaling.PingInterval = config.Duration(15 * time.Second) })
		e.h.deadlines = dl
		return e, dl
	}
	t.Run("a client that answers pings stays connected", func(t *testing.T) {
		e, dl := setup(t)
		c := e.connect()
		_, w := e.handshake(c)
		e.settled(c)
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		go func() { // the library answers pings while a Read is pending
			for {
				if _, _, err := c.Read(ctx); err != nil {
					return
				}
			}
		}()
		e.waitTimers(2) // idle timer + heartbeat ticker
		for i := 0; i < 3; i++ {
			e.clk.Advance(15 * time.Second)
			t07Eventually(t, "ping settled", func() bool { return dl.Pending() == 0 })
		}
		if n := e.rooms.count(&e.rooms.lost); n != 0 {
			t.Fatalf("%d ConnectionLost for a healthy client", n)
		}
		t07Send(t, c, "session.ping", nil)
		if r := t07Next(t, e); r.Sess.ID() != w.SessionID {
			t.Fatal("the connection must still route frames")
		}
	})
	t.Run("a client that does not answer is dropped into grace", func(t *testing.T) {
		e, dl := setup(t)
		c := e.connect()
		_, w := e.handshake(c) // from now on the client never reads: no pong
		e.settled(c)
		// Both must hold before the clocks move (under a saturated CPU they may not yet): the heartbeat
		// goroutine has armed its ticker (it does so itself, after c.start), and the write deadline of
		// the welcome has been released. Otherwise the 15 s tick is missed, or the one pending
		// deadline that "ping in flight" waits for is the welcome's and the pong timer is never fired.
		e.waitTimers(2) // idle timer + heartbeat ticker
		t07Eventually(t, "welcome write settled", func() bool { return dl.Pending() == 0 })
		e.clk.Advance(15 * time.Second)
		t07Eventually(t, "ping in flight", func() bool { return dl.Pending() == 1 })
		dl.Advance(defaultPongTimeout)
		t07Eventually(t, "grace", func() bool { return e.rooms.count(&e.rooms.lost) == 1 })
		if s := e.h.Sessions().Get(w.SessionID); s == nil || !s.InGrace() {
			t.Fatal("the session must be resumable after a missed pong")
		}
		if n := e.rooms.count(&e.rooms.ended); n != 0 {
			t.Fatalf("%d SessionEnded", n)
		}
		_ = c.CloseNow()
	})
}

// The leak check of the whole package is TestMain (goleak): a connection goroutine that
// outlives Shutdown fails the run.
func TestConnHandlerShutdownClosesEveryConnectionWith4010(t *testing.T) {
	e := newT07(t)
	var cs []*websocket.Conn
	for i := 0; i < 3; i++ {
		c := e.connect()
		e.handshake(c)
		cs = append(cs, c)
	}
	codes := make(chan int, len(cs))
	for _, c := range cs {
		go func() { codes <- t07Close(c) }() // clients read, so the close handshakes complete
	}
	sctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- e.h.Shutdown(sctx) }()
	for stop := false; !stop; {
		select {
		case err := <-done:
			if err != nil {
				t.Fatal(err)
			}
			stop = true
		case <-time.After(2 * time.Millisecond):
			e.clk.Advance(ShutdownFlush)
		}
	}
	for range cs {
		if code := <-codes; code != int(protocol.CloseServerShutdown) {
			t.Fatalf("close %d, want 4010", code)
		}
	}
}
