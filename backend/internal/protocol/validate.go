package protocol

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"math"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"golang.org/x/text/unicode/norm"
)

// This file holds the shared validators of 02 sections 2.3 and 2.7: identifier
// grammars, text normalisation, URL safety, Sealed shapes, and the Validator
// that payload structs use to report errors with JSON-pointer fields.
//
// Every function here accepts arbitrary input and never panics.

// Identifier grammars (02 section 2.3). The *Pattern constants are RE2/JS
// compatible and are emitted into the generated TypeScript; the Is* functions
// below are hand-written equivalents (cross-checked by tests). A literal "-"
// inside a character class is always written "\-" so that the patterns also
// compile under the JavaScript "v" flag (HTML pattern attribute).
const (
	// UUIDv7Pattern matches a canonical lowercase UUIDv7 (id, peerId, sessionId, pollId, requestId).
	UUIDv7Pattern = `^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`

	// RoomIDPattern is the charset/length grammar of a main roomId. It does not
	// express two further rules that the TypeScript validator must also apply:
	// the id must not contain RoomIDForbiddenSequence, and it must not equal
	// (case-insensitively) an entry of ReservedRoomIDs.
	RoomIDPattern = `^[A-Za-z0-9][A-Za-z0-9._\-]{0,63}$`
	// RoomIDForbiddenSequence must not appear in a main roomId.
	RoomIDForbiddenSequence = ".."
	// RoomIDMaxLen is the maximum length of a main roomId.
	RoomIDMaxLen = 64

	// BreakoutIDPattern matches "<mainRoomId>~b<n>-<12 hex>" (n in 1..20).
	BreakoutIDPattern = `^[A-Za-z0-9][A-Za-z0-9._\-]{0,63}~b([1-9]|1[0-9]|20)-[0-9a-f]{12}$`
	// BreakoutRoomsMax is the highest number of rooms of a breakout session and
	// so the highest n of a breakout room id (02 section 5.16); the regular
	// expression above spells the same 20.
	BreakoutRoomsMax = 20
	// BreakoutSuffixLen is the length of the random hex suffix.
	BreakoutSuffixLen = 12

	// ObjectIDPattern is the whiteboard objectId grammar.
	ObjectIDPattern = `^[A-Za-z0-9:_.\-]{1,200}$`
	// AnnotationIDPattern is the annotationId grammar.
	AnnotationIDPattern = `^[A-Za-z0-9:_\-]{1,100}$`
	// TransferIDPattern is the file transferId grammar (16 random bytes, hex).
	TransferIDPattern = `^[0-9a-f]{32}$`
	// ClientUUIDPattern is the browser install id: a canonical UUID of any version.
	ClientUUIDPattern = `^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`
	// ClientUUIDMaxLen is the upper bound the spec puts on a clientUuid
	// (informative: the canonical 36-character form is the only accepted shape).
	ClientUUIDMaxLen = 100

	// MessageTypePattern is the grammar of an envelope type.
	MessageTypePattern = `^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){0,3}$`
	// MessageTypeMaxLen is the maximum length of an envelope type.
	MessageTypeMaxLen = 48

	// HexColorPattern is a #rrggbb colour.
	HexColorPattern = `^#[0-9a-fA-F]{6}$`
)

// ReservedRoomIDs is the closed list of reserved first path segments (02
// section 2.3). A main room id equal to one of them (ASCII case-insensitive) is
// invalid. Treat it as read-only; use IsReservedRoomID to test membership.
var ReservedRoomIDs = []string{
	"api", "ws", "assets", "static", "fonts", "images", "lang", "auth", "join", "login", "logout",
	"logged", "newcall", "privacy", "about", "activeRooms", "customizeRoom", "icetest", "widget",
	"maker", "brand", "buttons", "themes", "stats", "slack", "mattermost", "healthz", "readyz",
	"metrics", "profile", "isRoomActive", "isWidgetRoomActive", "createRoomToken",
	"oidcPresenterToken", "oidcIdentity", "hostIdentity", "robots.txt", "sitemap.xml", "favicon.svg",
}

var reservedRoomSet = func() map[string]struct{} {
	m := make(map[string]struct{}, len(ReservedRoomIDs))
	for _, r := range ReservedRoomIDs {
		m[asciiLower(r)] = struct{}{}
	}
	return m
}()

// asciiLower lowercases ASCII letters only (no Unicode folding such as the Kelvin sign).
func asciiLower(s string) string {
	for i := 0; i < len(s); i++ {
		if c := s[i]; c >= 'A' && c <= 'Z' {
			b := []byte(s)
			for j := i; j < len(b); j++ {
				if b[j] >= 'A' && b[j] <= 'Z' {
					b[j] += 'a' - 'A'
				}
			}
			return string(b)
		}
	}
	return s
}

