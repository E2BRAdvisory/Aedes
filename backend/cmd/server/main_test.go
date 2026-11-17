package main

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/buildinfo"
)

func randomSecret(t *testing.T) string {
	t.Helper()
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		t.Fatal(err)
	}
	return hex.EncodeToString(b)
}

func writeConfig(t *testing.T, body string) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "config.yaml")
	if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestRunVersionFlag(t *testing.T) {
	var out, errBuf bytes.Buffer
	if code := run([]string{"--version"}, nil, &out, &errBuf); code != 0 {
		t.Fatalf("exit code %d, stderr %q", code, errBuf.String())
	}
	got := out.String()
	if !strings.Contains(got, buildinfo.Version) || !strings.HasSuffix(got, "\n") {
		t.Fatalf("unexpected output %q", got)
	}
}

func TestRunValidConfigPrintsVersion(t *testing.T) {
	path := writeConfig(t, "log:\n  level: info\n")
	var out, errBuf bytes.Buffer
	code := run([]string{"--config", path, "--listen", "127.0.0.1:0", "--log-level", "debug"},
		[]string{"AEDES_AUTH_SECRET=" + randomSecret(t)}, &out, &errBuf)
	if code != 0 {
		t.Fatalf("exit code %d, stderr %q", code, errBuf.String())
	}
	if !strings.Contains(out.String(), buildinfo.Version) {
		t.Fatalf("unexpected output %q", out.String())
	}
}

func TestRunInvalidConfigListsEveryErrorAndFails(t *testing.T) {
	// An unknown key, a bad value and a placeholder secret: all of them in one run.
	path := writeConfig(t, "auth:\n  secret: changeme\nlog:\n  level: loud\nbogus: 1\n")
	var out, errBuf bytes.Buffer
	code := run([]string{"--config", path}, nil, &out, &errBuf)
	if code == 0 {
		t.Fatal("exit code 0 for an invalid configuration")
	}
	if out.Len() != 0 {
		t.Fatalf("stdout must stay empty on failure, got %q", out.String())
	}
	msg := errBuf.String()
	for _, want := range []string{"bogus: unknown key", "auth.secret", "log.level"} {
		if !strings.Contains(msg, want) {
			t.Errorf("stderr misses %q:\n%s", want, msg)
		}
	}
	if strings.Contains(msg, "changeme") {
		t.Errorf("stderr should not echo the secret:\n%s", msg)
	}
}

func TestRunMissingExplicitConfigFails(t *testing.T) {
	var out, errBuf bytes.Buffer
	if code := run([]string{"--config", filepath.Join(t.TempDir(), "nope.yaml")}, nil, &out, &errBuf); code == 0 {
		t.Fatal("exit code 0 for a missing config file")
	}
}

func TestRunBadFlagExitsTwo(t *testing.T) {
	var out, errBuf bytes.Buffer
	if code := run([]string{"--nope"}, nil, &out, &errBuf); code != 2 {
		t.Fatalf("exit code %d, want 2", code)
	}
}
