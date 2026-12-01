package room

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"slices"
	"sort"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// The requests of a member (breakout.open, close, move, join, return, broadcast, help, state) and the session they act on
// (see the head of breakout.go). Each command embeds MemberCmd and answers exactly once on every branch. The authorization
// is the role of the sender in the member table of the hub that received the request (needPresenter), never the payload.

// BreakoutOpenCmd is breakout.open: a presenter-level member of a MAIN room opens a session (a request; ack.result =
// BreakoutOpenResult). The rooms are created, every assigned member gets breakout.move{reason:"host"}, every other member of
// the main room gets breakout.ticket for the main room, and everybody gets breakout.state{reason:"opened"}, all before the ack.
type BreakoutOpenCmd struct {
	MemberCmd
	Rooms       []string
	DurationMin int
	AllowReturn bool
	Assignments map[string]int
}

// BreakoutCloseCmd is breakout.close (a request, presenter-level, in any room of the session).
type BreakoutCloseCmd struct{ MemberCmd }

// BreakoutMoveCmd is breakout.move: a presenter-level member orders Target to a room (RoomIndex, -1 = main); the result is
// BreakoutMoveResult.
type BreakoutMoveCmd struct {
	MemberCmd
	Target    PeerID
	RoomIndex int
}

// BreakoutJoinCmd is breakout.join: a presenter-level member moves itself.
type BreakoutJoinCmd struct {
	MemberCmd
	RoomIndex int
}

// BreakoutReturnCmd is breakout.return: a member of a sub-room goes back to the main room.
type BreakoutReturnCmd struct{ MemberCmd }

// BreakoutBroadcastCmd is breakout.broadcast: a message to one room (RoomIndex) or to all, the main room included (nil).
type BreakoutBroadcastCmd struct {
	MemberCmd
	Message   string
	RoomIndex *int
}

// BreakoutHelpCmd is breakout.help: a guest in a sub-room asks for a presenter.
type BreakoutHelpCmd struct{ MemberCmd }

// BreakoutStateCmd is the breakout.state request: the state as the sender sees it.
type BreakoutStateCmd struct{ MemberCmd }

var (
	_ executor = BreakoutOpenCmd{}
	_ executor = BreakoutCloseCmd{}
	_ executor = BreakoutMoveCmd{}
	_ executor = BreakoutJoinCmd{}
	_ executor = BreakoutReturnCmd{}
	_ executor = BreakoutBroadcastCmd{}
	_ executor = BreakoutHelpCmd{}
	_ executor = BreakoutStateCmd{}
	_ executor = ChildEvent{}
	_ executor = (*boSnapCmd)(nil)
	_ executor = (*boDeliverCmd)(nil)
	_ executor = boDenyCmd{}
	_ executor = boRevokeCmd{}
	_ executor = boBanCmd{}
	_ executor = boKeepCmd{}
	_ executor = boProbeCmd{}
	_ executor = boLimitCmd{}
	_ executor = boFamilyCloseCmd{}
	_ executor = boChildCloseCmd{}
	_ executor = boEjectCmd{}
	_ executor = boForwardCmd{}
	_ executor = (*boReplyCmd)(nil)
)

func (c BreakoutOpenCmd) exec(h *hub) { h.boOpen(&c) }

func (c BreakoutCloseCmd) exec(h *hub) { h.boMemberOp(&c.MemberCmd, boOp{kind: boOpClose}) }

func (c BreakoutMoveCmd) exec(h *hub) {
	h.boMemberOp(&c.MemberCmd, boOp{kind: boOpMove, target: c.Target, room: c.RoomIndex})
}

func (c BreakoutJoinCmd) exec(h *hub) {
	h.boMemberOp(&c.MemberCmd, boOp{kind: boOpJoin, room: c.RoomIndex})
}

func (c BreakoutReturnCmd) exec(h *hub) { h.boMemberOp(&c.MemberCmd, boOp{kind: boOpReturn}) }

