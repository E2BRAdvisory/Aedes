package ai

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/E2BRAdvisory/aedes/backend/internal/ai/aitest"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// t03aiClock is a manual StreamClock: timers fire only when Advance moves time past them.
type t03aiClock struct {
	mu     sync.Mutex
	now    time.Time
	timers []*t03aiTimer
}

type t03aiTimer struct {
	c        *t03aiClock
	ch       chan time.Time
	deadline time.Time
	active   bool
}

func newT03aiClock() *t03aiClock {
	return &t03aiClock{now: time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)}
}

func (c *t03aiClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *t03aiClock) NewTimer(d time.Duration) StreamTimer {
	c.mu.Lock()
	defer c.mu.Unlock()
	t := &t03aiTimer{c: c, ch: make(chan time.Time, 1), deadline: c.now.Add(d), active: true}
	c.timers = append(c.timers, t)
	return t
}

func (c *t03aiClock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
	for _, t := range c.timers {
		if t.active && !t.deadline.After(c.now) {
			t.active = false
			select {
			case t.ch <- c.now:
			default:
			}
		}
	}
}

func (t *t03aiTimer) C() <-chan time.Time { return t.ch }

func (t *t03aiTimer) Reset(d time.Duration) {
	t.c.mu.Lock()
	defer t.c.mu.Unlock()
	t.drain()
	t.deadline, t.active = t.c.now.Add(d), true
}

func (t *t03aiTimer) Stop() {
	t.c.mu.Lock()
	defer t.c.mu.Unlock()
	t.active = false
	t.drain()
}

func (t *t03aiTimer) drain() {
	select {
	case <-t.ch:
	default:
	}
}

// t03aiBody is a controllable upstream body.
type t03aiBody struct {
	pr     *io.PipeReader
	pw     *io.PipeWriter
	closed atomic.Bool
}

func newT03aiBody() *t03aiBody {
	pr, pw := io.Pipe()
	return &t03aiBody{pr: pr, pw: pw}
}

func (b *t03aiBody) Read(p []byte) (int, error) { return b.pr.Read(p) }
func (b *t03aiBody) Close() error {
	b.closed.Store(true)
	_ = b.pr.CloseWithError(ErrClientClosed)
	return b.pw.Close()
}
func (b *t03aiBody) send(s string) { _, _ = b.pw.Write([]byte(s)) }

func t03aiChunk(content string) string {
	b, _ := json.Marshal(content)
	return "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":" + string(b) + "}}]}\n\n"
}

func t03aiNext(t *testing.T, es *EventStream) (StreamEvent, error) {
	t.Helper()
	type res struct {
		ev  StreamEvent
		err error
	}
	ch := make(chan res, 1)
	go func() { ev, err := es.Next(context.Background()); ch <- res{ev, err} }()
	select {
	case r := <-ch:
		return r.ev, r.err
	case <-time.After(5 * time.Second):
		t.Fatal("Next did not return")
		return StreamEvent{}, nil
	}
}

