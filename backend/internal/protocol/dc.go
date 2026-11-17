package protocol

import (
	"unicode/utf8"
)

// DataChannel message structs (02 section 7.2.1, R16). The server never sees
// these messages: they travel peer to peer on the "reliable-collab" channel
// (channel 0). The structs and their Validate methods exist so that the limits
// are shared with the TypeScript validators generated from this package, and so
// that the Go side can run the same golden and fuzz cases.
//
// Every frame is one JSON object {"t": "<type>", ...fields} of at most
// DCFrameMaxBytes. The sender identity is the channel owner and never a field
// (fix #15): payloads must not carry sender ids, names or avatars, and any
// such member is ignored by decoders. DataChannel text is not sealed (DTLS
// already protects it), so there is no Sealable field here.

// DataChannel limits.
const (
	// DCFrameMaxBytes is one DataChannel text frame (02 section 7.2.1). It is 64 KiB like
	// DefaultMessageMaxBytes, the default envelope limit of the WebSocket (02 section 2.8),
	// but it is a different limit of a different transport, so it has its own constant.
	DCFrameMaxBytes           = 64 << 10
	DCFragCountMax            = 1024    // frag n
	DCFragReassembledMaxBytes = 4 << 20 // reassembled JSON
	DCMicVolumeMax            = 100
	DCFileCancelReasonMaxLen  = 64 // code points; not fixed by the spec, see the note on DCFileCancel
	// DCChunkMinBytes and DCChunkMaxBytes bound file.offer chunkBytes: the frame
	// is min(65536, maxMessageSize) with a 16384 floor, minus the 24-byte header (7.4.1-7.4.2).
	DCChunkMinBytes = DCFileLegacyFrameBytes - DCFileFrameHeaderBytes
	DCChunkMaxBytes = DCFileDefaultFrameBytes - DCFileFrameHeaderBytes
	// DCSHA256HexLen is the length of a hex SHA-256 digest.
	DCSHA256HexLen = 64
)

// DataChannel framing constants (02 sections 7.1, 7.2.3, 7.3 and 7.4), shared
// with the TypeScript implementation. The binary file frame is
// version(1) frameType(1) flags(2, BE) transferId(16) seq(4, BE) payload.
const (
	// Channels (7.1): negotiated, fixed ids.
	DCChannelCollabLabel    = "reliable-collab"
	DCChannelCollabID       = 0
	DCChannelCollabProtocol = "aedes.collab.v1"
	DCChannelFileLabel      = "file-transfer"
	DCChannelFileID         = 1
	DCChannelFileProtocol   = "aedes.file.v1"

	// Binary file frame (7.4.1).
	DCFileFrameVersion      = 0x01
	DCFileFrameTypeData     = 0x01
	DCFileFlagLast          = 0x0001 // bit 0 of the u16 flags: final chunk of the transfer
	DCFileFrameHeaderBytes  = 24
	DCFileTransferIDBytes   = 16
	DCFileDefaultFrameBytes = 65536 // min(65536, maxMessageSize)
	DCFileLegacyFrameBytes  = 16384 // frames when the remote maxMessageSize is below 16 KiB

	// Backpressure and concurrency (7.4.3, 7.4.4).
	DCFileBufferedLowThreshold = 1 << 20 // bufferedAmountLowThreshold
	DCFileHighWaterBytes       = 8 << 20 // the sender stops enqueuing above it
	DCFileStallTimeoutSec      = 30
	DCFileOutgoingPerPeerMax   = 4
	DCFileIncomingPerPeerMax   = 8
	DCFileOfferTimeoutSec      = 120 // unanswered offers expire
	DCFileProgressEveryBytes   = 4 << 20
	DCFilePartialDiscardSec    = 10 * 60
	DCFileBlobCompactBytes     = 16 << 20

	// Fragmentation (7.2.1): a logical message above DCFrameMaxBytes is split
	// into at most DCFragCountMax fragments; reassembly is dropped after
	// DCFragTimeoutSec.
	DCFragTimeoutSec = 30

	// Yjs binary frames (7.2.3): marker, kind, docId length, docId.
	DCYjsMarker         = 0xA1
	DCYjsKindSync       = 0x00
	DCYjsKindUpdate     = 0x01
	DCYjsKindAwareness  = 0x02
	DCYjsDocIDMinLen    = 1
	DCYjsDocIDMaxLen    = 32
	DCYjsUpdateMaxBytes = 4 << 20
)

