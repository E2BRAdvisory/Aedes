package signaling

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/netip"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/coder/websocket"

	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// Connection I/O (P2-T08, 02 sections 1.5, 1.7, 1.8, 4.4).
//
// One conn is one accepted WebSocket and implements room.PeerConn. Three goroutines
// serve it, all bound to the connection context:
//
//   - the reader is the goroutine of Handler.serve (it calls read in a loop, runs the
//     validation pipeline and the router, and processes messages strictly in order);
//   - the writer drains the bounded outbound queue and is the only goroutine that
//     writes to the socket (and the only one that sends the close frame);
//   - the heartbeat pings every PingInterval and tears a dead connection down.
//
// finish (called by the reader on its way out) waits for the other two, so a connection
// never leaves a goroutine behind. The hub only ever calls Send and Close, which take a
// short mutex and never touch the network.

var errBinaryFrame = errors.New("signaling: binary frame")

// closeReasonMax is the longest close reason a control frame can carry (125 - 2 bytes code).
const closeReasonMax = 123

// socket is the part of *websocket.Conn that conn uses; tests substitute it.
type socket interface {
	Read(ctx context.Context) (websocket.MessageType, []byte, error)
	Write(ctx context.Context, typ websocket.MessageType, p []byte) error
	Ping(ctx context.Context) error
	Close(code websocket.StatusCode, reason string) error
	CloseNow() error
	SetReadLimit(n int64)
}

// queuedFrame is one entry of the outbound queue. b is shared with the other recipients
// of a broadcast and is never modified.
type queuedFrame struct {
	b         []byte
	droppable bool
	// relay: the copy of a relay (room.OutboundFrame.Relay, never droppable): what the grace buffer keeps for a
	// session that loses its connection, and what is counted as lost when this connection cannot deliver it.
	relay bool
}

// connParams are the knobs of a connection; zero values take the defaults of 02.
type connParams struct {
	ID  room.ConnID
	IP  netip.Addr
	Log *slog.Logger
	// Clock drives the heartbeat ticker.
	Clock room.Clock
	// DeadlineClock drives the write and ping deadlines, which bound a blocked socket
	// operation and so default to real time (room.RealClock) even when Clock is a fake.
	DeadlineClock room.Clock

	MaxMessages  int
	MaxBytes     int
	WriteTimeout time.Duration
	PingEvery    time.Duration
	PongTimeout  time.Duration
	// CloseFlush bounds how long a scheduled close waits for the queued frames to drain
	// (02 section 5.2 / R9: flush <= 1 s); 0 = 1 s. A write already in flight still gets
	// its WriteTimeout (see flushExpired for the worst case).
	CloseFlush time.Duration
}

// defaultCloseFlush is the total time a Close may spend flushing the queue.
const defaultCloseFlush = time.Second

// conn is the connection. Its queue is one FIFO (frames reach the client in the order
// the hub enqueued them: an ai.done must never overtake the ai.chunk frames before it)
// whose entries belong to one of two lanes, droppable and non-droppable, accounted
// separately so that overflow evicts the droppable lane first, oldest entry first.
type conn struct {
	id     room.ConnID
	ws     socket
	ip     netip.Addr
	log    *slog.Logger
	clock  room.Clock
	dlClk  room.Clock
	ctx    context.Context
	cancel context.CancelFunc

	maxMsgs      int
	maxBytes     int
	writeTimeout time.Duration
	pingEvery    time.Duration
	pongTimeout  time.Duration
	closeFlush   time.Duration

	mu         sync.Mutex
	q          []queuedFrame
	qBytes     int
	nDroppable int    // droppable entries currently queued
	dropped    uint64 // droppable frames discarded under backpressure
	closing    bool   // a close frame is (to be) sent: Send refuses
	dead       bool   // torn down without a handshake: nothing more is sent
	flushTimer room.Timer
	inDropped  atomic.Uint64 // inbound frames discarded after a close was scheduled
	code       protocol.CloseCode
	reason     string
	// fb receives what is sent after the connection ended, once it is no longer the connection of its session
	// (divert): the grace buffer of the session, so that a relay sent between the death of the connection (or its
	// replacement by a resume) and the moment the hub learns of it is not lost. Guarded by mu.
	fb *room.GraceSink
	// lostRelay: a relay that this connection could not deliver and could not hand over (refused while closing,
	// discarded with the queue, failed write). The next grace buffer starts truncated when it is set. Guarded by mu.
	lostRelay bool
	// endReq: the room layer asked for the end of the session behind this connection (EndSession); the first
	// code on the wire stays what it was, but the session is not resumable. Guarded by mu.
	endReq bool

	wake       chan struct{}
	writerDone chan struct{}
	hbDone     chan struct{}
	startOnce  sync.Once
	started    bool // only touched by the reader goroutine
	abortOnce  sync.Once
}

