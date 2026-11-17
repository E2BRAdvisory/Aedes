package protocol

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"runtime"
	"slices"
	"sort"
	"strings"
	"sync"
	"testing"
)

// Golden fixtures (02 section 11.1): testdata/golden/<c2s|s2c>/<type>/<case>.json, each a full
// envelope. A valid case has <case>.canonical.json, the envelope as the receiver sees it after
// decoding and re-encoding (keys sorted at every level, no insignificant whitespace, no trailing
// newline); a rejected case has <case>.expect.json with {"code","field"}. See
// testdata/golden/README.md for the format and for how the frontend reads the same files.
// The files are the contract: the tests below read them, and goldenCases only says how to
// regenerate them (AEDES_UPDATE_GOLDEN=1 go test -run TestGoldenRegenerate).

const (
	goldenRoot = "testdata/golden"
	// goldenLargeFile freezes the expectation of the cases that are only built in memory.
	goldenLargeFile = "large.sha256"
	// goldenIndentBelow is the size under which a frame is written indented (readable).
	goldenIndentBelow = 1024
	// goldenEnvelopeFixtureMax is the largest envelope budget that gets fixtures at exactly the
	// budget and one byte over it. The two larger budgets (wb.object.upsert 640 KiB,
	// transcribe.request 1 MiB) have their payload limit at the limit and at limit + 1 instead,
	// and TestRegistryMaximum* hold the exact budgets: 1 to 2 MiB per case is not worth carrying.
	goldenEnvelopeFixtureMax = 256 << 10
	// goldenDiskMax is the largest frame that is committed as a file. The larger cases (the
	// whiteboard, annotation, snapshot and audio limits: 34 files, about 9 MB) are built by the
	// table in memory and verified exactly like the files, so that the repository carries none.
	goldenDiskMax = 64 << 10
)

type goldenExpect struct {
	Code  ErrorCode `json:"code"`
	Field string    `json:"field"`
}

// ---- the table ----

// goldenSeedsOf returns the valid seeds of a client to server type, shortest first.
func goldenSeedsOf(typ MessageType) []string {
	seeds := slices.Clone(registrySeeds(typ))
	sort.SliceStable(seeds, func(i, j int) bool { return len(seeds[i]) < len(seeds[j]) })
	return seeds
}

func goldenInject(payload string) string {
	if payload == "{}" {
		return `{"unknownMember":1}`
	}
	return `{"unknownMember":{"a":[1,2]},` + strings.TrimPrefix(payload, "{")
}

// goldenWrongType returns the payload of a type with its first scalar or structured member
// replaced by a value of the wrong JSON type, or "" if the type has no such member.
func goldenWrongType(spec Spec, payload string) string {
	var m map[string]json.RawMessage
	if json.Unmarshal([]byte(payload), &m) != nil || len(m) == 0 {
		return ""
	}
	rt := reflect.TypeOf(spec.New()).Elem()
	var walk func(t reflect.Type) string
	walk = func(t reflect.Type) string {
		for i := 0; i < t.NumField(); i++ {
			f := t.Field(i)
			if f.Anonymous && f.Type.Kind() == reflect.Struct {
				if k := walk(f.Type); k != "" {
					return k
				}
				continue
			}
			name, _, _ := strings.Cut(f.Tag.Get("json"), ",")
			if name == "" || name == "-" {
				continue
			}
			if _, ok := m[name]; !ok {
				continue
			}
			ft := f.Type
			for ft.Kind() == reflect.Pointer {
				ft = ft.Elem()
			}
			if reflect.PointerTo(ft).Implements(reflect.TypeFor[json.Unmarshaler]()) {
				continue
			}
			switch ft.Kind() {
			case reflect.String, reflect.Bool, reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64,
				reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64, reflect.Float32, reflect.Float64,
				reflect.Struct, reflect.Map:
				m[name] = json.RawMessage(`[1]`)
				return name
			case reflect.Slice:
				if ft.Elem().Kind() != reflect.Uint8 {
					m[name] = json.RawMessage(`"x"`)
					return name
				}
			}
		}
		return ""
	}
	if walk(rt) == "" {
		return ""
	}
	b, _ := json.Marshal(m)
	return string(b)
}

// goldenPad inserts an unknown member "pad" into the payload and returns the frame of exactly
// size bytes.
func goldenPadded(dir Direction, typ MessageType, payload string, size int) string {
	frame := func(pad string) string {
		p := `{"pad":"` + pad + `",` + strings.TrimPrefix(payload, "{")
		room, target, ackOf, sender := goldenEnvelopeOf(dir, typ, true)
		return goldenFrame(dir, typ, room, target, p, ackOf, sender)
	}
	base := len(frame(""))
	if size < base {
		panic("goldenPadded: frame does not fit " + string(typ))
	}
	return frame(gRep("p", size-base))
}

