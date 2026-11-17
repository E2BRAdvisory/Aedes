package protocol

import (
	"encoding/base64"
	"encoding/json"
	"math"
	"math/rand"
	"regexp"
	"strings"
	"testing"
	"unicode"
	"unicode/utf8"

	"golang.org/x/text/unicode/norm"
)

// grammarCross checks that fn agrees with the exported regex pattern (plus an
// optional extra rule that the pattern cannot express) on fixed and random input,
// so the pattern emitted into TypeScript stays equivalent to the Go validator.
func grammarCross(t *testing.T, name, pattern string, fn func(string) bool, extra func(string) bool, fixed []string, alphabet string) {
	t.Helper()
	re := regexp.MustCompile(pattern)
	check := func(s string) {
		want := re.MatchString(s)
		if want && extra != nil {
			want = extra(s)
		}
		if got := fn(s); got != want {
			t.Errorf("%s(%q) = %v, pattern says %v", name, s, got, want)
		}
	}
	for _, s := range fixed {
		check(s)
	}
	rng := rand.New(rand.NewSource(7))
	runes := []rune(alphabet)
	for i := 0; i < 20000; i++ {
		n := rng.Intn(70)
		var b strings.Builder
		for j := 0; j < n; j++ {
			b.WriteRune(runes[rng.Intn(len(runes))])
		}
		check(b.String())
	}
}

func TestGrammarUUIDv7(t *testing.T) {
	valid := []string{
		"0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b",
		"00000000-0000-7000-8000-000000000000",
		"ffffffff-ffff-7fff-bfff-ffffffffffff",
		"0190a1b2-c3d4-7e5f-9a6b-7c8d9e0f1a2b",
		"0190a1b2-c3d4-7e5f-aa6b-7c8d9e0f1a2b",
	}
	invalid := []string{
		"", "0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2", "0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2bb",
		"0190A1B2-C3D4-7E5F-8A6B-7C8D9E0F1A2B", // uppercase
		"0190a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a2b", // version 4
		"0190a1b2-c3d4-7e5f-ca6b-7c8d9e0f1a2b", // bad variant
		"0190a1b2-c3d4-7e5f-0a6b-7c8d9e0f1a2b",
		"0190a1b2c3d47e5f8a6b7c8d9e0f1a2b0000",
		"0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2g",
		" 0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b",
		"0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b\n",
		"0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2\u00e9",
	}
	for _, s := range valid {
		if !IsUUIDv7(s) {
			t.Errorf("IsUUIDv7(%q) = false", s)
		}
	}
	for _, s := range invalid {
		if IsUUIDv7(s) {
			t.Errorf("IsUUIDv7(%q) = true", s)
		}
	}
	grammarCross(t, "IsUUIDv7", UUIDv7Pattern, IsUUIDv7, nil, append(valid, invalid...), "0123456789abcdefABCDEF-7 89ab")
	// Near-valid random UUIDs built from the valid shape.
	rng := rand.New(rand.NewSource(3))
	const hexd = "0123456789abcdef"
	for i := 0; i < 5000; i++ {
		b := []byte(valid[0])
		for k := 0; k < 3; k++ {
			p := rng.Intn(36)
			b[p] = hexd[rng.Intn(16)]
		}
		s := string(b)
		if got, want := IsUUIDv7(s), regexp.MustCompile(UUIDv7Pattern).MatchString(s); got != want {
			t.Fatalf("IsUUIDv7(%q) = %v, pattern %v", s, got, want)
		}
	}
}

func TestGrammarMainRoomID(t *testing.T) {
	tests := []struct {
		in    string
		valid bool
	}{
		{"a", true},
		{"project-alpha", true},
		{"Room_1.v2", true},
		{"a.b.c", true},
		{"a.", true}, // a trailing single dot is allowed by the grammar
		{"0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b", true},
		{strings.Repeat("a", 64), true},
		{"9", true},
		{"api2", true}, // reserved names must match exactly
		{"my-api", true},
		{"", false},
		{".", false},
		{"..", false},
		{"..x", false},
		{"-x", false},
		{"_x", false},
		{".x", false},
		{"a..b", false},
		{"a...", false},
		{strings.Repeat("a", 65), false},
		{"a~b", false},
		{"a~b1-aaaaaaaaaaaa", false},
		{"a b", false},
		{"a/b", false},
		{"a\\b", false},
		{"a%2e%2e", false},
		{"../etc/passwd", false},
		{"caf\u00e9", false},
		{"a\n", false},
		{"a\x00", false},
		{"\u212aelvin", false}, // Kelvin sign is not ASCII
		{"Login", false},
		{"LOGIN", false},
		{"API", false},
		{"Api", false},
		{"robots.txt", false},
		{"ROBOTS.TXT", false},
		{"Sitemap.XML", false},
		{"favicon.svg", false},
		{"isroomactive", false},
		{"ISWIDGETROOMACTIVE", false},
		{"oidcpresentertoken", false},
	}
	for _, tc := range tests {
		if got := IsMainRoomID(tc.in); got != tc.valid {
			t.Errorf("IsMainRoomID(%q) = %v, want %v", tc.in, got, tc.valid)
		}
	}
	// Every reserved id is rejected in every case combination of its ends, and only reserved.
	for _, r := range ReservedRoomIDs {
		for _, v := range []string{r, strings.ToUpper(r), strings.ToLower(r), strings.ToUpper(r[:1]) + r[1:]} {
			if IsMainRoomID(v) || !IsReservedRoomID(v) {
				t.Errorf("reserved id %q accepted", v)
			}
			if !roomIDShape(v) {
				t.Errorf("reserved id %q must still match the grammar (test would be vacuous)", v)
			}
		}
		if !IsMainRoomID(r+"x") || !IsMainRoomID("x"+r) {
			t.Errorf("neighbours of reserved id %q must be valid", r)
		}
	}
	lower := map[string]bool{}
	for _, r := range ReservedRoomIDs {
		l := strings.ToLower(r)
		if lower[l] {
			t.Errorf("duplicate reserved id %q", r)
		}
		lower[l] = true
	}
	if IsReservedRoomID(strings.Repeat("a", 1000)) || IsReservedRoomID("") {
		t.Error("IsReservedRoomID false positives")
	}
	// The pattern emitted to TypeScript, plus the double-dot rule, agrees with the Go function
	// for everything except reserved names.
	noReserved := func(s string) bool { return !IsReservedRoomID(s) && !strings.Contains(s, RoomIDForbiddenSequence) }
	fixed := make([]string, 0, len(tests))
	for _, tc := range tests {
		fixed = append(fixed, tc.in)
	}
	grammarCross(t, "IsMainRoomID", RoomIDPattern, IsMainRoomID, noReserved, fixed, "abcXYZ019._-~ /.\u00e9")
}

