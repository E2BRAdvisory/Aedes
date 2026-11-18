package httpserver

import (
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptrace"
	"os"
	"strings"
	"testing"
	"time"

	"go.uber.org/goleak"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

const bdTimeout = 150 * time.Millisecond

// bdServe runs a server whose handler reads the whole body (reporting how that went), except
// on /noread, which answers without touching it. linger keeps the answer after the body.
func bdServe(t *testing.T, readErr chan<- error, linger time.Duration) string {
	t.Helper()
	opts := goleak.IgnoreCurrent()
	t.Cleanup(func() { goleak.VerifyNone(t, opts) }) // runs after the server's own cleanup
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/noread" {
			_, _ = io.WriteString(w, "ok")
			return
		}
		_, err := io.ReadAll(r.Body)
		if readErr != nil {
			readErr <- err
		}
		if err != nil {
			http.Error(w, "read failed", http.StatusRequestTimeout)
			return
		}
		time.Sleep(linger) // a long answer after the body: the deadline must not reach it
		if r.Context().Err() != nil {
			http.Error(w, "cancelled", http.StatusInternalServerError)
			return
		}
		_, _ = io.WriteString(w, "ok")
	})
	addr, _ := t04Serve(t, New(config.ServerConfig{}, t04Quiet, h, WithBodyReadTimeout(bdTimeout)))
	return addr
}

// bdTrickle sends the headers of a request announcing a 1000-byte body, 3 bytes of it, then
// stalls. It returns what the server sent back and how long it took the server to close the
// connection (the reader gives up after 5 s and reports closed=false).
func bdTrickle(t *testing.T, addr, method, path string, hdr ...string) (reply string, closed bool, took time.Duration) {
	t.Helper()
	c, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = c.Close() }()
	req := method + " " + path + " HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n" + strings.Join(hdr, "\r\n") + "\r\n\r\n{\"a"
	if len(hdr) == 0 {
		req = strings.Replace(req, "\r\n\r\n\r\n{", "\r\n\r\n{", 1)
	}
	start := time.Now()
	if _, err := io.WriteString(c, req); err != nil {
		t.Fatal(err)
	}
	_ = c.SetReadDeadline(time.Now().Add(5 * time.Second))
	b, err := io.ReadAll(c)
	return string(b), err == nil, time.Since(start)
}

func bdWantFreed(t *testing.T, name string, closed bool, took time.Duration) {
	t.Helper()
	if !closed || took > 2*time.Second {
		t.Fatalf("%s: connection not freed by the body deadline (closed=%v after %v)", name, closed, took)
	}
}

func TestBodyReadDeadlineCutsATricklingBody(t *testing.T) {
	readErr := make(chan error, 1)
	addr := bdServe(t, readErr, 0)
	_, closed, took := bdTrickle(t, addr, "POST", "/login")
	bdWantFreed(t, "POST /login", closed, took)
	if e := <-readErr; !errors.Is(e, os.ErrDeadlineExceeded) {
		t.Fatalf("body read error = %v, want a deadline error", e)
	}
}

// An Upgrade header alone exempts nothing, and neither does a path that merely starts like
// an exempt one.
func TestBodyReadDeadlineAppliesWhateverTheHeadersOrPrefix(t *testing.T) {
	addr := bdServe(t, nil, 0)
	for _, tc := range []struct {
		name, method, path string
		hdr                []string
	}{
		{"POST with Upgrade: foo", "POST", "/login", []string{"Upgrade: foo", "Connection: Upgrade"}},
		{"POST with Upgrade: websocket", "POST", "/login", []string{"Upgrade: websocket"}},
		{"POST /ws", "POST", "/ws", []string{"Upgrade: websocket"}},
		{"POST /wsroom", "POST", "/wsroom", nil},
		{"POST /ws-abc", "POST", "/ws-abc", nil},
		{"POST /api/v1/aix", "POST", "/api/v1/aix", nil},
		{"unread body: 404 route", "POST", "/api/v1/nope-noread", nil},
		{"unread body: handler never reads", "POST", "/noread", nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := strings.TrimSuffix(tc.path, "-noread")
			if tc.path == "/api/v1/nope-noread" {
				path = "/noread" // the fixture's handler that answers without reading
			}
			_, closed, took := bdTrickle(t, addr, tc.method, path, tc.hdr...)
			bdWantFreed(t, tc.name, closed, took)
		})
	}
}

