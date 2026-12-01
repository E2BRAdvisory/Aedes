package ai

import (
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/ai/aitest"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// P3-T14: the five metrics of [03] 3.11 and the classification of outcomes. The fake Metrics records every call, so
// a test can say exactly which series a request touched. Names carry the t14ai prefix.

type t14aiMetrics struct {
	mu        sync.Mutex
	requests  map[string]int // capability|provider|transport|outcome
	durations map[string][]time.Duration
	ttft      map[string][]time.Duration
	tokens    map[string]int // provider|kind
	streams   map[string]int // transport: the gauge now
	maxStream map[string]int
	onRequest func(capability, provider, transport, outcome string)
}

func newT14aiMetrics() *t14aiMetrics {
	return &t14aiMetrics{requests: map[string]int{}, durations: map[string][]time.Duration{}, ttft: map[string][]time.Duration{},
		tokens: map[string]int{}, streams: map[string]int{}, maxStream: map[string]int{}}
}

func (m *t14aiMetrics) AIRequest(capability, provider, transport, outcome string) {
	if m.onRequest != nil {
		m.onRequest(capability, provider, transport, outcome)
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.requests[strings.Join([]string{capability, provider, transport, outcome}, "|")]++
}

func (m *t14aiMetrics) AIRequestDuration(capability, provider string, d time.Duration) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.durations[capability+"|"+provider] = append(m.durations[capability+"|"+provider], d)
}

func (m *t14aiMetrics) AITTFT(capability, provider string, d time.Duration) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.ttft[capability+"|"+provider] = append(m.ttft[capability+"|"+provider], d)
}

func (m *t14aiMetrics) AITokens(provider, kind string, n int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.tokens[provider+"|"+kind] += n
}

func (m *t14aiMetrics) AIActiveStreams(transport string, delta int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.streams[transport] += delta
	m.maxStream[transport] = max(m.maxStream[transport], m.streams[transport])
}

// count is the number of requests of one series.
func (m *t14aiMetrics) count(capability, provider, transport, outcome string) int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.requests[strings.Join([]string{capability, provider, transport, outcome}, "|")]
}

// total is the number of requests of every series.
func (m *t14aiMetrics) total() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	n := 0
	for _, v := range m.requests {
		n += v
	}
	return n
}

func (m *t14aiMetrics) gauge(transport string) int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.streams[transport]
}

func (m *t14aiMetrics) peak(transport string) int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.maxStream[transport]
}

// dump is every string and number the fake was given, for a search.
func (m *t14aiMetrics) dump() string {
	m.mu.Lock()
	defer m.mu.Unlock()
	var sb strings.Builder
	for k, v := range m.requests {
		fmt.Fprintf(&sb, "%s=%d\n", k, v)
	}
	for k, v := range m.durations {
		fmt.Fprintf(&sb, "%s=%v\n", k, v)
	}
	for k, v := range m.ttft {
		fmt.Fprintf(&sb, "%s=%v\n", k, v)
	}
	for k, v := range m.tokens {
		fmt.Fprintf(&sb, "%s=%d\n", k, v)
	}
	for k, v := range m.streams {
		fmt.Fprintf(&sb, "%s=%d\n", k, v)
	}
	return sb.String()
}

func (m *t14aiMetrics) series() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []string
	for k := range m.requests {
		out = append(out, k)
	}
	slices.Sort(out)
	return out
}

// ---- classification ----

