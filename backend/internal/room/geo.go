package room

import (
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// Geolocation with consent (P2-T22, 02 section 5.14).
//
// geo.request (presenter-level, targetPeerId required) records a PENDING request (requester, target,
// requestId) and forwards it to the target. geo.grant and geo.deny (targetPeerId = the requester) are delivered
// only when a pending request matches ALL of: the request id, the sender as the target of that request, and the
// addressed member as its requester. Anything else is geo.no_pending_request: no member can send a position to
// another unasked, and a grant for another requester's request id gets the same answer as an unknown id (no
// oracle). A grant or a denial consumes the request, so it cannot be answered twice.
//
// A request lives geoRequestTTL (120 s) on the hub clock. Requests are created in time order and all live the
// same time, so the list is also ordered by expiry and ONE timer (timerGeoExpiry), armed on the head, covers
// them; the timer re-enters the hub as a command. A grant that arrives at or after the expiry is refused even if
// the timer has not run yet. The expiry is silent (nothing is pushed to the requester, who keeps a timer of its own).
// geo.deny{timeout} is NOT this expiry: it is the TIMEOUT error of the browser's geolocation API (like denied and
// unavailable), sent by the target; after the expiry it too finds no pending request.
//
// The same request id sent again by the same requester while the first is pending is ignored: it is
// acknowledged and nothing is delivered (parity: request-id dedupe). The pending requests are bounded (geoRoomMax
// in the room, geoRequesterMax per requester): beyond that the request is refused with rate.limited and the time
// until the oldest of the requester's expires. (The 1 request per 10 s, burst 2, of the geo.request bucket lets one
// session create about 13 in 120 s, so the per-requester bound is not reachable through the router: it stays as defence
// in depth for a command that does not come through it.)
//
// A pending request is dropped when its requester or its target leaves. Pending requests are NOT kept in the
// rebuild seed: after a rebuild a grant is refused with geo.no_pending_request and the requester asks again
// (fail closed: a consent is never inferred).
//
// The position (the coordinates, plaintext or sealed) is delivered only to the requester, as a relay
// (h.relayTo), never broadcast and never logged: the commands print the session and the id only (MemberCmd).

const (
	// geoRequestTTL is how long a request waits for its answer.
	geoRequestTTL = 120 * time.Second
	// geoRoomMax and geoRequesterMax bound the pending requests of a room and of one requester.
	geoRoomMax      = 64
	geoRequesterMax = 16
)

var errNoPendingGeo = &protocol.ErrorBody{Code: protocol.CodeGeoNoPendingRequest, Field: "/payload/requestId", Message: "no matching pending geolocation request"}

// geoRequest is one pending request.
type geoRequest struct {
	id        string
	requester PeerID
	target    PeerID
	expires   time.Time
}

// geoState is the pending requests of a room, ordered by creation and so by expiry.
type geoState struct {
	list []geoRequest
	// roomMax and requesterMax are the bounds above; the fields exist so that tests can lower them.
	roomMax, requesterMax int
}

// geoStateOf returns the pending requests, creating the state (and registering the timer handler) on first use.
func (h *hub) geoStateOf() *geoState {
	if h.st.geo == nil {
		h.st.geo = &geoState{roomMax: geoRoomMax, requesterMax: geoRequesterMax}
		h.st.handlers[timerGeoExpiry] = h.geoExpire
	}
	return h.st.geo
}

// geoSweep drops the requests expired at now and arms the timer on the next one.
func (h *hub) geoSweep() {
	gs := h.st.geo
	if gs == nil {
		return
	}
	now := h.clock.Now()
	n := 0
	for n < len(gs.list) && !now.Before(gs.list[n].expires) {
		n++
	}
	gs.list = gs.list[n:]
	h.geoArm()
}

// geoExpire is the handler of timerGeoExpiry.
func (h *hub) geoExpire() { h.geoSweep() }

// geoArm sets the one timer on the earliest expiry, or cancels it when nothing is pending.
func (h *hub) geoArm() {
	gs := h.st.geo
	if gs == nil || len(gs.list) == 0 {
		h.cancelTimer(timerGeoExpiry)
		return
	}
	d := gs.list[0].expires.Sub(h.clock.Now())
	if d < 0 {
		d = 0
	}
	h.schedule(timerGeoExpiry, d)
}

// find returns the index of the live request of requester with the id, or -1.
func (gs *geoState) find(now time.Time, requester PeerID, id string) int {
	for i := range gs.list {
		if r := &gs.list[i]; r.id == id && r.requester == requester && now.Before(r.expires) {
			return i
		}
	}
	return -1
}

// match returns the index of the live request id from requester to target, or -1.
func (gs *geoState) match(now time.Time, id string, requester, target PeerID) int {
	if i := gs.find(now, requester, id); i >= 0 && gs.list[i].target == target {
		return i
	}
	return -1
}

func (gs *geoState) remove(i int) { gs.list = append(gs.list[:i], gs.list[i+1:]...) }

// geoMemberLeft drops the requests that involve the member that left.
func (h *hub) geoMemberLeft(gone *peer) {
	gs := h.st.geo
	if gs == nil {
		return
	}
	kept := gs.list[:0]
	for _, r := range gs.list {
		if r.requester != gone.id && r.target != gone.id {
			kept = append(kept, r)
		}
	}
	gs.list = kept
	h.geoArm()
}

// GeoRequestCmd is geo.request: a request, presenter-level, to the member in Target (required).
type GeoRequestCmd struct {
	MemberCmd
	Target  PeerID
	Request protocol.GeoRequest
}

func (c GeoRequestCmd) exec(h *hub) {
	from := h.sender(&c.MemberCmd)
	if from == nil || !h.needPresenter(&c.MemberCmd, from) {
		return
	}
	to := h.target(&c.MemberCmd, from, c.Target)
	if to == nil {
		return
	}
	h.geoSweep()
	gs := h.geoStateOf()
	now := h.clock.Now()
	if gs.find(now, from.id, c.Request.RequestID) >= 0 {
		h.respond(&c.MemberCmd, from, nil) // the same request again: ignored
		return
	}
	mine, oldest := 0, time.Time{}
	for i := range gs.list {
		if gs.list[i].requester == from.id {
			if mine == 0 {
				oldest = gs.list[i].expires
			}
			mine++
		}
	}
	if len(gs.list) >= gs.roomMax || mine >= gs.requesterMax {
		if mine == 0 {
			oldest = gs.list[0].expires // the room is full of other requesters' requests: wait for the first to end
		}
		retry := max(oldest.Sub(now).Milliseconds(), 1)
		h.refuse(&c.MemberCmd, &protocol.ErrorBody{Code: protocol.CodeRateLimited, Message: "too many pending geolocation requests", RetryAfterMs: retry})
		return
	}
	frame, err := h.encodeRelay(from, "geo.request", c.ID, to.id, c.Request)
	if err != nil {
		h.log.Error("relay_encode", "type", "geo.request", "err", err)
		h.refuse(&c.MemberCmd, errInternal)
		return
	}
	gs.list = append(gs.list, geoRequest{id: c.Request.RequestID, requester: from.id, target: to.id, expires: now.Add(geoRequestTTL)})
	h.geoArm()
	h.respond(&c.MemberCmd, from, nil, func() { h.relayTo(to, OutboundFrame{Bytes: frame}) })
}

// GeoGrantCmd is geo.grant: a request of the target of a pending request, to its requester (Target).
type GeoGrantCmd struct {
	MemberCmd
	Target PeerID
	Grant  protocol.GeoGrant
}

func (c GeoGrantCmd) exec(h *hub) {
	h.geoAnswer(&c.MemberCmd, c.Target, c.Grant.RequestID, "geo.grant", c.Grant)
}

// GeoDenyCmd is geo.deny: a request of the target of a pending request, to its requester (Target).
type GeoDenyCmd struct {
	MemberCmd
	Target PeerID
	Deny   protocol.GeoDeny
}

func (c GeoDenyCmd) exec(h *hub) {
	h.geoAnswer(&c.MemberCmd, c.Target, c.Deny.RequestID, "geo.deny", c.Deny)
}

// geoAnswer is the common path of a grant and a denial: the sender must be the target of a live pending request
// of the addressed member with this id; the request is consumed and the answer goes to the requester only.
func (h *hub) geoAnswer(c *MemberCmd, target PeerID, requestID string, typ protocol.MessageType, payload protocol.Payload) {
	from := h.sender(c)
	if from == nil {
		return
	}
	to := h.target(c, from, target)
	if to == nil {
		return
	}
	gs := h.st.geo
	i := -1
	if gs != nil {
		i = gs.match(h.clock.Now(), requestID, to.id, from.id)
	}
	if i < 0 {
		h.refuse(c, errNoPendingGeo)
		return
	}
	frame, err := h.encodeRelay(from, typ, c.ID, to.id, payload)
	if err != nil {
		h.log.Error("relay_encode", "type", string(typ), "err", err)
		h.refuse(c, errInternal)
		return
	}
	gs.remove(i)
	h.geoArm()
	h.respond(c, from, nil, func() { h.relayTo(to, OutboundFrame{Bytes: frame}) })
}

var (
	_ executor = GeoRequestCmd{}
	_ executor = GeoGrantCmd{}
	_ executor = GeoDenyCmd{}
)