func (c BreakoutBroadcastCmd) exec(h *hub) {
	h.boMemberOp(&c.MemberCmd, boOp{kind: boOpBroadcast, msg: c.Message, scope: c.RoomIndex})
}

func (c BreakoutHelpCmd) exec(h *hub) { h.boMemberOp(&c.MemberCmd, boOp{kind: boOpHelp}) }

func (c BreakoutStateCmd) exec(h *hub) {
	from := h.sender(&c.MemberCmd)
	if from == nil {
		return
	}
	v := h.boView(from)
	if v == nil { // no session, or not open: the inactive state
		v = &protocol.BreakoutState{Now: h.clock.Now().UnixMilli(), IsMain: h.opts.Parent == nil}
	}
	h.respond(&c.MemberCmd, from, v)
}

// ---- the operations the parent decides ----

type boOpKind uint8

const (
	boOpClose boOpKind = iota + 1
	boOpMove
	boOpJoin
	boOpReturn
	boOpBroadcast
	boOpHelp
)

// boOp is a request in the form the parent decides it.
type boOp struct {
	kind   boOpKind
	target PeerID
	room   int
	msg    string
	scope  *int
}

// boActor is the sender of a request, as the hub that received it describes it.
type boActor struct {
	m         boMember
	room      int // -1: the main room
	presenter bool
}

// boMemberOp is the common path of the requests of a member: in a main room the hub decides, in a sub-room it forwards.
func (h *hub) boMemberOp(c *MemberCmd, op boOp) {
	from := h.sender(c)
	if from == nil {
		return
	}
	a := boActor{m: h.boMemberOf(from), room: -1, presenter: from.role.PresenterLevel()}
	if h.opts.Parent == nil {
		res, e := h.boRun(op, a)
		if e != nil {
			h.refuse(c, e)
			return
		}
		h.respond(c, from, res)
		return
	}
	// A sub-room: what needs a presenter is checked here, on this hub's own table, before the parent is asked.
	switch op.kind {
	case boOpClose, boOpMove, boOpJoin, boOpBroadcast:
		if !h.needPresenter(c, from) {
			return
		}
	case boOpHelp:
		ch := h.boChildOf()
		switch {
		case ch == nil || ch.snap == nil || !ch.snap.open:
			h.refuse(c, errBoNotOpen)
			return
		case from.role.PresenterLevel() || h.localPresenter():
			h.refuse(c, errBoPresenterPresent)
			return
		}
	}
	h.boForward(c, op, a)
}

// localPresenter: a presenter-level member is in this room.
func (h *hub) localPresenter() bool {
	for _, p := range h.st.peers {
		if p.role.PresenterLevel() {
			return true
		}
	}
	return false
}

// boRun decides an operation on the session (main hub). Whatever frames it causes are queued before it returns; the caller
// answers afterwards.
func (h *hub) boRun(op boOp, a boActor) (any, *protocol.ErrorBody) {
	s := h.boSession()
	if s == nil || h.opts.Parent != nil {
		return nil, errBoNotOpen
	}
	needPresenter := func() *protocol.ErrorBody {
		switch {
		case !a.presenter:
			return errForbidden
		case !s.open:
			return errBoNotOpen
		}
		return nil
	}
	switch op.kind {
	case boOpClose:
		if e := needPresenter(); e != nil {
			return nil, e
		}
		h.boClose(protocol.BreakoutReasonClosed)
		return nil, nil
	case boOpMove:
		if e := needPresenter(); e != nil {
			return nil, e
		}
		loc, tm, ok := h.boLocate(op.target)
		switch {
		case !ok:
			return nil, errNoTarget
		case tm.id == a.m.id:
			return nil, errSelf
		}
		if e := h.boCheckRoom(s, op.room); e != nil {
			return nil, e
		}
		if loc == op.room {
			return protocol.BreakoutMoveResult{Moved: false}, nil
		}
		if e := h.boMove(tm, loc, op.room, protocol.BreakoutMoveHost); e != nil {
			return nil, e
		}
		return protocol.BreakoutMoveResult{Moved: true}, nil
	case boOpJoin:
		if e := needPresenter(); e != nil {
			return nil, e
		}
		if e := h.boCheckRoom(s, op.room); e != nil {
			return nil, e
		}
		if a.room == op.room {
			return nil, nil
		}
		return nil, h.boMove(a.m, a.room, op.room, protocol.BreakoutMoveSelf)
	case boOpReturn:
		switch {
		case a.room < 0:
			return nil, errForbidden // only a member of a sub-room returns
		case s.open && !a.presenter && !s.allowReturn:
			return nil, errBoReturn
		}
		return nil, h.boMove(a.m, a.room, -1, protocol.BreakoutMoveSelf)
	case boOpBroadcast:
		if e := needPresenter(); e != nil {
			return nil, e
		}
		return h.boBroadcast(s, op, a)
	case boOpHelp:
		return h.boHelp(s, a)
	}
	return nil, errInternal
}