func TestGrammarBreakoutID(t *testing.T) {
	const suf = "0123456789ab"
	tests := []struct {
		in    string
		valid bool
		main  string
		n     int
	}{
		{"room~b1-" + suf, true, "room", 1},
		{"room~b20-" + suf, true, "room", 20},
		{"Project.Alpha-2~b7-" + suf, true, "Project.Alpha-2", 7},
		{"room~b0-" + suf, false, "", 0},
		{"room~b21-" + suf, false, "", 0},
		{"room~b01-" + suf, false, "", 0},
		{"room~b100-" + suf, false, "", 0},
		{"room~b-" + suf, false, "", 0},
		{"room~b1-" + suf[:11], false, "", 0},
		{"room~b1-" + suf + "0", false, "", 0},
		{"room~b1-" + strings.ToUpper(suf), false, "", 0},
		{"room~b1-0123456789ag", false, "", 0},
		{"room~1-" + suf, false, "", 0},
		{"~b1-" + suf, false, "", 0},
		{"room~~b1-" + suf, false, "", 0},
		{"a~b~b1-" + suf, false, "", 0},
		{"login~b1-" + suf, false, "", 0}, // reserved main part
		{"a..b~b1-" + suf, false, "", 0},
		{"room", false, "", 0},
		{"", false, "", 0},
		{"~", false, "", 0},
		{"room~b1-" + suf + "\n", false, "", 0},
		{strings.Repeat("a", 65) + "~b1-" + suf, false, "", 0},
		{strings.Repeat("a", 64) + "~b1-" + suf, true, strings.Repeat("a", 64), 1},
	}
	for _, tc := range tests {
		ref, ok := ParseBreakoutID(tc.in)
		if ok != tc.valid || IsBreakoutID(tc.in) != tc.valid {
			t.Errorf("ParseBreakoutID(%q) ok=%v, want %v", tc.in, ok, tc.valid)
			continue
		}
		if ok && (ref.Main != tc.main || ref.Index != tc.n || ref.Suffix != suf) {
			t.Errorf("ParseBreakoutID(%q) = %+v", tc.in, ref)
		}
		if IsMainRoomID(tc.in) {
			continue // a main id is also a room id; covered below
		}
		if IsRoomID(tc.in) != tc.valid {
			t.Errorf("IsRoomID(%q) = %v", tc.in, !tc.valid)
		}
		if m, ok := MainRoomOf(tc.in); ok != tc.valid || (ok && m != tc.main) {
			t.Errorf("MainRoomOf(%q) = %q,%v", tc.in, m, ok)
		}
	}
	// Pattern/Go agreement on the shape; the main part's own rules (reserved, "..") are applied on top.
	mainOK := func(s string) bool {
		m, _, _ := strings.Cut(s, "~")
		return IsMainRoomID(m)
	}
	fixed := make([]string, 0, len(tests))
	for _, tc := range tests {
		fixed = append(fixed, tc.in)
	}
	grammarCross(t, "IsBreakoutID", BreakoutIDPattern, IsBreakoutID, mainOK, fixed, "ab.-~b1250-9f")
	// A random-ish stream of well-shaped ids.
	rng := rand.New(rand.NewSource(11))
	for i := 0; i < 3000; i++ {
		id := "r" + string(rune('a'+rng.Intn(26))) + "~b" + string(rune('0'+rng.Intn(10))) + string(rune('0'+rng.Intn(10))) + "-" + suf
		re := regexp.MustCompile(BreakoutIDPattern)
		if got, want := IsBreakoutID(id), re.MatchString(id); got != want {
			t.Fatalf("IsBreakoutID(%q) = %v, pattern %v", id, got, want)
		}
	}

	// Format.
	id, err := FormatBreakoutID("room", 3, suf)
	if err != nil || id != "room~b3-"+suf {
		t.Errorf("FormatBreakoutID = %q, %v", id, err)
	}
	for _, c := range []struct {
		main string
		n    int
		suf  string
	}{{"room", 0, suf}, {"room", 21, suf}, {"room", 1, "short"}, {"Login", 1, suf}, {"a~b", 1, suf}, {"", 1, suf}} {
		if _, err := FormatBreakoutID(c.main, c.n, c.suf); CodeOf(err) != CodeRoomInvalidID {
			t.Errorf("FormatBreakoutID(%+v) err = %v", c, err)
		}
	}
	if m, ok := MainRoomOf("room"); !ok || m != "room" {
		t.Errorf("MainRoomOf(main) = %q,%v", m, ok)
	}
}

func TestGrammarOtherIDs(t *testing.T) {
	long := func(n int, c string) string { return strings.Repeat(c, n) }
	cases := []struct {
		name    string
		fn      func(string) bool
		pattern string
		alpha   string
		valid   []string
		invalid []string
	}{
		{"IsObjectID", IsObjectID, ObjectIDPattern, "aZ09:_.- /\u00e9",
			[]string{"a", "obj:1", "A_b-c.d:9", long(200, "a")},
			[]string{"", long(201, "a"), "a b", "a/b", "a\n", "caf\u00e9", "a~b", "a#"}},
		{"IsAnnotationID", IsAnnotationID, AnnotationIDPattern, "aZ09:_.- /",
			[]string{"a", "peer:1", "A_b-c:9", long(100, "a")},
			[]string{"", long(101, "a"), "a.b", "a b", "a\n", "a/b"}},
		{"IsTransferID", IsTransferID, TransferIDPattern, "09afAFgz",
			[]string{long(32, "a"), "0123456789abcdef0123456789abcdef"},
			[]string{"", long(31, "a"), long(33, "a"), long(32, "A"), long(31, "a") + "g", long(32, "a") + "\n"}},
		{"IsClientUUID", IsClientUUID, ClientUUIDPattern, "09afAFgz-",
			[]string{"123e4567-e89b-12d3-a456-426614174000", "123E4567-E89B-42D3-A456-426614174000", "0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b"},
			[]string{"", "123e4567e89b12d3a456426614174000", "123e4567-e89b-12d3-a456-42661417400", "123e4567-e89b-12d3-a456-42661417400g", long(101, "a")}},
		{"IsMessageType", IsMessageType, MessageTypePattern, "ab_.9-AZ",
			[]string{"ack", "a.b", "room.peer.left", "a1_b.c_2", "a.b.c.d", strings.Repeat("a", 48)},
			[]string{"", ".", "a.", ".a", "a..b", "1a", "a.1b", "A.b", "a-b", "a.b.c.d.e", strings.Repeat("a", 49), "a\n", "a b"}},
		{"IsHexColor", IsHexColor, HexColorPattern, "09afAFg#",
			[]string{"#000000", "#ffffff", "#A1b2C3"},
			[]string{"", "#fff", "000000", "#00000g", "#0000000", "#000000\n"}},
	}
	for _, c := range cases {
		var extra func(string) bool
		if c.name == "IsMessageType" {
			extra = func(s string) bool { return len(s) <= MessageTypeMaxLen } // not expressible in the pattern
		}
		for _, s := range c.valid {
			if !c.fn(s) {
				t.Errorf("%s(%q) = false", c.name, s)
			}
		}
		for _, s := range c.invalid {
			if c.fn(s) {
				t.Errorf("%s(%q) = true", c.name, s)
			}
		}
		grammarCross(t, c.name, c.pattern, c.fn, extra, append(append([]string{}, c.valid...), c.invalid...), c.alpha)
	}
}

