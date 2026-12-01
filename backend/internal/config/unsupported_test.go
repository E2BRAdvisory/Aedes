package config

import "testing"

// Keys the schema carries but nothing reads yet warn when they differ from the default, and
// stay silent at the default.
func TestUnsupportedKeysWarnOnlyWhenSet(t *testing.T) {
	keys := []string{"auth.oidc.allowed_redirect_hosts", "turn.realm", "ai.hot_reload_poll_seconds", "room.ban_by_ip", "room.noise_suppression_default"}
	for _, tc := range []struct {
		name string
		yaml string
		warn string
	}{
		{"default", "", ""},
		{"redirect hosts", "auth:\n  oidc:\n    allowed_redirect_hosts: [meet.example.com]\n", "auth.oidc.allowed_redirect_hosts"},
		{"realm", "turn:\n  realm: example.com\n", "turn.realm"},
		{"poll seconds", "ai:\n  hot_reload_poll_seconds: 30\n", "ai.hot_reload_poll_seconds"},
		{"ban by ip", "room:\n  ban_by_ip: true\n", "room.ban_by_ip"},
		{"noise suppression default", "room:\n  noise_suppression_default: true\n", "room.noise_suppression_default"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := writeFile(t, "config.yaml", tc.yaml)
			_, warns, err := Load(path, []string{secretEnv(t)})
			if err != nil {
				t.Fatalf("Load: %v", err)
			}
			for _, k := range keys {
				got := hasWarning(warns, LevelWarn, k, "not yet supported")
				if want := k == tc.warn; got != want {
					t.Errorf("warning for %s = %v, want %v (%v)", k, got, want, warns)
				}
			}
		})
	}
}
