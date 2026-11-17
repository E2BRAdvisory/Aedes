package protocol

import (
	"encoding/json"
	"errors"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"testing"
)

// t01SpecFile returns the content of a spec file, or skips the test when
// AEDES_SPEC_DIR is unset or does not exist (D-08).
func t01SpecFile(t *testing.T, name string) string {
	t.Helper()
	dir := os.Getenv("AEDES_SPEC_DIR")
	if dir == "" {
		t.Skip("AEDES_SPEC_DIR not set")
	}
	if st, err := os.Stat(dir); err != nil || !st.IsDir() {
		t.Skipf("AEDES_SPEC_DIR %q is not a directory", dir)
	}
	b, err := os.ReadFile(filepath.Join(dir, name))
	if err != nil {
		t.Skipf("spec file unavailable: %v", err)
	}
	return string(b)
}

func TestErrorCodesRegistry(t *testing.T) {
	codes := ErrorCodes()
	if len(codes) != 110 {
		t.Errorf("wire code count = %d, want 110", len(codes))
	}
	seen := map[ErrorCode]bool{}
	for _, c := range codes {
		if seen[c] {
			t.Errorf("duplicate code %q", c)
		}
		seen[c] = true
		if !c.WellFormed() {
			t.Errorf("code %q does not match %s", c, errorCodePattern)
		}
		if c != CodeInternal && !regexp.MustCompile(`^[a-z]+(\.[a-z_]+)+$`).MatchString(string(c)) {
			t.Errorf("code %q is not dotted", c)
		}
		if !c.Valid() {
			t.Errorf("code %q is not Valid()", c)
		}
		if tr := c.Transport(); tr != TransportWS && tr != TransportREST && tr != TransportBoth {
			t.Errorf("code %q has no transport", c)
		}
	}
	for _, c := range ClientOnlyErrorCodes() {
		if c.Valid() || seen[c] {
			t.Errorf("client-only code %q must not be a wire code", c)
		}
		if !c.WellFormed() {
			t.Errorf("client-only code %q malformed", c)
		}
	}
	if ErrorCode("nope.nope").Valid() || ErrorCode("").Valid() || ErrorCode("nope.nope").Transport() != 0 {
		t.Error("unknown codes must not be valid")
	}
	if ErrorCode("Room.Full").WellFormed() || ErrorCode("room").WellFormed() || ErrorCode("room.").WellFormed() ||
		ErrorCode("room-full").WellFormed() || ErrorCode("").WellFormed() {
		t.Error("WellFormed accepts a malformed code")
	}
	// ErrorCodes returns a copy.
	codes[0] = "mutated"
	if ErrorCodes()[0] == "mutated" {
		t.Error("ErrorCodes leaks the internal slice")
	}
}