func isDigit(c byte) bool    { return c >= '0' && c <= '9' }
func isLowerHex(c byte) bool { return isDigit(c) || (c >= 'a' && c <= 'f') }
func isHex(c byte) bool      { return isLowerHex(c) || (c >= 'A' && c <= 'F') }
func isAlnum(c byte) bool {
	return isDigit(c) || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
}

func allBytes(s string, ok func(byte) bool) bool {
	for i := 0; i < len(s); i++ {
		if !ok(s[i]) {
			return false
		}
	}
	return true
}

// IsReservedRoomID reports whether s equals a reserved first path segment, ignoring ASCII case.
func IsReservedRoomID(s string) bool {
	if len(s) > RoomIDMaxLen {
		return false
	}
	_, ok := reservedRoomSet[asciiLower(s)]
	return ok
}

// IsUUIDv7 reports whether s is a canonical lowercase UUIDv7.
func IsUUIDv7(s string) bool {
	if len(s) != 36 {
		return false
	}
	for i := 0; i < 36; i++ {
		c := s[i]
		switch i {
		case 8, 13, 18, 23:
			if c != '-' {
				return false
			}
		case 14:
			if c != '7' {
				return false
			}
		case 19:
			if c != '8' && c != '9' && c != 'a' && c != 'b' {
				return false
			}
		default:
			if !isLowerHex(c) {
				return false
			}
		}
	}
	return true
}

// roomIDShape checks charset, length and the double-dot rule (no reserved-name check).
func roomIDShape(s string) bool {
	if len(s) == 0 || len(s) > RoomIDMaxLen || !isAlnum(s[0]) {
		return false
	}
	if !allBytes(s[1:], func(c byte) bool { return isAlnum(c) || c == '.' || c == '_' || c == '-' }) {
		return false
	}
	return !strings.Contains(s, RoomIDForbiddenSequence)
}

// IsMainRoomID reports whether s is a valid main room id: grammar, no "..", not reserved.
func IsMainRoomID(s string) bool { return roomIDShape(s) && !IsReservedRoomID(s) }

// BreakoutRef is the parsed form of a breakout room id.
type BreakoutRef struct {
	Main   string // main room id
	Index  int    // 1..BreakoutRoomsMax
	Suffix string // 12 lowercase hex
}

// ParseBreakoutID parses "<main>~b<n>-<12hex>". The main part must itself be a valid main room id.
func ParseBreakoutID(s string) (BreakoutRef, bool) {
	i := strings.IndexByte(s, '~')
	if i <= 0 {
		return BreakoutRef{}, false
	}
	main, rest := s[:i], s[i+1:]
	if !IsMainRoomID(main) || len(rest) < 3 || rest[0] != 'b' {
		return BreakoutRef{}, false
	}
	dash := strings.IndexByte(rest, '-')
	if dash < 2 || dash > 3 { // one or two digits after 'b'
		return BreakoutRef{}, false
	}
	digits, suffix := rest[1:dash], rest[dash+1:]
	if !allBytes(digits, isDigit) || digits[0] == '0' || len(suffix) != BreakoutSuffixLen || !allBytes(suffix, isLowerHex) {
		return BreakoutRef{}, false
	}
	n, err := strconv.Atoi(digits)
	if err != nil || n < 1 || n > BreakoutRoomsMax {
		return BreakoutRef{}, false
	}
	return BreakoutRef{Main: main, Index: n, Suffix: suffix}, true
}

// IsBreakoutID reports whether s is a valid breakout room id.
func IsBreakoutID(s string) bool { _, ok := ParseBreakoutID(s); return ok }

// FormatBreakoutID builds a breakout room id, validating every part.
func FormatBreakoutID(main string, n int, suffix string) (string, error) {
	id := main + "~b" + strconv.Itoa(n) + "-" + suffix
	if !IsBreakoutID(id) {
		return "", NewError(CodeRoomInvalidID, "", "invalid breakout id parts")
	}
	return id, nil
}

// IsRoomID reports whether s is a valid main or breakout room id.
func IsRoomID(s string) bool { return IsMainRoomID(s) || IsBreakoutID(s) }

// MainRoomOf returns the main room id of a main or breakout room id.
func MainRoomOf(s string) (string, bool) {
	if IsMainRoomID(s) {
		return s, true
	}
	if r, ok := ParseBreakoutID(s); ok {
		return r.Main, true
	}
	return "", false
}

// IsObjectID reports whether s is a valid whiteboard objectId.
func IsObjectID(s string) bool {
	return len(s) >= 1 && len(s) <= 200 &&
		allBytes(s, func(c byte) bool { return isAlnum(c) || c == ':' || c == '_' || c == '.' || c == '-' })
}

// IsAnnotationID reports whether s is a valid annotationId.
func IsAnnotationID(s string) bool {
	return len(s) >= 1 && len(s) <= 100 &&
		allBytes(s, func(c byte) bool { return isAlnum(c) || c == ':' || c == '_' || c == '-' })
}

