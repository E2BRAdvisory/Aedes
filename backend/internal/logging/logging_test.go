package logging

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

func TestNewFormatsAndLevels(t *testing.T) {
	tests := []struct {
		name  string
		cfg   config.LogConfig
		check func(t *testing.T, out string)
	}{
		{"json", config.LogConfig{Level: "info", Format: "json"}, func(t *testing.T, out string) {
			var m map[string]any
			if err := json.Unmarshal([]byte(strings.TrimSpace(out)), &m); err != nil {
				t.Fatalf("not JSON: %v: %s", err, out)
			}
			if m["msg"] != "hello" || m["k"] != "v" || m["level"] != "INFO" {
				t.Fatalf("unexpected record: %v", m)
			}
		}},
		{"text", config.LogConfig{Level: "info", Format: "text"}, func(t *testing.T, out string) {
			if !strings.Contains(out, "msg=hello") || !strings.Contains(out, "k=v") || strings.HasPrefix(out, "{") {
				t.Fatalf("unexpected text record: %s", out)
			}
		}},
		{"TEXT is case-insensitive", config.LogConfig{Level: "INFO", Format: "TEXT"}, func(t *testing.T, out string) {
			if !strings.Contains(out, "msg=hello") {
				t.Fatalf("unexpected: %s", out)
			}
		}},
		{"unknown format falls back to json", config.LogConfig{Level: "info", Format: "xml"}, func(t *testing.T, out string) {
			if !strings.HasPrefix(out, "{") {
				t.Fatalf("unexpected: %s", out)
			}
		}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var buf bytes.Buffer
			New(tt.cfg, &buf).Info("hello", "k", "v")
			tt.check(t, buf.String())
		})
	}
}

func TestParseLevel(t *testing.T) {
	tests := map[string]slog.Level{
		"debug": slog.LevelDebug, "DEBUG": slog.LevelDebug, "info": slog.LevelInfo, "warn": slog.LevelWarn,
		"warning": slog.LevelWarn, "error": slog.LevelError, " Error ": slog.LevelError, "": slog.LevelInfo, "verbose": slog.LevelInfo,
	}
	for in, want := range tests {
		if got := ParseLevel(in); got != want {
			t.Errorf("ParseLevel(%q) = %v, want %v", in, got, want)
		}
	}
}

func TestNewLevelFiltering(t *testing.T) {
	var buf bytes.Buffer
	l := New(config.LogConfig{Level: "error", Format: "json"}, &buf)
	l.Warn("no")
	if buf.Len() != 0 {
		t.Fatalf("warn must be filtered at level error: %s", buf.String())
	}
	if !l.Enabled(context.Background(), slog.LevelError) || l.Enabled(context.Background(), slog.LevelWarn) {
		t.Fatal("Enabled must follow the configured level")
	}
}

func TestNewDefaultConfigIsUsable(t *testing.T) {
	var buf bytes.Buffer
	New(config.Default().Log, &buf).Info("boot", "password", canary)
	if out := buf.String(); strings.Contains(out, canary) || !strings.HasPrefix(out, "{") {
		t.Fatalf("unexpected output: %s", out)
	}
}

func TestContextHelpers(t *testing.T) {
	bg := context.Background()
	if RequestID(bg) != "" || ConnID(bg) != "" || RoomID(bg) != "" || PeerID(bg) != "" || RemoteIP(bg) != "" {
		t.Fatal("empty context must yield empty values")
	}
	if len(Attrs(bg)) != 0 {
		t.Fatal("empty context must yield no attributes")
	}

	ctx := WithRequestID(bg, "req-1")
	ctx = WithConnID(ctx, "conn-1")
	ctx = WithRoomID(ctx, "room-1")
	ctx = WithPeerID(ctx, "peer-1")
	ctx = WithRemoteIP(ctx, "203.0.113.9")
	if RequestID(ctx) != "req-1" || ConnID(ctx) != "conn-1" || RoomID(ctx) != "room-1" ||
		PeerID(ctx) != "peer-1" || RemoteIP(ctx) != "203.0.113.9" {
		t.Fatal("accessors must return what was stored")
	}
	// Overriding in a child context does not touch the parent.
	child := WithRequestID(ctx, "req-2")
	if RequestID(child) != "req-2" || RequestID(ctx) != "req-1" {
		t.Fatal("child context must shadow, not mutate")
	}
	// nil context is tolerated.
	//nolint:staticcheck // deliberately nil: helpers must not panic
	if RequestID(nil) != "" || RequestID(WithRequestID(nil, "x")) != "x" {
		t.Fatal("nil context must be tolerated")
	}

	var keys []string
	for _, a := range Attrs(ctx) {
		keys = append(keys, a.Key)
	}
	if got := strings.Join(keys, ","); got != "request_id,conn_id,room_id,peer_id,remote_ip" {
		t.Fatalf("attribute order/keys: %s", got)
	}

	// Only what is set is emitted.
	partial := WithPeerID(WithRequestID(bg, "r"), "p")
	if a := Attrs(partial); len(a) != 2 || a[0].Key != KeyRequestID || a[1].Key != KeyPeerID {
		t.Fatalf("partial attrs: %v", a)
	}
	var empty bytes.Buffer
	base := New(config.LogConfig{Level: "info", Format: "json"}, &empty)
	if FromContext(bg, base) != base {
		t.Fatal("FromContext without attributes must return the logger itself")
	}
	if FromContext(bg, nil) == nil {
		t.Fatal("nil logger means slog.Default()")
	}
}

func TestFromContextEnrichesRecords(t *testing.T) {
	var buf bytes.Buffer
	l := New(config.LogConfig{Level: "info", Format: "json", AnonymizeIP: true, HashRoomIDs: true}, &buf)
	ctx := WithRemoteIP(WithRoomID(WithRequestID(context.Background(), "req-7"), "room-7"), "203.0.113.200")
	ctx = WithPeerID(WithConnID(ctx, "conn-7"), "peer-7")
	FromContext(ctx, l).Info("served", MsgType("room.join"), MsgID("m-1"), ErrCode("room.full"),
		DurationMS(1500*time.Microsecond), Provider("ollama"), Model("llama3"), Capability("chat"))

	var m map[string]any
	if err := json.Unmarshal(buf.Bytes(), &m); err != nil {
		t.Fatal(err)
	}
	want := map[string]any{
		"request_id": "req-7", "conn_id": "conn-7", "peer_id": "peer-7",
		"room_id": HashRoomID("room-7"), "remote_ip": "203.0.113.0",
		"type": "room.join", "msg_id": "m-1", "err_code": "room.full", "duration_ms": 1.5,
		"provider": "ollama", "model": "llama3", "capability": "chat",
	}
	for k, v := range want {
		if m[k] != v {
			t.Errorf("%s = %v, want %v (record: %v)", k, m[k], v, m)
		}
	}
}

type testErrCode string

func TestErrCodeAcceptsNamedStrings(t *testing.T) {
	if a := ErrCode(testErrCode("auth.denied")); a.Key != "err_code" || a.Value.String() != "auth.denied" {
		t.Fatalf("unexpected %v", a)
	}
}
