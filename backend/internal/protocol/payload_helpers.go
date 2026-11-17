package protocol

import (
	"encoding/base64"
	"strings"
)

// Helpers shared by the payload files of every namespace (02 sections 4.2, 4.6,
// 5.2-5.17 and 7.2). The Sealable helper lives in sealable_body.go.

// maxSafeInteger is 2^53-1, the largest integer that a JSON number carries
// exactly in JavaScript. Every integer of the protocol is bounded by it: a
// receiver reads numbers with JSON.parse, so a larger value would silently lose
// precision there.
const maxSafeInteger int64 = 1<<53 - 1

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

// isControl reports whether r is a C0 control, DEL or a C1 control.
func isControl(r rune) bool { return r < 0x20 || (r >= 0x7F && r <= 0x9F) }

// hasControl reports whether s holds a control character (isControl). Protocol
// strings that are not free text (SDP aside, see validateSDP) must not.
func hasControl(s string) bool {
	for _, r := range s {
		if isControl(r) {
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