// goldenCases is the table, built once: the cases are immutable and callers must not modify them.
func goldenCases(t testing.TB) []goldenCase {
	t.Helper()
	cases, err := goldenCasesOnce()
	if err != nil {
		t.Fatal(err)
	}
	return cases
}

var goldenCasesOnce = sync.OnceValues(goldenBuildCases)

func goldenBuildCases() ([]goldenCase, error) {
	var out []goldenCase
	add := func(c goldenCase) { out = append(out, c) }
	build := func(dir Direction, typ MessageType, name, payload string, max bool, code ErrorCode, field string) {
		room, target, ackOf, sender := goldenEnvelopeOf(dir, typ, max)
		add(goldenCase{dir: dir, typ: typ, name: name, room: room, target: target, payload: payload, code: code, field: field,
			frame: goldenFrame(dir, typ, room, target, payload, ackOf, sender)})
	}
	frameOnly := func(dir Direction, typ MessageType, name string, mutate func(string) string, code ErrorCode, field string) {
		room, target, ackOf, sender := goldenEnvelopeOf(dir, typ, false)
		add(goldenCase{dir: dir, typ: typ, name: name, code: code, field: field,
			frame: mutate(goldenFrame(dir, typ, room, target, `{}`, ackOf, sender))})
	}
	common := func(dir Direction, spec Spec, min string, alts ...string) {
		typ := spec.Type
		build(dir, typ, "valid-min", min, false, "", "")
		build(dir, typ, "valid-unknown-member", goldenInject(min), false, "", "")
		frameOnly(dir, typ, "invalid-payload-not-object", func(f string) string { return strings.Replace(f, `"payload":{}`, `"payload":[]`, 1) }, CodeProtocolInvalidEnvelope, "/payload")
		for _, base := range append([]string{min}, alts...) {
			if w := goldenWrongType(spec, base); w != "" {
				build(dir, typ, "invalid-member-wrong-type", w, false, goldenInvalid, "/payload")
				break
			}
		}
	}
	for _, spec := range Specs(C2S) {
		seeds := goldenSeedsOf(spec.Type)
		if len(seeds) == 0 {
			return nil, fmt.Errorf("golden: no valid seed of the fuzz table for the client to server type %s: add a row to t03FuzzRows", spec.Type)
		}
		common(C2S, spec, seeds[0], seeds[1:]...)
		if maxes, ok := goldenMaxC2S[spec.Type]; ok {
			for _, m := range maxes {
				name := "valid-max"
				if m.name != "" {
					name += "-" + m.name
				}
				build(C2S, spec.Type, name, m.payload, true, "", "")
			}
		} else {
			build(C2S, spec.Type, "valid-max", seeds[len(seeds)-1], true, "", "")
		}
		for _, b := range goldenBadC2S[spec.Type] {
			build(C2S, spec.Type, "invalid-"+b.name, b.payload, true, b.code, b.field)
		}
		if limit, _ := spec.Limits(); limit != DefaultMessageMaxBytes && limit <= goldenEnvelopeFixtureMax {
			base := seeds[0]
			add(goldenCase{dir: C2S, typ: spec.Type, name: "valid-envelope-limit", payload: base, exact: limit,
				frame: goldenPadded(C2S, spec.Type, base, limit)})
			add(goldenCase{dir: C2S, typ: spec.Type, name: "invalid-envelope-limit-plus-1", payload: base, exact: limit + 1,
				code: CodeProtocolTooLarge, field: "-", frame: goldenPadded(C2S, spec.Type, base, limit+1)})
		}
	}
	for _, spec := range Specs(S2C) {
		min, ok := goldenMinS2C[spec.Type]
		if !ok {
			return nil, fmt.Errorf("golden: no server to client payload for %s: add it to goldenMinS2C", spec.Type)
		}
		var alts []string
		for _, m := range append(slices.Clone(goldenMaxS2C[spec.Type]), goldenMaxC2S[spec.Type]...) {
			if len(m.payload) < 4096 {
				alts = append(alts, m.payload)
			}
		}
		common(S2C, spec, min, alts...)
		switch {
		case len(goldenMaxS2C[spec.Type]) > 0:
			for _, m := range goldenMaxS2C[spec.Type] {
				build(S2C, spec.Type, "valid-max", m.payload, true, "", "")
			}
		case len(goldenMaxC2S[spec.Type]) > 0 && goldenSameStruct(spec.Type):
			for _, m := range goldenMaxC2S[spec.Type] {
				name := "valid-max"
				if m.name != "" {
					name += "-" + m.name
				}
				build(S2C, spec.Type, name, m.payload, true, "", "")
			}
		default:
			build(S2C, spec.Type, "valid-max", min, true, "", "")
		}
	}
	return out, nil
}

