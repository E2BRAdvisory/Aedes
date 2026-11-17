package protocol

import (
	"bytes"
	"encoding/json"
	"errors"
	"unicode/utf8"
)

// Validation of Sealable fields: the one helper behind every payload that
// carries a "T | Sealed" member (chat and caption relay bodies, wb object,
// annotation bodies, file meta, geo position). The knobs are the byte limit of
// the field, the keys a plaintext body must carry and the check of the plaintext
// type; the structural limits are the same for every body except a whiteboard
// object, which has its own (wbObjectLimits) and its own sanitiser.

// Byte and token limits of Sealable bodies, measured on the field as
// transmitted (the sealed wrapper when sealed).
//
// Worst cases at full precision (JavaScript prints a double in [0,1) with 19
// characters usually, 21 at worst for real drawings, e.g. 0.0012345678901234567),
// measured by TestPayloadsSealableBodyWorstCases (a Sealed wrapper adds one third,
// the ciphertext being base64url, plus 16 bytes of tag):
//
//   - shape or shape move, 2048 points: 102 475 B plaintext / 136 721 B sealed
//     with 19-character coordinates, 110 667 B / 147 644 B with 21; only
//     coordinates below 1e-5 (24 characters each) could exceed
//     AnnotateShapeMaxBytes when sealed, and clients round far earlier;
//   - stroke, 128 points: 6 990 B / 9 408 B;
//   - text body, 1000 code points all escaped as surrogate pairs: 12 205 B / 16 361 B;
//   - file meta, 255 escaped code points: 3 246 B / 4 416 B;
//   - geo position, laser point, text position: well under 1 KB.
//
// Everything except the shape fits DefaultMessageMaxBytes (the default 64 KiB
// envelope limit), so only annotate.shape.create, restore and move need a
// larger per-type limit in the registry.
const (
	// AnnotateShapeMaxBytes is the byte limit of the shape/points field of
	// annotate.shape.create, annotate.shape.restore and annotate.shape.move,
	// plaintext or sealed.
	AnnotateShapeMaxBytes = 160 << 10
	// AnnotateEnvelopeOverhead is the room that the envelope and the other
	// payload members (ids, keys) need around a field.
	AnnotateEnvelopeOverhead = 1 << 10
	// AnnotateShapeEnvelopeMaxBytes is the envelope limit of annotate.shape.create,
	// annotate.shape.restore and annotate.shape.move.
	AnnotateShapeEnvelopeMaxBytes = AnnotateShapeMaxBytes + AnnotateEnvelopeOverhead
	// AnnotateShapeTokensMax is the JSON token budget of those envelopes: 2048
	// points have 5 tokens each (the object, "x", its value, "y", its value),
	// 10 240 in total plus the fixed members, above the 10 000 of the default.
	AnnotateShapeTokensMax = 12_000
	// sealableBodyMaxDepth is the nesting depth of a Sealable body other than a
	// whiteboard object (body, array, point).
	sealableBodyMaxDepth = 8
)

// sealableBodyLimits are the structural limits applied to a Sealable body.
var sealableBodyLimits = DecodeLimits{MaxDepth: sealableBodyMaxDepth, MaxTokens: AnnotateShapeTokensMax}

// atField returns err re-addressed to the JSON pointer field when it is a CodedError.
func atField(err error, field string) error {
	var ce *CodedError
	if errors.As(err, &ce) {
		c := *ce
		c.Field = field
		return &c
	}
	return err
}

// shapeError converts a structural scan failure into protocol.invalid_payload at field.
func shapeError(field string, err error) error {
	msg := "value is not valid JSON"
	var ce *CodedError
	if errors.As(err, &ce) {
		msg = ce.Message
	}
	return NewError(CodeProtocolInvalidPayload, field, msg)
}

