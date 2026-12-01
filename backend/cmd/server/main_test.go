package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"testing/fstest"
	"time"

	"go.uber.org/goleak"

	"github.com/E2BRAdvisory/aedes/backend/internal/buildinfo"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// testBcryptCost keeps the start-up hashes cheap (bcrypt.MinCost).
const testBcryptCost = 4

// Every test must leave no goroutine behind: the server, the metrics listener and the
// bcrypt pool end with run.
func TestMain(m *testing.M) { goleak.VerifyTestMain(m) }

func randomSecret(t *testing.T) string {
	t.Helper()
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		t.Fatal(err)
	}
	return hex.EncodeToString(b)
}

func writeConfig(t *testing.T, body string) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "config.yaml")
	if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestRunVersionFlag(t *testing.T) {
	var out, errBuf bytes.Buffer
	if code := run(context.Background(), []string{"--version"}, nil, &out, &errBuf, hooks{}); code != 0 {
		t.Fatalf("exit code %d, stderr %q", code, errBuf.String())
	}
	got := out.String()
	if !strings.Contains(got, buildinfo.Version) || !strings.HasSuffix(got, "\n") {
		t.Fatalf("unexpected output %q", got)
	}
}

// A valid configuration starts the server; a context that is already cancelled (the first
// signal arrived during startup) makes it stop at once with exit code 0, and stdout stays empty.
func TestRunValidConfigStartsAndStops(t *testing.T) {
	path := writeConfig(t, "log:\n  level: info\n")
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	var out, errBuf bytes.Buffer
	code := run(ctx, []string{"--config", path, "--listen", "127.0.0.1:0", "--log-level", "debug"},
		[]string{"AEDES_AUTH_SECRET=" + randomSecret(t)}, &out, &errBuf, hooks{PasswordCost: testBcryptCost})
	if code != 0 {
		t.Fatalf("exit code %d, stderr %q", code, errBuf.String())
	}
	if out.Len() != 0 {
		t.Fatalf("stdout must stay empty when serving, got %q", out.String())
	}
	if !strings.Contains(errBuf.String(), "aedes started") {
		t.Fatalf("no start line in the log:\n%s", errBuf.String())
	}
}

func TestRunInvalidConfigListsEveryErrorAndFails(t *testing.T) {
	// An unknown key, a bad value and a placeholder secret: all of them in one run.
	path := writeConfig(t, "auth:\n  secret: changeme\nlog:\n  level: loud\nbogus: 1\n")
	var out, errBuf bytes.Buffer
	code := run(context.Background(), []string{"--config", path}, nil, &out, &errBuf, hooks{PasswordCost: testBcryptCost})
	if code == 0 {
		t.Fatal("exit code 0 for an invalid configuration")
	}
	if out.Len() != 0 {
		t.Fatalf("stdout must stay empty on failure, got %q", out.String())
	}
	msg := errBuf.String()
	for _, want := range []string{"bogus: unknown key", "auth.secret", "log.level"} {
		if !strings.Contains(msg, want) {
			t.Errorf("stderr misses %q:\n%s", want, msg)
		}
	}
	if strings.Contains(msg, "changeme") {
		t.Errorf("stderr should not echo the secret:\n%s", msg)
	}
}

func TestRunMissingExplicitConfigFails(t *testing.T) {
	var out, errBuf bytes.Buffer
	if code := run(context.Background(), []string{"--config", filepath.Join(t.TempDir(), "nope.yaml")}, nil, &out, &errBuf, hooks{PasswordCost: testBcryptCost}); code == 0 {
		t.Fatal("exit code 0 for a missing config file")
	}
}

func TestRunBadFlagExitsTwo(t *testing.T) {
	var out, errBuf bytes.Buffer
	if code := run(context.Background(), []string{"--nope"}, nil, &out, &errBuf, hooks{}); code != 2 {
		t.Fatalf("exit code %d, want 2", code)
	}
}

// ---- lifecycle ----------------------------------------------------------------------------

// syncBuffer is a log sink that tests can read while the server writes.
type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

// testConfig is a minimal valid configuration listening on listen, with /metrics on the
// main listener behind a token. extra holds more top-level sections.
func testConfig(listen, secret, metricsToken, extra string) string {
	return fmt.Sprintf(`server:
  listen: %s
  public_url: http://127.0.0.1
  shutdown_timeout: 3s
log:
  level: info
  format: text
auth:
  secret: %s
observability:
  metrics:
    enabled: true
    token: %s
%s
`, listen, secret, metricsToken, extra)
}

