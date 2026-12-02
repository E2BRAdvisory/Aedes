//go:build loadgen

package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"

	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

const (
	ackTimeout   = 20 * time.Second
	writeTimeout = 10 * time.Second
	hsTimeout    = 25 * time.Second // hello + join
	graceClose   = 5 * time.Second
	tsMarker     = "lg-ts:"
	wbSlots      = 20 // object ids per session: the board stays far from its object cap
)

// Why a connection ended.
type endReason int

const (
	endDone  endReason = iota // the run is over: leave and close
	endLeave                  // storm: leave the room and join again from scratch
	endDrop                   // storm: drop the TCP connection and resume the session
	endLost                   // the connection ended without being asked to
)

type action int

const (
	actLeave action = iota + 1
	actDrop
)

// errResumeRefused marks a session.resume that the server did not accept.
var errResumeRefused = errors.New("resume refused")

// pendingReq is a request waiting for its ack.
type pendingReq struct {
	typ  string
	at   time.Time
	done func(Ack)
}

// Ack is the part of an ack frame the load generator reads.
type Ack struct {
	OK     bool
	Result json.RawMessage
	Code   string
}

// conn is one WebSocket connection of a session.
type conn struct {
	ws      *websocket.Conn
	wmu     sync.Mutex
	pmu     sync.Mutex
	pending map[string]pendingReq
}

func newConn(ws *websocket.Conn) *conn {
	return &conn{ws: ws, pending: map[string]pendingReq{}}
}

type task struct {
	kind string // "answer", "ice", "offer"
	peer string
	gen  uint32
}

// session is one simulated browser: it owns its goroutine, and the goroutine of the current connection's
// reader. Nothing else touches its fields except through the mutex or the channels.
type session struct {
	g      *gen
	roomID string
	index  int // position in the room; the first creates the polls
	name   string
	uuid   string

	actions chan action
	tasks   chan task

	mu          sync.Mutex
	peerID      string
	resumeToken string
	peers       map[string]struct{}
	voted       map[string]struct{}
	generation  int
	wbSeq       int
	ready       bool
}

func newSession(g *gen, room string, index int) *session {
	return &session{
		g: g, roomID: room, index: index,
		name:    fmt.Sprintf("lg-%s-p%d", room, index),
		uuid:    newUUID(),
		actions: make(chan action, 1),
		tasks:   make(chan task, 256),
		peers:   map[string]struct{}{},
		voted:   map[string]struct{}{},
	}
}

func newUUID() string { return logging.NewID() } // a UUIDv7 is a canonical UUID: valid as clientUuid too

// run keeps the session alive until ctx ends: connect, serve, and on a storm or a loss connect again.
func (s *session) run(ctx context.Context, wg *sync.WaitGroup) {
	defer wg.Done()
	st := &s.g.st.c
	st.sessionsStarted.Add(1)
	resume := false
	failures := 0
	for ctx.Err() == nil {
		c, err := s.connect(ctx, resume)
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			if errors.Is(err, errResumeRefused) {
				resume = false
				continue
			}
			st.connectFailed.Add(1)
			s.g.log.Debug("connect failed", slog.String("room", s.roomID), slog.Int("index", s.index), slog.Any("err", err))
			failures++
			resume = false
			if !sleepCtx(ctx, backoff(failures)) {
				return
			}
			continue
		}
		failures = 0
		why := s.serve(ctx, c)
		switch why {
		case endDone:
			return
		case endLeave:
			resume = false
		case endDrop:
			resume = true
		case endLost:
			st.unexpectedClose.Add(1)
			resume = true
		}
	}
}

func backoff(n int) time.Duration {
	d := time.Duration(min(n, 5)) * time.Second
	return d/2 + time.Duration(randInt64(int64(d)))
}

func sleepCtx(ctx context.Context, d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	}
}

