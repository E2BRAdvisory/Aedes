package room

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"log/slog"
	"math/big"
	"runtime/debug"
	"sort"
	"sync/atomic"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// RoomLimits are the per-room caps handed to a hub at creation. Only the fields
// the shipped tasks enforce exist; polls, annotations and the like are added by
// their tasks.
type RoomLimits struct {
	MaxParticipants int // 0: unlimited (enforced by the join pipeline, P2-T09/T11)
}

// BreakoutLink marks a hub as a breakout sub-room of ParentID (P2-T2x). The reaper
// never closes a sub-hub: its parent does (an idle one only asks the parent, breakout_link.go).
type BreakoutLink struct{ ParentID RoomID }

// CreateOptions configure a new hub.
type CreateOptions struct {
	Limits RoomLimits
	Parent *BreakoutLink // non-nil for breakout sub-rooms
	// Policy is the access policy of the room, resolved by the creator with
	// auth.AccessPolicy.Resolve on the very string used as the key in the manager (a breakout
	// id resolves to the policy of its main room). The zero policy denies every join
	// (invalid_room): a hub created without one cannot admit anybody.
	Policy auth.RoomPolicy
}

// RoomHub is the handle other goroutines hold on a room actor.
type RoomHub interface {
	ID() RoomID
	// Submit enqueues c. It returns ErrHubBusy if the queue stays full until ctx
	// ends (the signaling router passes a 250 ms context, mapping it to server.busy)
	// and ErrHubClosed if the hub has terminated. It never panics: the command
	// channel is never closed.
	Submit(ctx context.Context, c Command) error
	// TrySubmit is the non-blocking variant (hub to hub, reaper): ErrHubBusy when full.
	TrySubmit(c Command) error
	// Done is closed exactly once, after the hub goroutine has finished.
	Done() <-chan struct{}
}

// TimerKind names a logical hub timer. Each kind has one generation counter: a
// reschedule or cancel bumps it, so a TimerFired already in the queue becomes stale.
type TimerKind int

// Timer kinds. Later tasks append their own (time limit, grace, breakout, ...).
const (
	timerShutdownClose TimerKind = iota + 1
	timerPollFlush               // polls.go: end of a vote throttle window
	wbTimer                      // whiteboard.go: paced delivery of snapshots
	timerAIRun                   // aithread.go: watchdog of the AI run in flight
	timerLobbyWait               // lobby.go: the nearest end of a lobby wait (lobby.max_wait)
	timerTimeLimit               // timelimit.go: deadline of the room time limit, then the end of its grace
	timerGeoExpiry               // geo.go: expiry of the oldest pending geolocation request
	timerBoEnd                   // breakout*.go: end of the session (durationMin)
	timerBoWarn                  // breakout*.go: 60 s before the end
	timerBoIdle                  // breakout*.go: every room of the session empty for 60 s
	timerBoOrphan                // breakout*.go: main room empty for 10 min, the saved main-room state is dropped
	timerBoWindow                // breakout*.go: end of the 10 min return window after the close
	timerBoFlush                 // breakout*.go: end of the 100 ms throttle of breakout.state
	timerBoRetry                 // breakout*.go: retry of a command to the other hub of the family (50 ms x 5, then 1 s)
	timerBoForward               // breakout*.go: watchdog of a request that a sub-room forwarded to its parent
	// timerUserBase is the first kind reserved for tests of this package: every kind above stays below it.
	timerUserBase TimerKind = 1000
)

// TimerFired is what a Clock callback enqueues on the hub's timer channel.
type TimerFired struct {
	Kind TimerKind
	Gen  uint64
}

type hubOutcome int

const (
	outcomeNone hubOutcome = iota
	outcomeIdle
	outcomeShutdown
	outcomeCtx
	outcomeRebuild
)

