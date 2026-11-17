package main

import (
	"bytes"
	"strings"
	"testing"

	"github.com/e22bradvisory/aedes/backend/internal/buildinfo"
)

func TestRunPrintsVersion(t *testing.T) {
	var buf bytes.Buffer
	if err := run(&buf); err != nil {
		t.Fatalf("run: %v", err)
	}
	got := buf.String()
	if !strings.Contains(got, buildinfo.Version) || !strings.HasSuffix(got, "\n") {
		t.Fatalf("unexpected output %q", got)
	}
}