func TestAIMetricsOutcomeClassification(t *testing.T) {
	want := map[protocol.ErrorCode]string{
		"": OutcomeOK,

		protocol.CodeAICancelled:       OutcomeClientCanceled,
		protocol.CodeAIUpstreamTimeout: OutcomeTimeout,

		protocol.CodeRateLimited:        OutcomeRateLimited,
		protocol.CodeAIQuotaExceeded:    OutcomeRateLimited,
		protocol.CodeAIBudgetExceeded:   OutcomeRateLimited,
		protocol.CodeServerBusy:         OutcomeRateLimited,
		protocol.CodeServerShuttingDown: OutcomeRateLimited,

		protocol.CodeAIUpstreamUnavailable:      OutcomeUpstreamError,
		protocol.CodeAIUpstreamUnauthorized:     OutcomeUpstreamError,
		protocol.CodeAIUpstreamRejected:         OutcomeUpstreamError,
		protocol.CodeAIUpstreamRateLimited:      OutcomeUpstreamError,
		protocol.CodeAIUpstreamRedirect:         OutcomeUpstreamError,
		protocol.CodeAIUpstreamResponseTooLarge: OutcomeUpstreamError,
		protocol.CodeAIUpstreamBadResponse:      OutcomeUpstreamError,
		protocol.CodeAIContentRejected:          OutcomeUpstreamError,
		protocol.CodeInternal:                   OutcomeUpstreamError,

		protocol.CodeAIDisabled:           OutcomeRejected,
		protocol.CodeAICapabilityDisabled: OutcomeRejected,
		protocol.CodeAIProviderUnknown:    OutcomeRejected,
		protocol.CodeAIModelNotAllowed:    OutcomeRejected,
		protocol.CodeAIRoleNotAllowed:     OutcomeRejected,
		protocol.CodeAIFieldNotAllowed:    OutcomeRejected,
		protocol.CodeAIBYOKDisabled:       OutcomeRejected,
		protocol.CodeAIBYOKURLRejected:    OutcomeRejected,
		protocol.CodeAIBYOKInvalidKey:     OutcomeRejected,

		protocol.CodeAPIValidationFailed:          OutcomeRejected,
		protocol.CodeAPIPayloadTooLarge:           OutcomeRejected,
		protocol.CodeTranslateDisabled:            OutcomeRejected,
		protocol.CodeTranslateUnsupportedLanguage: OutcomeRejected,
		protocol.CodeTranslateEmpty:               OutcomeRejected,
		protocol.CodeTranscribeDisabled:           OutcomeRejected,
		protocol.CodeTranscribeBadAudio:           OutcomeRejected,
	}
	for code, outcome := range want {
		if got := OutcomeOfCode(code); got != outcome {
			t.Errorf("OutcomeOfCode(%q) = %q, want %q", code, got, outcome)
		}
	}
	// a new ai.* code must be classified on purpose, not by the default
	for _, code := range protocol.ErrorCodes() {
		if strings.HasPrefix(string(code), "ai.") {
			if _, ok := want[code]; !ok {
				t.Errorf("code %q has no expected outcome: classify it in OutcomeOfCode and in this table", code)
			}
		}
	}
	closed := []string{OutcomeOK, OutcomeClientCanceled, OutcomeRateLimited, OutcomeRejected, OutcomeUpstreamError, OutcomeTimeout}
	for code := range want {
		if !slices.Contains(closed, OutcomeOfCode(code)) {
			t.Errorf("OutcomeOfCode(%q) = %q is outside the closed set of [03] 3.11", code, OutcomeOfCode(code))
		}
	}
}

// ---- the lifecycle of a Call ----

type t14aiClock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *t14aiClock) now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *t14aiClock) advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.t = c.t.Add(d)
}