// goldenSameStruct tells whether the two directions of a type decode into the same struct.
func goldenSameStruct(typ MessageType) bool {
	c, ok1 := Lookup(C2S, typ)
	s, ok2 := Lookup(S2C, typ)
	return ok1 && ok2 && c.New != nil && s.New != nil && reflect.TypeOf(c.New()) == reflect.TypeOf(s.New())
}

// ---- the pipeline ----

// goldenCanon re-encodes JSON with the keys sorted at every level, compact, without HTML escaping.
func goldenCanon(raw []byte) ([]byte, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return nil, err
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimRight(buf.Bytes(), "\n"), nil
}

// goldenDecode runs a frame through what a receiver of the direction does: the envelope
// decoder with the budget of the type, then the one payload decoder of the type (and, for a
// server to client payload that is not shared with the client direction, its Validate and
// CheckInvariants). It returns the canonical envelope.
func goldenDecode(dir Direction, frame []byte) ([]byte, error) {
	env, err := DecodeEnvelopeFor(frame, TypeLimitsOf(dir))
	if err != nil {
		return nil, err
	}
	if dir == C2S {
		if err := env.ValidateFromClient(); err != nil {
			return nil, err
		}
	}
	spec, _ := Lookup(dir, env.Type)
	p, err := spec.DecodePayload(env.Payload, ValidateOptions{})
	if err != nil {
		return nil, err
	}
	if dir == S2C && !goldenSameStruct(env.Type) {
		if v, ok := p.(interface{ Validate(*Validator) error }); ok {
			if err := v.Validate(NewValidator()); err != nil {
				return nil, err
			}
		}
		if v, ok := p.(interface{ CheckInvariants(*Validator) error }); ok {
			if err := v.CheckInvariants(NewValidator()); err != nil {
				return nil, err
			}
		}
	}
	pj, err := json.Marshal(p)
	if err != nil {
		return nil, err
	}
	out := env
	out.Payload = pj
	if string(pj) == "{}" && len(env.Payload) == 0 {
		out.Payload = nil
	}
	b, err := json.Marshal(out)
	if err != nil {
		return nil, err
	}
	return goldenCanon(b)
}

// ---- files ----

// goldenFileBytes is how a frame is stored: indented when small; otherwise compact with the
// keys sorted (the canonical form of the text, which has the same length), so that for a large
// fixture the canonical sidecar is the same file and is not written twice.
func goldenFileBytes(frame string) []byte {
	if len(frame) >= goldenIndentBelow {
		b, err := goldenCanon([]byte(frame))
		if err != nil || len(b) != len(frame) && strings.Contains(frame, `"pad":`) {
			panic("goldenFileBytes: cannot canonicalise a large frame: " + err.Error())
		}
		return b
	}
	var buf bytes.Buffer
	if err := json.Indent(&buf, []byte(frame), "", "  "); err != nil {
		return []byte(frame)
	}
	return buf.Bytes()
}

func goldenRead(t testing.TB, path string) []byte {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("%v (regenerate with AEDES_UPDATE_GOLDEN=1 go test -run TestGoldenRegenerate ./internal/protocol)", err)
	}
	return b
}

// goldenFilesErr lists every file of the tree, relative to goldenRoot.
func goldenFilesErr() ([]string, error) {
	var files []string
	err := filepath.WalkDir(goldenRoot, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if !d.IsDir() {
			rel, _ := filepath.Rel(goldenRoot, p)
			files = append(files, filepath.ToSlash(rel))
		}
		return nil
	})
	sort.Strings(files)
	return files, err
}

func goldenFiles(t testing.TB) []string {
	t.Helper()
	files, err := goldenFilesErr()
	if err != nil {
		t.Fatal(err)
	}
	return files
}

// goldenFixture is one case: read from the tree, or (mem) built by the table.
type goldenFixture struct {
	dir    Direction
	typ    MessageType
	name   string
	frame  []byte
	canon  []byte        // valid cases
	expect *goldenExpect // rejected cases
	mem    bool          // larger than goldenDiskMax: not a file
}

func (f goldenFixture) valid() bool { return f.expect == nil }

// goldenLoad reads every fixture of the tree.
func goldenLoad(t testing.TB) []goldenFixture {
	t.Helper()
	out, err := goldenDiskOnce()
	if err != nil {
		t.Fatalf("%v (regenerate with AEDES_UPDATE_GOLDEN=1 go test -run TestGoldenRegenerate ./internal/protocol)", err)
	}
	return slices.Clone(out)
}

var goldenDiskOnce = sync.OnceValues(goldenLoadErr)

