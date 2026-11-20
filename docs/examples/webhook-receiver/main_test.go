package main

import (
	"bytes"
	"context"
	"encoding/hex"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// The known-answer vector below was produced with openssl, independently of this code:
//
//	printf '%s.%s' "$T" "$BODY" | openssl dgst -sha256 -hmac "$SECRET" -hex
//
// backend/p6t10_docs_test.go checks the same vector against the signer of the server and
// that this file still carries it, so the receiver and Aedes cannot drift apart unnoticed.
const (
	vecSecret  = "0123456789abcdef0123456789abcdef"
	vecOld     = "previous-secret-0123456789abcd"
	vecT       = int64(1763632800)
	vecBody    = `{"event":"join","event_id":"0193a1f2-9e3a-7d4c-9f22-3c4d5e6f7081","api_version":"1","data":{"room_id":"project-alpha","peer_name":"Alice"}}`
	vecEventID = "0193a1f2-9e3a-7d4c-9f22-3c4d5e6f7081" // event_id inside vecBody
	vecMAC     = "417c1bcd573733d0091aaa164b995f18ebf4ca5890ed1d2232e624ebe7e1f4c9"
	vecOldMAC  = "30ec2fcdcd076085722e09386f7c7bc59cf28dcdd831adc365ca6cb0cf940dc4"
)

var vecNow = time.Unix(vecT, 0)

func secrets(s ...string) [][]byte {
	var out [][]byte
	for _, x := range s {
		out = append(out, []byte(x))
	}
	return out
}

func header(t int64, macs ...string) string {
	parts := []string{"t=" + strconv.FormatInt(t, 10)}
	for _, m := range macs {
		parts = append(parts, "v1="+m)
	}
	return strings.Join(parts, ",")
}

func TestSignKnownAnswer(t *testing.T) {
	if got := hex.EncodeToString(sign([]byte(vecSecret), []byte(vecBody), vecT)); got != vecMAC {
		t.Fatalf("sign = %s, want %s", got, vecMAC)
	}
	if got := hex.EncodeToString(sign([]byte(vecOld), []byte(vecBody), vecT)); got != vecOldMAC {
		t.Fatalf("sign(old) = %s, want %s", got, vecOldMAC)
	}
}

func TestVerifySignature(t *testing.T) {
	good := header(vecT, vecMAC)
	flip := vecMAC[:len(vecMAC)-1] + "0"
	if flip == vecMAC {
		flip = vecMAC[:len(vecMAC)-1] + "1"
	}
	tests := []struct {
		name    string
		header  string
		body    string
		secrets [][]byte
		now     time.Time
		want    error
	}{
		{"valid", good, vecBody, secrets(vecSecret), vecNow, nil},
		{"valid, whitespace around entries", " t=" + strconv.FormatInt(vecT, 10) + " , v1=" + vecMAC, vecBody, secrets(vecSecret), vecNow, nil},
		{"rotation: the second secret matches", header(vecT, vecMAC, vecOldMAC), vecBody, secrets(vecOld), vecNow, nil},
		{"rotation: the first secret matches", header(vecT, vecMAC, vecOldMAC), vecBody, secrets(vecSecret, vecOld), vecNow, nil},
		{"unknown scheme next to v1 is ignored", good + ",v2=zz", vecBody, secrets(vecSecret), vecNow, nil},
		{"exactly at the tolerance (past)", good, vecBody, secrets(vecSecret), vecNow.Add(Tolerance), nil},
		{"exactly at the tolerance (future)", good, vecBody, secrets(vecSecret), vecNow.Add(-Tolerance), nil},
		{"one second past the tolerance", good, vecBody, secrets(vecSecret), vecNow.Add(Tolerance + time.Second), ErrSignatureStale},
		{"timestamp in the future", good, vecBody, secrets(vecSecret), vecNow.Add(-Tolerance - time.Second), ErrSignatureStale},
		{"wrong secret", good, vecBody, secrets(vecOld), vecNow, ErrSignatureInvalid},
		{"no secret configured", good, vecBody, nil, vecNow, ErrSignatureInvalid},
		{"tampered body", good, strings.Replace(vecBody, "Alice", "Mallory", 1), secrets(vecSecret), vecNow, ErrSignatureInvalid},
		{"re-encoded body (extra space)", good, strings.Replace(vecBody, ",", ", ", 1), secrets(vecSecret), vecNow, ErrSignatureInvalid},
		{"timestamp altered, MAC kept", header(vecT+1, vecMAC), vecBody, secrets(vecSecret), vecNow, ErrSignatureInvalid},
		{"flipped MAC", header(vecT, flip), vecBody, secrets(vecSecret), vecNow, ErrSignatureInvalid},
		{"shorter MAC", header(vecT, vecMAC[:32]), vecBody, secrets(vecSecret), vecNow, ErrSignatureInvalid},
		{"empty header", "", vecBody, secrets(vecSecret), vecNow, ErrSignatureMissing},
		{"no timestamp", "v1=" + vecMAC, vecBody, secrets(vecSecret), vecNow, ErrSignatureFormat},
		{"no v1", "t=" + strconv.FormatInt(vecT, 10), vecBody, secrets(vecSecret), vecNow, ErrSignatureFormat},
		{"timestamp twice", good + ",t=" + strconv.FormatInt(vecT, 10), vecBody, secrets(vecSecret), vecNow, ErrSignatureFormat},
		{"timestamp not a number", "t=abc,v1=" + vecMAC, vecBody, secrets(vecSecret), vecNow, ErrSignatureFormat},
		{"MAC not hex", "t=" + strconv.FormatInt(vecT, 10) + ",v1=zz", vecBody, secrets(vecSecret), vecNow, ErrSignatureFormat},
		{"entry without =", good + ",oops", vecBody, secrets(vecSecret), vecNow, ErrSignatureFormat},
		{"too many v1 entries", header(vecT, strings.Split(strings.Repeat(vecMAC+" ", maxSignatures+1), " ")[:maxSignatures+1]...), vecBody, secrets(vecSecret), vecNow, ErrSignatureFormat},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			err := VerifySignature(tt.header, []byte(tt.body), tt.secrets, tt.now, Tolerance)
			if !errors.Is(err, tt.want) {
				t.Fatalf("VerifySignature = %v, want %v", err, tt.want)
			}
		})
	}
}