type testServer struct {
	t      *testing.T
	base   string
	addr   net.Addr
	cancel context.CancelFunc
	done   chan int
	log    *syncBuffer
	client *http.Client
	secret string
	token  string
}

// startServer runs the real run() on an ephemeral port. h may carry the hooks under test;
// Ready is set here.
func startServer(t *testing.T, extra string, h hooks) *testServer {
	t.Helper()
	return startServerWith(t, func(listen, secret, token string) string { return testConfig(listen, secret, token, extra) }, h)
}

// startServerWith is startServer with the whole configuration under the test's control.
func startServerWith(t *testing.T, cfg func(listen, secret, token string) string, h hooks) *testServer {
	t.Helper()
	ts := &testServer{t: t, log: &syncBuffer{}, secret: randomSecret(t), token: randomSecret(t), done: make(chan int, 1)}
	path := writeConfig(t, cfg("127.0.0.1:0", ts.secret, ts.token))
	ready := make(chan net.Addr, 1)
	h.Ready = func(a net.Addr) { ready <- a }
	h.PasswordCost = testBcryptCost
	if h.WebFS == nil {
		h.WebFS = fstest.MapFS{} // an empty bundle, whatever backend/internal/web/dist holds
	}
	ctx, cancel := context.WithCancel(context.Background())
	ts.cancel = cancel
	go func() {
		ts.done <- run(ctx, []string{"--config", path}, nil, io.Discard, ts.log, h)
	}()
	select {
	case ts.addr = <-ready:
	case code := <-ts.done:
		cancel()
		t.Fatalf("server exited with %d before it was ready:\n%s", code, ts.log.String())
	case <-time.After(15 * time.Second):
		cancel()
		t.Fatalf("server not ready:\n%s", ts.log.String())
	}
	ts.base = "http://" + ts.addr.String()
	ts.client = &http.Client{
		Timeout:       5 * time.Second,
		Transport:     &http.Transport{DisableKeepAlives: true},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	t.Cleanup(func() {
		cancel()
		select {
		case <-ts.done:
		case <-time.After(15 * time.Second):
			t.Error("server did not stop")
		}
	})
	return ts
}

// reply is what the tests read of a response (the body is already closed).
type reply struct {
	StatusCode int
	Header     http.Header
}

func (ts *testServer) do(method, path, body string, hdr ...string) (reply, string) {
	ts.t.Helper()
	req, err := http.NewRequestWithContext(context.Background(), method, ts.base+path, strings.NewReader(body))
	if err != nil {
		ts.t.Fatal(err)
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	for i := 0; i+1 < len(hdr); i += 2 {
		req.Header.Set(hdr[i], hdr[i+1])
	}
	resp, err := ts.client.Do(req)
	if err != nil {
		ts.t.Fatalf("%s %s: %v", method, path, err)
	}
	defer func() { _ = resp.Body.Close() }()
	b, err := io.ReadAll(resp.Body)
	if err != nil {
		ts.t.Fatal(err)
	}
	return reply{StatusCode: resp.StatusCode, Header: resp.Header}, string(b)
}

func (ts *testServer) get(path string, hdr ...string) (reply, string) {
	ts.t.Helper()
	return ts.do(http.MethodGet, path, "", hdr...)
}

func jsonField(t *testing.T, body, key string) any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal([]byte(body), &m); err != nil {
		t.Fatalf("body %q is not a JSON object: %v", body, err)
	}
	return m[key]
}

// bundleMarker is in the index.html of the fake bundle; placeholderMarker in the shell the web
// handler serves when the bundle is empty.
const (
	bundleMarker      = "FAKE-BUNDLE-INDEX"
	placeholderMarker = "frontend bundle is not built"
)

func TestMainLifecycle(t *testing.T) {
	t.Run("empty bundle", func(t *testing.T) { mainLifecycle(t, fstest.MapFS{}, placeholderMarker) })
	t.Run("bundle with assets", func(t *testing.T) {
		mainLifecycle(t, fstest.MapFS{
			"index.html":          {Data: []byte("<!doctype html><html><head><title>{{ .Title }}</title></head><body>" + bundleMarker + "</body></html>")},
			"tokens.css":          {Data: []byte(":root{--fake:1}")},
			"asset-manifest.json": {Data: []byte(`{"version":1,"entries":{}}`)},
			"assets/ok-1.js":      {Data: []byte("console.log(1)")},
		}, bundleMarker)
	})
}

func mainLifecycle(t *testing.T, bundle fstest.MapFS, marker string) {
	draining := make(chan struct{})
	release := make(chan struct{})
	ts := startServer(t, "", hooks{WebFS: bundle, OnDraining: func() {
		close(draining)
		<-release
	}})

	t.Run("health", func(t *testing.T) {
		resp, body := ts.get("/healthz")
		if resp.StatusCode != http.StatusOK || jsonField(t, body, "status") != "ok" {
			t.Fatalf("/healthz: %d %q", resp.StatusCode, body)
		}
		resp, body = ts.get("/readyz")
		if resp.StatusCode != http.StatusOK || jsonField(t, body, "status") != "ready" {
			t.Fatalf("/readyz: %d %q", resp.StatusCode, body)
		}
	})

	t.Run("security headers on the web bundle and on the API", func(t *testing.T) {
		for _, path := range []string{"/", "/healthz", "/api/v1/nope"} {
			resp, _ := ts.get(path)
			h := resp.Header
			if !strings.Contains(h.Get("Content-Security-Policy"), "default-src 'self'") ||
				!strings.Contains(h.Get("Content-Security-Policy"), "frame-ancestors 'none'") ||
				h.Get("X-Content-Type-Options") != "nosniff" || h.Get("Referrer-Policy") == "" ||
				h.Get("X-Frame-Options") != "DENY" || h.Get("X-Request-Id") == "" {
				t.Errorf("%s: missing security headers: %v", path, h)
			}
			if h.Get("Strict-Transport-Security") != "" {
				t.Errorf("%s: HSTS over plain HTTP", path)
			}
		}
	})

	t.Run("shell and a real 404", func(t *testing.T) {
		resp, body := ts.get("/")
		if resp.StatusCode != http.StatusOK || !strings.Contains(body, marker) {
			t.Fatalf("/: %d %q", resp.StatusCode, body)
		}
		if len(bundle) > 0 {
			if resp, body := ts.get("/tokens.css"); resp.StatusCode != http.StatusOK || body != ":root{--fake:1}" {
				t.Fatalf("/tokens.css: %d %q", resp.StatusCode, body)
			}
			if resp, body := ts.get("/assets/ok-1.js"); resp.StatusCode != http.StatusOK || body != "console.log(1)" {
				t.Fatalf("/assets/ok-1.js: %d %q", resp.StatusCode, body)
			}
		}
		resp, _ = ts.get("/nope/deeper/x.js")
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("unknown path: %d", resp.StatusCode)
		}
		resp, body = ts.get("/api/v1/nope")
		if resp.StatusCode != http.StatusNotFound || jsonField(t, body, "code") != "api.not_found" {
			t.Fatalf("unknown API path: %d %q", resp.StatusCode, body)
		}
		// /ws is the signaling endpoint (P2-T26): mounted, so a request without the headers of an upgrade (here: without
		// an Origin) is refused by the handler with the error registry, not answered with the 404 of an unknown path.
		if resp, body = ts.get("/ws"); resp.StatusCode != http.StatusForbidden || jsonField(t, body, "code") != "auth.forbidden" {
			t.Fatalf("/ws: %d %q", resp.StatusCode, body)
		}
	})

	t.Run("connect token is minted", func(t *testing.T) {
		resp, body := ts.do(http.MethodPost, "/api/v1/session/connect-token", "{}")
		ticket, _ := jsonField(t, body, "ticket").(string)
		if resp.StatusCode != http.StatusOK || len(ticket) != 43 || jsonField(t, body, "url") != "/ws" {
			t.Fatalf("connect-token: %d %q", resp.StatusCode, body)
		}
	})

	t.Run("pages and legacy API are wired", func(t *testing.T) {
		if resp, body := ts.get("/brand"); resp.StatusCode != http.StatusOK || jsonField(t, body, "message") == nil {
			t.Errorf("/brand: %d %q", resp.StatusCode, body)
		}
		if resp, _ := ts.get("/buttons"); resp.StatusCode != http.StatusOK {
			t.Errorf("/buttons: %d", resp.StatusCode)
		}
		// The room shortcut sits on the router, before the SPA fallback.
		resp, _ := ts.get("/some-room")
		if resp.StatusCode != http.StatusFound || resp.Header.Get("Location") != "/join/some-room" {
			t.Errorf("/some-room: %d %q", resp.StatusCode, resp.Header.Get("Location"))
		}
		// A key is needed: 401 with the legacy body, not the SPA.
		resp, body := ts.get("/api/v1/stats")
		if resp.StatusCode != http.StatusUnauthorized || jsonField(t, body, "code") != "auth.invalid_api_key" {
			t.Errorf("/api/v1/stats: %d %q", resp.StatusCode, body)
		}
		// Not configured: the anonymous path is closed.
		if resp, _ = ts.get("/api/v1/turn/credentials"); resp.StatusCode != http.StatusUnauthorized {
			t.Errorf("turn credentials: %d", resp.StatusCode)
		}
		// Login is POST only; GET is the SPA shell.
		if resp, body := ts.get("/login"); resp.StatusCode != http.StatusOK || !strings.Contains(body, marker) {
			t.Errorf("GET /login: %d %q", resp.StatusCode, body)
		}
		if resp, _ := ts.do(http.MethodPost, "/login", `{"username":"x","password":"y"}`); resp.StatusCode != http.StatusUnauthorized {
			t.Errorf("POST /login: %d", resp.StatusCode)
		}
		// Integrations are registered but disabled by default; Mattermost's join route is not the SPA.
		if resp, body := ts.do(http.MethodPost, "/slack", "x"); resp.StatusCode != http.StatusServiceUnavailable {
			t.Errorf("/slack: %d %q", resp.StatusCode, body)
		}
		if _, body := ts.get("/mattermost/join/x"); strings.Contains(body, marker) {
			t.Errorf("/mattermost/join/x served by the SPA")
		}
	})

	t.Run("metrics on the main listener need the token", func(t *testing.T) {
		if resp, _ := ts.get("/metrics"); resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("/metrics without token: %d", resp.StatusCode)
		}
		resp, body := ts.get("/metrics", "Authorization", "Bearer "+ts.token)
		if resp.StatusCode != http.StatusOK || !strings.Contains(body, "aedes_http_requests_total") {
			t.Fatalf("/metrics: %d", resp.StatusCode)
		}
	})

	// Shutdown: the first signal raises the flag, the window is held open by the hook.
	ts.cancel()
	select {
	case <-draining:
	case <-time.After(5 * time.Second):
		t.Fatal("shutdown did not start")
	}
	t.Run("draining", func(t *testing.T) {
		resp, body := ts.get("/readyz")
		if resp.StatusCode != http.StatusServiceUnavailable || jsonField(t, body, "status") != "not_ready" || resp.Header.Get("Retry-After") != "2" {
			t.Errorf("/readyz while draining: %d %q", resp.StatusCode, body)
		}
		if resp, _ = ts.get("/healthz"); resp.StatusCode != http.StatusOK {
			t.Errorf("/healthz while draining: %d (liveness must stay 200)", resp.StatusCode)
		}
		resp, body = ts.do(http.MethodPost, "/api/v1/session/connect-token", "{}")
		if resp.StatusCode != http.StatusServiceUnavailable || jsonField(t, body, "code") != "server.shutting_down" || resp.Header.Get("Retry-After") != "2" {
			t.Errorf("connect-token while draining: %d %q", resp.StatusCode, body)
		}
	})

	start := time.Now()
	close(release)
	select {
	case code := <-ts.done:
		ts.done <- code
		if code != exitOK {
			t.Fatalf("exit code %d, log:\n%s", code, ts.log.String())
		}
	case <-time.After(5 * time.Second):
		t.Fatal("run did not return after the drain")
	}
	if d := time.Since(start); d > 3*time.Second {
		t.Errorf("orderly shutdown took %v, want well under server.shutdown_timeout", d)
	}
	if resp, err := ts.client.Get(ts.base + "/healthz"); err == nil {
		_ = resp.Body.Close()
		t.Error("the listener is still open after shutdown")
	}
	logs := ts.log.String()
	for _, want := range []string{"aedes started", "shutting down", "stopped"} {
		if !strings.Contains(logs, want) {
			t.Errorf("log misses %q:\n%s", want, logs)
		}
	}
	for _, secret := range []string{ts.secret, ts.token} {
		if strings.Contains(logs, secret) {
			t.Error("a secret reached the log")
		}
	}
}