func (h *hub) boCheckRoom(s *boSession, i int) *protocol.ErrorBody {
	if i < -1 || i >= len(s.rooms) || (i >= 0 && s.rooms[i].gone) {
		return errBoRoom
	}
	return nil
}

func (h *hub) boBroadcast(s *boSession, op boOp, a boActor) (any, *protocol.ErrorBody) {
	if op.scope != nil {
		if e := h.boCheckRoom(s, *op.scope); e != nil {
			return nil, e
		}
	}
	msg := protocol.BreakoutMessage{Message: op.msg, FromName: a.m.name, FromPeerID: string(a.m.id)}
	n := 0
	if op.scope == nil || *op.scope < 0 {
		n += h.boDeliverRoom(-1, "breakout.message", msg, true)
	}
	for _, r := range s.rooms {
		if !r.gone && (op.scope == nil || *op.scope == r.index) {
			n += h.boDeliverRoom(r.index, "breakout.message", msg, true)
		}
	}
	return protocol.BreakoutBroadcastResult{Delivered: n}, nil
}

func (h *hub) boHelp(s *boSession, a boActor) (any, *protocol.ErrorBody) {
	switch {
	case !s.open:
		return nil, errBoNotOpen
	case a.room < 0:
		return nil, errForbidden
	}
	r := s.rooms[a.room]
	switch {
	case a.presenter || h.boHasPresenter(r):
		return nil, errBoPresenterPresent
	case r.help != nil:
		return nil, errBoHelpPending
	}
	r.help = &boHelp{peer: a.m.id, name: a.m.name, at: h.clock.Now()}
	h.boDeliverManagers("breakout.help", protocol.BreakoutHelpNotice{RoomIndex: r.index, RoomName: r.name, PeerName: a.m.name})
	h.boNotify("")
	h.boSave()
	return protocol.BreakoutHelpResult{Pending: true}, nil
}

// boSettleHelp clears the help requests that are over: a presenter is in the room, it is empty, or the one who asked left.
func (h *hub) boSettleHelp(s *boSession) {
	for _, r := range s.rooms {
		if r.help == nil {
			continue
		}
		asked := false
		for _, m := range r.members {
			asked = asked || m.id == r.help.peer
		}
		if !asked || h.boHasPresenter(r) {
			r.help = nil
		}
	}
}

// ---- tickets and moves ----

type boIssued struct {
	token boSecret
	exp   time.Time
	room  string
	name  string
}

