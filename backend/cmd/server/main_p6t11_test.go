package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/tunnel"
)

func TestP6T11MaintenanceKind(t *testing.T) {
	for path, want := range map[string]routeKind{
		"/healthz": routeOps, "/readyz": routeOps, "/metrics": routeOps,
		"/healthz/": routePage, "/metricsx": routePage, "/api": routeMachine, "/api/v1/stats": routeMachine,
		"/apix": routePage, "/ws": routeMachine, "/slack": routeMachine, "/mattermost": routeMachine,
		"/mattermost/join/abc": routePage, "/": routePage, "/join/room": routePage, "/room": routePage,
		"/login": routePage, "/assets/app.js": routePage,
	} {
		if got := maintenanceKind(path); got != want {
			t.Errorf("maintenanceKind(%q) = %d, want %d", path, got, want)
		}
	}
}

// Wiring: server.maintenance reaches the HTTP chain. Route by route (see maintenanceChain).
func TestMainWiringMaintenance(t *testing.T) {
	ts := startServerWith(t, func(listen, secret, token string) string {
		return fmt.Sprintf("server:\n  listen: %s\n  public_url: http://127.0.0.1\n  shutdown_timeout: 3s\n  maintenance: true\nlog:\n  level: info\n  format: text\nauth:\n  secret: %s\nobservability:\n  metrics:\n    enabled: true\n    token: %s\n", listen, secret, token)
	}, hooks{})
	if !strings.Contains(ts.log.String(), "maintenance mode is on") {
		t.Errorf("no start-up warning:\n%s", ts.log.String())
	}
	// App routes: the static page, 503, Retry-After, no store, and the standard security headers.
	for _, tc := range []struct{ method, path string }{
		{"GET", "/"}, {"GET", "/newcall"}, {"GET", "/join?room=abc"}, {"GET", "/join/demo-room"}, {"GET", "/demo-room"},
		{"GET", "/login"}, {"POST", "/login"}, {"GET", "/auth/login"}, {"GET", "/profile"}, {"GET", "/assets/x.js"},
		{"GET", "/mattermost/join/abc"}, {"GET", "/brand"}, {"POST", "/isRoomActive"},
	} {
		resp, body := ts.do(tc.method, tc.path, "")
		if resp.StatusCode != http.StatusServiceUnavailable {
			t.Errorf("%s %s: %d, want 503 (no redirect, no shell)", tc.method, tc.path, resp.StatusCode)
			continue
		}
		if resp.Header.Get("Retry-After") == "" || resp.Header.Get("Cache-Control") != "no-store" ||
			!strings.HasPrefix(resp.Header.Get("Content-Type"), "text/html") || resp.Header.Get("Location") != "" {
			t.Errorf("%s %s: headers %v", tc.method, tc.path, resp.Header)
		}
		if csp := resp.Header.Get("Content-Security-Policy"); !strings.Contains(csp, "default-src 'self'") {
			t.Errorf("%s %s: no CSP on the maintenance page: %q", tc.method, tc.path, csp)
		}
		if strings.Contains(strings.ToLower(body), "<script") || !strings.Contains(body, "<h1>") {
			t.Errorf("%s %s: body %q", tc.method, tc.path, body)
		}
	}
	// Machine routes: JSON 503 from the error registry.
	for _, tc := range []struct{ method, path string }{
		{"GET", "/api/v1/stats"}, {"POST", "/api/v1/session/connect-token"}, {"GET", "/api/v1/ai/providers"},
		{"GET", "/ws"}, {"POST", "/slack"}, {"POST", "/mattermost"},
	} {
		resp, body := ts.do(tc.method, tc.path, "{}")
		if resp.StatusCode != http.StatusServiceUnavailable || jsonField(t, body, "code") != "server.unavailable" ||
			resp.Header.Get("Retry-After") == "" || !strings.HasPrefix(resp.Header.Get("Content-Type"), "application/json") {
			t.Errorf("%s %s: %d %v %q", tc.method, tc.path, resp.StatusCode, resp.Header, body)
		}
	}
	// A deliberate 503 is not a fault: the access lines are info, never error.
	for _, line := range strings.Split(ts.log.String(), "\n") {
		if strings.Contains(line, "http request") && strings.Contains(line, "status=503") && !strings.Contains(line, "level=INFO") {
			t.Fatalf("maintenance 503 not logged at info: %s", line)
		}
	}
	if strings.Contains(ts.log.String(), "level=ERROR") {
		t.Errorf("an error line was logged in maintenance:\n%s", ts.log.String())
	}
	// Operations endpoints are not affected.
	if resp, body := ts.get("/healthz"); resp.StatusCode != http.StatusOK {
		t.Errorf("/healthz: %d %s", resp.StatusCode, body)
	}
	if resp, body := ts.get("/readyz"); resp.StatusCode != http.StatusOK {
		t.Errorf("/readyz: %d %s", resp.StatusCode, body)
	}
	if resp, _ := ts.get("/metrics", "Authorization", "Bearer "+ts.token); resp.StatusCode != http.StatusOK {
		t.Errorf("/metrics: %d", resp.StatusCode)
	}
}

