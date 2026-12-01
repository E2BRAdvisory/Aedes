package api

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/ai"
	"github.com/E2BRAdvisory/aedes/backend/internal/ai/aitest"
	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// P3-T14 on the REST transport: the metrics of [03] 3.11, the closing of the reserves of P3-T11 (the bucket of the
// summary, the BYOK headers on refusals, a stream that outlives its peer) and the redaction of the keys through the
// real router. Names carry the t14 prefix; the redaction tests are TestRedactionREST* so that the CI gate runs them.

// t14Metrics is a fake ai.Metrics that tells the test when a request has been counted.
type t14Metrics struct {
	mu        sync.Mutex
	requests  map[string]int
	durations map[string]int
	ttft      map[string]int
	tokens    map[string]int
	gauge     map[string]int
	peak      map[string]int
	counted   chan string
	onRequest func()
}

func newT14Metrics() *t14Metrics {
	return &t14Metrics{requests: map[string]int{}, durations: map[string]int{}, ttft: map[string]int{}, tokens: map[string]int{},
		gauge: map[string]int{}, peak: map[string]int{}, counted: make(chan string, 256)}
}

func (m *t14Metrics) AIRequest(capability, provider, transport, outcome string) {
	if m.onRequest != nil {
		m.onRequest()
	}
	k := strings.Join([]string{capability, provider, transport, outcome}, "|")
	m.mu.Lock()
	m.requests[k]++
	m.mu.Unlock()
	m.counted <- k
}

func (m *t14Metrics) AIRequestDuration(capability, provider string, _ time.Duration) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.durations[capability+"|"+provider]++
}

func (m *t14Metrics) AITTFT(capability, provider string, _ time.Duration) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.ttft[capability+"|"+provider]++
}

func (m *t14Metrics) AITokens(provider, kind string, n int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.tokens[provider+"|"+kind] += n
}

func (m *t14Metrics) AIActiveStreams(transport string, delta int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.gauge[transport] += delta
	m.peak[transport] = max(m.peak[transport], m.gauge[transport])
}

// next waits for the next counted request and returns its series.
func (m *t14Metrics) next(t *testing.T) string {
	t.Helper()
	select {
	case k := <-m.counted:
		return k
	case <-time.After(15 * time.Second):
		t.Fatal("no request was counted")
		return ""
	}
}

func (m *t14Metrics) total() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	n := 0
	for _, v := range m.requests {
		n += v
	}
	return n
}

func (m *t14Metrics) dump() string {
	m.mu.Lock()
	defer m.mu.Unlock()
	return fmt.Sprint(m.requests, m.durations, m.ttft, m.tokens, m.gauge)
}

func (m *t14Metrics) gaugeNow(transport string) int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.gauge[transport]
}

func (e *ai11Env) t14Do(m *t14Metrics, want string, do func() ai11Reply) ai11Reply {
	e.t.Helper()
	r := do()
	if got := m.next(e.t); got != want {
		e.t.Fatalf("counted %q, want %q (reply %d %s)", got, want, r.Status, r.Body)
	}
	return r
}