// unsizedBody hides the length of the body so that the limit has to be enforced while reading.
type unsizedBody struct{ io.Reader }

type recorded struct {
	calls int
	ev    Event
}

func newReceiver(rec *recorded, handleErr error) *Receiver {
	return &Receiver{
		Secrets: secrets(vecSecret),
		Now:     func() time.Time { return vecNow },
		Logger:  slog.New(slog.NewTextHandler(io.Discard, nil)),
		Handle: func(_ context.Context, ev Event) error {
			rec.calls++
			rec.ev = ev
			return handleErr
		},
	}
}

func TestReceiverServeHTTP(t *testing.T) {
	good := header(vecT, vecMAC)
	tests := []struct {
		name       string
		method     string
		sig        string
		body       io.Reader
		eventHdr   string
		handleErr  error
		wantStatus int
		wantCalls  int
	}{
		{"accepted", http.MethodPost, good, strings.NewReader(vecBody), "join", nil, http.StatusNoContent, 1},
		{"accepted without X-Aedes-Event", http.MethodPost, good, strings.NewReader(vecBody), "", nil, http.StatusNoContent, 1},
		{"GET", http.MethodGet, good, strings.NewReader(vecBody), "join", nil, http.StatusMethodNotAllowed, 0},
		{"signature missing", http.MethodPost, "", strings.NewReader(vecBody), "join", nil, http.StatusUnauthorized, 0},
		{"signature wrong", http.MethodPost, header(vecT, vecOldMAC), strings.NewReader(vecBody), "join", nil, http.StatusUnauthorized, 0},
		{"signature expired", http.MethodPost, header(vecT-3600, vecMAC), strings.NewReader(vecBody), "join", nil, http.StatusUnauthorized, 0},
		{"body altered after signing", http.MethodPost, good, strings.NewReader(strings.Replace(vecBody, "Alice", "Eve", 1)), "join", nil, http.StatusUnauthorized, 0},
		{"event header disagrees with the signed body", http.MethodPost, good, strings.NewReader(vecBody), "disconnect", nil, http.StatusBadRequest, 0},
		{"body over the limit, length known", http.MethodPost, good, bytes.NewReader(make([]byte, MaxBodyBytes+1)), "join", nil, http.StatusRequestEntityTooLarge, 0},
		{"body over the limit, length unknown", http.MethodPost, good, unsizedBody{bytes.NewReader(make([]byte, MaxBodyBytes+1))}, "join", nil, http.StatusRequestEntityTooLarge, 0},
		{"handler fails: 500 so that Aedes retries", http.MethodPost, good, strings.NewReader(vecBody), "join", errors.New("db down"), http.StatusInternalServerError, 1},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var rec recorded
			rc := newReceiver(&rec, tt.handleErr)
			req := httptest.NewRequest(tt.method, "/aedes", tt.body)
			if tt.sig != "" {
				req.Header.Set(SignatureHeader, tt.sig)
			}
			if tt.eventHdr != "" {
				req.Header.Set(EventHeader, tt.eventHdr)
			}
			req.Header.Set(DeliveryHeader, vecEventID)
			w := httptest.NewRecorder()
			rc.ServeHTTP(w, req)
			if w.Code != tt.wantStatus {
				t.Fatalf("status = %d, want %d (%s)", w.Code, tt.wantStatus, strings.TrimSpace(w.Body.String()))
			}
			if rec.calls != tt.wantCalls {
				t.Fatalf("Handle called %d times, want %d", rec.calls, tt.wantCalls)
			}
		})
	}
}

