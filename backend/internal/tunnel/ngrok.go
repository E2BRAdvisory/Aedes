//go:build ngrok

package tunnel

import (
	"context"
	"fmt"
	"io"
	"log/slog"

	"golang.ngrok.com/ngrok/v2"
)

// Built reports whether this binary contains the ngrok provider (`-tags ngrok`).
const Built = true

type ngrokTunnel struct {
	agent ngrok.Agent
	fwd   ngrok.EndpointForwarder
}

// Start connects to the ngrok service with cfg.AuthToken and forwards a new public endpoint to
// cfg.Upstream. ctx bounds the connection attempt; the open tunnel is owned by the caller, which
// must Close it. The returned error never contains the authtoken.
func Start(ctx context.Context, cfg Config) (Tunnel, error) {
	if !cfg.AuthToken.IsSet() {
		return nil, fmt.Errorf("tunnel: authtoken is empty")
	}
	logger := cfg.Logger
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	agent, err := ngrok.NewAgent(ngrok.WithAuthtoken(cfg.AuthToken.Reveal()), ngrok.WithLogger(logger))
	if err != nil {
		return nil, fmt.Errorf("tunnel: new agent: %w", err)
	}
	fwd, err := agent.Forward(ctx, ngrok.WithUpstream(cfg.Upstream))
	if err != nil {
		_ = agent.Disconnect()
		return nil, fmt.Errorf("tunnel: forward: %w", err)
	}
	return &ngrokTunnel{agent: agent, fwd: fwd}, nil
}

func (t *ngrokTunnel) URL() string {
	if u := t.fwd.URL(); u != nil {
		return u.String()
	}
	return ""
}

func (t *ngrokTunnel) Done() <-chan struct{} { return t.fwd.Done() }

func (t *ngrokTunnel) Close() error {
	err := t.fwd.Close()
	if derr := t.agent.Disconnect(); err == nil {
		err = derr
	}
	if err != nil {
		return fmt.Errorf("tunnel: close: %w", err)
	}
	return nil
}
