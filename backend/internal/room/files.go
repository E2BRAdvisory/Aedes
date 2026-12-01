package room

import (
	"slices"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// The metadata of the file transfers that go through the server (P2-T22, 02 section 5.12).
//
// The file itself and its authoritative metadata travel over the DataChannels; file.meta, file.abort and
// file.receive_abort exist so that a recipient whose channel is not open yet sees the offer and an abort reaches
// a peer whose channel is broken. The hub enforces what it can read: the name and size rules are the ones of
// protocol.FileMetaMsg.ValidateMax (applied by the router, with the configured size limit); a sealed meta (#clavis)
// is relayed without being opened. The hub never parses the meta, never stores it and never logs a file name.
//
//   - file.meta is a request: to the member in targetPeerId (a private file) or to every other member. The ack
//     carries FileMetaResult{delivered}, the number of members the copy was queued for (buffered for a member in
//     its resume grace counts).
//   - file.abort (the sender cancels) reaches the SAME recipients as the meta of that transfer. The hub keeps a
//     routing record for it: (sender, transferId) -> the members the meta was delivered to. With a record the record
//     decides and a targetPeerId is not trusted. Without one (the offer went by DataChannel only, the record expired,
//     was evicted, or the hub was rebuilt) a targetPeerId names the one member to tell (a member of the room, not the
//     sender: peer.not_found / peer.self_target), and no targetPeerId means nobody to tell: nothing is delivered and
//     the event completes without an error.
//   - file.receive_abort (the receiver cancels) goes to the sender only, whose id is the required targetPeerId.
//     When the hub holds the record of that transfer, the canceller must be one of its recipients (auth.forbidden
//     otherwise); with no record it is relayed all the same, because the offer may have gone by DataChannel only.
//     The sender's client ignores a transfer id it does not know.
//
// The record is a routing hint, not state of the room: it is bounded (fileTransfersRoomMax in the room,
// fileTransfersSenderMax per sender; beyond the limit the oldest record of the sender, or of the room, is dropped,
// the new meta is delivered all the same), it expires after fileTransferTTL (checked when a file command touches the
// records: no timer), it ends with the abort of the sender and with the departure of the sender, and it is NOT kept
// in the rebuild seed (a transfer in flight is then cancelled by the DataChannel message, 02 section 7.4).
// The copies are relays (h.relayTo), so a member in grace gets them after the resume (02 section 4.6).

const (
	// fileTransferTTL is how long a routing record lives: the longest plausible transfer (a 2 GiB file on a slow
	// link) with room to spare.
	fileTransferTTL = 6 * time.Hour
	// fileTransfersRoomMax and fileTransfersSenderMax bound the records of a room and of one sender.
	fileTransfersRoomMax   = 256
	fileTransfersSenderMax = 32
)

// fileTransfer is the routing record of one announced transfer.
type fileTransfer struct {
	sender  PeerID
	id      string
	to      []PeerID // the members the meta was delivered to, in join order
	private bool     // sent to one member: the copies of an abort name it as target, like the meta did
	at      time.Time
}

// told reports whether id is one of the members the meta was delivered to.
func (t *fileTransfer) told(id PeerID) bool { return slices.Contains(t.to, id) }

// fileState is the records of a room, oldest first.
type fileState struct {
	list []*fileTransfer
	// roomMax and senderMax are the bounds above; the fields exist so that tests can lower them.
	roomMax, senderMax int
}

// filesOf returns the records, creating the state on first use.
func (h *hub) filesOf() *fileState {
	if h.st.files == nil {
		h.st.files = &fileState{roomMax: fileTransfersRoomMax, senderMax: fileTransfersSenderMax}
	}
	return h.st.files
}

// prune drops the expired records (the list is ordered by creation, so they are at the head).
func (fs *fileState) prune(now time.Time) {
	n := 0
	for n < len(fs.list) && now.Sub(fs.list[n].at) >= fileTransferTTL {
		n++
	}
	clear(fs.list[:n])
	fs.list = fs.list[n:]
}

func (fs *fileState) find(sender PeerID, id string) *fileTransfer {
	for _, t := range fs.list {
		if t.sender == sender && t.id == id {
			return t
		}
	}
	return nil
}

func (fs *fileState) drop(t *fileTransfer) {
	if i := slices.Index(fs.list, t); i >= 0 {
		fs.list = slices.Delete(fs.list, i, i+1)
	}
}

// add records a transfer of sender (merging the recipients into the record of the same transfer, so that an
// offer repeated to a member who joined later is covered by the abort) and keeps the records within bounds.
func (fs *fileState) add(sender PeerID, id string, to []PeerID, private bool, now time.Time) {
	if t := fs.find(sender, id); t != nil {
		for _, p := range to {
			if !t.told(p) {
				t.to = append(t.to, p)
			}
		}
		t.private = t.private && private && len(t.to) == 1
		return
	}
	mine := 0
	for _, t := range fs.list {
		if t.sender == sender {
			mine++
		}
	}
	if mine >= fs.senderMax {
		for _, t := range fs.list {
			if t.sender == sender {
				fs.drop(t)
				break
			}
		}
	}
	if len(fs.list) >= fs.roomMax {
		fs.drop(fs.list[0])
	}
	fs.list = append(fs.list, &fileTransfer{sender: sender, id: id, to: slices.Clone(to), private: private && len(to) == 1, at: now})
}

// relaysMemberLeft is the cleanup of the relay domains of P2-T22 when a member has left: its file records, the
// geolocation requests that involve it, and captions that nobody is left to stop.
func (h *hub) relaysMemberLeft(gone *peer, reason protocol.LeaveReason) {
	if fs := h.st.files; fs != nil {
		fs.list = slices.DeleteFunc(fs.list, func(t *fileTransfer) bool { return t.sender == gone.id })
	}
	h.geoMemberLeft(gone)
	h.captionsMemberLeft(gone, reason)
}

// FileMetaCmd is file.meta: a request of a member. Target is "" for every other member.
type FileMetaCmd struct {
	MemberCmd
	Target PeerID
	Meta   protocol.FileMetaMsg
}

func (c FileMetaCmd) exec(h *hub) {
	from := h.sender(&c.MemberCmd)
	if from == nil {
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
		for _, p := range h.sortedPeers() {
			if p != from {
				to = append(to, p)
			}
		}
	}
	var frame []byte
	if len(to) > 0 {
		var err error
		if frame, err = h.encodeRelay(from, "file.meta", c.ID, c.Target, c.Meta); err != nil {
			h.log.Error("relay_encode", "type", "file.meta", "err", err)
			h.refuse(&c.MemberCmd, errInternal)
			return
		}
	}
	var told []PeerID
	for _, p := range to {
		if h.relayTo(p, OutboundFrame{Bytes: frame}) {
			told = append(told, p.id)
		}
	}
	if len(told) > 0 {
		fs := h.filesOf()
		now := h.clock.Now()
		fs.prune(now)
		fs.add(from.id, c.Meta.TransferID, told, c.Target != "", now)
	}
	h.respond(&c.MemberCmd, from, protocol.FileMetaResult{Delivered: len(told)})
}

// FileAbortCmd is file.abort: an event of the sender of a transfer. Target is the optional targetPeerId of the envelope.
type FileAbortCmd struct {
	MemberCmd
	Target PeerID
	Abort  protocol.FileAbort
}

func (c FileAbortCmd) exec(h *hub) {
	from := h.sender(&c.MemberCmd)
	if from == nil {
		return
	}
	var t *fileTransfer
	if fs := h.st.files; fs != nil {
		fs.prune(h.clock.Now())
		t = fs.find(from.id, c.Abort.TransferID)
	}
	if t == nil {
		h.abortWithoutRecord(&c, from)
		return
	}
	fs := h.st.files
	var to []*peer
	for _, id := range t.to {
		if p := h.peerByID(id); p != nil && p != from {
			to = append(to, p)
		}
	}
	fs.drop(t)
	for _, p := range to {
		target := PeerID("")
		if t.private {
			target = p.id
		}
		frame, err := h.encodeRelay(from, "file.abort", c.ID, target, c.Abort)
		if err != nil {
			h.log.Error("relay_encode", "type", "file.abort", "err", err)
			h.refuse(&c.MemberCmd, errInternal)
			return
		}
		h.relayTo(p, OutboundFrame{Bytes: frame})
	}
	h.complete(&c.MemberCmd)
}

// abortWithoutRecord is the abort of a transfer the hub holds no record of (the offer went by DataChannel only, the
// record expired or was evicted, the hub was rebuilt): the fallback exists for exactly that case (02 section 5.12, "aborts
// reach peers whose DC is broken"). With a targetPeerId the sender names who to tell: a member of the room other than the
// sender, who gets the copy alone (trusting the target is harmless: the copy says only "the sender cancels T", and a
// recipient cancels only transfers whose sender is the senderId the server set). Without one there is nobody to tell:
// nothing is delivered and the event completes.
func (h *hub) abortWithoutRecord(c *FileAbortCmd, from *peer) {
	if c.Target == "" {
		h.complete(&c.MemberCmd)
		return
	}
	to := h.target(&c.MemberCmd, from, c.Target)
	if to == nil {
		return
	}
	frame, err := h.encodeRelay(from, "file.abort", c.ID, to.id, c.Abort)
	if err != nil {
		h.log.Error("relay_encode", "type", "file.abort", "err", err)
		h.refuse(&c.MemberCmd, errInternal)
		return
	}
	h.relayTo(to, OutboundFrame{Bytes: frame})
	h.complete(&c.MemberCmd)
}

// FileReceiveAbortCmd is file.receive_abort: an event of a receiver to the sender in Target (required).
type FileReceiveAbortCmd struct {
	MemberCmd
	Target PeerID
	Abort  protocol.FileReceiveAbort
}

func (c FileReceiveAbortCmd) exec(h *hub) {
	from := h.sender(&c.MemberCmd)
	if from == nil {
		return
	}
	to := h.target(&c.MemberCmd, from, c.Target)
	if to == nil {
		return
	}
	if fs := h.st.files; fs != nil {
		fs.prune(h.clock.Now())
		if t := fs.find(to.id, c.Abort.TransferID); t != nil && !t.told(from.id) {
			h.refuse(&c.MemberCmd, errForbidden) // not a recipient of that transfer
			return
		}
	}
	frame, err := h.encodeRelay(from, "file.receive_abort", c.ID, to.id, c.Abort)
	if err != nil {
		h.log.Error("relay_encode", "type", "file.receive_abort", "err", err)
		h.refuse(&c.MemberCmd, errInternal)
		return
	}
	h.relayTo(to, OutboundFrame{Bytes: frame})
	h.complete(&c.MemberCmd)
}

var (
	_ executor = FileMetaCmd{}
	_ executor = FileAbortCmd{}
	_ executor = FileReceiveAbortCmd{}
)
