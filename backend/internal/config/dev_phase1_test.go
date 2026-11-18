package config

import (
	"reflect"
	"testing"
)

// TestLoadDevPhase1Fixture: the configuration of the Phase 1 exit checks loads and has what they need.
func TestLoadDevPhase1Fixture(t *testing.T) {
	cfg, _ := mustLoad(t, "testdata/dev-phase1.yaml")
	if len(cfg.API.Disabled) != 0 || len(cfg.API.Keys) != 1 || !cfg.API.Keys[0].Key.Equal("test-key") {
		t.Fatalf("api: disabled=%v keys=%+v", cfg.API.Disabled, cfg.API.Keys)
	}
	if len(cfg.Auth.HostUsers) != 1 || cfg.Auth.HostUsers[0].Username != "dev" {
		t.Fatalf("host users: %+v", cfg.Auth.HostUsers)
	}
	if !reflect.DeepEqual(cfg.TURN.TURNURLs, []string{"turn:127.0.0.1:3478?transport=udp"}) || !cfg.TURN.Secret.IsSet() {
		t.Fatalf("turn: %+v", cfg.TURN)
	}
	if m := cfg.Observability.Metrics; !m.Enabled || m.Listen != "127.0.0.1:9100" || !m.Token.IsSet() {
		t.Fatalf("metrics: %+v", m)
	}
}