func TestAIMetricsCallRecordsOnce(t *testing.T) {
	m := newT14aiMetrics()
	clk := &t14aiClock{t: time.Unix(1_700_000_000, 0)}
	o := NewObserver(m, WithObserverClock(clk.now))

	c := o.Begin("chat", TransportREST)
	c.SetProvider("local")
	c.StreamStarted()
	c.StreamStarted() // once
	if m.gauge("rest") != 1 {
		t.Fatalf("gauge = %d, want 1 while the stream runs", m.gauge("rest"))
	}
	clk.advance(300 * time.Millisecond)
	c.FirstToken(300 * time.Millisecond)
	clk.advance(700 * time.Millisecond)
	c.FirstToken(time.Hour) // the first one wins
	c.AddUsage(&Usage{PromptTokens: 7, CompletionTokens: 3})
	c.Record("")
	c.Record(protocol.CodeInternal) // a second record changes nothing
	c.Finish(context.Background(), protocol.CodeInternal)

	if n := m.count("chat", "local", "rest", "ok"); n != 1 || m.total() != 1 {
		t.Fatalf("series = %v", m.series())
	}
	if m.gauge("rest") != 0 || m.peak("rest") != 1 {
		t.Fatalf("gauge = %d peak = %d, want 0 and 1", m.gauge("rest"), m.peak("rest"))
	}
	if d := m.durations["chat|local"]; len(d) != 1 || d[0] != time.Second {
		t.Fatalf("durations = %v, want one second", d)
	}
	if d := m.ttft["chat|local"]; len(d) != 1 || d[0] != 300*time.Millisecond {
		t.Fatalf("ttft = %v, want 300ms", d)
	}
	if m.tokens["local|prompt"] != 7 || m.tokens["local|completion"] != 3 {
		t.Fatalf("tokens = %v", m.tokens)
	}
}

func TestAIMetricsRefusalHasNoDuration(t *testing.T) {
	for _, tc := range []struct {
		code     protocol.ErrorCode
		duration bool
	}{
		{"", true}, {protocol.CodeAIUpstreamUnavailable, true}, {protocol.CodeAIUpstreamTimeout, true}, {protocol.CodeAICancelled, true},
		{protocol.CodeRateLimited, false}, {protocol.CodeAIModelNotAllowed, false},
	} {
		m := newT14aiMetrics()
		c := NewObserver(m).Begin("translate", TransportWS)
		c.SetProvider("cloud")
		c.Record(tc.code)
		if got := len(m.durations["translate|cloud"]) == 1; got != tc.duration {
			t.Errorf("code %q: duration observed = %v, want %v", tc.code, got, tc.duration)
		}
	}
}

func TestAIMetricsProviderLabels(t *testing.T) {
	m := newT14aiMetrics()
	o := NewObserver(m)
	for _, set := range []func(*Call){
		func(*Call) {}, // never set
		func(c *Call) { c.SetProvider("") },
	} {
		c := o.Begin("chat", TransportREST)
		set(c)
		c.Record("")
	}
	c := o.Begin("chat", TransportREST)
	c.SetProvider("local")
	c.SetBYOK() // a custom endpoint wins, whatever was set before
	c.Record("")
	if m.count("chat", ProviderOther, "rest", "ok") != 2 || m.count("chat", ProviderBYOK, "rest", "ok") != 1 || m.total() != 3 {
		t.Fatalf("series = %v", m.series())
	}
}

func TestAIMetricsOnlyCapabilitiesAreCounted(t *testing.T) {
	m := newT14aiMetrics()
	o := NewObserver(m)
	for _, capability := range []string{"providers", "test", "anything-a-client-sent", ""} {
		c := o.Begin(capability, TransportREST)
		c.StreamStarted()
		c.Record("")
	}
	if m.total() != 0 || m.gauge("rest") != 0 || m.peak("rest") != 0 {
		t.Fatalf("a request that is not a capability was counted: %v", m.series())
	}
	for _, capability := range []string{"chat", "translate", "transcribe", "summarize", "models"} {
		o.Begin(capability, TransportWS).Record("")
	}
	if m.total() != 5 {
		t.Fatalf("series = %v", m.series())
	}
}

func TestAIMetricsNilObserverAndCallAreInert(t *testing.T) {
	var o *Observer
	c := o.Begin("chat", TransportREST)
	c.SetProvider("x")
	c.SetBYOK()
	c.StreamStarted()
	c.FirstToken(time.Second)
	c.AddUsage(&Usage{})
	c.Record("")
	c.Finish(context.Background(), "")
	var nc *Call
	nc.SetProvider("x")
	nc.StreamStarted()
	nc.Record("")
	nc.Finish(context.Background(), "")
	if nc.Provider() != ProviderOther {
		t.Fatalf("nil call provider = %q", nc.Provider())
	}
	NewObserver(nil).Begin("chat", TransportWS).Record("") // no metrics: no panic
}

