package room

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"sort"
	"sync"
	"sync/atomic"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// Config is the room package's slice of the server configuration. cmd/server
// maps config.RoomConfig onto it (room does not import config). Zero fields take
// the DefaultConfig value.
type Config struct {
	// MaxActiveRooms caps live hubs (breakout sub-rooms included); 0 = unlimited.
	MaxActiveRooms int
	// IdleTTL is how long an empty room survives (room.idle_ttl).
	IdleTTL time.Duration
	// ReaperInterval is the reaper period (room.reaper_interval).
	ReaperInterval time.Duration
	// HubQueue is the capacity of each hub's command channel (room.hub_queue).
	HubQueue int
	// EventQueue is the capacity of the hub-to-sink event queue.
	EventQueue int
	// PanicLimit panics inside PanicWindow trigger a rebuild of the hub (OQ-8).
	PanicLimit  int
	PanicWindow time.Duration
	// ShutdownFlush is the delay between session.shutdown and the 4010 close.
	ShutdownFlush time.Duration
	// SnapshotTimeout bounds how long Snapshot and the reaper wait for hubs.
	SnapshotTimeout time.Duration

	// The flags below are named so that their zero value is the default of the specification
	// (room.unique_names, room.expose_client_info and room.first_joiner_presenter default to
	// true): cmd/server maps AllowDuplicateNames = !unique_names and so on, and a forgotten
	// mapping fails towards the safe behaviour.

	// AllowDuplicateNames turns the display-name uniqueness check off (room.unique_names: false).
	AllowDuplicateNames bool
	// HideClientInfo omits PeerInfo.client from every PeerInfo (room.expose_client_info: false).
	HideClientInfo bool
	// NoFirstJoinerPresenter stops the first joiner of a fresh room from becoming presenter
	// (room.first_joiner_presenter: false).
	NoFirstJoinerPresenter bool
	// LobbyDefault is the initial state of the lobby of a new room (room.lobby_default).
	LobbyDefault bool
	// NoHostReelection leaves a room without a host when its host leaves (room.host_reelection: false);
	// the default is the re-election of 02 section 5.3.3 (roles.go).
	NoHostReelection bool
	// BansMax caps the ban list of a room (room.bans_max); 0 = BansMaxDefault (500). A ban that does not fit falls back to a kick (bans.go).
	BansMax int
	// NoBan turns the bans off (room.ban_enabled: false; cmd/server maps NoBan = !room.ban_enabled): moderation.ban falls
	// back to a kick, nothing is recorded and join step 7 denies nobody. The zero value keeps the bans on.
	NoBan bool
	// LobbyMaxWait is how long a session may wait in the lobby (lobby.max_wait, 02 section 5.4); zero or
	// less is the default of 15 minutes (lobby.go). There is no configuration key for it yet.
	LobbyMaxWait time.Duration
	// AnnotationShapesMax and AnnotationTextsMax cap the stored annotations of a room
	// (room.annotations.max_shapes, max_texts); 0 takes the 500 and 200 of 02 section 5.11 (annotate.go).
	AnnotationShapesMax, AnnotationTextsMax int
	// TimeLimit is the limit a room gets when its first presenter joins without a durationSec (room.time_limit);
	// 0 = none. MaxDuration bounds the durationSec a presenter may ask for (room.max_duration); 0 = unbounded
	// (timelimit.go). Both are clamped to 99:59:59.
	//
	// PRECEDENCE: TimeLimit is a default, not a ceiling. A presenter's durationSec wins over it and only MaxDuration
	// bounds it, so with room.time_limit set and room.max_duration at 0 a presenter can ask for up to 99:59:59.
	// An operator who wants a ceiling sets room.max_duration (the config validator requires time_limit <= max_duration).
	TimeLimit, MaxDuration time.Duration
	// CaptionLanguages is the catalogue of the languages a caption request may name (BCP-47 tags, compared
	// case-insensitively); empty accepts every well-formed tag (captions.go, P2-T22).
	CaptionLanguages []string
	// SingleSessionPerIdentity is room.single_session_per_identity (default false, 02 section 4.7): an
	// authenticated identity that joins a room it is already in supersedes its older session (grace.go).
	SingleSessionPerIdentity bool
	// The operator's quotas of the polls and of the whiteboard (room.polls.*, room.whiteboard.*). Zero, a negative value or one
	// above the maximum of the protocol is that maximum (quotas.go): the configuration can only be stricter than the wire limits.
	PollsMax, PollOptionsMax                       int
	WbObjectsMax, WbObjectBytesMax, WbRoomBytesMax int
	// BreakoutDisabled turns the breakout rooms off (room.breakout.enabled: false; cmd/server maps BreakoutDisabled =
	// !room.breakout.enabled): breakout.open is refused with server.unavailable. The zero value keeps them on.
	BreakoutDisabled bool
	// BreakoutMaxRooms is the most rooms a session may open (room.breakout.max_rooms); 0 or more than 20 is the 20 of the
	// protocol. BreakoutMaxMinutes is the longest durationMin (room.breakout.max_minutes); 0 or more than 240 is the 240
	// of the protocol (breakout.go).
	BreakoutMaxRooms, BreakoutMaxMinutes int
}