// The run is bounded by server.shutdown_timeout: when the shutdown is stuck, run returns 1
// at the deadline instead of waiting for it.
func TestMainHardExitAtShutdownTimeout(t *testing.T) {
	release := make(chan struct{})
	entered := make(chan struct{})
	fired := make(chan time.Time)
	var asked time.Duration
	var mu sync.Mutex
	ts := startServer(t, "", hooks{
		OnDraining: func() { close(entered); <-release },
		After: func(d time.Duration) <-chan time.Time {
			mu.Lock()
			asked = d
			mu.Unlock()
			return fired
		},
	})
	ts.cancel()
	<-entered
	select {
	case code := <-ts.done:
		t.Fatalf("run returned %d before the deadline", code)
	case <-time.After(100 * time.Millisecond):
	}
	fired <- time.Now()
	select {
	case code := <-ts.done:
		ts.done <- code
		if code != exitError {
			t.Fatalf("exit code %d, want 1", code)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("run did not return at the deadline")
	}
	mu.Lock()
	defer mu.Unlock()
	if asked != 3*time.Second {
		t.Errorf("hard-exit timer %v, want server.shutdown_timeout (3s)", asked)
	}
	if !strings.Contains(ts.log.String(), "shutdown deadline reached") {
		t.Errorf("no deadline line in the log:\n%s", ts.log.String())
	}
	close(release) // let the stuck shutdown goroutine finish (no goroutine may outlive the test)
}

// A second SIGTERM ends the process at once, whatever is still running.
func TestMainSecondSignalExitsImmediately(t *testing.T) {
	release := make(chan struct{})
	entered := make(chan struct{})
	force := make(chan struct{})
	ts := startServer(t, "", hooks{
		Force:      force,
		OnDraining: func() { close(entered); <-release },
		After:      func(time.Duration) <-chan time.Time { return nil }, // the deadline never fires
	})
	ts.cancel()
	<-entered
	close(force)
	select {
	case code := <-ts.done:
		ts.done <- code
		if code != exitError {
			t.Fatalf("exit code %d, want 1", code)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("run ignored the second signal")
	}
	if !strings.Contains(ts.log.String(), "second termination signal") {
		t.Errorf("no forced-exit line in the log:\n%s", ts.log.String())
	}
	close(release)
}

// A port in use is a startup failure: exit 1 and a log line that names the address.
func TestMainPortInUse(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln.Close() }()
	path := writeConfig(t, testConfig(ln.Addr().String(), randomSecret(t), randomSecret(t), ""))
	var out bytes.Buffer
	logs := &syncBuffer{}
	code := run(context.Background(), []string{"--config", path}, nil, &out, logs, hooks{PasswordCost: testBcryptCost})
	if code != exitError {
		t.Fatalf("exit code %d, want 1", code)
	}
	msg := logs.String()
	if !strings.Contains(msg, "cannot listen") || !strings.Contains(msg, ln.Addr().String()) {
		t.Fatalf("unclear log for a busy port:\n%s", msg)
	}
}

// The dedicated metrics listener failing is fatal too, and the main listener is closed.
func TestMainMetricsPortInUse(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln.Close() }()
	secret := randomSecret(t)
	cfg := fmt.Sprintf("server:\n  listen: 127.0.0.1:0\n  shutdown_timeout: 3s\nlog:\n  level: info\n  format: text\nauth:\n  secret: %s\n"+
		"observability:\n  metrics:\n    enabled: true\n    listen: %s\n", secret, ln.Addr().String())
	path := writeConfig(t, cfg)
	logs := &syncBuffer{}
	done := make(chan int, 1)
	var readyCalled atomic.Bool
	go func() {
		done <- run(context.Background(), []string{"--config", path}, nil, io.Discard, logs,
			hooks{PasswordCost: testBcryptCost, Ready: func(net.Addr) { readyCalled.Store(true) }})
	}()
	select {
	case code := <-done:
		if code != exitError {
			t.Fatalf("exit code %d, want 1:\n%s", code, logs.String())
		}
	case <-time.After(15 * time.Second):
		t.Fatal("run did not stop after the metrics listener failed")
	}
	if !strings.Contains(logs.String(), "cannot listen for metrics") || strings.Contains(logs.String(), "aedes started") || readyCalled.Load() {
		t.Fatalf("a busy metrics port must fail before anything is served or reported started:\n%s", logs.String())
	}
}

