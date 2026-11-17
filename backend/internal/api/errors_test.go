package api

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

type t04Buf struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (w *t04Buf) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.b.Write(p)
}

func (w *t04Buf) String() string {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.b.String()
}

func t04Logger() (*slog.Logger, *t04Buf) {
	buf := &t04Buf{}
	return logging.New(config.LogConfig{Level: "debug", Format: "json"}, buf), buf
}

func t04Req(t *testing.T) *http.Request {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/x", nil)
	return req.WithContext(logging.WithRequestID(req.Context(), "0193a1f2-aa01-7b2a-9f00-1a2b3c4d5e6f"))
}

func TestErrorMappingIsTotal(t *testing.T) {
	codes := protocol.ErrorCodes()
	if len(codes) == 0 {
		t.Fatal("empty registry")
	}
	for _, c := range codes {
		st, ok := statusByCode[c]
		if !ok {
			t.Errorf("registry code %q has no HTTP status in the table", c)
			continue
		}
		if st < 400 || st > 599 {
			t.Errorf("%q maps to %d: an error code must map to 4xx or 5xx", c, st)
		}
		if StatusOf(c) != st {
			t.Errorf("StatusOf(%q) = %d, table says %d", c, StatusOf(c), st)
		}
	}
	// No stale entries: the table is exactly the registry.
	reg := map[protocol.ErrorCode]bool{}
	for _, c := range codes {
		reg[c] = true
	}
	for c := range statusByCode {
		if !reg[c] {
			t.Errorf("table entry %q is not in the registry", c)
		}
	}
	if len(statusByCode) != len(codes) {
		t.Errorf("table has %d entries, registry has %d codes", len(statusByCode), len(codes))
	}
}

func TestErrorMappingUnknownCodeIs500(t *testing.T) {
	for _, c := range []protocol.ErrorCode{"", "nope", "client.timeout", "room.FULL"} {
		if got := StatusOf(c); got != http.StatusInternalServerError {
			t.Errorf("StatusOf(%q) = %d, want 500", c, got)
		}
	}
}

// The statuses of [01] 6.1, written out: a change of the table that contradicts
// the spec fails here even without access to the spec files.
func TestErrorMappingStatuses(t *testing.T) {
	want := map[int][]protocol.ErrorCode{
		400: {"protocol.bad_json", "protocol.invalid_envelope", "protocol.invalid_payload", "room.invalid_id", "player.invalid_url", "file.invalid_name", "ai.byok_url_rejected", "api.bad_request"},
		401: {"auth.unauthorized", "auth.ticket_invalid", "auth.invalid_api_key", "auth.token_expired", "auth.login_failed", "slack.signature_invalid", "mattermost.token_invalid"},
		403: {"auth.forbidden", "auth.room_not_allowed", "room.not_joined", "peer.name_locked", "api.endpoint_disabled", "auth.ip_not_allowed", "ai.byok_disabled", "ai.role_not_allowed"},
		404: {"room.not_found", "poll.not_found", "wb.not_found", "annotate.not_found", "peer.not_found", "breakout.room_not_found", "api.not_found", "ai.provider_unknown"},
		409: {"room.already_joined", "room.name_taken", "annotate.exists", "breakout.already_open"},
		413: {"protocol.too_large", "wb.too_large", "file.too_large", "api.payload_too_large"},
		415: {"api.unsupported_media_type", "transcribe.bad_audio"},
		422: {"api.validation_failed", "ai.field_not_allowed", "ai.model_not_allowed", "ai.upstream_rejected", "ai.content_rejected", "translate.unsupported_language"},
		429: {"rate.limited", "room.password_blocked", "ai.quota_exceeded", "ai.budget_exceeded", "ai.upstream_rate_limited", "auth.login_blocked"},
		500: {"internal"},
		502: {"ai.upstream_unavailable", "ai.upstream_unauthorized", "ai.upstream_redirect", "ai.upstream_response_too_large", "ai.upstream_bad_response", "gif.upstream_error"},
		503: {"server.busy", "server.shutting_down", "server.unavailable", "ai.disabled", "ai.capability_disabled", "transcribe.disabled", "gif.disabled", "turn.disabled", "feature.disabled"},
		504: {"ai.upstream_timeout"},
	}
	for status, codes := range want {
		for _, c := range codes {
			if got := StatusOf(c); got != status {
				t.Errorf("StatusOf(%q) = %d, want %d", c, got, status)
			}
		}
	}
	for _, c := range protocol.ErrorCodes() {
		if strings.HasSuffix(string(c), ".not_found") && StatusOf(c) != 404 {
			t.Errorf("%q: every *.not_found is 404, got %d", c, StatusOf(c))
		}
	}
}