func newConn(ctx context.Context, cancel context.CancelFunc, ws socket, p connParams) *conn {
	c := &conn{
		id: p.ID, ws: ws, ip: p.IP, log: p.Log, clock: p.Clock, dlClk: p.DeadlineClock, ctx: ctx, cancel: cancel,
		maxMsgs: p.MaxMessages, maxBytes: p.MaxBytes,
		writeTimeout: p.WriteTimeout, pingEvery: p.PingEvery, pongTimeout: p.PongTimeout, closeFlush: p.CloseFlush,
		wake: make(chan struct{}, 1), writerDone: make(chan struct{}), hbDone: make(chan struct{}),
	}
	if c.id == "" {
		c.id = room.ConnID(logging.NewID())
	}
	if c.log == nil {
		c.log = slog.New(slog.DiscardHandler)
	}
	if c.clock == nil {
		c.clock = room.RealClock{}
	}
	if c.dlClk == nil {
		c.dlClk = room.RealClock{}
	}
	if c.maxMsgs <= 0 {
		c.maxMsgs = 512
	}
	if c.maxBytes <= 0 {
		c.maxBytes = 4 << 20
	}
	if c.writeTimeout <= 0 {
		c.writeTimeout = defaultWriteTimeout
	}
	if c.pingEvery <= 0 {
		c.pingEvery = defaultPingEvery
	}
	if c.pongTimeout <= 0 {
		c.pongTimeout = defaultPongTimeout
	}
	if c.closeFlush <= 0 {
		c.closeFlush = defaultCloseFlush
	}
	return c
}

// ID implements room.PeerConn.
func (c *conn) ID() room.ConnID { return c.id }

// RemoteIP implements room.PeerConn.
func (c *conn) RemoteIP() netip.Addr { return c.ip }

func (c *conn) logger() *slog.Logger { return logging.FromContext(c.ctx, c.log) }

// ---- outbound queue ----

// Send implements room.PeerConn: it never blocks. When the queue (512 messages or 4 MiB,
// whichever comes first) is full, droppable frames are discarded oldest first; if that is
// not enough the connection is closed with 4008 and Send returns false (a droppable frame
// that still does not fit is dropped and counts as handled). After Close, a teardown or an
// overflow Send returns false. f.Bytes is shared with other recipients: it is only read.
func (c *conn) Send(f room.OutboundFrame) bool {
	n := len(f.Bytes)
	if n == 0 || n > protocol.OutboundEnvelopeMaxBytes {
		return false // a frame over 1 MiB is a server bug; the caller logs it
	}
	c.mu.Lock()
	if fb := c.fb; fb != nil && f.Relay && !f.Droppable {
		// Handed over to the grace buffer of the session (divert): a relay never waits in a queue that nobody
		// will deliver (the reader is gone, the session has a newer connection): it goes where the resume will find it.
		c.mu.Unlock()
		return fb.Send(f)
	}
	if c.closing || c.dead {
		fb := c.fb
		if fb == nil && f.Relay && !f.Droppable {
			c.lostRelay = true
		}
		c.mu.Unlock()
		if fb != nil {
			return fb.Send(f)
		}
		return false
	}
	for c.nDroppable > 0 && c.fullLocked(n) {
		c.dropOldestDroppableLocked()
	}
	if c.fullLocked(n) {
		if f.Droppable {
			c.dropped++
			c.mu.Unlock()
			return true
		}
		// A client that cannot keep up with the frames that must not be lost is cut off. What
		// is queued is of no use to it (a resume starts from a fresh snapshot), and keeping it
		// would delay the close frame behind a stalled socket.
		c.closeLocked(protocol.CloseSlowConsumer, "slow_consumer")
		c.discardLocked()
		fb := c.fb
		if fb == nil && f.Relay {
			c.lostRelay = true
		}
		c.mu.Unlock()
		c.signal()
		if fb != nil && f.Relay {
			return fb.Send(f) // the connection was already handed over: the relay is kept for the resume
		}
		return false
	}
	c.q = append(c.q, queuedFrame{b: f.Bytes, droppable: f.Droppable, relay: f.Relay && !f.Droppable})
	c.qBytes += n
	if f.Droppable {
		c.nDroppable++
	}
	c.mu.Unlock()
	c.signal()
	return true
}

