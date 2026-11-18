package middleware

import (
	"bufio"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
)

func TestAccessLogAttributes(t *testing.T) {
	logger, buf := t04Logger(t)
	realIP, err := RealIP([]string{"192.0.2.0/24"})
	if err != nil {
		t.Fatal(err)
	}
	h := RequestID()(realIP(AccessLog(logger)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusCreated)
		_, _ = io.WriteString(w, "hello")
	}))))

	req := httptest.NewRequest(http.MethodPost, "/api/v1/meeting?t=SECRET-TICKET&apiKey=KEYKEY", strings.NewReader("{}"))
	req.RemoteAddr = "192.0.2.10:5555"
	req.Header.Set("X-Forwarded-For", "198.51.100.9")
	req.Header.Set("Authorization", "Bearer SECRET-BEARER")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	lines := t04Lines(t, buf)
	if len(lines) != 1 {
		t.Fatalf("got %d lines, want one per request: %s", len(lines), buf.String())
	}
	l := lines[0]
	checks := map[string]any{
		"msg": "http request", "level": "INFO", "method": "POST", "path": "/api/v1/meeting",
		"status": float64(201), "bytes": float64(5), "remote_ip": "198.51.100.9",
		"request_id": rec.Header().Get(HeaderRequestID), "aborted": false,
	}
	for k, want := range checks {
		if l[k] != want {
			t.Errorf("%s = %v, want %v", k, l[k], want)
		}
	}
	if d, ok := l[logging.KeyDurationMS].(float64); !ok || d < 0 {
		t.Errorf("duration_ms = %v", l[logging.KeyDurationMS])
	}
	for _, leak := range []string{"SECRET-TICKET", "KEYKEY", "SECRET-BEARER", "Authorization", "RemoteAddr", "Header:"} {
		if strings.Contains(buf.String(), leak) {
			t.Errorf("log leaks %q: %s", leak, buf.String())
		}
	}
}

func TestAccessLogStatusesAndLevels(t *testing.T) {
	cases := []struct {
		name   string
		path   string
		handle http.HandlerFunc
		status float64
		level  string
	}{
		{"nothing written is 200", "/a", func(http.ResponseWriter, *http.Request) {}, 200, "INFO"},
		{"4xx is info", "/a", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(404) }, 404, "INFO"},
		{"5xx is error", "/a", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(503) }, 503, "ERROR"},
		{"implicit 200 by Write", "/a", func(w http.ResponseWriter, _ *http.Request) { _, _ = io.WriteString(w, "x") }, 200, "INFO"},
		{"second WriteHeader ignored", "/a", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(202); w.WriteHeader(500) }, 202, "INFO"},
		{"early hints do not count", "/a", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(103); w.WriteHeader(200) }, 200, "INFO"},
		{"health probe is debug", "/healthz", func(http.ResponseWriter, *http.Request) {}, 200, "DEBUG"},
		{"not-ready probe is debug, not an error", "/readyz", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(503) }, 503, "DEBUG"},
		{"5xx on a non-probe path stays an error", "/readyz/x", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(503) }, 503, "ERROR"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			logger, buf := t04Logger(t)
			AccessLog(logger)(tc.handle).ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, tc.path, nil))
			l := t04Lines(t, buf)[0]
			if l["status"] != tc.status || l["level"] != tc.level {
				t.Fatalf("status/level = %v/%v, want %v/%v", l["status"], l["level"], tc.status, tc.level)
			}
		})
	}
}

func TestAccessLogLogsAPanicThatPassesThrough(t *testing.T) {
	logger, buf := t04Logger(t)
	h := AccessLog(logger)(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { panic(http.ErrAbortHandler) }))
	func() {
		defer func() { _ = recover() }()
		h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/x", nil))
	}()
	l := t04Lines(t, buf)[0]
	if l["status"] != float64(500) || l["aborted"] != true {
		t.Fatalf("log = %v", l)
	}
}

func TestAccessLogSeesTheStatusOfRecover(t *testing.T) {
	logger, buf := t04Logger(t)
	h := AccessLog(logger)(Recover(logger)(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { panic("x") })))
	h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/x", nil))
	lines := t04Lines(t, buf)
	if len(lines) != 2 || lines[1]["msg"] != "http request" || lines[1]["status"] != float64(500) || lines[1]["level"] != "ERROR" {
		t.Fatalf("log = %s", buf.String())
	}
}