// roomState is everything the hub owns. It is referenced only from run() and the
// functions it calls; nothing here is ever returned by pointer.
type roomState struct {
	createdAt time.Time
	peers     map[PeerID]*peer
	// lobbyWaiting and liveChildren feed the idle decision; the lobby and breakout
	// tasks maintain them.
	lobbyWaiting int
	liveChildren int
	idleSince    time.Time

	timerGen map[TimerKind]uint64
	timerH   map[TimerKind]Timer
	handlers map[TimerKind]func()

	// hostID is the member whose role is host ("" when the room has none).
	hostID PeerID
	// lobbyEnabled is the lobby switch (room.lobby_default at creation); lobby holds the waiters
	// in arrival order (P2-T16 owns the rest of the lobby).
	lobbyEnabled bool
	lobby        []lobbyWaiter
	// hasSaved is set by the tasks that keep state of a main room across an empty period
	// (breakout return window, whiteboard): such a room is not new when somebody joins.
	hasSaved bool
	// wb is the authoritative whiteboard (whiteboard.go); nil until the room first uses it.
	wb *wbBoard
	// access is the lock, the join lock and the password verifications in flight (access.go).
	access *accessState

	panics   []time.Time
	lastGood roomSeed // copy taken at the last state change: the rebuild seed
	// closers run once when the hub finishes (cancel AI streams, stop workers, ...).
	closers []func()
	// ai is the broadcast AI of the room (P3-T12, aithread.go); nil until first used.
	ai *aiState

	// polls is the state of the polls of the room (P2-T18, polls.go); nil until the first join or poll command.
	polls *pollState
	// timeLimit is the time limit of the room (P2-T17, timelimit.go); nil until the first join.
	timeLimit *timeLimitState

	// mod is the ban list and the recording notice (P2-T15, moderation.go); nil until first used.
	mod *modState
	// ann is the screen-share annotation state of the room (P2-T21, annotate.go); nil until first used.
	ann *annState
	// captions is the state of the captions requested for everybody (P2-T22, captions.go); nil: none requested.
	captions *captionsState
	// files is the routing record of the file transfers announced through the server (P2-T22, files.go); nil until the first one.
	files *fileState
	// player is the shared player opened for the whole room (P2-T22, player.go); nil: none.
	player *playerState
	// geo is the geolocation requests waiting for an answer (P2-T22, geo.go); nil until the first one.
	geo *geoState
	// bo is the breakout state (P2-T19, breakout.go): the session of a main hub, or the link of a sub-hub to its parent; nil until used.
	bo *boState

	// replied and deferring are the bookkeeping of execMember for the member command being executed;
	// deferred holds the replies of the member commands whose answer was deferred (deferReply).
	// current is the reply channel of that command: only its own answer counts for the safety net.
	replied, deferring bool
	current            chan Reply[MemberResult]
	deferred           map[chan Reply[MemberResult]]*deferState

	shuttingDown bool
	outcome      hubOutcome
}

type hub struct {
	id   RoomID
	opts CreateOptions
	cmds chan Command // never closed
	// timers is fed by Clock callbacks.
	timers  chan TimerFired
	done    chan struct{}
	ctx     context.Context
	cancel  context.CancelFunc
	cfg     Config
	clock   Clock
	publish func(Event) // non-blocking (manager event queue)
	turn    TurnIssuer
	tokens  TokenService
	aiPol   func() protocol.AIPolicy
	ai      AIRunner
	metrics Metrics
	log     *slog.Logger
	newID   func() string
	// members is written only by run() (and by the constructor before run starts).
	members atomic.Pointer[memberSnapshot]
	st      *roomState
	// onDone is called on the hub goroutine, after the final cleanup and before done is closed.
	onDone func(h *hub, out hubOutcome)
	// canRebuild reports whether a successor may be started (manager not closing, context alive).
	canRebuild func() bool
	// successor is set (before done closes) when this hub was rebuilt; Await follows it.
	successor atomic.Pointer[hub]
	// reannounce: this hub is a rebuilt successor; its first act is a fresh room.joined to every member.
	reannounce bool
	// mgr is the manager that owns this hub: the only calls a hub makes into it are registerChild and Get (breakout.go).
	mgr *manager
}

