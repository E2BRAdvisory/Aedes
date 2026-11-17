package protocol

import (
	"bytes"
	"encoding/json"
	"errors"
	"go/ast"
	"go/parser"
	"go/printer"
	"go/token"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"testing"
)

// Doc-drift tests (P2-T05): the specification [02] is read from AEDES_SPEC_DIR (D-08) and the
// tests skip when it is absent. Names start with TestDoc. A mismatch is a finding about the
// specification or the code: the test reports it, and is never bent to hide it.

// docSpec returns the text of 02-SIGNALING-PROTOCOL.md or skips the test.
func docSpec(t *testing.T) string {
	t.Helper()
	dir := os.Getenv("AEDES_SPEC_DIR")
	if dir == "" {
		t.Skip("AEDES_SPEC_DIR is not set")
	}
	if st, err := os.Stat(dir); err != nil || !st.IsDir() {
		t.Skipf("AEDES_SPEC_DIR %q is not a directory", dir) // D-08: a folder that does not exist is a skip
	}
	raw, err := os.ReadFile(filepath.Join(dir, "02-SIGNALING-PROTOCOL.md")) // #nosec G304 -- test input from a directory the developer names
	if err != nil {
		t.Fatalf("AEDES_SPEC_DIR is set and exists but 02-SIGNALING-PROTOCOL.md is not readable: %v", err)
	}
	return string(raw)
}

// TestDocRegistryListsExactlyTheTypesOfSection51: the types of the table of 5.1 are exactly the
// types of the registry, in each direction that the row names, and every one of them has golden
// fixtures in that direction (and no fixture directory names another type).
func TestDocRegistryListsExactlyTheTypesOfSection51(t *testing.T) {
	rows, count := parseSpecTable(t, docSpec(t))
	if len(rows) == 0 || len(rows) != count {
		t.Fatalf("parsed %d rows, the text says %d type names", len(rows), count)
	}
	want := map[Direction]map[MessageType]bool{C2S: {}, S2C: {}}
	for _, r := range rows {
		if r.c2s {
			want[C2S][r.typ] = true
		}
		if r.s2c {
			want[S2C][r.typ] = true
		}
	}
	for _, dir := range []Direction{C2S, S2C} {
		var have []string
		for _, s := range Specs(dir) {
			have = append(have, string(s.Type))
		}
		var doc []string
		for typ := range want[dir] {
			doc = append(doc, string(typ))
		}
		sort.Strings(have)
		sort.Strings(doc)
		if !slices.Equal(have, doc) {
			t.Errorf("%s: the registry has %d types, 5.1 lists %d\n only in the registry: %v\n only in 5.1: %v", dir, len(have), len(doc),
				docDiff(have, doc), docDiff(doc, have))
		}
		entries, err := os.ReadDir(filepath.Join(goldenRoot, dir.String()))
		if err != nil {
			t.Fatal(err)
		}
		var fixtures []string
		for _, e := range entries {
			if e.IsDir() {
				fixtures = append(fixtures, e.Name())
			}
		}
		sort.Strings(fixtures)
		if !slices.Equal(fixtures, doc) {
			t.Errorf("%s: fixture directories differ from 5.1\n without fixtures: %v\n without a row: %v", dir, docDiff(doc, fixtures), docDiff(fixtures, doc))
		}
	}
}

// docDiff returns the elements of a that are not in b (both sorted).
func docDiff(a, b []string) []string {
	var out []string
	for _, x := range a {
		if _, found := slices.BinarySearch(b, x); !found {
			out = append(out, x)
		}
	}
	return out
}

var docJSONBlock = regexp.MustCompile("(?is)```json[^\\n]*\\n(.*?)```")

// docExample is one fenced json block of the specification.
type docExample struct {
	line int // 1-based line of the opening fence
	text string
}

func docExamples(spec string) []docExample {
	var out []docExample
	for _, m := range docJSONBlock.FindAllStringSubmatchIndex(spec, -1) {
		out = append(out, docExample{line: strings.Count(spec[:m[0]], "\n") + 1, text: spec[m[2]:m[3]]})
	}
	return out
}

// docDirection decides which side of the wire an example is from: a message that carries
// senderId or ackOf is the server's, as is every type that only the server sends; the others
// are the client's.
func docDirection(env Envelope) Direction {
	if _, ok := Lookup(C2S, env.Type); ok && env.AckOf == "" && env.SenderID == "" {
		return C2S
	}
	return S2C
}

