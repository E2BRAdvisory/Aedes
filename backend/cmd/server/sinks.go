package main

import (
	"context"
	"net/netip"
	"sync"
	"sync/atomic"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/geoip"
	"github.com/E2BRAdvisory/aedes/backend/internal/notify"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/webhook"
)

// sinks.go holds the adapters between room events and the consumers that must not be
// imported by room (webhook, notify, metrics): cmd/server is the only place that knows
// both sides ([01] 2.5). Until the room manager is wired (P2-T26) nothing publishes in
// production; the webhook dispatcher (P2-T23) is a consumer when webhook.enabled, the
// notifier (P2-T25) and the metrics sink are added to newEventSinks as they land.

// namedSink is one consumer of room events. The name is the `sink` label of
// aedes_event_sink_dropped_total (room, webhook, notify, metrics).
type namedSink struct {
	name string
	sink room.EventSink
}

// fanoutSink is the room.EventSink handed to the RoomManager: it delivers every
// event to each consumer in order. It is immutable after construction, so it is safe
// for concurrent use. Consumers must not block (the room.EventSink contract; the
// manager already decouples the hubs from the sink with a bounded queue and its own
// delivery goroutine); the fan-out only adds isolation of failures: a consumer that
// panics loses that event, is reported through onFault, and does not keep the
// following consumers from receiving it.
type fanoutSink struct {
	sinks   []namedSink
	onFault func(name string, recovered any)
	// held, when set, keeps the profile of a PeerJoined event for as long as the consumers handle it
	// (facts.go): the consumers are synchronous and only queue, so that is the whole delivery.
	held *joinFacts
}

var _ room.EventSink = (*fanoutSink)(nil)

// newFanoutSink builds the fan-out. Nil consumers are dropped; onFault may be nil.
func newFanoutSink(onFault func(name string, recovered any), sinks ...namedSink) *fanoutSink {
	kept := make([]namedSink, 0, len(sinks))
	for _, s := range sinks {
		if s.sink != nil {
			kept = append(kept, s)
		}
	}
	return &fanoutSink{sinks: kept, onFault: onFault}
}

// Publish implements room.EventSink.
func (f *fanoutSink) Publish(e room.Event) {
	if f.held != nil {
		if pj, ok := e.(room.PeerJoined); ok {
			f.held.hold(pj)
			defer f.held.release(pj)
		}
	}
	for _, s := range f.sinks {
		f.publishOne(s, e)
	}
}

func (f *fanoutSink) publishOne(s namedSink, e room.Event) {
	defer func() {
		if r := recover(); r != nil && f.onFault != nil {
			f.onFault(s.name, r)
		}
	}()
	s.sink.Publish(e)
}

// newEventSinks assembles the consumers of room events. It returns the fan-out the
// RoomManager will receive in P2-T26 (room.Deps.Sink).
func newEventSinks(onFault func(name string, recovered any), extra ...namedSink) *fanoutSink {
	return newFanoutSink(onFault, extra...)
}

// ---- webhook adapter ----

// webhookDirectory supplies what the room events do not carry: the join profile of a peer
// (name, role, media flags, device info, geo) and the facts of a room (parent, access
// policy, creator). The implementation (P2-T26, from the manager's member snapshots and the
// geo-IP cache) must be safe to call from the sink goroutine and must never touch hub state
// or block. Nil means "unknown": the fields stay empty.
type webhookDirectory interface {
	// PeerJoin returns the join payload template of a peer; the adapter fills timestamp,
	// room_id, channel and peer_id.
	PeerJoin(roomID room.RoomID, peer room.PeerID) (webhook.JoinData, bool)
	// RoomInfo returns the room.created facts (parent_room_id, created_by_peer_id,
	// access_policy); the adapter fills timestamp and room_id.
	RoomInfo(roomID room.RoomID) (webhook.RoomCreatedData, bool)
}

// disconnectTimed is implemented by a PeerLeft-like event that knows when the connection was
// really lost (RK-6: the leave event itself fires after the resume grace). The contract
// expected from the grace task (P2-T14) is a METHOD `DisconnectedAt() time.Time` on
// room.PeerLeft (not a field). When an event does not implement it, or returns the zero
// time, At() is used.
type disconnectTimed interface{ DisconnectedAt() time.Time }