func goldenLoadErr() ([]goldenFixture, error) {
	var out []goldenFixture
	files, err := goldenFilesErr()
	if err != nil {
		return nil, err
	}
	for _, rel := range files {
		parts := strings.Split(rel, "/")
		if len(parts) != 3 || !strings.HasSuffix(parts[2], ".json") ||
			strings.HasSuffix(parts[2], ".canonical.json") || strings.HasSuffix(parts[2], ".expect.json") {
			continue
		}
		dir := C2S
		if parts[0] == "s2c" {
			dir = S2C
		}
		name := strings.TrimSuffix(parts[2], ".json")
		frame, err := os.ReadFile(filepath.Join(goldenRoot, rel))
		if err != nil {
			return nil, err
		}
		fx := goldenFixture{dir: dir, typ: MessageType(parts[1]), name: name, frame: frame}
		base := filepath.Join(goldenRoot, parts[0], parts[1], name)
		if strings.HasPrefix(name, "invalid-") {
			raw, err := os.ReadFile(base + ".expect.json")
			if err != nil {
				return nil, err
			}
			var e goldenExpect
			if err := json.Unmarshal(raw, &e); err != nil {
				return nil, fmt.Errorf("%s: %w", rel, err)
			}
			fx.expect = &e
		} else {
			// A fixture of 1 KiB or more is stored canonical: it has no sidecar, the file is its own canonical form.
			if b, err := os.ReadFile(base + ".canonical.json"); err == nil {
				fx.canon = b
			} else if errors.Is(err, fs.ErrNotExist) {
				fx.canon = fx.frame
			} else {
				return nil, err
			}
		}
		out = append(out, fx)
	}
	return out, nil
}

// goldenFixtures is every fixture that the tests verify: the files of the tree and the cases
// that are larger than goldenDiskMax, which the table builds in memory. The two kinds are
// checked by the same tests. The result is built once and shared: do not modify it.
func goldenFixtures(t testing.TB) []goldenFixture {
	t.Helper()
	out, err := goldenAllOnce()
	if err != nil {
		t.Fatal(err)
	}
	return slices.Clone(out)
}

var goldenAllOnce = sync.OnceValues(func() ([]goldenFixture, error) {
	disk, err := goldenDiskOnce()
	if err != nil {
		return nil, err
	}
	mem, err := goldenMemOnce()
	return append(slices.Clone(disk), mem...), err
})

// goldenMemOnce is the cases that are not files, built by the table.
var goldenMemOnce = sync.OnceValues(func() ([]goldenFixture, error) {
	var out []goldenFixture
	cases, err := goldenCasesOnce()
	if err != nil {
		return nil, err
	}
	for _, c := range cases {
		if len(c.frame) <= goldenDiskMax {
			continue
		}
		fx := goldenFixture{dir: c.dir, typ: c.typ, name: c.name, frame: goldenFileBytes(c.frame), mem: true}
		if c.valid() {
			canon, err := goldenDecode(c.dir, fx.frame)
			if err != nil {
				return nil, fmt.Errorf("%s: %w", goldenRel(c, ""), err)
			}
			fx.canon = canon
		} else {
			e, err := goldenExpectErr(c)
			if err != nil {
				return nil, err
			}
			fx.expect = &e
		}
		out = append(out, fx)
	}
	return out, nil
})

// ---- tests ----

// TestGoldenValidFixturesDecodeAndReencodeCanonically: every valid fixture decodes with the
// rules of its direction and re-encodes byte-equal to its canonical file; the canonical form
// is itself a fixed point of decode and encode.
func TestGoldenValidFixturesDecodeAndReencodeCanonically(t *testing.T) {
	var n int
	for _, fx := range goldenFixtures(t) {
		if !fx.valid() {
			continue
		}
		n++
		id := fx.dir.String() + "/" + string(fx.typ) + "/" + fx.name
		got, err := goldenDecode(fx.dir, fx.frame)
		if err != nil {
			t.Errorf("%s: %v", id, err)
			continue
		}
		if !bytes.Equal(got, fx.canon) {
			t.Errorf("%s: canonical form differs\n got  %s\n want %s", id, clip(got), clip(fx.canon))
			continue
		}
		again, err := goldenDecode(fx.dir, fx.canon)
		if err != nil {
			t.Errorf("%s: canonical form does not decode: %v", id, err)
			continue
		}
		if !bytes.Equal(again, fx.canon) {
			t.Errorf("%s: canonical form is not a fixed point of decode and encode", id)
		}
	}
	if n < 300 {
		t.Errorf("only %d valid fixtures", n)
	}
}

func clip(b []byte) string {
	if len(b) > 300 {
		return string(b[:300]) + "..."
	}
	return string(b)
}

