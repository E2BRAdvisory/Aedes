package room

import (
	"slices"
	"strings"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// Captions for everybody (P2-T22, 02 section 5.9).
//
// The text of the captions travels between the browsers (DataChannel "speech"); the hub does three
// things only:
//
//   - caption.request_start and caption.stop: a presenter-level member asks the room to caption in a language
//     and with an engine, or ends it. The role is the one in the hub's member table (MiroTalk started the
//     captions on everybody without any check). The request is stored as the room caption state (one per
//     room: a new request replaces it), pushed to the other members as a consent prompt and replayed to a late
//     joiner or a resumed session in room.joined.captions. caption.stop clears it. The state is NOT tied to the
//     presence of the member that asked (the spec ends it with caption.stop only): when the requester leaves, the
//     captions stay requested and a presenter can still stop them;
//   - caption.consent: a member answers the requester (targetPeerId); the hub only delivers it;
//   - caption.relay: the fallback of the DataChannel "speech" message, broadcast to every other member. Its body
//     is a SpeechBody or a sealed wrapper (#clavis) that the hub never opens.
//
// The one exception to "the state outlives the requester": a presenter-level member is the only one who can send
// caption.stop, so when a member leaves and NO presenter-level member is left in the room (after the host re-election
// of roles.go, which runs first in afterMemberLeft: with room.host_reelection off, or nobody to elect, the room can be
// left without one) the state is cleared and every remaining member gets a caption.stop made by the server, as a relay
// from the member that left (senderId = its id), so that the captions do not stay requested for good. See captionsMemberLeft.
//
// The copies of a request, a stop, a consent and a relay are relays (h.relayTo: a member in its resume grace gets
// them replayed, 02 section 4.6); the state is what the snapshot reproduces.

// captionsState is the room caption state. It is immutable once stored: a change replaces the pointer, so the
// rebuild seed can share it.
type captionsState struct {
	language string
	engine   protocol.CaptionEngine
	by       PeerID
}

// captionsView is the state for room.joined: nil when no captions are requested.
func (h *hub) captionsView() *protocol.CaptionState {
	cs := h.st.captions
	if cs == nil {
		return nil
	}
	return &protocol.CaptionState{Active: true, Language: cs.language, Engine: cs.engine, RequestedBy: string(cs.by)}
}

// setCaptions replaces the state and refreshes the rebuild seed.
func (h *hub) setCaptions(cs *captionsState) {
	h.st.captions = cs
	h.st.lastGood.captions = cs
}

// captionLanguageAllowed applies the catalogue of Config.CaptionLanguages (empty: every well-formed tag, which the
// protocol layer has checked already).
func (h *hub) captionLanguageAllowed(lang string) bool {
	langs := h.cfg.CaptionLanguages
	return len(langs) == 0 || slices.ContainsFunc(langs, func(l string) bool { return strings.EqualFold(l, lang) })
}

// captionsMemberLeft ends captions that nobody is left to stop: see the comment at the top of the file. It runs after a
// member has left (hub.afterMemberLeft, after the re-election), so the peers are the ones who remain.
func (h *hub) captionsMemberLeft(gone *peer, reason protocol.LeaveReason) {
	if h.st.captions == nil || h.boKeepsCaptions(reason) {
		return
	}
	for _, p := range h.st.peers {
		if p.role.PresenterLevel() {
			return
		}
	}
	h.setCaptions(nil) // the state first: whatever happens below, it is gone
	// caption.stop is a relay: every client refuses a relay without a senderId (identity is server-set, 02 section 2.2), so the
	// copy is made as a relay from the member whose departure ended the captions (gone: no longer a member, hence not a
	// recipient; the requester is not used because it may still be in the room, demoted). The envelope id is the server's own:
	// there is no client envelope to keep.
	frame, err := h.encodeRelay(gone, "caption.stop", h.newID(), "", &protocol.CaptionStop{})
	if err != nil {
		h.log.Error("caption_stop_encode", "err", err)
		return
	}
	h.relayRoomExcept(nil, frame)
}

// relayRoomExcept queues the relay frame on every member but except (nil: every member), in join order, and returns how many were
// reached (a member in grace counts: the frame is buffered for it).
func (h *hub) relayRoomExcept(except *peer, frame []byte) int {
	n := 0
	for _, p := range h.sortedPeers() {
		if p != except && h.relayTo(p, OutboundFrame{Bytes: frame}) {
			n++
		}
	}
	return n
}

// CaptionStartCmd is caption.request_start: a request, presenter-level. The ack follows the consent prompts
// pushed to the other members.
type CaptionStartCmd struct {
	MemberCmd
	Request protocol.CaptionRequestStart
}

func (c CaptionStartCmd) exec(h *hub) {
	from := h.sender(&c.MemberCmd)
	if from == nil || !h.needPresenter(&c.MemberCmd, from) {
		return
	}
	if !h.captionLanguageAllowed(c.Request.Language) {
		h.refuse(&c.MemberCmd, &protocol.ErrorBody{Code: protocol.CodeProtocolInvalidPayload, Field: "/payload/language", Message: "caption language not supported"})
		return
	}
	frame, err := h.encodeRelay(from, "caption.request_start", c.ID, "", c.Request)
	if err != nil {
		h.log.Error("relay_encode", "type", "caption.request_start", "err", err)
		h.refuse(&c.MemberCmd, errInternal)
		return
	}
	h.setCaptions(&captionsState{language: c.Request.Language, engine: c.Request.Engine, by: from.id})
	h.respond(&c.MemberCmd, from, nil, func() { h.relayRoomExcept(from, frame) })
}

// CaptionStopCmd is caption.stop: a request, presenter-level. It clears the state and tells the others; a stop
// with nothing requested is still delivered (a client that missed the state converges) and acknowledged.
type CaptionStopCmd struct {
	MemberCmd
}

func (c CaptionStopCmd) exec(h *hub) {
	from := h.sender(&c.MemberCmd)
	if from == nil || !h.needPresenter(&c.MemberCmd, from) {
		return
	}
	frame, err := h.encodeRelay(from, "caption.stop", c.ID, "", &protocol.CaptionStop{})
	if err != nil {
		h.log.Error("relay_encode", "type", "caption.stop", "err", err)
		h.refuse(&c.MemberCmd, errInternal)
		return
	}
	h.setCaptions(nil)
	h.respond(&c.MemberCmd, from, nil, func() { h.relayRoomExcept(from, frame) })
}

// CaptionConsentCmd is caption.consent: an event from a member to the requester it names.
type CaptionConsentCmd struct {
	MemberCmd
	Target  PeerID
	Consent protocol.CaptionConsent
}

func (c CaptionConsentCmd) exec(h *hub) {
	from := h.sender(&c.MemberCmd)
	if from == nil {
		return
	}
	to := h.target(&c.MemberCmd, from, c.Target)
	if to == nil {
		return
	}
	frame, err := h.encodeRelay(from, "caption.consent", c.ID, to.id, c.Consent)
	if err != nil {
		h.log.Error("relay_encode", "type", "caption.consent", "err", err)
		h.refuse(&c.MemberCmd, errInternal)
		return
	}
	h.relayTo(to, OutboundFrame{Bytes: frame})
	h.complete(&c.MemberCmd)
}

// CaptionRelayCmd is caption.relay: an event, the speech fallback broadcast to every other member. The body is
// passed on as it is (the canonical re-encoding of a plaintext SpeechBody, or the sealed wrapper) and never logged.
type CaptionRelayCmd struct {
	MemberCmd
	Relay protocol.CaptionRelay
}

func (c CaptionRelayCmd) exec(h *hub) {
	from := h.sender(&c.MemberCmd)
	if from == nil {
		return
	}
	frame, err := h.encodeRelay(from, "caption.relay", c.ID, "", c.Relay)
	if err != nil {
		h.log.Error("relay_encode", "type", "caption.relay", "err", err)
		h.refuse(&c.MemberCmd, errInternal)
		return
	}
	h.relayRoomExcept(from, frame)
	h.complete(&c.MemberCmd)
}

var (
	_ executor = CaptionStartCmd{}
	_ executor = CaptionStopCmd{}
	_ executor = CaptionConsentCmd{}
	_ executor = CaptionRelayCmd{}
)