func TestReceiverPassesTheVerifiedEvent(t *testing.T) {
	var rec recorded
	req := httptest.NewRequest(http.MethodPost, "/aedes", strings.NewReader(vecBody))
	req.Header.Set(SignatureHeader, header(vecT, vecMAC))
	req.Header.Set(DeliveryHeader, vecEventID)
	w := httptest.NewRecorder()
	newReceiver(&rec, nil).ServeHTTP(w, req)
	if w.Code != http.StatusNoContent {
		t.Fatalf("status = %d", w.Code)
	}
	if rec.ev.Event != "join" || rec.ev.EventID != vecEventID || rec.ev.APIVersion != "1" {
		t.Fatalf("unexpected event: %+v", rec.ev)
	}
	if !strings.Contains(string(rec.ev.Data), `"room_id":"project-alpha"`) {
		t.Fatalf("data = %s", rec.ev.Data)
	}
}

// The headers are not signed. A request whose X-Aedes-Delivery or X-Aedes-Event disagrees with the signed body is
// refused: the id to deduplicate on is the event_id of the body, and a replayed body must not pass with a fresh id.
func TestReceiverCrossChecksUnsignedHeaders(t *testing.T) {
	tests := []struct {
		name            string
		delivery, event string
		wantStatus      int
		wantCalls       int
	}{
		{"headers agree with the body", vecEventID, "join", http.StatusNoContent, 1},
		{"headers absent", "", "", http.StatusNoContent, 1},
		{"delivery id differs from event_id (replay with a new id)", "0193a1f2-0000-7000-8000-000000000000", "join", http.StatusBadRequest, 0},
		{"delivery id differs, event agrees", "x", "join", http.StatusBadRequest, 0},
		{"event differs, delivery agrees", vecEventID, "disconnect", http.StatusBadRequest, 0},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var rec recorded
			req := httptest.NewRequest(http.MethodPost, "/aedes", strings.NewReader(vecBody))
			req.Header.Set(SignatureHeader, header(vecT, vecMAC))
			if tt.delivery != "" {
				req.Header.Set(DeliveryHeader, tt.delivery)
			}
			if tt.event != "" {
				req.Header.Set(EventHeader, tt.event)
			}
			w := httptest.NewRecorder()
			newReceiver(&rec, nil).ServeHTTP(w, req)
			if w.Code != tt.wantStatus || rec.calls != tt.wantCalls {
				t.Fatalf("status %d, calls %d; want %d, %d", w.Code, rec.calls, tt.wantStatus, tt.wantCalls)
			}
			if tt.wantCalls == 1 && rec.ev.EventID != vecEventID {
				t.Fatalf("Handle got event_id %q, want the one of the signed body", rec.ev.EventID)
			}
		})
	}
}