// TestGoldenInvalidFixturesFailWithTheExpectedCodeAndField: every rejected fixture fails with
// exactly the code and the JSON pointer of its expect file, and never with an uncoded error.
func TestGoldenInvalidFixturesFailWithTheExpectedCodeAndField(t *testing.T) {
	var n int
	for _, fx := range goldenFixtures(t) {
		if fx.valid() {
			continue
		}
		n++
		id := fx.dir.String() + "/" + string(fx.typ) + "/" + fx.name
		_, err := goldenDecode(fx.dir, fx.frame)
		var ce *CodedError
		if !errors.As(err, &ce) {
			t.Errorf("%s: expected a coded error, got %v", id, err)
			continue
		}
		if ce.Code != fx.expect.Code || ce.Field != fx.expect.Field {
			t.Errorf("%s: got %s at %q, want %s at %q", id, ce.Code, ce.Field, fx.expect.Code, fx.expect.Field)
		}
		if !ce.Code.Valid() || len(ce.Message) > 200 {
			t.Errorf("%s: bad error %q %q", id, ce.Code, ce.Message)
		}
	}
	if n < 200 {
		t.Errorf("only %d rejected fixtures", n)
	}
}

// TestGoldenCoversEveryRegistryType is the completeness gate: every (direction, type) of the
// registry has a minimal, a maximal and an unknown-member valid fixture and at least two
// rejected ones; a client to server type with a limit has a rejected fixture at limit + 1;
// and no fixture directory names a type the registry does not have.
func TestGoldenCoversEveryRegistryType(t *testing.T) {
	byType := map[Direction]map[MessageType]map[string]bool{C2S: {}, S2C: {}}
	byFrame := map[Direction]map[MessageType][]byte{C2S: {}, S2C: {}}
	for _, fx := range goldenFixtures(t) {
		if fx.name == "valid-min" {
			byFrame[fx.dir][fx.typ] = fx.frame
		}
		m := byType[fx.dir]
		if m[fx.typ] == nil {
			m[fx.typ] = map[string]bool{}
		}
		m[fx.typ][fx.name] = true
	}
	for _, dir := range []Direction{C2S, S2C} {
		known := map[MessageType]bool{}
		for _, s := range Specs(dir) {
			known[s.Type] = true
			names := byType[dir][s.Type]
			id := dir.String() + "/" + string(s.Type)
			if len(names) == 0 {
				t.Errorf("%s: no fixtures", id)
				continue
			}
			for _, must := range []string{"valid-min", "valid-max", "valid-unknown-member", "invalid-payload-not-object"} {
				if !names[must] {
					t.Errorf("%s: missing %s", id, must)
				}
			}
			var invalid int
			for name := range names {
				if strings.HasPrefix(name, "invalid-") {
					invalid++
				}
			}
			if invalid < 2 && dir == C2S && minHasMembers(t, byFrame[dir][s.Type]) {
				t.Errorf("%s: %d rejected fixtures, want at least 2 (a shape case and a rule case); a server to client type is checked on its shape only", id, invalid)
			}
			if limit, _ := s.Limits(); dir == C2S && limit != DefaultMessageMaxBytes && limit <= goldenEnvelopeFixtureMax {
				if !names["valid-envelope-limit"] || !names["invalid-envelope-limit-plus-1"] {
					t.Errorf("%s: no fixtures at the envelope limit of %d bytes", id, limit)
				}
			}
		}
		for typ := range byType[dir] {
			if !known[typ] {
				t.Errorf("%s/%s: fixtures of a type that the registry does not have", dir, typ)
			}
		}
	}
	// The limits of the payload fields: every type of the limits table has a case at limit + 1.
	for typ := range goldenBadC2S {
		found := false
		for name := range byType[C2S][typ] {
			if strings.HasPrefix(name, "invalid-") && name != "invalid-payload-not-object" && name != "invalid-member-wrong-type" {
				found = true
			}
		}
		if !found {
			t.Errorf("c2s/%s: no case at limit + 1", typ)
		}
	}
}

// minHasMembers tells whether the payload of the minimal fixture has members (an empty
// payload has nothing to get wrong).
func minHasMembers(t *testing.T, frame []byte) bool {
	t.Helper()
	var env struct {
		Payload map[string]json.RawMessage `json:"payload"`
	}
	if err := json.Unmarshal(frame, &env); err != nil {
		t.Fatal(err)
	}
	return len(env.Payload) > 0
}