// DefaultConfig returns the values fixed by 01 section 3.
func DefaultConfig() Config {
	return Config{
		IdleTTL:         time.Minute,
		ReaperInterval:  15 * time.Second,
		HubQueue:        1024,
		EventQueue:      1024,
		PanicLimit:      5,
		PanicWindow:     60 * time.Second,
		ShutdownFlush:   time.Second,
		SnapshotTimeout: 250 * time.Millisecond,
		BansMax:         BansMaxDefault,
	}
}

func (c Config) withDefaults() Config {
	d := DefaultConfig()
	if c.IdleTTL <= 0 {
		c.IdleTTL = d.IdleTTL
	}
	if c.ReaperInterval <= 0 {
		c.ReaperInterval = d.ReaperInterval
	}
	if c.HubQueue <= 0 {
		c.HubQueue = d.HubQueue
	}
	if c.EventQueue <= 0 {
		c.EventQueue = d.EventQueue
	}
	if c.PanicLimit <= 0 {
		c.PanicLimit = d.PanicLimit
	}
	if c.PanicWindow <= 0 {
		c.PanicWindow = d.PanicWindow
	}
	if c.ShutdownFlush <= 0 {
		c.ShutdownFlush = d.ShutdownFlush
	}
	if c.SnapshotTimeout <= 0 {
		c.SnapshotTimeout = d.SnapshotTimeout
	}
	return c
}

// Deps are the injected ports. Every field is optional: nil means a safe default
// (RealClock, discarding sink, NopMetrics, discarding logger, UUIDv7 ids). Turn
// and AI may stay nil until the features that need them are wired.
type Deps struct {
	Clock   Clock
	Sink    EventSink
	Turn    TurnIssuer
	AI      AIRunner
	Metrics Metrics
	Logger  *slog.Logger
	NewID   func() string
	// Tokens verifies breakout tickets and issues the apiToken of room.joined (nil: see TokenService).
	Tokens TokenService
	// AIPolicy returns the live AI policy shown in room.joined (nil: everything off). The
	// returned value is copied by the hub.
	AIPolicy func() protocol.AIPolicy
	// Passwords is the bcrypt worker pool of the process (P2-T11): the room lock is hashed in it and the
	// passwords of joins and password checks are compared in it, never on a hub goroutine. Nil: a room cannot be
	// locked and a join that needs a password is refused (server.unavailable).
	Passwords PasswordPool
	// Attempts is the limiter of password guesses, keyed by ip|room (auth.RoomKey). Nil: as for Passwords, no
	// password is checked.
	Attempts AttemptLimiter
}

// RoomManager owns the map of hubs and the reaper (01 section 3.3).
type RoomManager interface {
	// GetOrCreate is atomic: concurrent callers for one id get the same hub. With
	// allowCreate=false it returns ErrRoomNotFound for an unknown room.
	GetOrCreate(ctx context.Context, id RoomID, allowCreate bool, opts CreateOptions) (hub RoomHub, created bool, err error)
	Get(id RoomID) (RoomHub, bool)
	// IsMember answers the REST apiToken membership check from the hub's atomic
	// member snapshot. It never submits a command and never blocks on a hub.
	IsMember(roomID RoomID, sessionID SessionID) bool
	// Member returns the immutable view of one member from the same snapshot (webhook, e-mail
	// alert and geo lookup of the join; never blocks, safe from any goroutine).
	Member(roomID RoomID, peerID PeerID) (MemberInfo, bool)
	// MemberCount is the number of members of the room in the snapshot (peers_count); 0 for an
	// unknown room. Sessions in resume grace are members. For a main room with a breakout session the members
	// of its sub-rooms count too (a sub-room is a room of its own for Snapshot and IsMember).
	MemberCount(roomID RoomID) int
	// Snapshot returns immutable summaries; a hub that does not answer within the
	// snapshot timeout is reported with Busy set.
	Snapshot(ctx context.Context) ([]RoomSummary, error)
	// Shutdown closes every room gracefully (01 section 3.9) and stops the reaper and
	// the event pump. Idempotent. If ctx ends first the remaining hubs are abandoned
	// (their context is cancelled) and ctx's error is returned.
	Shutdown(ctx context.Context, msg string) error
}