// webhookEmitter is the part of *webhook.Dispatcher the adapter uses.
type webhookEmitter interface{ Emit(webhook.Payload) bool }

// webhookSink maps room events to webhook payloads. It never blocks: Emit only queues. It
// keeps the few facts it needs to fill duration_seconds, peer_name and peak_peers (join
// time and name per peer, creation time and peak per room); that state belongs to the sink
// goroutine, is bounded by the live peers and rooms and is dropped on PeerLeft/RoomClosed.
type webhookSink struct {
	out webhookEmitter
	dir webhookDirectory

	mu    sync.Mutex
	rooms map[room.RoomID]*webhookRoom
}

type webhookRoom struct {
	createdAt time.Time
	parent    *string
	peers     map[room.PeerID]webhookPeer
	peak      int
}

type webhookPeer struct {
	joinedAt time.Time
	name     string
}

var _ room.EventSink = (*webhookSink)(nil)

func newWebhookSink(out webhookEmitter, dir webhookDirectory) *webhookSink {
	return &webhookSink{out: out, dir: dir, rooms: map[room.RoomID]*webhookRoom{}}
}

func (w *webhookSink) roomState(id room.RoomID, at time.Time) *webhookRoom {
	r := w.rooms[id]
	if r == nil {
		r = &webhookRoom{createdAt: at, peers: map[room.PeerID]webhookPeer{}}
		w.rooms[id] = r
	}
	return r
}

// Publish implements room.EventSink: it extracts the facts of the event and hands them to
// the mapping methods below.
func (w *webhookSink) Publish(e room.Event) {
	var p webhook.Payload
	inner := e
	if u, ok := e.(interface{ Unwrap() room.Event }); ok { // a decorator (e.g. one that adds DisconnectedAt)
		inner = u.Unwrap()
	}
	switch ev := inner.(type) {
	case room.RoomCreated:
		p = w.roomCreated(ev.Room(), ev.At())
	case room.PeerJoined:
		p = w.peerJoined(ev.Room(), ev.Peer, ev.At())
	case room.PeerLeft:
		at := ev.At()
		if dt, ok := e.(disconnectTimed); ok && !dt.DisconnectedAt().IsZero() {
			at = dt.DisconnectedAt()
		}
		p = w.peerLeft(ev.Room(), ev.Peer, at, string(ev.Reason))
	case room.RoomClosed:
		p = w.roomClosed(ev.Room(), ev.At(), ev.Reason)
	}
	if p != nil {
		w.out.Emit(p) // queues and returns: a slow receiver never reaches the hubs
	}
}

func (w *webhookSink) roomCreated(id room.RoomID, at time.Time) webhook.Payload {
	w.mu.Lock()
	defer w.mu.Unlock()
	r := w.roomState(id, at)
	d := webhook.RoomCreatedData{}
	if w.dir != nil {
		if info, ok := w.dir.RoomInfo(id); ok {
			d = info
			r.parent = info.ParentRoomID
		}
	}
	d.Timestamp, d.RoomID = webhook.FormatTime(at), string(id)
	return d
}

func (w *webhookSink) peerJoined(id room.RoomID, peer room.PeerID, at time.Time) webhook.Payload {
	w.mu.Lock()
	defer w.mu.Unlock()
	r := w.roomState(id, at)
	d := webhook.JoinData{}
	if w.dir != nil {
		if tpl, ok := w.dir.PeerJoin(id, peer); ok {
			d = tpl
		}
	}
	r.peers[peer] = webhookPeer{joinedAt: at, name: d.PeerName}
	r.peak = max(r.peak, len(r.peers))
	d.Timestamp, d.RoomID, d.Channel, d.PeerID = webhook.FormatTime(at), string(id), string(id), string(peer)
	return d
}

// peerLeft maps a membership end. at is the real disconnect time (RK-6), not the moment the
// grace expired.
func (w *webhookSink) peerLeft(id room.RoomID, peer room.PeerID, at time.Time, leave string) webhook.Payload {
	w.mu.Lock()
	defer w.mu.Unlock()
	d := webhook.DisconnectData{Timestamp: webhook.FormatTime(at), RoomID: string(id), PeerID: string(peer), Peer: string(peer)}
	d.Reason, d.LegacyReason = webhook.DisconnectReason(protocol.LeaveReason(leave))
	if r := w.rooms[id]; r != nil {
		if known, ok := r.peers[peer]; ok {
			d.PeerName = known.name
			d.DurationSeconds = max(0, int64(at.Sub(known.joinedAt)/time.Second))
			delete(r.peers, peer)
		}
	}
	return d
}

