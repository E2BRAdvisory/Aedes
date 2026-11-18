package main

import (
	"context"
	"crypto/tls"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

// healthcheckDefaultTimeout bounds the whole probe (connect + response).
const healthcheckDefaultTimeout = 3 * time.Second

// runHealthcheck implements `aedes healthcheck [--config f] [--listen addr] [--timeout d]`: the
// probe behind the Docker HEALTHCHECK of the distroless image (no shell, no curl). It does not
// start the server: it reads the same configuration (file, AEDES_* env, --listen) to find the
// port, issues GET /healthz on the loopback and exits 0 only on a 200. Any other outcome
// (connection refused, timeout, 503, 403 from server.ip_allow, bad config) exits 1.
// server.ip_allow MUST admit the loopback (127.0.0.1/::1), otherwise the probe gets 403 and the
// container stays unhealthy. With TLS the certificate is verified unless the target is loopback.
func runHealthcheck(ctx context.Context, args, env []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("aedes healthcheck", flag.ContinueOnError)
	fs.SetOutput(stderr)
	cfgPath := fs.String("config", "", "path to the YAML configuration file (default $AEDES_CONFIG, then ./config.yaml)")
	listen := fs.String("listen", "", "listen address of the server, overrides server.listen (server.ip_allow must admit the loopback, else the probe gets 403)")
	timeout := fs.Duration("timeout", healthcheckDefaultTimeout, "overall timeout of the probe")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return exitOK
		}
		return exitUsage
	}
	if *timeout <= 0 {
		_, _ = fmt.Fprintln(stderr, "aedes healthcheck: --timeout must be positive")
		return exitUsage
	}
	cfg, _, err := config.LoadWithFlags(*cfgPath, env, config.Flags{Listen: *listen})
	if err != nil {
		// Config errors never carry secret values (config.Error), still print only the fact.
		_, _ = fmt.Fprintln(stderr, "aedes healthcheck: invalid configuration")
		return exitError
	}
	target, err := healthcheckURL(cfg.Server.Listen, cfg.Server.TLS.CertFile != "" && cfg.Server.TLS.KeyFile != "")
	if err != nil {
		_, _ = fmt.Fprintln(stderr, "aedes healthcheck:", err)
		return exitError
	}
	if err := probe(ctx, target, *timeout); err != nil {
		_, _ = fmt.Fprintln(stderr, "aedes healthcheck:", err)
		return exitError
	}
	_, _ = fmt.Fprintln(stdout, "ok")
	return exitOK
}

// healthcheckURL turns a listen address into the loopback URL of /healthz. A wildcard or empty
// host becomes 127.0.0.1 (the probe runs in the same network namespace as the server).
func healthcheckURL(listen string, useTLS bool) (string, error) {
	host, port, err := net.SplitHostPort(listen)
	if err != nil {
		return "", fmt.Errorf("listen address: %w", err)
	}
	if ip := net.ParseIP(host); host == "" || (ip != nil && ip.IsUnspecified()) {
		host = "127.0.0.1"
	}
	scheme := "http"
	if useTLS {
		scheme = "https"
	}
	u := url.URL{Scheme: scheme, Host: net.JoinHostPort(host, port), Path: "/healthz"}
	return u.String(), nil
}

// healthcheckDial replaces the dialer of the probe; tests use it to reach a local server
// through a non-loopback name without touching the network. Never set by main().
var healthcheckDial func(ctx context.Context, network, addr string) (net.Conn, error)

// isLoopbackHost reports whether host is "localhost" or a loopback IP (127.0.0.0/8, ::1).
func isLoopbackHost(host string) bool {
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func probe(ctx context.Context, target string, timeout time.Duration) error {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	tr := &http.Transport{DisableKeepAlives: true, Proxy: nil, DialContext: healthcheckDial}
	if u, err := url.Parse(target); err == nil && u.Scheme == "https" {
		cfg := &tls.Config{MinVersion: tls.VersionTLS12, ServerName: u.Hostname()}
		if isLoopbackHost(u.Hostname()) {
			// Only for a loopback destination: the certificate is issued for the public name and cannot
			// match 127.0.0.1 or ::1, and the traffic never leaves the host. Any other host is verified.
			cfg.InsecureSkipVerify = true // #nosec G402 -- applied only when the target host is loopback
		}
		tr.TLSClientConfig = cfg
	}
	defer tr.CloseIdleConnections()
	client := &http.Client{
		Transport:     tr,
		Timeout:       timeout,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return fmt.Errorf("request: %w", err)
	}
	resp, err := client.Do(req) // #nosec G704 -- fixed loopback target built from the server's own listen address
	if err != nil {
		return errors.New("request failed")
	}
	defer func() { _ = resp.Body.Close() }()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("unhealthy: status %d", resp.StatusCode)
	}
	return nil
}