// TestGrammarPatternsNoBareDash: a literal "-" inside a character class must be
// escaped, or the pattern fails to compile under the JavaScript "v" flag.
func TestGrammarPatternsNoBareDash(t *testing.T) {
	for name, p := range map[string]string{
		"UUIDv7": UUIDv7Pattern, "RoomID": RoomIDPattern, "BreakoutID": BreakoutIDPattern, "ObjectID": ObjectIDPattern,
		"AnnotationID": AnnotationIDPattern, "TransferID": TransferIDPattern, "ClientUUID": ClientUUIDPattern,
		"MessageType": MessageTypePattern, "HexColor": HexColorPattern, "ErrorCode": errorCodePattern,
	} {
		inClass := false
		for i := 0; i < len(p); i++ {
			switch c := p[i]; {
			case c == '\\':
				i++
			case c == '[' && !inClass:
				inClass = true
			case c == ']' && inClass:
				inClass = false
			case c == '-' && inClass:
				// A range operator sits between two class members: "A-Z", never next to a bracket or "^".
				prev, next := p[i-1], p[i+1]
				if prev == '[' || prev == '^' || next == ']' || next == '\\' || next == '[' {
					t.Errorf("%s: unescaped literal '-' at %d in %s", name, i, p)
				}
			}
		}
		if inClass {
			t.Errorf("%s: unterminated class in %s", name, p)
		}
	}
	// The scanner itself must catch the offenders.
	for _, bad := range []string{`^[a-z._-]$`, `^[-a-z]$`, `^[^-a]$`} {
		hit := false
		inClass := false
		for i := 0; i < len(bad); i++ {
			switch c := bad[i]; {
			case c == '[':
				inClass = true
			case c == ']':
				inClass = false
			case c == '-' && inClass:
				if prev, next := bad[i-1], bad[i+1]; prev == '[' || prev == '^' || next == ']' {
					hit = true
				}
			}
		}
		if !hit {
			t.Errorf("detector misses %s", bad)
		}
	}
	for _, p := range []string{RoomIDPattern, BreakoutIDPattern, ObjectIDPattern, AnnotationIDPattern} {
		if !strings.Contains(p, `\-`) {
			t.Errorf("%s has no escaped dash", p)
		}
	}
}

func TestGrammarPatternsCompile(t *testing.T) {
	for _, p := range []string{UUIDv7Pattern, RoomIDPattern, BreakoutIDPattern, ObjectIDPattern, AnnotationIDPattern,
		TransferIDPattern, ClientUUIDPattern, MessageTypePattern, HexColorPattern, errorCodePattern} {
		if _, err := regexp.Compile(p); err != nil {
			t.Errorf("pattern %q: %v", p, err)
		}
		if !strings.HasPrefix(p, "^") || !strings.HasSuffix(p, "$") {
			t.Errorf("pattern %q must be anchored", p)
		}
		if strings.Contains(p, "(?") {
			t.Errorf("pattern %q uses syntax JavaScript does not share", p)
		}
	}
}

func TestNormalizeText(t *testing.T) {
	const nfc = "\u00e9"  // e with acute, composed
	const nfd = "e\u0301" // e + combining acute
	tests := []struct {
		name string
		in   string
		opts TextOpts
		want string
	}{
		{"plain", "Hello", TextOpts{Max: 10}, "Hello"},
		{"nfd composed to nfc", nfd, TextOpts{Max: 10}, nfc},
		{"nfc unchanged", nfc, TextOpts{Max: 10}, nfc},
		{"hangul jamo composed", "\u1112\u1161\u11ab", TextOpts{Max: 10}, "\ud55c"},
		{"RTL override removed", "ab\u202ecd", TextOpts{Max: 10}, "abcd"},
		{"all bidi controls removed", "a\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069b", TextOpts{Max: 10}, "ab"},
		{"Arabic letter mark removed", "a\u061cb", TextOpts{Max: 10}, "ab"},
		{"combining run of exactly the maximum", "x" + strings.Repeat("\u0301", MaxCombiningRun), TextOpts{Max: 40}, "x" + strings.Repeat("\u0301", MaxCombiningRun)},
		{"precomposed base at the boundary", "\u00e9" + strings.Repeat("\u0301", MaxCombiningRun-1), TextOpts{Max: 100}, "\u00e9" + strings.Repeat("\u0301", MaxCombiningRun-1)},
		{"two-non-starter base at the boundary", "\u1e69" + strings.Repeat("\u0301", MaxCombiningRun-2), TextOpts{Max: 100}, "\u1e69" + strings.Repeat("\u0301", MaxCombiningRun-2)},
		{"several runs each at the maximum", strings.Repeat("x"+strings.Repeat("\u0301", MaxCombiningRun), 3), TextOpts{Max: 200}, strings.Repeat("x"+strings.Repeat("\u0301", MaxCombiningRun), 3)},
		{"a grapheme joiner in the input is preserved", "a\u034fb", TextOpts{Max: 10}, "a\u034fb"},
		{"zero width removed", "a\u200bb\u200cc\u200dd\u2060e\ufefff", TextOpts{Max: 10}, "abcdef"},
		{"line and paragraph separators removed", "a\u2028b\u2029c", TextOpts{Max: 10}, "abc"},
		{"C0 removed", "a\x00b\x01c\x1fd", TextOpts{Max: 10}, "abcd"},
		{"DEL and C1 removed", "a\x7fb\u0080c\u009fd", TextOpts{Max: 10}, "abcd"},
		{"NEL removed", "a\u0085b", TextOpts{Max: 10}, "ab"},
		{"newline removed on single line", "a\nb\tc", TextOpts{Max: 10}, "abc"},
		{"newline and tab kept on multi-line", "a\nb\tc", TextOpts{Max: 10, Multiline: true}, "a\nb\tc"},
		{"CR removed on multi-line", "a\r\nb", TextOpts{Max: 10, Multiline: true}, "a\nb"},
		{"other C0 removed on multi-line", "a\x0bb\x0cc", TextOpts{Max: 10, Multiline: true}, "abc"},
		{"trim", "  \t hi \n ", TextOpts{Max: 10, Multiline: true}, "hi"},
		{"trim unicode space", "\u00a0\u3000hi\u2003", TextOpts{Max: 10}, "hi"},
		{"inner space kept", "a  b", TextOpts{Max: 10}, "a  b"},
		{"empty allowed", "", TextOpts{Max: 10}, ""},
		{"only stripped chars", "\u200b\u202e\x00", TextOpts{Max: 10}, ""},
		{"limit counts code points not bytes", strings.Repeat("\U0001F600", 64), TextOpts{Max: 64}, strings.Repeat("\U0001F600", 64)},
		{"limit counts after nfc", strings.Repeat(nfd, 64), TextOpts{Max: 64}, strings.Repeat(nfc, 64)},
		{"limit counts after stripping", strings.Repeat("a\u200b", 64), TextOpts{Max: 64}, strings.Repeat("a", 64)},
		{"limit exact", "abcde", TextOpts{Max: 5}, "abcde"},
		{"min exact", "ab", TextOpts{Min: 2, Max: 5}, "ab"},
		{"strip creates a composition", "a\u200b\u0301", TextOpts{Max: 5}, "\u00e1"},
		{"max beyond ceiling is clamped without overflow", "abc", TextOpts{Max: math.MaxInt}, "abc"},
		{"max unset uses ceiling", strings.Repeat("a", 5000), TextOpts{}, strings.Repeat("a", 5000)},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, err := NormalizeText(tc.in, tc.opts)
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if got != tc.want {
				t.Errorf("got %+q, want %+q", got, tc.want)
			}
		})
	}

	// NFC-equivalent inputs compare equal after normalisation.
	a, _ := NormalizeText(nfc+"x", TextOpts{Max: 5})
	b, _ := NormalizeText(nfd+"x", TextOpts{Max: 5})
	if a != b {
		t.Errorf("NFC-equivalent names differ: %q vs %q", a, b)
	}
}

