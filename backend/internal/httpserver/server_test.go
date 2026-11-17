package httpserver

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"log/slog"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/httpserver/middleware"
	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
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

var t04Quiet = slog.New(slog.NewTextHandler(io.Discard, nil))

var t04OK = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
	_, _ = io.WriteString(w, "ok "+r.URL.Path)
})

func t04Do(t *testing.T, h http.Handler, method, target string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(method, target, nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestServerTrailingSlashRedirect(t *testing.T) {
	s := New(config.ServerConfig{}, t04Quiet, t04OK)
	cases := []struct {
		name, method, target string
		code                 int
		location             string // "" = passed through to the handler
	}{
		{"curl verify", "GET", "/x/", 301, "/x"},
		{"nested", "GET", "/a/b/", 301, "/a/b"},
		{"query kept", "GET", "/x/?a=1&b=two", 301, "/x?a=1&b=two"},
		{"HEAD", "HEAD", "/x/", 301, "/x"},
		{"POST keeps method and body", "POST", "/api/v1/meeting/", 308, "/api/v1/meeting"},
		{"DELETE", "DELETE", "/x/", 308, "/x"},
		{"root untouched", "GET", "/", 200, ""},
		{"no trailing slash", "GET", "/x", 200, ""},
		{"inner slash untouched", "GET", "/a/b", 200, ""},
		{"several trailing slashes", "GET", "/x///", 301, "/x"},
		{"only slashes", "GET", "//", 301, "/"},
		{"protocol-relative cannot be built", "GET", "//evil.example/", 301, "/evil.example"},
		{"protocol-relative, three slashes", "GET", "///evil.example//", 301, "/evil.example"},
		{"backslash is escaped", "GET", `/\evil.example/`, 301, "/%5Cevil.example"},
		{"encoded slash is not decoded", "GET", "/a%2Fb/", 301, "/a%2Fb"},
		{"encoded dot segments are not decoded", "GET", "/%2e%2e/x/", 301, "/%2e%2e/x"},
		{"empty query marker", "GET", "/x/?", 301, "/x"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := t04Do(t, s.Handler(), tc.method, tc.target)
			if rec.Code != tc.code {
				t.Fatalf("status = %d, want %d (Location %q)", rec.Code, tc.code, rec.Header().Get("Location"))
			}
			if tc.location != "" {
				if got := rec.Header().Get("Location"); got != tc.location {
					t.Fatalf("Location = %q, want %q", got, tc.location)
				}
				if strings.HasPrefix(rec.Header().Get("Location"), "//") {
					t.Fatal("Location is protocol-relative: open redirect")
				}
				if tc.method == "HEAD" && rec.Body.Len() != 0 {
					t.Fatal("HEAD redirect has a body")
				}
			}
		})
	}
}

func TestServerStandardChainOnEveryResponse(t *testing.T) {
	s := New(config.ServerConfig{}, t04Quiet, t04OK)
	for _, target := range []string{"/x", "/x/"} {
		rec := t04Do(t, s.Handler(), "GET", target)
		if id := rec.Header().Get(middleware.HeaderRequestID); id == "" {
			t.Errorf("%s: no X-Request-Id", target)
		}
	}
}

func TestServerSettings(t *testing.T) {
	s := New(config.ServerConfig{Listen: "127.0.0.1:9"}, t04Quiet, nil)
	if s.srv.ReadHeaderTimeout != 10*time.Second || s.srv.IdleTimeout != 120*time.Second {
		t.Fatalf("timeouts = %v / %v, want 10s / 120s", s.srv.ReadHeaderTimeout, s.srv.IdleTimeout)
	}
	if s.srv.ReadTimeout != 0 || s.srv.WriteTimeout != 0 {
		t.Fatal("Read/WriteTimeout would cut SSE streams and WebSocket upgrades")
	}
	if s.srv.MaxHeaderBytes != MaxHeaderBytes || s.srv.Addr != "127.0.0.1:9" || s.TLSEnabled() {
		t.Fatalf("settings = %+v", s.srv)
	}
	if rec := t04Do(t, s.Handler(), "GET", "/anything"); rec.Code != 404 {
		t.Fatalf("a nil handler must serve 404, got %d", rec.Code)
	}
}

// t04Serve starts s on an ephemeral port and returns its address and a channel with Serve's result.
func t04Serve(t *testing.T, s *Server) (string, <-chan error) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- s.Serve(ln) }()
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = s.Shutdown(ctx)
	})
	return ln.Addr().String(), done
}