// A request is logged and then counted: a reader that waits for the counter finds the line.
func TestAIMetricsFinishLogsBeforeCounting(t *testing.T) {
	logger, logs := t02aiLogger()
	m := newT14aiMetrics()
	var seen string
	m.onRequest = func(_, _, _, _ string) { seen = logs.String() }
	c := NewObserver(m, WithObserverLogger(logger)).Begin("translate", TransportWS)
	c.SetProvider("cloud")
	c.Finish(context.Background(), protocol.CodeAIUpstreamUnavailable, slog.String("extra", "x"))
	for _, want := range []string{`"msg":"ai request"`, `"capability":"translate"`, `"transport":"ws"`, `"provider":"cloud"`,
		`"outcome":"upstream_error"`, `"err_code":"ai.upstream_unavailable"`, `"extra":"x"`} {
		if !strings.Contains(seen, want) {
			t.Errorf("the line was not written before the counter moved, or lacks %s: %q", want, seen)
		}
	}
}

// ---- the first token is measured from the call to the upstream ----

func TestAIMetricsFirstTokenIsMeasuredFromTheUpstreamCall(t *testing.T) {
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		w.(http.Flusher).Flush()
		select { // the upstream is slow to say its first word
		case <-release:
		case <-r.Context().Done():
			return
		}
		_, _ = fmt.Fprint(w, `data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"Hi"}}]}`+"\n\n")
		_, _ = fmt.Fprint(w, `data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}`+"\n\n"+"data: [DONE]\n\n")
	}))
	defer srv.Close()

	clk := newT03aiClock()
	cfg := t07aiConfig(srv.URL)
	lim := NewRateLimiter(RateSettingsFromConfig(cfg))
	svc, err := NewChatService(ChatServiceConfig{Registry: t02aiRegistry(t, *cfg), Limiter: lim, Config: func() *config.AIConfig { return cfg }, Clock: clk})
	if err != nil {
		t.Fatal(err)
	}
	run, err := svc.Start(context.Background(), t07aiIn("hello"))
	if err != nil {
		t.Fatal(err)
	}
	defer run.Close()
	if err := run.Open(context.Background()); err != nil {
		t.Fatal(err)
	}
	clk.Advance(750 * time.Millisecond) // after the call began, before the first word
	close(release)
	res, err := run.Drain(context.Background(), func(string) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	if res.FirstToken != 750*time.Millisecond {
		t.Fatalf("FirstToken = %v, want 750ms (from the call to the upstream to the first word)", res.FirstToken)
	}
}

// ---- the broadcast runner (WebSocket transport) ----

type t14aiRunner struct {
	*t07aiEnv
	rr *RoomRunner
	m  *t14aiMetrics
}

func t14aiNewRunner(t *testing.T, clock StreamClock, mut ...func(*config.AIConfig)) *t14aiRunner {
	t.Helper()
	e := t07aiNew(t, mut...)
	m := newT14aiMetrics()
	chat := e.svc
	if clock != nil {
		var err error
		chat, err = NewChatService(ChatServiceConfig{Registry: t02aiRegistry(t, *e.cfg), Limiter: e.lim, Config: func() *config.AIConfig { return e.cfg }, Clock: clock})
		if err != nil {
			t.Fatal(err)
		}
	}
	rr, err := NewRoomRunner(RoomRunnerConfig{Chat: chat, Config: func() *config.AIConfig { return e.cfg }, Metrics: m})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(rr.Close)
	return &t14aiRunner{t07aiEnv: e, rr: rr, m: m}
}