func TestNormalizeTextRejects(t *testing.T) {
	tests := []struct {
		name string
		in   string
		opts TextOpts
	}{
		{"over limit is rejected not truncated", "abcdef", TextOpts{Max: 5}},
		{"over limit by one emoji", strings.Repeat("\U0001F600", 65), TextOpts{Max: 64}},
		{"under minimum", "", TextOpts{Min: 1, Max: 5}},
		{"only stripped chars under minimum", "\u200b\u200b", TextOpts{Min: 1, Max: 5}},
		{"only spaces under minimum", "   ", TextOpts{Min: 1, Max: 5}},
		{"combining run one over the maximum", "x" + strings.Repeat("\u0301", MaxCombiningRun+1), TextOpts{Max: 100}},
		{"long combining run", "x" + strings.Repeat("\u0301", 500), TextOpts{Max: 600}},
		{"run of marks of mixed categories", "x" + strings.Repeat("\u0301\u0903\u20dd", 11), TextOpts{Max: 100}}, // Mn, Mc, Me: 33 marks
		{"marks that decompose into more non-starters", strings.Repeat("\u0344", 16), TextOpts{Max: 100}},        // 16 code points, 32 after NFD
		{"marks separated by a removed character", "x" + strings.Repeat("\u0301", 20) + "\u200b" + strings.Repeat("\u0301", 20), TextOpts{Max: 100}},
		{"precomposed base (2 non-starters) then 29 marks: x/text would insert U+034F", "\u1e69" + strings.Repeat("\u0301", 29), TextOpts{Max: 100}},
		{"precomposed base (1 non-starter) then 30 marks: JS would accept without the NFD rule", "\u00e9" + strings.Repeat("\u0301", 30), TextOpts{Max: 100}},
		{"Hangul syllable then 29 marks: x/text counts the jamo and would insert U+034F", "\ud55c" + strings.Repeat("\u0301", 29), TextOpts{Max: 100}},
		{"invalid utf-8 byte", "ab\xffcd", TextOpts{Max: 10}},
		{"truncated multi-byte sequence", "ab\xe2\x82", TextOpts{Max: 10}},
		{"overlong encoding", "\xc0\xaf", TextOpts{Max: 10}},
		{"surrogate encoded in utf-8", "\xed\xa0\x80", TextOpts{Max: 10}},
		{"huge string", strings.Repeat("a", 10<<20), TextOpts{Max: 64}},
		{"huge string of zero width", strings.Repeat("\u200b", 3<<20), TextOpts{Max: 64}},
		{"over ceiling even when a larger max is requested", strings.Repeat("a", MaxTextCodePoints+1), TextOpts{Max: math.MaxInt}},
		{"huge string with default ceiling", strings.Repeat("a", MaxTextCodePoints+1), TextOpts{}},
		{"just over limit after trim", " " + strings.Repeat("a", 6) + " ", TextOpts{Max: 5}},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, err := NormalizeText(tc.in, tc.opts)
			if err == nil {
				t.Fatalf("accepted, got %q", got)
			}
			if CodeOf(err) != CodeProtocolInvalidPayload {
				t.Errorf("code = %q", CodeOf(err))
			}
			if got != "" {
				t.Errorf("result must be empty on error, got %q", got)
			}
		})
	}
}

// TestNormalizeTextProperties: no panic, valid UTF-8 and no stripped class in the
// output, idempotence, and the length bound, on adversarial random strings.
func TestNormalizeTextProperties(t *testing.T) {
	alphabet := []rune("ab \u061c\u034f\t\n\r\x00\x1f\x7f\u0085\u009f\u00e9\u0301\u0344\u200b\u200d\u200f\u2028\u202e\u2060\u206f\ufeff\u3000\U0001F600\ud55c\u1112\u1161\u11ab\ufffd")
	rng := rand.New(rand.NewSource(5))
	for i := 0; i < 30000; i++ {
		n := rng.Intn(40)
		rs := make([]rune, n)
		for j := range rs {
			rs[j] = alphabet[rng.Intn(len(alphabet))]
		}
		in := string(rs)
		for _, o := range []TextOpts{{Max: 20}, {Max: 20, Multiline: true}, {Min: 1, Max: 40}} {
			out, err := NormalizeText(in, o)
			if err != nil {
				continue
			}
			if !utf8.ValidString(out) {
				t.Fatalf("invalid UTF-8 output for %q", in)
			}
			for _, r := range out {
				if stripped(r, o.Multiline) {
					t.Fatalf("stripped rune %U left in output of %q", r, in)
				}
			}
			if n := utf8.RuneCountInString(out); n > o.Max || n < o.Min {
				t.Fatalf("length %d outside [%d,%d] for %q", n, o.Min, o.Max, in)
			}
			if out != strings.TrimSpace(out) {
				t.Fatalf("output not trimmed for %q: %q", in, out)
			}
			again, err := NormalizeText(out, o)
			if err != nil || again != out {
				t.Fatalf("not idempotent for %q: %q -> %q (%v)", in, out, again, err)
			}
		}
	}
}

// TestNormalizeTextCombiningRun: the Stream-Safe rule. x/text would insert
// U+034F after 30 non-starters; instead of diverging from String.prototype.normalize
// the text is rejected, so the output never has a joiner the input lacked.
func TestNormalizeTextCombiningRun(t *testing.T) {
	// The assumption behind MaxCombiningRun: every non-starter is a mark (category M).
	for r := rune(0); r <= unicode.MaxRune; r++ {
		if r >= 0xD800 && r <= 0xDFFF {
			continue
		}
		if norm.NFC.PropertiesString(string(r)).CCC() != 0 && !unicode.Is(unicode.M, r) {
			t.Fatalf("U+%04X has a combining class but is not category M: the run rule would miss it", r)
		}
	}
	// And x/text really does insert the joiner, which is what the rule guards against.
	if !strings.ContainsRune(norm.NFC.String("x"+strings.Repeat("\u0301", 40)), 0x034F) {
		t.Skip("x/text no longer inserts U+034F; the rule is harmless but the premise changed")
	}
	// Exhaustive sweep: every base (including precomposed ones that carry non-starters of
	// their own) followed by n copies of a mark, for n around the limit. The text is
	// accepted exactly when its NFD form has a run of at most MaxCombiningRun marks, and an
	// accepted text never gains a joiner.
	sweepBases := []string{"x", "\u00e9", "\u1e69", "\u01d6", "\u0f73", "\u1ebf", "\u1112\u1161", "\ud55c"}
	sweepMarks := []string{"\u0301", "\u0323", "\u0344", "\u0903", "\u20dd", "\u0f71"}
	for _, base := range sweepBases {
		for _, mark := range sweepMarks {
			for n := 0; n <= MaxCombiningRun+6; n++ {
				in := base + strings.Repeat(mark, n)
				out, err := NormalizeText(in, TextOpts{Max: 100})
				nfdRun, cur := 0, 0
				// The reference run is the one JavaScript sees: x/text's own NFD inserts joiners, so
				// drop them from the decomposition.
				ref := strings.ReplaceAll(norm.NFD.String(in), "\u034f", "")
				for _, r := range ref {
					if unicode.Is(unicode.M, r) {
						cur++
						if cur > nfdRun {
							nfdRun = cur
						}
					} else {
						cur = 0
					}
				}
				hangul := strings.ContainsAny(base, "\u1112\ud55c") // x/text also counts Hangul jamo: it may reject earlier
				switch want := nfdRun <= MaxCombiningRun; {
				case !want && err == nil:
					t.Fatalf("%+q (n=%d): accepted with NFD run %d", in, n, nfdRun)
				case want && err != nil && !hangul:
					t.Fatalf("%+q (n=%d): rejected (%v) with NFD run %d", in, n, err, nfdRun)
				}
				if err == nil && strings.Contains(out, "\u034f") {
					t.Fatalf("joiner in output %+q for %+q", out, in)
				}
			}
		}
	}
	rng := rand.New(rand.NewSource(13))
	marks := []rune("\u0301\u0308\u0344\u0f73\u0903\u20dd\u034f\u0300")
	bases := []rune("xa\u00e9\u1e69\u01d6\u1112\u200b\u0f73\u1ebf")
	for i := 0; i < 20000; i++ {
		var b strings.Builder
		for j := rng.Intn(6); j >= 0; j-- {
			b.WriteRune(bases[rng.Intn(len(bases))])
			for k := rng.Intn(36); k > 0; k-- {
				b.WriteRune(marks[rng.Intn(len(marks))])
			}
		}
		in := b.String()
		out, err := NormalizeText(in, TextOpts{Max: 400, Multiline: true})
		if err != nil {
			continue
		}
		if strings.Count(out, "\u034f") > strings.Count(in, "\u034f") {
			t.Fatalf("joiner inserted: %+q -> %+q", in, out)
		}
	}
}