// connect mints a ticket, dials, says hello (or resume) and, for a fresh session, joins the room.
func (s *session) connect(ctx context.Context, resume bool) (*conn, error) {
	ticket, err := s.g.mint(ctx)
	if err != nil {
		return nil, fmt.Errorf("mint: %w", err)
	}
	dctx, cancel := context.WithTimeout(ctx, hsTimeout)
	defer cancel()
	hdr := http.Header{}
	if s.g.cfg.origin != "" {
		hdr.Set("Origin", s.g.cfg.origin)
	}
	ws, resp, err := websocket.Dial(dctx, s.g.wsURL+"?t="+ticket, &websocket.DialOptions{
		HTTPClient: s.g.http, HTTPHeader: hdr, Subprotocols: []string{"aedes.v1"},
	})
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	if err != nil {
		return nil, fmt.Errorf("dial: %s", strings.ReplaceAll(err.Error(), ticket, "REDACTED")) // the URL carries the ticket
	}
	ws.SetReadLimit(4 << 20)
	c := newConn(ws)
	ok := false
	defer func() {
		if !ok {
			_ = ws.CloseNow()
		}
	}()

	meta := protocol.ClientMeta{App: "aedes-loadgen", Version: "1", Device: protocol.DeviceDesktop}
	proto := protocol.ProtocolVersion{Major: 1}
	s.mu.Lock()
	token := s.resumeToken
	s.mu.Unlock()
	var hello any = protocol.SessionHello{Protocol: proto, Client: meta}
	helloType := protocol.MessageType("session.hello")
	if resume {
		helloType = "session.resume"
		hello = protocol.SessionResume{ResumeToken: token, Protocol: proto, Client: meta}
	}
	t0 := time.Now()
	env, err := s.exchange(dctx, c, helloType, "", hello)
	if err != nil {
		if resume {
			return nil, fmt.Errorf("%w: %w", errResumeRefused, err)
		}
		return nil, fmt.Errorf("hello: %w", err)
	}
	var w protocol.SessionWelcome
	if env.Type != "session.welcome" {
		return nil, fmt.Errorf("welcome: got %s", env.Type)
	}
	if err := json.Unmarshal(env.Payload, &w); err != nil {
		return nil, fmt.Errorf("welcome: %w", err)
	}
	s.mu.Lock()
	s.peerID, s.resumeToken = w.PeerID, w.ResumeToken
	s.mu.Unlock()
	s.g.noteServer(w.Server.Version)
	if resume {
		s.g.st.c.resumed.Add(1)
		s.g.st.resumeLat.add(time.Since(t0))
		ok = true
		return c, nil
	}

	s.mu.Lock()
	s.generation++
	gen := s.generation
	s.mu.Unlock()
	name := s.name
	if gen > 1 {
		name = fmt.Sprintf("%s-g%d", s.name, gen)
	}
	j := protocol.RoomJoin{
		DisplayName: name, ClientUUID: s.uuid,
		Media:  protocol.PeerMedia{HasAudio: true, HasVideo: true, Audio: true, Video: true},
		Client: protocol.PeerClient{OS: "Linux", Browser: "loadgen", Device: protocol.DeviceDesktop},
	}
	t1 := time.Now()
	env, err = s.exchange(dctx, c, "room.join", s.roomID, j)
	if err != nil {
		return nil, fmt.Errorf("join: %w", err)
	}
	if env.Type != "room.joined" {
		return nil, fmt.Errorf("join answered %s %s", env.Type, truncate(env.Payload, 120))
	}
	s.g.st.joinLat.add(time.Since(t1))
	s.g.st.c.joined.Add(1)
	s.applyJoined(env.Payload)
	s.mu.Lock()
	first := !s.ready
	s.ready = true
	s.mu.Unlock()
	if first {
		s.g.readyOne()
	}
	ok = true
	return c, nil
}

func truncate(b []byte, n int) string {
	if len(b) > n {
		return string(b[:n]) + "..."
	}
	return string(b)
}