// boIssue mints the ticket of member m for room dst (-1: the main room) and registers its jti; the ticket m held before is
// revoked (one live ticket per clientUuid).
func (h *hub) boIssue(s *boSession, m boMember, dst int) (boIssued, *protocol.ErrorBody) {
	if h.tokens == nil {
		return boIssued{}, errBoUnavailable
	}
	id, name := string(s.main), string(s.main) // the main room is named by its own slug
	if dst >= 0 {
		id, name = string(s.rooms[dst].id), s.rooms[dst].name
	}
	tok, claims, err := h.tokens.IssueBreakoutTicket(auth.BreakoutClaims{
		Room: id, Main: string(s.main), SessionID: s.sid, UUID: m.uuid, Identity: m.subject, Presenter: m.role.PresenterLevel(),
	})
	if err != nil {
		h.log.Error("breakout_ticket", "peer", string(m.id), "err", err) // the error carries no claim value
		return boIssued{}, errInternal
	}
	if old, ok := s.byUUID[m.uuid]; ok {
		h.boDropTicket(s, old)
	}
	s.tickets[claims.JTI] = boTicket{uuid: m.uuid, room: dst, exp: claims.ExpiresAt}
	s.byUUID[m.uuid] = claims.JTI
	return boIssued{token: boSecret(tok), exp: claims.ExpiresAt, room: id, name: name}, nil
}

func (i boIssued) order(dst int, reason protocol.BreakoutMoveReason) protocol.BreakoutMoveOrder {
	return protocol.BreakoutMoveOrder{RoomID: i.room, RoomName: i.name, IsMain: dst < 0, Reason: reason, Ticket: string(i.token), ExpiresAt: i.exp.UnixMilli()}
}

// boMove orders member m, now in room loc, to room dst with a fresh ticket. The member is in the new room when its join is
// committed there; this only sends the order (kept for a member in its grace).
func (h *hub) boMove(m boMember, loc, dst int, reason protocol.BreakoutMoveReason) *protocol.ErrorBody {
	s := h.boSession()
	iss, e := h.boIssue(s, m, dst)
	if e != nil {
		return e
	}
	h.boDeliverPeer(m.id, loc, "breakout.move", iss.order(dst, reason), true)
	h.boSave()
	return nil
}

// ---- open ----