func TestAIMetricsRESTCountsEachCapabilityAndOutcome(t *testing.T) {
	m := newT14Metrics()
	e := ai11New(t, ai11Opts{metrics: m})
	chat := func(extra string, hdr ...string) func() ai11Reply {
		return func() ai11Reply { return e.postJSON(ai11ChatPath, e.token(), ai11Chat("hi", extra), hdr...) }
	}

	e.srv.Script(aitest.Chat, aitest.Stream("a ", "b"))
	e.t14Do(m, "chat|cloud|rest|ok", chat(`,"aedes":{"provider":"cloud"}`))
	if m.tokens["cloud|prompt"] != 7 || m.tokens["cloud|completion"] != 2 || m.ttft["chat|cloud"] != 1 || m.durations["chat|cloud"] != 1 {
		t.Fatalf("a streamed answer: tokens %v ttft %v durations %v", m.tokens, m.ttft, m.durations)
	}
	if m.peak["rest"] != 1 || m.gaugeNow("rest") != 0 {
		t.Fatalf("active streams: peak %d now %d, want 1 and 0", m.peak["rest"], m.gaugeNow("rest"))
	}

	// the default provider of the capability, when the body names none
	e.srv.Script(aitest.Chat, aitest.Stream("a"))
	e.t14Do(m, "chat|local|rest|ok", chat(""))

	// not streamed: usage counts, no stream in the gauge
	e.srv.Script(aitest.Chat, aitest.Stream("a ", "b", " c"))
	before := m.peak["rest"]
	e.t14Do(m, "chat|cloud|rest|ok", chat(`,"stream":false,"aedes":{"provider":"cloud"}`))
	if m.peak["rest"] != before || m.tokens["cloud|completion"] != 5 {
		t.Fatalf("a non-streamed answer: peak %d (was %d) tokens %v", m.peak["rest"], before, m.tokens)
	}

	// a custom endpoint is "byok", whatever the body says about the provider
	e.srv.Script(aitest.Chat, aitest.Stream("ok"))
	e.t14Do(m, "chat|byok|rest|ok", chat(`,"model":"any-model"`, ai11BYOK(e)...))

	// refused: a field the policy forbids, a provider that does not exist (counted as "other", never as the text sent)
	e.t14Do(m, "chat|local|rest|rejected", chat(`,"tools":[]`))
	e.t14Do(m, "chat|other|rest|rejected", chat(`,"aedes":{"provider":"<script>alert(1)</script>"}`))
	if m.durations["chat|other"] != 0 || m.durations["chat|local"] != 1 {
		t.Fatalf("a refusal was timed: %v", m.durations)
	}

	// the provider fails
	e.srv.Script(aitest.Chat, aitest.JSONError(500, "boom"))
	e.t14Do(m, "chat|cloud|rest|upstream_error", chat(`,"aedes":{"provider":"cloud"}`))

	// the other capabilities
	e.srv.Script(aitest.Chat, aitest.OK())
	e.t14Do(m, "translate|cloud|rest|ok", func() ai11Reply {
		return e.postJSON("/api/v1/ai/translate", e.token(), `{"text":"Good morning","targetLanguage":"it"}`)
	})
	e.t14Do(m, "translate|cloud|rest|rejected", func() ai11Reply {
		return e.postJSON("/api/v1/ai/translate", e.token(), `{"text":"Good morning","targetLanguage":"zz"}`)
	})
	e.srv.Script(aitest.Chat, aitest.Stream("## Executive summary\nx\n\n## Decisions\n- y\n\n## Action items\n| Owner | Action | Due |\n|---|---|---|\n| Unassigned | z | — |\n\n## Open questions\n- None.\n"))
	e.t14Do(m, "summarize|cloud|rest|ok", func() ai11Reply {
		return e.postJSON("/api/v1/ai/summarize", e.token(), ai11SummarizeBody(`,"stream":false`))
	})
	e.t14Do(m, "transcribe|cloud|rest|ok", func() ai11Reply { return e.transcribe(e.token(), nil, ai11File(2000)) })
	e.t14Do(m, "models|cloud|rest|ok", func() ai11Reply { return e.get("/api/v1/ai/providers/cloud/models", e.token()) })
	e.t14Do(m, "models|other|rest|rejected", func() ai11Reply { return e.get("/api/v1/ai/providers/not-configured/models", e.token()) })

	// the two routes that are not a capability are not counted
	total := m.total()
	if r := e.get("/api/v1/ai/providers", e.token()); r.Status != http.StatusOK {
		t.Fatalf("providers: %d", r.Status)
	}
	if r := e.postJSON("/api/v1/ai/test", e.token(), `{"probe":"models"}`); r.Status != http.StatusOK {
		t.Fatalf("test: %d %s", r.Status, r.Body)
	}
	if m.total() != total || len(m.counted) != 0 {
		t.Fatalf("providers and test were counted: %s", m.dump())
	}
}