// exchange sends one frame and reads until the frame that answers it (ackOf). Frames in between go
// through handle, as they would after the handshake; an error ack is returned as an error.
func (s *session) exchange(ctx context.Context, c *conn, typ protocol.MessageType, roomID string, payload any) (protocol.Envelope, error) {
	id, err := s.send(ctx, c, typ, roomID, "", payload, nil)
	if err != nil {
		return protocol.Envelope{}, err
	}
	for {
		_, data, err := c.ws.Read(ctx)
		if err != nil {
			return protocol.Envelope{}, err
		}
		var env protocol.Envelope
		if err := json.Unmarshal(data, &env); err != nil {
			return protocol.Envelope{}, fmt.Errorf("decode: %w", err)
		}
		bump(&s.g.st.c.recv, string(env.Type))
		if env.AckOf != id {
			s.handle(c, env)
			continue
		}
		if env.Type == "ack" {
			a := parseAck(env.Payload)
			if !a.OK {
				s.g.countCode(a.Code)
				return env, fmt.Errorf("%s refused: %s", typ, a.Code)
			}
		}
		return env, nil
	}
}

func parseAck(raw json.RawMessage) Ack {
	var a protocol.Ack
	if err := json.Unmarshal(raw, &a); err != nil {
		return Ack{Code: "undecodable_ack"}
	}
	out := Ack{OK: a.OK, Result: a.Result}
	if a.Error != nil {
		out.Code = string(a.Error.Code)
	}
	return out
}

// send writes one envelope. With done != nil, or for any request registered through request(), the ack is
// matched by the reader.
func (s *session) send(ctx context.Context, c *conn, typ protocol.MessageType, roomID, target string, payload any, reg *pendingReq) (string, error) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return "", fmt.Errorf("marshal %s: %w", typ, err)
	}
	id := logging.NewID()
	frame, err := json.Marshal(protocol.Envelope{ID: id, Type: typ, RoomID: roomID, TargetPeerID: target, Payload: raw, Timestamp: time.Now().UnixMilli()})
	if err != nil {
		return "", fmt.Errorf("marshal envelope: %w", err)
	}
	if reg != nil {
		reg.typ, reg.at = string(typ), time.Now()
		c.pmu.Lock()
		c.pending[id] = *reg
		c.pmu.Unlock()
	}
	// The write is not tied to the run context: cancelling a write in flight closes the connection abruptly, and the
	// teardown must be able to finish a frame and say goodbye.
	wctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), writeTimeout)
	defer cancel()
	c.wmu.Lock()
	err = c.ws.Write(wctx, websocket.MessageText, frame)
	c.wmu.Unlock()
	if err != nil {
		if reg != nil {
			c.pmu.Lock()
			delete(c.pending, id)
			c.pmu.Unlock()
		}
		return "", fmt.Errorf("write %s: %w", typ, err)
	}
	bump(&s.g.st.c.sent, string(typ))
	return id, nil
}

// request sends a frame whose ack is recorded (round trip, error code) and passed to done when not nil.
func (s *session) request(ctx context.Context, c *conn, typ protocol.MessageType, target string, payload any, done func(Ack)) error {
	_, err := s.send(ctx, c, typ, s.roomID, target, payload, &pendingReq{done: done})
	return err
}

// event sends a frame without ack (webrtc.* are events).
func (s *session) event(ctx context.Context, c *conn, typ protocol.MessageType, target string, payload any) error {
	_, err := s.send(ctx, c, typ, s.roomID, target, payload, nil)
	return err
}

func (s *session) applyJoined(raw json.RawMessage) {
	var j protocol.RoomJoined
	if err := json.Unmarshal(raw, &j); err != nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.peers = map[string]struct{}{}
	for _, p := range j.Peers {
		if p.PeerID != s.peerID {
			s.peers[p.PeerID] = struct{}{}
		}
	}
}