// With the spec at hand (AEDES_SPEC_DIR, D-08), the table of [01] 6.1 is read
// from the document and checked row by row.
func TestErrorMappingMatchesSpec(t *testing.T) {
	dir := os.Getenv("AEDES_SPEC_DIR")
	if dir == "" {
		t.Skip("AEDES_SPEC_DIR is not set")
	}
	raw, err := os.ReadFile(filepath.Join(dir, "01-SYSTEM-ARCHITECTURE.md"))
	if err != nil {
		t.Skipf("spec not readable: %v", err)
	}
	_, after, ok := strings.Cut(string(raw), "**HTTP status mapping**")
	if !ok {
		t.Fatal("the HTTP status mapping table is gone from [01] 6.1")
	}
	table, _, _ := strings.Cut(after, "**Room denial reasons**")
	// [01] 6.1 lists these under 502 "exact upstream mapping normative in [03]";
	// [03] 3 (upstream error mapping) says otherwise and prevails.
	deferredTo03 := map[string]int{"ai.upstream_rejected": 422}
	code := regexp.MustCompile("`([a-z*]+(?:\\.[a-z_*]+)*)`")
	rows := 0
	for _, line := range strings.Split(table, "\n") {
		cells := strings.Split(line, "|")
		if len(cells) < 4 {
			continue
		}
		status, err := strconv.Atoi(strings.TrimSpace(cells[len(cells)-2]))
		if err != nil {
			continue
		}
		rows++
		for _, m := range code.FindAllStringSubmatch(cells[1], -1) {
			c := m[1]
			if want, ok := deferredTo03[c]; ok {
				if got := StatusOf(protocol.ErrorCode(c)); got != want {
					t.Errorf("%s: [03] says %d, table has %d", c, want, got)
				}
				continue
			}
			switch {
			case strings.HasPrefix(c, "*."):
				for _, rc := range protocol.ErrorCodes() {
					if strings.HasSuffix(string(rc), c[1:]) && StatusOf(rc) != status {
						t.Errorf("%s: spec says %d (%s), table has %d", rc, status, c, StatusOf(rc))
					}
				}
			case c == "internal" || protocol.ErrorCode(c).Valid():
				if got := StatusOf(protocol.ErrorCode(c)); got != status {
					t.Errorf("%s: spec says %d, table has %d", c, status, got)
				}
			}
		}
	}
	if rows < 8 {
		t.Fatalf("parsed only %d rows of the status table", rows)
	}
}

func decodeBody(t *testing.T, rec *httptest.ResponseRecorder) map[string]any {
	t.Helper()
	if ct := rec.Header().Get("Content-Type"); ct != "application/json; charset=utf-8" {
		t.Fatalf("Content-Type = %q", ct)
	}
	var m map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &m); err != nil {
		t.Fatalf("body is not JSON: %v: %s", err, rec.Body)
	}
	return m
}

func TestWriteErrorFlatBody(t *testing.T) {
	rec := httptest.NewRecorder()
	WriteError(rec, t04Req(t), protocol.CodeAPIValidationFailed, "temperature must be between 0 and 2.", map[string]any{"field": "temperature"})

	if rec.Code != 422 {
		t.Fatalf("status = %d", rec.Code)
	}
	m := decodeBody(t, rec)
	want := map[string]any{
		"code": "api.validation_failed", "message": "temperature must be between 0 and 2.",
		"details": map[string]any{"field": "temperature"}, "requestId": "0193a1f2-aa01-7b2a-9f00-1a2b3c4d5e6f",
	}
	if fmt.Sprint(m) != fmt.Sprint(want) {
		t.Fatalf("body = %v, want %v", m, want)
	}
	if _, has := m["error"]; has {
		t.Fatal("the deprecated `error` mirror belongs to the legacy routes only")
	}
	if rec.Header().Get("Cache-Control") != "no-store" || rec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("headers = %v", rec.Header())
	}
}

func TestWriteErrorOmitsEmptyDetails(t *testing.T) {
	rec := httptest.NewRecorder()
	WriteError(rec, t04Req(t), protocol.CodeAPINotFound, "Not found.", nil)
	if _, has := decodeBody(t, rec)["details"]; has {
		t.Fatalf("details must be omitted when empty: %s", rec.Body)
	}
}