// IsTransferID reports whether s is a valid transferId (32 lowercase hex).
func IsTransferID(s string) bool { return len(s) == 32 && allBytes(s, isLowerHex) }

// IsClientUUID reports whether s is a canonical UUID of any version and case.
func IsClientUUID(s string) bool {
	if len(s) != 36 {
		return false
	}
	for i := 0; i < 36; i++ {
		switch i {
		case 8, 13, 18, 23:
			if s[i] != '-' {
				return false
			}
		default:
			if !isHex(s[i]) {
				return false
			}
		}
	}
	return true
}

// IsMessageType reports whether s has the grammar of an envelope type.
func IsMessageType(s string) bool {
	if len(s) == 0 || len(s) > MessageTypeMaxLen {
		return false
	}
	segs := 0
	for _, seg := range strings.Split(s, ".") {
		segs++
		if segs > 4 || seg == "" || seg[0] < 'a' || seg[0] > 'z' {
			return false
		}
		if !allBytes(seg, func(c byte) bool { return (c >= 'a' && c <= 'z') || isDigit(c) || c == '_' }) {
			return false
		}
	}
	return true
}

// IsHexColor reports whether s is "#rrggbb".
func IsHexColor(s string) bool { return len(s) == 7 && s[0] == '#' && allBytes(s[1:], isHex) }

// ---- Text normalisation (02 section 2.7) ---------------------------------

// TextMaxLen is the absolute ceiling of any text field: it applies when
// TextOpts.Max is unset and clamps larger values.
const TextMaxLen = 100_000

// TextOpts configures NormalizeText.
type TextOpts struct {
	Min       int  // minimum length in code points after normalisation (0: empty allowed)
	Max       int  // maximum length in code points; <= 0 or above TextMaxLen means TextMaxLen
	Multiline bool // keep "\n" and "\t" (chat, broadcast messages, captions, text annotations)
}

// stripped reports whether r is removed by 02 section 2.7 step 3.
func stripped(r rune, multiline bool) bool {
	switch {
	case r == '\n' || r == '\t':
		return !multiline
	case r < 0x20:
		return true
	case r >= 0x7F && r <= 0x9F:
		return true
	case r == 0x061C: // Arabic Letter Mark: bidi control, an extension of the list in 02 section 2.7
		return true
	case r >= 0x200B && r <= 0x200F:
		return true
	case r >= 0x2028 && r <= 0x202E:
		return true
	case r >= 0x2060 && r <= 0x206F:
		return true
	case r == 0xFEFF:
		return true
	}
	return false
}

// CombiningRunMax is the longest run of consecutive combining marks (Unicode
// category M: Mn, Mc, Me) that NormalizeText accepts, counted on the NFD form.
//
// Why: golang.org/x/text applies the Stream-Safe Text Format and inserts U+034F
// (COMBINING GRAPHEME JOINER) after 30 consecutive non-starters of the
// decomposed text, while String.prototype.normalize does not. A precomposed
// character carries its own non-starters ("\u00e9" one, "\u1e69" two), so the run
// must be measured on the decomposed form. Every non-starter is category M, and
// an inserted U+034F is itself category M, so if the NFD form of the text has no
// run above 30, no normalisation inserts a joiner and the Go and JavaScript
// outputs coincide; if it has, the text is rejected (JS: /\p{M}{31,}/u on
// s.normalize("NFD")).
//
// Safety net: NormalizeText additionally rejects any text whose normalisation
// changed the number of U+034F code points, so an accepted text never carries a
// joiner that was not in the input. This only matters where x/text counts more
// non-starters than the run rule above (it also counts Hangul medial and final
// jamo, so after a Hangul syllable Go can reject a run a few marks shorter than
// JavaScript's rule does). Go may therefore reject slightly more than the
// JavaScript rule, never less, and whenever Go accepts, both outputs coincide.
//
// Residual difference: Go uses the Unicode 15.0 tables of x/text, Node 24 uses
// Unicode 16.0. They can disagree only on marks of scripts added in Unicode 16
// (category and combining class of those code points).
const CombiningRunMax = 30

func exceedsCombiningRun(s string) bool {
	run := 0
	for _, r := range s {
		if unicode.Is(unicode.M, r) {
			run++
			if run > CombiningRunMax {
				return true
			}
		} else {
			run = 0
		}
	}
	return false
}