// DCType is the "t" discriminator of a DataChannel JSON message.
type DCType string

// DataChannel message types.
const (
	DCTChatMsg      DCType = "chat.msg"
	DCTChatReaction DCType = "chat.reaction"
	DCTChatEdit     DCType = "chat.edit"
	DCTChatDelete   DCType = "chat.delete"
	DCTSpeech       DCType = "speech"
	DCTMicVolume    DCType = "mic.volume"
	DCTEditorOpen   DCType = "editor.open"
	DCTEditorLock   DCType = "editor.lock"
	DCTFileOffer    DCType = "file.offer"
	DCTFileAccept   DCType = "file.accept"
	DCTFileReject   DCType = "file.reject"
	DCTFileProgress DCType = "file.progress"
	DCTFileDone     DCType = "file.done"
	DCTFileAck      DCType = "file.ack"
	DCTFileCancel   DCType = "file.cancel"
	DCTFrag         DCType = "frag"
	DCTWbDelta      DCType = "wb.delta" // reserved, unused in v1: receivers ignore it
)

// DCReactionOp is the operation of a chat.reaction.
type DCReactionOp string

// Reaction operations.
const (
	DCReactionAdd    DCReactionOp = "add"
	DCReactionRemove DCReactionOp = "remove"
)

// DCFileRejectReason is why a receiver rejected a file offer.
type DCFileRejectReason string

// File reject reasons.
const (
	DCRejectDeclined DCFileRejectReason = "declined"
	DCRejectTooLarge DCFileRejectReason = "too_large"
	DCRejectBusy     DCFileRejectReason = "busy"
)

// DCFileCancelBy tells which side cancelled a transfer.
type DCFileCancelBy string

// Cancel sides.
const (
	DCCancelSender   DCFileCancelBy = "sender"
	DCCancelReceiver DCFileCancelBy = "receiver"
)

// dcCheckT checks the discriminator of a message.
func dcCheckT(v *Validator, got, want DCType) error {
	if got != want {
		return v.Fail("t", "wrong message type")
	}
	return nil
}

// DCChatMsg is a chat message.
type DCChatMsg struct {
	T       DCType   `json:"t"`
	MsgID   string   `json:"msgId"` // UUIDv7
	Text    string   `json:"text"`  // 1..4000 code points, multi-line
	Kind    ChatKind `json:"kind"`
	Private bool     `json:"private"`
	ReplyTo string   `json:"replyTo,omitempty"` // msgId
	GifURL  string   `json:"gifUrl,omitempty"`  // only kind=gif
	SentAt  int64    `json:"sentAt"`            // unix ms
}

// Validate checks the message with the rules of ChatBody.Validate (02 section
// 7.2.1 gives the same rules as the relay body of section 5.8): msgId and
// replyTo are UUIDv7; text is normalised (multi-line, 1..ChatTextMaxLen code
// points); kind is known; gifUrl is required for kind gif, forbidden otherwise
// and must be a safe https URL (the proxied-CDN allow-list is applied by the
// receiving UI). sentAt is a non-negative integer.
func (m *DCChatMsg) Validate(v *Validator) error {
	if err := dcCheckT(v, m.T, DCTChatMsg); err != nil {
		return err
	}
	body := ChatBody{MsgID: m.MsgID, Text: m.Text, Kind: m.Kind, Private: m.Private, ReplyTo: m.ReplyTo, GifURL: m.GifURL}
	if err := body.Validate(v); err != nil {
		return err
	}
	m.Text = body.Text
	return v.Int("sentAt", m.SentAt, 0, maxSafeInteger)
}