func (w *webhookSink) roomClosed(id room.RoomID, at time.Time, reason string) webhook.Payload {
	w.mu.Lock()
	defer w.mu.Unlock()
	d := webhook.RoomClosedData{Timestamp: webhook.FormatTime(at), RoomID: string(id), Reason: webhook.RoomCloseReason(reason)}
	if r := w.rooms[id]; r != nil {
		d.ParentRoomID = r.parent
		d.PeakPeers = r.peak
		d.DurationSeconds = max(0, int64(at.Sub(r.createdAt)/time.Second))
		delete(w.rooms, id)
	}
	return d
}

// ---- peer facts, email alert and geo-IP (P2-T25) ----

// peerFacts is what the room events do not carry about a joining peer and the alert, the geo
// lookup and the `join` webhook need: the profile the browser declared and the client address.
type peerFacts struct {
	Name    string
	OS      string
	Browser string
	// IP is the real client address: the one behind trusted proxies (middleware.ClientIP at the
	// upgrade), never the proxy's own. The zero Addr means "unknown".
	IP netip.Addr
	// Notify is the `notify` join parameter (nil when the join did not carry it).
	Notify *bool
}

// peerFactsSource supplies the facts of a peer that has just joined. The implementation
// (P2-T26, from the manager's member snapshots) must be safe to call from the sink goroutine
// and must never touch hub state or block. ok=false means "unknown".
type peerFactsSource interface {
	PeerFacts(roomID room.RoomID, peer room.PeerID) (peerFacts, bool)
}

// peerBinding is the late-bound pair of sources the room manager supplies when it is wired
// (P2-T26 calls app.attachPeers): until then every lookup answers "unknown". It is read from
// the sink goroutine and written once from the wiring goroutine, hence the atomics.
type peerBinding struct {
	dir   atomic.Pointer[webhookDirectory]
	facts atomic.Pointer[peerFactsSource]
}

func (b *peerBinding) attach(dir webhookDirectory, facts peerFactsSource) {
	if dir != nil {
		b.dir.Store(&dir)
	}
	if facts != nil {
		b.facts.Store(&facts)
	}
}

// PeerFacts implements peerFactsSource.
func (b *peerBinding) PeerFacts(roomID room.RoomID, peer room.PeerID) (peerFacts, bool) {
	if f := b.facts.Load(); f != nil {
		return (*f).PeerFacts(roomID, peer)
	}
	return peerFacts{}, false
}

// PeerJoin implements webhookDirectory.
func (b *peerBinding) PeerJoin(roomID room.RoomID, peer room.PeerID) (webhook.JoinData, bool) {
	if d := b.dir.Load(); d != nil {
		return (*d).PeerJoin(roomID, peer)
	}
	return webhook.JoinData{}, false
}

// RoomInfo implements webhookDirectory.
func (b *peerBinding) RoomInfo(roomID room.RoomID) (webhook.RoomCreatedData, bool) {
	if d := b.dir.Load(); d != nil {
		return (*d).RoomInfo(roomID)
	}
	return webhook.RoomCreatedData{}, false
}

var _ webhookDirectory = (*peerBinding)(nil)

// geoDirectory adds peer_geo to the join template of the wrapped directory. It never blocks
// and never waits for the geo service: the answer is attached when the cache already holds
// it (a previous join or connection of the same address warmed it), otherwise the lookup is
// started in the background for the next one and the field stays null, as the contract says
// ("never blocks the join"; [04] PeerGeo "null when the lookup has not answered").
type geoDirectory struct {
	inner webhookDirectory
	facts peerFactsSource
	geo   *geoip.Resolver // nil: the lookup is off
}

var _ webhookDirectory = geoDirectory{}

