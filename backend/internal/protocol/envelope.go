package protocol

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"unicode/utf8"
)

// MessageType is the namespaced message type, e.g. "webrtc.offer".
type MessageType string

// Envelope is the single wire frame of protocol aedes.v1 (02 section 2.1).
type Envelope struct {
	ID           string          `json:"id"` // UUIDv7
	Type         MessageType     `json:"type"`
	RoomID       string          `json:"roomId,omitempty"`
	SenderID     string          `json:"senderId,omitempty"` // server-set only
	TargetPeerID string          `json:"targetPeerId,omitempty"`
	Payload      json.RawMessage `json:"payload,omitempty" tstype:"unknown"`
	Timestamp    int64           `json:"timestamp"`       // unix ms
	AckOf        string          `json:"ackOf,omitempty"` // responses only
}

// Ack is the generic response payload (type "ack").
type Ack struct {
	OK     bool            `json:"ok"`
	Result json.RawMessage `json:"result,omitempty" tstype:"unknown"` // type-specific, see the catalog
	Error  *ErrorBody      `json:"error,omitempty"`
}

// Parsing limits of 02 section 2.8 stage 2 and section 1.5.
const (
	// JSONDepthMax is the maximum nesting depth of an inbound frame.
	JSONDepthMax = 32
	// DefaultJSONTokensMax is the token budget of default-limit message types.
	DefaultJSONTokensMax = 10_000
	// DefaultMessageMaxBytes is the per-type size limit unless the type declares another.
	DefaultMessageMaxBytes = 64 << 10

	// envelopeRoomIDMaxLen bounds roomId at decode time (a breakout id is at most 83 bytes).
	envelopeRoomIDMaxLen = 128
	// envelopeSenderIDMaxLen bounds the ignored client-sent senderId.
	envelopeSenderIDMaxLen = 64
)

// DecodeLimits bounds the structure of a frame; a zero field disables that bound.
type DecodeLimits struct {
	MaxDepth  int
	MaxTokens int
}

// DefaultDecodeLimits are the limits of default-limit types (depth 32, 10 000 tokens).
// Types with a larger MaxBytes in the registry decode with MaxTokens 0.
var DefaultDecodeLimits = DecodeLimits{MaxDepth: JSONDepthMax, MaxTokens: DefaultJSONTokensMax}

func badJSON(msg string) error { return NewError(CodeProtocolBadJSON, "", msg) }

// jsonShape is what scanJSONShape measures.
type jsonShape struct {
	Tokens   int
	MaxDepth int
}

// scanJSONShape is a single allocation-free pass that measures nesting depth and
// token count and stops as soon as a non-zero limit is exceeded. It tolerates
// malformed input (reporting it as bad JSON) but is not a JSON validator.
// Tokens are strings, numbers, literals and opening brackets.
func scanJSONShape(data []byte, lim DecodeLimits) (jsonShape, error) {
	var sh jsonShape
	depth := 0
	inScalar := false
	for i := 0; i < len(data); i++ {
		switch c := data[i]; c {
		case '"':
			sh.Tokens++
			inScalar = false
			j := i + 1
			for ; j < len(data) && data[j] != '"'; j++ {
				if data[j] == '\\' {
					j++
				}
			}
			if j >= len(data) {
				return sh, badJSON("unterminated string")
			}
			i = j
		case '{', '[':
			depth++
			sh.Tokens++
			inScalar = false
			if depth > sh.MaxDepth {
				sh.MaxDepth = depth
			}
			if lim.MaxDepth > 0 && depth > lim.MaxDepth {
				return sh, badJSON("nesting too deep")
			}
		case '}', ']':
			depth--
			inScalar = false
			if depth < 0 {
				return sh, badJSON("unbalanced brackets")
			}
		case ',', ':', ' ', '\t', '\n', '\r':
			inScalar = false
		default:
			if !inScalar {
				sh.Tokens++
				inScalar = true
			}
		}
		if lim.MaxTokens > 0 && sh.Tokens > lim.MaxTokens {
			return sh, badJSON("too many tokens")
		}
	}
	return sh, nil
}