func (h *hub) next() RoomHub {
	if n := h.successor.Load(); n != nil {
		return n
	}
	return nil
}

const timerQueue = 64

func newHub(ctx context.Context, id RoomID, opts CreateOptions, cmds chan Command, seed *roomSeed, m *manager) *hub {
	hctx, cancel := context.WithCancel(ctx)
	h := &hub{
		id: id, opts: opts, cmds: cmds,
		timers:     make(chan TimerFired, timerQueue),
		done:       make(chan struct{}),
		ctx:        hctx,
		cancel:     cancel,
		cfg:        m.cfg,
		clock:      m.deps.Clock,
		publish:    m.publish,
		turn:       m.deps.Turn,
		tokens:     m.deps.Tokens,
		aiPol:      m.deps.AIPolicy,
		ai:         m.deps.AI,
		metrics:    m.deps.Metrics,
		log:        m.deps.Logger.With("room_id", string(id)), // logging.KeyRoomID: the key that log.hash_room_ids hashes (room cannot import logging)
		newID:      m.deps.NewID,
		onDone:     m.hubDone,
		canRebuild: func() bool { return !m.closing.Load() && m.ctx.Err() == nil },
		mgr:        m,
	}
	now := h.clock.Now()
	h.st = &roomState{
		createdAt:    now,
		idleSince:    now,
		peers:        make(map[PeerID]*peer),
		lobbyEnabled: m.cfg.LobbyDefault,
		access:       newAccessState(m.deps),
		timerGen:     map[TimerKind]uint64{},
		timerH:       map[TimerKind]Timer{},
		handlers:     map[TimerKind]func(){timerShutdownClose: h.shutdownClose},
	}
	if seed != nil {
		h.reannounce = true
		if !seed.createdAt.IsZero() {
			h.st.createdAt = seed.createdAt
		}
		h.st.lobbyEnabled, h.st.hostID, h.st.hasSaved = seed.lobbyEnabled, seed.hostID, seed.hasSaved
		h.st.wb = adoptWb(seed.wb)
		for i := range seed.peers {
			p := seed.peers[i]
			h.st.peers[p.id] = &p
		}
		h.st.lobby = append(h.st.lobby, seed.lobby...)
		h.st.lobbyWaiting = len(h.st.lobby)
		h.restorePolls(seed.polls)
		h.st.captions = seed.captions // captions.go (P2-T22)
		h.st.player = seed.player     // player.go (P2-T22)
		h.st.access.restore(seed.access)
		h.restoreMod(seed.mod)
		h.st.ann = adoptAnn(seed.ann)
		h.restoreTimeLimit(seed.timeLimit)
		h.restoreBo(seed.bo) // breakout.go (P2-T19)
	}
	h.publishMembers()
	h.updateIdle()
	return h
}

// ID implements RoomHub.
func (h *hub) ID() RoomID { return h.id }

// Done implements RoomHub.
func (h *hub) Done() <-chan struct{} { return h.done }

// Submit implements RoomHub.
func (h *hub) Submit(ctx context.Context, c Command) error {
	if c == nil {
		return ErrNilCommand
	}
	select {
	case <-h.done:
		return ErrHubClosed
	default:
	}
	select {
	case h.cmds <- c:
		return nil
	case <-h.done:
		return ErrHubClosed
	case <-ctx.Done():
		return fmt.Errorf("%w: %w", ErrHubBusy, ctx.Err())
	}
}

// TrySubmit implements RoomHub.
func (h *hub) TrySubmit(c Command) error {
	if c == nil {
		return ErrNilCommand
	}
	select {
	case <-h.done:
		return ErrHubClosed
	default:
	}
	select {
	case h.cmds <- c:
		return nil
	default:
		return ErrHubBusy
	}
}

func (h *hub) isDone() bool {
	select {
	case <-h.done:
		return true
	default:
		return false
	}
}

