package protocol

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"math"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

// Whiteboard payloads (02 section 5.10). The hub owns the authoritative board;
// clients upsert whole objects. Limits are those of R3.

// Whiteboard limits.
const (
	// WbMaxObjectBytes is the maximum size of one stored object, measured on the
	// "object" field as transmitted (Limits.maxWbObjectBytes, R3).
	WbMaxObjectBytes = 524288
	// WbMaxUpsertEnvelopeBytes is the envelope limit of wb.object.upsert (one
	// object plus envelope and #clavis sealing overhead, R3).
	WbMaxUpsertEnvelopeBytes = 640 << 10
	// WbSnapshotPartMaxBytes is the outbound cap of one wb.snapshot part (R3).
	WbSnapshotPartMaxBytes = 1 << 20
	// WbMaxObjects is the object quota per room.
	WbMaxObjects = 5000
	// WbMaxRoomBytes is the quota of serialised objects per room.
	WbMaxRoomBytes = 16 << 20
	// WbMaxObjectDepth is the maximum JSON nesting depth of a plaintext object
	// (the object itself is depth 1).
	WbMaxObjectDepth = 16
	// WbMaxObjectItems is the maximum number of path commands plus points of one
	// plaintext object (sum of the lengths of every "path" and "points" array).
	WbMaxObjectItems = 10_000
	// WbMaxObjectTokens bounds the JSON tokens of a plaintext object (strings,
	// numbers, literals, opening brackets). It is a work bound derived from the
	// item limit: 10 000 path commands, each at most 8 tokens (a Fabric "C"
	// command is the array, "C" and six numbers), leave 20 000 tokens for the
	// other properties.
	WbMaxObjectTokens = 100_000
	// WbMaxNumber bounds the absolute value of every number of a plaintext
	// object; "1e400" is valid JSON that JSON.parse reads as Infinity.
	WbMaxNumber = 1e15
	// WbMaxTextCodePoints is the maximum length of a string inside an object.
	WbMaxTextCodePoints = 10_000
	// WbAuthorNameMaxLen is the maximum length of WbStoredObject.AuthorName.
	WbAuthorNameMaxLen = 40
	// WbMaxCoordinate bounds the absolute canvas coordinates of wb.pointer.
	WbMaxCoordinate = 100000
)

// WbObjectTypes is the closed set of Fabric-compatible object types accepted in
// plaintext objects (and in the "objects" of groups). Treat as read-only.
var WbObjectTypes = []string{
	"rect", "circle", "ellipse", "triangle", "line", "polyline", "polygon", "path",
	"i-text", "textbox", "text", "image", "group", "activeSelection",
}

// WbNestedTypes is the closed set of "type" values, besides WbObjectTypes, that
// an object nested under any other key of a whiteboard object may carry: Fabric
// rebuilds every property whose value has a "type" with the class of that name,
// so a nested object with an unknown type would make loading fail for every
// receiver. They are the pattern and gradient fills, the shadow, the group
// layout manager, and the image filters (Fabric names, compared ignoring ASCII
// case so that a client that lower-cases every type still passes). Read-only.
var WbNestedTypes = []string{
	"pattern", "linear", "radial", "shadow", "layoutManager",
	"Blend", "BlendColor", "BlendImage", "Blur", "Brightness", "ColorMatrix", "Composed", "Contrast",
	"Convolute", "Gamma", "Grayscale", "HueRotation", "Invert", "Mask", "Multiply", "Noise", "Pixelate",
	"RemoveColor", "Resize", "Saturation", "Sepia", "Tint", "Vibrance",
}

// wbNestedTypeSet is WbNestedTypes lower-cased.
var wbNestedTypeSet = func() map[string]struct{} {
	m := make(map[string]struct{}, len(WbNestedTypes))
	for _, t := range WbNestedTypes {
		m[asciiLower(t)] = struct{}{}
	}
	return m
}()