// With the flag off nothing is intercepted (the same server, no maintenance key).
func TestMainWiringMaintenanceOffByDefault(t *testing.T) {
	ts := startServer(t, "", hooks{})
	if resp, body := ts.get("/"); resp.StatusCode != http.StatusOK || strings.Contains(body, "<h1>") && strings.Contains(body, "serviced") {
		t.Fatalf("/: %d %q", resp.StatusCode, body)
	}
	if resp, _ := ts.get("/api/v1/stats"); resp.StatusCode == http.StatusServiceUnavailable {
		t.Fatal("API answers 503 without maintenance")
	}
}

// Wiring: stats.* reaches /stats and the CSP, and only while enabled.
func TestMainWiringUmami(t *testing.T) {
	const id = "7d9c2a40-1f7e-4c55-9a51-0d2f4b6e8a13"
	on := startServer(t, "stats:\n  enabled: true\n  src: https://umami.example.org/script.js\n  website_id: "+id+"\n", hooks{})
	resp, body := on.get("/stats")
	if resp.StatusCode != http.StatusOK || jsonField(t, body, "enabled") != true || jsonField(t, body, "src") != "https://umami.example.org/script.js" || jsonField(t, body, "id") != id {
		t.Fatalf("/stats: %d %q", resp.StatusCode, body)
	}
	csp := resp.Header.Get("Content-Security-Policy")
	if !strings.Contains(csp, "script-src 'self' 'wasm-unsafe-eval' https://umami.example.org;") ||
		!strings.Contains(csp, "connect-src 'self' ws://127.0.0.1 https://umami.example.org;") || strings.Count(csp, "umami.example.org") != 2 {
		t.Fatalf("CSP: %s", csp)
	}
	off := startServer(t, "stats:\n  enabled: false\n  src: https://umami.example.org/script.js\n  website_id: "+id+"\n", hooks{})
	resp, body = off.get("/stats")
	if jsonField(t, body, "enabled") != false || strings.Contains(body, "umami") || strings.Contains(resp.Header.Get("Content-Security-Policy"), "umami") {
		t.Fatalf("disabled /stats leaks: %q %s", body, resp.Header.Get("Content-Security-Policy"))
	}
}

// P6-T12 wiring (the sentry block continues the observability section of testConfig): observability.sentry.browser_dsn reaches /stats and the connect-src of the CSP, only while
// set, and the server DSN reaches neither.
func TestMainWiringSentryBrowserDSN(t *testing.T) {
	const browser = "https://browserkey5678@o2.ingest.example.org/20"
	on := startServer(t, "  sentry:\n    dsn: https://SERVERKEY1234@o1.ingest.example.com/10\n    browser_dsn: "+browser+"\n    environment: staging\n", hooks{})
	resp, body := on.get("/stats")
	if resp.StatusCode != http.StatusOK || !strings.Contains(body, `"sentry":{"dsn":"`+browser+`","environment":"staging"}`) {
		t.Fatalf("/stats: %d %q", resp.StatusCode, body)
	}
	csp := resp.Header.Get("Content-Security-Policy")
	if !strings.Contains(csp, "connect-src 'self' ws://127.0.0.1 https://o2.ingest.example.org;") || strings.Count(csp, "ingest.example") != 1 {
		t.Fatalf("CSP: %s", csp)
	}
	if strings.Contains(body+csp, "SERVERKEY1234") || strings.Contains(body+csp, "o1.ingest") {
		t.Fatalf("the server DSN leaked: %q %s", body, csp)
	}
	off := startServer(t, "  sentry:\n    dsn: https://SERVERKEY1234@o1.ingest.example.com/10\n", hooks{})
	resp, body = off.get("/stats")
	if strings.Contains(body, "sentry") || strings.Contains(body, "SERVERKEY1234") || strings.Contains(resp.Header.Get("Content-Security-Policy"), "ingest") {
		t.Fatalf("unset browser_dsn leaks: %q %s", body, resp.Header.Get("Content-Security-Policy"))
	}
}