func TestSSEEventStreamLimits(t *testing.T) {
	t.Run("idle timeout", func(t *testing.T) {
		t02aiNoLeak(t)
		clk, body := newT03aiClock(), newT03aiBody()
		es := NewEventStream(body, StreamOptions{IdleTimeout: 60 * time.Second, Clock: clk})
		defer func() { _ = es.Close() }()
		body.send(": hi\n\n") // a comment is activity
		if ev, err := t03aiNext(t, es); err != nil || ev.Kind != StreamHeartbeat {
			t.Fatalf("%+v %v", ev, err)
		}
		clk.Advance(59 * time.Second)
		body.send(t03aiChunk("a"))
		if ev, err := t03aiNext(t, es); err != nil || ev.Delta != "a" {
			t.Fatalf("%+v %v", ev, err)
		}
		clk.Advance(59 * time.Second) // the event restarted the idle window
		clk.Advance(2 * time.Second)
		_, err := t03aiNext(t, es)
		m := MapError(err)
		if m.Code != protocol.CodeAIUpstreamTimeout || m.Reason != ReasonIdle {
			t.Fatalf("got %v -> %+v", err, m)
		}
		if !body.closed.Load() {
			t.Fatal("idle must close the upstream body")
		}
		if _, err2 := t03aiNext(t, es); !errors.Is(err2, err) {
			t.Fatalf("the error is sticky: %v", err2)
		}
	})
	t.Run("max duration", func(t *testing.T) {
		t02aiNoLeak(t)
		clk, body := newT03aiClock(), newT03aiBody()
		es := NewEventStream(body, StreamOptions{IdleTimeout: time.Hour, MaxDuration: 300 * time.Second, Clock: clk})
		defer func() { _ = es.Close() }()
		for i := 0; i < 5; i++ { // events keep it alive, the cap still ends it
			body.send(t03aiChunk("x"))
			if _, err := t03aiNext(t, es); err != nil {
				t.Fatal(err)
			}
			clk.Advance(59 * time.Second)
		}
		clk.Advance(10 * time.Second)
		_, err := t03aiNext(t, es)
		if m := MapError(err); m.Code != protocol.CodeAIUpstreamTimeout || m.Reason != ReasonDeadline {
			t.Fatalf("got %v -> %+v", err, m)
		}
	})
	t.Run("ping without activity", func(t *testing.T) {
		t02aiNoLeak(t)
		clk, body := newT03aiClock(), newT03aiBody()
		es := NewEventStream(body, StreamOptions{IdleTimeout: 100 * time.Second, PingInterval: 15 * time.Second, Clock: clk})
		defer func() { _ = es.Close() }()
		for i := 0; i < 3; i++ {
			clk.Advance(15 * time.Second)
			if ev, err := t03aiNext(t, es); err != nil || ev.Kind != StreamPing {
				t.Fatalf("ping %d: %+v %v", i, ev, err)
			}
		}
	})
	t.Run("context cancel closes the body", func(t *testing.T) {
		t02aiNoLeak(t)
		body := newT03aiBody()
		es := NewEventStream(body, StreamOptions{})
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan error, 1)
		go func() { _, err := es.Next(ctx); done <- err }()
		cancel()
		if err := <-done; !errors.Is(err, context.Canceled) || MapError(err).Code != protocol.CodeAICancelled {
			t.Fatalf("got %v", err)
		}
		if !body.closed.Load() {
			t.Fatal("body not closed")
		}
	})
	t.Run("close releases the reader", func(t *testing.T) {
		t02aiNoLeak(t)
		body := newT03aiBody()
		es := NewEventStream(body, StreamOptions{IdleTimeout: time.Minute, MaxDuration: time.Minute, PingInterval: time.Second})
		if err := es.Close(); err != nil {
			t.Fatal(err)
		}
		_ = es.Close() // idempotent
		if _, err := es.Next(context.Background()); !errors.Is(err, context.Canceled) {
			t.Fatalf("after Close: %v", err)
		}
	})
	t.Run("done then eof", func(t *testing.T) {
		t02aiNoLeak(t)
		es := NewEventStream(io.NopCloser(strings.NewReader("data: [DONE]\n\n")), StreamOptions{})
		defer func() { _ = es.Close() }()
		if ev, err := es.Next(context.Background()); err != nil || ev.Kind != StreamDone {
			t.Fatalf("%+v %v", ev, err)
		}
		if _, err := es.Next(context.Background()); !errors.Is(err, io.EOF) {
			t.Fatalf("got %v", err)
		}
	})
}

// A consumer that stops reading stops the upstream read: what the producer can push is bounded.
func TestSSEBackpressureBoundsMemory(t *testing.T) {
	t02aiNoLeak(t)
	body := newT03aiBody()
	es := NewEventStream(body, StreamOptions{})
	defer func() { _ = es.Close() }()
	var written atomic.Int64
	stop := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		line := []byte(t03aiChunk(strings.Repeat("y", 1000)))
		for i := 0; i < 5000; i++ { // 5 MB offered, nobody calls Next
			select {
			case <-stop:
				return
			default:
			}
			n, err := body.pw.Write(line)
			written.Add(int64(n))
			if err != nil {
				return
			}
		}
	}()
	time.Sleep(200 * time.Millisecond)
	first := written.Load()
	time.Sleep(200 * time.Millisecond)
	if w := written.Load(); w != first {
		t.Fatalf("producer still advancing: %d -> %d", first, w)
	}
	if first > 256<<10 {
		t.Fatalf("%d bytes were accepted without a consumer, want a bounded amount", first)
	}
	close(stop)
	_ = es.Close()
	wg.Wait()
}

// ---------------------------------------------------------------------------------------------
// Relay

// t03aiRelayServer serves a relay of the fake upstream.
type t03aiRelayServer struct {
	*httptest.Server
	up      *aitest.Server
	results chan t03aiRelayResult
}

type t03aiRelayResult struct {
	sum StreamSummary
	err error
}

