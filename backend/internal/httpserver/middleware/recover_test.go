package middleware

import (
	"bufio"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
)

// t04CountingWriter counts WriteHeader calls: httptest.ResponseRecorder ignores the second one silently.
type t04CountingWriter struct {
	http.ResponseWriter
	headers int
}

func (c *t04CountingWriter) WriteHeader(code int) {
	c.headers++
	c.ResponseWriter.WriteHeader(code)
}

func TestRecoverPanicBeforeWriteGives500JSON(t *testing.T) {
	logger, buf := t04Logger(t)
	const canary = "CANARY-secret-detail-4711"
	h := RequestID()(Recover(logger)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		panic(errors.New("db password=" + canary))
	})))

	rec := httptest.NewRecorder()
	cw := &t04CountingWriter{ResponseWriter: rec}
	h.ServeHTTP(cw, httptest.NewRequest(http.MethodGet, "/boom?t=TICKET-123", nil))

	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("status = %d, want 500", rec.Code)
	}
	if cw.headers != 1 {
		t.Fatalf("WriteHeader called %d times, want 1", cw.headers)
	}
	if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
		t.Fatalf("Content-Type = %q", ct)
	}
	var body map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("body is not JSON: %v: %s", err, rec.Body)
	}
	want := map[string]any{"code": "internal", "message": "internal error", "requestId": rec.Header().Get(HeaderRequestID)}
	if len(body) != len(want) || body["code"] != want["code"] || body["message"] != want["message"] || body["requestId"] != want["requestId"] || body["requestId"] == "" {
		t.Fatalf("body = %v, want %v", body, want)
	}
	if strings.Contains(rec.Body.String(), canary) || strings.Contains(rec.Body.String(), "goroutine") {
		t.Fatalf("panic details leaked to the client: %s", rec.Body)
	}

	// The log has the stack and the request id, and the redaction handler still ran.
	lines := t04Lines(t, buf)
	if len(lines) != 1 {
		t.Fatalf("got %d log lines, want 1: %s", len(lines), buf.String())
	}
	l := lines[0]
	if l["level"] != "ERROR" || l["err_code"] != "internal" || l["request_id"] != body["requestId"] || l["path"] != "/boom" {
		t.Fatalf("log line = %v", l)
	}
	if stack, _ := l["stack"].(string); !strings.Contains(stack, "recover_test.go") {
		t.Fatalf("stack missing from the log: %v", l["stack"])
	}
	if strings.Contains(buf.String(), canary) || strings.Contains(buf.String(), "TICKET-123") {
		t.Fatalf("secret reached the log: %s", buf.String())
	}
}

func TestRecoverPanicWithNonErrorValues(t *testing.T) {
	for name, v := range map[string]any{"string": "boom", "int": 42, "nil error": error(nil), "struct": struct{ A int }{1}} {
		t.Run(name, func(t *testing.T) {
			logger, buf := t04Logger(t)
			h := Recover(logger)(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
				if v == nil {
					var f func()
					f() // a runtime panic with a runtime.Error value
				}
				panic(v)
			}))
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/", nil))
			if rec.Code != http.StatusInternalServerError || !strings.Contains(rec.Body.String(), `"code":"internal"`) {
				t.Fatalf("got %d %s", rec.Code, rec.Body)
			}
			if !strings.Contains(buf.String(), "panic in HTTP handler") {
				t.Fatalf("panic not logged: %s", buf.String())
			}
		})
	}
}

func TestRecoverNoPanicIsTransparent(t *testing.T) {
	logger, buf := t04Logger(t)
	h := Recover(logger)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusTeapot)
		_, _ = io.WriteString(w, "tea")
	}))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/", nil))
	if rec.Code != http.StatusTeapot || rec.Body.String() != "tea" || buf.String() != "" {
		t.Fatalf("got %d %q, log %q", rec.Code, rec.Body, buf.String())
	}
}

func TestRecoverPanicAfterWriteAbortsInsteadOfDoubleWrite(t *testing.T) {
	logger, buf := t04Logger(t)
	h := Recover(logger)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, "partial")
		panic("late failure")
	}))
	rec := httptest.NewRecorder()
	cw := &t04CountingWriter{ResponseWriter: rec}

	var re any
	func() {
		defer func() { re = recover() }()
		h.ServeHTTP(cw, httptest.NewRequest(http.MethodGet, "/", nil))
	}()
	if err, _ := re.(error); !errors.Is(err, http.ErrAbortHandler) {
		t.Fatalf("recovered %v, want http.ErrAbortHandler so that the connection is cut", re)
	}
	if cw.headers != 1 || rec.Code != http.StatusOK || rec.Body.String() != "partial" {
		t.Fatalf("response was touched after it started: headers=%d code=%d body=%q", cw.headers, rec.Code, rec.Body)
	}
	if lines := t04Lines(t, buf); len(lines) != 1 || lines[0]["response_started"] != true {
		t.Fatalf("log = %s", buf.String())
	}
}

