package room

import (
	"log/slog"
	"sort"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// Breakout rooms (P2-T19, 02 section 5.16, 01 section 3.7, binding resolutions R9 and R12).
//
// THE MODEL. A breakout SESSION belongs to a MAIN hub (boSession, in roomState.bo): its rooms (1..20), its end, the
// allow_return flag, the help requests, the live tickets and the main-room state saved while the members are away. Each
// room of the session is a SUB-HUB: a complete RoomHub that the main hub creates with manager.registerChild, with the id
// <main>~b<n>-<12 hex>, linked to its parent by CreateOptions.Parent and so never taken by the reaper. A sub-hub keeps
// only a link to its parent (boChild): the parent's id, the index and name of its room, the latest state snapshot the parent
// pushed, the revoked jtis and a copy of the main room time limit. Nothing is ever shared by pointer between two hubs: what
// crosses is a command carrying values, or an immutable value (boSnapshot, timeLimit) that nobody changes after it was
// sent.
//
// THE TALK BETWEEN THE HUBS. Child to parent: ChildEvent (the full, numbered list of the members of the child, with the
// cause: a joined or left peer, an update, the room became empty), boForwardCmd (a request of a member of the child that
// only the parent can decide: move, join, return, broadcast, help, close), boRevokeCmd, boBanCmd (a ban recorded in the child),
// boProbeCmd (an idle child asks whether the parent still wants it). Parent to child: boSnapCmd (the state of the session,
// the ONLY source of breakout.state), boDeliverCmd (a frame for a member), boReplyCmd (the answer to a forwarded request),
// boDenyCmd, boKeepCmd (tickets that stay good after the close), boBanCmd (a ban recorded in the main room or in a sibling),
// boLimitCmd, boEjectCmd, boChildCloseCmd, boFamilyCloseCmd. Every one goes through
// hub.boSend: TrySubmit at once and, when the other queue is full, a retry timer of the SENDER (50 ms five times, then every
// second, until the other hub takes it, is gone, or 60 attempts) with one FIFO per destination. No hub ever waits for
// another: a full queue on either side delays the family, never the hub that sends (the deadlock test of R12 drives both
// queues full).
//
// A request that a member of a sub-room makes (breakout.move, join, return, broadcast, help, close) is answered by the
// PARENT: the sub-hub reads the role of the sender from its own member table (never from the payload), defers the answer
// (member.go, "deferred answer"), forwards the request and answers when boReplyCmd comes back, with a 5 s watchdog on its own
// clock (server.busy). The parent decides from its own state and queues the frames the request causes toward the
// destination hubs BEFORE the reply, so on one connection the pushes precede the ack, as they do in a single hub.
//
// WHO KNOWS WHAT. The parent learns who is in which room from ChildEvent (never from the move it has ordered: a move is only
// an order, the member is in the new room when its join is committed there). The members in the main room it reads from its
// own table. breakout.state is built by the parent for every room (a manager view with the lists, a member view without) as
// an immutable boSnapshot; the sub-hubs derive the view of each recipient from it. A manager is a presenter-level member of
// ANY room of the session (the role is read from the hub of the recipient).
//
// TICKETS. The ticket is the JWT of auth.ServiceTokens.IssueBreakoutTicket (HKDF purpose breakout, 12 h, bound to the
// clientUuid). The parent registers every jti it mints (boSession.tickets) and keeps one live ticket per clientUuid: a new
// one revokes the old one. Step 3 of the join verifies signature, exp and the bindings in join.go, then boTicketValid: a
// sub-hub accepts a ticket of ITS session, not revoked and while the session is open (the parent pushes the revocations and
// the closing); the main hub accepts a ticket of its session that it registered (the return window after the close). A kick, a
// ban and an eject-all revoke the tickets of the member (modRevokeBreakoutTickets), and the end of the session all of them.
// The minted token is a secret (boSecret): it lives only in the frame addressed to its owner. A sub-room takes a join ONLY with a
// ticket (stepTicket): its id is not a capability. A ban recorded in any room of the family holds in all of them (boBanCmd; the
// sub-rooms start with the bans of the main room). A member that left the main room for its sub-room and has not arrived when the
// session closes keeps its ticket and its room open (boKeepCmd): it is ordered back to the main room as soon as it arrives.
//
// LIFE OF A SESSION. open (children created, the move orders and the main-room tickets, breakout.state{opened}) -> [warning
// at endsAt - 60 s] -> close (breakout.close, the end at endsAt, or every room empty for 60 s): every member of a sub-room is
// told breakout.move{isMain:true, reason} with a ticket for the main room, the state goes inactive, the children that are
// already empty are closed at once and the others live on for the 10 min RETURN WINDOW, after which the members that are still
// in a sub-room are closed with 4006 and the session is dropped. A sub-hub that outlives its session (a close order that was
// lost, a parent that is gone) ends by itself: it asks its parent when it has been empty for the idle TTL (boProbeCmd) and closes
// when the parent is not there any more (boOrphaned). breakout.state without a reason goes to the managers only; the lifecycle
// ones (opened, closed, timeout, idle) go to everybody. A main room empty for 10 min during the session loses the
// roles it saved (the orphan TTL). The timers are hub timers on the injected Clock (generations, kinds in hub.go).
//
// THE MAIN ROOM WHILE THE MEMBERS ARE AWAY. liveChildren keeps the main hub alive (it is not idle, and isFresh is false while there
// are sub-rooms: nobody becomes "first joiner" of a room that is only empty for a moment), the roles of the presenters
// that leave with reason "moved" are saved by clientUuid and restored on the return (the ticket carries the presenter claim
// as well), and a host that moves away keeps its seat: a guest is never elected in its place (boKeepHostSeat).
//
// REBUILD. The session (or the link) is part of the seed of a rebuilt hub (deep copy, roomSeed.bo). The successor re-arms the
// timers from absolute times and, as the first act of the hub, tells the family its state again (boResync): children get the
// snapshot and the limit, a child reports its members again. Children keep running: they find their parent by id through the
// manager, so they reach the successor. A request that was deferred at the moment of the rebuild gets server.busy (member.go).
//
// DISCLOSURE. The id of a sub-room is in the breakout.move addressed to the peer being moved and nowhere else on the wire.

// Timings of 02 section 5.16 and 01 section 3.7.
const (
	boWarnLead   = 60 * time.Second       // breakout.warning this long before the end
	boIdleAfter  = 60 * time.Second       // every room of the session empty
	boOrphanTTL  = 10 * time.Minute       // the main room empty during the session
	boWindow     = breakoutReturnWindow   // the return window after the close (10 min)
	boThrottle   = 100 * time.Millisecond // between two breakout.state pushes (the "bo" bucket gap of MiroTalk)
	boRetryFast  = 50 * time.Millisecond  // retry of a command to the other hub of the family ...
	boRetryFastN = 5                      // ... this many times ...
	boRetrySlow  = time.Second            // ... then at this pace ...
	boRetryMax   = 60                     // ... up to this many attempts in all
	boForwardTTL = 5 * time.Second        // watchdog of a forwarded request
)

// boSecret is a minted breakout ticket on its way into the frame of its owner: kept out of every rendering.
//
//aedes:secret
type boSecret string

// String implements fmt.Stringer.
func (boSecret) String() string { return "[redacted]" }

// GoString implements fmt.GoStringer.
func (boSecret) GoString() string { return "room.boSecret([redacted])" }

// LogValue implements slog.LogValuer.
func (boSecret) LogValue() slog.Value { return slog.StringValue("[redacted]") }

var (
	errBoNotOpen          = &protocol.ErrorBody{Code: protocol.CodeBreakoutNotOpen, Message: "no breakout session is open"}
	errBoAlreadyOpen      = &protocol.ErrorBody{Code: protocol.CodeBreakoutAlreadyOpen, Message: "a breakout session is already open"}
	errBoNested           = &protocol.ErrorBody{Code: protocol.CodeBreakoutNested, Message: "a breakout session cannot be opened inside a breakout room"}
	errBoRoom             = &protocol.ErrorBody{Code: protocol.CodeBreakoutRoomNotFound, Field: "/payload/roomIndex", Message: "no such breakout room"}
	errBoReturn           = &protocol.ErrorBody{Code: protocol.CodeBreakoutReturnNotAllowed, Message: "returning to the main room is not allowed"}
	errBoPresenterPresent = &protocol.ErrorBody{Code: protocol.CodeBreakoutPresenterPresent, Message: "a presenter is already in this room"}
	errBoHelpPending      = &protocol.ErrorBody{Code: protocol.CodeBreakoutHelpPending, Message: "a help request is already pending for this room"}
	errBoUnavailable      = &protocol.ErrorBody{Code: protocol.CodeServerUnavailable, Message: "breakout rooms are not available"}
	errBoBusy             = &protocol.ErrorBody{Code: protocol.CodeServerBusy, Message: "the breakout session is busy, retry"}
	errBoRooms            = &protocol.ErrorBody{Code: protocol.CodeProtocolInvalidPayload, Field: "/payload/rooms", Message: "too many rooms"}
	errBoMinutes          = &protocol.ErrorBody{Code: protocol.CodeProtocolInvalidPayload, Field: "/payload/durationMin", Message: "duration over the limit"}
)

// ---- the state ----

// boState is the breakout state of a hub: session for a main hub, child for a sub-hub, never both. Only the hub goroutine
// touches it.
type boState struct {
	session *boSession
	child   *boChild
	// out is the outbox of commands to the other hubs of the family (breakout_link.go), one FIFO per destination.
	out []*boOut
	// fwd are the requests of members that this sub-hub forwarded and waits to be answered, by token.
	fwd    map[uint64]*boPending
	fwdSeq uint64
	// hold: the hub was restored from a seed and does not run yet; nothing is sent to another hub until boResync (newHub runs
	// under the manager lock, which a hub must never ask for).
	hold bool
}

// boMember is what the parent knows of a member of a room of the session. clientUuid and subject are private: they only
// serve to mint the tickets and are never put on the wire nor in a log.
type boMember struct {
	id      PeerID
	session SessionID
	name    string
	role    protocol.Role
	uuid    string
	subject string
}

// String, GoString and LogValue keep the private fields out of any rendering.
func (m boMember) String() string { return "room.boMember{peer=" + string(m.id) + "}" }

// GoString implements fmt.GoStringer.
func (m boMember) GoString() string { return m.String() }

// LogValue implements slog.LogValuer.
func (m boMember) LogValue() slog.Value { return slog.StringValue(string(m.id)) }

// boTicket is the record of a live ticket: whose it is (clientUuid) and to which room (-1: the main room).
type boTicket struct {
	uuid string
	room int
	exp  time.Time
	// arrived: the member of a ticket for a sub-room was seen in that room (a report of the child), so the ticket is not one of
	// a member that is still on its way (boClose).
	arrived bool
}

// boHelp is the pending help request of a room.
type boHelp struct {
	peer PeerID
	name string
	at   time.Time
}

// boRoom is the parent's record of one room of the session.
type boRoom struct {
	index   int
	name    string
	id      RoomID
	members []boMember // what the child reported last, in join order
	seq     uint64     // the number of that report
	help    *boHelp
	// gone: the child hub was told to close (the window ended, or it was empty when the session closed).
	gone bool
}

// boSession is the session of a main hub.
type boSession struct {
	sid         string
	main        RoomID
	rooms       []*boRoom
	allowReturn bool
	endsAt      time.Time // zero: no limit
	warned      bool
	open        bool
	windowEnds  time.Time                   // after the close: the end of the return window
	closeMove   protocol.BreakoutMoveReason // after the close: the reason of the orders back to the main room
	tickets     map[string]boTicket
	byUUID      map[string]string // clientUuid -> the live jti of that client
	saved       map[string]protocol.Role
	// mainMembers is what the last state push (or the last change that scheduled one) was computed from.
	mainMembers []boMember
	lastPush    time.Time
	pending     bool
	ver         uint64
}

// boChild is the link of a sub-hub to its parent.
type boChild struct {
	parent  RoomID
	sid     string
	index   int
	name    string
	snap    *boSnapshot // nil until the first one; immutable
	revoked map[string]struct{}
	// keep: the jtis of tickets that the parent keeps alive after the close, for the members that were on their way to this room
	// when the session ended (they get their way back to the main room as soon as they arrive).
	keep  map[string]struct{}
	limit *timeLimit // the limit of the main room; immutable
	// closing: the parent told this hub to close (breakout_closed); byLimit: because the time limit of the main room ended
	// (the room closes as time_limit, like its main room).
	closing  bool
	byLimit  bool
	seq      uint64
	reported []boMember
}

// boSeed is the deep copy of the breakout state that a rebuilt hub starts from.
type boSeed struct {
	session *boSession
	child   *boChild
}

func (h *hub) boS() *boState {
	if h.st.bo == nil {
		h.st.bo = &boState{fwd: map[uint64]*boPending{}}
		hd := h.st.handlers
		hd[timerBoEnd] = h.boTimeout
		hd[timerBoWarn] = h.boWarn
		hd[timerBoIdle] = h.boIdle
		hd[timerBoOrphan] = h.boOrphan
		hd[timerBoWindow] = h.boTeardown
		hd[timerBoFlush] = h.boFlush
		hd[timerBoRetry] = h.boPump
		hd[timerBoForward] = h.boForwardExpired
	}
	return h.st.bo
}

func (h *hub) boSession() *boSession {
	if h.st.bo == nil {
		return nil
	}
	return h.st.bo.session
}

func (h *hub) boChildOf() *boChild {
	if h.st.bo == nil {
		return nil
	}
	return h.st.bo.child
}

// seed is the immutable copy for roomSeed (nil when there is nothing to keep).
func (b *boState) seed() *boSeed {
	if b == nil || (b.session == nil && b.child == nil) {
		return nil
	}
	sd := &boSeed{}
	if b.session != nil {
		sd.session = b.session.clone()
	}
	if b.child != nil {
		c := *b.child
		c.revoked = cloneSet(c.revoked)
		c.keep = cloneSet(c.keep)
		c.reported = append([]boMember(nil), c.reported...)
		sd.child = &c
	}
	return sd
}

func cloneSet(m map[string]struct{}) map[string]struct{} {
	out := make(map[string]struct{}, len(m))
	for k := range m {
		out[k] = struct{}{}
	}
	return out
}

func (s *boSession) clone() *boSession {
	c := *s
	c.rooms = make([]*boRoom, len(s.rooms))
	for i, r := range s.rooms {
		rc := *r
		rc.members = append([]boMember(nil), r.members...)
		if r.help != nil {
			hc := *r.help
			rc.help = &hc
		}
		c.rooms[i] = &rc
	}
	c.tickets = make(map[string]boTicket, len(s.tickets))
	for k, v := range s.tickets {
		c.tickets[k] = v
	}
	c.byUUID = make(map[string]string, len(s.byUUID))
	for k, v := range s.byUUID {
		c.byUUID[k] = v
	}
	c.saved = make(map[string]protocol.Role, len(s.saved))
	for k, v := range s.saved {
		c.saved[k] = v
	}
	c.mainMembers = append([]boMember(nil), s.mainMembers...)
	return &c
}

// boSave refreshes the rebuild seed after a change of the breakout state that publishMembers did not follow.
func (h *hub) boSave() { h.st.lastGood.bo = h.st.bo.seed() }

// restoreBo loads the seed of a rebuilt hub (newHub, under the manager lock: no call into the manager, nothing sent to
// another hub) and re-arms the timers from absolute times. boResync tells the family, as the first act of the hub.
func (h *hub) restoreBo(sd *boSeed) {
	if sd == nil {
		return
	}
	b := h.boS()
	b.session, b.child, b.hold = sd.session, sd.child, true
	s := b.session
	if s == nil {
		return
	}
	now := h.clock.Now()
	live := 0
	for _, r := range s.rooms {
		if !r.gone {
			live++
		}
	}
	h.st.liveChildren = live
	s.pending = false
	switch {
	case s.open && !s.endsAt.IsZero():
		h.schedule(timerBoEnd, max(s.endsAt.Sub(now), 0))
		if !s.warned {
			h.schedule(timerBoWarn, max(s.endsAt.Add(-boWarnLead).Sub(now), 0))
		}
	case !s.open:
		h.schedule(timerBoWindow, max(s.windowEnds.Sub(now), 0))
	}
	h.boEvaluate()
}

// boResync is the first act of a rebuilt hub: the parent gives every live child its snapshot and limit again, a child
// reports its members again.
func (h *hub) boResync() {
	b := h.st.bo
	if b == nil {
		return
	}
	b.hold = false
	if s := b.session; s != nil {
		snap := h.boSnapshotNext()
		for _, r := range s.rooms {
			if !r.gone {
				h.boSend(r.id, "snap", &boSnapCmd{snap: snap})
				h.boSendLimit(r, false)
			}
		}
	}
	if c := b.child; c != nil {
		c.reported = nil
		h.boReportIfChanged(c)
	}
	h.boPump()
}

// ---- the snapshot: what breakout.state is made of ----

// boSnapshot is the state of a session as the parent publishes it. It is immutable once built: the main hub and every
// sub-hub read it, nobody changes it.
type boSnapshot struct {
	ver         uint64
	open        bool
	endsAt      int64 // unix ms, 0: no limit
	allowReturn bool
	main        []protocol.BreakoutMember
	rooms       []boSnapRoom
}

type boSnapRoom struct {
	name    string
	members []protocol.BreakoutMember
	help    *protocol.BreakoutHelp
}

func boProtoMembers(ms []boMember) []protocol.BreakoutMember {
	out := make([]protocol.BreakoutMember, len(ms))
	for i, m := range ms {
		out[i] = protocol.BreakoutMember{PeerID: string(m.id), DisplayName: m.name, Presenter: m.role.PresenterLevel()}
	}
	return out
}

// boBuildSnapshot is the current state of the session (the caller guarantees there is one).
func (h *hub) boBuildSnapshot() *boSnapshot {
	s := h.boSession()
	sn := &boSnapshot{open: s.open, allowReturn: s.allowReturn, main: boProtoMembers(h.boLocalMembers())}
	if !s.endsAt.IsZero() {
		sn.endsAt = s.endsAt.UnixMilli()
	}
	sn.rooms = make([]boSnapRoom, len(s.rooms))
	for i, r := range s.rooms {
		sr := boSnapRoom{name: r.name, members: boProtoMembers(r.members)}
		if r.help != nil {
			sr.help = &protocol.BreakoutHelp{PeerName: r.help.name, At: r.help.at.UnixMilli()}
		}
		sn.rooms[i] = sr
	}
	return sn
}

// boSnapshotNext is boBuildSnapshot with the next version number (the one that is sent to the sub-hubs).
func (h *hub) boSnapshotNext() *boSnapshot {
	s := h.boSession()
	sn := h.boBuildSnapshot()
	s.ver++
	sn.ver = s.ver
	return sn
}

// view is the state for a recipient in room at (-1: the main room); manager adds the lists.
func (sn *boSnapshot) view(now time.Time, at int, manager bool) protocol.BreakoutState {
	st := protocol.BreakoutState{Now: now.UnixMilli(), IsMain: at < 0}
	if !sn.open {
		return st
	}
	st.Active, st.IsManager, st.EndsAt, st.AllowReturn = true, manager, sn.endsAt, sn.allowReturn
	if at >= 0 && at < len(sn.rooms) {
		st.Room = &protocol.BreakoutRoomRef{Index: at, Name: sn.rooms[at].name}
		st.HelpRequested = sn.rooms[at].help != nil
	}
	if manager {
		st.MainMembers = sn.main
		st.Rooms = make([]protocol.BreakoutRoomView, len(sn.rooms))
		for i, r := range sn.rooms {
			st.Rooms[i] = protocol.BreakoutRoomView{Index: i, Name: r.name, Members: r.members, Help: r.help}
		}
	}
	return st
}

// boView is the breakout state of room.joined for p (nil: no session, or it is not open).
func (h *hub) boView(p *peer) *protocol.BreakoutState {
	b := h.st.bo
	if b == nil {
		return nil
	}
	now := h.clock.Now()
	var v protocol.BreakoutState
	switch {
	case b.child != nil:
		if b.child.snap == nil || !b.child.snap.open {
			return nil
		}
		v = b.child.snap.view(now, b.child.index, p.role.PresenterLevel())
	case b.session != nil && b.session.open:
		v = h.boBuildSnapshot().view(now, -1, p.role.PresenterLevel())
	default:
		return nil
	}
	return &v
}

// boBroadcastState sends the state to the members of THIS hub, each as it sees it (a manager view for the presenter-level
// members, the plain one for the others), encoded once per kind. at is the room of this hub (-1: main). A push without a reason
// (a change of the members or of the help requests) is for the managers only; everybody gets the lifecycle ones (02 section 5.16:
// "Managers on every membership/help change; everyone in session rooms on open/close").
func (h *hub) boBroadcastState(sn *boSnapshot, at int, reason protocol.BreakoutStateReason) {
	now := h.clock.Now()
	var frames [2][]byte
	for _, p := range h.sortedPeers() {
		i, mgr := 0, p.role.PresenterLevel()
		if mgr {
			i = 1
		} else if reason == "" {
			continue
		}
		if frames[i] == nil {
			b, err := h.encode("breakout.state", protocol.BreakoutStatePush{State: sn.view(now, at, mgr), Reason: reason})
			if err != nil {
				h.log.Error("breakout_state_encode", "err", err)
				return
			}
			frames[i] = b
		}
		h.sendTo(p, OutboundFrame{Bytes: frames[i]})
	}
}

// ---- who is where ----

// boMemberOf describes a member of this hub for the parent.
func (h *hub) boMemberOf(p *peer) boMember {
	m := boMember{id: p.id, session: p.session, name: p.name, role: p.role, uuid: p.clientUUID}
	if p.authenticated {
		m.subject = p.principal.Subject
	}
	return m
}

// boLocalMembers are the members of this hub in join order.
func (h *hub) boLocalMembers() []boMember {
	ps := h.sortedPeers()
	out := make([]boMember, len(ps))
	for i, p := range ps {
		out[i] = h.boMemberOf(p)
	}
	return out
}

func boSameMembers(a, b []boMember) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// boChildMembers is the number of members of the live sub-rooms (the main room count of RoomManager.MemberCount).
func (h *hub) boChildMembers() int {
	s := h.boSession()
	if s == nil {
		return 0
	}
	n := 0
	for _, r := range s.rooms {
		if !r.gone {
			n += len(r.members)
		}
	}
	return n
}

func (h *hub) boLiveChildren(s *boSession) int {
	n := 0
	for _, r := range s.rooms {
		if !r.gone {
			n++
		}
	}
	return n
}

// boLocate finds a member of the session: -1 for a member of the main room, else the index of its sub-room.
func (h *hub) boLocate(id PeerID) (loc int, m boMember, ok bool) {
	if p := h.st.peers[id]; p != nil {
		return -1, h.boMemberOf(p), true
	}
	if s := h.boSession(); s != nil {
		for _, r := range s.rooms {
			for _, mm := range r.members {
				if mm.id == id {
					return r.index, mm, true
				}
			}
		}
	}
	return 0, boMember{}, false
}

func (h *hub) boHasPresenter(r *boRoom) bool {
	for _, m := range r.members {
		if m.role.PresenterLevel() {
			return true
		}
	}
	return false
}

// ---- the hooks of the shared code ----

// boClosedByParent: this sub-hub was closed by its main room because the session ended (idleCloseReason).
func (h *hub) boClosedByParent() bool {
	c := h.boChildOf()
	return c != nil && c.closing && !c.byLimit
}

// boClosedByLimit: this sub-hub was closed with its main room at the end of the grace of the time limit (idleCloseReason).
func (h *hub) boClosedByLimit() bool {
	c := h.boChildOf()
	return c != nil && c.closing && c.byLimit
}

// boKeepsCaptions: a member that leaves a room of a breakout session with reason "moved" is on its way to another room of the same
// session and comes back, so the captions of the room are not ended because no presenter-level member is left in it (captions.go):
// the members that stay keep captioning and the state is what a returning presenter finds. When the session record ends with
// nobody presenter-level in the main room, boTeardown ends them (boCaptionsAfterTeardown).
func (h *hub) boKeepsCaptions(reason protocol.LeaveReason) bool {
	b := h.st.bo
	return reason == protocol.LeaveMoved && b != nil && (b.session != nil || b.child != nil)
}

// boKeepHostSeat is the rule of the host election that belongs to the breakout rooms: when the host (or the host of a
// sub-room) leaves with reason "moved" it is going to another room of the same session, so a guest is not made host in its
// place; a presenter-level member still is.
func (h *hub) boKeepHostSeat(next *peer, reason protocol.LeaveReason) bool {
	return reason == protocol.LeaveMoved && h.st.bo != nil && (h.st.bo.session != nil || h.st.bo.child != nil) && !next.role.PresenterLevel()
}

// boTicketValid is the state half of step 3 of the join: the ticket belongs to this session, has not been revoked and the
// session is open (a sub-hub), or the parent registered it (the main hub, also inside the return window).
func (h *hub) boTicketValid(c auth.BreakoutClaims) bool {
	b := h.st.bo
	if b == nil {
		return false
	}
	if ch := b.child; ch != nil {
		if c.SessionID != ch.sid {
			return false
		}
		if _, revoked := ch.revoked[c.JTI]; revoked {
			return false
		}
		_, kept := ch.keep[c.JTI]
		return kept || (ch.snap != nil && ch.snap.open)
	}
	s := b.session
	if s == nil || c.SessionID != s.sid || c.Room != string(h.id) {
		return false
	}
	_, ok := s.tickets[c.JTI]
	return ok
}

// boRestoreMainState is step 8 of the join: a member that comes back to the main room with a ticket gets the role it had
// when it left (saved by clientUuid), so that a presenter is a presenter again whatever the ticket says.
func (h *hub) boRestoreMainState(jc *joinState) {
	s := h.boSession()
	if s == nil || jc.ticket == nil {
		return
	}
	if role, ok := s.saved[jc.cmd.Session.ClientUUID]; ok && role.PresenterLevel() {
		jc.ticket.Presenter = true
	}
}

// boAfterCommit runs at the end of a committed join: the saved role is spent, a pending breakout.state goes out (the new
// member has its room.joined by now, so it is a safe moment to push).
func (h *hub) boAfterCommit(id PeerID) {
	s := h.boSession()
	if s == nil {
		return
	}
	if p := h.st.peers[id]; p != nil {
		delete(s.saved, p.clientUUID)
	}
	if s.pending {
		h.boNotify("")
	}
	h.boSave()
}

// boAfterLeft runs after a member left (afterMemberLeft): a presenter-level member that moves away has its role saved.
func (h *hub) boAfterLeft(gone *peer, reason protocol.LeaveReason) {
	s := h.boSession()
	if s == nil {
		return
	}
	if reason == protocol.LeaveMoved && gone.role.PresenterLevel() && gone.clientUUID != "" {
		s.saved[gone.clientUUID] = gone.role
	}
	if s.pending {
		h.boNotify("")
	}
	h.boSave()
}

// boMaxRooms and boMaxMinutes are the configured limits, never above those of the protocol.
func (h *hub) boMaxRooms() int {
	if n := h.cfg.BreakoutMaxRooms; n > 0 && n < protocol.BreakoutRoomsMax {
		return n
	}
	return protocol.BreakoutRoomsMax
}

func (h *hub) boMaxMinutes() int {
	if n := h.cfg.BreakoutMaxMinutes; n > 0 && n < protocol.BreakoutDurationMaxMinutes {
		return n
	}
	return protocol.BreakoutDurationMaxMinutes
}

// sortedIDs lists the keys of a set of peers in order (deterministic pushes).
func sortedIDs(ids []PeerID) []PeerID {
	out := append([]PeerID(nil), ids...)
	sort.Slice(out, func(i, j int) bool { return out[i] < out[j] })
	return out
}