func TestAIMetricsBroadcastRunnerOutcomes(t *testing.T) {
	t.Run("ok counts the request, the tokens, the first token and the stream", func(t *testing.T) {
		e := t14aiNewRunner(t, nil)
		e.srv.Script(aitest.Chat, aitest.Stream("The ", "plan."))
		sink := newT12aiSink()
		if _, err := e.rr.Start(context.Background(), t12aiReq("r1"), sink.emit); err != nil {
			t.Fatal(err)
		}
		sink.wait(t)
		if e.m.count("chat", "local", "ws", "ok") != 1 || e.m.total() != 1 {
			t.Fatalf("series = %v", e.m.series())
		}
		if e.m.tokens["local|prompt"] != 7 || e.m.tokens["local|completion"] != 2 {
			t.Fatalf("tokens = %v", e.m.tokens)
		}
		if len(e.m.ttft["chat|local"]) != 1 || len(e.m.durations["chat|local"]) != 1 {
			t.Fatalf("ttft=%v durations=%v", e.m.ttft, e.m.durations)
		}
		if e.m.peak("ws") != 1 || e.m.gauge("ws") != 0 {
			t.Fatalf("gauge peak %d now %d, want 1 and 0", e.m.peak("ws"), e.m.gauge("ws"))
		}
		if e.m.peak("rest") != 0 {
			t.Fatal("a websocket stream moved the gauge of the rest transport")
		}
	})
	t.Run("refused at admission: rejected, with the provider of the request", func(t *testing.T) {
		e := t14aiNewRunner(t, nil)
		req := t12aiReq("r2")
		req.Model = "not-in-the-list"
		if _, err := e.rr.Start(context.Background(), req, newT12aiSink().emit); err == nil {
			t.Fatal("the model outside the list was admitted")
		}
		if e.m.count("chat", "local", "ws", "rejected") != 1 || e.m.total() != 1 {
			t.Fatalf("series = %v", e.m.series())
		}
		if len(e.m.durations) != 0 {
			t.Fatalf("a refusal was timed: %v", e.m.durations)
		}
	})
	t.Run("an unknown provider is counted as other, never as the text the caller sent", func(t *testing.T) {
		e := t14aiNewRunner(t, nil)
		req := t12aiReq("r3")
		req.ProviderID = "client-chose-this-label"
		if _, err := e.rr.Start(context.Background(), req, newT12aiSink().emit); err == nil {
			t.Fatal("unknown provider admitted")
		}
		if e.m.count("chat", ProviderOther, "ws", "rejected") != 1 || e.m.total() != 1 {
			t.Fatalf("series = %v", e.m.series())
		}
	})
	t.Run("rate limited", func(t *testing.T) {
		e := t14aiNewRunner(t, nil, func(c *config.AIConfig) {
			c.RateLimits.PerPeer = config.Bucket{Rate: 1, Burst: 1, ConcurrentStreams: 2}
		})
		e.srv.Script(aitest.Chat, aitest.Stream("x"))
		sink := newT12aiSink()
		if _, err := e.rr.Start(context.Background(), t12aiReq("r4"), sink.emit); err != nil {
			t.Fatal(err)
		}
		sink.wait(t)
		if _, err := e.rr.Start(context.Background(), t12aiReq("r5"), newT12aiSink().emit); err == nil {
			t.Fatal("the second request passed the bucket of one")
		}
		if e.m.count("chat", "local", "ws", "ok") != 1 || e.m.count("chat", "local", "ws", "rate_limited") != 1 {
			t.Fatalf("series = %v", e.m.series())
		}
	})
	t.Run("upstream error", func(t *testing.T) {
		e := t14aiNewRunner(t, nil)
		e.srv.Script(aitest.Chat, aitest.Status(400, `{"error":{"message":"bad"}}`))
		sink := newT12aiSink()
		if _, err := e.rr.Start(context.Background(), t12aiReq("r6"), sink.emit); err != nil {
			t.Fatal(err)
		}
		sink.wait(t)
		if e.m.count("chat", "local", "ws", "upstream_error") != 1 || e.m.total() != 1 || e.m.gauge("ws") != 0 {
			t.Fatalf("series = %v gauge %d", e.m.series(), e.m.gauge("ws"))
		}
	})
	t.Run("the caller goes away: client_cancelled, and the stream leaves the gauge", func(t *testing.T) {
		e := t14aiNewRunner(t, nil)
		e.srv.Script(aitest.Chat, aitest.Step{Events: []aitest.Event{{Data: aitest.DeltaEvents("a")[0].Data}, {Delay: time.Hour, Data: "[DONE]"}}})
		sink := newT12aiSink()
		cancel, err := e.rr.Start(context.Background(), t12aiReq("r7"), sink.emit)
		if err != nil {
			t.Fatal(err)
		}
		t12aiWaitInFlight(t, e.srv)
		cancel()
		sink.wait(t)
		if e.m.count("chat", "local", "ws", "client_cancelled") != 1 || e.m.total() != 1 || e.m.gauge("ws") != 0 {
			t.Fatalf("series = %v gauge %d", e.m.series(), e.m.gauge("ws"))
		}
	})
	t.Run("the stream goes idle: timeout", func(t *testing.T) {
		clk := newT03aiClock()
		e := t14aiNewRunner(t, clk)
		e.srv.Script(aitest.Chat, aitest.Step{Events: []aitest.Event{{Data: aitest.DeltaEvents("a")[0].Data}, {Delay: time.Hour, Data: "[DONE]"}}})
		sink := newT12aiSink()
		if _, err := e.rr.Start(context.Background(), t12aiReq("r8"), sink.emit); err != nil {
			t.Fatal(err)
		}
		for {
			select {
			case <-sink.term:
			default:
				clk.Advance(6 * time.Second) // past stream_idle_timeout_seconds (5)
				continue
			}
			break
		}
		if e.m.count("chat", "local", "ws", "timeout") != 1 || e.m.total() != 1 {
			t.Fatalf("series = %v", e.m.series())
		}
	})
}

