package auth

import (
	"bytes"
	"go/parser"
	"go/token"
	"log/slog"
	"math/rand"
	"regexp"
	"strconv"
	"strings"
	"testing"
)

// principalGlobOracle is an independent implementation of MatchRoomGlob: the
// pattern is turned into an anchored regexp where only '*' is a wildcard.
func principalGlobOracle(pattern, id string) bool {
	parts := strings.Split(pattern, "*")
	for i, s := range parts {
		parts[i] = regexp.QuoteMeta(s)
	}
	return regexp.MustCompile(`(?s)^` + strings.Join(parts, `.*`) + `$`).MatchString(id)
}

func TestPrincipalMatchRoomGlob(t *testing.T) {
	tests := []struct {
		pattern, id string
		want        bool
	}{
		{"*", "demo", true},
		{"*", "", true},
		{"demo", "demo", true},
		{"demo", "demo2", false},
		{"demo", "Demo", false}, // case-sensitive
		{"ops-*", "ops-1", true},
		{"ops-*", "ops-", true},
		{"ops-*", "ops", false},
		{"ops-*", "OPS-1", false},
		{"ops-*", "xops-1", false},
		{"*-demo", "team-demo", true},
		{"*-demo", "team-demo-2", false},
		{"a*b*c", "abc", true},
		{"a*b*c", "aXXbYYc", true},
		{"a*b*c", "aXXbYY", false},
		{"a*b*c", "acb", false},
		{"**", "anything", true},
		{"a**b", "ab", true},
		{"*a", "ba", true},
		{"*a", "ab", false},
		{"", "", true},
		{"", "x", false},
		{"x", "", false},
		// Regex and shell metacharacters are literals.
		{".*", "demo", false},
		{".*", ".anything", true}, // a literal '.' followed by the wildcard
		{"a.c", "abc", false},
		{"a.c", "a.c", true},
		{"a?c", "abc", false},
		{"a?c", "a?c", true},
		{"[abc]", "a", false},
		{"[a-z]*", "abc", false},
		{"(a|b)", "a", false},
		{"a+", "aa", false},
		{`a\*`, "a*", false},
		{`a\*`, `a\x`, true}, // backslash is literal, the '*' still a wildcard
		{"^demo$", "demo", false},
		{"demo|other", "other", false},
	}
	for _, tt := range tests {
		t.Run(strconv.Quote(tt.pattern)+"/"+strconv.Quote(tt.id), func(t *testing.T) {
			if got := MatchRoomGlob(tt.pattern, tt.id); got != tt.want {
				t.Errorf("MatchRoomGlob(%q, %q) = %v, want %v", tt.pattern, tt.id, got, tt.want)
			}
			if got := principalGlobOracle(tt.pattern, tt.id); got != tt.want {
				t.Errorf("oracle disagrees with the table for (%q, %q): %v", tt.pattern, tt.id, got)
			}
		})
	}
}

func TestPrincipalMatchRoomGlobAgainstOracle(t *testing.T) {
	rng := rand.New(rand.NewSource(8))
	alphabet := []byte("ab*.-_?[]\\")
	gen := func(max int) string {
		b := make([]byte, rng.Intn(max))
		for i := range b {
			b[i] = alphabet[rng.Intn(len(alphabet))]
		}
		return string(b)
	}
	for range 20000 {
		pattern, id := gen(8), gen(10)
		if got, want := MatchRoomGlob(pattern, id), principalGlobOracle(pattern, id); got != want {
			t.Fatalf("MatchRoomGlob(%q, %q) = %v, oracle %v", pattern, id, got, want)
		}
	}
}