// DCChatReaction adds or removes a reaction; idempotent per (owner, msgId, emoji).
type DCChatReaction struct {
	T     DCType       `json:"t"`
	MsgID string       `json:"msgId"`
	Emoji string       `json:"emoji"` // 1..16 code points
	Op    DCReactionOp `json:"op"`
}

// Validate checks msgId, the emoji length (1..ChatEmojiMaxLen code points, single-line) and op.
// Unlike chat.room_emoji (ChatRoomEmoji, 02 section 5.8, which requires an emoji
// code point), 02 section 7.2.1 states only the length of a reaction, so only the
// length is checked here: the difference is the specification's.
func (m *DCChatReaction) Validate(v *Validator) error {
	if err := dcCheckT(v, m.T, DCTChatReaction); err != nil {
		return err
	}
	if err := v.UUIDv7("msgId", m.MsgID); err != nil {
		return err
	}
	var err error
	if m.Emoji, err = v.Text("emoji", m.Emoji, TextOpts{Min: 1, Max: ChatEmojiMaxLen}); err != nil {
		return err
	}
	return v.OneOf("op", string(m.Op), string(DCReactionAdd), string(DCReactionRemove))
}

// DCChatEdit replaces the text of a message; only its author may send it.
type DCChatEdit struct {
	T     DCType `json:"t"`
	MsgID string `json:"msgId"`
	Text  string `json:"text"`
}

// Validate checks msgId and the text (multi-line, 1..4000 code points).
func (m *DCChatEdit) Validate(v *Validator) error {
	if err := dcCheckT(v, m.T, DCTChatEdit); err != nil {
		return err
	}
	if err := v.UUIDv7("msgId", m.MsgID); err != nil {
		return err
	}
	var err error
	m.Text, err = v.Text("text", m.Text, TextOpts{Min: 1, Max: ChatTextMaxLen, Multiline: true})
	return err
}

// DCChatDelete deletes a message; only its author may send it.
type DCChatDelete struct {
	T     DCType `json:"t"`
	MsgID string `json:"msgId"`
}

// Validate checks msgId.
func (m *DCChatDelete) Validate(v *Validator) error {
	if err := dcCheckT(v, m.T, DCTChatDelete); err != nil {
		return err
	}
	return v.UUIDv7("msgId", m.MsgID)
}

// DCSpeech is a speech-to-text fragment (at most 10 per second).
type DCSpeech struct {
	T     DCType `json:"t"`
	Text  string `json:"text"` // 1..1000 code points, multi-line
	Final bool   `json:"final"`
	Lang  string `json:"lang,omitempty"` // BCP-47
	At    int64  `json:"at"`
}

// Validate checks the utterance with the rules of SpeechBody.Validate (02
// section 7.2.1 gives the same rules as the relay body of section 5.9): text of
// 1..SpeechTextMaxLen code points (multi-line, captions are a multi-line field
// in section 2.7), an optional language tag (BCP-47, as everywhere a speech
// language is named) and a non-negative time.
func (m *DCSpeech) Validate(v *Validator) error {
	if err := dcCheckT(v, m.T, DCTSpeech); err != nil {
		return err
	}
	body := SpeechBody{Text: m.Text, Final: m.Final, Lang: m.Lang, At: m.At}
	if err := body.Validate(v); err != nil {
		return err
	}
	m.Text = body.Text
	return nil
}

// DCMicVolume is the speaker-detection level (at most 10 per second).
type DCMicVolume struct {
	T DCType `json:"t"`
	V int    `json:"v"` // 0..100
}

// Validate checks that v is an integer 0..100.
func (m *DCMicVolume) Validate(v *Validator) error {
	if err := dcCheckT(v, m.T, DCTMicVolume); err != nil {
		return err
	}
	return v.Int("v", int64(m.V), 0, DCMicVolumeMax)
}

// DCEditorOpen opens the shared editor (presenter-level senders only, checked by the receiver).
type DCEditorOpen struct {
	T DCType `json:"t"`
}