// reloadRig is a running server whose SIGHUP channel and configuration file the test drives.
type reloadRig struct {
	t      *testing.T
	path   string
	reload chan os.Signal
	logs   *syncBuffer
	base   string
	client *http.Client
	secret string
	token  string
}

func startReloadRig(t *testing.T, extra string) *reloadRig {
	t.Helper()
	r := &reloadRig{t: t, reload: make(chan os.Signal, 1), logs: &syncBuffer{}, secret: randomSecret(t), token: randomSecret(t)}
	r.path = writeConfig(t, testConfig("127.0.0.1:0", r.secret, r.token, extra))
	ready := make(chan net.Addr, 1)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan int, 1)
	go func() {
		done <- run(ctx, []string{"--config", r.path}, nil, io.Discard, r.logs, hooks{
			PasswordCost: testBcryptCost, Reload: r.reload, Ready: func(a net.Addr) { ready <- a }, WebFS: fstest.MapFS{},
		})
	}()
	t.Cleanup(func() {
		cancel()
		<-done
	})
	r.base = "http://" + (<-ready).String()
	r.client = &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{DisableKeepAlives: true}}
	return r
}

func (r *reloadRig) readyz() (int, string) {
	r.t.Helper()
	resp, err := r.client.Get(r.base + "/readyz")
	if err != nil {
		r.t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(b)
}

func (r *reloadRig) write(body string) {
	r.t.Helper()
	if err := os.WriteFile(r.path, []byte(body), 0o600); err != nil {
		r.t.Fatal(err)
	}
}

// hup sends SIGHUP and waits until the handler has produced a line containing want.
func (r *reloadRig) hup(want string) {
	r.t.Helper()
	r.reload <- syscall.SIGHUP
	r.waitLog(want)
}

func (r *reloadRig) waitLog(want string) {
	r.t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if strings.Contains(r.logs.String(), want) {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	r.t.Fatalf("log never showed %q:\n%s", want, r.logs.String())
}

func (r *reloadRig) waitReadyz(want int) string {
	r.t.Helper()
	var body string
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		var code int
		if code, body = r.readyz(); code == want {
			return body
		}
		time.Sleep(10 * time.Millisecond)
	}
	r.t.Fatalf("/readyz never became %d: %s", want, body)
	return ""
}

// SIGHUP follows [03] 3.3: with ai.hot_reload false (the default) it is ignored with one
// log line and nothing is read or adopted; with it true the file is re-read, a broken one
// keeps the running configuration and makes /readyz report it, a fixed one clears it.
func TestMainReloadOnSIGHUP(t *testing.T) {
	const ignored = "SIGHUP ignored: ai.hot_reload is false"
	const reloaded = "configuration reloaded"
	t.Run("flag off, invalid file: ignored", func(t *testing.T) {
		r := startReloadRig(t, "")
		r.write("bogus: 1\n")
		r.hup(ignored)
		if code, body := r.readyz(); code != http.StatusOK || strings.Contains(body, `"config":"failed"`) {
			t.Fatalf("/readyz after an ignored SIGHUP: %d %s", code, body)
		}
		if l := r.logs.String(); strings.Contains(l, "reload failed") || strings.Contains(l, reloaded) {
			t.Fatalf("the file was read although the flag is off:\n%s", l)
		}
	})
	t.Run("flag off, valid ai change: not adopted", func(t *testing.T) {
		r := startReloadRig(t, "")
		r.write(testConfig("127.0.0.1:0", r.secret, r.token, "ai:\n  hot_reload: true\n  max_context_messages: 7\n"))
		r.hup(ignored)
		// A second signal proves that the flag is read from the configuration in use, which
		// the first one did not change.
		r.reload <- syscall.SIGHUP
		time.Sleep(50 * time.Millisecond)
		if strings.Count(r.logs.String(), ignored) < 1 || strings.Contains(r.logs.String(), reloaded) {
			t.Fatalf("ai.* was adopted with the flag off:\n%s", r.logs.String())
		}
	})
	t.Run("flag on, valid change: adopted", func(t *testing.T) {
		r := startReloadRig(t, "ai:\n  hot_reload: true\n")
		r.write(testConfig("127.0.0.1:0", r.secret, r.token, "ai:\n  hot_reload: true\n  max_context_messages: 7\n"))
		r.hup(reloaded)
		if l := r.logs.String(); !strings.Contains(l, "generation=2") || !strings.Contains(l, "ai_changed=true") || strings.Contains(l, ignored) {
			t.Fatalf("reload not adopted:\n%s", l)
		}
		if code, _ := r.readyz(); code != http.StatusOK {
			t.Fatalf("/readyz: %d", code)
		}
	})
	t.Run("flag on, invalid file then fixed", func(t *testing.T) {
		const on = "ai:\n  hot_reload: true\n"
		r := startReloadRig(t, on)
		r.write("bogus: 1\n")
		r.reload <- syscall.SIGHUP
		if body := r.waitReadyz(http.StatusServiceUnavailable); !strings.Contains(body, `"config":"failed"`) {
			t.Fatalf("body %s", body)
		}
		r.waitLog("keeping the running configuration")
		// The previous configuration is still the one in use: the next SIGHUP is not ignored.
		r.write(testConfig("127.0.0.1:0", r.secret, r.token, on))
		r.hup("generation=2")
		r.waitReadyz(http.StatusOK)
		if strings.Contains(r.logs.String(), ignored) {
			t.Fatalf("SIGHUP ignored although ai.hot_reload is true:\n%s", r.logs.String())
		}
	})
}

// The rate class of the connect-token mint is wired (the endpoint panics without it) and
// limits per client address.
func TestMainConnectTokenRateLimited(t *testing.T) {
	ts := startServer(t, "ratelimit:\n  http:\n    connect_token: {max: 2, window: 1m, burst: 2}\n", hooks{PasswordCost: testBcryptCost})
	for i := 0; i < 2; i++ {
		if resp, _ := ts.do(http.MethodPost, "/api/v1/session/connect-token", "{}"); resp.StatusCode != http.StatusOK {
			t.Fatalf("request %d: %d", i+1, resp.StatusCode)
		}
	}
	resp, body := ts.do(http.MethodPost, "/api/v1/session/connect-token", "{}")
	if resp.StatusCode != http.StatusTooManyRequests || jsonField(t, body, "code") != "rate.limited" || resp.Header.Get("Retry-After") == "" {
		t.Fatalf("third request: %d %q", resp.StatusCode, body)
	}
}

// The room-activity oracle is behind its rate class, and the IP allow-list covers every
// route, the static ones included.
func TestMainIPAllowListCoversEveryRoute(t *testing.T) {
	ts := startServer(t, "http:\n  ip_allow: [\"10.0.0.0/8\"]\n", hooks{PasswordCost: testBcryptCost})
	for _, path := range []string{"/", "/healthz", "/api/v1/stats", "/metrics"} {
		resp, body := ts.get(path)
		if resp.StatusCode != http.StatusForbidden || jsonField(t, body, "code") != "auth.forbidden" {
			t.Errorf("%s: %d %q", path, resp.StatusCode, body)
		}
	}
}

func TestMainIsRoomActiveRateLimited(t *testing.T) {
	ts := startServer(t, "ratelimit:\n  http:\n    is_room_active: {max: 1, window: 1m, burst: 1}\n", hooks{PasswordCost: testBcryptCost})
	first, _ := ts.do(http.MethodPost, "/isRoomActive", `{"roomId":"abc"}`)
	if first.StatusCode == http.StatusTooManyRequests {
		t.Fatalf("first request already limited")
	}
	second, _ := ts.do(http.MethodPost, "/isRoomActive", `{"roomId":"abc"}`)
	if second.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("second request: %d, want 429", second.StatusCode)
	}
}