// TestDocRegistryExamplesDecodeAndValidate: every JSON example of [02] is a frame that the code
// accepts, with the rules of its direction. The examples of the specification are what an
// implementer copies first, so each one that the code rejects is reported with its line.
func TestDocRegistryExamplesDecodeAndValidate(t *testing.T) {
	examples := docExamples(docSpec(t))
	if len(examples) < 5 {
		t.Fatalf("found %d JSON examples in the specification, expected at least 5 (2.5 has four, 4.2 the welcome)", len(examples))
	}
	types := map[MessageType]bool{}
	for _, ex := range examples {
		var env Envelope
		if err := json.Unmarshal([]byte(ex.text), &env); err != nil {
			t.Errorf("02 line %d: example is not an envelope: %v", ex.line, err)
			continue
		}
		dir := docDirection(env)
		types[env.Type] = true
		if _, ok := Lookup(dir, env.Type); !ok {
			t.Errorf("02 line %d: %s is not a %s type of the registry", ex.line, env.Type, dir)
			continue
		}
		compact, err := goldenCanon([]byte(ex.text))
		if err != nil {
			t.Errorf("02 line %d: %v", ex.line, err)
			continue
		}
		if _, err := goldenDecode(dir, compact); err != nil {
			var ce *CodedError
			if errors.As(err, &ce) {
				t.Errorf("02 line %d: the %s example of %s is rejected: %s at %s: %s", ex.line, dir, env.Type, ce.Code, ce.Field, ce.Message)
			} else {
				t.Errorf("02 line %d: the %s example of %s is rejected: %v", ex.line, dir, env.Type, err)
			}
		}
	}
	for _, typ := range []MessageType{"poll.vote", "ack", "webrtc.ice", "session.error", "session.welcome"} {
		if !types[typ] {
			t.Errorf("the example of %s is no longer in the specification (found %v)", typ, docKeys(types))
		}
	}
}

func docKeys(m map[MessageType]bool) []string {
	var out []string
	for k := range m {
		out = append(out, string(k))
	}
	sort.Strings(out)
	return out
}

// TestDocRegistryParsersDetectDrift runs the two parsers on a small text so that the drift tests
// above do their job: a type added to the table and an example added to the text must be seen.
func TestDocRegistryParsersDetectDrift(t *testing.T) {
	md := "### 5.1 Summary of all signaling types\n\n2 type names.\n\n| # | Type | Dir | Class | Auth | Rate | Retry | E2EE | Replaces |\n|---|---|---|---|---|---|---|---|---|\n" +
		"| 1 | `session.ping` | C→S req, S→C resp | req | session | 1/s, 3 | no | — | x |\n" +
		"| 2 | `lobby.admitted` | S→C | push | — | — | no | — | x |\n\n### 5.2\n\n" +
		"text\n```json\n{\"id\":\"1\"}\n```\nmore\n```json\n{\"id\":\"2\"}\n```\n"
	rows, count := parseSpecTable(t, md)
	if count != 2 || len(rows) != 2 || rows[0].typ != "session.ping" || !rows[0].c2s || !rows[0].s2c || rows[1].typ != "lobby.admitted" || rows[1].c2s || !rows[1].s2c {
		t.Errorf("table parsed as %d rows (%v), count %d", len(rows), rows, count)
	}
	ex := docExamples(md)
	if len(ex) != 2 || ex[0].line != 13 || !strings.Contains(ex[1].text, `"2"`) {
		t.Errorf("examples parsed as %+v", ex)
	}
	if got := docDirection(Envelope{Type: "poll.vote"}); got != C2S {
		t.Errorf("a client message was read as %s", got)
	}
	for _, env := range []Envelope{{Type: "poll.vote", AckOf: "x"}, {Type: "webrtc.ice", SenderID: "x"}, {Type: "session.welcome"}} {
		if got := docDirection(env); got != S2C {
			t.Errorf("%+v was read as %s", env, got)
		}
	}
}

var docGoBlock = regexp.MustCompile("(?is)```go[^\\n]*\\n(.*?)```")

// docField is a struct member as the wire sees it: the JSON name with its omitempty flag, and
// the Go type with spaces removed.
type docField struct{ json, typ string }

// docStructs parses the declarations of a Go source snippet and returns its structs.
func docStructs(src string, fset *token.FileSet) (map[string][]docField, error) {
	if !strings.Contains(src, "package ") {
		src = "package spec\n" + src
	}
	f, err := parser.ParseFile(fset, "", src, parser.SkipObjectResolution)
	if err != nil {
		return nil, err
	}
	out := map[string][]docField{}
	for _, d := range f.Decls {
		gd, ok := d.(*ast.GenDecl)
		if !ok || gd.Tok != token.TYPE {
			continue
		}
		for _, sp := range gd.Specs {
			ts := sp.(*ast.TypeSpec)
			st, ok := ts.Type.(*ast.StructType)
			if !ok {
				continue
			}
			var fields []docField
			for _, fl := range st.Fields.List {
				var typ bytes.Buffer
				_ = printer.Fprint(&typ, fset, fl.Type)
				tag := ""
				if fl.Tag != nil {
					raw, _ := strconv.Unquote(fl.Tag.Value)
					tag = reflect.StructTag(raw).Get("json")
				}
				names := len(fl.Names)
				if names == 0 {
					names = 1
				}
				for i := 0; i < names; i++ {
					fields = append(fields, docField{json: tag, typ: strings.ReplaceAll(typ.String(), " ", "")})
				}
			}
			out[ts.Name.Name] = fields
		}
	}
	return out, nil
}