// NormalizeText applies the shared text pipeline. The steps, in this order, are
// the contract the TypeScript implementation must replicate:
//
//  1. reject input longer than 16 bytes per allowed code point (+256), as a work
//     bound before anything else is done;
//  2. reject invalid UTF-8 (in JS: a lone surrogate);
//  3. NFC;
//  4. remove U+0000-U+001F (keeping "\n" and "\t" only when Multiline),
//     U+007F-U+009F, U+061C, U+200B-U+200F, U+2028-U+202E, U+2060-U+206F and
//     U+FEFF (U+061C is an extension of the list in 02 section 2.7);
//  5. NFC again, only if step 4 removed something: removing a character that
//     separated a base from a combining mark can create a new composition, and
//     this keeps the function idempotent;
//  6. reject if the NFD form of the result of step 5 has more than
//     CombiningRunMax consecutive code points of category M (JS:
//     /\p{M}{31,}/u.test(s.normalize("NFD")); the text itself stays NFC), or if
//     the number of U+034F code points differs from the input's (Go only: see
//     CombiningRunMax);
//  7. trim Unicode white space at both ends (Go strings.TrimSpace);
//  8. reject if the length in code points is above Max or below Min.
//
// Over-long and under-long input is rejected, never truncated. Errors carry
// CodeProtocolInvalidPayload and no field. The output never contains a U+034F
// that was not in the input.
func NormalizeText(s string, o TextOpts) (string, error) {
	maxLen := o.Max
	if maxLen <= 0 || maxLen > TextMaxLen {
		maxLen = TextMaxLen
	}
	// Bound the work before touching the string: even if most characters are
	// stripped, 16 bytes per allowed code point is generous.
	if len(s) > maxLen*16+256 {
		return "", NewError(CodeProtocolInvalidPayload, "", "text too long")
	}
	if !utf8.ValidString(s) {
		return "", NewError(CodeProtocolInvalidPayload, "", "text is not valid UTF-8")
	}
	joiners := strings.Count(s, "\u034f")
	s = norm.NFC.String(s)
	needsStrip := false
	for _, r := range s {
		if stripped(r, o.Multiline) {
			needsStrip = true
			break
		}
	}
	if needsStrip {
		var b strings.Builder
		b.Grow(len(s))
		for _, r := range s {
			if !stripped(r, o.Multiline) {
				b.WriteRune(r)
			}
		}
		s = norm.NFC.String(b.String())
	}
	if exceedsCombiningRun(norm.NFD.String(s)) || strings.Count(s, "\u034f") != joiners {
		return "", NewError(CodeProtocolInvalidPayload, "", "too many combining marks in a row")
	}
	s = strings.TrimSpace(s)
	n := utf8.RuneCountInString(s)
	if n > maxLen {
		return "", NewError(CodeProtocolInvalidPayload, "", "text too long")
	}
	if n < o.Min {
		return "", NewError(CodeProtocolInvalidPayload, "", "text too short")
	}
	return s, nil
}

// ---- URL safety ------------------------------------------------------------

// Limits of image and media URLs.
const (
	URLMaxLen           = 2048     // https avatar URL, media URL
	AvatarDataURLMaxLen = 48 << 10 // whole data: URL, in bytes
)

// printableASCII reports whether every byte is in 0x21..0x7E (no spaces, controls or non-ASCII).
func printableASCII(s string) bool {
	return allBytes(s, func(c byte) bool { return c > 0x20 && c < 0x7F })
}

// imageDataPrefix is a data URL prefix of an accepted raster image type with the
// check of the magic number of its decoded bytes.
type imageDataPrefix struct {
	prefix string
	magic  func(b []byte) bool
}

// The raster image types and their magic numbers. SVG is never accepted. The
// avatar accepts imageDataPrefixes, a whiteboard image wbImageDataPrefixes.
var (
	imagePNG = imageDataPrefix{"data:image/png;base64,", func(b []byte) bool { return bytes.HasPrefix(b, []byte("\x89PNG\r\n\x1a\n")) }}
	imageJPG = imageDataPrefix{"data:image/jpeg;base64,", func(b []byte) bool { return bytes.HasPrefix(b, []byte{0xFF, 0xD8, 0xFF}) }}
	imageGIF = imageDataPrefix{"data:image/gif;base64,", func(b []byte) bool {
		return bytes.HasPrefix(b, []byte("GIF87a")) || bytes.HasPrefix(b, []byte("GIF89a"))
	}}
	imageWebP = imageDataPrefix{"data:image/webp;base64,", func(b []byte) bool {
		return len(b) >= 12 && bytes.Equal(b[:4], []byte("RIFF")) && bytes.Equal(b[8:12], []byte("WEBP"))
	}}

	imageDataPrefixes   = []imageDataPrefix{imagePNG, imageJPG, imageWebP}
	wbImageDataPrefixes = []imageDataPrefix{imagePNG, imageJPG, imageGIF, imageWebP}
)