// CheckJSONShape verifies that data is structurally within the depth and token
// limits, in one pass with constant extra memory. See scanJSONShape.
func CheckJSONShape(data []byte, lim DecodeLimits) error {
	_, err := scanJSONShape(data, lim)
	return err
}

func envelopeError(field, msg string) error {
	return NewError(CodeProtocolInvalidEnvelope, field, msg)
}

// trimJSONSpace trims the four JSON whitespace bytes only (not NBSP, NEL, ...).
func trimJSONSpace(b []byte) []byte {
	for len(b) > 0 && isJSONSpace(b[0]) {
		b = b[1:]
	}
	for len(b) > 0 && isJSONSpace(b[len(b)-1]) {
		b = b[:len(b)-1]
	}
	return b
}

// isJSONSpace reports whether c is one of the four JSON whitespace bytes.
func isJSONSpace(c byte) bool { return c == ' ' || c == '\t' || c == '\n' || c == '\r' }

// scanObject walks the top level of a JSON object in stream order, calling fn
// with each decoded key and the raw bytes of its value. Duplicate-key policy is
// the caller's. Every syntax problem (including trailing data after the closing
// brace) is reported as protocol.bad_json; an error from fn is returned as is.
// Nothing is allocated for the keys beyond what encoding/json does, and the walk
// stops at the first error, so a frame full of unknown keys is rejected early.
func scanObject(data []byte, fn func(key string, raw json.RawMessage) error) error {
	dec := json.NewDecoder(bytes.NewReader(data))
	if tok, err := dec.Token(); err != nil || tok != json.Delim('{') {
		return badJSON("message is not a JSON object")
	}
	for dec.More() {
		kt, err := dec.Token()
		if err != nil {
			return badJSON("message is not valid JSON")
		}
		key, ok := kt.(string)
		if !ok {
			return badJSON("message is not valid JSON")
		}
		var raw json.RawMessage
		if err := dec.Decode(&raw); err != nil {
			return badJSON("message is not valid JSON")
		}
		if err := fn(key, raw); err != nil {
			return err
		}
	}
	if tok, err := dec.Token(); err != nil || tok != json.Delim('}') {
		return badJSON("message is not valid JSON")
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return badJSON("trailing data after the JSON object")
	}
	return nil
}

// errStopScan cuts a scanObject walk short on purpose.
var errStopScan = errors.New("protocol: scan stopped")

// envelopeKeys are the top-level fields of an Envelope.
var envelopeKeys = [...]string{"id", "type", "roomId", "senderId", "targetPeerId", "payload", "timestamp", "ackOf"}

const (
	kID = iota
	kType
	kRoomID
	kSenderID
	kTargetPeerID
	kPayload
	kTimestamp
	kAckOf
)

// TypeLimitsFunc tells DecodeEnvelopeFor how to treat a message type: its byte
// budget (0 selects DefaultMessageMaxBytes), its structural limits, and whether
// the type is known for the direction being decoded.
type TypeLimitsFunc func(t MessageType) (maxBytes int, lim DecodeLimits, ok bool)

// DecodeEnvelope parses one frame with fixed structural limits and no per-type
// byte budget (02 section 2.8 stages 2 and 3). It is meant for clients, tests
// and tools; the router uses DecodeEnvelopeFor. See decodeEnvelope for the rules.
func DecodeEnvelope(data []byte, lim DecodeLimits) (Envelope, error) {
	return decodeEnvelope(data, lim, nil)
}