// divert hands the connection over to sink, the grace buffer of its session (P2-T14): the session has a
// grace (Detach) or a newer connection (Resume), and whatever the hub still sends here must not be lost. From now on
// every relay sent to this connection goes to sink, whatever its state (the reader is gone: nothing would
// deliver it), and the relays still in the queue (never written) move to it now, in order. The other frames behave
// as before: a live connection queues them (the session.error that tells a superseded tab why it is closed still
// reaches it), a closing one refuses them. It reports whether this connection has lost a relay before (the grace buffer then
// starts truncated) and whether the room layer already asked for the end of the session (the caller ends it).
func (c *conn) divert(sink *room.GraceSink) (lostRelay, endRequested bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.fb = sink
	c.moveRelaysLocked()
	return c.lostRelay, c.endReq
}

// moveRelaysLocked moves the relays of the queue to the grace buffer (c.fb must be set).
func (c *conn) moveRelaysLocked() {
	keep := c.q[:0]
	for _, e := range c.q {
		if e.relay {
			c.qBytes -= len(e.b)
			c.fb.Send(room.OutboundFrame{Bytes: e.b, Relay: true})
			continue
		}
		keep = append(keep, e)
	}
	clear(c.q[len(keep):])
	c.q = keep
}

// Drain implements the drain the hub asks of the connection a member had: after divert, what the grace buffer holds
// (a resume that finds the hub still holding this connection, never told of its loss, replays it).
func (c *conn) Drain() (frames []room.OutboundFrame, truncated, lost bool) {
	c.mu.Lock()
	fb := c.fb
	c.mu.Unlock()
	if fb == nil {
		return nil, false, false
	}
	return fb.Drain()
}

// EndSession implements room.SessionEnder: the room layer ends the session behind this connection (a kick, a ban,
// the time limit, the duplicate-session policy). The connection is closed with code if it is not closing already
// (the first code on the wire wins, as for any Close), and in every case the session is NOT resumable: Detach
// (SessionRegistry) sees the request through divert and ends the session instead of giving it a grace; if the
// connection was handed over to a grace buffer already, the request goes to it.
func (c *conn) EndSession(code protocol.CloseCode, reason string) {
	c.mu.Lock()
	c.endReq = true
	fb := c.fb
	c.closeLocked(code, reason)
	c.mu.Unlock()
	c.signal()
	if fb != nil {
		fb.EndSession(code, reason)
	}
}

// endRequested reports whether EndSession was called on this connection.
func (c *conn) endRequested() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.endReq
}

func (c *conn) fullLocked(n int) bool {
	return len(c.q) >= c.maxMsgs || c.qBytes+n > c.maxBytes
}

func (c *conn) dropOldestDroppableLocked() {
	for i := range c.q {
		if c.q[i].droppable {
			c.qBytes -= len(c.q[i].b)
			c.nDroppable--
			c.dropped++
			copy(c.q[i:], c.q[i+1:])
			c.q[len(c.q)-1] = queuedFrame{}
			c.q = c.q[:len(c.q)-1]
			return
		}
	}
}

// discardLocked empties the queue. The relays in it are handed to the grace buffer when the connection has one
// (divert), else counted as lost (the next grace buffer starts truncated).
func (c *conn) discardLocked() {
	for _, e := range c.q { // a relay still here was never handed over (divert moves them): it is lost
		if e.relay {
			c.lostRelay = true
			break
		}
	}
	clear(c.q)
	c.q, c.qBytes, c.nDroppable = nil, 0, 0
}

// queued reports the queue occupancy (tests and diagnostics).
func (c *conn) queued() (msgs, bytes int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.q), c.qBytes
}

// QueueDepth implements room.QueueDepther: the occupancy of the outbound queue, which the hub reads to pace
// bulk deliveries (whiteboard snapshot) to the speed of this client.
func (c *conn) QueueDepth() (msgs, bytes int) { return c.queued() }

// droppedFrames is the number of droppable frames discarded under backpressure.
func (c *conn) droppedFrames() uint64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.dropped
}

// ---- close ----

// Close implements room.PeerConn: it schedules a close frame after the frames already
// queued; idempotent (the first code wins) and non-blocking.
func (c *conn) Close(code protocol.CloseCode, reason string) {
	c.mu.Lock()
	c.closeLocked(code, reason)
	c.mu.Unlock()
	c.signal()
}

