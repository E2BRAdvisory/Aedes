// Package tunnel exposes the local server through a public tunnel for demos and development
// ([01] 6.3 `tunnel`, P6-T11). Only the ngrok provider exists and it is an optional build: the
// implementation (ngrok.go) carries the `ngrok` build tag and the default binary links a stub
// (ngrok_stub.go) with the same API, so golang.ngrok.com/ngrok/v2 is not in the default build.
//
// The tunnel never changes what the server trusts: the public URL is reported to the operator and
// nothing else (CORS, WebSocket origin and cookies keep following server.public_url).
package tunnel

import (
	"context"
	"errors"
	"log/slog"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

// ErrNotBuilt is returned by Start in a binary built without the `ngrok` tag.
var ErrNotBuilt = errors.New("tunnel: this binary was built without the ngrok tag")

// Config is what Start needs. AuthToken is a config.Secret and is never logged.
type Config struct {
	// AuthToken is the ngrok authtoken (tunnel.authtoken).
	AuthToken config.Secret
	// Upstream is the local address the tunnel forwards to, "http://127.0.0.1:3000".
	Upstream string
	// Logger receives the agent's own log lines; nil discards them.
	Logger *slog.Logger
}

// Tunnel is an open public endpoint.
type Tunnel interface {
	// URL is the public address of the tunnel.
	URL() string
	// Done is closed when the tunnel has stopped (closed here or dropped by the service).
	Done() <-chan struct{}
	// Close stops the tunnel and releases its session. Idempotent.
	Close() error
}

// Starter opens a tunnel. Start is the real one; tests inject a fake.
type Starter func(ctx context.Context, cfg Config) (Tunnel, error)
