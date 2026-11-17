package middleware

import (
	"bytes"
	"errors"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
)

var t04UUIDv7 = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)

func TestRequestIDGeneratesUUIDv7(t *testing.T) {
	var seen string
	h := RequestID()(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen = logging.RequestID(r.Context())
	}))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/", nil))

	got := rec.Header().Get(HeaderRequestID)
	if !t04UUIDv7.MatchString(got) {
		t.Fatalf("response id %q is not a UUIDv7", got)
	}
	if seen != got {
		t.Fatalf("context id %q differs from the response header %q", seen, got)
	}
}

func TestRequestIDEchoesAcceptableInbound(t *testing.T) {
	cases := []struct {
		name, in string
		keep     bool
	}{
		{"uuid", "0193a1f2-aa01-7b2a-9f00-1a2b3c4d5e6f", true},
		{"nginx hex", "0123456789abcdef0123456789abcdef", true},
		{"dotted token", "proxy.req_1-2", true},
		{"max length", strings.Repeat("a", 64), true},
		{"too short", "abc", false},
		{"empty", "", false},
		{"too long", strings.Repeat("a", 65), false},
		{"space", "abcd efgh", false},
		{"html", "<script>alert1</script>", false},
		{"unicode", "idididé1", false},
		{"percent", "abc%0d%0aSet", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var seen string
			h := RequestID()(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				seen = logging.RequestID(r.Context())
			}))
			req := httptest.NewRequest(http.MethodGet, "/", nil)
			req.Header.Set(HeaderRequestID, tc.in)
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)

			got := rec.Header().Get(HeaderRequestID)
			if tc.keep && got != tc.in {
				t.Fatalf("acceptable id %q was replaced by %q", tc.in, got)
			}
			if !tc.keep && (got == tc.in || !t04UUIDv7.MatchString(got)) {
				t.Fatalf("unacceptable id %q gave %q, want a fresh UUIDv7", tc.in, got)
			}
			if seen != got {
				t.Fatalf("context id %q differs from the header %q", seen, got)
			}
		})
	}
}

func TestRequestIDIsSetBeforeTheHandlerAndUnique(t *testing.T) {
	ids := map[string]bool{}
	h := RequestID()(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if w.Header().Get(HeaderRequestID) == "" {
			t.Error("the header must exist before the handler writes")
		}
	}))
	for range 200 {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/", nil))
		id := rec.Header().Get(HeaderRequestID)
		if ids[id] {
			t.Fatalf("duplicate id %q", id)
		}
		ids[id] = true
	}
}

func TestRequestIDUUIDv7Layout(t *testing.T) {
	now := time.UnixMilli(0x0193a1f2aa01)
	rnd := bytes.NewReader([]byte{0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff})
	got, err := logging.NewIDAt(now, rnd)
	if err != nil {
		t.Fatal(err)
	}
	// 48-bit timestamp, version 7 in the 13th nibble, variant 10 in the 17th.
	if want := "0193a1f2-aa01-7fff-bfff-ffffffffffff"; got != want {
		t.Fatalf("newUUIDv7 = %q, want %q", got, want)
	}
	if _, err := logging.NewIDAt(now, bytes.NewReader([]byte{1, 2})); err == nil {
		t.Fatal("a short random source must be an error")
	}
	if _, err := logging.NewIDAt(now, errReader{}); err == nil {
		t.Fatal("a failing random source must be an error")
	}
}

type errReader struct{}

func (errReader) Read([]byte) (int, error) { return 0, errors.New("no entropy") }

func TestRequestIDSortsByTime(t *testing.T) {
	a, _ := logging.NewIDAt(time.UnixMilli(1_700_000_000_000), bytes.NewReader(make([]byte, 10)))
	b, _ := logging.NewIDAt(time.UnixMilli(1_700_000_000_001), bytes.NewReader(make([]byte, 10)))
	if a >= b {
		t.Fatalf("ids must sort by creation time: %q !< %q", a, b)
	}
}