type manager struct {
	mu      sync.RWMutex // leaf lock: never held across Submit, a reply wait or an event publish that can block
	rooms   map[RoomID]*hub
	closing atomic.Bool

	cfg  Config
	deps Deps

	ctx    context.Context
	cancel context.CancelFunc

	events     chan Event
	pumpStop   chan struct{}
	pumpDone   chan struct{}
	reaperDone chan struct{}

	shutdownOnce sync.Once
	shutdownErr  error
}

// NewManager starts a RoomManager. Its goroutines (reaper, event pump, one per
// hub) end on Shutdown or when ctx is cancelled.
func NewManager(ctx context.Context, deps Deps, cfg Config) RoomManager {
	return newManager(ctx, deps, cfg)
}

func newManager(ctx context.Context, deps Deps, cfg Config) *manager {
	if deps.Clock == nil {
		deps.Clock = RealClock{}
	}
	if deps.Sink == nil {
		deps.Sink = discardSink{}
	}
	if deps.Metrics == nil {
		deps.Metrics = NopMetrics{}
	}
	if deps.Logger == nil {
		deps.Logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	if deps.NewID == nil {
		clock := deps.Clock
		deps.NewID = func() string { return newUUIDv7(clock.Now()) }
	}
	cfg = cfg.withDefaults()
	mctx, cancel := context.WithCancel(ctx)
	m := &manager{
		rooms: map[RoomID]*hub{}, cfg: cfg, deps: deps, ctx: mctx, cancel: cancel,
		events:   make(chan Event, cfg.EventQueue),
		pumpStop: make(chan struct{}), pumpDone: make(chan struct{}), reaperDone: make(chan struct{}),
	}
	go m.pump()
	go m.reaper(deps.Clock.NewTicker(cfg.ReaperInterval)) // ticker armed before return: no lost first tick
	return m
}

type discardSink struct{}

func (discardSink) Publish(Event) {}

// ---- event pump ----

// publish is the hub-side, non-blocking event entry: a full queue drops and counts.
func (m *manager) publish(e Event) {
	select {
	case m.events <- e:
	default:
		m.deps.Metrics.EventDropped()
	}
}

// pump delivers events to the sink in order. A sink that blocks forever blocks
// only this goroutine; hubs keep dropping into the full queue.
func (m *manager) pump() {
	defer close(m.pumpDone)
	for {
		select {
		case e := <-m.events:
			m.deps.Sink.Publish(e)
		case <-m.pumpStop:
			for { // best-effort flush of what is already queued
				select {
				case e := <-m.events:
					m.deps.Sink.Publish(e)
				default:
					return
				}
			}
		case <-m.ctx.Done():
			return
		}
	}
}

// ---- lookup / creation ----

func (m *manager) Get(id RoomID) (RoomHub, bool) {
	m.mu.RLock()
	h, ok := m.rooms[id]
	m.mu.RUnlock()
	if !ok {
		return nil, false
	}
	return h, true
}

func (m *manager) IsMember(roomID RoomID, sessionID SessionID) bool {
	m.mu.RLock()
	h, ok := m.rooms[roomID]
	m.mu.RUnlock()
	if !ok {
		return false
	}
	s := h.members.Load()
	if s == nil {
		return false
	}
	_, member := s.sessions[sessionID]
	return member
}

func (m *manager) snapshotOf(roomID RoomID) *memberSnapshot {
	m.mu.RLock()
	h, ok := m.rooms[roomID]
	m.mu.RUnlock()
	if !ok {
		return nil
	}
	return h.members.Load()
}

func (m *manager) Member(roomID RoomID, peerID PeerID) (MemberInfo, bool) {
	s := m.snapshotOf(roomID)
	if s == nil {
		return MemberInfo{}, false
	}
	mi, ok := s.members[peerID]
	if mi.Notify != nil { // the snapshot is shared: hand out a private copy of the pointee
		v := *mi.Notify
		mi.Notify = &v
	}
	return mi, ok
}

func (m *manager) MemberCount(roomID RoomID) int {
	s := m.snapshotOf(roomID)
	if s == nil {
		return 0
	}
	return len(s.members) + s.inChildren // a main room whose members are all in breakout rooms is still occupied
}

func (m *manager) GetOrCreate(ctx context.Context, id RoomID, allowCreate bool, opts CreateOptions) (RoomHub, bool, error) {
	if err := ctx.Err(); err != nil {
		return nil, false, fmt.Errorf("get or create room: %w", err)
	}
	if m.closing.Load() {
		return nil, false, ErrServerDraining
	}
	m.mu.RLock()
	h, ok := m.rooms[id]
	m.mu.RUnlock()
	if ok {
		return h, false, nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if h, ok := m.rooms[id]; ok {
		return h, false, nil
	}
	if m.closing.Load() {
		return nil, false, ErrServerDraining
	}
	if !allowCreate {
		return nil, false, ErrRoomNotFound
	}
	if m.cfg.MaxActiveRooms > 0 && len(m.rooms) >= m.cfg.MaxActiveRooms {
		return nil, false, ErrTooManyRooms
	}
	// The hub's lifetime is the manager's, not the creating request's.
	nh := newHub(m.ctx, id, opts, make(chan Command, m.cfg.HubQueue), nil, m) //nolint:contextcheck
	m.publish(RoomCreated{eventBase: nh.base(), Breakout: opts.Parent != nil})
	go nh.run() // started before it is visible to other goroutines
	m.rooms[id] = nh
	return nh, true, nil
}

// SubmitToRoom delivers c to the hub of id, creating the room if allowed. It
// closes the join-versus-reaper race: when the hub terminated between lookup and
// Submit (ErrHubClosed) it looks the room up again, at most three times.
func SubmitToRoom(ctx context.Context, m RoomManager, id RoomID, allowCreate bool, opts CreateOptions, c Command) (RoomHub, error) {
	var lastErr error
	for range 3 {
		h, _, err := m.GetOrCreate(ctx, id, allowCreate, opts)
		if err != nil {
			return nil, err
		}
		if err = h.Submit(ctx, c); err == nil {
			return h, nil
		}
		if !isClosed(err) {
			return h, err
		}
		lastErr = err
	}
	return nil, lastErr
}

func isClosed(err error) bool { return errors.Is(err, ErrHubClosed) }

// remove deletes the entry only if it still points at h (a newer hub is never removed).
func (m *manager) remove(h *hub) {
	m.mu.Lock()
	if m.rooms[h.id] == h {
		delete(m.rooms, h.id)
	}
	m.mu.Unlock()
}

// hubDone runs on the finishing hub's goroutine: it either replaces the hub by a
// successor (rebuild) or removes the map entry. Only the manager lock is taken, and
// nothing is submitted while holding it.
func (m *manager) hubDone(h *hub, out hubOutcome) {
	if out != outcomeRebuild {
		m.remove(h)
		return
	}
	// Even while closing or cancelled the successor takes over: it sees the cancelled
	// context at once and closes the members properly (4010, peer.left, room.closed).
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.rooms[h.id] != h {
		return
	}
	seed := h.st.lastGood
	nh := newHub(m.ctx, h.id, h.opts, h.cmds, &seed, m)
	m.publish(RoomRebuilt{eventBase: nh.base(), Members: len(seed.peers)})
	m.deps.Metrics.HubRebuilt()
	h.successor.Store(nh)
	go nh.run()
	m.rooms[h.id] = nh
}

// registerChild creates the hub of a breakout sub-room for parent (01 section 3.3: the one call a hub makes into the
// manager, under the write lock, with no Submit inside). The child gets the limits and the access policy of the parent
// (a breakout id resolves to the policy of its main room), is linked to it (CreateOptions.Parent, so the reaper never
// takes it) and is started before it is visible to anybody. init, when not nil, runs before the hub goroutine starts:
// the one moment a creator may set up the state of a hub it does not own. It fails with ErrServerDraining while the
// manager closes, ErrTooManyRooms at max_active_rooms (sub-rooms count) and an error for an id that exists.
func (m *manager) registerChild(parent *hub, id RoomID, init func(*hub)) (*hub, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closing.Load() || m.ctx.Err() != nil {
		return nil, ErrServerDraining
	}
	if _, ok := m.rooms[id]; ok {
		return nil, fmt.Errorf("register child: room %q exists", id)
	}
	if m.cfg.MaxActiveRooms > 0 && len(m.rooms) >= m.cfg.MaxActiveRooms {
		return nil, ErrTooManyRooms
	}
	opts := parent.opts
	opts.Parent = &BreakoutLink{ParentID: parent.id}
	nh := newHub(m.ctx, id, opts, make(chan Command, m.cfg.HubQueue), nil, m) //nolint:contextcheck // the hub lives as long as the manager
	if init != nil {
		init(nh)
	}
	m.publish(RoomCreated{eventBase: nh.base(), Breakout: true})
	go nh.run()
	m.rooms[id] = nh
	return nh, nil
}

// ---- reaper ----

func (m *manager) reaper(tk Ticker) {
	defer close(m.reaperDone)
	defer tk.Stop()
	for {
		select {
		case <-tk.C():
			m.reapOnce()
		case <-m.ctx.Done():
			return
		}
	}
}

// reapOnce asks every hub whether it is idle; the hub decides. Entries
// are deleted by pointer equality only.
func (m *manager) reapOnce() {
	m.mu.RLock()
	hubs := make([]*hub, 0, len(m.rooms))
	for _, h := range m.rooms {
		hubs = append(hubs, h) // a sub-room is asked too: it never closes on this, it asks its parent (hub.closeIfIdle)
	}
	m.mu.RUnlock()

	type ask struct {
		h *hub
		r chan Reply[bool]
	}
	asks := make([]ask, 0, len(hubs))
	for _, h := range hubs {
		r := NewReply[bool]()
		if h.TrySubmit(CloseIfIdle{TTL: m.cfg.IdleTTL, Reply: r}) == nil {
			asks = append(asks, ask{h, r})
		}
	}
	ctx, stop := m.deadline(m.ctx, m.cfg.SnapshotTimeout)
	defer stop()
	for _, a := range asks {
		select {
		case rep := <-a.r:
			if rep.Err == nil && rep.Value {
				m.remove(a.h)
			}
		case <-a.h.Done():
		case <-ctx.Done():
			return
		}
	}
}

// deadline derives a context cancelled after d of Clock time (not wall time).
func (m *manager) deadline(parent context.Context, d time.Duration) (context.Context, func()) {
	ctx, cancel := context.WithCancel(parent)
	t := m.deps.Clock.AfterFunc(d, cancel)
	return ctx, func() { t.Stop(); cancel() }
}

// ---- snapshot ----

func (m *manager) Snapshot(ctx context.Context) ([]RoomSummary, error) {
	m.mu.RLock()
	hubs := make([]*hub, 0, len(m.rooms))
	for _, h := range m.rooms {
		hubs = append(hubs, h)
	}
	m.mu.RUnlock()
	sort.Slice(hubs, func(i, j int) bool { return hubs[i].id < hubs[j].id })

	replies := make([]chan Reply[RoomSummary], len(hubs))
	for i, h := range hubs {
		r := NewReply[RoomSummary]()
		if h.TrySubmit(SnapshotQuery{Reply: r}) == nil {
			replies[i] = r
		}
	}
	wctx, stop := m.deadline(ctx, m.cfg.SnapshotTimeout)
	defer stop()
	out := make([]RoomSummary, 0, len(hubs))
	for i, h := range hubs {
		busy := RoomSummary{ID: h.id, Busy: true, Breakout: h.opts.Parent != nil}
		if replies[i] == nil {
			out = append(out, busy)
			continue
		}
		var rep Reply[RoomSummary]
		answered := false
		select {
		case rep = <-replies[i]:
			answered = true
		case <-h.Done():
			continue
		case <-wctx.Done():
			// The deadline is shared and the hubs are awaited in turn: when it fires while an
			// earlier hub was being waited for, this hub may have answered long ago, and select
			// would pick the two ready cases at random. An answer that is there counts.
			select {
			case rep = <-replies[i]:
				answered = true
			default:
			}
		}
		switch {
		case !answered:
			out = append(out, busy)
		case rep.Err != nil:
			// the hub closed while answering
		default:
			out = append(out, rep.Value)
		}
	}
	if err := ctx.Err(); err != nil {
		return nil, fmt.Errorf("snapshot: %w", err)
	}
	return out, nil
}

// ---- shutdown ----

func (m *manager) Shutdown(ctx context.Context, msg string) error {
	m.shutdownOnce.Do(func() { m.shutdownErr = m.shutdown(ctx, msg) })
	return m.shutdownErr
}

// shutdownRounds bounds the passes of shutdown over the hubs of the map: the first tells every hub, the next ones
// the successors that a rebuild racing with the shutdown has put in the map (a hub panics at most PanicLimit
// times in a window, so a chain of rebuilds is short).
const shutdownRounds = 8

func (m *manager) shutdown(ctx context.Context, msg string) error {
	m.mu.Lock()
	m.closing.Store(true) // from here no hub is created, a breakout sub-room included (GetOrCreate checks it under this lock)
	m.mu.Unlock()

	// Every hub of the map, breakout sub-rooms included, is told once with ShutdownCmd (members and lobby waiters get
	// session.shutdown now and the 4010 close one flush interval later, then PeerLeft{server_shutdown}). A hub whose
	// queue is full is retried by Submit until ctx ends. A rebuild that races with the shutdown leaves a successor that
	// the first pass did not see: the passes repeat until a pass finds nothing new.
	told := map[*hub]struct{}{}
	for range shutdownRounds {
		fresh := m.hubsNotIn(told)
		if len(fresh) == 0 {
			break
		}
		var wg sync.WaitGroup
		for _, h := range fresh {
			told[h] = struct{}{}
			wg.Add(1)
			go func() { // ends with the hub or with ctx
				defer wg.Done()
				_ = h.Submit(ctx, ShutdownCmd{Reason: protocol.ShutdownRestart, Message: msg})
				select {
				case <-h.Done():
				case <-ctx.Done():
				}
			}()
		}
		wg.Wait()
		if ctx.Err() != nil {
			break
		}
	}

	var err error
	if cerr := ctx.Err(); cerr != nil {
		abandoned := 0
		for h := range told {
			if !h.isDone() {
				abandoned++
				m.deps.Logger.Warn("shutdown: hub abandoned, its members are closed by the cancelled context", "room_id", string(h.id)) // logging.KeyRoomID, hashed by log.hash_room_ids
			}
		}
		if abandoned > 0 {
			err = fmt.Errorf("shutdown: hubs abandoned: %w", cerr)
		}
	}
	// A rebuild racing with the shutdown may have left a successor: it is stopped by cancel below.
	close(m.pumpStop)
	select {
	case <-m.pumpDone:
	case <-ctx.Done():
	}
	m.cancel()
	<-m.reaperDone
	m.waitHubs(ctx)
	return err
}

// hubsNotIn lists the hubs of the map that are not in seen, ordered by room id.
func (m *manager) hubsNotIn(seen map[*hub]struct{}) []*hub {
	m.mu.RLock()
	hubs := make([]*hub, 0, len(m.rooms))
	for _, h := range m.rooms {
		if _, ok := seen[h]; !ok {
			hubs = append(hubs, h)
		}
	}
	m.mu.RUnlock()
	sort.Slice(hubs, func(i, j int) bool { return hubs[i].id < hubs[j].id })
	return hubs
}

// waitHubs waits (bounded by the hubs' own prompt reaction to the cancelled
// context) for every remaining hub goroutine.
func (m *manager) waitHubs(ctx context.Context) {
	m.mu.RLock()
	hubs := make([]*hub, 0, len(m.rooms))
	for _, h := range m.rooms {
		hubs = append(hubs, h)
	}
	m.mu.RUnlock()
	for _, h := range hubs {
		select {
		case <-h.Done():
		case <-ctx.Done():
		}
	}
}

// Request submits the command built by build (given a fresh reply channel) and
// waits for its reply, retrying on a new hub (at most 3 attempts) when the room
// closed before answering (ErrHubClosed, ErrRoomGone). It is the safe way to run
// a request-style command against a room that the reaper may close.
func Request[T any](ctx context.Context, m RoomManager, id RoomID, allowCreate bool, opts CreateOptions, build func(reply chan Reply[T]) Command) (Reply[T], error) {
	var lastErr error
	for range 3 {
		reply := NewReply[T]()
		h, err := SubmitToRoom(ctx, m, id, allowCreate, opts, build(reply))
		if err != nil {
			return Reply[T]{}, err
		}
		rep, err := Await(ctx, h, reply)
		if err == nil {
			return rep, nil
		}
		if !errors.Is(err, ErrHubClosed) && !errors.Is(err, ErrRoomGone) {
			return Reply[T]{}, err
		}
		lastErr = err
	}
	return Reply[T]{}, lastErr
}