func TestAIMetricsRESTRateLimitedAndCancelled(t *testing.T) {
	m := newT14Metrics()
	e := ai11New(t, ai11Opts{metrics: m, cfg: []func(*config.AIConfig){func(c *config.AIConfig) {
		c.RateLimits.PerPeer = config.Bucket{Rate: 1, Burst: 2, ConcurrentStreams: 2}
	}}})
	e.srv.Script(aitest.Chat, aitest.Stream("a"))
	post := func() ai11Reply {
		return e.postJSON(ai11ChatPath, e.token(), ai11Chat("hi", `,"aedes":{"provider":"cloud"}`))
	}
	e.t14Do(m, "chat|cloud|rest|ok", post)
	e.t14Do(m, "chat|cloud|rest|ok", post)
	r := e.t14Do(m, "chat|cloud|rest|rate_limited", post)
	if r.Status != http.StatusTooManyRequests {
		t.Fatalf("status %d, want 429", r.Status)
	}

	// a client that goes away in the middle of the stream
	m2 := newT14Metrics()
	e2 := ai11New(t, ai11Opts{metrics: m2})
	ev := aitest.DeltaEvents("first ", "second")
	ev[1].Delay = time.Minute
	e2.srv.Script(aitest.Chat, aitest.Step{Events: ev})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	resp, err := e2.ts.Client().Do(e2.req(ctx, http.MethodPost, ai11ChatPath, "application/json", strings.NewReader(ai11Chat("hi", `,"aedes":{"provider":"cloud"}`)), "Authorization", "Bearer "+e2.token()))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	ai11ReadUntil(t, bufio.NewReader(resp.Body), `"content":"first "`)
	cancel()
	if got := m2.next(t); got != "chat|cloud|rest|client_cancelled" {
		t.Fatalf("counted %q, want client_cancelled", got)
	}
	if m2.gaugeNow("rest") != 0 {
		t.Fatalf("the stream of a gone client is still in the gauge: %d", m2.gaugeNow("rest"))
	}
}

// The line is written first and the counter moves after: whoever waits for the counter finds the line.
func TestAIMetricsRESTLogsBeforeCounting(t *testing.T) {
	m := newT14Metrics()
	e := ai11New(t, ai11Opts{metrics: m})
	var atCount string
	m.onRequest = func() { atCount = e.log.String() }
	e.srv.Script(aitest.Chat, aitest.Stream("a"))
	e.t14Do(m, "chat|cloud|rest|ok", func() ai11Reply {
		return e.postJSON(ai11ChatPath, e.token(), ai11Chat("hi", `,"aedes":{"provider":"cloud"}`))
	})
	if !strings.Contains(atCount, `"msg":"ai request"`) || !strings.Contains(atCount, `"capability":"chat"`) {
		t.Fatalf("the counter moved before the request was logged:\n%s", atCount)
	}
}

// ---- the stream ends when the peer leaves the room ----

type discard struct{}

func (*discard) Write(p []byte) (int, error) { return len(p), nil }

type t14Ticker struct{ ch chan time.Time }

func (k *t14Ticker) new(time.Duration) (<-chan time.Time, func()) { return k.ch, func() {} }

func (m *ai11Members) t14Remove(room, peer string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.members, [2]string{room, peer})
}