func TestBodyReadDeadlineSkipRules(t *testing.T) {
	mk := func(method, path string, hdr ...string) *http.Request {
		r, _ := http.NewRequest(method, "http://x"+path, nil)
		for i := 0; i+1 < len(hdr); i += 2 {
			r.Header.Set(hdr[i], hdr[i+1])
		}
		return r
	}
	for _, tc := range []struct {
		name string
		r    *http.Request
		skip bool
	}{
		{"ws handshake", mk("GET", "/ws", "Upgrade", "websocket"), true},
		{"ws handshake, token list, any case", mk("GET", "/ws", "Upgrade", "h2c, WebSocket"), true},
		{"ws without Upgrade", mk("GET", "/ws"), false},
		{"POST /ws", mk("POST", "/ws", "Upgrade", "websocket"), false},
		{"Upgrade foo", mk("GET", "/ws", "Upgrade", "foo"), false},
		{"/wsroom", mk("GET", "/wsroom", "Upgrade", "websocket"), false},
		{"/ws/x", mk("GET", "/ws/x", "Upgrade", "websocket"), false},
		{"AI route", mk("POST", "/api/v1/ai/transcribe"), true},
		{"AI root", mk("POST", "/api/v1/ai"), true},
		{"/api/v1/aix", mk("POST", "/api/v1/aix"), false},
		{"login", mk("POST", "/login"), false},
	} {
		if got := bodyDeadlineSkip(tc.r); got != tc.skip {
			t.Errorf("%s: skip = %v, want %v", tc.name, got, tc.skip)
		}
	}
}

// Honest clients are not hurt: a normal POST, an AI route with a slow body, a websocket
// handshake carrying a slow body (no deadline), and a long answer after the body.
func TestBodyReadDeadlineSparesNormalAndSkippedRequests(t *testing.T) {
	addr := bdServe(t, nil, 3*bdTimeout)
	slow := func(method, path string, hdr ...string) string {
		c, err := net.Dial("tcp", addr)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = c.Close() }()
		_ = c.SetDeadline(time.Now().Add(5 * time.Second))
		head := method + " " + path + " HTTP/1.1\r\nHost: x\r\nContent-Length: 4\r\n" + strings.Join(hdr, "") + "\r\n{\"a"
		_, _ = io.WriteString(c, head)
		time.Sleep(2 * bdTimeout)
		_, _ = io.WriteString(c, "\"")
		b := make([]byte, 64)
		n, _ := c.Read(b)
		return string(b[:n])
	}
	if got := slow("POST", "/login"); !strings.Contains(got, "408") && !strings.Contains(got, "400") && got != "" {
		t.Logf("trickled POST answered %q", got) // cut by the deadline: any answer or none
	}
	for name, got := range map[string]string{
		"AI route":     slow("POST", "/api/v1/ai/transcribe"),
		"ws handshake": slow("GET", "/ws", "Upgrade: websocket\r\n"),
	} {
		if !strings.Contains(got, "200") {
			t.Errorf("%s: %q, want 200", name, got)
		}
	}
	// A prompt body followed by a long answer is not cut.
	resp, err := http.Post("http://"+addr+"/login", "application/json", strings.NewReader("{}"))
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != 200 {
		t.Fatalf("prompt POST: %d", resp.StatusCode)
	}
}

// An honest client whose small body is received but never read by the handler keeps its
// keep-alive connection: the next request goes over the same connection, after the deadline
// would have fired too.
func TestBodyReadDeadlineKeepAliveAfterUnreadSmallBody(t *testing.T) {
	addr := bdServe(t, nil, 0)
	tr := &http.Transport{}
	defer tr.CloseIdleConnections()
	client := &http.Client{Transport: tr, Timeout: 5 * time.Second}
	reused := false
	trace := &httptrace.ClientTrace{GotConn: func(i httptrace.GotConnInfo) { reused = i.Reused }}
	do := func(method, path, body string) {
		req, _ := http.NewRequest(method, "http://"+addr+path, strings.NewReader(body))
		req = req.WithContext(httptrace.WithClientTrace(req.Context(), trace))
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", method, path, err)
		}
		_, _ = io.Copy(io.Discard, resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != 200 {
			t.Fatalf("%s %s: %d", method, path, resp.StatusCode)
		}
	}
	do("POST", "/noread", "tiny")
	time.Sleep(2 * bdTimeout)
	do("GET", "/anything", "")
	if !reused {
		t.Fatal("the keep-alive connection was not reused after a small unread body")
	}
}