// validNestedType reports whether t may be the "type" of a nested object.
func validNestedType(t string) bool {
	if slices.Contains(WbObjectTypes, t) {
		return true
	}
	_, ok := wbNestedTypeSet[asciiLower(t)]
	return ok
}

// WbReservedKeys are the server-reserved object keys: stripped from client
// input (at every nesting level) and set by the hub. Treat as read-only.
var WbReservedKeys = []string{"wbId", "wbAuthor", "wbAuthorId", "authorId", "authorName", "version"}

// wbObjectLimits are the structural limits of a plaintext whiteboard object.
var wbObjectLimits = DecodeLimits{MaxDepth: WbMaxObjectDepth, MaxTokens: WbMaxObjectTokens}

// WbSnapshotGet asks for a full snapshot after a version gap (C to S, "{}").
type WbSnapshotGet struct{}

// Validate accepts any object: the request carries no fields.
func (WbSnapshotGet) Validate(*Validator) error { return nil }

// WbSnapshotGetResult is the ack result of wb.snapshot.get (S to C).
type WbSnapshotGetResult struct {
	SnapshotID string `json:"snapshotId"`
	Version    uint64 `json:"version"`
	Parts      int    `json:"parts"`
}

// WbStoredObject is an object as held by the hub (S to C).
type WbStoredObject struct {
	ObjectID   string   `json:"objectId"`
	Object     Sealable `json:"object" tstype:"Sealable<FabricObject>"` // FabricObject | Sealed
	Version    uint64   `json:"version"`                                // room version of the last mutation of this object
	AuthorID   string   `json:"authorId"`
	AuthorName string   `json:"authorName"` // up to 40 code points (parity)
}

// WbMeta is the board metadata carried by part 1 of a snapshot (S to C).
type WbMeta struct {
	Version          uint64 `json:"version"`
	ObjectCount      int    `json:"objectCount"`
	BgColor          string `json:"bgColor,omitempty"`
	Locked           bool   `json:"locked"`
	ParticipantNames bool   `json:"participantNames"`
	Open             bool   `json:"open"`
}

// WbSnapshot is one part of a whiteboard snapshot (S to C). Parts hold whole
// objects only, are at most WbSnapshotPartMaxBytes each, and share SnapshotID.
type WbSnapshot struct {
	SnapshotID string           `json:"snapshotId"`
	Version    uint64           `json:"version"`
	Part       int              `json:"part"` // 1-based
	Parts      int              `json:"parts"`
	Meta       *WbMeta          `json:"meta,omitempty"` // only in part 1
	Objects    []WbStoredObject `json:"objects"`
}

// WbObjectUpsert creates or replaces an object (C to S).
//
// Object is either a plaintext Fabric object or a Sealed wrapper. Plaintext:
// size (WbMaxObjectBytes, wb.too_large), JSON object, depth, token and item
// bounds, "type" (and every "objects" child) in WbObjectTypes, every "src" a
// safe image source, strings within WbMaxTextCodePoints, "text" normalised
// (multi-line), WbReservedKeys stripped. Validate rewrites Object when
// something was stripped or normalised. Sealed: only the size and the wrapper
// shape are checked; receivers apply the plaintext rules after decryption.
type WbObjectUpsert struct {
	ObjectID string   `json:"objectId"`
	Object   Sealable `json:"object" tstype:"Sealable<FabricObject>"`
}

// Validate checks objectId and the object (see WbObjectUpsert).
func (u *WbObjectUpsert) Validate(v *Validator) error {
	if err := v.ObjectID("objectId", u.ObjectID); err != nil {
		return err
	}
	sealed, err := v.plainOrSealed("object", u.Object, WbMaxObjectBytes, CodeWBTooLarge, wbObjectLimits)
	if err != nil || sealed {
		return err
	}
	out, err := sanitizeWbObject(v.At("object"), u.Object)
	if err != nil {
		return err
	}
	u.Object = out
	return nil
}

// WbObjectUpserted is the delivered copy of an upsert (S to C).
type WbObjectUpserted struct {
	WbObjectUpsert
	Version    uint64 `json:"version"`
	AuthorID   string `json:"authorId"`
	AuthorName string `json:"authorName"`
}