func t04NoRedirect() *http.Client {
	return &http.Client{
		Timeout:       5 * time.Second,
		Transport:     &http.Transport{DisableKeepAlives: true},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

func TestServerListensAndRedirects(t *testing.T) {
	// The `curl -si http://127.0.0.1:3000/x/` of the task Verify, on an ephemeral port.
	s := New(config.ServerConfig{}, t04Quiet, t04OK)
	addr, done := t04Serve(t, s)

	resp, err := t04NoRedirect().Get("http://" + addr + "/x/")
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusMovedPermanently || resp.Header.Get("Location") != "/x" {
		t.Fatalf("got %d Location %q, want 301 /x", resp.StatusCode, resp.Header.Get("Location"))
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := s.Shutdown(ctx); err != nil {
		t.Fatalf("Shutdown: %v", err)
	}
	if err := <-done; err != nil {
		t.Fatalf("Serve after Shutdown = %v, want nil", err)
	}
	if _, err := net.DialTimeout("tcp", addr, time.Second); err == nil {
		t.Fatal("the listener is still open after Shutdown")
	}
	if err := s.Shutdown(ctx); err != nil {
		t.Fatalf("a second Shutdown must be harmless: %v", err)
	}
}

func TestServerShutdownDrainsInFlightRequests(t *testing.T) {
	started, release := make(chan struct{}), make(chan struct{})
	s := New(config.ServerConfig{}, t04Quiet, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(started)
		<-release
		_, _ = io.WriteString(w, "finished")
	}))
	addr, done := t04Serve(t, s)

	type result struct {
		body string
		err  error
	}
	res := make(chan result, 1)
	go func() {
		resp, err := t04NoRedirect().Get("http://" + addr + "/slow")
		if err != nil {
			res <- result{err: err}
			return
		}
		defer func() { _ = resp.Body.Close() }()
		b, err := io.ReadAll(resp.Body)
		res <- result{string(b), err}
	}()
	<-started

	shut := make(chan error, 1)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		shut <- s.Shutdown(ctx)
	}()
	select {
	case err := <-shut:
		t.Fatalf("Shutdown returned (%v) while a request was still running", err)
	case <-time.After(150 * time.Millisecond):
	}
	close(release)

	if r := <-res; r.err != nil || r.body != "finished" {
		t.Fatalf("in-flight request: %q, %v", r.body, r.err)
	}
	if err := <-shut; err != nil {
		t.Fatalf("Shutdown = %v, want nil after a clean drain", err)
	}
	if err := <-done; err != nil {
		t.Fatalf("Serve = %v", err)
	}
}

func TestServerShutdownDeadlineCutsStuckRequests(t *testing.T) {
	started := make(chan struct{})
	handlerDone := make(chan struct{})
	s := New(config.ServerConfig{}, t04Quiet, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer close(handlerDone)
		close(started)
		<-r.Context().Done() // an SSE stream or an upstream call: ends only when its context does
	}))
	addr, done := t04Serve(t, s)

	clientDone := make(chan struct{})
	go func() {
		defer close(clientDone)
		if resp, err := t04NoRedirect().Get("http://" + addr + "/stream"); err == nil {
			_, _ = io.Copy(io.Discard, resp.Body)
			_ = resp.Body.Close()
		}
	}()
	<-started

	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	err := s.Shutdown(ctx)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("Shutdown = %v, want context.DeadlineExceeded", err)
	}
	for name, ch := range map[string]<-chan struct{}{"handler": handlerDone, "client": clientDone} {
		select {
		case <-ch:
		case <-time.After(3 * time.Second):
			t.Fatalf("the %s is still running after a forced shutdown", name)
		}
	}
	if err := <-done; err != nil {
		t.Fatalf("Serve = %v", err)
	}
}

