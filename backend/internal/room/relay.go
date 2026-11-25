package room

import (
	"bytes"
	"encoding/json"
	"fmt"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// The relays of a room (P2-T13): the WebRTC signaling between two members, the chat fallback
// through the server, the room reactions, and the two peer.* messages that change what the others
// see of a member (media flags, name). They are member commands (member.go).
//
// What is never done here, on purpose:
//
//   - a relayed copy is ENCODED from the decoded struct the router validated (Payload), never forwarded
//     from the bytes the client sent (02 section 2.2); senderId is the peer of the session;
//   - the payload of a webrtc.* relay is neither parsed nor logged (an SDP or a candidate is a secret of
//     the pair: the log lines of this file carry the type and, for an error, the error text of the
//     encoder only);
//   - a target is resolved in the member table of THIS hub: a peer of another room does not exist
//     here, so no relay can cross rooms (R11 of 01 section 3.10).

// relayTypes are the message types RelayCmd accepts.
var relayTypes = map[protocol.MessageType]bool{
	"webrtc.offer": true, "webrtc.answer": true, "webrtc.ice": true, "webrtc.restart": true,
}

// RelayCmd relays a C to C event (webrtc.offer, webrtc.answer, webrtc.ice, webrtc.restart) to one
// member of the same room. It is an event: no response; a failure (the sender is not a member,
// peer.not_found, peer.self_target) is a coalesced session.error.
type RelayCmd struct {
	MemberCmd
	// Type is one of the four webrtc.* types.
	Type protocol.MessageType
	// Target is the recipient, required.
	Target PeerID
	// Payload is the decoded, validated payload (a pointer to its struct). The hub only reads it.
	Payload protocol.Payload
}

func (c RelayCmd) exec(h *hub) {
	from := h.sender(&c.MemberCmd)
	if from == nil {
		return
	}
	if !relayTypes[c.Type] {
		h.log.Error("relay_type", "type", string(c.Type))
		h.refuse(&c.MemberCmd, errInternal)
		return
	}
	to := h.target(&c.MemberCmd, from, c.Target)
	if to == nil {
		return
	}
	frame, err := h.encodeRelay(from, c.Type, c.ID, to.id, c.Payload)
	if err != nil {
		h.log.Error("relay_encode", "type", string(c.Type), "err", err)
		h.refuse(&c.MemberCmd, errInternal)
		return
	}
	h.relayTo(to, OutboundFrame{Bytes: frame})
	h.complete(&c.MemberCmd)
}

// ChatRelayCmd is chat.relay: the fallback of the chat when a DataChannel is not open. With Target
// it is a message to that one member (Fix 3 of 01 section 7.2); without it, to the members listed
// in Relay.Recipients (the sender lists those whose DataChannel is not open). It is a request: the
// ack carries ChatRelayResult{delivered}. The body is passed on as it is: sealed (#clavis) it is
// opaque, in plaintext it is the canonical re-encoding that the router validated.
type ChatRelayCmd struct {
	MemberCmd
	// Target is the recipient of a targeted relay, "" for the recipients list.
	Target PeerID
	// Relay is the decoded payload. The hub only reads it and keeps nothing of it.
	Relay protocol.ChatRelay
}

func (c ChatRelayCmd) exec(h *hub) {
	from := h.sender(&c.MemberCmd)
	if from == nil {
		return
	}
	if c.Target == "" && chatBodyIsPrivate(c.Relay.Body) {
		// Fix 3: a private message goes to its one recipient only, never to a list.
		h.refuse(&c.MemberCmd, &protocol.ErrorBody{
			Code: protocol.CodeProtocolInvalidPayload, Field: "/payload/body/private",
			Message: "a private message needs a targetPeerId",
		})
		return
	}
	if !chatGifAllowed(c.Relay.Body) {
		h.refuse(&c.MemberCmd, &protocol.ErrorBody{Code: protocol.CodeProtocolInvalidPayload, Field: "/payload/body/gifUrl", Message: "gif host not allowed"})
		return
	}
	var to []*peer
	if c.Target != "" {
		p := h.target(&c.MemberCmd, from, c.Target)
		if p == nil {
			return
		}
		to = append(to, p)
	} else {
		to = h.chatRecipients(from, c.Relay.Recipients)
	}
	out := protocol.ChatRelay{Body: c.Relay.Body} // the list of recipients is the sender's routing hint, not for the others
	var frame []byte
	if len(to) > 0 {
		var err error
		if frame, err = h.encodeRelay(from, "chat.relay", c.ID, c.Target, out); err != nil {
			h.log.Error("relay_encode", "type", "chat.relay", "err", err)
			h.refuse(&c.MemberCmd, errInternal)
			return
		}
	}
	delivered := 0
	for _, p := range to {
		if h.relayTo(p, OutboundFrame{Bytes: frame}) {
			delivered++
		}
	}
	h.respond(&c.MemberCmd, from, protocol.ChatRelayResult{Delivered: delivered})
}

// chatRecipients resolves the recipients list of a broadcast fallback: the members of THIS room,
// other than the sender, each once, in the order listed. An id that is not a member (it left, or
// it is a peer of another room, or invented) is skipped without an error: the sender learns how
// many were reached from ack.result.delivered, and a list that raced with a departure must not
// fail the whole relay.
func (h *hub) chatRecipients(from *peer, ids []string) []*peer {
	var out []*peer
	seen := make(map[PeerID]struct{}, len(ids))
	for _, s := range ids {
		id := PeerID(s)
		if _, dup := seen[id]; dup || id == from.id {
			continue
		}
		seen[id] = struct{}{}
		if p := h.peerByID(id); p != nil {
			out = append(out, p)
		}
	}
	return out
}

// chatBodyIsPrivate reports whether a PLAINTEXT chat body says it is private. A sealed body cannot be
// read: the server then cannot tell (the sender's client does not send a private message without a
// target; see the note in the report of P2-T13).
func chatBodyIsPrivate(body protocol.Sealable) bool {
	if protocol.IsSealed(body) {
		return false
	}
	var b struct {
		Private bool `json:"private"`
	}
	return json.Unmarshal(body, &b) == nil && b.Private
}

// chatGifAllowed checks the GIF CDN allow-list that a plaintext body of kind "gif" may point at
// (protocol.ChatBody.Validate leaves that to the hub). The list is the one of the GIF proxy and of
// the CSP: protocol.GIFMediaHosts.
func chatGifAllowed(body protocol.Sealable) bool { return protocol.ChatBodyGIFAllowed(body) }

// RoomEmojiCmd is chat.room_emoji: a floating reaction, pushed to every member including the
// sender (receivers take the name from senderId). It is an event.
type RoomEmojiCmd struct {
	MemberCmd
	Emoji protocol.ChatRoomEmoji
}

func (c RoomEmojiCmd) exec(h *hub) {
	from := h.sender(&c.MemberCmd)
	if from == nil {
		return
	}
	frame, err := h.encodeRelay(from, "chat.room_emoji", c.ID, "", c.Emoji)
	if err != nil {
		h.log.Error("relay_encode", "type", "chat.room_emoji", "err", err)
		h.refuse(&c.MemberCmd, errInternal)
		return
	}
	h.broadcast(OutboundFrame{Bytes: frame}, "")
	h.complete(&c.MemberCmd)
}

// PeerStatusCmd is peer.status: the sender reports its own media flags. Only the flags that change are
// applied and pushed, as room.peer.updated{media} to every member including the sender (a status that
// changes nothing pushes nothing). It is an event.
type PeerStatusCmd struct {
	MemberCmd
	Media protocol.PeerMediaPatch
}

func (c PeerStatusCmd) exec(h *hub) {
	from := h.sender(&c.MemberCmd)
	if from == nil {
		return
	}
	media := from.media
	changed := applyMediaPatch(&media, c.Media)
	if changed.Empty() {
		h.complete(&c.MemberCmd)
		return
	}
	push, err := h.encode("room.peer.updated", protocol.RoomPeerUpdated{PeerID: string(from.id), Changes: protocol.PeerChanges{Media: &changed}})
	if err != nil {
		h.log.Error("peer_status_encode", "err", err)
		h.refuse(&c.MemberCmd, errInternal)
		return
	}
	from.media = media
	h.publishMembers()
	h.broadcast(OutboundFrame{Bytes: push}, "")
	if c.Media.Screen != nil && !*c.Media.Screen {
		h.onScreenStopped(from)
	}
	h.complete(&c.MemberCmd)
}

// onScreenStopped is the hook of the annotation task (P2-T21) for `peer.status{media:{screen:false}}`:
// the annotation permissions and every annotation drawn on the screen of owner are dropped (02
// section 5.5). It runs after the push, on the hub goroutine, only when the sender changed screen to false (a status
// that changes nothing returns before the hook). The body is annScreenStopped (annotate.go), which is idempotent.
func (h *hub) onScreenStopped(owner *peer) { h.annScreenStopped(owner) }

// applyMediaPatch sets the flags of patch on m and returns the patch of those that changed value.
func applyMediaPatch(m *protocol.PeerMedia, patch protocol.PeerMediaPatch) protocol.PeerMediaPatch {
	var out protocol.PeerMediaPatch
	set := func(dst *bool, src *bool, changed **bool) {
		if src == nil || *src == *dst {
			return
		}
		*dst = *src
		v := *src
		*changed = &v
	}
	set(&m.HasAudio, patch.HasAudio, &out.HasAudio)
	set(&m.HasVideo, patch.HasVideo, &out.HasVideo)
	set(&m.Audio, patch.Audio, &out.Audio)
	set(&m.Video, patch.Video, &out.Video)
	set(&m.Screen, patch.Screen, &out.Screen)
	set(&m.Hand, patch.Hand, &out.Hand)
	set(&m.Rec, patch.Rec, &out.Rec)
	set(&m.Privacy, patch.Privacy, &out.Privacy)
	return out
}

// RenameCmd is peer.rename: the sender changes its display name and, optionally, its avatar. It is a
// request: ack{ok:true}, after room.peer.updated{displayName, avatar} (only what changed) to every
// member including the sender. The name of a verified identity cannot change (peer.name_locked) and,
// unless room.unique_names is off, a name in use is room.name_taken (the rule of the join, same
// helpers).
type RenameCmd struct {
	MemberCmd
	DisplayName string
	// Avatar, when non-nil, replaces the avatar ("" clears it).
	Avatar *string
}

func (c RenameCmd) exec(h *hub) {
	from := h.sender(&c.MemberCmd)
	if from == nil {
		return
	}
	if from.nameLocked {
		h.refuse(&c.MemberCmd, &protocol.ErrorBody{Code: protocol.CodePeerNameLocked, Message: "the display name is verified and cannot be changed", Field: "/payload/displayName"})
		return
	}
	name := cleanName(c.DisplayName)
	if name == "" {
		h.refuse(&c.MemberCmd, &protocol.ErrorBody{Code: protocol.CodeProtocolInvalidPayload, Field: "/payload/displayName", Message: "invalid display name"})
		return
	}
	if name != from.name && !h.cfg.AllowDuplicateNames && h.nameInUse(name, from.session) {
		h.refuse(&c.MemberCmd, &protocol.ErrorBody{Code: protocol.CodeRoomNameTaken, Field: "/payload/displayName", Message: "display name is already in use"})
		return
	}
	var changes protocol.PeerChanges
	if name != from.name {
		changes.DisplayName = &name
	}
	if c.Avatar != nil && *c.Avatar != from.avatar {
		av := *c.Avatar
		changes.Avatar = &av
	}
	if changes.DisplayName == nil && changes.Avatar == nil {
		h.respond(&c.MemberCmd, from, nil) // nothing to change: a success, nothing to tell
		return
	}
	push, err := h.encode("room.peer.updated", protocol.RoomPeerUpdated{PeerID: string(from.id), Changes: changes})
	if err != nil {
		h.log.Error("rename_encode", "err", err)
		h.refuse(&c.MemberCmd, errInternal)
		return
	}
	if changes.DisplayName != nil {
		from.name = name
	}
	if changes.Avatar != nil {
		from.avatar = *changes.Avatar
	}
	h.publishMembers()
	h.respond(&c.MemberCmd, from, nil, func() { h.broadcast(OutboundFrame{Bytes: push}, "") })
}

// ---- delivery ----

// relayTo queues a relayed frame on the connection of to and reports whether it was queued. It is the
// ONE place where the copy of a relay reaches a member, and it marks the frame as a relay (OutboundFrame.Relay):
// a member in its resume grace (to.connection == protocol.ConnReconnecting) holds the grace sink instead of
// a connection (grace.go), which keeps a relay frame in the grace buffer (256 messages / 1 MiB, replayed in
// order after the snapshot of the resume) and answers true: buffered counts as delivered. The state pushes
// (sendTo, broadcast) are dropped for such a member, because the snapshot supersedes them.
func (h *hub) relayTo(to *peer, f OutboundFrame) bool {
	f.Relay = true
	return h.sendTo(to, f)
}

// encodeRelay builds the copy of a relayed message for its recipients: the id of the sender's envelope
// (a relay keeps it, receivers dedupe on (senderId, id)), the sender as senderId, the target as the
// recipient (empty for a copy that is not addressed to one member), a fresh timestamp and the payload
// encoded from the struct. HTML characters are not escaped: the copy must not grow beyond the
// budget of its type (a body of "<" would become six times larger).
func (h *hub) encodeRelay(from *peer, typ protocol.MessageType, id string, to PeerID, payload protocol.Payload) ([]byte, error) {
	raw, err := marshalPlain(payload)
	if err != nil {
		return nil, fmt.Errorf("encode %s payload: %w", typ, err)
	}
	b, err := marshalPlain(protocol.Envelope{
		ID: id, Type: typ, RoomID: string(h.id), SenderID: string(from.id), TargetPeerID: string(to),
		Payload: raw, Timestamp: h.clock.Now().UnixMilli(),
	})
	if err != nil {
		return nil, fmt.Errorf("encode %s envelope: %w", typ, err)
	}
	return b, nil
}

// marshalPlain is json.Marshal without HTML escaping and without the trailing newline.
func marshalPlain(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, fmt.Errorf("marshal: %w", err)
	}
	return bytes.TrimRight(buf.Bytes(), "\n"), nil
}