// A body that is signed but is not an event is a client error that retrying cannot fix.
func TestReceiverRejectsSignedGarbage(t *testing.T) {
	for _, body := range []string{"", "not json", `{"data":{}}`, `[]`, `{"event":"join","data":{}}`} {
		var rec recorded
		sig := header(vecT, hex.EncodeToString(sign([]byte(vecSecret), []byte(body), vecT)))
		req := httptest.NewRequest(http.MethodPost, "/aedes", strings.NewReader(body))
		req.Header.Set(SignatureHeader, sig)
		w := httptest.NewRecorder()
		newReceiver(&rec, nil).ServeHTTP(w, req)
		if w.Code != http.StatusBadRequest || rec.calls != 0 {
			t.Errorf("body %q: status %d, calls %d; want 400, 0", body, w.Code, rec.calls)
		}
	}
}

// The payloads Aedes sends (golden files of the server) are real bodies, with their own
// whitespace and key order: they verify when signed as they are. Skipped outside the repository.
func TestReceiverAcceptsServerGoldenPayloads(t *testing.T) {
	files, _ := filepath.Glob(filepath.Join("..", "..", "..", "backend", "internal", "webhook", "testdata", "golden", "*.json"))
	if len(files) == 0 {
		t.Skip("backend golden payloads not found (the example was copied out of the repository)")
	}
	for _, f := range files {
		body, err := os.ReadFile(f) // #nosec G304 -- fixed test fixtures
		if err != nil {
			t.Fatal(err)
		}
		var rec recorded
		sig := header(vecT, hex.EncodeToString(sign([]byte(vecSecret), body, vecT)))
		req := httptest.NewRequest(http.MethodPost, "/aedes", bytes.NewReader(body))
		req.Header.Set(SignatureHeader, sig)
		w := httptest.NewRecorder()
		newReceiver(&rec, nil).ServeHTTP(w, req)
		if w.Code != http.StatusNoContent || rec.ev.Event == "" {
			t.Errorf("%s: status %d, event %q", filepath.Base(f), w.Code, rec.ev.Event)
		}
	}
}

func TestParseSecrets(t *testing.T) {
	tests := []struct {
		in      string
		want    int
		wantErr bool
	}{
		{vecSecret, 1, false},
		{vecSecret + ", " + vecOld, 2, false},
		{vecSecret + ",,", 1, false},
		{"", 0, true},
		{" , ", 0, true},
		{"short", 0, true},
		{vecSecret + ",short", 0, true},
	}
	for _, tt := range tests {
		got, err := parseSecrets(tt.in)
		if (err != nil) != tt.wantErr || len(got) != tt.want {
			t.Errorf("parseSecrets(%q) = %d secrets, err %v", tt.in, len(got), err)
		}
	}
}

func TestRunRefusesWithoutSecret(t *testing.T) {
	err := run(context.Background(), func(string) string { return "" }, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err == nil || !strings.Contains(err.Error(), "WEBHOOK_SECRET") {
		t.Fatalf("run without a secret = %v", err)
	}
}

// serve answers a signed request over a real socket and stops with its context: no goroutine
// and no listener is left behind.
func TestServeAnswersAndShutsDown(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	var rec recorded
	rc := newReceiver(&rec, nil)
	rc.Now = nil // real clock: sign with the current time
	mux := http.NewServeMux()
	mux.Handle("/aedes", rc)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- serve(ctx, newServer(ln.Addr().String(), mux), ln) }()

	now := time.Now().Unix()
	sig := header(now, hex.EncodeToString(sign([]byte(vecSecret), []byte(vecBody), now)))
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://"+ln.Addr().String()+"/aedes", strings.NewReader(vecBody))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set(SignatureHeader, sig)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent || rec.calls != 1 {
		t.Fatalf("status %d, calls %d", resp.StatusCode, rec.calls)
	}

	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("serve = %v", err)
		}
	case <-time.After(15 * time.Second):
		t.Fatal("serve did not return after the context ended")
	}
	if c, err := net.DialTimeout("tcp", ln.Addr().String(), time.Second); err == nil {
		_ = c.Close()
		t.Fatal("the listener is still open after shutdown")
	}
}