func (c *conn) closeLocked(code protocol.CloseCode, reason string) {
	if c.closing || c.dead {
		return
	}
	c.closing = true
	c.code = code
	c.reason = truncateUTF8(reason, closeReasonMax)
	// The frames queued before the close get closeFlush to reach the client, no more: a
	// client that reads slowly must not keep a closed connection (and the frames it still
	// sends) alive. The callback takes c.mu only after the clock released its own lock.
	c.flushTimer = c.dlClk.AfterFunc(c.closeFlush, c.flushExpired)
}

// flushExpired ends the flush window of a scheduled close: what is still queued is
// discarded, so that the close frame follows the write already in flight.
//
// The write in flight is deliberately NOT interrupted: in coder/websocket cancelling the
// context of a write that has started closes the whole net.Conn, and the close frame
// (which the client needs in order to see 4004/4008 instead of 1006) could not be sent.
// It finishes within the write deadline (a stuck socket ends in 4008 and a teardown as
// usual). The worst case for a Close to reach the client is therefore the flush window
// (1 s) + one write in flight (writeTimeout, 10 s) + the library's close handshake (up to
// 10 s: 5 s to write the close frame, 5 s to wait for the peer's).
func (c *conn) flushExpired() {
	c.mu.Lock()
	if c.dead {
		c.mu.Unlock()
		return
	}
	c.discardLocked()
	c.mu.Unlock()
	c.signal()
}

// noteInboundDropped counts a frame the reader discarded because a close is pending.
func (c *conn) noteInboundDropped() { c.inDropped.Add(1) }

// inboundDropped is the number of inbound frames discarded after a close was scheduled.
func (c *conn) inboundDropped() uint64 { return c.inDropped.Load() }

// truncateUTF8 cuts s to at most n bytes without splitting a rune.
func truncateUTF8(s string, n int) string {
	if len(s) <= n {
		return s
	}
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return s[:n]
}

// closeCode returns the code the server chose, if any.
func (c *conn) closeCode() (protocol.CloseCode, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.code, c.closing
}

func (c *conn) isClosing() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.closing || c.dead
}

func (c *conn) signal() {
	select {
	case c.wake <- struct{}{}:
	default:
	}
}

// closeDirect accepts-then-closes before the writer exists (4001, 4003).
func (c *conn) closeDirect(code protocol.CloseCode, reason string) {
	c.mu.Lock()
	c.closeLocked(code, reason)
	c.mu.Unlock()
	if err := c.ws.Close(websocket.StatusCode(code), truncateUTF8(reason, closeReasonMax)); err != nil {
		c.logger().Debug("signaling: close handshake incomplete", slog.Int("close_code", int(code)))
	}
	c.abort()
}

// abort tears the connection down without a close handshake (dead peer, failed write,
// end of life). It is idempotent, discards the queue and wakes every goroutine.
func (c *conn) abort() {
	c.abortOnce.Do(func() {
		c.mu.Lock()
		c.dead = true
		c.discardLocked()
		ft := c.flushTimer
		c.mu.Unlock()
		if ft != nil {
			ft.Stop()
		}
		c.cancel()
		_ = c.ws.CloseNow() // already closed is the usual outcome
	})
}

// guard is deferred at the top of every connection goroutine: a panic is logged by type
// only, the connection is closed with 1011 (02 section 1.8) and the process survives.
// fatal also tears the socket down (the goroutine that failed was the writer, which owns
// the close frame).
func (c *conn) guard(who string, fatal bool) {
	p := recover()
	if p == nil {
		return
	}
	c.logger().Error("signaling: panic in connection goroutine", slog.String("goroutine", who), slog.String("panic_type", fmt.Sprintf("%T", p)))
	c.Close(protocol.CloseInternalError, "internal_error")
	if fatal {
		// The writer owned the close frame and is gone: nobody else writes, so send it here
		// (the code already chosen wins when a close was pending) before tearing down.
		c.mu.Lock()
		code, reason, live := c.code, c.reason, !c.dead
		c.mu.Unlock()
		if live {
			_ = c.ws.Close(websocket.StatusCode(code), reason) // an incomplete handshake is not actionable
		}
		c.abort()
	}
}

// ---- reader ----