// TestGoldenTreeMatchesTheTable checks that the committed files are what the table produces
// and that the tree holds nothing else: a change of the table without a regeneration, a
// hand-edited fixture and a stray file all fail here.
func TestGoldenTreeMatchesTheTable(t *testing.T) {
	want := map[string][]byte{}
	for _, c := range goldenCases(t) {
		if len(c.frame) > goldenDiskMax {
			continue // built in memory, see goldenFixtures
		}
		want[goldenRel(c, ".json")] = goldenFileBytes(c.frame)
		if c.valid() {
			canon, err := goldenDecode(c.dir, []byte(c.frame))
			if err != nil {
				t.Fatalf("%s: %v", goldenRel(c, ""), err)
			}
			if !bytes.Equal(canon, want[goldenRel(c, ".json")]) {
				want[goldenRel(c, ".canonical.json")] = canon
			}
		} else {
			want[goldenRel(c, ".expect.json")] = goldenExpectBytes(t, c)
		}
	}
	have := goldenFiles(t)
	for _, rel := range have {
		if rel == "README.md" || rel == goldenLargeFile {
			continue
		}
		w, ok := want[rel]
		if !ok {
			t.Errorf("%s: not produced by the table", rel)
			continue
		}
		if got := goldenRead(t, filepath.Join(goldenRoot, rel)); !bytes.Equal(got, w) {
			t.Errorf("%s: differs from the table", rel)
		}
		delete(want, rel)
	}
	for rel := range want {
		t.Errorf("%s: missing", rel)
	}
}

func goldenRel(c goldenCase, ext string) string {
	return c.dir.String() + "/" + string(c.typ) + "/" + c.name + ext
}

// goldenExpectErr returns the error of a rejected case, after checking that it is the one the
// table declares (field "-" is recorded as reported).
func goldenExpectErr(c goldenCase) (goldenExpect, error) {
	_, err := goldenDecode(c.dir, []byte(c.frame))
	var ce *CodedError
	if !errors.As(err, &ce) {
		return goldenExpect{}, fmt.Errorf("%s: expected a coded error, got %w", goldenRel(c, ""), err)
	}
	if ce.Code != c.code || (c.field != "-" && ce.Field != c.field) {
		return goldenExpect{}, fmt.Errorf("%s: got %s at %q, the table says %s at %q", goldenRel(c, ""), ce.Code, ce.Field, c.code, c.field)
	}
	return goldenExpect{Code: ce.Code, Field: ce.Field}, nil
}

func goldenExpectOf(t testing.TB, c goldenCase) goldenExpect {
	t.Helper()
	e, err := goldenExpectErr(c)
	if err != nil {
		t.Error(err)
	}
	return e
}