func TestWriteErrorLegacyMirror(t *testing.T) {
	rec := httptest.NewRecorder()
	WriteError(rec, t04Req(t), protocol.CodeAuthInvalidAPIKey, "Invalid API key.", nil, WithLegacyError())
	m := decodeBody(t, rec)
	if m["error"] != "Invalid API key." || m["message"] != "Invalid API key." || m["code"] != "auth.invalid_api_key" {
		t.Fatalf("body = %v", m)
	}
	if rec.Code != 401 || rec.Header().Get("WWW-Authenticate") != "Bearer" {
		t.Fatalf("status %d, WWW-Authenticate %q", rec.Code, rec.Header().Get("WWW-Authenticate"))
	}
}

func TestWriteErrorEveryRegistryCode(t *testing.T) {
	for _, c := range protocol.ErrorCodes() {
		rec := httptest.NewRecorder()
		WriteError(rec, t04Req(t), c, "Some fixed message.", map[string]any{"k": 1})
		m := decodeBody(t, rec)
		if rec.Code != StatusOf(c) || m["code"] != string(c) || m["requestId"] == "" {
			t.Errorf("%s: status %d body %v", c, rec.Code, m)
		}
	}
}

func TestWriteErrorNeverLeaksInternalMessages(t *testing.T) {
	const canary = "CANARY-pq://user:pass@10.0.0.5/db"
	cases := map[string]protocol.ErrorCode{
		"explicit internal":   protocol.CodeInternal,
		"unregistered":        "db.connection_failed",
		"client-only":         protocol.CodeClientTimeout,
		"empty":               "",
		"almost registered":   "room.FULL",
		"wrong-case internal": "Internal",
	}
	for name, code := range cases {
		t.Run(name, func(t *testing.T) {
			rec := httptest.NewRecorder()
			WriteError(rec, t04Req(t), code, "connect "+canary, map[string]any{"dsn": canary})
			m := decodeBody(t, rec)
			if rec.Code != 500 || m["code"] != "internal" || m["message"] != "internal error" {
				t.Fatalf("got %d %v, want 500 internal with the fixed message", rec.Code, m)
			}
			if _, has := m["details"]; has {
				t.Fatalf("internal errors carry no details: %v", m)
			}
			if strings.Contains(rec.Body.String(), "CANARY") {
				t.Fatalf("internal text leaked: %s", rec.Body)
			}
		})
	}
}

func TestWriteErrorScrubsAndClipsTheMessage(t *testing.T) {
	rec := httptest.NewRecorder()
	WriteError(rec, t04Req(t), protocol.CodeAPIBadRequest, "upstream said: Bearer abcdef.ghijkl.mnopqr and password=hunter2xyz", nil)
	if s := rec.Body.String(); strings.Contains(s, "hunter2xyz") || strings.Contains(s, "abcdef.ghijkl") {
		t.Fatalf("credentials left in the message: %s", s)
	}

	rec = httptest.NewRecorder()
	WriteError(rec, t04Req(t), protocol.CodeAPIBadRequest, strings.Repeat("é", 400), nil) // 800 bytes
	msg, _ := decodeBody(t, rec)["message"].(string)
	if len(msg) > MaxMessageLen || len(msg) < MaxMessageLen-1 || strings.ContainsRune(msg, '�') {
		t.Fatalf("message has %d bytes, want at most %d on a rune boundary", len(msg), MaxMessageLen)
	}

	rec = httptest.NewRecorder()
	WriteError(rec, t04Req(t), protocol.CodeAPINotFound, "", nil)
	if got := decodeBody(t, rec)["message"]; got != "Not Found" {
		t.Fatalf("an empty message falls back to the status text, got %v", got)
	}

	rec = httptest.NewRecorder()
	WriteError(rec, t04Req(t), protocol.CodeAPIBadRequest, "bad \xff byte", nil)
	if !json.Valid(rec.Body.Bytes()) {
		t.Fatalf("invalid UTF-8 broke the body: %q", rec.Body)
	}
}

