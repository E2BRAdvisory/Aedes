package config

import (
	"crypto/rand"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// randHex returns n random bytes as hex: a fresh, throwaway secret for one test.
func randHex(t testing.TB, n int) string {
	t.Helper()
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		t.Fatalf("rand: %v", err)
	}
	return hex.EncodeToString(b)
}

// writeFile writes body to a new file in a temp dir and returns its path.
func writeFile(t testing.TB, name, body string) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), name)
	if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
		t.Fatalf("write %s: %v", name, err)
	}
	return p
}

// secretEnv is the one entry every valid configuration needs.
func secretEnv(t testing.TB) string { return "AEDES_AUTH_SECRET=" + randHex(t, 32) }

// validConfig returns a configuration that passes validation.
func validConfig(t testing.TB) *Config {
	t.Helper()
	c := Default()
	c.Auth.Secret = Secret(randHex(t, 32))
	return c
}

// hasWarning reports whether ws contains a warning for key at level whose message contains sub.
func hasWarning(ws []Warning, level Level, key, sub string) bool {
	for _, w := range ws {
		if w.Level == level && w.Key == key && strings.Contains(w.Msg, sub) {
			return true
		}
	}
	return false
}

// errorText flattens the error returned by Load into one string.
func errorText(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

// mustLoad loads path with env and fails the test on any error.
func mustLoad(t testing.TB, path string, env ...string) (*Config, []Warning) {
	t.Helper()
	cfg, warns, err := Load(path, env)
	if err != nil {
		t.Fatalf("Load(%q): %v", path, err)
	}
	return cfg, warns
}

// newTestState returns a state over the defaults for tests that drive one loading step directly.
func newTestState(env map[string]string) *state {
	return &state{cfg: Default(), env: env, explicit: map[string]bool{}, referenced: map[string]bool{}, linePath: map[int]string{}}
}