// parseWebURL parses an absolute http(s) URL with a host and no credentials.
func parseWebURL(s string, schemes ...string) (*url.URL, bool) {
	if len(s) > URLMaxLen || !printableASCII(s) || strings.ContainsRune(s, '\\') {
		return nil, false
	}
	u, err := url.Parse(s)
	if err != nil || u.Opaque != "" || u.User != nil || u.Hostname() == "" {
		return nil, false
	}
	for _, sc := range schemes {
		if u.Scheme == sc {
			return u, true
		}
	}
	return nil, false
}

// IsSafeImageSrc reports whether s may be used as an avatar image source: an
// https URL (up to 2048 bytes) whose host passes the same check as
// IsSafeMediaURL (every peer's browser fetches it, so it must not point at the
// viewer's own localhost or LAN), or a data:image/(webp|png|jpeg);base64 URL of
// at most 48 KiB whose decoded bytes carry the matching magic number. SVG and
// every other scheme are refused.
func IsSafeImageSrc(s string) bool {
	if strings.HasPrefix(s, "data:") {
		if len(s) > AvatarDataURLMaxLen || !printableASCII(s) {
			return false
		}
		for _, p := range imageDataPrefixes {
			if strings.HasPrefix(s, p.prefix) {
				raw, err := base64.StdEncoding.DecodeString(s[len(p.prefix):])
				return err == nil && len(raw) > 0 && p.magic(raw)
			}
		}
		return false
	}
	u, ok := parseWebURL(s, "https")
	return ok && safeWebHost(u)
}

// Non-public IPv4/IPv6 ranges that IsSafeMediaURL refuses besides the netip classifiers.
var blockedPrefixes = func() []netip.Prefix {
	var out []netip.Prefix
	for _, p := range []string{
		"0.0.0.0/8", "100.64.0.0/10", "192.0.0.0/24", "192.0.2.0/24", "198.18.0.0/15",
		"198.51.100.0/24", "203.0.113.0/24", "240.0.0.0/4",
		"::/96", "64:ff9b::/96", "64:ff9b:1::/48", "100::/64", "2001::/32", "2001:db8::/32", "2002::/16",
		"fec0::/10",                                                // deprecated site-local
		"::ffff:0:0:0/96", "2001:2::/48", "3fff::/20", "5f00::/16", // SIIT, benchmarking, documentation, SRv6 SIDs
	} {
		out = append(out, netip.MustParsePrefix(p))
	}
	return out
}()

// isPublicAddr reports whether a is a globally routable unicast address.
func isPublicAddr(a netip.Addr) bool {
	a = a.WithZone("").Unmap()
	if !a.IsValid() || a.IsLoopback() || a.IsPrivate() || a.IsUnspecified() || a.IsMulticast() ||
		a.IsLinkLocalUnicast() || a.IsLinkLocalMulticast() || a.IsInterfaceLocalMulticast() {
		return false
	}
	for _, p := range blockedPrefixes {
		if p.Contains(a) {
			return false
		}
	}
	return true
}

// looksLikeIPv4Number reports whether the last host label can make the WHATWG
// URL parser treat the host as an IPv4 address: it starts with a digit
// ("2130706433", "127.1", "1abc"), or it is "0x"/"0X" followed by zero or more
// hex digits ("0x7f", "0x"). Browsers resolve such hosts to an IPv4 address
// ("http://0x/" is 0.0.0.0) even though netip rejects them. No real top-level
// domain starts with a digit, so the rule is conservative without cost.
func looksLikeIPv4Number(host string) bool {
	host = strings.TrimSuffix(host, ".")
	last := host[strings.LastIndexByte(host, '.')+1:]
	if last == "" {
		return false
	}
	if isDigit(last[0]) {
		return true
	}
	return len(last) >= 2 && last[0] == '0' && (last[1] == 'x' || last[1] == 'X') && allBytes(last[2:], isHex)
}

// safeWebHost reports whether the host of u is a plausible public host: not
// localhost, not an IP literal in a non-public range, and not a numeric shorthand
// that a browser would expand to one.
func safeWebHost(u *url.URL) bool {
	host := asciiLower(u.Hostname())
	if strings.HasPrefix(u.Host, "[") { // bracketed: must be an IPv6 literal
		a, err := netip.ParseAddr(host)
		return err == nil && a.Is6() && !a.Is4In6() && a.Zone() == "" && isPublicAddr(a)
	}
	if !allBytes(host, func(c byte) bool { return isAlnum(c) || c == '.' || c == '-' || c == '_' }) {
		return false // stray ':' (unbracketed IPv6), '%', ... : not a host name
	}
	trimmed := strings.TrimSuffix(host, ".")
	if trimmed == "" || trimmed == "localhost" || strings.HasSuffix(trimmed, ".localhost") {
		return false
	}
	if a, err := netip.ParseAddr(host); err == nil {
		return a.Zone() == "" && isPublicAddr(a)
	}
	return !looksLikeIPv4Number(host)
}