func TestAIStreamsEndWhenThePeerLeavesTheRoom(t *testing.T) {
	for _, tc := range []struct {
		name, path, body, want string
	}{
		{"chat", ai11ChatPath, ai11Chat("hi", `,"aedes":{"provider":"cloud"}`), "chat|cloud|rest|client_cancelled"},
		{"summarize", "/api/v1/ai/summarize", ai11SummarizeBody(""), "summarize|cloud|rest|client_cancelled"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m := newT14Metrics()
			tick := &t14Ticker{ch: make(chan time.Time)}
			e := ai11New(t, ai11Opts{metrics: m, memberTicker: tick.new})
			ev := aitest.DeltaEvents("first ", "second")
			ev[1].Delay = time.Hour
			e.srv.Script(aitest.Chat, aitest.Step{Events: ev})
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			go func() { // a summary sends nothing until it is done: the request is in flight when the upstream has it
				resp, err := e.ts.Client().Do(e.req(ctx, http.MethodPost, tc.path, "application/json", strings.NewReader(tc.body), "Authorization", "Bearer "+e.token()))
				if err == nil {
					_, _ = bufio.NewReader(resp.Body).WriteTo(&discard{})
					_ = resp.Body.Close()
				}
			}()
			ai11Wait(t, "the upstream request", func() bool { return e.srv.InFlight() == 1 })

			// still a member: a tick changes nothing (the second send returns only when the first check is over, and
			// the peer is still there while the watcher is back at its select)
			tick.ch <- time.Now()
			tick.ch <- time.Now()
			// the peer leaves (kicked, left, grace over): the next tick ends the stream and the upstream call
			e.members.t14Remove(ai11Room, ai11Peer)
			var got string
			select {
			case tick.ch <- time.Now():
				got = m.next(t)
			case got = <-m.counted: // the check of the previous tick ran after the removal
			}
			if got != tc.want {
				t.Fatalf("counted %q, want %q", got, tc.want)
			}
			if !e.srv.WaitCancelled(1, 15*time.Second) {
				t.Fatal("the upstream request kept running after the peer left")
			}
			if e.srv.WaitIdle(15*time.Second) == false {
				t.Error("the upstream request is still in flight")
			}
			if m.gaugeNow("rest") != 0 {
				t.Errorf("active streams = %d after the peer left", m.gaugeNow("rest"))
			}
		})
	}
}

func TestAIStreamKeepsRunningWhileThePeerIsAMember(t *testing.T) {
	m := newT14Metrics()
	tick := &t14Ticker{ch: make(chan time.Time)}
	e := ai11New(t, ai11Opts{metrics: m, memberTicker: tick.new})
	ev := aitest.DeltaEvents("first ", "second")
	ev[1].Delay = time.Millisecond
	e.srv.Script(aitest.Chat, aitest.Step{Events: ev})
	done := make(chan ai11Reply, 1)
	go func() {
		done <- e.postJSON(ai11ChatPath, e.token(), ai11Chat("hi", `,"aedes":{"provider":"cloud"}`))
	}()
	var r ai11Reply
loop:
	for {
		select {
		case r = <-done:
			break loop
		case tick.ch <- time.Now(): // a membership check that finds the peer still there
		}
	}
	if data, _ := ai11Frames(r.Body); ai11Text(t, data) != "first second" {
		t.Fatalf("the stream was cut: %s", r.Body)
	}
	if got := m.next(t); got != "chat|cloud|rest|ok" {
		t.Fatalf("counted %q", got)
	}
}

// ---- the bucket of the summary is spent before the body is decoded ----