// TestErrorCodesSourceDrift: every ErrorCode constant declared in errors.go is
// listed in the registry table, and the other way round.
func TestErrorCodesSourceDrift(t *testing.T) {
	fset := token.NewFileSet()
	f, err := parser.ParseFile(fset, "errors.go", nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	declared := map[string]string{} // value -> const name
	for _, d := range f.Decls {
		gd, ok := d.(*ast.GenDecl)
		if !ok || gd.Tok != token.CONST {
			continue
		}
		for _, sp := range gd.Specs {
			vs := sp.(*ast.ValueSpec)
			id, ok := vs.Type.(*ast.Ident)
			if !ok || id.Name != "ErrorCode" {
				continue
			}
			for i, n := range vs.Names {
				lit := vs.Values[i].(*ast.BasicLit)
				v, _ := strconv.Unquote(lit.Value)
				if prev, dup := declared[v]; dup {
					t.Errorf("value %q declared twice (%s, %s)", v, prev, n.Name)
				}
				declared[v] = n.Name
			}
		}
	}
	registry := map[string]bool{}
	for _, c := range ErrorCodes() {
		registry[string(c)] = true
	}
	for _, c := range ClientOnlyErrorCodes() {
		registry[string(c)] = true
	}
	for v, n := range declared {
		if !registry[v] {
			t.Errorf("constant %s = %q is not in the registry table", n, v)
		}
	}
	for v := range registry {
		if _, ok := declared[v]; !ok {
			t.Errorf("registry code %q has no constant", v)
		}
	}
}

// TestErrorCodesSpecDrift compares the registry with the 02 section 2.9 table
// (codes and transport) and with the 04 OpenAPI ErrorCode enum.
func TestErrorCodesSpecDrift(t *testing.T) {
	spec := t01SpecFile(t, "02-SIGNALING-PROTOCOL.md")
	start := strings.Index(spec, "### 2.9 Error envelope and error code registry")
	end := strings.Index(spec, "## 3. Request/response and delivery semantics")
	if start < 0 || end < start {
		t.Fatal("cannot locate section 2.9")
	}
	tick := regexp.MustCompile("`([a-z][a-z_.]*)`")
	want := map[ErrorCode]Transport{}
	for _, line := range strings.Split(spec[start:end], "\n") {
		cells := strings.Split(line, "|")
		if len(cells) < 4 || !strings.HasPrefix(strings.TrimSpace(cells[1]), "`") {
			continue
		}
		var tr Transport
		switch strings.TrimSpace(cells[2]) {
		case "WS":
			tr = TransportWS
		case "REST":
			tr = TransportREST
		case "both":
			tr = TransportBoth
		default:
			continue // client-only row ("\u2014")
		}
		for _, m := range tick.FindAllStringSubmatch(cells[1], -1) {
			want[ErrorCode(m[1])] = tr
		}
	}
	got := map[ErrorCode]Transport{}
	for _, c := range ErrorCodes() {
		got[c] = c.Transport()
	}
	for c, tr := range want {
		if g, ok := got[c]; !ok {
			t.Errorf("spec code %q missing from Go registry", c)
		} else if g != tr {
			t.Errorf("code %q transport = %d, spec says %d", c, g, tr)
		}
	}
	for c := range got {
		if _, ok := want[c]; !ok {
			t.Errorf("Go code %q missing from spec 02 section 2.9", c)
		}
	}

	api := t01SpecFile(t, "04-REST-API-AND-INTEGRATIONS.yaml")
	i := strings.Index(api, "\n    ErrorCode:\n")
	if i < 0 {
		t.Fatal("cannot locate ErrorCode enum in 04")
	}
	var enum []string
	inEnum := false
	for _, line := range strings.Split(api[i+1:], "\n")[1:] {
		trim := strings.TrimSpace(line)
		switch {
		case trim == "enum:":
			inEnum = true
		case inEnum && strings.HasPrefix(trim, "- "):
			enum = append(enum, strings.TrimSpace(strings.TrimPrefix(trim, "- ")))
		case inEnum:
			goto done
		}
	}
done:
	var goCodes []string
	for _, c := range ErrorCodes() {
		goCodes = append(goCodes, string(c))
	}
	sort.Strings(enum)
	sort.Strings(goCodes)
	if strings.Join(enum, ",") != strings.Join(goCodes, ",") {
		t.Errorf("OpenAPI ErrorCode enum (%d) differs from Go registry (%d)", len(enum), len(goCodes))
	}
}

func TestErrorCodesCodedError(t *testing.T) {
	e := NewError(CodeProtocolInvalidPayload, "/payload/x", "bad x")
	if e.Error() != "protocol.invalid_payload: bad x (/payload/x)" {
		t.Errorf("Error() = %q", e.Error())
	}
	if got := NewError(CodeInternal, "", "boom").Error(); got != "internal: boom" {
		t.Errorf("Error() = %q", got)
	}
	wrapped := fmt.Errorf("decode: %w", e)
	if CodeOf(wrapped) != CodeProtocolInvalidPayload {
		t.Errorf("CodeOf(wrapped) = %q", CodeOf(wrapped))
	}
	b := BodyOf(wrapped)
	if b.Code != CodeProtocolInvalidPayload || b.Field != "/payload/x" || b.Message != "bad x" {
		t.Errorf("BodyOf = %+v", b)
	}
	// Errors without a code never leak their text.
	plain := errors.New("dial tcp 10.0.0.5:5432: secret-db-password rejected")
	if b := BodyOf(plain); b.Code != CodeInternal || strings.Contains(b.Message, "secret") || strings.Contains(b.Message, "10.0.0.5") {
		t.Errorf("BodyOf(plain) leaks: %+v", b)
	}
	if CodeOf(plain) != CodeInternal || CodeOf(nil) != CodeInternal {
		t.Error("CodeOf of a non-coded error must be internal")
	}
	if b := BodyOf(nil); b.Code != CodeInternal {
		t.Errorf("BodyOf(nil) = %+v", b)
	}
	// WithCode re-codes a copy and leaves the original untouched.
	re := WithCode(e, CodePlayerInvalidURL)
	if CodeOf(re) != CodePlayerInvalidURL || BodyOf(re).Field != "/payload/x" || e.Code != CodeProtocolInvalidPayload {
		t.Errorf("WithCode: %+v / original %+v", re, e)
	}
	if got := WithCode(plain, CodeRoomFull); !errors.Is(got, plain) {
		t.Error("WithCode must return a non-coded error unchanged")
	}
	if WithCode(nil, CodeRoomFull) != nil {
		t.Error("WithCode(nil) must stay nil")
	}
	e.RetryAfterMs = 1500
	if e.Body().RetryAfterMs != 1500 {
		t.Error("Body drops RetryAfterMs")
	}
}

func TestErrorCodesJSON(t *testing.T) {
	se := SessionError{
		ErrorBody: ErrorBody{Code: CodeRateLimited, Message: "slow down", RetryAfterMs: 250},
		RefID:     "r1", RefType: "chat.send", Fatal: true,
	}
	b, err := json.Marshal(se)
	if err != nil {
		t.Fatal(err)
	}
	const want = `{"code":"rate.limited","message":"slow down","retryAfterMs":250,"refId":"r1","refType":"chat.send","fatal":true}`
	if string(b) != want {
		t.Errorf("SessionError JSON = %s\nwant %s", b, want)
	}
	var back SessionError
	if err := json.Unmarshal(b, &back); err != nil || back != se {
		t.Errorf("round trip: %v %+v", err, back)
	}
	ack, _ := json.Marshal(Ack{OK: false, Error: &ErrorBody{Code: CodeRoomFull, Message: "full"}})
	if string(ack) != `{"ok":false,"error":{"code":"room.full","message":"full"}}` {
		t.Errorf("Ack JSON = %s", ack)
	}
	ok, _ := json.Marshal(Ack{OK: true, Result: json.RawMessage(`{"version":3}`)})
	if string(ok) != `{"ok":true,"result":{"version":3}}` {
		t.Errorf("Ack JSON = %s", ok)
	}
}

func TestErrorCodesDenyReason(t *testing.T) {
	want := map[DenyReason]string{
		DenyUnauthorized: "unauthorized", DenyNotAllowed: "not_allowed", DenyLocked: "locked",
		DenyJoinLocked: "join_locked", DenyBanned: "banned", DenyFull: "full",
		DenyTimeLimitReached: "time_limit_reached", DenyInvalidRoom: "invalid_room",
	}
	all := DenyReasons()
	if len(all) != len(want) {
		t.Fatalf("DenyReasons len = %d", len(all))
	}
	for _, r := range all {
		if want[r] != string(r) || !r.Valid() {
			t.Errorf("deny reason %q", r)
		}
	}
	if DenyReason("nope").Valid() || DenyReason("").Valid() {
		t.Error("unknown deny reason accepted")
	}
}

func TestErrorCodesCloseCodes(t *testing.T) {
	names := map[string]bool{}
	var prev CloseCode
	for _, c := range CloseCodes() {
		if c <= prev {
			t.Errorf("CloseCodes not ascending at %d", c)
		}
		prev = c
		n := c.Name()
		if n == "" || names[n] {
			t.Errorf("close code %d: empty or duplicate name %q", c, n)
		}
		names[n] = true
		if c >= 4000 && c > 4999 {
			t.Errorf("close code %d outside 4000-4999", c)
		}
		if c > 1011 && c < 4000 {
			t.Errorf("close code %d in the reserved gap", c)
		}
		if !strings.HasPrefix(c.String(), strconv.Itoa(int(c))+" ") {
			t.Errorf("String() = %q", c.String())
		}
	}
	if CloseCode(1006).Name() != "" || CloseCode(1006).String() != "1006" {
		t.Error("1006 is never sent and must have no name")
	}
	if CloseProtocolError != 4000 || CloseHeartbeatTimeout != 4013 || CloseSlowConsumer != 4008 {
		t.Error("close code values drifted")
	}
}

func TestErrorCodesCloseSpecDrift(t *testing.T) {
	spec := t01SpecFile(t, "02-SIGNALING-PROTOCOL.md")
	start := strings.Index(spec, "### 1.8 Close codes")
	end := strings.Index(spec, "## 2. Envelope")
	row := regexp.MustCompile("^\\| \\**(\\d{4})\\** \\| `([a-z_]+)`")
	want := map[CloseCode]string{}
	for _, line := range strings.Split(spec[start:end], "\n") {
		if m := row.FindStringSubmatch(line); m != nil {
			n, _ := strconv.Atoi(m[1])
			want[CloseCode(n)] = m[2]
		}
	}
	if len(want) == 0 {
		t.Fatal("no close code rows parsed")
	}
	for c, name := range want {
		if c.Name() != name {
			t.Errorf("close code %d: Go name %q, spec %q", c, c.Name(), name)
		}
	}
	for _, c := range CloseCodes() {
		if _, ok := want[c]; !ok {
			t.Errorf("Go close code %d missing from spec", c)
		}
	}
}