func (s *session) randomPeer() (string, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.peers) == 0 {
		return "", false
	}
	n := randInt(len(s.peers))
	for id := range s.peers {
		if n == 0 {
			return id, true
		}
		n--
	}
	return "", false
}

func (s *session) peerList() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]string, 0, len(s.peers))
	for id := range s.peers {
		out = append(out, id)
	}
	return out
}

func (s *session) enqueue(t task) {
	select {
	case s.tasks <- t:
	default:
		s.g.st.c.droppedReplies.Add(1)
	}
}

// handle runs on the reader (or during the handshake). It never blocks: replies are queued for the loop.
func (s *session) handle(c *conn, env protocol.Envelope) {
	switch env.Type {
	case "ack":
		if env.AckOf == "" {
			return
		}
		c.pmu.Lock()
		p, ok := c.pending[env.AckOf]
		delete(c.pending, env.AckOf)
		c.pmu.Unlock()
		if !ok {
			return
		}
		s.g.st.ack.add(time.Since(p.at))
		a := parseAck(env.Payload)
		if !a.OK {
			s.g.countCode(a.Code)
		}
		if p.done != nil {
			p.done(a)
		}
	case "webrtc.offer":
		var o protocol.WebRTCOffer
		if json.Unmarshal(env.Payload, &o) == nil {
			s.g.relayLatency(o.SDP)
			s.enqueue(task{kind: "answer", peer: env.SenderID, gen: o.Gen})
		}
	case "webrtc.answer":
		var a protocol.WebRTCAnswer
		if json.Unmarshal(env.Payload, &a) == nil {
			s.g.relayLatency(a.SDP)
		}
	case "webrtc.ice":
		var i protocol.WebRTCIce
		if json.Unmarshal(env.Payload, &i) == nil {
			s.g.relayLatency(i.Candidate)
		}
	case "chat.relay":
		var r struct {
			Body struct {
				Text string `json:"text"`
			} `json:"body"`
		}
		if json.Unmarshal(env.Payload, &r) == nil {
			s.g.relayLatency(r.Body.Text)
		}
	case "room.peer.joined":
		var p protocol.RoomPeerJoined
		if json.Unmarshal(env.Payload, &p) == nil && p.Peer.PeerID != "" {
			s.mu.Lock()
			s.peers[p.Peer.PeerID] = struct{}{}
			s.mu.Unlock()
		}
	case "room.peer.left":
		var p protocol.RoomPeerLeft
		if json.Unmarshal(env.Payload, &p) == nil {
			s.mu.Lock()
			delete(s.peers, p.PeerID)
			s.mu.Unlock()
		}
	case "room.joined": // the snapshot that follows a resume
		s.applyJoined(env.Payload)
	case "poll.update":
		var u protocol.PollUpdate
		if json.Unmarshal(env.Payload, &u) == nil && u.Poll.Open && u.Poll.MyVote < 0 {
			s.mu.Lock()
			_, done := s.voted[u.Poll.ID]
			if !done {
				s.voted[u.Poll.ID] = struct{}{}
			}
			s.mu.Unlock()
			if !done {
				s.enqueue(task{kind: "vote", peer: u.Poll.ID})
			}
		}
	case "session.error":
		var e struct {
			Code string `json:"code"`
		}
		if json.Unmarshal(env.Payload, &e) == nil {
			s.g.countCode(e.Code)
		}
	}
}

func (g *gen) relayLatency(s string) {
	i := strings.Index(s, tsMarker)
	if i < 0 {
		return
	}
	rest := s[i+len(tsMarker):]
	n := 0
	for n < len(rest) && rest[n] >= '0' && rest[n] <= '9' {
		n++
	}
	ns, err := strconv.ParseInt(rest[:n], 10, 64)
	if err != nil {
		return
	}
	g.st.recordRelay(time.Duration(time.Now().UnixNano() - ns))
}