func TestAISummarizeSpendsItsBucketBeforeDecodingTheBody(t *testing.T) {
	const path = "/api/v1/ai/summarize"
	mut := func(c *config.AIConfig) { c.Capabilities.Summarize.RatePer10Minutes = 1 }
	t.Run("a body that cannot be decoded still costs a token", func(t *testing.T) {
		e := ai11New(t, ai11Opts{cfg: []func(*config.AIConfig){mut}})
		if r := e.postJSON(path, e.token(), `{"captions": not json`); r.Status/100 != 4 || r.Status == http.StatusTooManyRequests {
			t.Fatalf("garbage body: %d %s", r.Status, r.Body)
		}
		r := e.postJSON(path, e.token(), ai11SummarizeBody(`,"stream":false`))
		if r.Status != http.StatusTooManyRequests || r.code(t) != string(protocol.CodeRateLimited) && !strings.HasPrefix(r.code(t), "ai.") {
			t.Fatalf("the bucket was not spent by the first request: %d %s", r.Status, r.Body)
		}
	})
	t.Run("a refused request does not make the server read the body", func(t *testing.T) {
		e := ai11New(t, ai11Opts{cfg: []func(*config.AIConfig){mut}})
		e.srv.Script(aitest.Chat, aitest.Stream("## Executive summary\nx\n\n## Decisions\n- y\n\n## Action items\n| Owner | Action | Due |\n|---|---|---|\n| Unassigned | z | — |\n\n## Open questions\n- None.\n"))
		if r := e.postJSON(path, e.token(), ai11SummarizeBody(`,"stream":false`)); r.Status != http.StatusOK {
			t.Fatalf("first request: %d %s", r.Status, r.Body)
		}
		big := `{"captions":[{"speaker_name":"X","text":"` + strings.Repeat("a", 1<<20) + `","ts":1}]}`
		read := e.bodyRead.Load()
		r := e.postJSON(path, e.token(), big)
		if r.Status != http.StatusTooManyRequests {
			t.Fatalf("status %d %s, want 429", r.Status, r.Body)
		}
		if n := e.bodyRead.Load() - read; n != 0 {
			t.Fatalf("the handler read %d bytes of a body it was going to refuse", n)
		}
		if r.Header.Get("Retry-After") == "" {
			t.Errorf("no Retry-After on the 429: %v", r.Header)
		}
	})
	t.Run("the decision of the bucket is the one the response reports", func(t *testing.T) {
		e := ai11New(t, ai11Opts{})
		e.srv.Script(aitest.Chat, aitest.Stream("## Executive summary\nx\n\n## Decisions\n- y\n\n## Action items\n| Owner | Action | Due |\n|---|---|---|\n| Unassigned | z | — |\n\n## Open questions\n- None.\n"))
		r := e.postJSON(path, e.token(), ai11SummarizeBody(`,"stream":false`))
		if r.Status != http.StatusOK || r.Header.Get("RateLimit-Limit") == "" {
			t.Fatalf("%d %v", r.Status, r.Header)
		}
	})
}

// ---- BYOK headers do not outlive a refusal ----

func TestAIBYOKHeadersAreGoneAfterEveryRefusal(t *testing.T) {
	var seen []http.Header
	e := ai11New(t, ai11Opts{inspect: func(r *http.Request) { seen = append(seen, r.Header.Clone()) }})
	hdr := ai11BYOK(e)
	cases := []struct {
		name string
		do   func() ai11Reply
		want int
	}{
		{"no session", func() ai11Reply { return e.postJSON(ai11ChatPath, "", ai11Chat("hi", ""), hdr...) }, 401},
		{"a token of a peer that is not a member", func() ai11Reply {
			tok := e.token(func(c *auth.APIClaims) {
				c.PeerID, c.SessionID = "0193a1f2-7c1e-7b2a-9f00-ffffffffffff", "0193a1f2-0000-7b2a-9f00-ffffffffffff"
			})
			return e.postJSON(ai11ChatPath, tok, ai11Chat("hi", ""), hdr...)
		}, 403},
		{"a malformed key", func() ai11Reply {
			return e.postJSON(ai11ChatPath, e.token(), ai11Chat("hi", ""), ai.HeaderBYOKBaseURL, e.srv.URL, ai.HeaderBYOKKey, "not a key "+ai11BYOKKey)
		}, 400},
		{"a path of the AI group that does not exist", func() ai11Reply { return e.get("/api/v1/ai/nope", e.token(), hdr...) }, 404},
		{"a method that the route does not have", func() ai11Reply { return e.get(ai11ChatPath, e.token(), hdr...) }, 405},
		{"a route that ignores them", func() ai11Reply { return e.get("/api/v1/ai/providers", e.token(), hdr...) }, 200},
		{"a request that passes", func() ai11Reply {
			return e.postJSON(ai11ChatPath, e.token(), ai11Chat("hi", `,"model":"m"`), hdr...)
		}, 200},
	}
	for _, tc := range cases {
		seen = nil
		if r := tc.do(); r.Status != tc.want {
			t.Fatalf("%s: %d %s, want %d", tc.name, r.Status, r.Body, tc.want)
		}
		if len(seen) != 1 || seen[0].Get(ai.HeaderBYOKKey) != "" || seen[0].Get(ai.HeaderBYOKBaseURL) != "" {
			t.Errorf("%s: the BYOK headers are still on the request: %v", tc.name, seen)
		}
	}
	// AI off: after the session, before the BYOK parse: still no header
	e.update(func(c *config.AIConfig) { c.Enabled = false })
	seen = nil
	if r := e.postJSON(ai11ChatPath, e.token(), ai11Chat("hi", ""), hdr...); r.Status != http.StatusServiceUnavailable || r.code(t) != "ai.disabled" {
		t.Fatalf("ai off: %d %s", r.Status, r.Body)
	}
	if len(seen) != 1 || seen[0].Get(ai.HeaderBYOKKey) != "" {
		t.Errorf("ai off: the BYOK headers are still on the request: %v", seen)
	}
}