// The webhook-style fan-out: every consumer receives the event in order, a panicking one is
// reported and does not stop the others, and a nil consumer is ignored.
func TestFanoutSink(t *testing.T) {
	var order []string
	rec := func(name string) room.EventSink { return sinkFunc(func(room.Event) { order = append(order, name) }) }
	var faults []string
	f := newFanoutSink(func(name string, _ any) { faults = append(faults, name) },
		namedSink{"a", rec("a")},
		namedSink{"boom", sinkFunc(func(room.Event) { panic("sink bug") })},
		namedSink{"nil", nil},
		namedSink{"b", rec("b")},
	)
	f.Publish(room.RoomCreated{})
	f.Publish(room.RoomClosed{Reason: room.CloseReasonIdle})
	if got := strings.Join(order, ","); got != "a,b,a,b" {
		t.Errorf("delivery order %q", got)
	}
	if got := strings.Join(faults, ","); got != "boom,boom" {
		t.Errorf("faults %q", got)
	}
	newFanoutSink(nil).Publish(room.RoomCreated{}) // no consumers, no fault handler: no-op
	newFanoutSink(nil, namedSink{"boom", sinkFunc(func(room.Event) { panic("x") })}).Publish(room.RoomCreated{})
}

type sinkFunc func(room.Event)