// WbObjectRemove removes an object (C to S).
type WbObjectRemove struct {
	ObjectID string `json:"objectId"`
}

// Validate checks objectId.
func (r *WbObjectRemove) Validate(v *Validator) error { return v.ObjectID("objectId", r.ObjectID) }

// WbObjectRemoved is the delivered copy of a removal (S to C).
type WbObjectRemoved struct {
	ObjectID string `json:"objectId"`
	Version  uint64 `json:"version"`
}

// WbPointer is the live pointer of the whiteboard (C to S, S to all).
type WbPointer struct {
	X      float64 `json:"x"`
	Y      float64 `json:"y"`
	Active bool    `json:"active"`
}

// Validate checks that x and y are finite and within +-WbMaxCoordinate.
func (p *WbPointer) Validate(v *Validator) error {
	if err := v.Float("x", p.X, -WbMaxCoordinate, WbMaxCoordinate); err != nil {
		return err
	}
	return v.Float("y", p.Y, -WbMaxCoordinate, WbMaxCoordinate)
}

// WbActionKind is the sub-action of wb.action.
type WbActionKind string

// Whiteboard actions.
const (
	WbActionBgColor          WbActionKind = "bgcolor"
	WbActionUndo             WbActionKind = "undo"
	WbActionRedo             WbActionKind = "redo"
	WbActionClear            WbActionKind = "clear"
	WbActionOpen             WbActionKind = "open"
	WbActionClose            WbActionKind = "close"
	WbActionLock             WbActionKind = "lock"
	WbActionUnlock           WbActionKind = "unlock"
	WbActionParticipantNames WbActionKind = "participant_names"
)

// Valid reports whether k is a known action.
func (k WbActionKind) Valid() bool {
	switch k {
	case WbActionBgColor, WbActionUndo, WbActionRedo, WbActionClear, WbActionOpen, WbActionClose,
		WbActionLock, WbActionUnlock, WbActionParticipantNames:
		return true
	}
	return false
}

// WbAction is a presenter command on the board (C to S, S to all).
type WbAction struct {
	Action  WbActionKind `json:"action"`
	Color   string       `json:"color,omitempty"`   // bgcolor: #rrggbb
	Enabled *bool        `json:"enabled,omitempty"` // participant_names
	Version uint64       `json:"version,omitempty"` // S to C only
}

// Validate checks the action. bgcolor requires a #rrggbb color and
// participant_names requires enabled; fields that do not apply to the action,
// and the server-set Version, are cleared so that a relayed copy carries only
// what the hub put there.
func (a *WbAction) Validate(v *Validator) error {
	if !a.Action.Valid() {
		return v.Fail("action", "unknown whiteboard action")
	}
	a.Version = 0
	switch a.Action {
	case WbActionBgColor:
		a.Enabled = nil
		return v.HexColor("color", a.Color)
	case WbActionParticipantNames:
		a.Color = ""
		if a.Enabled == nil {
			return v.Fail("enabled", "enabled is required")
		}
	default:
		a.Color, a.Enabled = "", nil
	}
	return nil
}

// WbVersionResult is the ack result of mutating whiteboard requests (S to C).
type WbVersionResult struct {
	Version uint64 `json:"version"`
}