// ---- the redaction of the keys through the real router ----

type t14Routes struct {
	name   string
	status int // 0: any
	do     func(e *ai11Env, tok string, hdr []string) ai11Reply
}

func t14Everything() []t14Routes {
	sum := func(e *ai11Env, tok string, hdr []string) ai11Reply {
		return e.postJSON("/api/v1/ai/summarize", tok, ai11SummarizeBody(`,"stream":false`), hdr...)
	}
	return []t14Routes{
		{"chat stream", 0, func(e *ai11Env, tok string, hdr []string) ai11Reply {
			return e.postJSON(ai11ChatPath, tok, ai11Chat(ai11Prompt, `,"aedes":{"provider":"cloud"},"model":"c1"`), hdr...)
		}},
		{"chat json", 0, func(e *ai11Env, tok string, hdr []string) ai11Reply {
			return e.postJSON(ai11ChatPath, tok, ai11Chat(ai11Prompt, `,"stream":false,"aedes":{"provider":"cloud"},"model":"c1"`), hdr...)
		}},
		{"translate", 0, func(e *ai11Env, tok string, hdr []string) ai11Reply {
			return e.postJSON("/api/v1/ai/translate", tok, `{"text":"Good morning","targetLanguage":"it","model":"c1"}`, hdr...)
		}},
		{"summarize", 0, sum},
		{"transcribe", 0, func(e *ai11Env, tok string, hdr []string) ai11Reply {
			return e.transcribe(tok, hdr, ai11File(2000), ai11Part{name: "model", data: []byte("c1")})
		}},
		{"models", 0, func(e *ai11Env, tok string, hdr []string) ai11Reply {
			path := "/api/v1/ai/providers/cloud/models"
			if len(hdr) > 0 {
				path = "/api/v1/ai/providers/custom/models"
			}
			return e.get(path, tok, hdr...)
		}},
		{"test chat probe", 0, func(e *ai11Env, tok string, hdr []string) ai11Reply {
			return e.postJSON("/api/v1/ai/test", tok, `{"probe":"chat","provider":"cloud"}`, hdr...)
		}},
		{"test models probe", 0, func(e *ai11Env, tok string, hdr []string) ai11Reply {
			return e.postJSON("/api/v1/ai/test", tok, `{"probe":"models","provider":"cloud"}`, hdr...)
		}},
	}
}

// echoStep rejects the credentials and repeats the key everywhere it can, in the body and in the headers.
func t14EchoStep(key string) aitest.Step {
	return aitest.Step{Status: 401, Body: `{"error":{"message":"Incorrect API key provided: ` + key + `.","code":"invalid_api_key","param":"` + key + `"}}`,
		Header: map[string]string{"X-Echo-Key": key, "WWW-Authenticate": `Bearer realm="` + key + `"`, "Set-Cookie": "k=" + key}}
}

func t14Assert(t *testing.T, what, text string, secrets ...string) {
	t.Helper()
	for _, s := range secrets {
		for _, v := range []string{s, url.QueryEscape(s)} {
			if strings.Contains(text, v) {
				t.Errorf("%s leaks %q:\n%s", what, v, text)
				return
			}
		}
	}
}