// plainOrSealed is the common front of every Sealable field. It checks that the
// field is present and not null, at most maxBytes long (code tooLarge
// otherwise), valid UTF-8, within the structural limits lim (one
// allocation-free scan, so hostile nesting or token counts are refused before
// anything is decoded), and, when it is a Sealed wrapper, that the wrapper is
// well formed. The result tells whether the field is sealed; a sealed field
// needs no further check by the server (02 section 2.6), a plaintext one is
// validated by the caller. Memory use is bounded by maxBytes and only reached
// once lim holds.
func (v *Validator) plainOrSealed(name string, raw Sealable, maxBytes int, tooLarge ErrorCode, lim DecodeLimits) (sealed bool, err error) {
	trimmed := trimJSONSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return false, v.invalid(name, "field is required")
	}
	if len(raw) > maxBytes {
		return false, NewError(tooLarge, v.pointer(name), "value too large")
	}
	if !utf8.Valid(raw) {
		return false, v.invalid(name, "value is not valid UTF-8")
	}
	if _, err := scanJSONShape(raw, lim); err != nil {
		return false, shapeError(v.pointer(name), err)
	}
	s, err := DecodeSealable(raw, nil)
	if err != nil {
		return false, atField(err, v.pointer(name))
	}
	return s != nil, nil
}

// requireKeys checks that raw is a JSON object carrying every key of keys with a
// non-null value (exact, case-sensitive names, as the TypeScript side sees
// them). Without it a missing member would decode to its zero value and could
// pass for a real one (a laser point "{}" is not the point 0,0).
func requireKeys(v *Validator, name string, raw []byte, keys []string) error {
	if len(keys) == 0 {
		return nil
	}
	found := make([]bool, len(keys))
	err := scanObject(trimJSONSpace(raw), func(key string, val json.RawMessage) error {
		if bytes.Equal(trimJSONSpace(val), []byte("null")) {
			return nil
		}
		for i, k := range keys {
			if key == k {
				found[i] = true
			}
		}
		return nil
	})
	if err != nil {
		return v.invalid(name, "value has the wrong shape")
	}
	for i, ok := range found {
		if !ok {
			return v.At(name).invalid(keys[i], "field is required")
		}
	}
	return nil
}

// marshalPlain encodes x as compact JSON without HTML escaping ("<", ">" and "&"
// stay one byte instead of becoming a six-byte \u00XX escape) and without the
// trailing newline of json.Encoder. U+2028 and U+2029 are still escaped by
// encoding/json; the text pipeline strips them from every free-text field.
func marshalPlain(x any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(x); err != nil {
		return nil, err
	}
	return bytes.TrimRight(buf.Bytes(), "\n"), nil
}

// sealableBody validates a Sealable field whose plaintext form is a B.
//
//   - The field must be present and not null, and at most maxBytes long
//     (protocol.too_large above it): the caller picks the limit that the
//     worst case of its body needs (DefaultMessageMaxBytes, or
//     AnnotateShapeMaxBytes for shapes).
//   - A Sealed field is checked for wrapper shape only.
//   - A plaintext field must carry every key of required with a non-null value,
//     is decoded (unknown members ignored), checked by check, and replaced by the
//     canonical re-encoding of the checked value, so what is relayed is exactly
//     what was validated. The canonical form obeys the same byte limit as the
//     input (with HTML escaping off it is never longer than a valid input, so
//     this is a guard that keeps the normalisation idempotent).
func sealableBody[B any](v *Validator, name string, field *Sealable, maxBytes int, required []string, check func(b *B, v *Validator) error) error {
	sealed, err := v.plainOrSealed(name, *field, maxBytes, CodeProtocolTooLarge, sealableBodyLimits)
	if err != nil || sealed {
		return err
	}
	if err := requireKeys(v, name, *field, required); err != nil {
		return err
	}
	var b B
	if err := json.Unmarshal(*field, &b); err != nil {
		return v.invalid(name, "value has the wrong shape")
	}
	if err := check(&b, v.At(name)); err != nil {
		return err
	}
	out, err := marshalPlain(&b)
	if err != nil {
		return v.invalid(name, "value cannot be encoded")
	}
	if len(out) > maxBytes {
		return NewError(CodeProtocolTooLarge, v.pointer(name), "value too large")
	}
	*field = out
	return nil
}