func t03aiNewRelay(t *testing.T, so StreamOptions, ro RelayOptions) *t03aiRelayServer {
	t.Helper()
	up := aitest.New(t)
	c, _, _ := t02aiNewClient(t, up)
	rs := &t03aiRelayServer{up: up, results: make(chan t03aiRelayResult, 4)}
	rs.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		resp, err := c.Chat(r.Context(), t02aiChatReq(true))
		if err != nil {
			m := MapError(err)
			http.Error(w, string(m.Code), m.HTTPStatus)
			return
		}
		o := so
		o.Secrets = []string{t02aiKey}
		ro := ro
		ro.RequestID = "req-123"
		ro.Model = "fake-model"
		sum, err := RelaySSE(r.Context(), w, NewEventStream(resp.Body, o), ro)
		rs.results <- t03aiRelayResult{sum, err}
	}))
	t.Cleanup(rs.Close)
	return rs
}

type t03aiFrames struct{ lines []string }

func t03aiReadAll(t *testing.T, resp *http.Response) t03aiFrames {
	t.Helper()
	defer func() { _ = resp.Body.Close() }()
	var f t03aiFrames
	sc := bufio.NewScanner(resp.Body)
	sc.Buffer(nil, 4<<20)
	for sc.Scan() {
		if sc.Text() != "" {
			f.lines = append(f.lines, sc.Text())
		}
	}
	return f
}

func (f t03aiFrames) has(prefix string) bool {
	for _, l := range f.lines {
		if strings.HasPrefix(l, prefix) {
			return true
		}
	}
	return false
}

// content joins the content deltas of the data frames.
func (f t03aiFrames) content(t *testing.T) string {
	t.Helper()
	var b strings.Builder
	for _, l := range f.lines {
		if !strings.HasPrefix(l, "data: {") {
			continue
		}
		var c struct {
			Choices []struct {
				Delta struct {
					Content string `json:"content"`
				} `json:"delta"`
			} `json:"choices"`
		}
		if json.Unmarshal([]byte(strings.TrimPrefix(l, "data: ")), &c) == nil && len(c.Choices) > 0 {
			b.WriteString(c.Choices[0].Delta.Content)
		}
	}
	return b.String()
}

func (f t03aiFrames) errorFrame(t *testing.T) (code, msg, reason, reqID string, ok bool) {
	t.Helper()
	for _, l := range f.lines {
		var e struct {
			Error *struct {
				Code, Message, RequestID string
				Details                  map[string]string
			} `json:"error"`
		}
		if strings.HasPrefix(l, "data: {") && json.Unmarshal([]byte(strings.TrimPrefix(l, "data: ")), &e) == nil && e.Error != nil {
			return e.Error.Code, e.Error.Message, e.Error.Details["reason"], e.Error.RequestID, true
		}
	}
	return "", "", "", "", false
}

func t03aiGet(t *testing.T, url string) *http.Response {
	t.Helper()
	resp, err := http.Get(url) // #nosec G107 -- test server
	if err != nil {
		t.Fatal(err)
	}
	return resp
}

func (rs *t03aiRelayServer) result(t *testing.T) t03aiRelayResult {
	t.Helper()
	select {
	case r := <-rs.results:
		return r
	case <-time.After(5 * time.Second):
		t.Fatal("relay did not finish")
		return t03aiRelayResult{}
	}
}

func TestRelayCompletion(t *testing.T) {
	t02aiNoLeak(t)
	rs := t03aiNewRelay(t, StreamOptions{IdleTimeout: 5 * time.Second}, RelayOptions{KeepAlive: true, Created: time.Unix(1794825600, 0)})
	rs.up.Script(aitest.Chat, aitest.Stream("Hel", "lo ✓ ", "wörld"))
	resp := t03aiGet(t, rs.URL)
	defer func() { _ = resp.Body.Close() }()
	h := resp.Header
	if ct := h.Get("Content-Type"); ct != "text/event-stream; charset=utf-8" {
		t.Errorf("Content-Type %q", ct)
	}
	if h.Get("Cache-Control") != "no-cache, no-transform" || h.Get("X-Accel-Buffering") != "no" {
		t.Errorf("headers %v", h)
	}
	f := t03aiReadAll(t, resp)
	if len(f.lines) < 4 || f.lines[0] != ": ok" || f.lines[len(f.lines)-1] != "data: [DONE]" {
		t.Fatalf("frames: %q", f.lines)
	}
	if got := f.content(t); got != "Hello ✓ wörld" {
		t.Errorf("content %q", got)
	}
	if !strings.Contains(f.lines[1], `"role":"assistant"`) || !strings.Contains(f.lines[1], `"created":1794825600`) || !strings.Contains(f.lines[1], `"model":"fake-model"`) {
		t.Errorf("first chunk %s", f.lines[1])
	}
	final := f.lines[len(f.lines)-2]
	if !strings.Contains(final, `"finish_reason":"stop"`) || !strings.Contains(final, `"usage":{"prompt_tokens":7,"completion_tokens":3,"total_tokens":10}`) {
		t.Errorf("final chunk %s", final)
	}
	if _, _, _, _, bad := f.errorFrame(t); bad {
		t.Error("unexpected error frame")
	}
	r := rs.result(t)
	if r.err != nil || !r.sum.Done || r.sum.FinishReason != "stop" || r.sum.OutputChars != utf8.RuneCountInString("Hello ✓ wörld") {
		t.Errorf("%+v", r)
	}
	if u := r.sum.OutputUsage(); u.CompletionTokens != 3 || u.OutputChars != 13 {
		t.Errorf("usage %+v", u)
	}
}