// fakeTunnel is a tunnel.Tunnel that never touches the network.
type fakeTunnel struct {
	done   chan struct{}
	closed atomic.Int32
	once   sync.Once
}

func (f *fakeTunnel) URL() string           { return "https://demo-1234.ngrok.example" }
func (f *fakeTunnel) Done() <-chan struct{} { return f.done }
func (f *fakeTunnel) Close() error          { f.closed.Add(1); f.once.Do(func() { close(f.done) }); return nil }

func waitLog(t *testing.T, ts *testServer, want string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if strings.Contains(ts.log.String(), want) {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("log never contained %q:\n%s", want, ts.log.String())
}

// Wiring: tunnel.* reaches the provider with the bound address and the token, the URL is logged,
// the token never is, and the tunnel is closed with the server.
func TestMainWiringTunnel(t *testing.T) {
	token := randomSecret(t)
	ft := &fakeTunnel{done: make(chan struct{})}
	var (
		mu  sync.Mutex
		got tunnel.Config
	)
	h := hooks{Tunnel: func(_ context.Context, cfg tunnel.Config) (tunnel.Tunnel, error) {
		mu.Lock()
		got = cfg
		mu.Unlock()
		return ft, nil
	}}
	ts := startServer(t, "tunnel:\n  enabled: true\n  authtoken: "+token+"\n", h)
	waitLog(t, ts, "public tunnel open")
	mu.Lock()
	cfg := got
	mu.Unlock()
	if want := "http://" + ts.addr.String(); cfg.Upstream != want {
		t.Errorf("upstream = %q, want %q", cfg.Upstream, want)
	}
	if cfg.AuthToken.Reveal() != token { //aedes:allow-secret-compare test: checks the provider received the configured token
		t.Error("the provider did not receive the configured authtoken")
	}
	if !strings.Contains(ts.log.String(), "https://demo-1234.ngrok.example") {
		t.Errorf("public URL not logged:\n%s", ts.log.String())
	}
	if strings.Contains(ts.log.String(), token) {
		t.Error("authtoken in the log")
	}
	if resp, _ := ts.get("/healthz"); resp.StatusCode != http.StatusOK {
		t.Errorf("/healthz: %d", resp.StatusCode)
	}
	ts.cancel()
	select {
	case <-ft.done: // closed by the shutdown
	case <-time.After(10 * time.Second):
		t.Fatal("tunnel was not closed on shutdown")
	}
	if ft.closed.Load() != 1 {
		t.Errorf("tunnel closed %d times, want 1", ft.closed.Load())
	}
}

// A tunnel that fails to start (error quoting the token) is logged without it and the server
// keeps serving.
func TestMainWiringTunnelFailureIsNotFatal(t *testing.T) {
	token := randomSecret(t)
	h := hooks{Tunnel: func(context.Context, tunnel.Config) (tunnel.Tunnel, error) {
		return nil, errors.New("authentication failed for token " + token)
	}}
	ts := startServer(t, "tunnel:\n  enabled: true\n  authtoken: "+token+"\n", h)
	waitLog(t, ts, "tunnel failed to start")
	if strings.Contains(ts.log.String(), token) {
		t.Errorf("authtoken in the log:\n%s", ts.log.String())
	}
	if resp, _ := ts.get("/healthz"); resp.StatusCode != http.StatusOK {
		t.Errorf("/healthz: %d", resp.StatusCode)
	}
}

// Disabled: the provider is never called.
func TestMainWiringTunnelOffNeverStarts(t *testing.T) {
	var calls atomic.Int32
	h := hooks{Tunnel: func(context.Context, tunnel.Config) (tunnel.Tunnel, error) {
		calls.Add(1)
		return nil, errors.New("no")
	}}
	ts := startServer(t, "", h)
	ts.get("/healthz")
	if calls.Load() != 0 {
		t.Fatal("tunnel started while tunnel.enabled is false")
	}
}

func TestP6T11TunnelUpstream(t *testing.T) {
	for in, want := range map[string]string{
		"127.0.0.1:3000": "http://127.0.0.1:3000", "[::]:8080": "http://127.0.0.1:8080", "0.0.0.0:80": "http://127.0.0.1:80",
		"10.1.2.3:3000": "http://10.1.2.3:3000", "[fd00::1]:3000": "http://[fd00::1]:3000", "127.0.0.1:0": "",
	} {
		a, err := net.ResolveTCPAddr("tcp", in)
		if err != nil {
			t.Fatal(err)
		}
		got, ok := tunnelUpstream(a)
		if got != want || ok != (want != "") {
			t.Errorf("tunnelUpstream(%s) = %q, %v; want %q", in, got, ok, want)
		}
	}
}

func TestP6T11CoversLoopback(t *testing.T) {
	for _, tc := range []struct {
		in   []string
		want bool
	}{
		{nil, false}, {[]string{"10.0.0.0/8"}, false}, {[]string{"127.0.0.1/32"}, true}, {[]string{"127.0.0.0/8"}, true},
		{[]string{"::1"}, true}, {[]string{"0.0.0.0/0"}, true}, {[]string{"junk", "192.168.0.1"}, false}, {[]string{"127.0.0.1"}, true},
	} {
		if got := coversLoopback(tc.in); got != tc.want {
			t.Errorf("coversLoopback(%v) = %v", tc.in, got)
		}
	}
}

// The tunnel is unsafe without the loopback as a trusted proxy, and with it in ip_allow: both warn,
// naming the keys and nothing secret.
func TestMainWiringTunnelTrustWarnings(t *testing.T) {
	token := randomSecret(t)
	h := hooks{Tunnel: func(context.Context, tunnel.Config) (tunnel.Tunnel, error) {
		return &fakeTunnel{done: make(chan struct{})}, nil
	}}
	ts := startServerWith(t, func(listen, secret, _ string) string {
		return "server:\n  listen: " + listen + "\n  public_url: http://127.0.0.1\n  shutdown_timeout: 3s\nhttp:\n  ip_allow: [\"127.0.0.1/32\"]\nauth:\n  secret: " + secret +
			"\ntunnel:\n  enabled: true\n  authtoken: " + token + "\n"
	}, h)
	waitLog(t, ts, "public tunnel open")
	out := ts.log.String()
	if !strings.Contains(out, "server.trusted_proxies does not include it") || !strings.Contains(out, "http.ip_allow admits the loopback") {
		t.Fatalf("missing warnings:\n%s", out)
	}
	if strings.Contains(out, token) {
		t.Fatal("authtoken in the log")
	}
	// With the loopback trusted and no allow-list: no warning.
	ok := startServerWith(t, func(listen, secret, _ string) string {
		return "server:\n  listen: " + listen + "\n  public_url: http://127.0.0.1\n  shutdown_timeout: 3s\n  trusted_proxies: [\"127.0.0.1/32\"]\nauth:\n  secret: " + secret +
			"\ntunnel:\n  enabled: true\n  authtoken: " + token + "\n"
	}, h)
	waitLog(t, ok, "public tunnel open")
	if strings.Contains(ok.log.String(), "level=WARN") && strings.Contains(ok.log.String(), "loopback") {
		t.Fatalf("unexpected warning:\n%s", ok.log.String())
	}
}

// server.tls (in-process TLS): no tunnel is opened and the provider is never called.
func TestMainWiringTunnelRefusedWithTLS(t *testing.T) {
	var calls atomic.Int32
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	cfg, _, err := config.Load("", []string{"AEDES_AUTH_SECRET=" + randomSecret(t)})
	if err != nil {
		t.Fatal(err)
	}
	cfg.Tunnel = config.TunnelConfig{Enabled: true, AuthToken: config.Secret(randomSecret(t))}
	cfg.Server.TLS = config.TLSConfig{CertFile: "/c.pem", KeyFile: "/k.pem"}
	closeFn := startTunnel(context.Background(), cfg, logger, &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 3000},
		func(context.Context, tunnel.Config) (tunnel.Tunnel, error) {
			calls.Add(1)
			return nil, errors.New("must not be called")
		})
	closeFn()
	if calls.Load() != 0 {
		t.Fatal("the tunnel started although the server terminates TLS")
	}
	cfg.Server.TLS = config.TLSConfig{}
	closeFn = startTunnel(context.Background(), cfg, logger, &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 3000},
		func(context.Context, tunnel.Config) (tunnel.Tunnel, error) { calls.Add(1); return nil, errors.New("x") })
	closeFn()
	if calls.Load() != 1 {
		t.Fatal("control: without TLS the provider must be called")
	}
}