func (h *hub) boOpen(c *BreakoutOpenCmd) {
	m := &c.MemberCmd
	from := h.sender(m)
	if from == nil || !h.needPresenter(m, from) {
		return
	}
	switch {
	case h.opts.Parent != nil:
		h.refuse(m, errBoNested)
		return
	case h.cfg.BreakoutDisabled || h.tokens == nil || h.mgr == nil:
		h.refuse(m, errBoUnavailable)
		return
	case h.st.shuttingDown:
		h.refuse(m, errShuttingDown)
		return
	case len(c.Rooms) < 1 || len(c.Rooms) > h.boMaxRooms():
		h.refuse(m, errBoRooms)
		return
	case c.DurationMin < 0 || c.DurationMin > h.boMaxMinutes():
		h.refuse(m, errBoMinutes)
		return
	}
	if old := h.boSession(); old != nil {
		if old.open || h.boLiveChildren(old) > 0 {
			h.refuse(m, errBoAlreadyOpen)
			return
		}
		h.boTeardown() // an ended session that only holds main-room tickets: replaced
	}
	sid := h.newID()
	rooms, err := h.boCreateRooms(sid, c.Rooms)
	if err != nil {
		h.refuse(m, err)
		return
	}
	now := h.clock.Now()
	s := &boSession{
		sid: sid, main: h.id, rooms: rooms, allowReturn: c.AllowReturn, open: true,
		tickets: map[string]boTicket{}, byUUID: map[string]string{}, saved: map[string]protocol.Role{},
	}
	if c.DurationMin > 0 {
		s.endsAt = now.Add(time.Duration(c.DurationMin) * time.Minute)
	}
	b := h.boS()
	b.session = s
	h.st.liveChildren = len(rooms)
	s.mainMembers = h.boLocalMembers()

	// The orders and the tickets are minted before anything is sent, so that a failure is reported as "skipped".
	type move struct {
		m   boMember
		dst int
		iss boIssued
	}
	var moves []move
	var skipped []string
	assigned := map[PeerID]bool{}
	ids := make([]string, 0, len(c.Assignments))
	for id := range c.Assignments {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		idx := c.Assignments[id]
		p := h.st.peers[PeerID(id)]
		if p == nil || idx < 0 || idx >= len(rooms) {
			skipped = append(skipped, id)
			continue
		}
		mm := h.boMemberOf(p)
		iss, e := h.boIssue(s, mm, idx)
		if e != nil {
			skipped = append(skipped, id)
			continue
		}
		assigned[p.id] = true
		moves = append(moves, move{mm, idx, iss})
	}
	var tickets []struct {
		p   *peer
		iss boIssued
	}
	for _, p := range h.sortedPeers() {
		if assigned[p.id] {
			continue
		}
		if iss, e := h.boIssue(s, h.boMemberOf(p), -1); e == nil {
			tickets = append(tickets, struct {
				p   *peer
				iss boIssued
			}{p, iss})
		}
	}

	if s.endsAt.IsZero() {
		h.cancelTimer(timerBoEnd)
		h.cancelTimer(timerBoWarn)
	} else {
		h.schedule(timerBoEnd, s.endsAt.Sub(now))
		h.schedule(timerBoWarn, max(s.endsAt.Sub(now)-boWarnLead, 0))
	}
	h.boEvaluate()
	refs := make([]protocol.BreakoutRoomRef, len(rooms))
	for i, r := range rooms {
		refs[i] = protocol.BreakoutRoomRef{Index: r.index, Name: r.name}
	}
	h.boSave()
	h.publishMembers()
	h.respond(m, from, protocol.BreakoutOpenResult{SessionID: sid, Rooms: refs, Skipped: skipped},
		func() {
			h.boPush(protocol.BreakoutReasonOpened)
			for _, r := range rooms {
				h.boSendLimit(r, false)
			}
		},
		func() {
			for _, mv := range moves {
				h.boDeliverPeer(mv.m.id, -1, "breakout.move", mv.iss.order(mv.dst, protocol.BreakoutMoveHost), true)
			}
			for _, t := range tickets {
				h.boSendFrameTo(t.p, "breakout.ticket", protocol.BreakoutTicket{RoomID: t.iss.room, Ticket: string(t.iss.token), ExpiresAt: t.iss.exp.UnixMilli()}, true)
			}
		})
}

// boCreateRooms creates the sub-hubs of a session (all or none).
func (h *hub) boCreateRooms(sid string, names []string) ([]*boRoom, *protocol.ErrorBody) {
	rooms := make([]*boRoom, 0, len(names))
	var made []*hub
	rollback := func() {
		for _, ch := range made {
			_ = ch.TrySubmit(boChildCloseCmd{}) // a new hub has an empty queue
		}
	}
	for i, name := range names {
		var raw [6]byte
		if _, err := rand.Read(raw[:]); err != nil {
			rollback()
			return nil, errInternal
		}
		id, err := protocol.FormatBreakoutID(string(h.id), i+1, hex.EncodeToString(raw[:]))
		if err != nil {
			rollback()
			return nil, errInternal
		}
		if name == "" {
			name = fmt.Sprintf("Room %d", i+1)
		}
		idx, rname := i, name
		ch, err := h.mgr.registerChild(h, RoomID(id), func(nh *hub) {
			nh.boS().child = &boChild{parent: h.id, sid: sid, index: idx, name: rname, revoked: map[string]struct{}{}}
			if h.st.mod != nil { // the bans of the main room hold in its sub-rooms
				nh.modS().bans = slices.Clone(h.st.mod.bans)
			}
			nh.publishMembers() // the rebuild seed of a hub that has had no membership change yet
		})
		if err != nil {
			rollback()
			if errors.Is(err, ErrServerDraining) {
				return nil, errShuttingDown
			}
			return nil, errBoBusy
		}
		made = append(made, ch)
		rooms = append(rooms, &boRoom{index: i, name: name, id: RoomID(id)})
	}
	return rooms, nil
}