func TestRelayFlushesPerEvent(t *testing.T) {
	t02aiNoLeak(t)
	rs := t03aiNewRelay(t, StreamOptions{IdleTimeout: 5 * time.Second}, RelayOptions{})
	ev := aitest.DeltaEvents("one", "two")
	ev[1].Delay = 600 * time.Millisecond
	rs.up.Script(aitest.Chat, aitest.Step{Events: ev})
	start := time.Now()
	resp := t03aiGet(t, rs.URL)
	defer func() { _ = resp.Body.Close() }()
	sc := bufio.NewScanner(resp.Body)
	var gotOne time.Duration
	for sc.Scan() {
		if strings.Contains(sc.Text(), `"content":"one"`) {
			gotOne = time.Since(start)
			break
		}
	}
	if gotOne == 0 || gotOne > 400*time.Millisecond {
		t.Fatalf("first event reached the client after %v: it was buffered", gotOne)
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	rs.result(t)
}

func TestRelayMidStreamFailures(t *testing.T) {
	cases := []struct {
		name       string
		step       aitest.Step
		so         StreamOptions
		ro         RelayOptions
		wantCode   protocol.ErrorCode
		wantReason string
		wantText   string
	}{
		{"truncated stream", aitest.TruncatedStream("par", "tial"), StreamOptions{}, RelayOptions{}, protocol.CodeAIUpstreamUnavailable, "", "partial"},
		{"done missing", aitest.Step{Events: aitest.DeltaEvents("abc"), OmitDone: true}, StreamOptions{}, RelayOptions{}, protocol.CodeAIUpstreamUnavailable, "", "abc"},
		{"in-band error", aitest.Step{Events: []aitest.Event{
			{Data: aitest.DataJSON(map[string]any{"choices": []any{map[string]any{"delta": map[string]any{"content": "hi"}}}})},
			{Raw: "event: error\ndata: {\"error\":{\"message\":\"boom sk-live-1234567890abcdef\",\"code\":429}}\n\n"},
		}}, StreamOptions{}, RelayOptions{}, protocol.CodeAIUpstreamRateLimited, "", "hi"},
		{"malformed event", aitest.Step{Events: []aitest.Event{{Data: "{oops"}}}, StreamOptions{}, RelayOptions{}, protocol.CodeAIUpstreamBadResponse, "", ""},
		{"line over 1 MiB", aitest.Step{Events: []aitest.Event{{Raw: "data: " + strings.Repeat("z", SSEMaxLineBytes+10) + "\n\n"}}}, StreamOptions{}, RelayOptions{}, protocol.CodeAIUpstreamResponseTooLarge, "", ""},
		{"idle", aitest.Step{Events: append(aitest.DeltaEvents("a")[:1:1], aitest.Event{Comment: "late", Delay: 10 * time.Second})}, StreamOptions{IdleTimeout: 150 * time.Millisecond}, RelayOptions{}, protocol.CodeAIUpstreamTimeout, ReasonIdle, "a"},
		{"max duration", aitest.Step{Events: append(aitest.DeltaEvents("a")[:1:1], aitest.Event{Comment: "late", Delay: 10 * time.Second})}, StreamOptions{MaxDuration: 150 * time.Millisecond}, RelayOptions{}, protocol.CodeAIUpstreamTimeout, ReasonDeadline, "a"},
		{"content cap", aitest.Stream("12345", "67890"), StreamOptions{}, RelayOptions{MaxContentBytes: 8}, protocol.CodeAIUpstreamResponseTooLarge, "", "12345"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t02aiNoLeak(t)
			rs := t03aiNewRelay(t, tc.so, tc.ro)
			rs.up.Script(aitest.Chat, tc.step)
			f := t03aiFetch(t, rs.URL)
			code, msg, reason, reqID, ok := f.errorFrame(t)
			if !ok || code != string(tc.wantCode) || reason != tc.wantReason || reqID != "req-123" {
				t.Fatalf("error frame code=%q reason=%q reqId=%q ok=%v\n%q", code, reason, reqID, ok, f.lines)
			}
			if want := MapError(&UpstreamError{Code: tc.wantCode}).Message; msg != want {
				t.Errorf("message %q is not the fixed one %q", msg, want)
			}
			if f.has("data: [DONE]") {
				t.Error("[DONE] after a failure")
			}
			if got := f.content(t); got != tc.wantText {
				t.Errorf("content %q want %q", got, tc.wantText)
			}
			for _, l := range f.lines {
				if strings.Contains(l, "sk-live") || strings.Contains(l, "boom") {
					t.Errorf("upstream text exposed: %s", l)
				}
			}
			if r := rs.result(t); r.err == nil || r.sum.Done {
				t.Errorf("%+v", r)
			}
			if tc.so.IdleTimeout > 0 || tc.so.MaxDuration > 0 {
				if !rs.up.WaitCancelled(1, 2*time.Second) {
					t.Error("upstream request was not cancelled")
				}
			}
		})
	}
}