func (f sinkFunc) Publish(e room.Event) { f(e) }

// The dedicated /metrics listener sits behind the same IP allow-list as every other route.
func TestMainMetricsListenerIPAllow(t *testing.T) {
	for _, tc := range []struct {
		name  string
		allow string
		want  int
	}{
		{"excluded address", `["10.0.0.0/8"]`, http.StatusForbidden},
		{"allowed address reaches the token check", `["127.0.0.0/8"]`, http.StatusUnauthorized},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ln, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			maddr := ln.Addr().String()
			_ = ln.Close()
			ts := startServerWith(t, func(listen, secret, token string) string {
				return fmt.Sprintf("server:\n  listen: %s\n  shutdown_timeout: 3s\nlog:\n  level: info\n  format: text\nauth:\n  secret: %s\n"+
					"http:\n  ip_allow: %s\nobservability:\n  metrics:\n    enabled: true\n    listen: %s\n    token: %s\n", listen, secret, tc.allow, maddr, token)
			}, hooks{})
			resp, err := ts.client.Get("http://" + maddr + "/metrics")
			if err != nil {
				t.Fatal(err)
			}
			_ = resp.Body.Close()
			if resp.StatusCode != tc.want {
				t.Fatalf("status %d, want %d", resp.StatusCode, tc.want)
			}
		})
	}
}