// DecodeEnvelopeFor is the single server entry point (stages 1-4 of 02 section
// 2.8) and the only way to learn the type of a frame: there is deliberately no
// separate type peek, so the type used to choose the limits is, by construction,
// the one the decoder returns (duplicate top-level keys are rejected, so no
// second parser can disagree).
//
// The frame is parsed once. As soon as the type is known, limitsFor(type) is
// consulted: !ok yields protocol.unknown_type, len(data) above the byte budget
// yields protocol.too_large, and depth or token counts above the limits yield
// protocol.bad_json. In the first two cases the returned Envelope carries ID and
// Type (Payload cleared) so the caller can address its reply; its other fields
// are unset. The structural scan (depth, tokens, UTF-8) runs over the whole frame
// before the type is known, and the field walk that follows buffers the frame again
// (encoding/json.Decoder); the walk stops as soon as id and type are read, so an
// oversized or unknown frame is not decoded further and no payload is copied out of
// it. What bounds the work on a frame that is refused is therefore the read limit of
// the connection (1 MiB + headroom), a small multiple of which is allocated.
func DecodeEnvelopeFor(data []byte, limitsFor TypeLimitsFunc) (Envelope, error) {
	return decodeEnvelope(data, DecodeLimits{MaxDepth: JSONDepthMax}, limitsFor)
}