// IsSafeMediaURL reports whether s may be used as a shared media URL: http or
// https, up to 2048 bytes, no credentials, not localhost, and not an IP literal
// in a private, loopback, link-local, multicast or otherwise non-public range
// (including every IPv4-mapped IPv6 literal and numeric shorthands browsers expand).
// Host names that resolve to private addresses are not detected here.
func IsSafeMediaURL(s string) bool {
	u, ok := parseWebURL(s, "http", "https")
	return ok && safeWebHost(u)
}

// ---- Sealed (02 section 2.6) ----------------------------------------------

// Sealed is the AES-256-GCM wrapper of an E2EE-eligible field.
type Sealed struct {
	Enc string `json:"enc"`           // "A256GCM"
	IV  string `json:"iv"`            // base64url (no padding), 12 bytes
	CT  string `json:"ct"`            // base64url (no padding), ciphertext||tag
	KID string `json:"kid,omitempty"` // 8 lowercase hex chars
}

// Sealable is a field that is either the plaintext value or a Sealed wrapper.
// Decoders call DecodeSealable. In TypeScript it is the generic Sealable<T> =
// T | Sealed, and each field names its T with a tstype tag.
type Sealable = json.RawMessage

// The TypeScript definition of Sealable<T>, emitted verbatim by tygo.
//
//tygo:emit
var _ = `export type Sealable<T> = T | Sealed;`

// Sealed wrapper constants.
const (
	SealedAlgorithm = "A256GCM"
	SealedIVBytes   = 12
	SealedTagBytes  = 16
	SealedKIDLen    = 8
	// SealedCTMaxChars caps the encoded ciphertext when no per-type limit is given
	// (the largest per-type envelope limit, transcribe.request, is 1 MiB).
	SealedCTMaxChars = 1 << 20
)

// Validate checks the Sealed shape only: algorithm, 12-byte IV, ciphertext at
// least one GCM tag long and at most maxCT encoded characters (<= 0 selects
// SealedCTMaxChars), optional 8-hex kid. v addresses the sealed field.
func (s *Sealed) Validate(v *Validator, maxCT int) error {
	if s == nil {
		return v.invalid("", "sealed value missing")
	}
	if maxCT <= 0 {
		maxCT = SealedCTMaxChars
	}
	if s.Enc != SealedAlgorithm {
		return v.invalid("enc", "unsupported cipher")
	}
	if len(s.IV) != base64.RawURLEncoding.EncodedLen(SealedIVBytes) {
		return v.invalid("iv", "iv must be 12 bytes, base64url")
	}
	if iv, err := base64.RawURLEncoding.Strict().DecodeString(s.IV); err != nil || len(iv) != SealedIVBytes {
		return v.invalid("iv", "iv must be 12 bytes, base64url")
	}
	if len(s.CT) > maxCT {
		return NewError(CodeProtocolTooLarge, v.pointer("ct"), "ciphertext too large")
	}
	if len(s.CT) < base64.RawURLEncoding.EncodedLen(SealedTagBytes) {
		return v.invalid("ct", "ciphertext too short")
	}
	if ct, err := base64.RawURLEncoding.Strict().DecodeString(s.CT); err != nil || len(ct) < SealedTagBytes {
		return v.invalid("ct", "ciphertext must be base64url")
	}
	if s.KID != "" && (len(s.KID) != SealedKIDLen || !allBytes(s.KID, isLowerHex)) {
		return v.invalid("kid", "kid must be 8 hex characters")
	}
	return nil
}

// sealedScan is the top-level key census of an object that may be a Sealed wrapper.
type sealedScan struct {
	hasEnc  bool // the exact key "enc" is present
	other   bool // a key other than enc, iv, ct, kid is present
	dup     bool // one of enc, iv, ct, kid appears twice
	vals    [4]json.RawMessage
	present [4]bool
}

var sealedKeyNames = [...]string{"enc", "iv", "ct", "kid"}

// scanSealed walks the top-level keys of raw (exact, case-sensitive match).
// It returns ok=false when raw is not a JSON object.
func scanSealed(raw []byte) (sc sealedScan, ok bool, err error) {
	b := trimJSONSpace(raw)
	if len(b) == 0 || b[0] != '{' {
		return sc, false, nil
	}
	err = scanObject(b, func(key string, v json.RawMessage) error {
		for i, k := range sealedKeyNames {
			if key != k {
				continue
			}
			if sc.present[i] {
				sc.dup = true
			}
			sc.present[i] = true
			sc.vals[i] = v
			if i == 0 {
				sc.hasEnc = true
			}
			return nil
		}
		sc.other = true
		return nil
	})
	if err != nil {
		return sc, true, NewError(CodeProtocolInvalidPayload, "", "value is not valid JSON")
	}
	return sc, true, nil
}

