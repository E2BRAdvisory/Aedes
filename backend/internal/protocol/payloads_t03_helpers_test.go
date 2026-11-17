package protocol

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"testing"
)

// Helpers of the P2-T03 payload tests (prefix t03 keeps them apart from the
// helpers of the tests written in parallel for the other payload files).

// t03ID returns a deterministic UUIDv7 (peerId, pollId, requestId, ...).
func t03ID(n int) string { return fmt.Sprintf("0190a5c2-7e00-7000-8000-%012x", n) }

// t03TransferID returns a deterministic transferId (32 hex).
func t03TransferID(n int) string { return fmt.Sprintf("%032x", n) }

// t03Sealed is a well-formed Sealed wrapper (12-byte iv, 16-byte ciphertext).
const t03Sealed = `{"enc":"A256GCM","iv":"AAAAAAAAAAAAAAAA","ct":"AAAAAAAAAAAAAAAAAAAAAA","kid":"a1b2c3d4"}`

// t03Case is one table row: a payload as JSON and the expected outcome. An empty
// code means the payload must validate; otherwise the error must carry that code
// and exactly that JSON pointer.
type t03Case struct {
	name  string
	js    string
	code  ErrorCode
	field string
}

// t03Expect checks err against the expectation of c.
func t03Expect(t *testing.T, err error, code ErrorCode, field string) {
	t.Helper()
	if code == "" {
		if err != nil {
			t.Fatalf("want valid, got %v", err)
		}
		return
	}
	if err == nil {
		t.Fatalf("want %s at %q, got valid", code, field)
	}
	body := BodyOf(err)
	if body.Code != code || body.Field != field {
		t.Fatalf("got %s at %q (%s), want %s at %q", body.Code, body.Field, body.Message, code, field)
	}
}

// t03Run decodes every case into a T, validates it with validate and checks the
// outcome. A payload that validated must validate again (normalisation is idempotent).
func t03Run[T any](t *testing.T, cases []t03Case, validate func(p *T, v *Validator) error) {
	t.Helper()
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			var p T
			if err := json.Unmarshal([]byte(c.js), &p); err != nil {
				t.Fatalf("fixture does not decode: %v", err)
			}
			err := validate(&p, NewValidator())
			t03Expect(t, err, c.code, c.field)
			if err == nil {
				t03Expect(t, validate(&p, NewValidator()), "", "")
			}
		})
	}
}

// t03Repeat is strings.Repeat that fails loudly on absurd sizes.
func t03Repeat(s string, n int) string { return strings.Repeat(s, n) }

// mustCompilePattern compiles an exported *Pattern constant.
func mustCompilePattern(t testing.TB, pattern string) *regexp.Regexp {
	t.Helper()
	re, err := regexp.Compile(pattern)
	if err != nil {
		t.Fatalf("pattern %q: %v", pattern, err)
	}
	return re
}
