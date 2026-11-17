package middleware

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"strings"
	"sync"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
)

// t04Buf is a goroutine-safe log sink.
type t04Buf struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (w *t04Buf) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.b.Write(p)
}

func (w *t04Buf) String() string {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.b.String()
}

// t04Logger returns the production logger (redaction included) writing JSON lines to a buffer.
func t04Logger(t *testing.T) (*slog.Logger, *t04Buf) {
	t.Helper()
	buf := &t04Buf{}
	return logging.New(config.LogConfig{Level: "debug", Format: "json"}, buf), buf
}

// t04Lines decodes the JSON log lines written so far.
func t04Lines(t *testing.T, buf *t04Buf) []map[string]any {
	t.Helper()
	var out []map[string]any
	for _, l := range strings.Split(strings.TrimSpace(buf.String()), "\n") {
		if l == "" {
			continue
		}
		m := map[string]any{}
		if err := json.Unmarshal([]byte(l), &m); err != nil {
			t.Fatalf("log line is not JSON: %q: %v", l, err)
		}
		out = append(out, m)
	}
	return out
}