// The HTTP drain never gets more than server.shutdown_timeout, so that a regular shutdown
// cannot be turned into a hard exit by the drain alone.
func TestHTTPDrainBudget(t *testing.T) {
	for _, total := range []time.Duration{10 * time.Second, 3 * time.Second, time.Second, 100 * time.Millisecond} {
		got := httpDrainBudget(total)
		if got <= 0 || got >= total || got != total*9/10 {
			t.Errorf("httpDrainBudget(%v) = %v", total, got)
		}
	}
}

// The registered closers run once, in reverse order, after a normal run and after a start-up
// that fails half way (the pool and the web handler were already built).
func TestMainClosersRunOnceInReverseOrder(t *testing.T) {
	for _, tc := range []struct {
		name string
		fail bool
	}{{"normal stop", false}, {"failed start", true}} {
		t.Run(tc.name, func(t *testing.T) {
			var mu sync.Mutex
			var calls []string
			closer := func(n string) func() {
				return func() { mu.Lock(); calls = append(calls, n); mu.Unlock() }
			}
			h := hooks{PasswordCost: testBcryptCost, Closers: []func(){closer("first"), closer("second")}}
			path := writeConfig(t, testConfig("127.0.0.1:0", randomSecret(t), randomSecret(t), ""))
			var code int
			if tc.fail {
				h.AfterBuild = func() error { return errors.New("boom") }
				code = run(context.Background(), []string{"--config", path}, nil, io.Discard, io.Discard, h)
				if code != exitError {
					t.Fatalf("exit %d, want 1", code)
				}
			} else {
				ctx, cancel := context.WithCancel(context.Background())
				cancel()
				if code = run(ctx, []string{"--config", path}, nil, io.Discard, io.Discard, h); code != exitOK {
					t.Fatalf("exit %d", code)
				}
			}
			mu.Lock()
			defer mu.Unlock()
			if strings.Join(calls, ",") != "second,first" {
				t.Fatalf("closer calls %v, want [second first]", calls)
			}
		})
	}
}

