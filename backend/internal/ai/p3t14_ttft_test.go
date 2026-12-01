package ai

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/ai/aitest"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

// TestAIMetricsSummarizeFirstTokenStartsAtTheReduceCall: the time to first token of a summary is measured from the
// start of the reduce call, not from the request (the upload of the body) and not from the map calls ([03] 3.11).
func TestAIMetricsSummarizeFirstTokenStartsAtTheReduceCall(t *testing.T) {
	e := t10aiNew(t, func(c *config.AIConfig) { c.Capabilities.Summarize.MaxInputChars = 130 })
	clk := newT03aiClock()
	svc, err := NewSummarizeService(SummarizeServiceConfig{Registry: t02aiRegistry(t, *e.cfg), Limiter: e.lim,
		Config: func() *config.AIConfig { return e.cfg }, Clock: clk})
	if err != nil {
		t.Fatal(err)
	}
	in := t10aiIn()
	in.Captions, in.Chat = nil, nil
	for i := range 6 {
		in.Captions = append(in.Captions, SummarizeLine{SpeakerPeerID: "p1", Text: fmt.Sprintf("line %d %s", i, strings.Repeat("w", 40))})
	}
	mapBody := func(text string, delay time.Duration) aitest.Step {
		return aitest.Step{Delay: delay, Body: aitest.DataJSON(map[string]any{"model": "m1", "choices": []any{map[string]any{"index": 0,
			"message": map[string]any{"role": "assistant", "content": text}, "finish_reason": "stop"}}})}
	}
	reduce := aitest.Stream(t10aiPieces(t10aiDoc, 5)...)
	reduce.Delay = 300 * time.Millisecond // the first word comes after the clock has moved
	e.srv.Script(aitest.Chat, mapBody("- one", 0), mapBody("- two", 0), mapBody("- three", 300*time.Millisecond), reduce)

	ctx := context.Background()
	run, err := svc.Start(ctx, in)
	if err != nil {
		t.Fatal(err)
	}
	defer run.Close()
	if run.Chunks() != 3 {
		t.Fatalf("chunks = %d, want 3", run.Chunks())
	}
	clk.Advance(10 * time.Second) // the body took its time to arrive, before the run
	go func() {
		wait := func(n int) bool {
			for end := time.Now().Add(20 * time.Second); time.Now().Before(end); time.Sleep(time.Millisecond) {
				if e.srv.Count(aitest.Chat) >= n {
					return true
				}
			}
			return false
		}
		if wait(3) { // the last map call is in flight: the map phase is slow
			clk.Advance(5 * time.Second)
		}
		if wait(4) { // the reduce call is in flight: its first word is 750 ms away
			clk.Advance(750 * time.Millisecond)
		}
	}()
	res, err := run.Run(ctx, func(string) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	if res.FirstToken != 750*time.Millisecond {
		t.Fatalf("FirstToken = %v, want 750ms (from the start of the reduce call: neither the upload nor the map phase)", res.FirstToken)
	}
}
