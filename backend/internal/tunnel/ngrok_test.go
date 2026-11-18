//go:build ngrok

package tunnel

import (
	"context"
	"strings"
	"testing"
)

// No network: an empty token is refused before any connection, and without leaking anything.
func TestStartRequiresToken(t *testing.T) {
	if !Built {
		t.Fatal("Built must be true with the ngrok tag")
	}
	tn, err := Start(context.Background(), Config{Upstream: "http://127.0.0.1:1"})
	if tn != nil || err == nil || !strings.Contains(err.Error(), "authtoken") {
		t.Fatalf("got %v %v", tn, err)
	}
}