// Validate checks a snapshot part as a receiver would: part numbering, meta
// only in part 1, the object count and the size bounds of R3 (whole part at most
// WbSnapshotPartMaxBytes of serialised objects, each object at most
// WbMaxObjectBytes). It does not look inside the objects. Nothing proportional
// to the input is allocated.
func (s *WbSnapshot) Validate(v *Validator) error {
	if s.SnapshotID == "" || len(s.SnapshotID) > 64 || !printableASCII(s.SnapshotID) {
		return v.Fail("snapshotId", "invalid snapshot id")
	}
	if err := v.Count("parts", s.Parts, 1, WbMaxObjects); err != nil {
		return err
	}
	if err := v.Count("part", s.Part, 1, s.Parts); err != nil {
		return err
	}
	if (s.Part == 1) != (s.Meta != nil) {
		return v.Fail("meta", "meta is required in part 1 and only there")
	}
	if s.Meta != nil {
		if err := s.Meta.Validate(v.At("meta")); err != nil {
			return err
		}
	}
	if err := v.Count("objects", len(s.Objects), 0, WbMaxObjects); err != nil {
		return err
	}
	total := 0
	for i := range s.Objects {
		o := &s.Objects[i]
		ov := v.At("objects").AtIndex(i)
		if err := ov.ObjectID("objectId", o.ObjectID); err != nil {
			return err
		}
		if err := ov.UUIDv7("authorId", o.AuthorID); err != nil {
			return err
		}
		if utf8.RuneCountInString(o.AuthorName) > WbAuthorNameMaxLen {
			return ov.Fail("authorName", "authorName too long")
		}
		if len(o.Object) == 0 || len(o.Object) > WbMaxObjectBytes {
			return NewError(CodeWBTooLarge, ov.pointer("object"), "object missing or too large")
		}
		if total += len(o.Object); total > WbSnapshotPartMaxBytes {
			return NewError(CodeWBTooLarge, ov.pointer("object"), "snapshot part too large")
		}
	}
	return nil
}

// Validate checks the metadata: object count within the quota and an optional
// #rrggbb background.
func (m *WbMeta) Validate(v *Validator) error {
	if err := v.Count("objectCount", m.ObjectCount, 0, WbMaxObjects); err != nil {
		return err
	}
	if m.BgColor != "" {
		return v.HexColor("bgColor", m.BgColor)
	}
	return nil
}

// ---- helpers ---------------------------------------------------------------

// validBase64Std reports whether s is canonical-shape standard base64 (alphabet
// A-Za-z0-9+/, length a multiple of 4, at most two "=" at the very end). It does
// not decode and allocates nothing.
func validBase64Std(s string) bool {
	n := len(s)
	if n == 0 || n%4 != 0 {
		return false
	}
	pad := 0
	if s[n-1] == '=' {
		pad++
		if s[n-2] == '=' {
			pad++
		}
	}
	for i := 0; i < n-pad; i++ {
		c := s[i]
		if !isAlnum(c) && c != '+' && c != '/' {
			return false
		}
	}
	return true
}

var wbImageDataPrefixes = []struct {
	prefix string
	magic  func(b []byte) bool
}{
	{"data:image/png;base64,", func(b []byte) bool { return bytes.HasPrefix(b, []byte("\x89PNG\r\n\x1a\n")) }},
	{"data:image/jpeg;base64,", func(b []byte) bool { return bytes.HasPrefix(b, []byte{0xFF, 0xD8, 0xFF}) }},
	{"data:image/gif;base64,", func(b []byte) bool {
		return bytes.HasPrefix(b, []byte("GIF87a")) || bytes.HasPrefix(b, []byte("GIF89a"))
	}},
	{"data:image/webp;base64,", func(b []byte) bool {
		return len(b) >= 12 && bytes.Equal(b[:4], []byte("RIFF")) && bytes.Equal(b[8:12], []byte("WEBP"))
	}},
}

// isSafeWbImageSrc reports whether s may be the "src" of a whiteboard image: a
// data:image/(png|jpeg|gif|webp);base64 URL (standard base64, matching magic
// number, no size limit of its own beyond the object limit; SVG never) or an
// https URL accepted by IsSafeImageSrc (no localhost, no private, loopback,
// link-local or otherwise non-public IP literal).
func isSafeWbImageSrc(s string) bool {
	if strings.HasPrefix(s, "data:") {
		for _, p := range wbImageDataPrefixes {
			if !strings.HasPrefix(s, p.prefix) {
				continue
			}
			payload := s[len(p.prefix):]
			if !validBase64Std(payload) || len(payload) < 16 {
				return false
			}
			head, err := base64.StdEncoding.DecodeString(payload[:16]) // 12 bytes: enough for every magic number
			return err == nil && p.magic(head)
		}
		return false
	}
	return IsSafeImageSrc(s)
}