// run is the room actor. It is the only goroutine that touches h.st.
func (h *hub) run() {
	defer close(h.done)
	defer h.cancel()
	if h.reannounce {
		h.guard(nil, h.reannounceAll)
	}
	out := h.loop()
	h.finish(out)
	if h.onDone != nil {
		h.onDone(h, out)
	}
}

func (h *hub) loop() hubOutcome {
	for {
		select {
		case c := <-h.cmds:
			h.guard(c, func() { h.dispatch(c) })
		case t := <-h.timers:
			h.guard(nil, func() { h.onTimer(t) })
		case <-h.ctx.Done():
			return outcomeCtx
		}
		h.updateIdle()
		if h.st.outcome != outcomeNone {
			return h.st.outcome
		}
	}
}

// dispatch is the exhaustive switch over the commands this package defines;
// later tasks add their cases (or implement executor).
func (h *hub) dispatch(c Command) {
	switch c := c.(type) {
	case Sync:
		h.drainTimers()
		send(c.Reply, Reply[struct{}]{})
	case SnapshotQuery:
		send(c.Reply, Reply[RoomSummary]{Value: h.summary()})
	case CloseIfIdle:
		h.closeIfIdle(c)
	case ShutdownCmd:
		h.startShutdown(c)
	case JoinCmd:
		h.join(c)
	case LeaveCmd:
		h.leave(c)
	case executor:
		if m, ok := c.(memberCommand); ok {
			h.execMember(c, m.memberCmd())
		} else {
			c.exec(h)
		}
	default:
		h.log.Error("unknown_command", "type", fmt.Sprintf("%T", c))
		if f, ok := c.(failer); ok {
			f.fail(errInternal)
		}
	}
}

// guard runs fn with per-command panic recovery ([02] 3.7): the offending
// command gets `internal`, the panic is counted, the hub keeps running. When
// PanicLimit panics fall inside PanicWindow the hub asks the manager to rebuild it.
func (h *hub) guard(c Command, fn func()) {
	defer func() {
		r := recover()
		if r == nil {
			return
		}
		h.metrics.HubPanic()
		h.log.Error("hub_panic", "command", fmt.Sprintf("%T", c), "panic_type", fmt.Sprintf("%T", r), "stack", string(debug.Stack()))
		if f, ok := c.(failer); ok {
			f.fail(errInternal)
		}
		if mc, ok := c.(memberCommand); ok {
			h.dropDeferred(mc.memberCmd().Reply) // answered internal just now: the deferral, if any, is over
		}
		now := h.clock.Now()
		keep := h.st.panics[:0]
		for _, t := range h.st.panics {
			if now.Sub(t) < h.cfg.PanicWindow {
				keep = append(keep, t)
			}
		}
		h.st.panics = append(keep, now)
		if len(h.st.panics) >= h.cfg.PanicLimit && h.st.outcome == outcomeNone {
			if h.canRebuild() {
				h.st.outcome = outcomeRebuild
			} else {
				h.st.outcome = outcomeShutdown // closing or cancelled: close the members properly
			}
		}
	}()
	fn()
}

// ---- timers ----

// schedule (re)arms the logical timer kind; any earlier arming becomes stale.
func (h *hub) schedule(kind TimerKind, d time.Duration) {
	st := h.st
	st.timerGen[kind]++
	gen := st.timerGen[kind]
	if old := st.timerH[kind]; old != nil {
		old.Stop()
	}
	st.timerH[kind] = h.clock.AfterFunc(d, func() {
		select { // the callback only enqueues; it never touches state
		case h.timers <- TimerFired{Kind: kind, Gen: gen}:
		case <-h.done:
		case <-h.ctx.Done():
		}
	})
}

// cancelTimer stops kind and makes any queued firing stale.
func (h *hub) cancelTimer(kind TimerKind) {
	st := h.st
	st.timerGen[kind]++
	if old := st.timerH[kind]; old != nil {
		old.Stop()
		delete(st.timerH, kind)
	}
}

// drainTimers processes the timer firings already queued, so Sync also covers
// timers a FakeClock fired before it.
func (h *hub) drainTimers() {
	for {
		select {
		case t := <-h.timers:
			h.guard(nil, func() { h.onTimer(t) })
		default:
			return
		}
	}
}