func TestRelayPing(t *testing.T) {
	t02aiNoLeak(t)
	rs := t03aiNewRelay(t, StreamOptions{IdleTimeout: 5 * time.Second, PingInterval: 40 * time.Millisecond}, RelayOptions{})
	ev := aitest.DeltaEvents("a")
	ev[0].Delay = 300 * time.Millisecond
	rs.up.Script(aitest.Chat, aitest.Step{Events: ev})
	f := t03aiFetch(t, rs.URL)
	pings := 0
	for _, l := range f.lines {
		if l == ": ping" {
			pings++
		}
	}
	if pings < 3 {
		t.Fatalf("%d pings during a 300 ms pause at 40 ms: %q", pings, f.lines)
	}
	if f.content(t) != "a" || !f.has("data: [DONE]") {
		t.Fatalf("%q", f.lines)
	}
}

func TestRelayReasoningNotRelayed(t *testing.T) {
	t02aiNoLeak(t)
	rs := t03aiNewRelay(t, StreamOptions{}, RelayOptions{})
	mk := func(delta map[string]any) aitest.Event {
		return aitest.Event{Data: aitest.DataJSON(map[string]any{"choices": []any{map[string]any{"index": 0, "delta": delta}}})}
	}
	rs.up.Script(aitest.Chat, aitest.Step{Events: []aitest.Event{
		mk(map[string]any{"reasoning_content": "PRIVATE-CHAIN"}), mk(map[string]any{"reasoning": "PRIVATE-CHAIN"}), mk(map[string]any{"content": "42"}),
	}})
	f := t03aiFetch(t, rs.URL)
	if strings.Contains(strings.Join(f.lines, "\n"), "PRIVATE-CHAIN") || f.content(t) != "42" {
		t.Fatalf("%q", f.lines)
	}
}

func TestRelayClientDisconnectCancelsUpstream(t *testing.T) {
	t02aiNoLeak(t)
	rs := t03aiNewRelay(t, StreamOptions{IdleTimeout: time.Minute}, RelayOptions{})
	ev := aitest.DeltaEvents("a", "b")
	ev[1].Delay = time.Minute
	rs.up.Script(aitest.Chat, aitest.Step{Events: ev})
	ctx, cancel := context.WithCancel(context.Background())
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, rs.URL, nil)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	sc := bufio.NewScanner(resp.Body)
	for sc.Scan() {
		if strings.Contains(sc.Text(), `"content":"a"`) {
			break
		}
	}
	start := time.Now()
	cancel()
	_ = resp.Body.Close()
	if !rs.up.WaitCancelled(1, 2*time.Second) {
		t.Fatal("upstream not cancelled")
	}
	if d := time.Since(start); d > 250*time.Millisecond { // spec: 100 ms; the margin is for -race on a busy machine
		t.Errorf("upstream cancelled after %v", d)
	} else {
		t.Logf("upstream cancelled after %v", d)
	}
	r := rs.result(t)
	if MapError(r.err).Code != protocol.CodeAICancelled && r.err == nil {
		t.Errorf("%+v", r)
	}
}