func (g *gen) countCode(code string) {
	if code == "" {
		return
	}
	bump(&g.st.c.errs, code)
	switch code {
	case string(protocol.CodeServerBusy):
		g.st.c.serverBusy.Add(1)
	case string(protocol.CodeRateLimited):
		g.st.c.rateLimited.Add(1)
	}
}

// ---- synthetic payloads -----------------------------------------------------------------------------------------

func (g *gen) sdp() string {
	var b strings.Builder
	b.Grow(g.cfg.sdpBytes + 128)
	fmt.Fprintf(&b, "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=%s%d\r\n", tsMarker, time.Now().UnixNano())
	for b.Len() < g.cfg.sdpBytes {
		b.WriteString("a=lg-pad:0123456789abcdef0123456789abcdef0123456789abcdef\r\n")
	}
	return b.String()
}

func candidate() string {
	return fmt.Sprintf("candidate:1 1 udp 2113937151 192.0.2.%d %d typ host %s%d", randInt(250)+1, 20000+randInt(40000), tsMarker, time.Now().UnixNano())
}

func wbObject(seq int) map[string]any {
	return map[string]any{
		"type": "rect", "left": randInt(1200), "top": randInt(700), "width": 40 + randInt(200), "height": 30 + randInt(100),
		"fill": "#3a7d5c", "stroke": "#111111", "strokeWidth": 2, "angle": seq % 360, "opacity": 1,
	}
}

func (s *session) offerTo(ctx context.Context, c *conn, peer string, gen uint32) error {
	if err := s.event(ctx, c, "webrtc.offer", peer, protocol.WebRTCOffer{Gen: gen, SDP: s.g.sdp(), Transceivers: map[string]protocol.TransceiverRole{}}); err != nil {
		return err
	}
	return s.iceTo(ctx, c, peer, gen)
}

func (s *session) iceTo(ctx context.Context, c *conn, peer string, gen uint32) error {
	mid, idx := "0", uint16(0)
	for i := 0; i < s.g.cfg.iceBurst; i++ {
		if err := s.event(ctx, c, "webrtc.ice", peer, protocol.WebRTCIce{Gen: gen, Candidate: candidate(), SDPMid: &mid, SDPMLineIndex: &idx}); err != nil {
			return err
		}
	}
	return nil
}

func (s *session) runTask(ctx context.Context, c *conn, t task) error {
	switch t.kind {
	case "answer":
		if err := s.event(ctx, c, "webrtc.answer", t.peer, protocol.WebRTCAnswer{Gen: t.gen, SDP: s.g.sdp()}); err != nil {
			return err
		}
		return s.iceTo(ctx, c, t.peer, t.gen)
	case "offer":
		return s.offerTo(ctx, c, t.peer, 1)
	case "vote":
		return s.request(ctx, c, "poll.vote", "", protocol.PollVote{PollID: t.peer, Option: randInt(2)}, nil)
	case "pollDelete":
		return s.request(ctx, c, "poll.delete", "", protocol.PollRef{PollID: t.peer}, nil)
	}
	return nil
}

// activity is one periodic source of traffic.
type activity struct {
	every time.Duration
	next  time.Time
	fire  func(context.Context, *conn) error
}

func jittered(d time.Duration) time.Duration {
	if d <= 0 {
		return time.Hour
	}
	return d/2 + time.Duration(randInt64(int64(d)))
}