func TestWriteErrorWithStatus(t *testing.T) {
	cases := []struct {
		name string
		code protocol.ErrorCode
		opt  ErrorOption
		want int
	}{
		{"role not allowed in a chat message is 422", protocol.CodeAIRoleNotAllowed, WithStatus(422), 422},
		{"default stays", protocol.CodeAIRoleNotAllowed, nil, 403},
		{"a 2xx is ignored", protocol.CodeAIRoleNotAllowed, WithStatus(200), 403},
		{"a 3xx is ignored", protocol.CodeAIRoleNotAllowed, WithStatus(302), 403},
		{"internal cannot be re-statused", protocol.CodeInternal, WithStatus(400), 500},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := httptest.NewRecorder()
			var opts []ErrorOption
			if tc.opt != nil {
				opts = append(opts, tc.opt)
			}
			WriteError(rec, t04Req(t), tc.code, "x", nil, opts...)
			if rec.Code != tc.want {
				t.Fatalf("status = %d, want %d", rec.Code, tc.want)
			}
		})
	}
}

func TestWriteErrorKeepsCallerHeaders(t *testing.T) {
	rec := httptest.NewRecorder()
	rec.Header().Set("Retry-After", "7")
	rec.Header().Set("RateLimit-Limit", "10")
	WriteError(rec, t04Req(t), protocol.CodeRateLimited, "Too many requests.", map[string]any{"retryAfterMs": 7000})
	if rec.Code != 429 || rec.Header().Get("Retry-After") != "7" || rec.Header().Get("RateLimit-Limit") != "10" {
		t.Fatalf("status %d headers %v", rec.Code, rec.Header())
	}
}

func TestWriteErrorRequestID(t *testing.T) {
	// From the context (the middleware's value) ...
	rec := httptest.NewRecorder()
	WriteError(rec, t04Req(t), protocol.CodeAPINotFound, "x", nil)
	if got := decodeBody(t, rec)["requestId"]; got != "0193a1f2-aa01-7b2a-9f00-1a2b3c4d5e6f" {
		t.Fatalf("requestId = %v", got)
	}
	// ... else from the response header ...
	rec = httptest.NewRecorder()
	rec.Header().Set("X-Request-Id", "from-header-123")
	WriteError(rec, httptest.NewRequest("GET", "/", nil), protocol.CodeAPINotFound, "x", nil)
	if got := decodeBody(t, rec)["requestId"]; got != "from-header-123" {
		t.Fatalf("requestId = %v", got)
	}
	// ... else a fresh one, never empty, also in the header.
	rec = httptest.NewRecorder()
	WriteError(rec, httptest.NewRequest("GET", "/", nil), protocol.CodeAPINotFound, "x", nil)
	id, _ := decodeBody(t, rec)["requestId"].(string)
	if len(id) != 32 || rec.Header().Get("X-Request-Id") != id {
		t.Fatalf("requestId %q, header %q", id, rec.Header().Get("X-Request-Id"))
	}
}

func TestWriteErrorSurvivesUnencodableDetails(t *testing.T) {
	rec := httptest.NewRecorder()
	WriteError(rec, t04Req(t), protocol.CodeAPIBadRequest, "x", map[string]any{"c": make(chan int)})
	m := decodeBody(t, rec)
	if rec.Code != 400 || m["code"] != "api.bad_request" {
		t.Fatalf("got %d %v", rec.Code, m)
	}
	if _, has := m["details"]; has {
		t.Fatal("unencodable details must be dropped")
	}
}