func (sc *sealedScan) str(i int) (string, bool) {
	var out string
	v := sc.vals[i]
	if len(v) == 0 || v[0] != '"' || json.Unmarshal(v, &out) != nil {
		return "", false
	}
	return out, true
}

// IsSealed reports whether raw is a Sealed wrapper (an object whose exact key
// "enc" is SealedAlgorithm), mirroring the TypeScript isSealed. It does not
// validate the rest of the shape.
func IsSealed(raw Sealable) bool {
	sc, ok, err := scanSealed(raw)
	if !ok || err != nil || !sc.hasEnc {
		return false
	}
	enc, isStr := sc.str(0)
	return isStr && enc == SealedAlgorithm
}

// parseSealed strictly decodes a Sealed wrapper: exact lower-case keys, no
// duplicates, no extra fields, string members, then Validate. It returns
// (nil, nil) when raw is not an object carrying the exact key "enc".
func parseSealed(raw []byte) (*Sealed, error) {
	sc, ok, err := scanSealed(raw)
	if err != nil {
		return nil, err
	}
	if !ok || !sc.hasEnc {
		return nil, nil
	}
	invalid := func(msg string) (*Sealed, error) { return nil, NewError(CodeProtocolInvalidPayload, "", msg) }
	enc, isStr := sc.str(0)
	if !isStr || enc != SealedAlgorithm {
		return invalid("unsupported cipher")
	}
	if sc.dup || sc.other {
		return invalid("sealed value has duplicate or unexpected fields")
	}
	s := &Sealed{Enc: enc}
	var good bool
	if s.IV, good = sc.str(1); !good {
		return invalid("sealed iv must be a string")
	}
	if s.CT, good = sc.str(2); !good {
		return invalid("sealed ct must be a string")
	}
	if sc.present[3] {
		if s.KID, good = sc.str(3); !good {
			return invalid("sealed kid must be a string")
		}
	}
	if err := s.Validate(&Validator{}, 0); err != nil {
		return nil, err
	}
	return s, nil
}

// DecodeSealed strictly decodes and shape-validates a Sealed wrapper (ciphertext
// up to SealedCTMaxChars).
func DecodeSealed(raw Sealable) (Sealed, error) {
	s, err := parseSealed(raw)
	if err != nil {
		return Sealed{}, err
	}
	if s == nil {
		return Sealed{}, NewError(CodeProtocolInvalidPayload, "", "not a sealed value")
	}
	return *s, nil
}

// DecodeSealable classifies and decodes a field that is either plaintext or a
// Sealed wrapper, in one parse.
//
//   - Sealed wrapper (an object with the exact key "enc"): decoded strictly
//     (exact lower-case keys enc, iv, ct, optional kid; no duplicates, no extra
//     fields) and shape-validated; the result is the non-nil *Sealed and plain is
//     not touched. A foreign cipher, a malformed wrapper or any other violation is
//     an error, so a sealed-looking value is never mistaken for plaintext.
//   - Anything else is plaintext: when plain is non-nil raw is decoded into it, and
//     the result is (nil, nil).
//
// Errors carry CodeProtocolInvalidPayload and no field.
func DecodeSealable(raw Sealable, plain any) (*Sealed, error) {
	if len(trimJSONSpace(raw)) == 0 || !json.Valid(raw) {
		return nil, NewError(CodeProtocolInvalidPayload, "", "value missing or not JSON")
	}
	s, err := parseSealed(raw)
	if err != nil || s != nil {
		return s, err
	}
	if plain != nil {
		if err := json.Unmarshal(raw, plain); err != nil {
			return nil, NewError(CodeProtocolInvalidPayload, "", "value has the wrong shape")
		}
	}
	return nil, nil
}

// ---- Validator -------------------------------------------------------------

// Validator reports field errors as CodedError values whose Field is a JSON
// pointer ("/payload/options/3"). The zero value addresses "/payload". It holds
// no other state, so one Validator may be shared freely.
type Validator struct {
	path string
}

// NewValidator returns a Validator rooted at "/payload".
func NewValidator() *Validator { return &Validator{} }

// NewValidatorAt returns a Validator rooted at the given JSON pointer.
func NewValidatorAt(path string) *Validator { return &Validator{path: path} }

func (v *Validator) base() string {
	if v == nil || v.path == "" {
		return "/payload"
	}
	return v.path
}

var pointerEscaper = strings.NewReplacer("~", "~0", "/", "~1")

// pointer returns the JSON pointer of the child field name ("" addresses v itself).
func (v *Validator) pointer(name string) string {
	if name == "" {
		return v.base()
	}
	return v.base() + "/" + pointerEscaper.Replace(name)
}

// At returns a Validator rooted at the child field name.
func (v *Validator) At(name string) *Validator { return &Validator{path: v.pointer(name)} }

// AtIndex returns a Validator rooted at array element i.
func (v *Validator) AtIndex(i int) *Validator {
	return &Validator{path: v.base() + "/" + strconv.Itoa(i)}
}