func (s *session) activities() []*activity {
	cfg := s.g.cfg
	now := time.Now()
	start := func(every time.Duration) time.Time {
		return now.Add(time.Duration(randInt64(int64(max(every, time.Millisecond)))))
	}
	acts := []*activity{}
	add := func(every time.Duration, fire func(context.Context, *conn) error) {
		if every > 0 {
			acts = append(acts, &activity{every: every, next: start(every), fire: fire})
		}
	}
	add(cfg.sdpEvery, func(ctx context.Context, c *conn) error {
		if p, ok := s.randomPeer(); ok {
			return s.offerTo(ctx, c, p, 2)
		}
		return nil
	})
	add(cfg.wbEvery, func(ctx context.Context, c *conn) error {
		s.mu.Lock()
		s.wbSeq++
		seq := s.wbSeq
		s.mu.Unlock()
		id := fmt.Sprintf("lg:%s:%d:%d", s.roomID, s.index, seq%wbSlots)
		return s.request(ctx, c, "wb.object.upsert", "", protocol.WbObjectUpsert{ObjectID: id, Object: mustJSON(wbObject(seq))}, nil)
	})
	add(cfg.chatEvery, func(ctx context.Context, c *conn) error {
		body := protocol.ChatBody{MsgID: logging.NewID(), Text: fmt.Sprintf("load %s%d", tsMarker, time.Now().UnixNano()), Kind: protocol.ChatKindText}
		return s.request(ctx, c, "chat.relay", "", protocol.ChatRelay{Body: mustJSON(body)}, nil)
	})
	if s.index == 0 {
		add(cfg.pollEvery, func(ctx context.Context, c *conn) error {
			return s.request(ctx, c, "poll.create", "", protocol.PollCreate{Question: "load poll", Options: []string{"a", "b"}}, func(a Ack) {
				var r protocol.PollCreateResult
				if a.OK && json.Unmarshal(a.Result, &r) == nil && r.PollID != "" {
					time.AfterFunc(cfg.pollLife, func() { s.enqueue(task{kind: "pollDelete", peer: r.PollID}) })
				}
			})
		})
	}
	return acts
}

func mustJSON(v any) json.RawMessage {
	b, err := json.Marshal(v)
	if err != nil {
		panic(err) // maps of scalars and fixed structs: cannot fail
	}
	return b
}

// serve runs one connection until the run ends, a storm action arrives or the connection is lost.
func (s *session) serve(ctx context.Context, c *conn) endReason {
	// The reader has a context of its own: cancelling the run must not abort a read in flight, or the
	// closing handshake of farewell would find a dead connection.
	rctx, cancel := context.WithCancel(context.WithoutCancel(ctx))
	dead := make(chan error, 1)
	var rwg sync.WaitGroup
	rwg.Add(1)
	go func() {
		defer rwg.Done()
		dead <- s.readLoop(rctx, c)
	}()
	defer func() {
		cancel()
		_ = c.ws.CloseNow() // unblocks the reader if it still runs
		rwg.Wait()
	}()

	// A freshly joined session offers to the peers already in the room, as a browser does.
	if !s.g.cfg.noInitialOffers {
		for _, p := range s.peerList() {
			s.enqueue(task{kind: "offer", peer: p})
		}
	}
	acts := s.activities()
	timer := time.NewTimer(time.Hour)
	defer timer.Stop()
	sweep := time.NewTicker(time.Second)
	defer sweep.Stop()

	for {
		next := time.Now().Add(time.Hour)
		for _, a := range acts {
			if a.next.Before(next) {
				next = a.next
			}
		}
		if !timer.Stop() {
			select {
			case <-timer.C:
			default:
			}
		}
		timer.Reset(max(time.Until(next), 0))

		select {
		case <-ctx.Done():
			s.farewell(ctx, c, true)
			return endDone
		case <-dead:
			return endLost
		case a := <-s.actions:
			switch a {
			case actLeave:
				s.farewell(ctx, c, true)
				return endLeave
			case actDrop:
				_ = c.ws.CloseNow()
				return endDrop
			}
		case t := <-s.tasks:
			if err := s.runTask(ctx, c, t); err != nil {
				return s.failed(ctx, c, err)
			}
		case <-sweep.C:
			s.sweepPending(c)
		case <-timer.C:
			now := time.Now()
			for _, a := range acts {
				if !a.next.After(now) {
					a.next = now.Add(jittered(a.every))
					if err := a.fire(ctx, c); err != nil {
						return s.failed(ctx, c, err)
					}
				}
			}
		}
	}
}