// loadableSchemePrefixes are the prefixes (lower case, after the normalisation
// of hasLoadableScheme) that a string value of a whiteboard object may not start
// with outside the image-source members: anything a browser could load, run or
// navigate to if a renderer ever used the value as a URL.
var loadableSchemePrefixes = []string{"javascript:", "vbscript:", "data:", "http:", "https:", "file:", "blob:", "//"}

// hasLoadableScheme reports whether s starts with a loadable scheme or a
// scheme-relative "//", ignoring ASCII case, leading white space, control and
// format characters, and any of those inside the prefix ("java\tscript:" is what
// a browser reads as "javascript:"); a backslash counts as a slash. Only the
// first characters are looked at.
func hasLoadableScheme(s string) bool {
	var buf [12]byte
	n := 0
	for _, r := range s {
		if n == len(buf) {
			break
		}
		if unicode.IsSpace(r) || unicode.IsControl(r) || stripped(r, false) {
			continue
		}
		if r >= utf8.RuneSelf {
			return false // no scheme starts with a non-ASCII character
		}
		c := byte(r)
		if c >= 'A' && c <= 'Z' {
			c += 'a' - 'A'
		}
		if c == '\\' {
			c = '/'
		}
		buf[n] = c
		n++
	}
	p := string(buf[:n])
	for _, pre := range loadableSchemePrefixes {
		if strings.HasPrefix(p, pre) {
			return true
		}
	}
	return false
}

// wbWalker applies the plaintext object rules to a decoded JSON tree.
type wbWalker struct {
	items   int
	changed bool
}

func (w *wbWalker) fail(path, msg string) error {
	return NewError(CodeProtocolInvalidPayload, path, msg)
}

// object walks a JSON object. fabric tells whether it is a Fabric object (the
// root, a child in "objects", or a "clipPath"), for which "type" must be in
// WbObjectTypes.
//
// Rules by key, at every depth: a nested object with a "type" must have a type
// of WbObjectTypes or WbNestedTypes; "src" and "source" (the member Fabric uses for a
// pattern fill) must be safe image sources; "text" is the one free-text member
// and is normalised; "objects" holds Fabric objects and "clipPath" is one;
// every other string must not start with a loadable scheme; numbers must be
// finite and within WbMaxNumber.
func (w *wbWalker) object(m map[string]any, path string, fabric bool) error {
	for _, k := range WbReservedKeys {
		if _, ok := m[k]; ok {
			delete(m, k)
			w.changed = true
		}
	}
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	slices.Sort(keys) // deterministic errors
	if fabric {
		t, ok := m["type"].(string)
		if !ok || !slices.Contains(WbObjectTypes, t) {
			return w.fail(path+"/type", "unknown object type")
		}
	} else if t, has := m["type"]; has {
		// Any nested value with a "type" is revived by Fabric as that class.
		if s, ok := t.(string); !ok || !validNestedType(s) {
			return w.fail(path+"/type", "unknown nested object type")
		}
	}
	for _, k := range keys {
		val := m[k]
		child := path + "/" + pointerEscaper.Replace(k)
		switch k {
		case "src", "source":
			s, ok := val.(string)
			if !ok || !isSafeWbImageSrc(s) {
				return w.fail(child, "image source must be a safe https URL or a png/jpeg/gif/webp data URL")
			}
			continue
		case "text":
			if s, ok := val.(string); ok {
				out, err := NormalizeText(s, TextOpts{Max: WbMaxTextCodePoints, Multiline: true})
				if err != nil {
					return w.fail(child, "text invalid or too long")
				}
				if out != s {
					m[k] = out
					w.changed = true
				}
				continue
			}
			if fabric {
				return w.fail(child, "text must be a string")
			}
		case "path", "points":
			if cp, ok := val.(map[string]any); ok && k == "path" {
				// Text on a path: the path is a Fabric object of type "path".
				if cp["type"] != "path" {
					return w.fail(child+"/type", "the path of a text must be an object of type path")
				}
				if err := w.object(cp, child, true); err != nil {
					return err
				}
				continue
			}
			if arr, ok := val.([]any); ok {
				if w.items += len(arr); w.items > WbMaxObjectItems {
					return w.fail(child, "too many path commands or points")
				}
			}
		case "objects":
			if arr, ok := val.([]any); ok {
				for i, el := range arr {
					em, ok := el.(map[string]any)
					if !ok {
						return w.fail(child+"/"+strconv.Itoa(i), "object expected")
					}
					if err := w.object(em, child+"/"+strconv.Itoa(i), true); err != nil {
						return err
					}
				}
				continue
			}
			if fabric {
				return w.fail(child, "objects must be an array")
			}
		case "clipPath":
			switch cp := val.(type) {
			case nil:
				continue
			case map[string]any:
				if err := w.object(cp, child, true); err != nil {
					return err
				}
				continue
			default:
				return w.fail(child, "clipPath must be an object")
			}
		}
		if err := w.value(val, child); err != nil {
			return err
		}
	}
	return nil
}