// read returns the next text frame; a binary frame closes the connection with 4000.
func (c *conn) read(ctx context.Context) ([]byte, error) {
	typ, data, err := c.ws.Read(ctx)
	if err != nil {
		return nil, err
	}
	if typ != websocket.MessageText {
		c.Close(protocol.CloseProtocolError, "protocol_error")
		return nil, errBinaryFrame
	}
	return data, nil
}

// start launches the writer and the heartbeat goroutines (once).
func (c *conn) start() {
	c.startOnce.Do(func() {
		c.started = true
		go c.writeLoop()
		go c.heartbeat()
	})
}

// finish ends the connection's goroutines and the socket. If a close frame is pending the
// writer sends it first (the library bounds the close handshake to 10 s); otherwise the
// goroutines are stopped at once.
func (c *conn) finish() {
	if !c.started {
		c.abort()
		return
	}
	if !c.isClosing() {
		c.cancel()
	}
	<-c.writerDone
	c.cancel()
	<-c.hbDone
	c.abort()
}

// ---- writer ----

type nextKind int

const (
	nextEmpty nextKind = iota
	nextFrame
	nextClose
)

func (c *conn) next() (queuedFrame, nextKind) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.q) > 0 {
		f := c.q[0]
		c.q[0] = queuedFrame{}
		c.q = c.q[1:]
		c.qBytes -= len(f.b)
		if f.droppable {
			c.nDroppable--
		}
		return f, nextFrame
	}
	if c.closing && !c.dead {
		return queuedFrame{}, nextClose
	}
	return queuedFrame{}, nextEmpty
}

func (c *conn) writeLoop() {
	defer close(c.writerDone)
	defer c.guard("writer", true)
	for {
		if c.ctx.Err() != nil {
			return
		}
		f, kind := c.next()
		switch kind {
		case nextFrame:
			if slow, err := c.writeFrame(f.b); err != nil {
				if f.relay { // maybe written, maybe not: hand it over (at least once) or count it as lost
					c.mu.Lock()
					if c.fb != nil {
						c.fb.Send(room.OutboundFrame{Bytes: f.b, Relay: true})
					} else {
						c.lostRelay = true
					}
					c.mu.Unlock()
				}
				if slow {
					c.mu.Lock()
					c.closeLocked(protocol.CloseSlowConsumer, "slow_consumer")
					c.mu.Unlock()
				}
				c.abort() // the socket is stuck or gone: no close handshake is possible
				return
			}
		case nextClose:
			c.mu.Lock()
			code, reason := c.code, c.reason
			c.mu.Unlock()
			if err := c.ws.Close(websocket.StatusCode(code), reason); err != nil {
				c.logger().Debug("signaling: close handshake incomplete", slog.Int("close_code", int(code)))
			}
			c.abort()
			return
		default:
			select {
			case <-c.wake:
			case <-c.ctx.Done():
				return
			}
		}
	}
}

// writeFrame writes one text frame under the write deadline; slow tells that the deadline
// (not the end of the connection) was what stopped it.
func (c *conn) writeFrame(b []byte) (slow bool, err error) {
	wctx, cancel := context.WithCancel(c.ctx)
	var expired atomic.Bool
	t := c.dlClk.AfterFunc(c.writeTimeout, func() { expired.Store(true); cancel() })
	err = c.ws.Write(wctx, websocket.MessageText, b)
	t.Stop()
	cancel()
	return err != nil && expired.Load(), err
}

// ---- heartbeat ----

// heartbeat pings every pingEvery (02 section 4.4). A ping that is not answered within
// the pong timeout, or that fails, tears the connection down without a close handshake:
// the reader then fails and the session enters its resume grace.
func (c *conn) heartbeat() {
	defer close(c.hbDone)
	defer c.guard("heartbeat", false)
	t := c.clock.NewTicker(c.pingEvery)
	defer t.Stop()
	for {
		select {
		case <-t.C():
			if !c.ping() {
				return
			}
		case <-c.ctx.Done():
			return
		}
	}
}

// ping sends one WS ping and waits for the pong; false means the connection is over.
func (c *conn) ping() bool {
	pctx, cancel := context.WithCancel(c.ctx)
	var expired atomic.Bool
	t := c.dlClk.AfterFunc(c.pongTimeout, func() { expired.Store(true); cancel() })
	err := c.ws.Ping(pctx)
	t.Stop()
	cancel()
	if err == nil {
		return true
	}
	if c.ctx.Err() == nil && !c.isClosing() {
		c.logger().Debug("signaling: heartbeat failed", slog.Bool("timeout", expired.Load()))
		c.abort()
	}
	return false
}
