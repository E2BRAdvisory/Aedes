//go:build !ngrok

package tunnel

import "context"

// Built reports whether this binary contains the ngrok provider (`-tags ngrok`).
const Built = false

// Start always fails with ErrNotBuilt: the default binary has no tunnel provider.
func Start(_ context.Context, _ Config) (Tunnel, error) { return nil, ErrNotBuilt }
