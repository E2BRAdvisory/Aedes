package ai

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/ai/aitest"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

// aiRequestLines returns the "ai request" lines of a JSON log.
func p3t14aiRequestLines(t *testing.T, log string) []map[string]any {
	t.Helper()
	var out []map[string]any
	for _, l := range strings.Split(strings.TrimSpace(log), "\n") {
		var m map[string]any
		if json.Unmarshal([]byte(l), &m) == nil && m["msg"] == "ai request" {
			out = append(out, m)
		}
	}
	return out
}

// The line of a broadcast answer carries the id of the request and the time to first token ([03] 3.11 Logs).
func TestAIMetricsBroadcastLineCarriesRequestIDAndTTFT(t *testing.T) {
	e := t07aiNew(t)
	logger, logs := t02aiLogger()
	rr, err := NewRoomRunner(RoomRunnerConfig{Chat: e.svc, Config: func() *config.AIConfig { return e.cfg }, Logger: logger, Metrics: newT14aiMetrics()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(rr.Close)
	e.srv.Script(aitest.Chat, aitest.Stream("The ", "plan."))
	sink := newT12aiSink()
	if _, err := rr.Start(context.Background(), t12aiReq("req-ttft-1"), sink.emit); err != nil {
		t.Fatal(err)
	}
	sink.wait(t)
	lines := p3t14aiRequestLines(t, logs.String())
	if len(lines) != 1 {
		t.Fatalf("%d request lines, want 1:\n%s", len(lines), logs.String())
	}
	l := lines[0]
	if l["request_id"] != "req-ttft-1" {
		t.Errorf("request_id = %v, want the id of the broadcast request", l["request_id"])
	}
	if v, ok := l["ttft_ms"].(float64); !ok || v <= 0 {
		t.Errorf("ttft_ms = %v, want a positive time to first token", l["ttft_ms"])
	}
}