func (g geoDirectory) PeerJoin(roomID room.RoomID, peer room.PeerID) (webhook.JoinData, bool) {
	tpl, ok := g.inner.PeerJoin(roomID, peer)
	if g.geo == nil || tpl.PeerGeo != nil {
		return tpl, ok
	}
	facts, known := g.facts.PeerFacts(roomID, peer)
	if !known || !geoip.Eligible(facts.IP) {
		return tpl, ok
	}
	if geo, hit := g.geo.Peek(facts.IP); hit {
		tpl.PeerGeo, ok = geo, true
	} else {
		g.geo.Prefetch(facts.IP)
	}
	return tpl, ok
}

func (g geoDirectory) RoomInfo(roomID room.RoomID) (webhook.RoomCreatedData, bool) {
	return g.inner.RoomInfo(roomID)
}

// alertSender is the part of *notify.Notifier the sink uses.
type alertSender interface {
	FirstJoin(notify.JoinInfo) bool
}

// notifySink sends the operator alert on the first join of a room. The first join is decided
// here, on the delivery goroutine, from the ordered stream of events (notify.FirstJoinTracker),
// so it is correct however many peers join at once: the hubs serialise the joins of a room
// and the tracker serialises the rest. Breakout sub-rooms never alert (their parent did).
// It never blocks: FirstJoin only queues.
type notifySink struct {
	out   alertSender
	facts peerFactsSource
	first *notify.FirstJoinTracker

	mu        sync.Mutex
	breakouts map[room.RoomID]struct{}
}

var _ room.EventSink = (*notifySink)(nil)

func newNotifySink(out alertSender, facts peerFactsSource) *notifySink {
	return &notifySink{out: out, facts: facts, first: notify.NewFirstJoinTracker(), breakouts: map[room.RoomID]struct{}{}}
}

func (n *notifySink) isBreakout(id room.RoomID) bool {
	if protocol.IsBreakoutID(string(id)) {
		return true
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	_, ok := n.breakouts[id]
	return ok
}

// Publish implements room.EventSink.
func (n *notifySink) Publish(e room.Event) {
	if u, ok := e.(interface{ Unwrap() room.Event }); ok {
		e = u.Unwrap()
	}
	switch ev := e.(type) {
	case room.RoomCreated:
		n.roomCreated(ev.Room(), ev.Breakout)
	case room.RoomClosed:
		n.roomClosed(ev.Room())
	case room.PeerJoined:
		n.peerJoined(ev.Room(), ev.Peer, ev.At())
	}
}

func (n *notifySink) roomCreated(id room.RoomID, breakout bool) {
	if !breakout {
		return
	}
	n.mu.Lock()
	n.breakouts[id] = struct{}{}
	n.mu.Unlock()
}

func (n *notifySink) roomClosed(id room.RoomID) {
	n.first.Closed(string(id))
	n.mu.Lock()
	delete(n.breakouts, id)
	n.mu.Unlock()
}

func (n *notifySink) peerJoined(id room.RoomID, peer room.PeerID, at time.Time) {
	if n.isBreakout(id) || !n.first.First(string(id)) {
		return
	}
	info := notify.JoinInfo{RoomID: string(id), At: at}
	// Without facts the alert still goes out (room and date): a room opened is worth the
	// mail even when the profile of the peer is gone already.
	if f, ok := n.facts.PeerFacts(id, peer); ok {
		info.UserName, info.OS, info.Browser, info.Notify = f.Name, f.OS, f.Browser, f.Notify
	}
	n.out.FirstJoin(info)
}

// ---- shutdown ----

// webhookFlushBudget is the share of the shutdown the webhook flush may use ([01] 3.9: the
// flush runs with a 3 s context, remaining deliveries are dropped and counted).
const webhookFlushBudget = 3 * time.Second

// flushBudget is the time the flush may still use: at most webhookFlushBudget and never
// past the HTTP-drain share of server.shutdown_timeout ([01] 3.9: flush <= t+9 s of 10 s), so
// that the flush ends before the hard exit and not at the same instant. Never negative.
func flushBudget(total, elapsed time.Duration) time.Duration {
	return max(0, min(webhookFlushBudget, httpDrainBudget(total)-elapsed))
}

// flushContext bounds the flush by flushBudget.
func flushContext(parent context.Context, total, elapsed time.Duration) (context.Context, context.CancelFunc) {
	return context.WithTimeout(parent, flushBudget(total, elapsed))
}