func TestGrammarValidator(t *testing.T) {
	var zero Validator
	if got := BodyOf(zero.invalid("x", "m")).Field; got != "/payload/x" {
		t.Errorf("zero Validator field = %q", got)
	}
	if got := BodyOf(NewValidator().invalid("", "m")).Field; got != "/payload" {
		t.Errorf("root field = %q", got)
	}
	var nilv *Validator
	if got := BodyOf(nilv.invalid("x", "m")).Field; got != "/payload/x" {
		t.Errorf("nil Validator field = %q", got)
	}
	v := NewValidator().At("options").AtIndex(3)
	if got := BodyOf(v.invalid("text", "m")).Field; got != "/payload/options/3/text" {
		t.Errorf("nested field = %q", got)
	}
	if got := BodyOf(NewValidator().invalid("a/b~c", "m")).Field; got != "/payload/a~1b~0c" {
		t.Errorf("escaped field = %q", got)
	}
	if got := BodyOf(NewValidatorAt("/x").Fail("y", "m")).Field; got != "/x/y" {
		t.Errorf("custom root field = %q", got)
	}

	v = NewValidator()
	if s, err := v.Text("displayName", "  Zo\u00eb\u202e ", TextOpts{Max: 5}); err != nil || s != "Zo\u00eb" {
		t.Errorf("Text = %q, %v", s, err)
	}
	if _, err := v.Text("displayName", "toolong", TextOpts{Max: 5}); BodyOf(err).Field != "/payload/displayName" || CodeOf(err) != CodeProtocolInvalidPayload {
		t.Errorf("Text error = %+v", BodyOf(err))
	}
	if s, err := v.DisplayName("n", strings.Repeat("x", 64)); err != nil || len(s) != 64 {
		t.Errorf("DisplayName(64) = %q, %v", s, err)
	}
	for _, bad := range []string{"", "   ", strings.Repeat("x", 65), "a\xff", "\u200b"} {
		if _, err := v.DisplayName("n", bad); err == nil {
			t.Errorf("DisplayName(%q) accepted", bad)
		}
	}
	if s, err := v.DisplayName("n", "two\nlines"); err != nil || s != "twolines" {
		t.Errorf("DisplayName newline = %q, %v", s, err)
	}

	type errCase struct {
		name string
		err  error
		code ErrorCode
		ok   bool
	}
	cases := []errCase{
		{"OneOf ok", v.OneOf("k", "b", "a", "b"), "", true},
		{"OneOf bad", v.OneOf("k", "c", "a", "b"), CodeProtocolInvalidPayload, false},
		{"OneOf empty list", v.OneOf("k", ""), CodeProtocolInvalidPayload, false},
		{"Int ok low", v.Int("k", 0, 0, 5), "", true},
		{"Int ok high", v.Int("k", 5, 0, 5), "", true},
		{"Int below", v.Int("k", -1, 0, 5), CodeProtocolInvalidPayload, false},
		{"Int above", v.Int("k", 6, 0, 5), CodeProtocolInvalidPayload, false},
		{"Int extremes", v.Int("k", math.MinInt64, 0, math.MaxInt64), CodeProtocolInvalidPayload, false},
		{"Float ok", v.Float("k", 0.5, 0, 1), "", true},
		{"Float NaN", v.Float("k", math.NaN(), 0, 1), CodeProtocolInvalidPayload, false},
		{"Float +Inf", v.Float("k", math.Inf(1), 0, math.Inf(1)), CodeProtocolInvalidPayload, false},
		{"Float over", v.Float("k", 1.0000001, 0, 1), CodeProtocolInvalidPayload, false},
		{"Count ok", v.Count("k", 2, 2, 10), "", true},
		{"Count over", v.Count("k", 11, 2, 10), CodeProtocolInvalidPayload, false},
		{"Count under", v.Count("k", 1, 2, 10), CodeProtocolInvalidPayload, false},
		{"UUIDv7 ok", v.UUIDv7("k", envID1), "", true},
		{"UUIDv7 bad", v.UUIDv7("k", "x"), CodeProtocolInvalidPayload, false},
		{"RoomID ok", v.RoomID("k", "alpha"), "", true},
		{"RoomID reserved", v.RoomID("k", "Login"), CodeRoomInvalidID, false},
		{"RoomID breakout is not main", v.RoomID("k", "a~b1-0123456789ab"), CodeRoomInvalidID, false},
		{"AnyRoomID breakout", v.AnyRoomID("k", "a~b1-0123456789ab"), "", true},
		{"AnyRoomID bad", v.AnyRoomID("k", ".."), CodeRoomInvalidID, false},
		{"ObjectID ok", v.ObjectID("k", "o:1"), "", true},
		{"ObjectID bad", v.ObjectID("k", ""), CodeProtocolInvalidPayload, false},
		{"AnnotationID bad", v.AnnotationID("k", "a b"), CodeProtocolInvalidPayload, false},
		{"TransferID ok", v.TransferID("k", strings.Repeat("0", 32)), "", true},
		{"TransferID bad", v.TransferID("k", "zz"), CodeProtocolInvalidPayload, false},
		{"ClientUUID ok", v.ClientUUID("k", "123e4567-e89b-12d3-a456-426614174000"), "", true},
		{"ClientUUID bad", v.ClientUUID("k", "nope"), CodeProtocolInvalidPayload, false},
		{"HexColor ok", v.HexColor("k", "#a1b2c3"), "", true},
		{"HexColor bad", v.HexColor("k", "red"), CodeProtocolInvalidPayload, false},
		{"MediaURL ok", v.MediaURL("k", "https://example.com/a.mp4"), "", true},
		{"MediaURL bad", v.MediaURL("k", "http://127.0.0.1/a.mp4"), CodeProtocolInvalidPayload, false},
		{"Avatar empty ok", v.Avatar("k", ""), "", true},
		{"Avatar https ok", v.Avatar("k", "https://example.com/a.png"), "", true},
		{"Avatar svg bad", v.Avatar("k", "data:image/svg+xml;base64,PHN2Zy8+"), CodeProtocolInvalidPayload, false},
	}
	for _, c := range cases {
		if (c.err == nil) != c.ok {
			t.Errorf("%s: err = %v, want ok=%v", c.name, c.err, c.ok)
			continue
		}
		if c.err != nil {
			b := BodyOf(c.err)
			if b.Code != c.code || b.Field != "/payload/k" {
				t.Errorf("%s: body = %+v, want code %q field /payload/k", c.name, b, c.code)
			}
		}
	}
}

func tinyImage(mime string) string {
	var raw []byte
	switch mime {
	case "png":
		raw = append([]byte("\x89PNG\r\n\x1a\n"), make([]byte, 20)...)
	case "jpeg":
		raw = append([]byte{0xFF, 0xD8, 0xFF, 0xE0}, make([]byte, 20)...)
	case "webp":
		raw = append(append([]byte("RIFF\x10\x00\x00\x00WEBP"), "VP8 "...), make([]byte, 20)...)
	}
	return "data:image/" + mime + ";base64," + base64.StdEncoding.EncodeToString(raw)
}

