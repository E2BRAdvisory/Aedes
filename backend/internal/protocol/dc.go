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
// DCMaxFrameBytes. The sender identity is the channel owner and never a field
// (fix #15): payloads must not carry sender ids, names or avatars, and any
// such member is ignored by decoders. DataChannel text is not sealed (DTLS
// already protects it), so there is no Sealable field here.

// DataChannel limits.
const (
	DCMaxFrameBytes       = 64 << 10 // one text frame
	DCFragMaxCount        = 1024     // frag n
	DCFragMaxReassembled  = 4 << 20  // reassembled JSON
	DCChatTextMaxLen      = 4000     // code points
	DCReactionMaxLen      = 16       // code points
	DCSpeechTextMaxLen    = 1000     // code points
	DCMicVolumeMax        = 100
	DCFileCancelReasonMax = 64 // code points; not fixed by the spec, see the note on DCFileCancel
	// DCMinChunkBytes and DCMaxChunkBytes bound file.offer chunkBytes: the frame
	// is min(65536, maxMessageSize) with a 16384 floor, minus the 24-byte header (7.4.1-7.4.2).
	DCMinChunkBytes = DCFileLegacyFrameBytes - DCFileFrameHeaderBytes
	DCMaxChunkBytes = DCFileDefaultFrameBytes - DCFileFrameHeaderBytes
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
	DCFileMaxOutgoingPerPeer   = 4
	DCFileMaxIncomingPerPeer   = 8
	DCFileOfferTimeoutSec      = 120 // unanswered offers expire
	DCFileProgressEveryBytes   = 4 << 20
	DCFilePartialDiscardSec    = 10 * 60
	DCFileBlobCompactBytes     = 16 << 20

	// Fragmentation (7.2.1): a logical message above DCMaxFrameBytes is split
	// into at most DCFragMaxCount fragments; reassembly is dropped after
	// DCFragTimeoutSec.
	DCFragTimeoutSec = 30

	// Yjs binary frames (7.2.3): marker, kind, docId length, docId.
	DCYjsMarker         = 0xA1
	DCYjsKindSync       = 0x00
	DCYjsKindUpdate     = 0x01
	DCYjsKindAwareness  = 0x02
	DCYjsDocIDMinLen    = 1
	DCYjsDocIDMaxLen    = 32
	DCYjsMaxUpdateBytes = 4 << 20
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

// DCChatKind is the kind of a chat.msg.
type DCChatKind string

// Chat kinds.
const (
	DCChatText    DCChatKind = "text"
	DCChatGif     DCChatKind = "gif"
	DCChatFileRef DCChatKind = "file_ref"
	DCChatAI      DCChatKind = "ai"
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
	T       DCType     `json:"t"`
	MsgID   string     `json:"msgId"` // UUIDv7
	Text    string     `json:"text"`  // 1..4000 code points, multi-line
	Kind    DCChatKind `json:"kind"`
	Private bool       `json:"private"`
	ReplyTo string     `json:"replyTo,omitempty"` // msgId
	GifURL  string     `json:"gifUrl,omitempty"`  // only kind=gif
	SentAt  int64      `json:"sentAt"`            // unix ms
}

// Validate checks the message. msgId and replyTo are UUIDv7; text is
// normalised (multi-line, 1..4000 code points); kind is known; gifUrl is only
// allowed for kind gif and must be a safe https URL (the proxied-CDN allow-list
// is applied by the receiving UI).
func (m *DCChatMsg) Validate(v *Validator) error {
	if err := dcCheckT(v, m.T, DCTChatMsg); err != nil {
		return err
	}
	if err := v.UUIDv7("msgId", m.MsgID); err != nil {
		return err
	}
	var err error
	if m.Text, err = v.Text("text", m.Text, TextOpts{Min: 1, Max: DCChatTextMaxLen, Multiline: true}); err != nil {
		return err
	}
	switch m.Kind {
	case DCChatText, DCChatGif, DCChatFileRef, DCChatAI:
	default:
		return v.Fail("kind", "value not allowed")
	}
	if m.ReplyTo != "" {
		if err := v.UUIDv7("replyTo", m.ReplyTo); err != nil {
			return err
		}
	}
	if m.GifURL != "" {
		u, ok := parseWebURL(m.GifURL, "https")
		if m.Kind != DCChatGif || !ok || !safeWebHost(u) {
			return v.Fail("gifUrl", "gifUrl is only allowed for gifs and must be a safe https URL")
		}
	}
	return v.Int("sentAt", m.SentAt, 0, maxSafeInteger)
}

// DCChatReaction adds or removes a reaction; idempotent per (owner, msgId, emoji).
type DCChatReaction struct {
	T     DCType       `json:"t"`
	MsgID string       `json:"msgId"`
	Emoji string       `json:"emoji"` // 1..16 code points
	Op    DCReactionOp `json:"op"`
}

// Validate checks msgId, the emoji length (1..16 code points, single-line) and op.
func (m *DCChatReaction) Validate(v *Validator) error {
	if err := dcCheckT(v, m.T, DCTChatReaction); err != nil {
		return err
	}
	if err := v.UUIDv7("msgId", m.MsgID); err != nil {
		return err
	}
	var err error
	if m.Emoji, err = v.Text("emoji", m.Emoji, TextOpts{Min: 1, Max: DCReactionMaxLen}); err != nil {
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
	m.Text, err = v.Text("text", m.Text, TextOpts{Min: 1, Max: DCChatTextMaxLen, Multiline: true})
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
	Text  string `json:"text"` // 1..1000 code points
	Final bool   `json:"final"`
	Lang  string `json:"lang,omitempty"`
	At    int64  `json:"at"`
}

// Validate checks the text (single-line, 1..1000 code points), an optional
// language code, and the timestamp.
func (m *DCSpeech) Validate(v *Validator) error {
	if err := dcCheckT(v, m.T, DCTSpeech); err != nil {
		return err
	}
	var err error
	if m.Text, err = v.Text("text", m.Text, TextOpts{Min: 1, Max: DCSpeechTextMaxLen}); err != nil {
		return err
	}
	if m.Lang != "" && !IsTranslateLangCode(m.Lang) {
		return v.Fail("lang", "invalid language code")
	}
	return v.Int("at", m.At, 0, maxSafeInteger)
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

// Validate checks the offer against FileMaxBytesDefault; see ValidateMax.
func (m *DCFileOffer) Validate(v *Validator) error { return m.ValidateMax(v, FileMaxBytesDefault) }

// ValidateMax checks the offer: transferId, the file name, size and mime rules
// of FileMeta (size against maxBytes), and chunkBytes within the frame bounds of
// section 7.4.2 (DCMinChunkBytes..DCMaxChunkBytes).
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
	return v.Int("chunkBytes", int64(m.ChunkBytes), DCMinChunkBytes, DCMaxChunkBytes)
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
// values the flow uses) with no stated limit; DCFileCancelReasonMax is a bound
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
	m.Reason, err = v.Text("reason", m.Reason, TextOpts{Max: DCFileCancelReasonMax})
	return err
}

// DCFrag is one fragment of a logical message larger than DCMaxFrameBytes.
type DCFrag struct {
	T   DCType `json:"t"`
	FID string `json:"fid"` // UUIDv7
	I   int    `json:"i"`   // 0-based
	N   int    `json:"n"`   // total, at most 1024
	D   string `json:"d"`   // string slice of the JSON
}

// Validate checks fid, 1 <= n <= 1024, 0 <= i < n, and that d fits a frame
// (the reassembled size, DCFragMaxReassembled, is the receiver's bound).
func (m *DCFrag) Validate(v *Validator) error {
	if err := dcCheckT(v, m.T, DCTFrag); err != nil {
		return err
	}
	if err := v.UUIDv7("fid", m.FID); err != nil {
		return err
	}
	if err := v.Int("n", int64(m.N), 1, DCFragMaxCount); err != nil {
		return err
	}
	if err := v.Int("i", int64(m.I), 0, int64(m.N)-1); err != nil {
		return err
	}
	if len(m.D) > DCMaxFrameBytes || !utf8.ValidString(m.D) {
		return v.Fail("d", "fragment too large or not valid UTF-8")
	}
	return nil
}