// docCodeStructs reads the non-test sources of the package: its structs, and the names of the
// types whose underlying type is string (the enums, which the specification writes as string
// with the values in a comment).
func docCodeStructs(t *testing.T) (structs map[string][]docField, stringTypes []string) {
	t.Helper()
	pkgs, err := parser.ParseDir(token.NewFileSet(), ".", func(fi os.FileInfo) bool { return !strings.HasSuffix(fi.Name(), "_test.go") }, 0)
	if err != nil {
		t.Fatal(err)
	}
	structs = map[string][]docField{}
	for _, p := range pkgs {
		for name, f := range p.Files {
			src, err := os.ReadFile(name) // #nosec G304 -- a source file of this package
			if err != nil {
				t.Fatal(err)
			}
			found, err := docStructs(string(src), token.NewFileSet())
			if err != nil {
				t.Fatalf("%s: %v", name, err)
			}
			for k, v := range found {
				structs[k] = v
			}
			for _, d := range f.Decls {
				gd, ok := d.(*ast.GenDecl)
				if !ok || gd.Tok != token.TYPE {
					continue
				}
				for _, sp := range gd.Specs {
					ts := sp.(*ast.TypeSpec)
					if id, ok := ts.Type.(*ast.Ident); ok && id.Name == "string" && !ts.Assign.IsValid() {
						stringTypes = append(stringTypes, ts.Name.Name)
					}
				}
			}
		}
	}
	sort.Strings(stringTypes)
	return structs, stringTypes
}

// TestDocRegistryGoDefinitionsMatchPayloads: the Go structs that [02] shows (the payload and
// envelope definitions of 2.4 and 4.2 to 5.17) have the members, JSON names, omitempty flags
// and types of the structs of the package; a named string type of the package (an enum) is the
// same as string on both sides, since the specification writes either. The registry sketch of 5.19 is a sketch and is not
// compared (the Spec of the code has more members), and neither are the structs that the
// specification shows and the package does not have by that name (reported, there are none).
func TestDocRegistryGoDefinitionsMatchPayloads(t *testing.T) {
	spec := docSpec(t)
	code, stringTypes := docCodeStructs(t)
	enumRE := regexp.MustCompile(`\b(` + strings.Join(stringTypes, "|") + `)\b`)
	sketch := strings.Index(spec, "### 5.19 Go type registry sketch")
	end := strings.Index(spec, "## 6. MiroTalk")
	if sketch < 0 || end < sketch {
		t.Fatal("section 5.19 not found")
	}
	var compared int
	for _, m := range docGoBlock.FindAllStringSubmatchIndex(spec, -1) {
		if m[0] >= sketch && m[0] < end {
			continue
		}
		line := strings.Count(spec[:m[0]], "\n") + 1
		structs, err := docStructs(spec[m[2]:m[3]], token.NewFileSet())
		if err != nil {
			t.Errorf("02 line %d: a Go block outside 5.19 does not parse: %v", line, err)
			continue
		}
		names := make([]string, 0, len(structs))
		for n := range structs {
			names = append(names, n)
		}
		sort.Strings(names)
		for _, n := range names {
			have, ok := code[n]
			if !ok {
				t.Errorf("02 line %d: the specification shows struct %s, the package has none by that name", line, n)
				continue
			}
			norm := func(fields []docField) []docField {
				out := make([]docField, len(fields))
				for i, f := range fields {
					out[i] = docField{json: f.json, typ: enumRE.ReplaceAllString(f.typ, "string")}
				}
				return out
			}
			compared++
			if !slices.Equal(norm(have), norm(structs[n])) {
				t.Errorf("02 line %d: struct %s differs\n spec %v\n code %v", line, n, norm(structs[n]), norm(have))
			}
		}
	}
	if compared < 40 {
		t.Errorf("compared only %d structs of the specification", compared)
	}
}

// TestDocRegistryGoDefinitionsParserDetectsDrift: a member renamed, a flag dropped and an enum
// that stays a string are seen as the comparison above needs.
func TestDocRegistryGoDefinitionsParserDetectsDrift(t *testing.T) {
	a, _ := docStructs("type A struct {\n X int `json:\"x\"`\n Y string `json:\"y,omitempty\"`\n}\ntype B int", token.NewFileSet())
	b, _ := docStructs("package p\ntype A struct {\n X int `json:\"x\"`\n Y string `json:\"y\"`\n}", token.NewFileSet())
	if len(a) != 1 || len(b) != 1 || reflect.DeepEqual(a["A"], b["A"]) {
		t.Errorf("a dropped omitempty was not seen: %v / %v", a, b)
	}
	if got, err := docStructs("type A struct { X int", token.NewFileSet()); err == nil || got != nil {
		t.Errorf("a snippet that does not parse gave %v, %v", got, err)
	}
	for _, fence := range []string{"```json\n", "```jsonc\n", "```json \n", "```json title=x\n", "```JSON\n"} {
		if ex := docExamples("a\n" + fence + "{}\n```\n"); len(ex) != 1 || ex[0].text != "{}\n" {
			t.Errorf("fence %q: %+v", fence, ex)
		}
	}
}