// t03aiPlainWriter has no Flush and records what is written to it.
type t03aiPlainWriter struct {
	h       http.Header
	n       int
	status  int
	headers int // WriteHeader calls
}

func (w *t03aiPlainWriter) Header() http.Header         { return w.h }
func (w *t03aiPlainWriter) WriteHeader(c int)           { w.status = c; w.headers++ }
func (w *t03aiPlainWriter) Write(p []byte) (int, error) { w.n += len(p); return len(p), nil }

// t03aiWrapWriter wraps a writer with Unwrap, like a middleware does.
type t03aiWrapWriter struct{ http.ResponseWriter }

func (w t03aiWrapWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

func TestRelayNeedsFlusher(t *testing.T) {
	t02aiNoLeak(t)
	body := newT03aiBody()
	w := &t03aiPlainWriter{h: http.Header{}}
	_, err := RelaySSE(context.Background(), w, NewEventStream(body, StreamOptions{}), RelayOptions{})
	if !errors.Is(err, ErrStreamingUnsupported) || w.n != 0 || w.headers != 0 || w.status != 0 || len(w.h) != 0 || !body.closed.Load() {
		t.Fatalf("err=%v written=%d WriteHeader calls=%d status=%d headers=%v closed=%v", err, w.n, w.headers, w.status, w.h, body.closed.Load())
	}
	// A wrapper around a non-flushing writer is still unsupported; around a flushing one it is fine.
	if canFlush(t03aiWrapWriter{&t03aiPlainWriter{h: http.Header{}}}) || !canFlush(t03aiWrapWriter{httptest.NewRecorder()}) {
		t.Fatal("canFlush does not follow Unwrap")
	}
}

// t03aiFailWriter fails the Nth write.
type t03aiFailWriter struct {
	httptest.ResponseRecorder
	left int
}

func (w *t03aiFailWriter) Write(p []byte) (int, error) {
	if w.left--; w.left < 0 {
		return 0, errors.New("broken pipe")
	}
	return w.ResponseRecorder.Write(p)
}

func TestRelayWriteFailureClosesUpstream(t *testing.T) {
	t02aiNoLeak(t)
	body := newT03aiBody()
	w := &t03aiFailWriter{ResponseRecorder: *httptest.NewRecorder(), left: 3}
	go body.send(t03aiChunk("a") + t03aiChunk("b") + t03aiChunk("c"))
	sum, err := RelaySSE(context.Background(), w, NewEventStream(body, StreamOptions{}), RelayOptions{})
	if err == nil || !errors.Is(err, errRelayWrite) || !body.closed.Load() {
		t.Fatalf("err=%v closed=%v", err, body.closed.Load())
	}
	if strings.Contains(w.Body.String(), `"error"`) {
		t.Error("an error frame was written to a dead client")
	}
	_ = sum
}

func TestRelayContentCap(t *testing.T) {
	for in, want := range map[int]int{0: MaxRelayContentBytes, -1: MaxRelayContentBytes, 100: 1600, MaxRelayContentBytes: MaxRelayContentBytes, 1 << 30: MaxRelayContentBytes} {
		if got := ContentCap(in); got != want {
			t.Errorf("ContentCap(%d)=%d want %d", in, got, want)
		}
	}
}

// ---------------------------------------------------------------------------------------------
// Coalescer

type t03aiSink struct {
	mu     sync.Mutex
	chunks []string
	refuse atomic.Bool
}

func (s *t03aiSink) emit(c string) error {
	if s.refuse.Load() {
		return errors.New("busy")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.chunks = append(s.chunks, c)
	return nil
}

func (s *t03aiSink) all() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string(nil), s.chunks...)
}

// fire runs the owner's side of the window: when the timer fired, Flush.
func t03aiFire(co *ChunkCoalescer) {
	select {
	case <-co.C():
		_ = co.Flush()
	default:
	}
}