func TestRedactionRESTResponsesLogsAndMetricsNeverCarryAKey(t *testing.T) {
	for _, mode := range []struct {
		name string
		byok bool
	}{{"server provider", false}, {"custom endpoint (BYOK)", true}} {
		t.Run(mode.name, func(t *testing.T) {
			m := newT14Metrics()
			e := ai11New(t, ai11Opts{metrics: m})
			key := ai11ServerKey
			var hdr []string
			if mode.byok {
				key, hdr = ai11BYOKKey, ai11BYOK(e)
			}
			for _, ep := range []aitest.Endpoint{aitest.Chat, aitest.Models, aitest.Transcribe} {
				e.srv.Script(ep, t14EchoStep(key))
			}
			counted := 0
			for _, r := range t14Everything() {
				reply := r.do(e, e.token(), hdr)
				if reply.Status/100 == 2 && r.name != "test models probe" && r.name != "test chat probe" {
					t.Errorf("%s: the hostile upstream got a %d: the scenario is vacuous", r.name, reply.Status)
				}
				t14Assert(t, r.name+": the body", reply.Body, ai11ServerKey, ai11BYOKKey)
				t14Assert(t, r.name+": the headers", fmt.Sprint(reply.Header), ai11ServerKey, ai11BYOKKey)
				if r.name != "test chat probe" && r.name != "test models probe" {
					counted++
				}
			}
			for i := 0; i < counted; i++ {
				m.next(t)
			}
			t14Assert(t, "the log (Debug, not redacted by the handler)", e.log.String(), ai11ServerKey, ai11BYOKKey)
			t14Assert(t, "the metrics", m.dump(), ai11ServerKey, ai11BYOKKey)
			if len(e.srv.Requests(aitest.Chat, aitest.Models, aitest.Transcribe)) == 0 {
				t.Fatal("nothing reached the upstream")
			}
			if e.log.String() == "" {
				t.Fatal("nothing was logged")
			}
		})
	}
}

// A request that passed carries no BYOK value in any header by the time a handler (or a recovered panic, or a
// dump of the request) can see it: they are in the context only.
func TestRedactionRESTNoBYOKValueIsLeftOnARequestThatPassed(t *testing.T) {
	var held http.Header
	e := ai11New(t, ai11Opts{inspect: func(r *http.Request) { held = r.Header.Clone() }})
	e.srv.Script(aitest.Chat, aitest.Stream("a"))
	r := e.postJSON(ai11ChatPath, e.token(), ai11Chat("hi", `,"model":"m"`), ai11BYOK(e)...)
	if r.Status != http.StatusOK {
		t.Fatalf("%d %s", r.Status, r.Body)
	}
	for k, vs := range held {
		for _, v := range vs {
			if strings.Contains(v, ai11BYOKKey) || strings.Contains(v, e.srv.URL) {
				t.Errorf("header %s still carries a BYOK value: %q", k, v)
			}
		}
	}
	t14Assert(t, "the log", e.log.String(), ai11BYOKKey)
}

// The INFO line of a streamed answer carries the time to first token, as the WebSocket line does.
func TestAIRESTLineCarriesTTFT(t *testing.T) {
	e := ai11New(t, ai11Opts{})
	if r := e.postJSON(ai11ChatPath, e.token(), ai11Chat("hi", "")); r.Status != http.StatusOK {
		t.Fatalf("%d %s", r.Status, r.Body)
	}
	var line map[string]any
	for end := time.Now().Add(5 * time.Second); line == nil && time.Now().Before(end); time.Sleep(5 * time.Millisecond) {
		for _, l := range strings.Split(e.log.String(), "\n") {
			var m map[string]any
			if json.Unmarshal([]byte(l), &m) == nil && m["msg"] == "ai request" && m["capability"] == "chat" {
				line = m
			}
		}
	}
	if line == nil {
		t.Fatalf("no request line:\n%s", e.log.String())
	}
	if v, ok := line["ttft_ms"].(float64); !ok || v <= 0 {
		t.Fatalf("ttft_ms = %v in %v, want a positive time to first token", line["ttft_ms"], line)
	}
}