func (h *hub) onTimer(t TimerFired) {
	st := h.st
	if st.timerGen[t.Kind] != t.Gen {
		return // stale: rescheduled or cancelled after this firing was queued
	}
	delete(st.timerH, t.Kind)
	if fn := st.handlers[t.Kind]; fn != nil {
		fn()
	}
}

// ---- membership primitives (used by the join/leave tasks) ----

// addPeer commits a membership: state, member snapshot, PeerJoined event.
func (h *hub) addPeer(p peer) {
	if p.joinedAt.IsZero() {
		p.joinedAt = h.clock.Now()
	}
	h.st.peers[p.id] = &p
	h.publishMembers()
	h.emit(PeerJoined{eventBase: h.base(), Peer: p.id, Session: p.session, Member: p.memberInfo()})
}

// removePeer ends a membership: exactly one PeerLeft per peer.
func (h *hub) removePeer(id PeerID, reason protocol.LeaveReason) bool {
	p, ok := h.st.peers[id]
	if !ok {
		return false
	}
	delete(h.st.peers, id)
	h.publishMembers()
	h.emit(PeerLeft{eventBase: h.base(), Peer: id, Session: p.session, Reason: reason, disconnectedAt: p.disconnectedAt})
	return true
}

// publishMembers republishes the immutable member snapshot (R10) and the rebuild seed. Call it
// after every change of a member, of the lobby, of the host or of the lobby switch.
func (h *hub) publishMembers() {
	h.boMembersChanged() // breakout.go: a sub-room reports to its parent, a main room marks its state dirty (it never sends a frame)
	ms := newMemberSnapshot(h.st.peers)
	ms.inChildren = h.boChildMembers() // breakout.go: the members of the sub-rooms count for the main room
	h.members.Store(ms)
	seeds := make([]peer, 0, len(h.st.peers))
	for _, p := range h.st.peers {
		seeds = append(seeds, *p)
	}
	sort.Slice(seeds, func(i, j int) bool { return seeds[i].id < seeds[j].id })
	h.st.lastGood = roomSeed{
		peers: seeds, lobby: append([]lobbyWaiter(nil), h.st.lobby...), lobbyEnabled: h.st.lobbyEnabled,
		hostID: h.st.hostID, createdAt: h.st.createdAt, hasSaved: h.st.hasSaved, wb: h.st.wb,
		polls:  h.st.polls.seed(),
		access: h.st.access.seed(),
		mod:    h.st.mod.seed(),
	}
	h.st.lastGood.ann = h.st.ann                                              // a REFERENCE, like the whiteboard (annotate.go)
	h.st.lastGood.timeLimit = h.st.timeLimit.seed()                           // timelimit.go
	h.st.lastGood.captions, h.st.lastGood.player = h.st.captions, h.st.player // captions.go, player.go (P2-T22)
	h.st.lastGood.bo = h.st.bo.seed()                                         // breakout.go (P2-T19)
}

// ---- sending ----

func (h *hub) base() eventBase { return eventBase{room: h.id, at: h.clock.Now()} }

func (h *hub) emit(e Event) { h.publish(e) }

// sendTo enqueues f on p's connection without blocking. A refusal closes the
// connection as a slow consumer (the port already does; Close is idempotent).
func (h *hub) sendTo(p *peer, f OutboundFrame) bool { return h.sendFrame(p.conn, f) }

// sendFrame is sendTo for a connection that is not (yet) a member's: a joiner, a lobby waiter.
func (h *hub) sendFrame(c PeerConn, f OutboundFrame) bool {
	if c.Send(f) {
		return true
	}
	h.metrics.SendDropped()
	c.Close(protocol.CloseSlowConsumer, "slow_consumer")
	return false
}

