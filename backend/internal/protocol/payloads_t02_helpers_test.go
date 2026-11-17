package protocol

import (
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"testing"
)

// Helpers of the P2-T02 payload tests (session, room, lobby, peer, moderation,
// webrtc, chat, caption). Every identifier starts with t02 so that the tests of
// parallel tasks in this package cannot collide with them.

const (
	t02Peer1 = "01937a10-aa01-7f00-9abc-000000000001"
	t02Peer2 = "01937a11-bb02-7f00-9abc-000000000002"
	t02Peer3 = "01937a12-cc03-7f00-8abc-000000000003"
	t02Msg1  = "01937a2e-5c1b-7c3a-9f12-6d0e4b8a1c22"
	t02UUID4 = "6ba7b810-9dad-41d1-80b4-00c04fd430c8" // a valid UUID that is not a UUIDv7
	// t02Token is a canonical 43-character base64url string (32 zero bytes).
	t02Token = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
	t02JWT   = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJwIn0.c2lnbmF0dXJl"
)

// t02Del, as the value of a mutation, removes the key.
type t02Del struct{}

// t02Mut marshals base, applies the mutations and returns the JSON text. The
// mutations are alternating path, value arguments; a path is dot separated and
// numeric segments index arrays ("peers.0.role").
func t02Mut(t *testing.T, base any, kv ...any) string {
	t.Helper()
	raw, err := json.Marshal(base)
	if err != nil {
		t.Fatal(err)
	}
	var doc any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	for i := 0; i+1 < len(kv); i += 2 {
		path, _ := kv[i].(string)
		doc = t02Set(t, doc, strings.Split(path, "."), kv[i+1])
	}
	out, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	return string(out)
}

func t02Set(t *testing.T, node any, path []string, val any) any {
	t.Helper()
	seg := path[0]
	switch n := node.(type) {
	case map[string]any:
		if len(path) == 1 {
			if _, del := val.(t02Del); del {
				delete(n, seg)
			} else {
				n[seg] = val
			}
			return n
		}
		child, ok := n[seg]
		if !ok {
			child = map[string]any{}
		}
		n[seg] = t02Set(t, child, path[1:], val)
		return n
	case []any:
		i, err := strconv.Atoi(seg)
		if err != nil || i < 0 || i >= len(n) {
			t.Fatalf("bad array index %q", seg)
		}
		if len(path) == 1 {
			n[i] = val
			return n
		}
		n[i] = t02Set(t, n[i], path[1:], val)
		return n
	}
	t.Fatalf("cannot descend into %T at %q", node, seg)
	return nil
}

// t02Case is one row of a table: the payload JSON and the expected outcome.
type t02Case struct {
	name  string
	in    string
	field string    // "" = valid; "-" = the JSON must not even decode; else the expected JSON pointer
	code  ErrorCode // expected code when field is a pointer; empty means protocol.invalid_payload
}

// t02Check decodes every row into a T, runs Validate and compares the outcome. A
// valid row must also survive a round trip: the normalised value, encoded and
// validated again, is accepted unchanged (idempotence of the in-place normalisation).
func t02Check[T any, PT interface {
	*T
	Validate(*Validator) error
}](t *testing.T, rows []t02Case) {
	t.Helper()
	for _, tc := range rows {
		t.Run(tc.name, func(t *testing.T) {
			var p T
			decErr := json.Unmarshal([]byte(tc.in), &p)
			if tc.field == "-" {
				if decErr == nil {
					t.Fatalf("decoded without error, want a decode error: %s", tc.in)
				}
				return
			}
			if decErr != nil {
				t.Fatalf("decode: %v", decErr)
			}
			err := PT(&p).Validate(NewValidator())
			if tc.field == "" {
				if err != nil {
					t.Fatalf("valid payload rejected: %v\n%s", err, tc.in)
				}
				enc, mErr := json.Marshal(p)
				if mErr != nil {
					t.Fatal(mErr)
				}
				var q T
				if uErr := json.Unmarshal(enc, &q); uErr != nil {
					t.Fatal(uErr)
				}
				if err := PT(&q).Validate(NewValidator()); err != nil {
					t.Fatalf("normalised payload rejected on the second pass: %v", err)
				}
				enc2, _ := json.Marshal(q)
				if string(enc) != string(enc2) {
					t.Fatalf("normalisation is not idempotent:\n%s\n%s", enc, enc2)
				}
				return
			}
			if err == nil {
				t.Fatalf("invalid payload accepted: %s", tc.in)
			}
			var ce *CodedError
			if !errors.As(err, &ce) {
				t.Fatalf("error %v is not a CodedError", err)
			}
			want := tc.code
			if want == "" {
				want = CodeProtocolInvalidPayload
			}
			if ce.Code != want || ce.Field != tc.field {
				t.Fatalf("got code=%q field=%q, want code=%q field=%q (%s)", ce.Code, ce.Field, want, tc.field, ce.Message)
			}
		})
	}
}

// t02Repeat returns s repeated n times.
func t02Repeat(s string, n int) string { return strings.Repeat(s, n) }

// t02Ptr returns a pointer to v.
func t02Ptr[T any](v T) *T { return &v }

// t02Unmarshal decodes a JSON text into v.
func t02Unmarshal(s string, v any) error { return json.Unmarshal([]byte(s), v) }

// t02UEsc is a backslash and "u": the start of a JSON unicode escape.
const t02UEsc = "\\" + "u"

// t02CheckInv is t02Check for the derived rules of a server to client struct: every
// row must pass Validate (the rules written in 02), and CheckInvariants then
// accepts it (field "") or rejects it at the given JSON pointer.
func t02CheckInv[T any, PT interface {
	*T
	Validate(*Validator) error
	CheckInvariants(*Validator) error
}](t *testing.T, rows []t02Case) {
	t.Helper()
	for _, tc := range rows {
		t.Run(tc.name, func(t *testing.T) {
			var p T
			if err := json.Unmarshal([]byte(tc.in), &p); err != nil {
				t.Fatalf("decode: %v", err)
			}
			if err := PT(&p).Validate(NewValidator()); err != nil {
				t.Fatalf("Validate must accept a row that only breaks an invariant: %v\n%s", err, tc.in)
			}
			err := PT(&p).CheckInvariants(NewValidator())
			if tc.field == "" {
				if err != nil {
					t.Fatalf("invariants rejected a valid payload: %v\n%s", err, tc.in)
				}
				return
			}
			var ce *CodedError
			if !errors.As(err, &ce) {
				t.Fatalf("got %v, want an invariant error at %s\n%s", err, tc.field, tc.in)
			}
			want := tc.code
			if want == "" {
				want = CodeProtocolInvalidPayload
			}
			if ce.Code != want || ce.Field != tc.field {
				t.Fatalf("got code=%q field=%q, want code=%q field=%q", ce.Code, ce.Field, want, tc.field)
			}
		})
	}
}