// goldenExpectBytes is the expect file of a rejected case.
func goldenExpectBytes(t testing.TB, c goldenCase) []byte {
	t.Helper()
	b, err := json.MarshalIndent(goldenExpectOf(t, c), "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// TestGoldenRegenerate rewrites the tree from the table. It does nothing unless
// AEDES_UPDATE_GOLDEN=1, and it deletes every file it does not produce.
func TestGoldenRegenerate(t *testing.T) {
	if os.Getenv("AEDES_UPDATE_GOLDEN") != "1" {
		t.Skip("set AEDES_UPDATE_GOLDEN=1 to rewrite testdata/golden from golden_cases_test.go")
	}
	readme, _ := os.ReadFile(filepath.Join(goldenRoot, "README.md"))
	if err := os.RemoveAll(goldenRoot); err != nil {
		t.Fatal(err)
	}
	write := func(rel string, b []byte) {
		p := filepath.Join(goldenRoot, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o750); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, b, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if readme != nil {
		write("README.md", readme)
	}
	defer func() {
		if !t.Failed() {
			write(goldenLargeFile, []byte(goldenLargeHashes(t)))
		}
	}()
	for _, c := range goldenCases(t) {
		if len(c.frame) > goldenDiskMax {
			continue
		}
		stored := goldenFileBytes(c.frame)
		write(goldenRel(c, ".json"), stored)
		if c.valid() {
			canon, err := goldenDecode(c.dir, []byte(c.frame))
			if err != nil {
				t.Errorf("%s: %v", goldenRel(c, ""), err)
				continue
			}
			if !bytes.Equal(canon, stored) {
				write(goldenRel(c, ".canonical.json"), canon)
			}
		} else {
			write(goldenRel(c, ".expect.json"), goldenExpectBytes(t, c))
		}
	}
}

// TestGoldenEnvelopeLimitFixturesAreExact: the fixtures at the envelope limit are exactly that
// many bytes in the file and the one above is exactly one byte more.
func TestGoldenEnvelopeLimitFixturesAreExact(t *testing.T) {
	var n int
	for _, fx := range goldenFixtures(t) {
		if fx.name != "valid-envelope-limit" && fx.name != "invalid-envelope-limit-plus-1" {
			continue
		}
		n++
		spec, _ := Lookup(fx.dir, fx.typ)
		limit, _ := spec.Limits()
		want := limit
		if fx.name == "invalid-envelope-limit-plus-1" {
			want++
		}
		if len(fx.frame) != want {
			t.Errorf("%s/%s/%s: %d bytes, want %d", fx.dir, fx.typ, fx.name, len(fx.frame), want)
		}
	}
	if n != 8 {
		t.Errorf("%d envelope-limit fixtures, want 8 (webrtc.ice and the three annotation shapes, 2 each)", n)
	}
}

// TestGoldenMaximalFixturesAreAtTheLimits spot-checks that the maximal fixtures really sit on
// the limits that the constants state (a limit that grows would otherwise leave a stale
// "maximum" behind).
func TestGoldenMaximalFixturesAreAtTheLimits(t *testing.T) {
	size := map[string]int{}
	for _, fx := range goldenFixtures(t) {
		if fx.dir == C2S {
			size[string(fx.typ)+"/"+fx.name] = len(fx.frame)
		}
	}
	for _, c := range []struct {
		key string
		min int
	}{
		{"wb.object.upsert/valid-max", WbObjectMaxBytes},
		{"annotate.shape.create/valid-max-sealed", AnnotateShapeMaxBytes},
		{"annotate.shape.move/valid-max-sealed", AnnotateShapeMaxBytes},
		{"transcribe.request/valid-max", TranscribeAudioMaxChars},
		{"chat.relay/valid-max-sealed", ChatRelayBodyMaxBytes},
		{"caption.relay/valid-max-sealed", CaptionRelayBodyMaxBytes},
		{"room.join/valid-max", AvatarDataURLMaxLen},
		{"webrtc.offer/valid-max", SDPMaxBytes},
		{"webrtc.ice/valid-max", ICECandidateMaxLen + ICEUsernameFragMaxLen},
	} {
		got, ok := size[c.key]
		if !ok || got < c.min {
			t.Errorf("%s: %d bytes (present %v), want at least %d", c.key, got, ok, c.min)
		}
	}
}

// goldenBudgetBytes is mul times n plus base, as the unsigned count that MemStats uses.
func goldenBudgetBytes(mul, n, base int) uint64 {
	if mul < 0 || n < 0 || base < 0 || n > 1<<30 {
		panic("goldenBudgetBytes: out of range")
	}
	return uint64(mul)*uint64(n) + uint64(base)
}

// goldenAllocated measures the bytes allocated by f after a collection. It counts the whole
// process, so the tests that use it do not run in parallel with others.
func goldenAllocated(f func()) uint64 {
	runtime.GC()
	var a, b runtime.MemStats
	runtime.ReadMemStats(&a)
	f()
	runtime.ReadMemStats(&b)
	return b.TotalAlloc - a.TotalAlloc
}

// TestGoldenAllocationIsBoundedByTheInput: decoding the largest valid fixtures allocates a
// bounded multiple of their size (about 25 times the frame at worst, 10 MiB for the largest
// one), and a frame over the envelope limit is refused before its payload is decoded.
func TestGoldenAllocationIsBoundedByTheInput(t *testing.T) {
	var big, over int
	for _, fx := range goldenFixtures(t) {
		if fx.dir != C2S {
			continue
		}
		switch {
		case fx.valid() && len(fx.frame) > DefaultMessageMaxBytes:
			big++
			frame := fx.frame
			got := goldenAllocated(func() {
				env, err := DecodeEnvelopeFor(frame, TypeLimitsOf(C2S))
				if err != nil {
					t.Errorf("%s/%s: %v", fx.typ, fx.name, err)
					return
				}
				spec, _ := Lookup(C2S, env.Type)
				p, err := spec.DecodePayload(env.Payload, ValidateOptions{})
				if err != nil {
					t.Errorf("%s/%s: %v", fx.typ, fx.name, err)
					return
				}
				if _, err := json.Marshal(p); err != nil {
					t.Error(err)
				}
			})
			// The envelope scan, the payload struct (and, for a body, its canonical re-encoding)
			// and the output each hold a copy of the body: a small multiple of the frame, never a
			// function of anything the sender controls beyond the frame itself.
			if budget := goldenBudgetBytes(32, len(frame), 64<<10); got > budget {
				t.Errorf("%s/%s: %d bytes allocated for a %d byte frame (budget %d)", fx.typ, fx.name, got, len(frame), budget)
			}
		case fx.name == "invalid-envelope-limit-plus-1":
			over++
			frame := fx.frame
			got := goldenAllocated(func() {
				if _, err := DecodeEnvelopeFor(frame, TypeLimitsOf(C2S)); CodeOf(err) != CodeProtocolTooLarge {
					t.Errorf("%s: %v", fx.typ, err)
				}
			})
			// The decoder buffers the frame it scans (the frame is already in memory and bounded
			// by the read limit of the connection), so the cost is a small multiple of the frame
			// and no payload is decoded.
			if budget := goldenBudgetBytes(6, len(frame), 16<<10); got > budget {
				t.Errorf("%s: %d bytes allocated to refuse a %d byte frame (budget %d)", fx.typ, got, len(frame), budget)
			}
		}
	}
	if big < 8 || over != 4 {
		t.Errorf("checked %d large valid and %d oversized fixtures", big, over)
	}
}

var goldenSecretPatterns = regexp.MustCompile(`-----BEGIN|AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9]{20}|xox[bp]-|Bearer |ghp_[A-Za-z0-9]{20}`)

// goldenJWTLike matches a JWT-looking token: only the placeholder ones are allowed.
var goldenJWTLike = regexp.MustCompile(`eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+`)

// TestGoldenFixturesHoldNoSecrets: the fixtures are public test data; no private key, access
// token or real-looking JWT may enter them.
func TestGoldenFixturesHoldNoSecrets(t *testing.T) {
	for _, rel := range goldenFiles(t) {
		if !strings.HasSuffix(rel, ".json") {
			continue
		}
		b := goldenRead(t, filepath.Join(goldenRoot, rel))
		if len(b) > 64<<10 {
			continue // the large ones are repeated filler, checked by the table
		}
		if m := goldenSecretPatterns.Find(b); m != nil {
			t.Errorf("%s: contains %q", rel, m)
		}
		for _, m := range goldenJWTLike.FindAll(b, -1) {
			if string(m) != t02JWT {
				t.Errorf("%s: JWT-like token %q is not the placeholder", rel, m)
			}
		}
	}
}

// goldenTreeSize reports the size of the tree to the log of a verbose run.
func TestGoldenTreeIsNotEmpty(t *testing.T) {
	files := goldenFiles(t)
	var total int64
	for _, rel := range files {
		if st, err := os.Stat(filepath.Join(goldenRoot, rel)); err == nil {
			total += st.Size()
		}
	}
	t.Logf("%d files, %d KiB", len(files), total>>10)
	if len(files) < 1500 {
		t.Errorf("only %d files in %s", len(files), goldenRoot)
	}
}

// TestGoldenNoCommittedFileIsLarge: the repository carries only fixtures of at most
// goldenDiskMax bytes; the larger cases live in the table (goldenFixtures builds them).
func TestGoldenNoCommittedFileIsLarge(t *testing.T) {
	for _, rel := range goldenFiles(t) {
		st, err := os.Stat(filepath.Join(goldenRoot, rel))
		if err != nil {
			t.Fatal(err)
		}
		if st.Size() > goldenDiskMax {
			t.Errorf("%s: %d bytes, over the %d byte limit of a committed fixture", rel, st.Size(), goldenDiskMax)
		}
	}
}

// goldenLargeHashes is the content of large.sha256: one line per case that is only built in
// memory, "<direction>/<type>/<case> <sha256 of the frame> <sha256 of the canonical form, or of
// the expect file {"code","field"} of a rejected case>", sorted. It freezes the expectation of
// those cases independently of the decoder that verifies them.
func goldenLargeHashes(t testing.TB) string {
	t.Helper()
	var lines []string
	mem, err := goldenMemOnce()
	if err != nil {
		t.Fatal(err)
	}
	for _, fx := range mem {
		second := fx.canon
		if fx.expect != nil {
			b, err := json.Marshal(fx.expect)
			if err != nil {
				t.Fatal(err)
			}
			second = b
		}
		a, b := sha256.Sum256(fx.frame), sha256.Sum256(second)
		lines = append(lines, fmt.Sprintf("%s/%s/%s %x %x", fx.dir, fx.typ, fx.name, a, b))
	}
	sort.Strings(lines)
	return strings.Join(lines, "\n") + "\n"
}

// TestGoldenLargeCasesMatchTheFrozenHashes: the cases that are not files are checked against
// the hashes of large.sha256, so that a change of a limit, of the decoder or of the table that
// alters a large frame or its canonical form (or the way it is rejected) fails here and is
// reviewed in the diff of that file.
func TestGoldenLargeCasesMatchTheFrozenHashes(t *testing.T) {
	want := goldenRead(t, filepath.Join(goldenRoot, goldenLargeFile))
	got := goldenLargeHashes(t)
	if string(want) == got {
		return
	}
	index := func(s string) map[string]string {
		m := map[string]string{}
		for _, l := range strings.Split(strings.TrimSpace(s), "\n") {
			if k, v, ok := strings.Cut(l, " "); ok {
				m[k] = v
			}
		}
		return m
	}
	w, g := index(string(want)), index(got)
	for k, v := range g {
		switch wv, ok := w[k]; {
		case !ok:
			t.Errorf("%s: not in %s", k, goldenLargeFile)
		case wv != v:
			t.Errorf("%s: hashes differ from %s", k, goldenLargeFile)
		}
	}
	for k := range w {
		if _, ok := g[k]; !ok {
			t.Errorf("%s: in %s but no longer a case", k, goldenLargeFile)
		}
	}
	if !t.Failed() {
		t.Errorf("%s differs from the table (order or format)", goldenLargeFile)
	}
}