func (w *wbWalker) value(val any, path string) error {
	switch x := val.(type) {
	case string:
		if len(x) > WbMaxTextCodePoints && utf8.RuneCountInString(x) > WbMaxTextCodePoints {
			return w.fail(path, "string too long")
		}
		if hasLoadableScheme(x) {
			return w.fail(path, "string looks like a URL")
		}
	case json.Number:
		f, err := strconv.ParseFloat(string(x), 64)
		if err != nil || math.IsNaN(f) || math.Abs(f) > WbMaxNumber {
			return w.fail(path, "number out of range")
		}
	case []any:
		for i, el := range x {
			if err := w.value(el, path+"/"+strconv.Itoa(i)); err != nil {
				return err
			}
		}
	case map[string]any:
		return w.object(x, path, false)
	}
	return nil
}

// sanitizeWbObject applies the plaintext rules of 02 section 5.10 to raw (a
// whiteboard object as transmitted, already at most WbMaxObjectBytes) and
// returns the object to store: raw itself when nothing needed changing,
// otherwise a re-encoding with the reserved keys removed and the text
// normalised. v addresses the object field.
//
// Order of work, so that nothing proportional to hostile input is allocated
// before the limits are known to hold: size, UTF-8, then one allocation-free
// scan for depth (WbMaxObjectDepth) and token count (WbMaxObjectTokens), and
// only then the decode into a tree.
func sanitizeWbObject(v *Validator, raw []byte) ([]byte, error) {
	b := trimJSONSpace(raw)
	if len(b) == 0 || b[0] != '{' {
		return nil, v.invalid("", "object must be a JSON object")
	}
	if len(b) > WbMaxObjectBytes {
		return nil, NewError(CodeWBTooLarge, v.pointer(""), "object too large")
	}
	if !utf8.Valid(b) {
		return nil, v.invalid("", "object is not valid UTF-8")
	}
	if _, err := scanJSONShape(b, wbObjectLimits); err != nil {
		return nil, shapeError(v.pointer(""), err)
	}
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.UseNumber()
	var root map[string]any
	if err := dec.Decode(&root); err != nil || root == nil {
		return nil, v.invalid("", "object is not valid JSON")
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return nil, v.invalid("", "trailing data after the object")
	}
	w := &wbWalker{}
	if err := w.object(root, v.pointer(""), true); err != nil {
		return nil, err
	}
	if !w.changed {
		return b, nil
	}
	out, err := marshalPlain(root)
	if err != nil {
		return nil, v.invalid("", "object cannot be encoded")
	}
	if len(out) > WbMaxObjectBytes {
		return nil, NewError(CodeWBTooLarge, v.pointer(""), "object too large")
	}
	return out, nil
}
