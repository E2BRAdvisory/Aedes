package main

import (
	"context"
	"log/slog"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
	"github.com/E2BRAdvisory/aedes/backend/internal/tunnel"
)

const (
	tunnelStartTimeout = 30 * time.Second // connecting to the ngrok service
	tunnelCloseWait    = 5 * time.Second  // how long shutdown waits for the tunnel goroutine
)

// startTunnel opens the public ngrok tunnel when tunnel.enabled (P6-T11), once the main listener
// is bound, and returns the closer that stops it (never nil). It never fails the server: a
// binary built without the `ngrok` tag, a TLS listener, a bad token or an unreachable service are
// logged and the server keeps serving locally ([05] P6-T11 "ngrok tunnel prints public URL at
// boot"; the tunnel is a convenience for demos, not a dependency).
//
// The public URL is only reported. It does not become a trusted origin: CORS, the WebSocket
// origin check and the cookies keep following server.public_url, which the operator must set to
// the tunnel address by hand.
//
// The goroutine belongs to ctx and to the returned closer; start is tunnel.Start unless a test
// injects another.
func startTunnel(ctx context.Context, cfg *config.Config, logger *slog.Logger, bound net.Addr, start tunnel.Starter) func() {
	noop := func() {}
	if !cfg.Tunnel.Enabled {
		return noop
	}
	if start == nil {
		if !tunnel.Built {
			logger.Warn("tunnel.enabled is set but this binary was built without the ngrok tag: no tunnel is opened (build with -tags ngrok)")
			return noop
		}
		start = tunnel.Start
	}
	if cfg.Server.TLS.CertFile != "" && cfg.Server.TLS.KeyFile != "" {
		logger.Warn("tunnel.enabled is set but the server terminates TLS itself: no tunnel is opened (let the tunnel terminate TLS and serve plain HTTP behind it)")
		return noop
	}
	upstream, ok := tunnelUpstream(bound)
	if !ok {
		logger.Warn("tunnel.enabled is set but the listener address is not usable: no tunnel is opened")
		return noop
	}

	warnTunnelTrust(cfg, logger)

	tctx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		sctx, scancel := context.WithTimeout(tctx, tunnelStartTimeout)
		t, err := start(sctx, tunnel.Config{AuthToken: cfg.Tunnel.AuthToken, Upstream: upstream, Logger: logger})
		scancel()
		if err != nil {
			logger.Error("tunnel failed to start: the server keeps serving locally", slog.String("error", scrubTunnelError(err, cfg.Tunnel.AuthToken)))
			return
		}
		logger.Info("public tunnel open", slog.String("url", t.URL()),
			slog.String("hint", "set server.public_url to this address to use it as the site origin; it is not trusted automatically"))
		select {
		case <-tctx.Done():
		case <-t.Done():
			logger.Warn("tunnel closed by the service")
		}
		if err := t.Close(); err != nil {
			logger.Warn("tunnel close", slog.String("error", scrubTunnelError(err, cfg.Tunnel.AuthToken)))
		}
	}()
	return func() {
		cancel()
		select {
		case <-done:
		case <-time.After(tunnelCloseWait):
			logger.Warn("tunnel did not stop in time")
		}
	}
}

// warnTunnelTrust reports the two settings that make a tunnel unsafe: every tunnelled request
// reaches the server from the loopback, so unless the loopback is a trusted proxy all clients
// share one address (one rate-limit bucket, ticket_bind_ip binds to 127.0.0.1) and an ip_allow
// that admits the loopback admits the whole internet. Only key names are logged.
func warnTunnelTrust(cfg *config.Config, logger *slog.Logger) {
	if !coversLoopback(cfg.Server.TrustedProxies) {
		logger.Warn("the tunnel delivers every request from the loopback address and server.trusted_proxies does not include it: all clients share one address (rate limits, signaling.ticket_bind_ip); add 127.0.0.1/32 to server.trusted_proxies")
	}
	if len(cfg.HTTP.IPAllow) > 0 && coversLoopback(cfg.HTTP.IPAllow) {
		logger.Warn("http.ip_allow admits the loopback address, which is where tunnel traffic comes from: the tunnel bypasses the allow-list unless the loopback is a trusted proxy")
	}
}

// coversLoopback reports whether any IP or CIDR of list contains 127.0.0.1 or ::1.
func coversLoopback(list []string) bool {
	for _, e := range list {
		e = strings.TrimSpace(e)
		if p, err := netip.ParsePrefix(e); err == nil {
			if p.Contains(netip.MustParseAddr("127.0.0.1")) || p.Contains(netip.IPv6Loopback()) {
				return true
			}
		} else if a, err := netip.ParseAddr(e); err == nil && a.IsLoopback() {
			return true
		}
	}
	return false
}

// tunnelUpstream is the local URL the tunnel forwards to: the bound address, with the loopback
// standing in for a wildcard bind.
func tunnelUpstream(bound net.Addr) (string, bool) {
	host, port, err := net.SplitHostPort(bound.String())
	if err != nil || port == "" || port == "0" {
		return "", false
	}
	if ip := net.ParseIP(host); host == "" || (ip != nil && ip.IsUnspecified()) {
		host = "127.0.0.1"
	}
	if _, err := strconv.Atoi(port); err != nil {
		return "", false
	}
	return "http://" + net.JoinHostPort(host, port), true
}

// scrubTunnelError is the text of err without the authtoken (an SDK error could quote it) and
// without anything the log scrubber recognises.
func scrubTunnelError(err error, token config.Secret) string {
	msg := err.Error()
	if t := token.Reveal(); t != "" {
		msg = strings.ReplaceAll(msg, t, "[redacted]")
	}
	return logging.ScrubString(msg)
}