func TestServerShutdownLeavesNoGoroutines(t *testing.T) {
	time.Sleep(50 * time.Millisecond)
	before := runtime.NumGoroutine()

	s := New(config.ServerConfig{}, t04Quiet, t04OK)
	addr, done := t04Serve(t, s)
	for range 5 {
		resp, err := t04NoRedirect().Get("http://" + addr + "/x")
		if err != nil {
			t.Fatal(err)
		}
		_, _ = io.Copy(io.Discard, resp.Body)
		_ = resp.Body.Close()
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := s.Shutdown(ctx); err != nil {
		t.Fatal(err)
	}
	<-done

	deadline := time.Now().Add(3 * time.Second)
	for runtime.NumGoroutine() > before {
		if time.Now().After(deadline) {
			buf := make([]byte, 1<<16)
			t.Fatalf("goroutines: %d before, %d after Shutdown\n%s", before, runtime.NumGoroutine(), buf[:runtime.Stack(buf, true)])
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func TestServerOnShutdownHookRuns(t *testing.T) {
	s := New(config.ServerConfig{}, t04Quiet, t04OK)
	ran := make(chan struct{})
	s.OnShutdown(func() { close(ran) })
	_, done := t04Serve(t, s)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := s.Shutdown(ctx); err != nil {
		t.Fatal(err)
	}
	<-done
	select {
	case <-ran:
	case <-time.After(3 * time.Second):
		t.Fatal("the OnShutdown hook did not run")
	}
}

func TestServerWithMiddlewareSitsBeforeTheRedirect(t *testing.T) {
	var seenID, seenIP string
	deny := func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			seenID, seenIP = logging.RequestID(r.Context()), logging.RemoteIP(r.Context())
			if r.URL.Query().Get("deny") != "" {
				middleware.WriteError(w, r, http.StatusForbidden, "auth.ip_not_allowed", "forbidden")
				return
			}
			next.ServeHTTP(w, r)
		})
	}
	s := New(config.ServerConfig{}, t04Quiet, t04OK, WithMiddleware(deny))

	req := httptest.NewRequest("GET", "/x/?deny=1", nil)
	req.RemoteAddr = "203.0.113.5:1"
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, req)
	if rec.Code != 403 {
		t.Fatalf("a denied request to a path with a trailing slash got %d, want 403 before any redirect", rec.Code)
	}
	if seenID == "" || seenIP != "203.0.113.5" {
		t.Fatalf("the extra middleware saw id %q ip %q", seenID, seenIP)
	}
	var body map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil || body["requestId"] != rec.Header().Get("X-Request-Id") {
		t.Fatalf("body %s: %v", rec.Body, err)
	}
}

func TestServerRecoversPanicsWithRequestID(t *testing.T) {
	buf := &t04Buf{}
	logger := logging.New(config.LogConfig{Level: "debug", Format: "json"}, buf)
	s := New(config.ServerConfig{}, logger, http.HandlerFunc(func(http.ResponseWriter, *http.Request) { panic("kaboom") }))
	addr, _ := t04Serve(t, s)

	resp, err := t04NoRedirect().Get("http://" + addr + "/boom")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	var body struct{ Code, Message, RequestID string }
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != 500 || body.Code != "internal" || body.RequestID == "" || body.RequestID != resp.Header.Get("X-Request-Id") {
		t.Fatalf("got %d %+v header %q", resp.StatusCode, body, resp.Header.Get("X-Request-Id"))
	}
	if !strings.Contains(buf.String(), `"stack"`) || strings.Contains(body.Message, "kaboom") {
		t.Fatalf("stack must be in the log only: log=%s message=%q", buf.String(), body.Message)
	}
}

