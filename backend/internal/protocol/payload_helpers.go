// Package protocol defines the wire contract of aedes.v1: the signaling envelope,
// the error registry, the identifier grammars, the text normalisation, and the
// payload structs of every message type (02 section 5), with their validators.
//
// Two methods exist on a payload struct. Validate(v *Validator) error holds the
// rules that 02 writes down (lengths, enums, grammars, required fields); a C to S
// payload is validated by the hub before it is acted on or relayed, and it may
// normalise text fields in place (NFC, controls stripped, trimmed: 02 section 2.7),
// so callers must re-encode from the struct, never relay the original bytes.
// CheckInvariants(v *Validator) error exists on some server to client structs and
// holds the rules that this package derived (ordering of peers, formats of TURN
// credentials, cross-field consistency, own size bounds). The Validate and
// CheckInvariants methods of server to client structs serve tests, golden fixtures
// and receivers; the server must not use them as a gate on sending, because a
// logic bug elsewhere would then turn into a message that is never sent. Errors are
// *CodedError values whose Field is the JSON pointer of the offending field (v is
// rooted at "/payload"; nested values use v.At / v.AtIndex).
package protocol

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
)

// Helpers shared by the payload files of the session, room, lobby, peer,
// moderation, webrtc, chat and caption namespaces (02 sections 4.2, 4.6, 5.2-5.9).

const (
	// Base64URL32Pattern matches the canonical unpadded base64url form of exactly
	// 32 bytes (43 characters; the last one carries only 4 significant bits).
	// Used by the resume token and by the fpAuth attestation of webrtc.offer/answer.
	Base64URL32Pattern = `^[A-Za-z0-9_\-]{42}[AEIMQUYcgkosw048]$`

	// BCP47TagPattern is the structural shape of a language tag (a primary
	// subtag of 2..8 letters followed by subtags of 1..8 letters or digits). It is
	// not a registry check: the set of languages a feature accepts is configuration.
	BCP47TagPattern = `^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*$`
	// BCP47TagMaxLen is the longest accepted language tag, in bytes.
	BCP47TagMaxLen = 35
)

// base64URL32Len is the length of a 32-byte value in unpadded base64url.
const base64URL32Len = 43

// IsBase64URL32 reports whether s is the canonical unpadded base64url form of 32 bytes.
func IsBase64URL32(s string) bool {
	if len(s) != base64URL32Len {
		return false
	}
	b, err := base64.RawURLEncoding.Strict().DecodeString(s)
	return err == nil && len(b) == 32
}

// IsBCP47Tag reports whether s has the shape of a language tag (BCP47TagPattern, at most BCP47TagMaxLen bytes).
func IsBCP47Tag(s string) bool {
	if len(s) < 2 || len(s) > BCP47TagMaxLen {
		return false
	}
	for i, seg := range strings.Split(s, "-") {
		if seg == "" || len(seg) > 8 || (i == 0 && len(seg) < 2) {
			return false
		}
		for j := 0; j < len(seg); j++ {
			c := seg[j]
			letter := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
			if !letter && (i == 0 || !isDigit(c)) {
				return false
			}
		}
	}
	return true
}

// hasControl reports whether s holds an ASCII control character (including DEL).
// Protocol strings that are not free text (SDP aside, see validateSDP) must not.
func hasControl(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] == 0x7F {
			return true
		}
	}
	return false
}

// validateOptUUIDv7 accepts an empty value or a UUIDv7.
func validateOptUUIDv7(v *Validator, name, s string) error {
	if s == "" {
		return nil
	}
	return v.UUIDv7(name, s)
}

// validateMaxBytes bounds a string by its length in bytes.
func validateMaxBytes(v *Validator, name, s string, maxBytes int) error {
	if len(s) > maxBytes {
		return v.Fail(name, "value too long")
	}
	return nil
}

// validateTag checks a language tag; an empty value passes only when optional is true.
func validateTag(v *Validator, name, s string, optional bool) error {
	if s == "" && optional {
		return nil
	}
	if !IsBCP47Tag(s) {
		return v.Fail(name, "invalid language tag")
	}
	return nil
}

// validateRequiredList rejects a nil slice: the field is a required array, and a
// nil slice would be encoded as JSON null.
func validateRequiredList(v *Validator, name string, isNil bool) error {
	if isNil {
		return v.Fail(name, "array required")
	}
	return nil
}

// validateB64URL32 checks an optional base64url 32-byte value.
func validateB64URL32(v *Validator, name, s string) error {
	if s != "" && !IsBase64URL32(s) {
		return v.Fail(name, "must be 32 bytes, base64url")
	}
	return nil
}

// payloadValidator is implemented by every payload struct.
type payloadValidator interface{ Validate(v *Validator) error }

// repoint re-addresses a coded error to the field name of v.
func repoint(v *Validator, name string, err error) error {
	var ce *CodedError
	if errors.As(err, &ce) {
		out := *ce
		out.Field = v.pointer(name)
		return &out
	}
	return err
}

// openSealableField checks a Sealable field (02 section 2.6). The raw value must be
// present and at most maxBytes long (protocol.too_large otherwise). When it is a
// Sealed wrapper only its shape is validated (algorithm, IV, ciphertext, kid):
// the server cannot read the content, so plaintext rules do not apply and the raw
// value is relayed verbatim (canonical is nil). Otherwise it is decoded into plain,
// validated with the rules of the plaintext type at v.At(name), and canonical is the
// re-encoding of the validated struct, which the caller stores in place of the raw
// bytes (unknown keys dropped, text normalised).
func openSealableField(v *Validator, name string, raw Sealable, maxBytes int, plain payloadValidator) (sealed bool, canonical json.RawMessage, err error) {
	if len(trimJSONSpace(raw)) == 0 {
		return false, nil, v.Fail(name, "field is required")
	}
	if len(raw) > maxBytes {
		return false, nil, NewError(CodeProtocolTooLarge, v.pointer(name), "value too large")
	}
	s, err := DecodeSealable(raw, plain)
	if err != nil {
		return false, nil, repoint(v, name, err)
	}
	if s != nil {
		return true, nil, nil
	}
	if err := plain.Validate(v.At(name)); err != nil {
		return false, nil, err
	}
	canonical, mErr := marshalCanonical(plain)
	if mErr != nil {
		return false, nil, v.Fail(name, "value has the wrong shape")
	}
	// The canonical form is what gets relayed, so it obeys the same limit as the
	// input; with HTML escaping off it is never longer than a valid input, this is a
	// guard that keeps the normalisation idempotent.
	if len(canonical) > maxBytes {
		return false, nil, NewError(CodeProtocolTooLarge, v.pointer(name), "value too large")
	}
	return false, canonical, nil
}

// marshalCanonical encodes v as compact JSON without HTML escaping ("<", ">" and
// "&" stay one byte instead of becoming a six-byte \u00XX escape) and without the
// trailing newline of json.Encoder. U+2028 and U+2029 are still escaped by
// encoding/json; the text pipeline strips them from every free-text field.
func marshalCanonical(v any) (json.RawMessage, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n")), nil
}