func TestSafeURLImageSrc(t *testing.T) {
	pngBig := func(total int) string { // largest png data URL not exceeding total bytes
		prefix := "data:image/png;base64,"
		payload := (total - len(prefix)) / 4 * 4
		raw := append([]byte("\x89PNG\r\n\x1a\n"), make([]byte, payload/4*3-8)...)
		return prefix + base64.StdEncoding.EncodeToString(raw)
	}
	longPath := "https://example.com/" + strings.Repeat("a", URLMaxLen-len("https://example.com/"))

	valid := []string{
		"https://example.com/a.png",
		"https://example.com:8443/a.png?x=1&y=2#frag",
		"HTTPS://EXAMPLE.COM/a.png",
		"https://www.gravatar.com/avatar/00000000000000000000000000000000?d=identicon",
		"https://8.8.8.8/a.png",
		"https://[2606:4700:4700::1111]/a.png",
		longPath,
		tinyImage("png"), tinyImage("jpeg"), tinyImage("webp"),
		pngBig(AvatarMaxDataURLLen),
	}
	for _, s := range valid {
		if !IsSafeImageSrc(s) {
			t.Errorf("IsSafeImageSrc(%.80q) = false", s)
		}
	}
	if n := len(pngBig(AvatarMaxDataURLLen)); n > AvatarMaxDataURLLen || n < AvatarMaxDataURLLen-8 {
		t.Fatalf("test fixture has %d bytes", n)
	}

	svg := "data:image/svg+xml;base64," + base64.StdEncoding.EncodeToString([]byte(`<svg onload="alert(1)"/>`))
	invalid := map[string]string{
		"empty":                "",
		"http":                 "http://example.com/a.png",
		"javascript":           "javascript:alert(1)",
		"svg data":             svg,
		"svg utf8 data":        "data:image/svg+xml;utf8,<svg/>",
		"svg declared as png":  "data:image/png;base64," + base64.StdEncoding.EncodeToString([]byte(`<svg onload="alert(1)"/>`)),
		"html data":            "data:text/html;base64,PGgxPg==",
		"gif data":             "data:image/gif;base64,R0lGODlhAQABAAAAACw=",
		"uppercase mime":       strings.Replace(tinyImage("png"), "image/png", "image/PNG", 1),
		"no base64 marker":     "data:image/png,abcd",
		"png wrong magic":      "data:image/png;base64," + base64.StdEncoding.EncodeToString([]byte("not a png at all, really")),
		"jpeg with png magic":  "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString(append([]byte("\x89PNG\r\n\x1a\n"), 1, 2, 3)),
		"webp short":           "data:image/webp;base64," + base64.StdEncoding.EncodeToString([]byte("RIFF")),
		"bad base64":           "data:image/png;base64,!!!!",
		"empty payload":        "data:image/png;base64,",
		"data too big":         pngBig(AvatarMaxDataURLLen + 8),
		"whitespace in data":   "data:image/png;base64,iVBORw0K GgoAAAAA",
		"newline in data":      "data:image/png;base64,iVBORw0K\nGgoAAAAA",
		"data prefix only":     "data:",
		"file":                 "file:///etc/passwd",
		"ftp":                  "ftp://example.com/a.png",
		"relative":             "/a.png",
		"scheme relative":      "//example.com/a.png",
		"no host":              "https:///a.png",
		"empty host":           "https://",
		"userinfo":             "https://user:pw@example.com/a.png",
		"userinfo at":          "https://example.com@evil.com/a.png",
		"backslash":            "https://example.com\\@evil.com/a.png",
		"space":                "https://example.com/a b.png",
		"newline":              "https://example.com/a.png\n",
		"control":              "https://example.com/\x00",
		"non-ascii":            "https://example.com/caf\u00e9.png",
		"too long":             longPath + "a",
		"loopback v4":          "https://127.0.0.1/a.png",
		"loopback name":        "https://localhost/a.png",
		"loopback subdomain":   "https://foo.localhost/a.png",
		"loopback v6":          "https://[::1]/a.png",
		"mapped loopback":      "https://[::ffff:127.0.0.1]/a.png",
		"private v4":           "https://10.0.0.1/a.png",
		"private 192.168":      "https://192.168.1.1/a.png",
		"metadata":             "https://169.254.169.254/a.png",
		"decimal loopback":     "https://2130706433/a.png",
		"hex zero":             "https://0x/a.png",
		"short loopback":       "https://127.1/a.png",
		"site-local v6":        "https://[fec0::1]/a.png",
		"unique-local v6":      "https://[fd00::1]/a.png",
		"opaque":               "https:example.com",
		"unclosed ipv6":        "https://[::1/a.png",
		"leading space":        " https://example.com/a.png",
		"embedded data in url": "https://example.com/a.png data:image/png;base64,AAAA",
	}
	for name, s := range invalid {
		if IsSafeImageSrc(s) {
			t.Errorf("%s: IsSafeImageSrc(%.80q) = true", name, s)
		}
	}
}

func TestSafeURLMediaURL(t *testing.T) {
	valid := []string{
		"https://example.com/v.mp4",
		"http://example.com/v.mp4",
		"HTTP://Example.COM/v.mp4",
		"https://example.com:8080/v?x=1#t=3",
		"https://youtu.be/dQw4w9WgXcQ",
		"https://example.com./v.mp4",
		"https://10.example.com/v.mp4", // numeric first label only
		"https://8.8.8.8/v.mp4",
		"https://172.32.0.1/v.mp4",
		"https://172.15.255.255/v.mp4",
		"https://100.63.255.255/v.mp4",
		"https://100.128.0.1/v.mp4",
		"https://[2606:4700:4700::1111]/v.mp4",
		"https://xn--bcher-kva.example/v.mp4",
		"https://localhost.example.com/v.mp4",
		"https://notlocalhost/v.mp4",
	}
	for _, s := range valid {
		if !IsSafeMediaURL(s) {
			t.Errorf("IsSafeMediaURL(%q) = false", s)
		}
	}
	invalid := []string{
		"", "example.com/v.mp4", "//example.com/v.mp4", "/v.mp4",
		"ftp://example.com/v.mp4", "file:///etc/passwd", "javascript:alert(1)", "data:text/html,x", "ws://example.com/",
		"https:///v.mp4", "http://", "https://:80/", "http:example.com",
		"http://localhost/v.mp4", "http://LOCALHOST:3000/", "http://localhost./v.mp4", "http://foo.localhost/v.mp4",
		"http://a.b.localhost./v.mp4",
		"http://127.0.0.1/", "http://127.255.255.254/", "http://0.0.0.0/", "http://0.1.2.3/",
		"http://10.0.0.1/", "http://10.255.255.255/", "http://172.16.0.1/", "http://172.31.255.255/",
		"http://192.168.0.1/", "http://169.254.169.254/latest/meta-data", "http://100.64.0.1/", "http://100.127.255.255/",
		"http://192.0.0.8/", "http://192.0.2.1/", "http://198.18.0.1/", "http://203.0.113.9/", "http://224.0.0.1/",
		"http://240.0.0.1/", "http://255.255.255.255/",
		"http://[::1]/", "http://[::]/", "http://[::ffff:127.0.0.1]/", "http://[::ffff:7f00:1]/", "http://[::ffff:10.0.0.1]/",
		"http://[::ffff:169.254.169.254]/", "http://[::ffff:8.8.8.8]/", // every mapped address is refused, public-looking or not
		"http://0x/", "http://0X/", "http://0x.0x/", "http://0x.0x.0x.0x/", "http://0X.0X.0X.0X/", "http://0x0/", "http://0/", "http://00/",
		"http://example.com.0x/", "http://example.0X/", "http://1abc/", "http://a.1abc/", "http://[fec0::1]/", "http://[febf::1]/x", "http://[fec0::]/",
		"http://[::ffff:0:7f00:1]/", "http://[::ffff:0:0:0]/", "http://[2001:2::1]/", "http://[3fff::1]/", "http://[3fff:fff:ffff::1]/", "http://[5f00::1]/",
		"http://[fe80::1]/", "http://[fe80::1%25eth0]/", "http://[2606:4700::1111%25eth0]/",
		"http://[fc00::1]/", "http://[fd12:3456::1]/", "http://[ff02::1]/", "http://[64:ff9b::7f00:1]/",
		"http://[2002:7f00:1::]/", "http://[2001:db8::1]/", "http://[::127.0.0.1]/", "http://[::1.2.3.4]/",
		"http://2130706433/", "http://0x7f000001/", "http://0x7f.0.0.1/", "http://127.1/", "http://127.0.1/",
		"http://017700000001/", "http://0177.0.0.1/", "http://1.2.3/", "http://example.com.0x7f/", "http://08.8.8.8/",
		"http://user@example.com/", "http://user:pw@example.com/", "http://example.com@127.0.0.1/",
		"http://example.com\\@127.0.0.1/", "http://exa mple.com/", "http://example.com/a b", "http://example.com/\n",
		"http://example.com/caf\u00e9", "http://[::1", "http://::1/",
		"https://example.com/" + strings.Repeat("a", URLMaxLen),
	}
	for _, s := range invalid {
		if IsSafeMediaURL(s) {
			t.Errorf("IsSafeMediaURL(%.100q) = true", s)
		}
	}
}