func TestWriteErrorFrom(t *testing.T) {
	const canary = "CANARY-secret-leak"
	cases := []struct {
		name       string
		err        error
		status     int
		code       string
		details    map[string]any
		retryAfter string
		logged     bool
	}{
		{"coded error keeps code and message", protocol.NewError(protocol.CodeRoomInvalidID, "", "Room id is not valid."), 400, "room.invalid_id", nil, "", false},
		{"field becomes details.field", protocol.NewError(protocol.CodeAPIBadRequest, "temperature", "Bad."), 400, "api.bad_request", map[string]any{"field": "temperature"}, "", false},
		{"wrapped coded error", fmt.Errorf("load room: %w", protocol.NewError(protocol.CodeRoomNotFound, "", "Room not found.")), 404, "room.not_found", nil, "", false},
		{"retryAfterMs and Retry-After", &protocol.CodedError{Code: protocol.CodeRateLimited, Message: "Slow down.", RetryAfterMs: 1500}, 429, "rate.limited", map[string]any{"retryAfterMs": float64(1500)}, "2", false},
		{"body over the limit", &http.MaxBytesError{Limit: 1024}, 413, "api.payload_too_large", map[string]any{"maxBytes": float64(1024)}, "", false},
		{"wrapped body over the limit", fmt.Errorf("read: %w", &http.MaxBytesError{Limit: 5}), 413, "api.payload_too_large", map[string]any{"maxBytes": float64(5)}, "", false},
		{"plain error", errors.New("pq: password authentication failed for " + canary), 500, "internal", nil, "", true},
		{"nil error", nil, 500, "internal", nil, "", true},
		{"coded internal hides its message", protocol.NewError(protocol.CodeInternal, "", "stack "+canary), 500, "internal", nil, "", true},
		{"unregistered code", &protocol.CodedError{Code: "x.y", Message: canary}, 500, "internal", nil, "", true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			logger, buf := t04Logger()
			rec := httptest.NewRecorder()
			WriteErrorFrom(rec, t04Req(t), logger, tc.err)
			m := decodeBody(t, rec)
			if rec.Code != tc.status || m["code"] != tc.code {
				t.Fatalf("got %d %v, want %d %s", rec.Code, m, tc.status, tc.code)
			}
			if (tc.details != nil || m["details"] != nil) && fmt.Sprint(m["details"]) != fmt.Sprint(tc.details) {
				t.Fatalf("details = %v, want %v", m["details"], tc.details)
			}
			if rec.Header().Get("Retry-After") != tc.retryAfter {
				t.Fatalf("Retry-After = %q, want %q", rec.Header().Get("Retry-After"), tc.retryAfter)
			}
			if strings.Contains(rec.Body.String(), "CANARY") {
				t.Fatalf("error text reached the client: %s", rec.Body)
			}
			if tc.logged != (buf.String() != "") {
				t.Fatalf("logged = %v, want %v: %s", buf.String() != "", tc.logged, buf.String())
			}
			if tc.logged && !strings.Contains(buf.String(), `"request_id":"0193a1f2-aa01-7b2a-9f00-1a2b3c4d5e6f"`) {
				t.Fatalf("log line lacks the request id: %s", buf.String())
			}
		})
	}
}

func TestWriteErrorFromDoesNotKeepLegacyUnlessAsked(t *testing.T) {
	rec := httptest.NewRecorder()
	WriteErrorFrom(rec, t04Req(t), nil, protocol.NewError(protocol.CodeAPIBadRequest, "", "Bad."), WithLegacyError())
	if decodeBody(t, rec)["error"] != "Bad." {
		t.Fatalf("legacy option not forwarded: %s", rec.Body)
	}
}

func TestWriteErrorLegacyRoutesGetTheMirrorAutomatically(t *testing.T) {
	for path, want := range map[string]bool{"/api/v1/stats": true, "/api/v1/activeRooms": true, "/api/v1/ai/providers": false} {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest("GET", path, nil)
		WriteError(rec, req, protocol.CodeRateLimited, "Slow down.", nil)
		if got := decodeBody(t, rec)["error"] == "Slow down."; got != want {
			t.Errorf("%s: mirror = %v, want %v", path, got, want)
		}
	}
}

func TestWriteErrorWithRetryAfter(t *testing.T) {
	orig := map[string]any{"scope": "peer"}
	rec := httptest.NewRecorder()
	WriteError(rec, t04Req(t), protocol.CodeRateLimited, "Slow down.", orig, WithRetryAfter(1500*time.Millisecond))
	m := decodeBody(t, rec)
	d, _ := m["details"].(map[string]any)
	if rec.Header().Get("Retry-After") != "2" || d["retryAfterMs"] != float64(1500) || d["scope"] != "peer" {
		t.Fatalf("header %q body %v", rec.Header().Get("Retry-After"), m)
	}
	if _, mutated := orig["retryAfterMs"]; mutated {
		t.Fatal("the caller's details map was mutated")
	}
	rec = httptest.NewRecorder()
	WriteError(rec, t04Req(t), protocol.CodeRateLimited, "Slow down.", nil)
	if rec.Header().Get("Retry-After") != "" || strings.Contains(rec.Body.String(), "retryAfterMs") {
		t.Fatal("rate.limited must not add Retry-After on its own")
	}
	rec = httptest.NewRecorder()
	WriteError(rec, t04Req(t), protocol.CodeRateLimited, "x", nil, WithRetryAfter(-time.Second))
	if rec.Header().Get("Retry-After") != "" {
		t.Fatal("a non-positive duration is ignored")
	}
}
