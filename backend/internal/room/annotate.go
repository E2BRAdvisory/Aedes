package room

import (
	"bytes"
	"encoding/json"
	"sort"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// Screen-share annotations (P2-T21, 02 section 5.11). A member draws on the screen share of another member (the
// "screen owner": the peer whose media.screen is true). The hub is the authority on three things only: WHO may
// do what (owner of the screen, drawer of an annotation, any member while the owner allows it), WHAT is stored
// (quotas, replay for late joiners) and WHEN it all goes away (the owner stops sharing or leaves, a drawer
// leaves). It never looks at the content of a body: a plaintext body was validated by the router and a sealed
// (#clavis) one is opaque, so the hub neither parses nor logs either (a drawing is user content: only ids,
// types and counts reach a log line).
//
// One command, AnnotateCmd, serves the 15 client-to-server types; it is a member command (member.go) and
// switches on the type. The payload is the struct the router decoded and validated; the hub encodes every
// copy itself, stamps drawerId from the SESSION (never from the payload: Validate clears it) and keeps the
// sender's envelope id on the copy (receivers dedupe on (senderId, id)).
//
// What is stored and what is not.
//
//   - annotate.stroke, annotate.laser and annotate.text.draft are RELAYED ONLY: a droppable frame to every other
//     member, never stored and never grace-buffered (02 section 4.6; they are events: a failure is a coalesced
//     session.error). They need the permission to draw.
//   - the other twelve types change the stored state (shapes <= 500 and texts <= 200 per room, keyed by
//     screenOwnerId:annotationId) or the permissions of one screen. They are requests: the ack comes after the
//     pushes, which go to every member EXCEPT the sender (the sender drew locally and has the ack), the
//     permissions to everybody including the sender (02 section 5.11, "incl. sender"). A member in its resume
//     grace is skipped: the room.joined of its resume replays the stored state (the push of a stored state is
//     "snapshot-recovered", 02 section 3.4), and the grace buffer holds relays only.
//
// Authorization (read from the hub's member table and from the stored annotation, never from the payload):
//
//	permissions / restore / text.clear   the owner of the screen
//	create, stroke, laser, text.draft    the owner, or any member while the owner has not turned drawing off
//	move, update, delete                 the owner or the drawer of that annotation (no permission needed: a
//	                                     drawer keeps its own annotations when the owner turns drawing off)
//	shape.clear                          any member: the owner clears the whole screen (clearAll), anybody else
//	                                     only the shapes it drew
//
// Order of the checks: sender is a member (room.not_joined) -> the screen owner is a member that shares its
// screen (annotate.not_sharing) -> authorization (annotate.forbidden) -> the annotation (annotate.not_found /
// annotate.exists) -> the quotas (annotate.limit_reached).
//
// One id space. A shape and a text of one screen cannot share an annotationId (annotate.exists): the E2EE
// binding of a body is annotate/<screenOwnerId>:<annotationId>, so two bodies under one binding would let the
// server swap a text for a shape.
//
// Cleanup (02 sections 5.3.3, 5.5, 5.11).
//
//   - peer.status{screen:false} (onScreenStopped) and the departure of the owner (annAfterLeft) drop the
//     permissions and every annotation of that screen, silently: the clients drop the overlay with the tile.
//   - the departure of a drawer removes the texts it drew on the OTHER screens, each with an
//     annotate.text.delete push (its shapes stay: parity). dropMember calls annAfterLeft only when the
//     membership really ends, so a member in its grace keeps its annotation ownership (02 section 4.6).
//   - a text restored for a drawer that is no longer a member is refused (peer.not_found): the text of a
//     departed drawer is removed by rule, and restoring it would break that rule. A shape restored for a
//     departed drawer is accepted (shapes outlive their drawer).
//
// Restore needs an erase to undo (a tightening of a gap of 02 section 5.11, which lets the owner name any drawer).
// Every annotation removed by delete or clear leaves a tomb (screenOwnerId:annotationId -> drawer and kind) in
// annState.tombs, at most annTombsMax of them (the oldest goes first), dropped with the screen (screen:false,
// leave) and consumed by the restore. A restore is accepted only for a tomb of the same kind and the same drawer: no
// tomb is annotate.not_found, another drawer or kind is annotate.forbidden. So an owner cannot attribute a
// shape that never existed to somebody else.
//
// Budget of room.joined (gap of 02 section 5.11, which counts annotations but not bytes). 500 shapes of up to
// 160 KiB do not fit the 1 MiB cap of room.joined (protocol.OutboundEnvelopeMaxBytes), and the polls already
// claim up to 654 KiB of it in the worst case (polls.go). The stored state therefore has a budget in BYTES,
// annBytesMax = 256 KiB, counted as the bytes the replay spends on each annotation: its body AS room.joined
// ENCODES IT (json.Marshal writes <, > and & as six bytes and U+2028/U+2029 as six bytes for three, see
// annWireLen: a member must not be able to inflate the snapshot with text full of "<"), its annotationId and
// annItemOverhead; a create, restore, update or move that would go over it is annotate.limit_reached, as is
// the count quota. A room that draws pencil shapes of 3 KiB therefore holds about 80 of them, not 500: the count
// quota is the ceiling and the byte budget is the share of room.joined that the annotations may claim.
//
// What the budget does and does not guarantee. The compile-time assertion below keeps three numbers consistent:
// the polls at their worst (654 KiB), the annotations at their budget (256 KiB) and annRestReserve (96 KiB) for
// the rest of room.joined. The reserve is a TYPICAL rest, not a worst one: with the default of 8 members, a
// 48 KiB avatar of the joiner (the one avatar encodeJoined never drops) and escaped names it measures about
// 61 KiB; with 64 members it is about 143 KiB, a full lobby adds about 32 KiB, and other features add their own.
// The guarantee that a join never fails because of the annotations is therefore NOT the budget but the last
// stage of encodeJoined (annFallback): a snapshot that is over the cap even without avatars is sent with the
// annotations left out (the owners with drawing off are kept) and a Warn line with the counts.
//
// Sealed move. annotate.shape.move and annotate.text.move carry only the new points or position. For a
// PLAINTEXT stored body the hub merges them into it, so a late joiner replays the moved annotation; for a SEALED
// body (stored or moved) it cannot merge, and the replay keeps the geometry of the last create or update.
// Live receivers see the move. A client that needs an exact replay of a moved sealed text sends annotate.text.update
// (full body, as 02 section 5.11 asks); for a sealed shape no message replaces the body but a delete and a
// create. This is reported as a gap of the specification.
//
// State lives in roomState.ann and survives a rebuild by reference (roomSeed.ann), like the whiteboard: every
// stored annotation is an immutable annObj (an update makes a new one), the commands validate everything
// before they touch the maps, and the successor recomputes the counters (adoptAnn), so a panic cannot leave
// the successor with a wrong quota.

const (
	// annItemOverhead is what the replay spends on one stored annotation besides its body and its annotationId:
	// {"screenOwnerId":"<36>","annotationId":"…","drawerId":"<36>","shape":<body>},
	annItemOverhead = 144
	// annBytesMax is the byte budget of the stored annotations of a room (see above).
	annBytesMax = 256 << 10
	// annRestReserve is the share of room.joined that the budget assumes for everything but the polls and the
	// annotations: a typical rest (about 61 KiB with 8 members), not the worst one (see above, annFallback).
	annRestReserve = 96 << 10
)

// The worst case of the polls, of the annotations and of the rest must fit the cap of room.joined (a negative
// constant does not compile).
const _ = uint(protocol.OutboundEnvelopeMaxBytes -
	protocol.PollsPerRoomMax*(pollFixedBytes+pollVotersMax*pollVoterBytes) - annBytesMax - annRestReserve)

var (
	errAnnNotSharing = &protocol.ErrorBody{Code: protocol.CodeAnnotateNotSharing, Message: "that member is not sharing a screen", Field: "/payload/screenOwnerId"}
	errAnnForbidden  = &protocol.ErrorBody{Code: protocol.CodeAnnotateForbidden, Message: "annotating this screen is not allowed for you"}
	errAnnExists     = &protocol.ErrorBody{Code: protocol.CodeAnnotateExists, Message: "annotation id already in use", Field: "/payload/annotationId"}
	errAnnLimit      = &protocol.ErrorBody{Code: protocol.CodeAnnotateLimitReached, Message: "the room holds the maximum of annotations"}
	errAnnNotFound   = &protocol.ErrorBody{Code: protocol.CodeAnnotateNotFound, Message: "no such annotation", Field: "/payload/annotationId"}
	errAnnBadBody    = &protocol.ErrorBody{Code: protocol.CodeProtocolInvalidPayload, Message: "invalid annotation body"}
	errAnnTooLarge   = &protocol.ErrorBody{Code: protocol.CodeProtocolTooLarge, Message: "the annotation body is too large"}
	errAnnNoDrawer   = &protocol.ErrorBody{Code: protocol.CodePeerNotFound, Message: "the drawer is not a member of this room", Field: "/payload/drawerId"}
)

// annKey is the key of a stored annotation: screenOwnerId:annotationId.
type annKey struct {
	owner PeerID
	id    string
}

// annObj is one stored annotation (a shape or a text). It is immutable once stored: an update stores a new one
// (same seq), and the replay and the rebuild seed point at the bytes of body without copying them.
type annObj struct {
	owner, drawer PeerID
	id            string
	text          bool
	// body is the Sealable of the shape or of the text, as transmitted (a private copy).
	body []byte
	// size is what the object counts against the byte budget; seq is the order of the first store.
	size int
	seq  uint64
}

// annCost is what an annotation counts against the byte budget: the cost of its replay, with the body as
// json.Marshal writes it into room.joined.
func annCost(id string, body []byte) int { return annItemOverhead + len(id) + annWireLen(body) }

// annWireLen is the length of body (valid JSON) once room.joined has been encoded with json.Marshal, which
// writes <, > and & as \u003c, \u003e and \u0026 (six bytes for one) and U+2028 and U+2029 as six bytes for three.
// Everything else json.Marshal leaves in a RawMessage as it is (the control characters of a valid body are
// already escaped in it; an invalid UTF-8 sequence is copied, not replaced).
func annWireLen(body []byte) int {
	n := len(body)
	for i, c := range body {
		switch {
		case c == '<' || c == '>' || c == '&':
			n += 5
		case c == 0xE2 && i+2 < len(body) && body[i+1] == 0x80 && (body[i+2] == 0xA8 || body[i+2] == 0xA9):
			n += 3
		}
	}
	return n
}

// annState is the annotation state of one room. Only the hub goroutine touches it; the rebuild seed holds a
// reference to it (the old hub has finished when the successor starts: the ownership is handed over).
type annState struct {
	items map[annKey]*annObj
	// disabled lists the owners that turned drawing off for the others.
	disabled      map[PeerID]struct{}
	shapes, texts int
	bytes         int
	seq           uint64
	// tombs are the erased annotations a restore may bring back (see the top of the file).
	tombs map[annKey]annTomb
	// bytesMax and tombsMax are annBytesMax and annTombsMax; the fields exist so that tests can lower them.
	bytesMax, tombsMax int
}

// annTombsMax bounds the tombs of a room: room for the clear of a full room.
const annTombsMax = protocol.AnnotateShapesMax + protocol.AnnotateTextsMax

// annTomb remembers who drew an erased annotation, and what it was; seq orders the tombs.
type annTomb struct {
	drawer PeerID
	text   bool
	seq    uint64
}

func newAnnState() *annState {
	return &annState{
		items: make(map[annKey]*annObj), disabled: make(map[PeerID]struct{}), tombs: make(map[annKey]annTomb),
		bytesMax: annBytesMax, tombsMax: annTombsMax,
	}
}

// adoptAnn is the successor hub's side of the rebuild: it takes the state of the seed (nil: none) and recomputes
// the counters from the items, so that a state a panic left half done cannot skew the quotas.
func adoptAnn(a *annState) *annState {
	if a == nil {
		return nil
	}
	a.shapes, a.texts, a.bytes = 0, 0, 0
	for _, it := range a.items {
		a.count(it, 1)
	}
	a.bytesMax, a.tombsMax = annBytesMax, annTombsMax
	if a.tombs == nil {
		a.tombs = make(map[annKey]annTomb)
	}
	return a
}

func (a *annState) key(it *annObj) annKey { return annKey{it.owner, it.id} }

// count adds sign (+1, -1) times it to the counters.
func (a *annState) count(it *annObj, sign int) {
	if it.text {
		a.texts += sign
	} else {
		a.shapes += sign
	}
	a.bytes += sign * it.size
}

func (a *annState) add(it *annObj) {
	a.items[a.key(it)] = it
	a.count(it, 1)
}

func (a *annState) remove(it *annObj) {
	delete(a.items, a.key(it))
	a.count(it, -1)
}

func (a *annState) replace(old, nu *annObj) {
	a.count(old, -1)
	a.items[a.key(nu)] = nu
	a.count(nu, 1)
}

// removeWhere removes every item for which drop is true and returns them in storing order.
func (a *annState) removeWhere(drop func(*annObj) bool) []*annObj {
	var gone []*annObj
	for _, it := range a.items {
		if drop(it) {
			gone = append(gone, it)
		}
	}
	sort.Slice(gone, func(i, j int) bool { return gone[i].seq < gone[j].seq })
	for _, it := range gone {
		a.remove(it)
	}
	return gone
}

// entomb leaves a tomb for each erased annotation; over annTombsMax the oldest tomb goes.
func (a *annState) entomb(gone ...*annObj) {
	for _, it := range gone {
		a.seq++
		a.tombs[a.key(it)] = annTomb{drawer: it.drawer, text: it.text, seq: a.seq}
		for len(a.tombs) > max(a.tombsMax, 1) {
			var oldest annKey
			var low uint64
			for k, t := range a.tombs {
				if low == 0 || t.seq < low {
					oldest, low = k, t.seq
				}
			}
			delete(a.tombs, oldest)
		}
	}
}

// dropScreen removes the permissions, the tombs and every annotation of the screen of owner.
func (a *annState) dropScreen(owner PeerID) []*annObj {
	delete(a.disabled, owner)
	for k := range a.tombs {
		if k.owner == owner {
			delete(a.tombs, k)
		}
	}
	return a.removeWhere(func(it *annObj) bool { return it.owner == owner })
}

// annotations returns the annotation state of the room, creating it on first use. The seed of a rebuild keeps the
// reference, never a copy (see roomSeed.ann).
func (h *hub) annotations() *annState {
	a := h.st.ann
	if a == nil {
		a = newAnnState()
		h.st.ann = a
		h.st.lastGood.ann = a
	}
	return a
}

// annMax is the count quota of shapes (or of texts).
func (h *hub) annMax(text bool) int {
	switch {
	case text && h.cfg.AnnotationTextsMax > 0:
		return h.cfg.AnnotationTextsMax
	case text:
		return protocol.AnnotateTextsMax
	case h.cfg.AnnotationShapesMax > 0:
		return h.cfg.AnnotationShapesMax
	}
	return protocol.AnnotateShapesMax
}

// annotationsState is the replay of room.joined: every stored annotation in storing order, the owners that turned
// drawing off in id order, never a nil slice. The bodies are shared with the state (immutable); the caller encodes at once.
func (h *hub) annotationsState() protocol.AnnotationsState {
	out := protocol.AnnotationsState{Disabled: []string{}, Shapes: []protocol.StoredShape{}, Texts: []protocol.StoredText{}}
	a := h.st.ann
	if a == nil {
		return out
	}
	for id := range a.disabled {
		out.Disabled = append(out.Disabled, string(id))
	}
	sort.Strings(out.Disabled)
	items := make([]*annObj, 0, len(a.items))
	for _, it := range a.items {
		items = append(items, it)
	}
	sort.Slice(items, func(i, j int) bool { return items[i].seq < items[j].seq })
	for _, it := range items {
		if it.text {
			out.Texts = append(out.Texts, protocol.StoredText{ScreenOwnerID: string(it.owner), AnnotationID: it.id, DrawerID: string(it.drawer), Text: it.body})
		} else {
			out.Shapes = append(out.Shapes, protocol.StoredShape{ScreenOwnerID: string(it.owner), AnnotationID: it.id, DrawerID: string(it.drawer), Shape: it.body})
		}
	}
	return out
}

// ---- the command ----

// AnnotateCmd is one of the 15 annotate.* messages of a member (see the comment at the top of the file). Type
// says which, Payload is the decoded, validated struct of that type (a pointer; the hub only reads it).
type AnnotateCmd struct {
	MemberCmd
	Type    protocol.MessageType
	Payload protocol.Payload
}

func (c AnnotateCmd) exec(h *hub) {
	from := h.sender(&c.MemberCmd)
	if from == nil {
		return
	}
	mc := &c.MemberCmd
	switch c.Type {
	case "annotate.permissions":
		if p, ok := c.Payload.(*protocol.AnnotatePermissions); ok {
			h.annPermissions(mc, from, p)
			return
		}
	case "annotate.stroke":
		if p, ok := c.Payload.(*protocol.AnnotateStroke); ok {
			if h.annDrawTarget(mc, from, p.ScreenOwnerID) != nil {
				out := *p
				out.DrawerID = string(from.id)
				h.annLive(mc, from, c.Type, out)
			}
			return
		}
	case "annotate.laser":
		if p, ok := c.Payload.(*protocol.AnnotateLaser); ok {
			if h.annDrawTarget(mc, from, p.ScreenOwnerID) != nil {
				out := *p
				out.DrawerID = string(from.id)
				h.annLive(mc, from, c.Type, out)
			}
			return
		}
	case "annotate.text.draft":
		if p, ok := c.Payload.(*protocol.AnnotateText); ok {
			if h.annDrawTarget(mc, from, p.ScreenOwnerID) != nil {
				out := *p
				out.DrawerID = string(from.id)
				h.annLive(mc, from, c.Type, out)
			}
			return
		}
	case "annotate.shape.create":
		if p, ok := c.Payload.(*protocol.AnnotateShapeCreate); ok {
			if h.annDrawTarget(mc, from, p.ScreenOwnerID) != nil {
				out := *p
				out.DrawerID = string(from.id)
				h.annCreate(mc, from, c.Type, false, false, PeerID(p.ScreenOwnerID), p.AnnotationID, from.id, p.Shape, out)
			}
			return
		}
	case "annotate.shape.restore":
		if p, ok := c.Payload.(*protocol.AnnotateShapeCreate); ok {
			if h.annOwnerOnly(mc, from, p.ScreenOwnerID) != nil {
				h.annCreate(mc, from, c.Type, false, true, PeerID(p.ScreenOwnerID), p.AnnotationID, PeerID(p.DrawerID), p.Shape, *p)
			}
			return
		}
	case "annotate.text.create":
		if p, ok := c.Payload.(*protocol.AnnotateText); ok {
			if h.annDrawTarget(mc, from, p.ScreenOwnerID) != nil {
				out := *p
				out.DrawerID = string(from.id)
				h.annCreate(mc, from, c.Type, true, false, PeerID(p.ScreenOwnerID), p.AnnotationID, from.id, p.Text, out)
			}
			return
		}
	case "annotate.text.restore":
		if p, ok := c.Payload.(*protocol.AnnotateText); ok {
			if h.annOwnerOnly(mc, from, p.ScreenOwnerID) == nil {
				return
			}
			if h.peerByID(PeerID(p.DrawerID)) == nil {
				h.refuse(mc, errAnnNoDrawer)
				return
			}
			h.annCreate(mc, from, c.Type, true, true, PeerID(p.ScreenOwnerID), p.AnnotationID, PeerID(p.DrawerID), p.Text, *p)
			return
		}
	case "annotate.shape.move":
		if p, ok := c.Payload.(*protocol.AnnotateShapeMove); ok {
			h.annMove(mc, from, c.Type, false, p.ScreenOwnerID, p.AnnotationID, p.Points, *p)
			return
		}
	case "annotate.text.move":
		if p, ok := c.Payload.(*protocol.AnnotateTextMove); ok {
			h.annMove(mc, from, c.Type, true, p.ScreenOwnerID, p.AnnotationID, p.Pos, *p)
			return
		}
	case "annotate.text.update":
		if p, ok := c.Payload.(*protocol.AnnotateText); ok {
			h.annUpdate(mc, from, c.Type, p)
			return
		}
	case "annotate.shape.delete":
		if p, ok := c.Payload.(*protocol.AnnotateRef); ok {
			h.annDelete(mc, from, c.Type, false, p)
			return
		}
	case "annotate.text.delete":
		if p, ok := c.Payload.(*protocol.AnnotateRef); ok {
			h.annDelete(mc, from, c.Type, true, p)
			return
		}
	case "annotate.shape.clear":
		if p, ok := c.Payload.(*protocol.AnnotateClear); ok {
			h.annClear(mc, from, c.Type, false, p)
			return
		}
	case "annotate.text.clear":
		if p, ok := c.Payload.(*protocol.AnnotateClear); ok {
			h.annClear(mc, from, c.Type, true, p)
			return
		}
	}
	h.log.Error("annotate_command", "type", string(c.Type))
	h.refuse(mc, errInternal)
}

// ---- checks ----

// annTarget resolves the screen owner: a member that shares its screen. On failure it has answered
// annotate.not_sharing and returns nil.
func (h *hub) annTarget(c *MemberCmd, ownerID string) *peer {
	if o := h.peerByID(PeerID(ownerID)); o != nil && o.media.Screen {
		return o
	}
	h.refuse(c, errAnnNotSharing)
	return nil
}

// annDrawTarget is annTarget plus the permission to draw: the owner always, anybody else while the owner has not
// turned drawing off.
func (h *hub) annDrawTarget(c *MemberCmd, from *peer, ownerID string) *peer {
	o := h.annTarget(c, ownerID)
	if o == nil {
		return nil
	}
	if from.id != o.id && h.annDisabled(o.id) {
		h.refuse(c, errAnnForbidden)
		return nil
	}
	return o
}

func (h *hub) annDisabled(owner PeerID) bool {
	if a := h.st.ann; a != nil {
		_, off := a.disabled[owner]
		return off
	}
	return false
}

// annOwnerOnly is annTarget plus the rule that the sender is the owner of the screen.
func (h *hub) annOwnerOnly(c *MemberCmd, from *peer, ownerID string) *peer {
	o := h.annTarget(c, ownerID)
	if o == nil {
		return nil
	}
	if from.id != o.id {
		h.refuse(c, errAnnForbidden)
		return nil
	}
	return o
}

// annEditable resolves the stored annotation of an owner-or-drawer request (move, update, delete): the screen
// must be shared, the annotation must exist as a text (or a shape), and the sender must be the owner of the screen or
// the drawer. On failure it has answered.
func (h *hub) annEditable(c *MemberCmd, from *peer, text bool, ownerID, id string) (*annState, *annObj) {
	o := h.annTarget(c, ownerID)
	if o == nil {
		return nil, nil
	}
	a := h.annotations()
	it := a.items[annKey{o.id, id}]
	if it == nil || it.text != text {
		h.refuse(c, errAnnNotFound)
		return nil, nil
	}
	if from.id != it.owner && from.id != it.drawer {
		h.refuse(c, errAnnForbidden)
		return nil, nil
	}
	return a, it
}

// annBodyCheck re-checks what is state: the body is there, and it is within the size of its type.
func annBodyCheck(body protocol.Sealable, max int) *protocol.ErrorBody {
	t := bytes.TrimSpace(body)
	switch {
	case len(t) == 0 || string(t) == "null":
		return errAnnBadBody
	case len(body) > max:
		return errAnnTooLarge
	}
	return nil
}

func annBodyMax(text bool) int {
	if text {
		return protocol.DefaultMessageMaxBytes
	}
	return protocol.AnnotateShapeMaxBytes
}

// ---- delivery ----

// annFanout queues a frame on every member except one, in peer-id order, skipping the members in their resume
// grace (see the top of the file). The queue of a connection is bounded: a refusal closes it as a slow
// consumer (sendTo).
func (h *hub) annFanout(frame []byte, droppable bool, except PeerID) {
	for _, p := range h.sortedPeersByID() {
		if p.id == except || p.connState() == protocol.ConnReconnecting {
			continue
		}
		h.sendTo(p, OutboundFrame{Bytes: frame, Droppable: droppable})
	}
}

// annLive relays a stroke, a laser point or a text draft to the other members as a droppable frame.
func (h *hub) annLive(c *MemberCmd, from *peer, typ protocol.MessageType, out protocol.Payload) {
	frame, err := h.encodeRelay(from, typ, c.ID, "", out)
	if err != nil {
		h.log.Error("annotate_encode", "type", string(typ), "err", err)
		h.refuse(c, errInternal)
		return
	}
	h.annFanout(frame, true, from.id)
	h.complete(c)
}

// ---- the commands ----

func (h *hub) annPermissions(c *MemberCmd, from *peer, p *protocol.AnnotatePermissions) {
	o := h.annOwnerOnly(c, from, p.ScreenOwnerID)
	if o == nil {
		return
	}
	frame, err := h.encodeRelay(from, "annotate.permissions", c.ID, "", *p)
	if err != nil {
		h.log.Error("annotate_encode", "type", "annotate.permissions", "err", err)
		h.refuse(c, errInternal)
		return
	}
	a := h.annotations()
	if p.Allowed {
		delete(a.disabled, o.id)
	} else {
		a.disabled[o.id] = struct{}{}
	}
	h.respond(c, from, nil, func() { h.annFanout(frame, false, "") })
}

// annCreate stores a new annotation (create or restore) and pushes it to the others. The caller has checked the
// screen and the permission; drawer is the sender for a create and the named peer for a restore (which needs the
// tomb of the erased annotation, see the top of the file); push is the payload of the copy.
func (h *hub) annCreate(c *MemberCmd, from *peer, typ protocol.MessageType, text, restore bool, owner PeerID, id string, drawer PeerID, body protocol.Sealable, push protocol.Payload) {
	if e := annBodyCheck(body, annBodyMax(text)); e != nil {
		h.refuse(c, e)
		return
	}
	a := h.annotations()
	if a.items[annKey{owner, id}] != nil {
		h.refuse(c, errAnnExists)
		return
	}
	if restore {
		tomb, ok := a.tombs[annKey{owner, id}]
		switch {
		case !ok:
			h.refuse(c, errAnnNotFound)
			return
		case tomb.drawer != drawer || tomb.text != text:
			h.refuse(c, errAnnForbidden)
			return
		}
	}
	n := a.shapes
	if text {
		n = a.texts
	}
	it := &annObj{owner: owner, drawer: drawer, id: id, text: text, body: bytes.Clone(body)}
	it.size = annCost(id, it.body)
	if n >= h.annMax(text) || a.bytes+it.size > a.bytesMax {
		h.refuse(c, errAnnLimit)
		return
	}
	frame, err := h.encodeRelay(from, typ, c.ID, "", push)
	if err != nil {
		h.log.Error("annotate_encode", "type", string(typ), "err", err)
		h.refuse(c, errInternal)
		return
	}
	a.seq++
	it.seq = a.seq
	a.add(it)
	delete(a.tombs, annKey{owner, id}) // the id is in use again (a restore consumes its tomb)
	h.respond(c, from, nil, func() { h.annFanout(frame, false, from.id) })
}

// annMove replaces the points of a shape or the position of a text (see "Sealed move" at the top of the file).
func (h *hub) annMove(c *MemberCmd, from *peer, typ protocol.MessageType, text bool, ownerID, id string, to protocol.Sealable, push protocol.Payload) {
	a, it := h.annEditable(c, from, text, ownerID, id)
	if it == nil {
		return
	}
	max := annBodyMax(false)
	if text {
		max = protocol.DefaultMessageMaxBytes
	}
	if e := annBodyCheck(to, max); e != nil {
		h.refuse(c, e)
		return
	}
	nu := *it
	if merged, ok := annMerge(it.body, to, text); ok {
		nu.body, nu.size = merged, annCost(it.id, merged)
	}
	if nu.size > it.size && a.bytes+nu.size-it.size > a.bytesMax {
		h.refuse(c, errAnnLimit)
		return
	}
	frame, err := h.encodeRelay(from, typ, c.ID, "", push)
	if err != nil {
		h.log.Error("annotate_encode", "type", string(typ), "err", err)
		h.refuse(c, errInternal)
		return
	}
	a.replace(it, &nu)
	h.respond(c, from, nil, func() { h.annFanout(frame, false, from.id) })
}

// annUpdate replaces the whole body of a text. The copy carries the drawer of the text (the attribution does not
// change when the owner edits it).
func (h *hub) annUpdate(c *MemberCmd, from *peer, typ protocol.MessageType, p *protocol.AnnotateText) {
	a, it := h.annEditable(c, from, true, p.ScreenOwnerID, p.AnnotationID)
	if it == nil {
		return
	}
	if e := annBodyCheck(p.Text, annBodyMax(true)); e != nil {
		h.refuse(c, e)
		return
	}
	nu := *it
	nu.body = bytes.Clone(p.Text)
	nu.size = annCost(it.id, nu.body)
	if nu.size > it.size && a.bytes+nu.size-it.size > a.bytesMax {
		h.refuse(c, errAnnLimit)
		return
	}
	out := *p
	out.DrawerID = string(it.drawer)
	frame, err := h.encodeRelay(from, typ, c.ID, "", out)
	if err != nil {
		h.log.Error("annotate_encode", "type", string(typ), "err", err)
		h.refuse(c, errInternal)
		return
	}
	a.replace(it, &nu)
	h.respond(c, from, nil, func() { h.annFanout(frame, false, from.id) })
}

func (h *hub) annDelete(c *MemberCmd, from *peer, typ protocol.MessageType, text bool, p *protocol.AnnotateRef) {
	a, it := h.annEditable(c, from, text, p.ScreenOwnerID, p.AnnotationID)
	if it == nil {
		return
	}
	frame, err := h.encodeRelay(from, typ, c.ID, "", *p)
	if err != nil {
		h.log.Error("annotate_encode", "type", string(typ), "err", err)
		h.refuse(c, errInternal)
		return
	}
	a.remove(it)
	a.entomb(it)
	h.respond(c, from, nil, func() { h.annFanout(frame, false, from.id) })
}

// annClear is shape.clear (any member: the owner clears the screen, anybody else its own shapes) and
// text.clear (the owner). The copy is pushed even when nothing was removed: it is idempotent for the clients.
func (h *hub) annClear(c *MemberCmd, from *peer, typ protocol.MessageType, text bool, p *protocol.AnnotateClear) {
	o := h.annTarget(c, p.ScreenOwnerID)
	if o == nil {
		return
	}
	isOwner := from.id == o.id
	if text && !isOwner {
		h.refuse(c, errAnnForbidden)
		return
	}
	out := *p
	out.DrawerID, out.ClearAll = "", false
	if !text {
		out.DrawerID, out.ClearAll = string(from.id), isOwner
	}
	frame, err := h.encodeRelay(from, typ, c.ID, "", out)
	if err != nil {
		h.log.Error("annotate_encode", "type", string(typ), "err", err)
		h.refuse(c, errInternal)
		return
	}
	a := h.annotations()
	a.entomb(a.removeWhere(func(it *annObj) bool {
		return it.owner == o.id && it.text == text && (text || isOwner || it.drawer == from.id)
	})...)
	h.respond(c, from, nil, func() { h.annFanout(frame, false, from.id) })
}

// annMerge puts the new points (a shape) or position (a text) into the stored PLAINTEXT body. It reports false when
// it cannot: a sealed body or a sealed move (opaque), or a body that is not the object it should be.
func annMerge(stored []byte, to protocol.Sealable, text bool) ([]byte, bool) {
	if protocol.IsSealed(stored) || protocol.IsSealed(to) {
		return nil, false
	}
	var obj map[string]json.RawMessage
	if json.Unmarshal(stored, &obj) != nil || obj == nil {
		return nil, false
	}
	if text {
		var pt protocol.Point
		if json.Unmarshal(to, &pt) != nil {
			return nil, false
		}
		x, errX := json.Marshal(pt.X)
		y, errY := json.Marshal(pt.Y)
		if errX != nil || errY != nil {
			return nil, false
		}
		obj["x"], obj["y"] = x, y
	} else {
		obj["points"] = bytes.Clone(to)
	}
	out, err := marshalPlain(obj)
	if err != nil {
		return nil, false
	}
	return out, true
}

// ---- cleanup ----

// annScreenStopped is the body of onScreenStopped, the hook of peer.status{media:{screen:false}} (relay.go): the permissions and every
// annotation of the screen of owner are dropped, silently (the clients drop the overlay with the tile, 02 section 5.5).
// It is idempotent: the sender may state screen:false again.
func (h *hub) annScreenStopped(owner *peer) {
	if a := h.st.ann; a != nil {
		a.dropScreen(owner.id)
	}
}

// annAfterLeft is the annotation part of afterMemberLeft: the screen of the member that left goes away
// silently, and the texts it drew on other screens are removed, each with an annotate.text.delete push to the
// members left (02 section 5.3.3). gone is a copy.
func (h *hub) annAfterLeft(gone *peer) {
	a := h.st.ann
	if a == nil {
		return
	}
	a.dropScreen(gone.id)
	for _, it := range a.removeWhere(func(it *annObj) bool { return it.text && it.drawer == gone.id }) {
		frame, err := h.encode("annotate.text.delete", protocol.AnnotateRef{
			AnnotateTarget: protocol.AnnotateTarget{ScreenOwnerID: string(it.owner)}, AnnotationID: it.id,
		})
		if err != nil {
			h.log.Error("annotate_encode", "type", "annotate.text.delete", "err", err)
			continue
		}
		h.annFanout(frame, false, "")
	}
}

// ---- the last stage of encodeJoined ----

// annFallback is the third stage of encodeJoined: the snapshot is over the cap of a frame even without the avatars,
// so it goes out with the annotations left out (the owners with drawing off stay, the slices are empty, never nil)
// and a Warn line with the counts, never the content. A join must never fail because of the annotations; it fails
// (as before) only when the rest does not fit either. b is the frame that was too large; when j holds no annotation
// there is nothing to leave out and b comes back unchanged.
func (h *hub) annFallback(ackOf string, j protocol.RoomJoined, b []byte) ([]byte, error) {
	shapes, texts := len(j.Annotations.Shapes), len(j.Annotations.Texts)
	if shapes+texts == 0 {
		return b, nil
	}
	h.log.Warn("join_snapshot_annotations_dropped", "bytes", len(b), "shapes", shapes, "texts", texts)
	j.Annotations = protocol.AnnotationsState{Disabled: j.Annotations.Disabled, Shapes: []protocol.StoredShape{}, Texts: []protocol.StoredText{}}
	return h.encodeAck("room.joined", ackOf, j)
}