func TestRecoverPanicAfterWriteClosesTheConnection(t *testing.T) {
	logger, _ := t04Logger(t)
	srv := httptest.NewServer(Recover(logger)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "partial")
		w.(http.Flusher).Flush() // header and first chunk are on the wire
		panic("late failure")
	})))
	defer srv.Close()

	resp, err := http.Get(srv.URL)
	if err != nil {
		t.Fatalf("GET: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	body, err := io.ReadAll(resp.Body)
	if err == nil {
		t.Fatalf("the client read %q as a complete response; the abort must surface as a read error", body)
	}
}

func TestRecoverPassesErrAbortHandlerThroughQuietly(t *testing.T) {
	logger, buf := t04Logger(t)
	h := Recover(logger)(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { panic(http.ErrAbortHandler) }))
	var re any
	func() {
		defer func() { re = recover() }()
		h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/", nil))
	}()
	if err, _ := re.(error); !errors.Is(err, http.ErrAbortHandler) {
		t.Fatalf("recovered %v, want http.ErrAbortHandler", re)
	}
	if buf.String() != "" {
		t.Fatalf("an intentional abort must not be logged as a panic: %s", buf.String())
	}
}

func TestRecoverAfterHijackDoesNotWrite(t *testing.T) {
	logger, _ := t04Logger(t)
	h := Recover(logger)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, _, err := w.(http.Hijacker).Hijack()
		if err != nil {
			t.Errorf("Hijack: %v", err)
			return
		}
		_, _ = io.WriteString(conn, "HTTP/1.1 101 Switching Protocols\r\n\r\n")
		defer func() { _ = conn.Close() }()
		panic("after upgrade")
	}))
	srv := httptest.NewServer(h)
	defer srv.Close()

	c, err := net.Dial("tcp", srv.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = c.Close() }()
	_, _ = io.WriteString(c, "GET / HTTP/1.1\r\nHost: x\r\n\r\n")
	data, _ := io.ReadAll(bufio.NewReader(c))
	if strings.Contains(string(data), "500") || strings.Contains(string(data), "internal") {
		t.Fatalf("an error body was written to a hijacked connection: %q", data)
	}
}

func TestRecoverLogsRequestAttributes(t *testing.T) {
	logger, buf := t04Logger(t)
	h := Recover(logger)(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { panic("x") }))
	req := httptest.NewRequest(http.MethodPost, "/api/v1/thing?x=1", nil)
	req = req.WithContext(logging.WithRemoteIP(logging.WithRequestID(req.Context(), "rid-12345678"), "198.51.100.9"))
	h.ServeHTTP(httptest.NewRecorder(), req)
	l := t04Lines(t, buf)[0]
	if l["method"] != "POST" || l["path"] != "/api/v1/thing" || l["remote_ip"] != "198.51.100.9" || l["request_id"] != "rid-12345678" {
		t.Fatalf("log = %v", l)
	}
}

func TestRecoverResetsHeadersAddedByTheHandler(t *testing.T) {
	logger, _ := t04Logger(t)
	h := RequestID()(func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("X-Upstream-Security", "kept") // set by a middleware outside Recover
			next.ServeHTTP(w, r)
		})
	}(Recover(logger)(func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			// a middleware inside Recover (CSP, CORS of P1-T05) sets its headers before the handler runs
			w.Header().Set("Content-Security-Policy", "default-src 'self'")
			w.Header().Set("Access-Control-Allow-Origin", "https://app.example")
			w.Header().Add("Vary", "Origin")
			next.ServeHTTP(w, r)
		})
	}(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		for k, v := range map[string]string{
			"Set-Cookie": "sid=abc", "Content-Encoding": "gzip", "Content-Length": "999", "Location": "/elsewhere",
			"Content-Type": "text/csv", "Content-Range": "bytes 0-1/2", "Content-Disposition": "attachment",
			"ETag": `"x"`, "Last-Modified": "Mon, 01 Jan 2024 00:00:00 GMT", "Cache-Control": "public", "Trailer": "X",
		} {
			w.Header().Set(k, v)
		}
		panic("x")
	})))))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("GET", "/", nil))
	for _, k := range []string{"Set-Cookie", "Content-Encoding", "Location", "Content-Range", "Content-Disposition", "ETag", "Last-Modified", "Trailer"} {
		if v := rec.Header().Get(k); v != "" {
			t.Errorf("%s = %q survived the panic", k, v)
		}
	}
	if rec.Header().Get("Content-Length") == "999" || rec.Header().Get("Cache-Control") != "no-store" ||
		!strings.HasPrefix(rec.Header().Get("Content-Type"), "application/json") {
		t.Errorf("body headers of the failed handler survived: %v", rec.Header())
	}
	if rec.Header().Get("X-Upstream-Security") != "kept" || rec.Header().Get(HeaderRequestID) == "" {
		t.Errorf("headers set before Recover were lost: %v", rec.Header())
	}
	if rec.Header().Get("Content-Security-Policy") == "" || rec.Header().Get("Access-Control-Allow-Origin") == "" || rec.Header().Get("Vary") != "Origin" {
		t.Errorf("headers of a middleware inside Recover were lost on the 500: %v", rec.Header())
	}
	if rec.Code != 500 || !json.Valid(rec.Body.Bytes()) {
		t.Fatalf("got %d %s", rec.Code, rec.Body)
	}
}

func TestRecoverLegacyRouteCarriesErrorMirror(t *testing.T) {
	logger, _ := t04Logger(t)
	h := Recover(logger)(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { panic("x") }))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("POST", "/api/v1/meeting", nil))
	var m map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &m)
	if m["error"] != "internal error" || m["message"] != "internal error" {
		t.Fatalf("body = %v", m)
	}
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("GET", "/api/v1/ai/providers", nil))
	if strings.Contains(rec.Body.String(), `"error"`) {
		t.Fatalf("non-legacy route has the mirror: %s", rec.Body)
	}
}