func TestServerTrustedProxies(t *testing.T) {
	echo := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = io.WriteString(w, logging.RemoteIP(r.Context())) })
	get := func(t *testing.T, trusted []string) string {
		t.Helper()
		s := New(config.ServerConfig{TrustedProxies: trusted}, t04Quiet, echo)
		addr, _ := t04Serve(t, s)
		req, _ := http.NewRequest("GET", "http://"+addr+"/", nil)
		req.Header.Set("X-Forwarded-For", "198.51.100.9")
		resp, err := t04NoRedirect().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		b, _ := io.ReadAll(resp.Body)
		return string(b)
	}
	if got := get(t, []string{"127.0.0.0/8"}); got != "198.51.100.9" {
		t.Errorf("trusted loopback proxy: remote_ip = %q, want 198.51.100.9", got)
	}
	if got := get(t, nil); got != "127.0.0.1" {
		t.Errorf("no trusted proxy: remote_ip = %q, want the TCP peer 127.0.0.1", got)
	}
	if got := get(t, []string{"10.0.0.0/8"}); got != "127.0.0.1" {
		t.Errorf("peer outside the trusted list: remote_ip = %q, want 127.0.0.1", got)
	}
}

func TestServerInvalidTrustedProxiesRefusesToServe(t *testing.T) {
	s := New(config.ServerConfig{TrustedProxies: []string{"10.0.0.0/8", "nonsense"}}, t04Quiet, t04OK)
	if rec := t04Do(t, s.Handler(), "GET", "/x"); rec.Code != 200 {
		t.Fatalf("the handler chain must still be built: %d", rec.Code)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Serve(ln); err == nil {
		t.Fatalf("Serve = %v, want an error", err)
	}
	if _, err := ln.Accept(); err == nil {
		t.Fatal("Serve must close the listener it was given")
	}
	if err := s.ListenAndServe(); err == nil {
		t.Fatal("ListenAndServe must fail too")
	}
}

func TestServerListenAndServe(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	_ = ln.Close()

	s := New(config.ServerConfig{Listen: addr}, t04Quiet, t04OK)
	done := make(chan error, 1)
	go func() { done <- s.ListenAndServe() }()

	deadline := time.Now().Add(3 * time.Second)
	for {
		resp, err := t04NoRedirect().Get("http://" + addr + "/x")
		if err == nil {
			_ = resp.Body.Close()
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("server did not come up: %v", err)
		}
		time.Sleep(20 * time.Millisecond)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := s.Shutdown(ctx); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatalf("ListenAndServe = %v", err)
	}

	busy, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = busy.Close() }()
	if err := New(config.ServerConfig{Listen: busy.Addr().String()}, t04Quiet, t04OK).ListenAndServe(); err == nil {
		t.Fatal("listening on a busy address must fail")
	}
}

// t04Cert writes a throw-away self-signed certificate for 127.0.0.1 and returns
// the file paths and a pool that trusts it. Nothing is committed.
func t04Cert(t *testing.T) (certFile, keyFile string, pool *x509.CertPool) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "aedes-test"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		IPAddresses:  []net.IP{net.ParseIP("127.0.0.1")},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	keyDER, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	certFile, keyFile = filepath.Join(dir, "cert.pem"), filepath.Join(dir, "key.pem")
	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	if err := os.WriteFile(certFile, certPEM, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(keyFile, pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER}), 0o600); err != nil {
		t.Fatal(err)
	}
	pool = x509.NewCertPool()
	pool.AppendCertsFromPEM(certPEM)
	return certFile, keyFile, pool
}