func FuzzPrincipalMatchRoomGlob(f *testing.F) {
	for _, s := range [][2]string{{"*", "a"}, {"a*b", "aXb"}, {"", ""}, {".*", "x"}, {"a**b*", "abb"}} {
		f.Add(s[0], s[1])
	}
	f.Fuzz(func(t *testing.T, pattern, id string) {
		// The oracle works on runes and the matcher on bytes: they agree on
		// ASCII, which is all a room id can hold.
		if len(pattern) > 64 || len(id) > 64 || !isASCII(pattern) || !isASCII(id) {
			t.Skip()
		}
		if got, want := MatchRoomGlob(pattern, id), principalGlobOracle(pattern, id); got != want {
			t.Fatalf("MatchRoomGlob(%q, %q) = %v, oracle %v", pattern, id, got, want)
		}
	})
}

func isASCII(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] > 0x7f {
			return false
		}
	}
	return true
}

// TestPrincipalMatchRoomGlobIsLinearEnough guards against exponential backtracking.
func TestPrincipalMatchRoomGlobIsLinearEnough(t *testing.T) {
	id := strings.Repeat("a", 128)
	if MatchRoomGlob("*a*a*a*a*a*a*a*a*a*a*b", id) {
		t.Fatal("must not match")
	}
	if !MatchRoomGlob("*a*a*a*a*a*a*a*a*a*a*", id) {
		t.Fatal("must match")
	}
}

func TestPrincipalAllowsRoom(t *testing.T) {
	const breakout = "ops-1~b2-0123456789ab"
	tests := []struct {
		name  string
		rooms []string
		id    string
		want  bool
	}{
		{"nil rooms deny everything", nil, "demo", false},
		{"empty rooms deny everything", []string{}, "demo", false},
		{"star allows any valid room", []string{"*"}, "demo", true},
		{"exact", []string{"demo"}, "demo", true},
		{"exact miss", []string{"demo"}, "demo2", false},
		{"prefix glob", []string{"ops-*"}, "ops-42", true},
		{"prefix glob miss", []string{"ops-*"}, "dev-42", false},
		{"any of several", []string{"dev-*", "ops-*"}, "ops-1", true},
		{"case-sensitive", []string{"ops-*"}, "OPS-1", false},
		{"case-sensitive both ways", []string{"Ops-*"}, "ops-1", false},
		{"regex is not interpreted", []string{".*"}, "demo", false},
		{"regex anchors are literal", []string{"^demo$"}, "demo", false},
		{"empty pattern matches nothing", []string{""}, "demo", false},
		{"empty id refused even with star", []string{"*"}, "", false},
		{"reserved id refused even with star", []string{"*"}, "api", false},
		{"reserved id refused, case-insensitive", []string{"*"}, "Login", false},
		{"double dot refused", []string{"*"}, "a..b", false},
		{"path separator refused", []string{"*"}, "a/b", false},
		{"traversal refused", []string{"*"}, "../etc", false},
		{"too long refused", []string{"*"}, strings.Repeat("a", 65), false},
		{"max length accepted", []string{"*"}, strings.Repeat("a", 64), true},
		{"newline refused", []string{"*"}, "demo\n", false},
		{"unicode refused", []string{"*"}, "démo", false},
		{"breakout id with star", []string{"*"}, breakout, true},
		{"breakout id with prefix", []string{"ops-1*"}, breakout, true},
		{"breakout id inherits an exact main match", []string{"ops-1"}, breakout, true},
		{"breakout id ignores a pattern matching only its suffix", []string{"*b"}, breakout, false},
		{"breakout id of a main room that is not allowed", []string{"ops-2"}, breakout, false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			p := Principal{Subject: "host:alice", Source: SourceHostUser, Rooms: tt.rooms}
			if got := p.AllowsRoom(tt.id); got != tt.want {
				t.Errorf("AllowsRoom(%q) with Rooms=%q = %v, want %v", tt.id, tt.rooms, got, tt.want)
			}
		})
	}
}

func TestPrincipalZeroValueIsAnonymousAndClosed(t *testing.T) {
	var p Principal
	if !p.IsAnonymous() {
		t.Error("zero Principal must be anonymous")
	}
	if p.AllowsRoom("demo") {
		t.Error("zero Principal must not allow any room")
	}
}