// invalid builds a protocol.invalid_payload error for the child field name.
func (v *Validator) invalid(name, msg string) error {
	return NewError(CodeProtocolInvalidPayload, v.pointer(name), msg)
}

// Fail builds a protocol.invalid_payload error for the child field name; use it
// for payload-specific rules that the typed helpers do not cover.
func (v *Validator) Fail(name, msg string) error { return v.invalid(name, msg) }

// Text normalises and bounds a free-text field (NormalizeText); the returned
// string is the value to store.
func (v *Validator) Text(name, s string, o TextOpts) (string, error) {
	out, err := NormalizeText(s, o)
	if err != nil {
		var ce *CodedError
		if errors.As(err, &ce) {
			return "", NewError(ce.Code, v.pointer(name), ce.Message)
		}
		return "", err
	}
	return out, nil
}

// DisplayNameMaxLen is the limit of a peer display name, in code points.
const DisplayNameMaxLen = 64

// DisplayName validates a single-line display name of 1..64 code points.
func (v *Validator) DisplayName(name, s string) (string, error) {
	return v.Text(name, s, TextOpts{Min: 1, Max: DisplayNameMaxLen})
}

// Avatar validates an optional avatar (empty is allowed): see IsSafeImageSrc.
func (v *Validator) Avatar(name, s string) error {
	if s != "" && !IsSafeImageSrc(s) {
		return v.invalid(name, "avatar must be an https URL or a webp/png/jpeg data URL")
	}
	return nil
}

// OneOf checks that s is one of allowed.
func (v *Validator) OneOf(name, s string, allowed ...string) error {
	for _, a := range allowed {
		if s == a {
			return nil
		}
	}
	return v.invalid(name, "value not allowed")
}

// Int checks lo <= n <= hi.
func (v *Validator) Int(name string, n, lo, hi int64) error {
	if n < lo || n > hi {
		return v.invalid(name, "number out of range")
	}
	return nil
}

// Float checks that f is finite and lo <= f <= hi.
func (v *Validator) Float(name string, f, lo, hi float64) error {
	if math.IsNaN(f) || math.IsInf(f, 0) || f < lo || f > hi {
		return v.invalid(name, "number out of range")
	}
	return nil
}

// Count checks lo <= n <= hi for a collection size.
func (v *Validator) Count(name string, n, lo, hi int) error {
	if n < lo || n > hi {
		return v.invalid(name, "wrong number of items")
	}
	return nil
}

// UUIDv7 checks a canonical UUIDv7 (peerId, pollId, requestId, ...).
func (v *Validator) UUIDv7(name, s string) error {
	if !IsUUIDv7(s) {
		return v.invalid(name, "must be a UUIDv7")
	}
	return nil
}

// RoomID checks a main room id; failure carries room.invalid_id.
func (v *Validator) RoomID(name, s string) error {
	if !IsMainRoomID(s) {
		return NewError(CodeRoomInvalidID, v.pointer(name), "invalid room id")
	}
	return nil
}

// AnyRoomID checks a main or breakout room id; failure carries room.invalid_id.
func (v *Validator) AnyRoomID(name, s string) error {
	if !IsRoomID(s) {
		return NewError(CodeRoomInvalidID, v.pointer(name), "invalid room id")
	}
	return nil
}

// ObjectID checks a whiteboard objectId.
func (v *Validator) ObjectID(name, s string) error {
	if !IsObjectID(s) {
		return v.invalid(name, "invalid object id")
	}
	return nil
}

// AnnotationID checks an annotationId.
func (v *Validator) AnnotationID(name, s string) error {
	if !IsAnnotationID(s) {
		return v.invalid(name, "invalid annotation id")
	}
	return nil
}

// TransferID checks a file transferId.
func (v *Validator) TransferID(name, s string) error {
	if !IsTransferID(s) {
		return v.invalid(name, "invalid transfer id")
	}
	return nil
}

// ClientUUID checks a clientUuid.
func (v *Validator) ClientUUID(name, s string) error {
	if !IsClientUUID(s) {
		return v.invalid(name, "invalid client uuid")
	}
	return nil
}

// HexColor checks "#rrggbb".
func (v *Validator) HexColor(name, s string) error {
	if !IsHexColor(s) {
		return v.invalid(name, "invalid colour")
	}
	return nil
}

// MediaURL checks a shared media URL (IsSafeMediaURL).
func (v *Validator) MediaURL(name, s string) error {
	if !IsSafeMediaURL(s) {
		return v.invalid(name, "invalid or unsafe URL")
	}
	return nil
}

// Sealed checks the shape of a Sealed field named name.
func (v *Validator) Sealed(name string, s *Sealed, maxCT int) error {
	return s.Validate(v.At(name), maxCT)
}