// Validate checks the discriminator.
func (m *DCEditorOpen) Validate(v *Validator) error { return dcCheckT(v, m.T, DCTEditorOpen) }

// DCEditorLock locks or unlocks the shared editor (presenter-level senders only).
type DCEditorLock struct {
	T      DCType `json:"t"`
	Locked bool   `json:"locked"`
}

// Validate checks the discriminator.
func (m *DCEditorLock) Validate(v *Validator) error { return dcCheckT(v, m.T, DCTEditorLock) }

// DCFileOffer offers a file to one peer.
type DCFileOffer struct {
	T          DCType `json:"t"`
	TransferID string `json:"transferId"`
	Name       string `json:"name"`
	Size       int64  `json:"size"`
	Mime       string `json:"mime"`
	ChunkBytes int    `json:"chunkBytes"` // payload bytes per data frame, fixed for the transfer
	SHA256     bool   `json:"sha256"`
	Private    bool   `json:"private"`
}

// Validate checks the offer against FileBytesMaxDefault; see ValidateMax.
func (m *DCFileOffer) Validate(v *Validator) error { return m.ValidateMax(v, FileBytesMaxDefault) }

// ValidateMax checks the offer: transferId, the file name, size and mime rules
// of FileMeta (size against maxBytes), and chunkBytes within the frame bounds of
// section 7.4.2 (DCChunkMinBytes..DCChunkMaxBytes).
func (m *DCFileOffer) ValidateMax(v *Validator, maxBytes int64) error {
	if err := dcCheckT(v, m.T, DCTFileOffer); err != nil {
		return err
	}
	if err := v.TransferID("transferId", m.TransferID); err != nil {
		return err
	}
	meta := FileMeta{Name: m.Name, Size: m.Size, Mime: m.Mime}
	if err := meta.ValidateMax(v, maxBytes); err != nil {
		return err
	}
	m.Name = meta.Name
	return v.Int("chunkBytes", int64(m.ChunkBytes), DCChunkMinBytes, DCChunkMaxBytes)
}

// DCFileAccept accepts an offer, optionally resuming from a byte offset.
type DCFileAccept struct {
	T          DCType `json:"t"`
	TransferID string `json:"transferId"`
	ResumeFrom int64  `json:"resumeFrom,omitempty"` // byte offset, default 0
}

// Validate checks transferId and that resumeFrom is a non-negative integer.
func (m *DCFileAccept) Validate(v *Validator) error {
	if err := dcCheckT(v, m.T, DCTFileAccept); err != nil {
		return err
	}
	if err := v.TransferID("transferId", m.TransferID); err != nil {
		return err
	}
	return v.Int("resumeFrom", m.ResumeFrom, 0, maxSafeInteger)
}

// DCFileReject declines an offer.
type DCFileReject struct {
	T          DCType             `json:"t"`
	TransferID string             `json:"transferId"`
	Reason     DCFileRejectReason `json:"reason"`
}

// Validate checks transferId and the reason.
func (m *DCFileReject) Validate(v *Validator) error {
	if err := dcCheckT(v, m.T, DCTFileReject); err != nil {
		return err
	}
	if err := v.TransferID("transferId", m.TransferID); err != nil {
		return err
	}
	return v.OneOf("reason", string(m.Reason), string(DCRejectDeclined), string(DCRejectTooLarge), string(DCRejectBusy))
}

// DCFileProgress reports received bytes (every 4 MiB); enables resume.
type DCFileProgress struct {
	T             DCType `json:"t"`
	TransferID    string `json:"transferId"`
	ReceivedBytes int64  `json:"receivedBytes"`
}

// Validate checks transferId and that receivedBytes is a non-negative integer.
func (m *DCFileProgress) Validate(v *Validator) error {
	if err := dcCheckT(v, m.T, DCTFileProgress); err != nil {
		return err
	}
	if err := v.TransferID("transferId", m.TransferID); err != nil {
		return err
	}
	return v.Int("receivedBytes", m.ReceivedBytes, 0, maxSafeInteger)
}