func TestCoalesceWindowAndSize(t *testing.T) {
	clk, sink := newT03aiClock(), &t03aiSink{}
	co := NewChunkCoalescer(clk, 0, 0, sink.emit)
	_ = co.Add("a")
	clk.Advance(49 * time.Millisecond)
	t03aiFire(co)
	_ = co.Add("b")
	if len(sink.all()) != 0 {
		t.Fatal("emitted before the window")
	}
	clk.Advance(time.Millisecond) // 50 ms after the first delta
	t03aiFire(co)
	if got := sink.all(); len(got) != 1 || got[0] != "ab" {
		t.Fatalf("%q", got)
	}
	// 1 KiB is emitted at once, without waiting for the window.
	_ = co.Add(strings.Repeat("x", CoalesceMaxBytes-1))
	if len(sink.all()) != 1 {
		t.Fatal("emitted under 1 KiB")
	}
	_ = co.Add("y")
	if got := sink.all(); len(got) != 2 || len(got[1]) != CoalesceMaxBytes {
		t.Fatalf("%d chunks", len(got))
	}
	if co.Pending() != 0 {
		t.Fatalf("pending %d", co.Pending())
	}
	clk.Advance(time.Second)
	select {
	case <-co.C():
		t.Fatal("timer left armed with nothing buffered")
	default:
	}
}

func TestCoalesceRateBound(t *testing.T) {
	clk, sink := newT03aiClock(), &t03aiSink{}
	co := NewChunkCoalescer(clk, 0, 0, sink.emit)
	var want strings.Builder
	for i := 0; i < 1000; i++ { // 1 s of 5-byte deltas, one per millisecond
		d := "tok" + string(rune('a'+i%26)) + " "
		want.WriteString(d)
		_ = co.Add(d)
		clk.Advance(time.Millisecond)
		t03aiFire(co)
	}
	_ = co.Flush()
	got := sink.all()
	if len(got) > 21 {
		t.Fatalf("%d hub commands in one second, want at most 20 (+1 final)", len(got))
	}
	if strings.Join(got, "") != want.String() {
		t.Fatal("text lost or reordered")
	}
}

func TestCoalesceNeverSplitsRunes(t *testing.T) {
	for _, size := range []int{1, 2, 3, 4, 5, 7, 1024, 1001} {
		clk, sink := newT03aiClock(), &t03aiSink{}
		co := NewChunkCoalescer(clk, 0, size, sink.emit)
		in := strings.Repeat("aé✓😀z", 700)
		for i := 0; i < len(in); {
			_, n := utf8.DecodeRuneInString(in[i:])
			_ = co.Add(in[i : i+n])
			i += n
		}
		_ = co.Flush()
		var b strings.Builder
		for _, c := range sink.all() {
			if !utf8.ValidString(c) {
				t.Fatalf("size %d: chunk %q is not valid UTF-8", size, c)
			}
			b.WriteString(c)
		}
		if b.String() != in {
			t.Fatalf("size %d: text differs", size)
		}
	}
	// One large delta is cut at rune boundaries too.
	clk, sink := newT03aiClock(), &t03aiSink{}
	co := NewChunkCoalescer(clk, 0, 1000, sink.emit)
	in := strings.Repeat("✓", 2000)
	_ = co.Add(in)
	_ = co.Flush()
	if strings.Join(sink.all(), "") != in {
		t.Fatal("large delta lost text")
	}
	for _, c := range sink.all() {
		if !utf8.ValidString(c) || len(c) > 1000 {
			t.Fatalf("bad chunk of %d bytes", len(c))
		}
	}
}

func TestCoalesceRefusedChunksAreMerged(t *testing.T) {
	clk, sink := newT03aiClock(), &t03aiSink{}
	co := NewChunkCoalescer(clk, 0, 0, sink.emit)
	sink.refuse.Store(true)
	_ = co.Add("one ")
	clk.Advance(CoalesceWindow)
	t03aiFire(co) // refused: kept, window re-armed
	_ = co.Add("two ")
	if len(sink.all()) != 0 || co.Pending() != len("one two ") {
		t.Fatalf("pending %d", co.Pending())
	}
	sink.refuse.Store(false)
	clk.Advance(CoalesceWindow)
	t03aiFire(co)
	if got := sink.all(); len(got) != 1 || got[0] != "one two " {
		t.Fatalf("%q", got)
	}
	// A sink that refuses everything ends the run instead of growing without bound.
	sink.refuse.Store(true)
	var err error
	for i := 0; i < 100 && err == nil; i++ {
		err = co.Add(strings.Repeat("x", 4096))
	}
	if !errors.Is(err, ErrChunkBacklog) {
		t.Fatalf("got %v", err)
	}
}