func TestAccessLogBoundsTheLoggedPath(t *testing.T) {
	logger, buf := t04Logger(t)
	h := AccessLog(logger)(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/"+strings.Repeat("a", 5000), nil))
	if p, _ := t04Lines(t, buf)[0]["path"].(string); len(p) != maxLoggedPath {
		t.Fatalf("logged path has %d bytes, want %d", len(p), maxLoggedPath)
	}
}

func TestAccessLogAnonymisesTheRemoteIP(t *testing.T) {
	// remote_ip is an explicit attribute, so it goes through the redaction
	// handler: log.anonymize_ip applies to it.
	buf := &t04Buf{}
	logger := logging.New(config.LogConfig{Level: "info", Format: "json", AnonymizeIP: true}, buf)
	h := AccessLog(logger)(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req = req.WithContext(logging.WithRemoteIP(req.Context(), "198.51.100.77"))
	h.ServeHTTP(httptest.NewRecorder(), req)
	if got := t04Lines(t, buf)[0]["remote_ip"]; got != "198.51.100.0" {
		t.Fatalf("remote_ip = %v, want 198.51.100.0", got)
	}
}

// The wrapper must not hide what streaming responses and upgrades need.
func TestResponseRecorderKeepsFlushHijackAndUnwrap(t *testing.T) {
	logger, buf := t04Logger(t)
	release := make(chan struct{})
	h := AccessLog(logger)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/sse":
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = io.WriteString(w, "data: one\n\n")
			w.(http.Flusher).Flush()
			<-release // the first event must reach the client before the handler ends
			_, _ = io.WriteString(w, "data: two\n\n")
		case "/rc":
			if err := http.NewResponseController(w).Flush(); err != nil {
				t.Errorf("ResponseController cannot reach the real writer: %v", err)
			}
		case "/hijack":
			c, _, err := w.(http.Hijacker).Hijack()
			if err != nil {
				t.Errorf("Hijack: %v", err)
				return
			}
			_, _ = io.WriteString(c, "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n")
			_ = c.Close()
		}
	}))
	srv := httptest.NewServer(h)
	defer srv.Close()

	resp, err := http.Get(srv.URL + "/sse")
	if err != nil {
		t.Fatal(err)
	}
	br := bufio.NewReader(resp.Body)
	line, err := br.ReadString('\n')
	if err != nil || line != "data: one\n" {
		t.Fatalf("first event = %q, %v: flush was swallowed", line, err)
	}
	close(release)
	_, _ = io.Copy(io.Discard, br)
	_ = resp.Body.Close()

	r2, err := http.Get(srv.URL + "/rc")
	if err != nil {
		t.Fatal(err)
	}
	_ = r2.Body.Close()

	c, err := net.Dial("tcp", srv.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.WriteString(c, "GET /hijack HTTP/1.1\r\nHost: x\r\n\r\n")
	data, _ := io.ReadAll(c)
	_ = c.Close()
	if !strings.Contains(string(data), "101 Switching Protocols") {
		t.Fatalf("hijacked response = %q", data)
	}

	deadline := time.Now().Add(3 * time.Second)
	for {
		s := buf.String()
		if strings.Count(s, `"path":"/hijack"`) == 1 && strings.Count(s, `"path":"/sse"`) == 1 {
			if !strings.Contains(s, `"path":"/hijack","status":101`) {
				t.Fatalf("a hijacked request is logged as 101: %s", s)
			}
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("log lines missing: %s", s)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

type t04FlushErrWriter struct {
	http.ResponseWriter
	err error
}

func (w t04FlushErrWriter) FlushError() error           { return w.err }
func (w t04FlushErrWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

func TestResponseRecorderFlushError(t *testing.T) {
	want := io.ErrClosedPipe
	rec := wrap(t04FlushErrWriter{httptest.NewRecorder(), want})
	if err := http.NewResponseController(rec).Flush(); !errors.Is(err, want) {
		t.Fatalf("Flush error = %v, want %v: the recorder hides flush failures", err, want)
	}
	if !rec.started() {
		t.Fatal("a flush sends the header")
	}
	// An unsupported writer is ErrNotSupported through the controller, silent through Flusher.
	plain := wrap(struct{ http.ResponseWriter }{httptest.NewRecorder()})
	if err := http.NewResponseController(plain).Flush(); err == nil {
		t.Fatal("expected ErrNotSupported")
	}
	plain.Flush()
}
