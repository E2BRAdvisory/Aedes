package signaling

import (
	"context"
	"errors"
	"log/slog"
	"net/netip"
	"sync"
	"time"

	"github.com/coder/websocket"

	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

var errBinaryFrame = errors.New("signaling: binary frame")

// closeReasonMax is the longest close reason a control frame can carry (125 - 2 bytes code).
const closeReasonMax = 123

type queuedFrame struct {
	b         []byte
	droppable bool
}

// wsConn is one accepted WebSocket and implements room.PeerConn. The handler goroutine
// is its reader; a writer goroutine drains the bounded outbound queue and a heartbeat
// goroutine pings. All three end with the connection context (finish waits for them).
// This is the minimal connection of P2-T07; P2-T08 refines it (two lanes, byte bucket).
type wsConn struct {
	id     room.ConnID
	ws     *websocket.Conn
	ip     netip.Addr
	h      *Handler
	ctx    context.Context
	cancel context.CancelFunc

	maxMsgs      int
	maxBytes     int
	writeTimeout time.Duration

	mu      sync.Mutex
	q       []queuedFrame
	qBytes  int
	closing bool
	code    protocol.CloseCode
	reason  string

	wake       chan struct{}
	writerDone chan struct{}
	hbDone     chan struct{}
	started    bool
}

func newWSConn(ctx context.Context, cancel context.CancelFunc, ws *websocket.Conn, ip netip.Addr, h *Handler) *wsConn {
	q := h.cfg.OutboundQueue
	c := &wsConn{
		id: room.ConnID(logging.NewID()), ws: ws, ip: ip, h: h, ctx: ctx, cancel: cancel,
		maxMsgs: q.Messages, maxBytes: q.Bytes, writeTimeout: h.cfg.WriteTimeout.Std(),
		wake: make(chan struct{}, 1), writerDone: make(chan struct{}), hbDone: make(chan struct{}),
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
	return c
}

// ID implements room.PeerConn.
func (c *wsConn) ID() room.ConnID { return c.id }

// RemoteIP implements room.PeerConn.
func (c *wsConn) RemoteIP() netip.Addr { return c.ip }

// Send implements room.PeerConn: it never blocks. When the queue is full droppable frames
// are discarded oldest first; if that is not enough the connection is closed with 4008
// and Send returns false (a droppable frame that does not fit is simply dropped).
func (c *wsConn) Send(f room.OutboundFrame) bool {
	n := len(f.Bytes)
	if n == 0 || n > protocol.OutboundEnvelopeMaxBytes {
		return false // a frame over 1 MiB is a server bug; the caller logs it
	}
	c.mu.Lock()
	if c.closing {
		c.mu.Unlock()
		return false
	}
	for (len(c.q) >= c.maxMsgs || c.qBytes+n > c.maxBytes) && c.dropOldestDroppableLocked() {
	}
	if len(c.q) >= c.maxMsgs || c.qBytes+n > c.maxBytes {
		if f.Droppable {
			c.mu.Unlock()
			return true
		}
		c.closeLocked(protocol.CloseSlowConsumer, "slow_consumer")
		c.mu.Unlock()
		c.signal()
		return false
	}
	c.q = append(c.q, queuedFrame{b: f.Bytes, droppable: f.Droppable})
	c.qBytes += n
	c.mu.Unlock()
	c.signal()
	return true
}

func (c *wsConn) dropOldestDroppableLocked() bool {
	for i := range c.q {
		if c.q[i].droppable {
			c.qBytes -= len(c.q[i].b)
			c.q = append(c.q[:i], c.q[i+1:]...)
			return true
		}
	}
	return false
}

// Close implements room.PeerConn: it schedules a close frame after the frames already
// queued; idempotent (the first code wins) and non-blocking.
func (c *wsConn) Close(code protocol.CloseCode, reason string) {
	c.mu.Lock()
	c.closeLocked(code, reason)
	c.mu.Unlock()
	c.signal()
}

func (c *wsConn) closeLocked(code protocol.CloseCode, reason string) {
	if c.closing {
		return
	}
	c.closing = true
	c.code = code
	if len(reason) > closeReasonMax {
		reason = reason[:closeReasonMax]
	}
	c.reason = reason
}

// closeCode returns the code the server chose, if any.
func (c *wsConn) closeCode() (protocol.CloseCode, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.code, c.closing
}

func (c *wsConn) signal() {
	select {
	case c.wake <- struct{}{}:
	default:
	}
}

// closeDirect accepts-then-closes before the writer exists (4001, 4003).
func (c *wsConn) closeDirect(code protocol.CloseCode, reason string) {
	c.mu.Lock()
	c.closeLocked(code, reason)
	c.mu.Unlock()
	if err := c.ws.Close(websocket.StatusCode(code), reason); err != nil {
		logging.FromContext(c.ctx, c.h.log).Debug("signaling: close handshake incomplete", slog.Int("close_code", int(code)))
	}
}

// read returns the next text frame; a binary frame closes the connection with 4000.
func (c *wsConn) read(ctx context.Context) ([]byte, error) {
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

// start launches the writer and the heartbeat goroutines.
func (c *wsConn) start(h *Handler) {
	c.started = true
	go c.writeLoop()
	pong := h.cfg.PongTimeout.Std()
	if pong <= 0 {
		pong = defaultPongTimeout
	}
	go c.heartbeat(h.pingEvery(), pong)
}

// finish ends the connection's goroutines and the socket. If a close frame is pending
// the writer sends it first (bounded by the library's 5 s close handshake).
func (c *wsConn) finish() {
	if !c.started {
		c.cancel()
		_ = c.ws.CloseNow()
		return
	}
	c.mu.Lock()
	closing := c.closing
	c.mu.Unlock()
	if !closing {
		c.cancel()
	}
	<-c.writerDone
	c.cancel()
	<-c.hbDone
	_ = c.ws.CloseNow()
}

// abort tears the connection down without a close handshake (dead peer, failed write).
func (c *wsConn) abort() {
	c.cancel()
	_ = c.ws.CloseNow()
}

type nextKind int

const (
	nextEmpty nextKind = iota
	nextFrame
	nextClose
)

func (c *wsConn) next() (queuedFrame, nextKind) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.q) > 0 {
		f := c.q[0]
		c.q[0] = queuedFrame{}
		c.q = c.q[1:]
		c.qBytes -= len(f.b)
		return f, nextFrame
	}
	if c.closing {
		return queuedFrame{}, nextClose
	}
	return queuedFrame{}, nextEmpty
}

func (c *wsConn) writeLoop() {
	defer close(c.writerDone)
	for {
		if c.ctx.Err() != nil {
			return
		}
		f, kind := c.next()
		switch kind {
		case nextFrame:
			wctx, cancel := context.WithTimeout(c.ctx, c.writeTimeout)
			err := c.ws.Write(wctx, websocket.MessageText, f.b)
			timedOut := errors.Is(wctx.Err(), context.DeadlineExceeded)
			cancel()
			if err != nil {
				if timedOut {
					c.mu.Lock()
					c.closeLocked(protocol.CloseSlowConsumer, "slow_consumer")
					c.mu.Unlock()
				}
				c.abort()
				return
			}
		case nextClose:
			c.mu.Lock()
			code, reason := c.code, c.reason
			c.mu.Unlock()
			_ = c.ws.Close(websocket.StatusCode(code), reason) // an incomplete handshake is not actionable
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

// heartbeat pings every interval (02 section 4.4); a failed ping tears the connection
// down without a close handshake and the session enters grace.
func (c *wsConn) heartbeat(every, timeout time.Duration) {
	defer close(c.hbDone)
	t := c.h.clock.NewTicker(every)
	defer t.Stop()
	for {
		select {
		case <-t.C():
			pctx, cancel := context.WithTimeout(c.ctx, timeout)
			err := c.ws.Ping(pctx)
			cancel()
			if err != nil {
				if c.ctx.Err() == nil {
					c.abort()
				}
				return
			}
		case <-c.ctx.Done():
			return
		}
	}
}
