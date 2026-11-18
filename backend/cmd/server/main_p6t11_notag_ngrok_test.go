//go:build !ngrok

package main

import (
	"strings"
	"testing"
)

// Default binary: tunnel.enabled warns clearly and has no effect.
func TestMainWiringTunnelNotBuilt(t *testing.T) {
	ts := startServer(t, "tunnel:\n  enabled: true\n  authtoken: "+randomSecret(t)+"\n", hooks{})
	if !strings.Contains(ts.log.String(), "built without the ngrok tag") {
		t.Fatalf("no warning:\n%s", ts.log.String())
	}
	if resp, _ := ts.get("/healthz"); resp.StatusCode != 200 {
		t.Fatalf("/healthz: %d", resp.StatusCode)
	}
}
