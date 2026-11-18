package main

import (
	"bytes"
	"context"
	"encoding/pem"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func hcRun(t *testing.T, args ...string) (int, string) {
	t.Helper()
	var out, errb bytes.Buffer
	env := []string{"AEDES_AUTH_SECRET=" + randomSecret(t), "AEDES_CONFIG=" + writeConfig(t, "log:\n  level: info\n")}
	code := runHealthcheck(context.Background(), args, env, &out, &errb)
	return code, out.String() + errb.String()
}

func hcServer(t *testing.T, h http.HandlerFunc) string {
	t.Helper()
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	return strings.TrimPrefix(srv.URL, "http://")
}

func TestMainHealthcheckHealthy(t *testing.T) {
	addr := hcServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/healthz" || r.Method != http.MethodGet {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.WriteHeader(http.StatusOK)
	})
	if code, msg := hcRun(t, "--listen", addr); code != exitOK {
		t.Fatalf("code %d: %s", code, msg)
	}
}

func TestMainHealthcheckNotListening(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	_ = ln.Close()
	if code, _ := hcRun(t, "--listen", addr); code != exitError {
		t.Fatalf("code %d, want %d", code, exitError)
	}
}

func TestMainHealthcheckBadStatus(t *testing.T) {
	for _, st := range []int{http.StatusServiceUnavailable, http.StatusForbidden, http.StatusFound, http.StatusNoContent} {
		addr := hcServer(t, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(st) })
		if code, _ := hcRun(t, "--listen", addr); code != exitError {
			t.Fatalf("status %d: code %d, want %d", st, code, exitError)
		}
	}
}

func TestMainHealthcheckTimeout(t *testing.T) {
	release := make(chan struct{})
	addr := hcServer(t, func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-release:
		case <-r.Context().Done():
		}
	})
	defer close(release)
	start := time.Now()
	if code, _ := hcRun(t, "--listen", addr, "--timeout", "200ms"); code != exitError {
		t.Fatalf("code %d, want %d", code, exitError)
	}
	if d := time.Since(start); d > 3*time.Second {
		t.Fatalf("probe took %v", d)
	}
}

func TestMainHealthcheckUsageAndConfig(t *testing.T) {
	if code, _ := hcRun(t, "--timeout", "0s"); code != exitUsage {
		t.Fatalf("zero timeout: code %d", code)
	}
	if code, _ := hcRun(t, "--nope"); code != exitUsage {
		t.Fatalf("bad flag: code %d", code)
	}
	var out, errb bytes.Buffer
	if code := runHealthcheck(context.Background(), nil, []string{"AEDES_CONFIG=/nonexistent/x.yaml"}, &out, &errb); code != exitError {
		t.Fatalf("bad config: code %d", code)
	}
}

// The subcommand is wired in run(): it must not start the server (no config needed beyond the port).
func TestMainWiringHealthcheckSubcommand(t *testing.T) {
	ts := startServer(t, "", hooks{})
	var out, errb bytes.Buffer
	cfg := writeConfig(t, "auth:\n  secret: "+ts.secret+"\n")
	code := run(context.Background(), []string{"healthcheck", "--config", cfg, "--listen", ts.addr.String()}, nil, &out, &errb, hooks{})
	if code != exitOK {
		t.Fatalf("code %d: %s %s", code, out.String(), errb.String())
	}
}

func TestMainHealthcheckURL(t *testing.T) {
	tests := []struct {
		listen string
		tls    bool
		want   string
	}{
		{":3000", false, "http://127.0.0.1:3000/healthz"},
		{"0.0.0.0:8080", false, "http://127.0.0.1:8080/healthz"},
		{"[::]:3000", false, "http://127.0.0.1:3000/healthz"},
		{"10.1.2.3:3000", true, "https://10.1.2.3:3000/healthz"},
		{"[::1]:3000", false, "http://[::1]:3000/healthz"},
	}
	for _, tt := range tests {
		got, err := healthcheckURL(tt.listen, tt.tls)
		if err != nil || got != tt.want {
			t.Errorf("%q: got %q, %v; want %q", tt.listen, got, err, tt.want)
		}
	}
	if _, err := healthcheckURL("nonsense", false); err == nil {
		t.Error("bad listen accepted")
	}
}

func hcTLSServer(t *testing.T) *httptest.Server {
	t.Helper()
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) }))
	t.Cleanup(srv.Close)
	return srv
}

func TestMainHealthcheckTLSLoopbackSkipsVerify(t *testing.T) {
	srv := hcTLSServer(t)
	if err := probe(context.Background(), srv.URL+"/healthz", 2*time.Second); err != nil {
		t.Fatalf("loopback https with an untrusted certificate: %v", err)
	}
}

func TestMainHealthcheckTLSNonLoopbackVerifies(t *testing.T) {
	srv := hcTLSServer(t)
	real := strings.TrimPrefix(srv.URL, "https://")
	healthcheckDial = func(ctx context.Context, network, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, network, real)
	}
	t.Cleanup(func() { healthcheckDial = nil })
	if err := probe(context.Background(), "https://10.9.9.9:3000/healthz", 2*time.Second); err == nil {
		t.Fatal("untrusted certificate accepted for a non-loopback host")
	}
}

func TestMainHealthcheckIsLoopbackHost(t *testing.T) {
	for h, want := range map[string]bool{"localhost": true, "LOCALHOST": true, "127.0.0.1": true, "127.5.5.5": true, "::1": true, "10.0.0.1": false, "example.com": false, "": false} {
		if got := isLoopbackHost(h); got != want {
			t.Errorf("%q: %v", h, got)
		}
	}
}

// server.tls configured: the subcommand switches to https and exits 0 against a TLS server on the loopback.
func TestMainHealthcheckConfiguredTLS(t *testing.T) {
	srv := hcTLSServer(t)
	dir := t.TempDir()
	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: srv.Certificate().Raw})
	if err := os.WriteFile(filepath.Join(dir, "c.pem"), certPEM, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "k.pem"), []byte("unused"), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg := writeConfig(t, "server:\n  tls:\n    cert_file: "+filepath.Join(dir, "c.pem")+"\n    key_file: "+filepath.Join(dir, "k.pem")+"\n")
	var out, errb bytes.Buffer
	env := []string{"AEDES_AUTH_SECRET=" + randomSecret(t)}
	code := runHealthcheck(context.Background(), []string{"--config", cfg, "--listen", strings.TrimPrefix(srv.URL, "https://")}, env, &out, &errb)
	if code != exitOK {
		t.Fatalf("code %d: %s", code, errb.String())
	}
}