// broadcast sends one frame (encoded once) to every member except `except`, in peer-id order.
func (h *hub) broadcast(f OutboundFrame, except PeerID) {
	ids := make([]PeerID, 0, len(h.st.peers))
	for id := range h.st.peers {
		if id != except {
			ids = append(ids, id)
		}
	}
	sort.Slice(ids, func(i, j int) bool { return ids[i] < ids[j] })
	for _, id := range ids {
		h.sendTo(h.st.peers[id], f)
	}
}

// encode builds a server-originated envelope (no senderId) with a fresh id.
func (h *hub) encode(typ protocol.MessageType, payload any) ([]byte, error) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return nil, fmt.Errorf("encode %s payload: %w", typ, err)
	}
	b, err := json.Marshal(protocol.Envelope{
		ID: h.newID(), Type: typ, RoomID: string(h.id), Payload: raw,
		Timestamp: h.clock.Now().UnixMilli(),
	})
	if err != nil {
		return nil, fmt.Errorf("encode %s envelope: %w", typ, err)
	}
	return b, nil
}

// ---- idle, snapshot ----

func (h *hub) busy() bool {
	return len(h.st.peers)+h.st.lobbyWaiting+h.st.liveChildren > 0
}

// updateIdle keeps idleSince = the moment members+lobby+children dropped to zero.
func (h *hub) updateIdle() {
	if h.busy() {
		h.st.idleSince = time.Time{}
	} else if h.st.idleSince.IsZero() {
		h.st.idleSince = h.clock.Now()
	}
}

func (h *hub) summary() RoomSummary {
	return RoomSummary{
		ID: h.id, Members: len(h.st.peers), Lobby: h.st.lobbyWaiting, Children: h.st.liveChildren,
		Breakout: h.opts.Parent != nil, CreatedAt: h.st.createdAt, IdleSince: h.st.idleSince,
	}
}

func (h *hub) closeIfIdle(c CloseIfIdle) {
	ttl := c.TTL
	if ttl <= 0 {
		ttl = h.cfg.IdleTTL
	}
	h.updateIdle()
	// queued commands (a join behind this one) mean the room is not idle
	if h.busy() || h.st.shuttingDown || len(h.cmds) > 0 || h.clock.Now().Sub(h.st.idleSince) < ttl {
		send(c.Reply, Reply[bool]{Value: false})
		return
	}
	if h.opts.Parent != nil {
		// A sub-room is closed by its parent, never by the reaper; one that has been empty for the idle TTL asks the parent whether
		// it is still wanted (breakout_link.go), so that a close order that was lost does not leave it running for good.
		h.boProbeParent()
		send(c.Reply, Reply[bool]{Value: false})
		return
	}
	// Reply before terminating so the reaper learns the decision; the map entry
	// is removed by the manager once the hub finishes.
	h.st.outcome = outcomeIdle
	send(c.Reply, Reply[bool]{Value: true})
}

// ---- shutdown ----

func (h *hub) startShutdown(c ShutdownCmd) {
	if h.st.shuttingDown {
		return
	}
	h.st.shuttingDown = true
	if len(h.st.peers) == 0 && len(h.st.lobby) == 0 {
		h.st.outcome = outcomeShutdown
		return
	}
	reason := c.Reason
	if !reason.Valid() {
		reason = protocol.ShutdownRestart
	}
	msg := c.Message
	if r := []rune(msg); len(r) > protocol.ShutdownMessageMaxLen {
		msg = string(r[:protocol.ShutdownMessageMaxLen])
	}
	ids := make([]PeerID, 0, len(h.st.peers))
	for id := range h.st.peers {
		ids = append(ids, id)
	}
	sort.Slice(ids, func(i, j int) bool { return ids[i] < ids[j] })
	conns := make([]PeerConn, 0, len(ids)+len(h.st.lobby))
	for _, id := range ids {
		conns = append(conns, h.st.peers[id].conn)
	}
	for i := range h.st.lobby { // the waiters of the lobby are told too
		conns = append(conns, h.st.lobby[i].conn)
	}
	for _, conn := range conns {
		// reconnectAfterMs is per connection (random 1000..5000) to spread the reconnect storm.
		span := big.NewInt(protocol.ReconnectAfterMaxMs - protocol.ReconnectAfterMinMs + 1)
		n, err := rand.Int(rand.Reader, span)
		if err != nil {
			n = big.NewInt(0)
		}
		b, err := h.encode("session.shutdown", protocol.SessionShutdown{
			Reason: reason, Message: msg, ReconnectAfterMs: protocol.ReconnectAfterMinMs + n.Int64(),
		})
		if err != nil {
			h.log.Error("encode_shutdown", "err", err)
			continue
		}
		h.sendFrame(conn, OutboundFrame{Bytes: b})
	}
	h.schedule(timerShutdownClose, h.cfg.ShutdownFlush)
}