func TestSafeURLNoPanic(t *testing.T) {
	rng := rand.New(rand.NewSource(9))
	parts := []string{"http", "https", "://", "[", "]", "::", ":", "1", "0x", "f", ".", "/", "@", "%", "25", "localhost", "\\", " ", "\x00", "\u00e9", "?", "#", "a", "255", "-", "~"}
	for i := 0; i < 50000; i++ {
		var b strings.Builder
		for j := rng.Intn(12); j >= 0; j-- {
			b.WriteString(parts[rng.Intn(len(parts))])
		}
		s := b.String()
		IsSafeMediaURL(s)
		IsSafeImageSrc(s)
	}
	IsSafeMediaURL(strings.Repeat("http://", 100000))
	IsSafeImageSrc("data:" + strings.Repeat("A", 10<<20))
}

func sealedFixture(ivBytes, ctBytes int) Sealed {
	return Sealed{
		Enc: SealedAlgorithm,
		IV:  base64.RawURLEncoding.EncodeToString(make([]byte, ivBytes)),
		CT:  base64.RawURLEncoding.EncodeToString(make([]byte, ctBytes)),
		KID: "a1b2c3d4",
	}
}

func TestEnvelopeSealedValidate(t *testing.T) {
	v := NewValidator()
	good := sealedFixture(12, 40)
	if err := v.Sealed("body", &good, 0); err != nil {
		t.Fatalf("valid sealed rejected: %v", err)
	}
	noKid := good
	noKid.KID = ""
	if err := v.Sealed("body", &noKid, 100); err != nil {
		t.Errorf("sealed without kid rejected: %v", err)
	}
	minimal := sealedFixture(12, SealedTagBytes)
	if err := v.Sealed("body", &minimal, 0); err != nil {
		t.Errorf("tag-only ciphertext rejected: %v", err)
	}

	mut := func(f func(s *Sealed)) *Sealed { s := good; f(&s); return &s }
	tests := []struct {
		name  string
		s     *Sealed
		maxCT int
		code  ErrorCode
		field string
	}{
		{"nil", nil, 0, CodeProtocolInvalidPayload, "/payload/body"},
		{"wrong cipher", mut(func(s *Sealed) { s.Enc = "A128GCM" }), 0, CodeProtocolInvalidPayload, "/payload/body/enc"},
		{"empty cipher", mut(func(s *Sealed) { s.Enc = "" }), 0, CodeProtocolInvalidPayload, "/payload/body/enc"},
		{"lowercase cipher", mut(func(s *Sealed) { s.Enc = "a256gcm" }), 0, CodeProtocolInvalidPayload, "/payload/body/enc"},
		{"iv 11 bytes", mut(func(s *Sealed) { s.IV = sealedFixture(11, 1).IV }), 0, CodeProtocolInvalidPayload, "/payload/body/iv"},
		{"iv 13 bytes", mut(func(s *Sealed) { s.IV = sealedFixture(13, 1).IV }), 0, CodeProtocolInvalidPayload, "/payload/body/iv"},
		{"iv empty", mut(func(s *Sealed) { s.IV = "" }), 0, CodeProtocolInvalidPayload, "/payload/body/iv"},
		{"iv padded", mut(func(s *Sealed) { s.IV = base64.URLEncoding.EncodeToString(make([]byte, 11)) }), 0, CodeProtocolInvalidPayload, "/payload/body/iv"},
		{"iv std alphabet", mut(func(s *Sealed) { s.IV = "++++++++++++++++" }), 0, CodeProtocolInvalidPayload, "/payload/body/iv"},
		{"ct non-canonical trailing bits", mut(func(s *Sealed) { s.CT = "AAAAAAAAAAAAAAAAAAAAAB" }), 0, CodeProtocolInvalidPayload, "/payload/body/ct"},
		{"ct shorter than tag", mut(func(s *Sealed) { s.CT = sealedFixture(12, 15).CT }), 0, CodeProtocolInvalidPayload, "/payload/body/ct"},
		{"ct empty", mut(func(s *Sealed) { s.CT = "" }), 0, CodeProtocolInvalidPayload, "/payload/body/ct"},
		{"ct bad alphabet", mut(func(s *Sealed) { s.CT = strings.Repeat("*", 40) }), 0, CodeProtocolInvalidPayload, "/payload/body/ct"},
		{"ct over type limit", mut(func(s *Sealed) { s.CT = sealedFixture(12, 100).CT }), 50, CodeProtocolTooLarge, "/payload/body/ct"},
		{"ct over global cap", mut(func(s *Sealed) { s.CT = strings.Repeat("A", MaxSealedCTChars+1) }), 0, CodeProtocolTooLarge, "/payload/body/ct"},
		{"kid too short", mut(func(s *Sealed) { s.KID = "a1b2c3d" }), 0, CodeProtocolInvalidPayload, "/payload/body/kid"},
		{"kid too long", mut(func(s *Sealed) { s.KID = "a1b2c3d4e" }), 0, CodeProtocolInvalidPayload, "/payload/body/kid"},
		{"kid uppercase", mut(func(s *Sealed) { s.KID = "A1B2C3D4" }), 0, CodeProtocolInvalidPayload, "/payload/body/kid"},
		{"kid not hex", mut(func(s *Sealed) { s.KID = "zzzzzzzz" }), 0, CodeProtocolInvalidPayload, "/payload/body/kid"},
	}
	for _, tc := range tests {
		err := v.Sealed("body", tc.s, tc.maxCT)
		if err == nil {
			t.Errorf("%s: accepted", tc.name)
			continue
		}
		if b := BodyOf(err); b.Code != tc.code || b.Field != tc.field {
			t.Errorf("%s: code=%q field=%q, want %q %q", tc.name, b.Code, b.Field, tc.code, tc.field)
		}
	}
}