// decodeEnvelope implements both entry points: valid UTF-8 JSON object, only the
// known top-level fields, each at most once, id a UUIDv7, type well-formed,
// timestamp a non-negative integer, payload (if any) an object. A JSON null
// counts as an absent field. Errors are *CodedError with protocol.bad_json or
// protocol.invalid_envelope and never echo the input. Type registry membership,
// roomId grammar and ackOf rules are not checked here (see ValidateFromClient and
// the router).
func decodeEnvelope(data []byte, lim DecodeLimits, limitsFor TypeLimitsFunc) (Envelope, error) {
	trimmed := trimJSONSpace(data)
	if len(trimmed) == 0 {
		return Envelope{}, badJSON("empty message")
	}
	if !utf8.Valid(trimmed) {
		return Envelope{}, badJSON("message is not valid UTF-8")
	}
	if trimmed[0] != '{' {
		return Envelope{}, badJSON("message is not a JSON object")
	}
	shapeLim := lim
	if limitsFor != nil {
		shapeLim.MaxTokens = 0 // the token budget depends on the type
	}
	shape, err := scanJSONShape(trimmed, shapeLim)
	if err != nil {
		return Envelope{}, err
	}

	// typeCheck applies the per-type policy once id and type are known. It returns
	// the partial Envelope (ID and Type only) addressed by the error, if any.
	typeCheck := func(id, typ string) (Envelope, error) {
		partial := Envelope{ID: id, Type: MessageType(typ)}
		maxBytes, tl, ok := limitsFor(partial.Type)
		if !ok {
			return partial, NewError(CodeProtocolUnknownType, "", "unknown message type")
		}
		if maxBytes <= 0 {
			maxBytes = DefaultMessageMaxBytes
		}
		if len(data) > maxBytes {
			return partial, NewError(CodeProtocolTooLarge, "", "message exceeds the size limit of its type")
		}
		if tl.MaxDepth > 0 && shape.MaxDepth > tl.MaxDepth {
			return Envelope{}, badJSON("nesting too deep")
		}
		if tl.MaxTokens > 0 && shape.Tokens > tl.MaxTokens {
			return Envelope{}, badJSON("too many tokens")
		}
		return Envelope{}, nil
	}

	var vals [len(envelopeKeys)]json.RawMessage
	var seen [len(envelopeKeys)]bool
	type earlyResult struct { // outcome of an early type check, when the scan was cut short
		e   Envelope
		err error
	}
	var early *earlyResult
	checked := false
	err = scanObject(trimmed, func(key string, raw json.RawMessage) error {
		idx := -1
		for i, k := range envelopeKeys {
			if k == key {
				idx = i
				break
			}
		}
		if idx < 0 {
			field := ""
			if len(key) <= 32 && printableASCII(key) {
				field = "/" + pointerEscaper.Replace(key)
			}
			return envelopeError(field, "unknown envelope field")
		}
		if seen[idx] {
			return envelopeError("/"+key, "duplicate envelope field")
		}
		seen[idx] = true
		vals[idx] = raw
		// As soon as id and type are both known, apply the type's budget: an
		// oversized or unknown frame is dropped without reading (and copying)
		// the rest. The type is the first occurrence of the key; the frame is
		// rejected, so a later duplicate cannot matter.
		if limitsFor != nil && !checked && seen[kID] && seen[kType] {
			var id, typ string
			if json.Unmarshal(vals[kID], &id) == nil && json.Unmarshal(vals[kType], &typ) == nil &&
				IsUUIDv7(id) && IsMessageType(typ) {
				checked = true
				if pe, perr := typeCheck(id, typ); perr != nil {
					early = &earlyResult{pe, perr}
					return errStopScan
				}
			}
		}
		return nil
	})
	if early != nil {
		return early.e, early.err
	}
	if err != nil {
		return Envelope{}, err
	}

	var e Envelope
	str := func(idx int, dst *string, maxLen int) error {
		raw := vals[idx]
		if raw == nil || bytes.Equal(raw, []byte("null")) {
			return nil
		}
		if err := json.Unmarshal(raw, dst); err != nil {
			return envelopeError("/"+envelopeKeys[idx], "must be a string")
		}
		if len(*dst) > maxLen {
			return envelopeError("/"+envelopeKeys[idx], "too long")
		}
		return nil
	}
	if err := str(kID, &e.ID, 36); err != nil {
		return Envelope{}, err
	}
	if !IsUUIDv7(e.ID) {
		return Envelope{}, envelopeError("/id", "id must be a UUIDv7")
	}
	var typ string
	if err := str(kType, &typ, MessageTypeMaxLen); err != nil {
		return Envelope{}, err
	}
	if !IsMessageType(typ) {
		return Envelope{}, envelopeError("/type", "malformed type")
	}
	e.Type = MessageType(typ)

	if limitsFor != nil && !checked {
		if pe, err := typeCheck(e.ID, typ); err != nil {
			return pe, err
		}
	}

	if err := str(kRoomID, &e.RoomID, envelopeRoomIDMaxLen); err != nil {
		return Envelope{}, err
	}
	if err := str(kSenderID, &e.SenderID, envelopeSenderIDMaxLen); err != nil {
		return Envelope{}, err
	}
	if err := str(kTargetPeerID, &e.TargetPeerID, 36); err != nil {
		return Envelope{}, err
	}
	if e.TargetPeerID != "" && !IsUUIDv7(e.TargetPeerID) {
		return Envelope{}, envelopeError("/targetPeerId", "targetPeerId must be a UUIDv7")
	}
	if err := str(kAckOf, &e.AckOf, 36); err != nil {
		return Envelope{}, err
	}
	if e.AckOf != "" && !IsUUIDv7(e.AckOf) {
		return Envelope{}, envelopeError("/ackOf", "ackOf must be a UUIDv7")
	}
	if raw := vals[kPayload]; raw != nil && !bytes.Equal(raw, []byte("null")) {
		if raw = trimJSONSpace(raw); len(raw) == 0 || raw[0] != '{' {
			return Envelope{}, envelopeError("/payload", "payload must be an object")
		}
		e.Payload = raw
	}
	raw := vals[kTimestamp]
	if raw == nil || bytes.Equal(raw, []byte("null")) {
		return Envelope{}, envelopeError("/timestamp", "timestamp is required")
	}
	if err := json.Unmarshal(raw, &e.Timestamp); err != nil || e.Timestamp < 0 {
		return Envelope{}, envelopeError("/timestamp", "timestamp must be a non-negative integer")
	}
	return e, nil
}

// ValidateFromClient applies the client-to-server rules of 02 section 2.1: ackOf
// must be absent, and senderId is ignored (cleared here, the server sets it).
func (e *Envelope) ValidateFromClient() error {
	if e.AckOf != "" {
		return envelopeError("/ackOf", "ackOf must be absent in client messages")
	}
	e.SenderID = ""
	return nil
}