func (s *session) failed(ctx context.Context, c *conn, err error) endReason {
	if ctx.Err() != nil {
		s.farewell(ctx, c, true)
		return endDone
	}
	s.g.log.Debug("write failed", slog.String("room", s.roomID), slog.Any("err", err))
	return endLost
}

func (s *session) sweepPending(c *conn) {
	now := time.Now()
	c.pmu.Lock()
	defer c.pmu.Unlock()
	for id, p := range c.pending {
		if now.Sub(p.at) > ackTimeout {
			delete(c.pending, id)
			s.g.st.c.ackTimeouts.Add(1)
		}
	}
}

// farewell sends room.leave (when asked) and closes the connection with a normal closure, bounded in time.
func (s *session) farewell(parent context.Context, c *conn, leave bool) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(parent), graceClose)
	defer cancel()
	if leave {
		_, _ = s.send(ctx, c, "room.leave", s.roomID, "", protocol.RoomLeave{Reason: "user"}, nil)
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = c.ws.Close(websocket.StatusNormalClosure, "")
	}()
	select {
	case <-done:
	case <-ctx.Done():
		_ = c.ws.CloseNow()
		<-done
	}
}

func (s *session) readLoop(ctx context.Context, c *conn) error {
	for {
		_, data, err := c.ws.Read(ctx)
		if err != nil {
			return err
		}
		var env protocol.Envelope
		if err := json.Unmarshal(data, &env); err != nil {
			continue
		}
		bump(&s.g.st.c.recv, string(env.Type))
		s.handle(c, env)
	}
}

// ---- connect tickets --------------------------------------------------------------------------------------------

// mint asks for a connect ticket, repeating on 429 and 503 (counted) up to a few times.
func (g *gen) mint(ctx context.Context) (string, error) {
	var lastErr error
	for attempt := 0; attempt < 4; attempt++ {
		t, retry, err := g.mintOnce(ctx)
		if err == nil {
			return t, nil
		}
		lastErr = err
		if retry <= 0 {
			break
		}
		g.st.c.mintRetried.Add(1)
		if !sleepCtx(ctx, retry) {
			return "", ctx.Err()
		}
	}
	return "", lastErr
}

func (g *gen) mintOnce(ctx context.Context) (string, time.Duration, error) {
	rctx, cancel := context.WithTimeout(ctx, hsTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(rctx, http.MethodPost, g.target+"/api/v1/session/connect-token", strings.NewReader("{}"))
	if err != nil {
		return "", 0, fmt.Errorf("request: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := g.http.Do(req)
	if err != nil {
		return "", 0, fmt.Errorf("post: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	if err != nil {
		return "", 0, fmt.Errorf("read: %w", err)
	}
	if resp.StatusCode != http.StatusOK {
		var retry time.Duration
		if resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode == http.StatusServiceUnavailable {
			retry = time.Second
			if n, err := strconv.Atoi(resp.Header.Get("Retry-After")); err == nil && n > 0 && n < 30 {
				retry = time.Duration(n) * time.Second
			}
			var e struct {
				Code string `json:"code"`
			}
			if json.Unmarshal(body, &e) == nil {
				g.countCode(e.Code)
			}
		}
		return "", retry, fmt.Errorf("connect-token: HTTP %d", resp.StatusCode)
	}
	var r struct {
		Ticket string `json:"ticket"`
	}
	if err := json.Unmarshal(body, &r); err != nil || r.Ticket == "" {
		return "", 0, errors.New("connect-token: no ticket in the answer")
	}
	return r.Ticket, 0, nil
}

// randInt and randInt64 shape the load (jitter, peer and slot choice): nothing here is a secret.
func randInt(n int) int { return rand.IntN(n) } // #nosec G404 -- load shaping, not a secret

func randInt64(n int64) int64 { return rand.Int64N(n) } // #nosec G404 -- load shaping, not a secret

func randPerm(n int) []int { return rand.Perm(n) } // #nosec G404 -- load shaping, not a secret
