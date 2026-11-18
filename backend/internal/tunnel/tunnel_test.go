//go:build !ngrok

package tunnel

import (
	"context"
	"errors"
	"testing"
)

func TestStartWithoutTag(t *testing.T) {
	tn, err := Start(context.Background(), Config{AuthToken: "x", Upstream: "http://127.0.0.1:1"})
	if tn != nil || !errors.Is(err, ErrNotBuilt) || Built {
		t.Fatalf("stub: %v %v", tn, err)
	}
}