func TestCoalesceDrainStream(t *testing.T) {
	t.Run("flushes the window while the upstream is silent", func(t *testing.T) {
		t02aiNoLeak(t)
		clk, body, sink := newT03aiClock(), newT03aiBody(), &t03aiSink{}
		co := NewChunkCoalescer(clk, 0, 0, sink.emit)
		es := NewEventStream(body, StreamOptions{IdleTimeout: time.Hour, Clock: clk})
		done := make(chan StreamSummary, 1)
		go func() { s, _ := DrainStream(context.Background(), es, co, 0); done <- s }()
		body.send(t03aiChunk("Hel"))
		deadline := time.Now().Add(5 * time.Second)
		for len(sink.all()) == 0 {
			if time.Now().After(deadline) {
				t.Fatal("window never flushed")
			}
			clk.Advance(CoalesceWindow)
			time.Sleep(time.Millisecond)
		}
		if got := sink.all(); got[0] != "Hel" {
			t.Fatalf("%q", got)
		}
		body.send(t03aiChunk("lo") + "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"length\"}],\"usage\":{\"completion_tokens\":2}}\n\ndata: [DONE]\n\n")
		s := <-done
		if s.Text != "Hello" || !s.Done || s.FinishReason != "length" || s.OutputUsage().CompletionTokens != 2 {
			t.Fatalf("%+v", s)
		}
		if got := strings.Join(sink.all(), ""); got != "Hello" {
			t.Fatalf("coalesced text %q", got)
		}
	})
	t.Run("error keeps what was produced", func(t *testing.T) {
		t02aiNoLeak(t)
		sink := &t03aiSink{}
		co := NewChunkCoalescer(nil, 0, 0, sink.emit)
		es := NewEventStream(io.NopCloser(strings.NewReader(t03aiChunk("part")+t03aiChunk("ial"))), StreamOptions{})
		s, err := DrainStream(context.Background(), es, co, 0)
		var ue *UpstreamError
		if !errors.As(err, &ue) || ue.Reason != ReasonInterrupted || s.Text != "partial" || s.Done {
			t.Fatalf("%+v %v", s, err)
		}
		if strings.Join(sink.all(), "") != "partial" {
			t.Fatalf("the buffered text was not flushed: %q", sink.all())
		}
	})
	t.Run("cancel leaves nothing behind", func(t *testing.T) {
		t02aiNoLeak(t)
		body, sink := newT03aiBody(), &t03aiSink{}
		co := NewChunkCoalescer(nil, 0, 0, sink.emit)
		es := NewEventStream(body, StreamOptions{IdleTimeout: time.Hour, PingInterval: time.Hour})
		ctx, cancel := context.WithCancel(context.Background())
		errc := make(chan error, 1)
		go func() { _, err := DrainStream(ctx, es, co, 0); errc <- err }()
		body.send(t03aiChunk("x"))
		cancel()
		if err := <-errc; !errors.Is(err, context.Canceled) {
			t.Fatalf("got %v", err)
		}
		if !body.closed.Load() {
			t.Fatal("body open")
		}
	})
	t.Run("collects without a coalescer and caps the text", func(t *testing.T) {
		t02aiNoLeak(t)
		es := NewEventStream(io.NopCloser(strings.NewReader(t03aiChunk("12345")+t03aiChunk("67890")+"data: [DONE]\n\n")), StreamOptions{})
		_, err := DrainStream(context.Background(), es, nil, 8)
		if m := MapError(err); m.Code != protocol.CodeAIUpstreamResponseTooLarge {
			t.Fatalf("%v", err)
		}
	})
}

// t03aiFetch GETs url and returns the frames of the whole response.
func t03aiFetch(t *testing.T, url string) t03aiFrames {
	t.Helper()
	resp, err := http.Get(url) // #nosec G107 -- test server
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	return t03aiReadAll(t, resp)
}

func TestRelayOutputCharsExcludeUnsentDelta(t *testing.T) {
	t02aiNoLeak(t)
	rec := httptest.NewRecorder()
	body := io.NopCloser(strings.NewReader(t03aiChunk("12345") + t03aiChunk("67890")))
	sum, err := RelaySSE(context.Background(), rec, NewEventStream(body, StreamOptions{}), RelayOptions{MaxContentBytes: 8})
	if MapError(err).Code != protocol.CodeAIUpstreamResponseTooLarge || sum.OutputChars != 5 {
		t.Fatalf("relay: err=%v chars=%d, want 5 (the refused delta is not counted)", err, sum.OutputChars)
	}
	es := NewEventStream(io.NopCloser(strings.NewReader(t03aiChunk("12345")+t03aiChunk("67890"))), StreamOptions{})
	sum, err = DrainStream(context.Background(), es, nil, 8)
	if MapError(err).Code != protocol.CodeAIUpstreamResponseTooLarge || sum.OutputChars != 5 || sum.Text != "12345" {
		t.Fatalf("drain: err=%v %+v", err, sum)
	}
}
