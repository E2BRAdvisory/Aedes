package room

import (
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// The shared player (P2-T22, 02 section 5.13).
//
// player.open and player.close are requests of any member (02 section 5.1: auth member). Without a
// targetPeerId they act on the whole room: the URL is stored as the room player state (a late joiner or a
// resumed session sees it in room.joined.player), the other members get a copy, and player.close clears the
// state. With a targetPeerId they are "share to one peer": a copy to that member only, no state. The sender gets
// the ack, never a copy. The state is not tied to the presence of the member that opened the player (the
// spec has no such rule): any member can close it.
//
// The URL rules (http/https, no credentials, no localhost, no private or reserved IP literal) are the ones
// of protocol.PlayerOpen.Validate, which the router applies; the hub checks them again before it stores or
// forwards a URL, because the state is replayed to everybody who joins later and the URL is loaded by their
// browsers. The server never fetches it and never resolves its host.

// playerState is the room player. It is immutable once stored (a change replaces the pointer).
type playerState struct {
	url string
	by  PeerID
	at  int64 // unix ms, server clock
}

// playerView is the state for room.joined: nil when no player is open.
func (h *hub) playerView() *protocol.PlayerState {
	ps := h.st.player
	if ps == nil {
		return nil
	}
	return &protocol.PlayerState{URL: ps.url, OpenedBy: string(ps.by), OpenedAt: ps.at}
}

// setPlayer replaces the state and refreshes the rebuild seed.
func (h *hub) setPlayer(ps *playerState) {
	h.st.player = ps
	h.st.lastGood.player = ps
}

// PlayerOpenCmd is player.open: a request of a member. Target is "" for the whole room.
type PlayerOpenCmd struct {
	MemberCmd
	Target PeerID
	Open   protocol.PlayerOpen
}

func (c PlayerOpenCmd) exec(h *hub) {
	from := h.sender(&c.MemberCmd)
	if from == nil {
		return
	}
	if !protocol.IsSafeMediaURL(c.Open.URL) {
		h.refuse(&c.MemberCmd, &protocol.ErrorBody{Code: protocol.CodePlayerInvalidURL, Field: "/payload/url", Message: "media URL not allowed"})
		return
	}
	var to *peer
	if c.Target != "" {
		if to = h.target(&c.MemberCmd, from, c.Target); to == nil {
			return
		}
	}
	targetID := PeerID("")
	if to != nil {
		targetID = to.id
	}
	frame, err := h.encodeRelay(from, "player.open", c.ID, targetID, c.Open)
	if err != nil {
		h.log.Error("relay_encode", "type", "player.open", "err", err)
		h.refuse(&c.MemberCmd, errInternal)
		return
	}
	if to != nil {
		h.respond(&c.MemberCmd, from, nil, func() { h.relayTo(to, OutboundFrame{Bytes: frame}) })
		return
	}
	h.setPlayer(&playerState{url: c.Open.URL, by: from.id, at: h.clock.Now().UnixMilli()})
	h.respond(&c.MemberCmd, from, nil, func() { h.relayRoomExcept(from, frame) })
}

// PlayerCloseCmd is player.close: a request of a member. Target is "" for the whole room (which clears the
// state, whether or not a player was open: a client that missed it converges).
type PlayerCloseCmd struct {
	MemberCmd
	Target PeerID
}

func (c PlayerCloseCmd) exec(h *hub) {
	from := h.sender(&c.MemberCmd)
	if from == nil {
		return
	}
	var to *peer
	if c.Target != "" {
		if to = h.target(&c.MemberCmd, from, c.Target); to == nil {
			return
		}
	}
	targetID := PeerID("")
	if to != nil {
		targetID = to.id
	}
	frame, err := h.encodeRelay(from, "player.close", c.ID, targetID, protocol.PlayerClose{})
	if err != nil {
		h.log.Error("relay_encode", "type", "player.close", "err", err)
		h.refuse(&c.MemberCmd, errInternal)
		return
	}
	if to != nil {
		h.respond(&c.MemberCmd, from, nil, func() { h.relayTo(to, OutboundFrame{Bytes: frame}) })
		return
	}
	h.setPlayer(nil)
	h.respond(&c.MemberCmd, from, nil, func() { h.relayRoomExcept(from, frame) })
}

var (
	_ executor = PlayerOpenCmd{}
	_ executor = PlayerCloseCmd{}
)