func (h *hub) shutdownClose() { h.st.outcome = outcomeShutdown }

// closeAllPeers closes every connection and emits one PeerLeft per member.
func (h *hub) closeAllPeers(code protocol.CloseCode, reason protocol.LeaveReason) {
	ids := make([]PeerID, 0, len(h.st.peers))
	for id := range h.st.peers {
		ids = append(ids, id)
	}
	sort.Slice(ids, func(i, j int) bool { return ids[i] < ids[j] })
	for _, id := range ids {
		h.endSession(h.st.peers[id], code, "server_shutdown") // grace.go: also a member in its grace has its session ended
		h.removePeer(id, reason)
	}
	// lobby.go: lobby.rejected{room_closed} to the waiters, unless the server stops
	h.lobbyRoomClosed(code)
	for i := range h.st.lobby { // a waiter is no member: no PeerLeft, but its connection must not outlive the room
		h.endConn(h.st.lobby[i].conn, code, "server_shutdown")
	}
	h.st.lobby, h.st.lobbyWaiting = nil, 0
}

// finish is the final cleanup on the hub goroutine, before onDone and done.
func (h *hub) finish(out hubOutcome) {
	st := h.st
	for k, t := range st.timerH {
		t.Stop()
		delete(st.timerH, k)
	}
	if out == outcomeRebuild {
		// Same command channel goes to the successor: queued commands are not lost. The commands
		// whose answer was deferred are: the successor knows nothing of the work they wait for.
		h.failDeferred(errRebuilt)
		h.runClosers()
		return
	}
	switch out {
	case outcomeIdle:
		h.closeAllPeers(protocol.CloseRoomClosed, protocol.LeaveRoomClosed)
		h.emit(RoomClosed{eventBase: h.base(), Reason: h.idleCloseReason()})
	default:
		h.closeAllPeers(protocol.CloseServerShutdown, LeaveServerShutdown)
		h.emit(RoomClosed{eventBase: h.base(), Reason: CloseReasonShutdown})
	}
	if out == outcomeIdle {
		h.failDeferred(errRoomGone)
	} else {
		h.failDeferred(errShuttingDown)
	}
	h.runClosers()
	// Answer what is still queued; a command enqueued after this loop is covered by Await/Done.
	// An idle close is not a shutdown: the caller is told to retry on a fresh room.
	reply := errShuttingDown
	if out == outcomeIdle {
		reply = errRoomGone
	}
	for {
		select {
		case c := <-h.cmds:
			if f, ok := c.(failer); ok {
				f.fail(reply)
			}
		default:
			return
		}
	}
}

func (h *hub) runClosers() {
	for _, fn := range h.st.closers {
		h.guard(nil, fn)
	}
	h.st.closers = nil
}

// newUUIDv7 returns an RFC 9562 version-7 UUID for t (envelope ids).
func newUUIDv7(t time.Time) string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(fmt.Sprintf("room: crypto/rand: %v", err)) // unreachable: Read never fails on supported Go
	}
	ms := uint64(t.UnixMilli()) // #nosec G115 -- post-1970 timestamp
	var ts [8]byte
	binary.BigEndian.PutUint64(ts[:], ms)
	copy(b[:6], ts[2:])
	b[6] = b[6]&0x0f | 0x70
	b[8] = b[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:])
}