func TestEnvelopeSealable(t *testing.T) {
	enc := func(s Sealed) json.RawMessage { b, _ := json.Marshal(s); return b }
	good := sealedFixture(12, 40)

	t.Run("sealed returns the decoded wrapper", func(t *testing.T) {
		plain := "untouched"
		sealed, err := DecodeSealable(enc(good), &plain)
		if err != nil || sealed == nil || *sealed != good || plain != "untouched" {
			t.Errorf("sealed=%+v err=%v plain=%q", sealed, err, plain)
		}
		if !IsSealed(enc(good)) {
			t.Error("IsSealed = false")
		}
		s, err := DecodeSealed(enc(good))
		if err != nil || s != good {
			t.Errorf("DecodeSealed = %+v, %v", s, err)
		}
	})
	t.Run("sealed without kid, nil plain, surrounding JSON space", func(t *testing.T) {
		noKid := good
		noKid.KID = ""
		raw := append(append([]byte(" \n"), enc(noKid)...), ' ')
		if sealed, err := DecodeSealable(raw, nil); err != nil || sealed == nil || *sealed != noKid {
			t.Errorf("sealed=%+v err=%v", sealed, err)
		}
	})
	t.Run("sealed with reordered keys and escaped key spelling", func(t *testing.T) {
		raw := `{"ct":"` + good.CT + `","\u0065nc":"A256GCM","iv":"` + good.IV + `"}`
		if sealed, err := DecodeSealable(json.RawMessage(raw), nil); err != nil || sealed == nil || sealed.CT != good.CT {
			t.Errorf("sealed=%+v err=%v", sealed, err)
		}
	})
	t.Run("plain string", func(t *testing.T) {
		var plain string
		sealed, err := DecodeSealable(json.RawMessage(`"hello"`), &plain)
		if sealed != nil || err != nil || plain != "hello" {
			t.Errorf("sealed=%v err=%v plain=%q", sealed, err, plain)
		}
		if IsSealed(json.RawMessage(`"hello"`)) {
			t.Error("string reported as sealed")
		}
	})
	t.Run("plain object", func(t *testing.T) {
		var plain struct{ A, B int }
		sealed, err := DecodeSealable(json.RawMessage(`{"A":1,"B":2,"extra":true}`), &plain)
		if sealed != nil || err != nil || plain.A != 1 || plain.B != 2 {
			t.Errorf("sealed=%v err=%v plain=%+v", sealed, err, plain)
		}
	})
	t.Run("keys that merely look similar are plaintext", func(t *testing.T) {
		for _, raw := range []string{`{"ENC":"A256GCM","iv":"x"}`, `{"Enc":"A256GCM"}`, `{"enc2":"A256GCM"}`, `{"a":{"enc":"A256GCM"}}`, `[{"enc":"A256GCM"}]`} {
			var plain any
			if sealed, err := DecodeSealable(json.RawMessage(raw), &plain); sealed != nil || err != nil {
				t.Errorf("%s: sealed=%v err=%v", raw, sealed, err)
			}
			if IsSealed(json.RawMessage(raw)) {
				t.Errorf("%s: IsSealed", raw)
			}
		}
	})
	t.Run("foreign cipher is not plaintext", func(t *testing.T) {
		for _, raw := range []string{`{"enc":"A128GCM","iv":"x","ct":"y"}`, `{"enc":null}`, `{"enc":5}`, `{"enc":""}`, `{"enc":["A256GCM"]}`} {
			var plain map[string]any
			sealed, err := DecodeSealable(json.RawMessage(raw), &plain)
			if sealed != nil || CodeOf(err) != CodeProtocolInvalidPayload {
				t.Errorf("%s: sealed=%v err=%v", raw, sealed, err)
			}
			if IsSealed(json.RawMessage(raw)) {
				t.Errorf("%s: IsSealed", raw)
			}
		}
	})
	t.Run("strict decoding rejects case variants, extras and duplicates", func(t *testing.T) {
		iv, ct := good.IV, good.CT
		for name, raw := range map[string]string{
			"upper-case iv/ct": `{"enc":"A256GCM","IV":"` + iv + `","Ct":"` + ct + `"}`,
			"mixed case iv":    `{"enc":"A256GCM","Iv":"` + iv + `","ct":"` + ct + `"}`,
			"extra field":      `{"enc":"A256GCM","iv":"` + iv + `","ct":"` + ct + `","junk":{"a":[[[[1]]]]}}`,
			"extra null":       `{"enc":"A256GCM","iv":"` + iv + `","ct":"` + ct + `","x":null}`,
			"extra aad":        `{"enc":"A256GCM","iv":"` + iv + `","ct":"` + ct + `","aad":"x"}`,
			"duplicate enc":    `{"enc":"A256GCM","enc":"A256GCM","iv":"` + iv + `","ct":"` + ct + `"}`,
			"duplicate iv":     `{"enc":"A256GCM","iv":"` + iv + `","iv":"` + iv + `","ct":"` + ct + `"}`,
			"duplicate ct":     `{"enc":"A256GCM","iv":"` + iv + `","ct":"` + ct + `","ct":"` + ct + `"}`,
			"duplicate kid":    `{"enc":"A256GCM","iv":"` + iv + `","ct":"` + ct + `","kid":"a1b2c3d4","kid":"a1b2c3d4"}`,
			"missing iv":       `{"enc":"A256GCM","ct":"` + ct + `"}`,
			"missing ct":       `{"enc":"A256GCM","iv":"` + iv + `"}`,
			"iv number":        `{"enc":"A256GCM","iv":1,"ct":"` + ct + `"}`,
			"ct null":          `{"enc":"A256GCM","iv":"` + iv + `","ct":null}`,
			"kid number":       `{"enc":"A256GCM","iv":"` + iv + `","ct":"` + ct + `","kid":7}`,
			"kid null":         `{"enc":"A256GCM","iv":"` + iv + `","ct":"` + ct + `","kid":null}`,
		} {
			sealed, err := DecodeSealable(json.RawMessage(raw), nil)
			if sealed != nil || CodeOf(err) != CodeProtocolInvalidPayload {
				t.Errorf("%s: sealed=%v err=%v", name, sealed, err)
			}
			if _, err := DecodeSealed(json.RawMessage(raw)); err == nil {
				t.Errorf("%s: DecodeSealed accepted", name)
			}
		}
	})
	t.Run("sealed but malformed shape", func(t *testing.T) {
		bad := good
		bad.IV = "short"
		sealed, err := DecodeSealable(enc(bad), nil)
		if sealed != nil || CodeOf(err) != CodeProtocolInvalidPayload {
			t.Errorf("sealed=%v err=%v", sealed, err)
		}
	})
	t.Run("wrong plaintext shape", func(t *testing.T) {
		var plain struct{ A int }
		sealed, err := DecodeSealable(json.RawMessage(`{"A":"nope"}`), &plain)
		if sealed != nil || CodeOf(err) != CodeProtocolInvalidPayload {
			t.Errorf("sealed=%v err=%v", sealed, err)
		}
	})
	t.Run("hostile raw", func(t *testing.T) {
		for _, raw := range []string{``, ` `, `{`, `{"enc":`, `}`, `nul`, "\xff", `{"enc":"A256GCM"`, strings.Repeat("[", 5000), `[1,2`, "\u00a0{}"} {
			sealed, err := DecodeSealable(json.RawMessage(raw), nil)
			if sealed != nil || CodeOf(err) != CodeProtocolInvalidPayload {
				t.Errorf("%q: sealed=%v err=%v", raw, sealed, err)
			}
			if IsSealed(json.RawMessage(raw)) {
				t.Errorf("%q: IsSealed", raw)
			}
		}
		if _, err := DecodeSealed(json.RawMessage(`"str"`)); err == nil {
			t.Error("DecodeSealed(string) accepted")
		}
		if _, err := DecodeSealed(nil); err == nil {
			t.Error("DecodeSealed(nil) accepted")
		}
	})
}