// DCFileDone is sent by the sender after the last data frame was queued.
type DCFileDone struct {
	T          DCType `json:"t"`
	TransferID string `json:"transferId"`
	TotalBytes int64  `json:"totalBytes"`
	Chunks     int64  `json:"chunks"`
	SHA256     string `json:"sha256,omitempty"` // hex
}

// Validate checks transferId, totalBytes >= 1, chunks 1..2^32 (the u32 seq of
// the binary frame) and, when present, a 64-character lower-case hex digest.
func (m *DCFileDone) Validate(v *Validator) error {
	if err := dcCheckT(v, m.T, DCTFileDone); err != nil {
		return err
	}
	if err := v.TransferID("transferId", m.TransferID); err != nil {
		return err
	}
	if err := v.Int("totalBytes", m.TotalBytes, 1, maxSafeInteger); err != nil {
		return err
	}
	if err := v.Int("chunks", m.Chunks, 1, 1<<32); err != nil {
		return err
	}
	if m.SHA256 != "" && (len(m.SHA256) != DCSHA256HexLen || !allBytes(m.SHA256, isLowerHex)) {
		return v.Fail("sha256", "sha256 must be 64 lower-case hex characters")
	}
	return nil
}

// DCFileAck is the final receiver verdict.
type DCFileAck struct {
	T           DCType `json:"t"`
	TransferID  string `json:"transferId"`
	OK          bool   `json:"ok"`
	SHA256Match *bool  `json:"sha256Match,omitempty"`
}

// Validate checks transferId.
func (m *DCFileAck) Validate(v *Validator) error {
	if err := dcCheckT(v, m.T, DCTFileAck); err != nil {
		return err
	}
	return v.TransferID("transferId", m.TransferID)
}

// DCFileCancel cancels a transfer from either side at any time.
//
// Reason is free text in the spec ("stalled", "corrupt", "source_lost" are the
// values the flow uses) with no stated limit; DCFileCancelReasonMaxLen is a bound
// chosen here.
type DCFileCancel struct {
	T          DCType         `json:"t"`
	TransferID string         `json:"transferId"`
	By         DCFileCancelBy `json:"by"`
	Reason     string         `json:"reason,omitempty"`
}

// Validate checks transferId, by and an optional single-line reason.
func (m *DCFileCancel) Validate(v *Validator) error {
	if err := dcCheckT(v, m.T, DCTFileCancel); err != nil {
		return err
	}
	if err := v.TransferID("transferId", m.TransferID); err != nil {
		return err
	}
	if err := v.OneOf("by", string(m.By), string(DCCancelSender), string(DCCancelReceiver)); err != nil {
		return err
	}
	var err error
	m.Reason, err = v.Text("reason", m.Reason, TextOpts{Max: DCFileCancelReasonMaxLen})
	return err
}

// DCFrag is one fragment of a logical message larger than DCFrameMaxBytes.
type DCFrag struct {
	T   DCType `json:"t"`
	FID string `json:"fid"` // UUIDv7
	I   int    `json:"i"`   // 0-based
	N   int    `json:"n"`   // total, at most 1024
	D   string `json:"d"`   // string slice of the JSON
}

// Validate checks fid, 1 <= n <= 1024, 0 <= i < n, and that d fits a frame
// (the reassembled size, DCFragReassembledMaxBytes, is the receiver's bound).
func (m *DCFrag) Validate(v *Validator) error {
	if err := dcCheckT(v, m.T, DCTFrag); err != nil {
		return err
	}
	if err := v.UUIDv7("fid", m.FID); err != nil {
		return err
	}
	if err := v.Int("n", int64(m.N), 1, DCFragCountMax); err != nil {
		return err
	}
	if err := v.Int("i", int64(m.I), 0, int64(m.N)-1); err != nil {
		return err
	}
	if len(m.D) > DCFrameMaxBytes || !utf8.ValidString(m.D) {
		return v.Fail("d", "fragment too large or not valid UTF-8")
	}
	return nil
}