func TestServerTLS(t *testing.T) {
	certFile, keyFile, pool := t04Cert(t)
	started, release := make(chan struct{}), make(chan struct{})
	s := New(config.ServerConfig{TLS: config.TLSConfig{CertFile: certFile, KeyFile: keyFile}}, t04Quiet,
		http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/slow" {
				close(started)
				<-release
			}
			_, _ = io.WriteString(w, "secure")
		}))
	if !s.TLSEnabled() || s.srv.TLSConfig.MinVersion < tls.VersionTLS12 {
		t.Fatalf("TLS config = %+v", s.srv.TLSConfig)
	}
	addr, done := t04Serve(t, s)

	client := &http.Client{
		Timeout: 5 * time.Second,
		Transport: &http.Transport{
			TLSClientConfig:   &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12},
			DisableKeepAlives: true,
		},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	resp, err := client.Get("https://" + addr + "/x/")
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != 301 || resp.Header.Get("Location") != "/x" || resp.TLS == nil {
		t.Fatalf("got %d %q tls=%v", resp.StatusCode, resp.Header.Get("Location"), resp.TLS != nil)
	}

	// One scheme per listener: plain HTTP on the TLS port is refused.
	if r, err := t04NoRedirect().Get("http://" + addr + "/x"); err == nil {
		_ = r.Body.Close()
		if r.StatusCode == 200 {
			t.Fatal("plain HTTP was served on the TLS listener")
		}
	}

	// A request in flight finishes during a TLS Shutdown.
	body := make(chan string, 1)
	go func() {
		r, err := client.Get("https://" + addr + "/slow")
		if err != nil {
			body <- err.Error()
			return
		}
		defer func() { _ = r.Body.Close() }()
		b, _ := io.ReadAll(r.Body)
		body <- string(b)
	}()
	<-started
	shut := make(chan error, 1)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		shut <- s.Shutdown(ctx)
	}()
	time.Sleep(100 * time.Millisecond)
	close(release)
	if got := <-body; got != "secure" {
		t.Fatalf("in-flight TLS request = %q", got)
	}
	if err := <-shut; err != nil {
		t.Fatalf("Shutdown = %v", err)
	}
	if err := <-done; err != nil {
		t.Fatalf("Serve = %v", err)
	}
}

func TestServerTLSBadFilesFailFast(t *testing.T) {
	dir := t.TempDir()
	bad := filepath.Join(dir, "bad.pem")
	if err := os.WriteFile(bad, []byte("not a certificate"), 0o600); err != nil {
		t.Fatal(err)
	}
	for name, tlsCfg := range map[string]config.TLSConfig{
		"missing files": {CertFile: filepath.Join(dir, "nope.pem"), KeyFile: filepath.Join(dir, "nope.key")},
		"garbage files": {CertFile: bad, KeyFile: bad},
	} {
		t.Run(name, func(t *testing.T) {
			s := New(config.ServerConfig{TLS: tlsCfg}, t04Quiet, t04OK)
			ln, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			done := make(chan error, 1)
			go func() { done <- s.Serve(ln) }()
			select {
			case err := <-done:
				if err == nil {
					t.Fatal("Serve with an unreadable certificate must return an error")
				}
			case <-time.After(3 * time.Second):
				t.Fatal("Serve hangs with an unreadable certificate")
			}
		})
	}
}

func TestServerWithAccessLogPathRedactor(t *testing.T) {
	buf := &t04Buf{}
	logger := logging.New(config.LogConfig{Level: "debug", Format: "json", HashRoomIDs: true}, buf)
	s := New(config.ServerConfig{}, logger, t04OK,
		WithAccessLogPathRedactor(middleware.RoomPathRedactor(logging.HashRoomID)))
	for _, p := range []string{"/join/secretroomslug", "/secretroomslug/", "/api/v1/meetings"} {
		t04Do(t, s.Handler(), "GET", p)
	}
	out := buf.String()
	if strings.Contains(out, "secretroomslug") || !strings.Contains(out, `"path":"/api/v1/meetings"`) {
		t.Fatalf("log = %s", out)
	}
}