// Two termination signals in quick succession always end in the immediate exit: the second
// one is counted even if it arrives before the first has been handled.
func TestWatchSignalsCountsTwoSignals(t *testing.T) {
	sigc := make(chan os.Signal, 2)
	sigc <- syscall.SIGTERM
	sigc <- syscall.SIGTERM // both already pending when the watcher starts
	var cancelled atomic.Bool
	force := make(chan struct{})
	go watchSignals(sigc, func() { cancelled.Store(true) }, force)
	select {
	case <-force:
	case <-time.After(5 * time.Second):
		t.Fatal("the second signal did not force the exit")
	}
	if !cancelled.Load() {
		t.Fatal("the first signal did not cancel the context")
	}
	// One signal alone only starts the graceful shutdown.
	one := make(chan os.Signal, 2)
	one <- syscall.SIGINT
	force2 := make(chan struct{})
	go watchSignals(one, func() {}, force2)
	select {
	case <-force2:
		t.Fatal("a single signal forced the exit")
	case <-time.After(100 * time.Millisecond):
	}
	one <- syscall.SIGINT // lets the goroutine end
}

// The authenticated TURN credentials share the `api` rate class.
func TestMainTurnCredentialsRateLimited(t *testing.T) {
	ts := startServer(t, "ratelimit:\n  http:\n    api: {max: 1, window: 1m, burst: 1}\n", hooks{})
	if resp, _ := ts.get("/api/v1/turn/credentials"); resp.StatusCode == http.StatusTooManyRequests {
		t.Fatal("first request already limited")
	}
	resp, body := ts.get("/api/v1/turn/credentials")
	if resp.StatusCode != http.StatusTooManyRequests || jsonField(t, body, "code") != "rate.limited" {
		t.Fatalf("second request: %d %q", resp.StatusCode, body)
	}
}