func TestPrincipalIsAnonymous(t *testing.T) {
	tests := []struct {
		name string
		p    Principal
		want bool
	}{
		{"zero", Principal{}, true},
		{"explicit anonymous", Principal{Source: SourceAnonymous}, true},
		{"host user", Principal{Subject: "host:alice", Source: SourceHostUser}, false},
		{"oidc", Principal{Subject: "oidc:https://i|1", Source: SourceOIDC}, false},
		{"service token has no subject but is not anonymous", Principal{Source: SourceServiceToken}, false},
		{"subject without source", Principal{Subject: "jwt:x"}, false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := tt.p.IsAnonymous(); got != tt.want {
				t.Errorf("IsAnonymous = %v, want %v", got, tt.want)
			}
		})
	}
}

func TestPrincipalSourceValid(t *testing.T) {
	for _, s := range []PrincipalSource{SourceAnonymous, SourceHostUser, SourcePeerJWT, SourceOIDC, SourceServiceToken} {
		if !s.Valid() {
			t.Errorf("%q must be valid", s)
		}
	}
	for _, s := range []PrincipalSource{"", "host", "OIDC"} {
		if s.Valid() {
			t.Errorf("%q must be invalid", s)
		}
	}
}

func TestPrincipalCloneIsIndependent(t *testing.T) {
	orig := Principal{Subject: "host:a", Rooms: []string{"a-*", "b"}}
	c := orig.Clone()
	c.Rooms[0] = "*"
	if orig.Rooms[0] != "a-*" {
		t.Fatal("Clone shares the Rooms backing array")
	}
	if !orig.AllowsRoom("a-1") || orig.AllowsRoom("zzz") {
		t.Error("original policy changed")
	}
	if got := (Principal{}).Clone(); got.Rooms != nil || got.CreateRooms != nil {
		t.Error("clone of nil Rooms/CreateRooms must stay nil")
	}
}

func TestPrincipalCloneCopiesCreateRooms(t *testing.T) {
	orig := Principal{Source: SourceOIDC, CreateRooms: []string{"board-1", "ops-2"}}
	c := orig.Clone()
	c.CreateRooms[0] = "other"
	if orig.CreateRooms[0] != "board-1" {
		t.Fatal("Clone shares the CreateRooms backing array")
	}
}

func TestPrincipalLogValueOmitsPersonalData(t *testing.T) {
	p := Principal{Subject: "oidc:https://idp|42", Name: "Alice Example", Email: "alice@example.org", Source: SourceOIDC, Rooms: []string{"*"}, CreateRooms: []string{"secret-board-room"}}
	var buf bytes.Buffer
	slog.New(slog.NewJSONHandler(&buf, nil)).Info("joined", "principal", p)
	out := buf.String()
	for _, leak := range []string{"Alice Example", "alice@example.org", "secret-board-room"} {
		if strings.Contains(out, leak) {
			t.Errorf("log line leaks %q: %s", leak, out)
		}
	}
	for _, want := range []string{"oidc:https://idp|42", `"source":"oidc"`} {
		if !strings.Contains(out, want) {
			t.Errorf("log line misses %q: %s", want, out)
		}
	}
}

// TestPrincipalFileHasNoIODependencies pins the constraint that lets the room
// domain import auth for Principal: principal.go imports only log/slog, slices
// and internal/protocol.
func TestPrincipalFileHasNoIODependencies(t *testing.T) {
	allowed := map[string]bool{
		"log/slog": true, "slices": true,
		"github.com/E2BRAdvisory/aedes/backend/internal/protocol": true,
	}
	f, err := parser.ParseFile(token.NewFileSet(), "principal.go", nil, parser.ImportsOnly)
	if err != nil {
		t.Fatal(err)
	}
	for _, imp := range f.Imports {
		path, err := strconv.Unquote(imp.Path.Value)
		if err != nil {
			t.Fatal(err)
		}
		if !allowed[path] {
			t.Errorf("principal.go imports %q: room must be able to import it without I/O", path)
		}
	}
}