// The metrics are counted before the terminal event leaves: whoever sees the end of the answer finds the counter.
func TestAIMetricsBroadcastCountedBeforeTheTerminalEvent(t *testing.T) {
	e := t14aiNewRunner(t, nil)
	e.srv.Script(aitest.Chat, aitest.Stream("a"))
	var atTerminal int
	sink := newT12aiSink()
	if _, err := e.rr.Start(context.Background(), t12aiReq("r9"), func(ev room.AIEvent) {
		if ev.Done || ev.Err != nil {
			atTerminal = e.m.total()
		}
		sink.emit(ev)
	}); err != nil {
		t.Fatal(err)
	}
	sink.wait(t)
	if atTerminal != 1 {
		t.Fatalf("the terminal event left with %d request(s) counted, want 1", atTerminal)
	}
}

// ---- translate and transcribe over the socket ----

func TestAIMetricsRoomBackend(t *testing.T) {
	e := t07aiNew(t)
	m := newT14aiMetrics()
	logger, logs := t02aiLogger()
	reg := t02aiRegistry(t, *e.cfg)
	ts, err := NewTranslateService(TranslateServiceConfig{Registry: reg, Limiter: e.lim, Config: func() *config.AIConfig { return e.cfg }})
	if err != nil {
		t.Fatal(err)
	}
	tr := NewTranscribeService(NewGateway(reg), func() config.TranscribeCapability { return e.cfg.Capabilities.Transcribe })
	b := NewRoomBackend(ts, tr, WithBackendMetrics(m, logger))
	ctx := context.Background()

	if _, err := b.Translate(ctx, "room1", "peer1", protocol.TranslateRequest{Text: "hello", TargetLanguage: "it"}); err != nil {
		t.Fatal(err)
	}
	if m.count("translate", "cloud", "ws", "ok") != 1 {
		t.Fatalf("series = %v", m.series())
	}
	if _, err := b.Translate(ctx, "room1", "peer1", protocol.TranslateRequest{Text: "hello", TargetLanguage: "xx"}); err == nil {
		t.Fatal("unsupported language accepted")
	}
	if m.count("translate", "cloud", "ws", "rejected") != 1 {
		t.Fatalf("series = %v", m.series())
	}
	e.srv.Script(aitest.Chat, aitest.Status(500, ""))
	if _, err := b.Translate(ctx, "room1", "peer1", protocol.TranslateRequest{Text: "hello again", TargetLanguage: "it"}); err == nil {
		t.Fatal("upstream failure not reported")
	}
	if m.count("translate", "cloud", "ws", "upstream_error") != 1 {
		t.Fatalf("series = %v", m.series())
	}

	// transcription: the provider is the one the capability would use
	if _, err := b.Transcribe(ctx, "room1", "peer1", protocol.TranscribeRequest{Audio: t09aiB64(t09aiAudio["audio/wav"]), MimeType: "audio/wav", DurationMs: 1000}); err != nil {
		t.Fatal(err)
	}
	if m.count("transcribe", "cloud", "ws", "ok") != 1 {
		t.Fatalf("series = %v", m.series())
	}
	if _, err := b.Transcribe(ctx, "room1", "peer1", protocol.TranscribeRequest{Audio: "!!", MimeType: "audio/wav"}); err == nil {
		t.Fatal("bad audio accepted")
	}
	if m.count("transcribe", "cloud", "ws", "rejected") != 1 {
		t.Fatalf("series = %v", m.series())
	}

	// a backend without the capability still counts the refusal
	none := NewRoomBackend(nil, nil, WithBackendMetrics(m, logger))
	_, _ = none.Translate(ctx, "room1", "peer1", protocol.TranslateRequest{Text: "x", TargetLanguage: "it"})
	_, _ = none.Transcribe(ctx, "room1", "peer1", protocol.TranscribeRequest{})
	if m.count("translate", ProviderOther, "ws", "rejected") != 1 || m.count("transcribe", ProviderOther, "ws", "rejected") != 1 {
		t.Fatalf("series = %v", m.series())
	}
	for _, c := range []string{"translate", "transcribe"} {
		if !strings.Contains(logs.String(), `"capability":"`+c+`"`) {
			t.Errorf("no INFO line for %s: %s", c, logs.String())
		}
	}
	for _, leak := range []string{"hello", "again"} { // the text of the request is never in the line
		if strings.Contains(logs.String(), leak) {
			t.Errorf("the log carries the text of a request (%q): %s", leak, logs.String())
		}
	}
}

func TestAIProviderIDForNeverEchoesTheCaller(t *testing.T) {
	srv := aitest.New(t)
	cfg := t02aiCfg(srv.URL)
	r := t02aiRegistry(t, cfg)
	for _, tc := range []struct {
		capability Capability
		in, want   string
	}{
		{CapChat, "", "local"}, // ai.default_provider
		{CapChat, "cloud", "cloud"},
		{CapTranslate, "", "cloud"},                // the provider of the capability
		{CapTranslate, "local", ""},                // local does not offer translate
		{CapChat, "<script>alert(1)</script>", ""}, // text of the caller
		{CapSummarize, "", ""},                     // capability off
		{CapTranscribe, "nope", ""},
	} {
		if got := r.ProviderIDFor(tc.capability, tc.in); got != tc.want {
			t.Errorf("ProviderIDFor(%s, %q) = %q, want %q", tc.capability, tc.in, got, tc.want)
		}
	}
	off := cfg
	off.Enabled = false
	r2 := t02aiRegistry(t, off)
	if got := r2.ProviderIDFor(CapChat, "local"); got != "" {
		t.Errorf("AI off: ProviderIDFor = %q, want none", got)
	}
}
