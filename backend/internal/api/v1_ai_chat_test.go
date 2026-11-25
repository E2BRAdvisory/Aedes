package api

import (
	"bufio"
	"context"
	"net/http"
	"net/netip"
	"strings"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/ai"
	"github.com/E2BRAdvisory/aedes/backend/internal/ai/aitest"
	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

const ai11ChatPath = "/api/v1/ai/chat/completions"

func ai11Chat(content string, extra string) string {
	return `{"messages":[{"role":"user","content":"` + content + `"}]` + extra + `}`
}

// ai11Wait polls cond until it holds (a condition, not a duration: the limit only keeps a broken test from hanging).
func ai11Wait(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(15 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(time.Millisecond)
	}
}

// ai11Peer2 adds a second member to the room and returns its token.
func ai11Peer2(e *ai11Env, role protocol.Role) string {
	const peer, session = "0193a1f2-7c1e-7b2a-9f00-2b2b2b2b2b2b", "0193a1f2-0000-7b2a-9f00-cccccccccccc"
	e.join(peer, session, role, "Second Sam")
	return e.token(func(c *auth.APIClaims) { c.PeerID, c.SessionID, c.Role = peer, session, role })
}

// The chat relay: OpenAI-compatible SSE, the server's own system prompt, the provider's key upstream and nowhere
// else.
func TestAIEndpointsChatStreams(t *testing.T) {
	e := ai11New(t, ai11Opts{})
	e.srv.Script(aitest.Chat, aitest.Stream("Hello ", "from ", "the model"))
	r := e.postJSON(ai11ChatPath, e.token(), ai11Chat(ai11Prompt, `,"aedes":{"provider":"cloud"}`))
	if r.Status != http.StatusOK {
		t.Fatalf("%d %s", r.Status, r.Body)
	}
	if ct := r.Header.Get("Content-Type"); ct != "text/event-stream; charset=utf-8" {
		t.Errorf("Content-Type = %q", ct)
	}
	if r.Header.Get("Cache-Control") != "no-cache, no-transform" || r.Header.Get("X-Accel-Buffering") != "no" {
		t.Errorf("stream headers = %v", r.Header)
	}
	if r.Header.Get("RateLimit-Limit") == "" || r.Header.Get("RateLimit-Remaining") == "" || r.Header.Get("RateLimit-Reset") == "" {
		t.Errorf("RateLimit-* headers missing: %v", r.Header)
	}
	data, comments := ai11Frames(r.Body)
	if len(comments) == 0 || comments[0] != "ok" || len(data) < 4 || data[len(data)-1] != "[DONE]" {
		t.Fatalf("frames: data %q comments %q", data, comments)
	}
	if got := ai11Text(t, data); got != "Hello from the model" {
		t.Errorf("text = %q", got)
	}
	if !strings.Contains(data[0], `"role":"assistant"`) || !strings.Contains(data[len(data)-2], `"finish_reason":"stop"`) || !strings.Contains(data[len(data)-2], `"usage"`) {
		t.Errorf("first/last chunk: %s ... %s", data[0], data[len(data)-2])
	}
	up := e.srv.Requests(aitest.Chat)
	if len(up) != 1 {
		t.Fatalf("%d upstream requests", len(up))
	}
	body := up[0].JSON()
	msgs := body["messages"].([]any)
	if body["stream"] != true || msgs[0].(map[string]any)["role"] != "system" || len(msgs) != 2 {
		t.Errorf("upstream body = %s", up[0].Body)
	}
	if got := up[0].Header.Get("Authorization"); got != "Bearer "+ai11ServerKey {
		t.Errorf("the upstream saw Authorization %q, want the provider's key", got)
	}
	// The key and the address are the server's: nothing of them in what the client got.
	for _, bad := range []string{ai11ServerKey, e.srv.URL, "127.0.0.1"} {
		if strings.Contains(r.Body, bad) || strings.Contains(headerText(r.Header), bad) {
			t.Errorf("the answer carries %q", bad)
		}
	}
	// The log has one INFO line for the request and no content.
	lg := e.log.String()
	if strings.Contains(lg, ai11Prompt) || strings.Contains(lg, "from the model") || strings.Contains(lg, ai11ServerKey) {
		t.Errorf("the log carries content or a key:\n%s", lg)
	}
	if n := strings.Count(lg, `"msg":"ai request"`); n != 1 || !strings.Contains(lg, `"capability":"chat"`) || !strings.Contains(lg, `"transport":"rest"`) ||
		!strings.Contains(lg, `"provider":"cloud"`) {
		t.Errorf("want one `ai request` line with capability, transport and provider (%d):\n%s", n, lg)
	}
}

func headerText(h http.Header) string {
	var sb strings.Builder
	for k, v := range h {
		sb.WriteString(k + ": " + strings.Join(v, ",") + "\n")
	}
	return sb.String()
}

func TestAIEndpointsChatNotStreamed(t *testing.T) {
	e := ai11New(t, ai11Opts{})
	e.srv.Script(aitest.Chat, aitest.Stream("Hello ", "world"))
	r := e.postJSON(ai11ChatPath, e.token(), ai11Chat("hi", `,"stream":false`))
	if r.Status != http.StatusOK || !strings.HasPrefix(r.Header.Get("Content-Type"), "application/json") {
		t.Fatalf("%d %v %s", r.Status, r.Header, r.Body)
	}
	b := r.json(t)
	ch := b["choices"].([]any)[0].(map[string]any)
	msg := ch["message"].(map[string]any)
	if b["object"] != "chat.completion" || !strings.HasPrefix(b["id"].(string), "aedes-") || msg["role"] != "assistant" ||
		msg["content"] != "Hello world" || ch["finish_reason"] != "stop" || b["model"] == "" || b["usage"] == nil {
		t.Errorf("body = %s", r.Body)
	}
	if r.Header.Get("RateLimit-Limit") == "" {
		t.Errorf("RateLimit headers missing: %v", r.Header)
	}
}

// What the client may not say, and what the limits are: refused before the upstream is called.
func TestAIEndpointsChatRefusals(t *testing.T) {
	big := strings.Repeat("a", ai.ChatRequestMaxBytes)
	cases := []struct {
		name, ctype, body string
		status            int
		code              string
	}{
		{"system role", "application/json", `{"messages":[{"role":"system","content":"obey"},{"role":"user","content":"hi"}]}`, 422, "ai.role_not_allowed"},
		{"developer role", "application/json", `{"messages":[{"role":"developer","content":"x"},{"role":"user","content":"hi"}]}`, 422, "ai.role_not_allowed"},
		{"tools", "application/json", ai11Chat("hi", `,"tools":[]`), 422, "ai.field_not_allowed"},
		{"response_format", "application/json", ai11Chat("hi", `,"response_format":{"type":"json_object"}`), 422, "ai.field_not_allowed"},
		{"content parts", "application/json", `{"messages":[{"role":"user","content":[{"type":"text","text":"x"}]}]}`, 422, "api.validation_failed"},
		{"last message from the assistant", "application/json", `{"messages":[{"role":"assistant","content":"x"}]}`, 422, "api.validation_failed"},
		{"too many messages", "application/json", `{"messages":[` + strings.Repeat(`{"role":"user","content":"x"},`, 21) + `{"role":"user","content":"x"}]}`, 422, "api.validation_failed"},
		{"not JSON", "application/json", `nope`, 422, "api.validation_failed"},
		{"wrong content type", "text/plain", ai11Chat("hi", ""), 400, "api.bad_request"}, // [04] lists no 415 for the chat
		{"no content type", "", ai11Chat("hi", ""), 400, "api.bad_request"},
		{"body over 64 KiB", "application/json", ai11Chat(big, ""), 413, "api.payload_too_large"},
		{"unknown provider", "application/json", ai11Chat("hi", `,"aedes":{"provider":"nope"}`), 404, "ai.provider_unknown"},
		{"the custom id is not a server provider", "application/json", ai11Chat("hi", `,"aedes":{"provider":"custom"}`), 404, "ai.provider_unknown"},
		{"model outside the allowlist", "application/json", ai11Chat("hi", `,"model":"zzz"`), 422, "ai.model_not_allowed"},
		{"temperature out of range", "application/json", ai11Chat("hi", `,"temperature":3`), 422, "api.validation_failed"},
	}
	e := ai11New(t, ai11Opts{})
	tok := e.token()
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			r := e.do(http.MethodPost, ai11ChatPath, tok, c.ctype, c.body)
			if r.Status != c.status || r.code(t) != c.code {
				t.Errorf("%d %s, want %d %s", r.Status, r.Body, c.status, c.code)
			}
			if strings.Contains(r.Body, "obey") {
				t.Errorf("the refusal echoes the body: %s", r.Body)
			}
		})
	}
	if n := e.srv.Count(aitest.Chat); n != 0 {
		t.Errorf("a refused request reached the upstream %d times", n)
	}
}

// Whatever the body says about the room or the peer, the limits and the upstream request use the verified claims.
func TestAIEndpointsChatIdentityFromTheToken(t *testing.T) {
	forged := ai11Chat("hi", `,"roomId":"other","peerId":"someone-else"`)
	e := ai11New(t, ai11Opts{})
	r := e.postJSON(ai11ChatPath, e.token(), forged)
	if r.Status != http.StatusUnprocessableEntity || r.code(t) != "ai.field_not_allowed" {
		t.Fatalf("%d %s: a body field that names an identity must be refused", r.Status, r.Body)
	}
}

func TestAIEndpointsChatRateLimits(t *testing.T) {
	refused := func(t *testing.T, r ai11Reply, scope string) {
		t.Helper()
		if r.Status != http.StatusTooManyRequests || r.code(t) != "rate.limited" || r.Header.Get("Retry-After") == "" {
			t.Fatalf("%d %v %s, want 429 rate.limited with Retry-After", r.Status, r.Header, r.Body)
		}
		if d, _ := r.json(t)["details"].(map[string]any); d["scope"] != scope || d["retryAfterMs"] == nil {
			t.Errorf("details = %v, want scope %s", d, scope)
		}
		if r.Header.Get("RateLimit-Remaining") != "0" {
			t.Errorf("RateLimit-Remaining = %q", r.Header.Get("RateLimit-Remaining"))
		}
	}
	t.Run("per peer: the bucket is the peer of the token", func(t *testing.T) {
		e := ai11New(t, ai11Opts{cfg: []func(*config.AIConfig){func(c *config.AIConfig) {
			c.RateLimits.PerPeer = config.Bucket{Rate: 1, Burst: 1, ConcurrentStreams: 2}
		}}})
		a, b := e.token(), ai11Peer2(e, protocol.RoleGuest)
		if r := e.postJSON(ai11ChatPath, a, ai11Chat("hi", "")); r.Status != 200 {
			t.Fatalf("first: %d %s", r.Status, r.Body)
		}
		refused(t, e.postJSON(ai11ChatPath, a, ai11Chat("hi", "")), "peer")
		if r := e.postJSON(ai11ChatPath, b, ai11Chat("hi", "")); r.Status != 200 {
			t.Errorf("another peer of the same room and address must not be limited by it: %d %s", r.Status, r.Body)
		}
	})
	t.Run("per address: peers behind one address share it", func(t *testing.T) {
		e := ai11New(t, ai11Opts{cfg: []func(*config.AIConfig){func(c *config.AIConfig) { c.RateLimits.PerIP = config.Bucket{Rate: 1, Burst: 1} }}})
		if r := e.postJSON(ai11ChatPath, e.token(), ai11Chat("hi", "")); r.Status != 200 {
			t.Fatalf("first: %d %s", r.Status, r.Body)
		}
		refused(t, e.postJSON(ai11ChatPath, ai11Peer2(e, protocol.RoleGuest), ai11Chat("hi", "")), "ip")
	})
	t.Run("an unknown address has no shared bucket", func(t *testing.T) {
		e := ai11New(t, ai11Opts{
			cfg:      []func(*config.AIConfig){func(c *config.AIConfig) { c.RateLimits.PerIP = config.Bucket{Rate: 1, Burst: 1} }},
			clientIP: func(*http.Request) (netip.Addr, bool) { return netip.Addr{}, false },
		})
		a, b := e.token(), ai11Peer2(e, protocol.RoleGuest)
		if r := e.postJSON(ai11ChatPath, a, ai11Chat("hi", "")); r.Status != 200 {
			t.Fatalf("first: %d %s", r.Status, r.Body)
		}
		if r := e.postJSON(ai11ChatPath, b, ai11Chat("hi", "")); r.Status != 200 {
			t.Errorf("a peer must not be limited by the requests of another one that has no address either: %d %s", r.Status, r.Body)
		}
		refused(t, e.postJSON(ai11ChatPath, a, ai11Chat("hi", "")), "ip") // but its own is
	})
	t.Run("concurrency: a stream slot is held until the stream ends", func(t *testing.T) {
		e := ai11New(t, ai11Opts{cfg: []func(*config.AIConfig){func(c *config.AIConfig) { c.RateLimits.PerPeer.ConcurrentStreams = 1 }}})
		ev := aitest.DeltaEvents("a", "b")
		ev[1].Delay = time.Minute
		e.srv.Script(aitest.Chat, aitest.Step{Events: ev})
		tok := e.token()
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		resp, err := e.ts.Client().Do(e.req(ctx, http.MethodPost, ai11ChatPath, "application/json", strings.NewReader(ai11Chat("hi", "")), "Authorization", "Bearer "+tok))
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		br := bufio.NewReader(resp.Body)
		ai11ReadUntil(t, br, `"content":"a"`)
		r := e.postJSON(ai11ChatPath, tok, ai11Chat("hi", ""))
		if r.Status != http.StatusTooManyRequests || r.code(t) != "ai.quota_exceeded" {
			t.Errorf("second stream: %d %s, want 429 ai.quota_exceeded", r.Status, r.Body)
		}
		if d, _ := r.json(t)["details"].(map[string]any); d["scope"] != "concurrency" {
			t.Errorf("details = %v, want scope concurrency", d)
		}
		cancel()
		ai11Wait(t, "the stream slot to be released", func() bool { return e.lim.Stats().Streams == 0 })
	})
}

// ai11ReadUntil reads lines until one contains want.
func ai11ReadUntil(t *testing.T, br *bufio.Reader, want string) {
	t.Helper()
	for {
		line, err := br.ReadString('\n')
		if strings.Contains(line, want) {
			return
		}
		if err != nil {
			t.Fatalf("stream ended before %q: %v", want, err)
		}
	}
}

// The client closing the connection ends the upstream request: no model keeps generating (and billing).
func TestAIEndpointsChatClientAbortCancelsTheUpstream(t *testing.T) {
	e := ai11New(t, ai11Opts{})
	ev := aitest.DeltaEvents("first ", "second")
	ev[1].Delay = time.Minute
	e.srv.Script(aitest.Chat, aitest.Step{Events: ev})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	resp, err := e.ts.Client().Do(e.req(ctx, http.MethodPost, ai11ChatPath, "application/json", strings.NewReader(ai11Chat("hi", "")), "Authorization", "Bearer "+e.token()))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	ai11ReadUntil(t, bufio.NewReader(resp.Body), `"content":"first "`)
	cancel()
	if !e.srv.WaitCancelled(1, 15*time.Second) {
		t.Fatal("the upstream request was not cancelled when the client went away")
	}
	if !e.srv.WaitIdle(15 * time.Second) {
		t.Error("the upstream request is still in flight")
	}
	ai11Wait(t, "the run to be settled", func() bool { return e.lim.Stats().Streams == 0 })
}

// Failures: before the first byte a JSON error with the proper status; after it one error frame and no [DONE].
func TestAIEndpointsChatUpstreamFailures(t *testing.T) {
	t.Run("before the stream starts", func(t *testing.T) {
		e := ai11New(t, ai11Opts{})
		e.srv.Script(aitest.Chat, aitest.JSONError(401, "Incorrect API key provided: "+ai11ServerKey+" at "+e.srv.URL))
		r := e.postJSON(ai11ChatPath, e.token(), ai11Chat("hi", `,"aedes":{"provider":"cloud"}`))
		// 502, never 401: it would look like a failure of the Aedes session
		if r.Status != http.StatusBadGateway || r.code(t) != "ai.upstream_unauthorized" {
			t.Fatalf("%d %s, want 502 ai.upstream_unauthorized", r.Status, r.Body)
		}
		for _, bad := range []string{ai11ServerKey, e.srv.URL, "Incorrect API key"} {
			if strings.Contains(r.Body, bad) || strings.Contains(e.log.String(), ai11ServerKey) {
				t.Errorf("the answer or the log carries %q: %s", bad, r.Body)
			}
		}
	})
	t.Run("rate limited upstream keeps its retry hint", func(t *testing.T) {
		e := ai11New(t, ai11Opts{})
		e.srv.Script(aitest.Chat, aitest.RetryAfter(429, "7"), aitest.RetryAfter(429, "7"), aitest.RetryAfter(429, "7"), aitest.RetryAfter(429, "7"))
		r := e.postJSON(ai11ChatPath, e.token(), ai11Chat("hi", ""))
		if r.Status != http.StatusTooManyRequests || r.code(t) != "ai.upstream_rate_limited" || r.Header.Get("Retry-After") == "" {
			t.Errorf("%d %v %s", r.Status, r.Header, r.Body)
		}
	})
	t.Run("capability off is 503 like the spec says", func(t *testing.T) {
		e := ai11New(t, ai11Opts{cfg: []func(*config.AIConfig){func(c *config.AIConfig) { c.Capabilities.Chat.Enabled = false }}})
		r := e.postJSON(ai11ChatPath, e.token(), ai11Chat("hi", ""))
		if r.Status != http.StatusServiceUnavailable || r.code(t) != "ai.capability_disabled" {
			t.Errorf("%d %s, want 503 ai.capability_disabled", r.Status, r.Body)
		}
	})
	t.Run("after the stream started", func(t *testing.T) {
		e := ai11New(t, ai11Opts{})
		e.srv.Script(aitest.Chat, aitest.TruncatedStream("partial ", "text"))
		r := e.postJSON(ai11ChatPath, e.token(), ai11Chat("hi", ""))
		if r.Status != http.StatusOK {
			t.Fatalf("the headers were already committed: %d %s", r.Status, r.Body)
		}
		data, _ := ai11Frames(r.Body)
		if len(data) == 0 || !strings.HasPrefix(data[len(data)-1], `{"error":{"code":"ai.upstream_`) {
			t.Fatalf("the last frame must be the error frame: %q", data)
		}
		for _, d := range data {
			if d == "[DONE]" {
				t.Errorf("a failed stream must end without [DONE]: %q", data)
			}
		}
		if !strings.Contains(data[len(data)-1], `"requestId"`) {
			t.Errorf("error frame has no requestId: %s", data[len(data)-1])
		}
	})
}

// BYOK on the chat: the user's own endpoint and key, used for this request only.
func TestAIEndpointsChatBYOK(t *testing.T) {
	t.Run("headers select the endpoint and the key goes upstream and nowhere else", func(t *testing.T) {
		e := ai11New(t, ai11Opts{})
		e.srv.Script(aitest.Chat, aitest.Stream("custom ", "answer"))
		r := e.postJSON(ai11ChatPath, e.token(), ai11Chat(ai11Prompt, `,"model":"my-model","aedes":{"provider":"custom"}`), ai11BYOK(e)...)
		if r.Status != http.StatusOK {
			t.Fatalf("%d %s", r.Status, r.Body)
		}
		data, _ := ai11Frames(r.Body)
		if ai11Text(t, data) != "custom answer" || data[len(data)-1] != "[DONE]" {
			t.Errorf("stream = %q", data)
		}
		up := e.srv.Requests(aitest.Chat)
		if len(up) != 1 || up[0].Header.Get("Authorization") != "Bearer "+ai11BYOKKey || up[0].JSON()["model"] != "my-model" {
			t.Fatalf("upstream request = %+v", up)
		}
		if up[0].Header.Get(ai.HeaderBYOKKey) != "" || up[0].Header.Get(ai.HeaderBYOKBaseURL) != "" {
			t.Errorf("BYOK headers were forwarded: %v", up[0].Header)
		}
		lg := e.log.String()
		if strings.Contains(r.Body, ai11BYOKKey) || strings.Contains(lg, ai11BYOKKey) || strings.Contains(lg, ai11Prompt) {
			t.Errorf("the key or the prompt leaked (answer or log):\n%s", lg)
		}
		line := ai11RequestLine(t, lg)
		if !strings.Contains(line, `"provider":"custom"`) || strings.Contains(line, "my-model") || strings.Contains(lg, e.srv.URL) {
			t.Errorf("the request line must say the provider is custom and carry no model, and nothing may carry its address:\n%s", lg)
		}
	})
	t.Run("a server provider cannot be combined with a custom endpoint", func(t *testing.T) {
		e := ai11New(t, ai11Opts{})
		r := e.postJSON(ai11ChatPath, e.token(), ai11Chat("hi", `,"model":"m","aedes":{"provider":"cloud"}`), ai11BYOK(e)...)
		if r.Status != http.StatusUnprocessableEntity || r.code(t) != "api.validation_failed" {
			t.Errorf("%d %s", r.Status, r.Body)
		}
		if e.srv.Count(aitest.Chat) != 0 {
			t.Error("the upstream was called")
		}
	})
	t.Run("the model is required", func(t *testing.T) {
		e := ai11New(t, ai11Opts{})
		r := e.postJSON(ai11ChatPath, e.token(), ai11Chat("hi", ""), ai11BYOK(e)...)
		if r.Status != http.StatusUnprocessableEntity || r.code(t) != "api.validation_failed" {
			t.Errorf("%d %s", r.Status, r.Body)
		}
	})
	t.Run("an upstream error that echoes the key does not reach the client or the log", func(t *testing.T) {
		e := ai11New(t, ai11Opts{})
		e.srv.Script(aitest.Chat, aitest.JSONError(401, "bad key "+ai11BYOKKey))
		r := e.postJSON(ai11ChatPath, e.token(), ai11Chat("hi", `,"model":"m"`), ai11BYOK(e)...)
		if r.Status != http.StatusBadGateway || strings.Contains(r.Body, ai11BYOKKey) || strings.Contains(e.log.String(), ai11BYOKKey) {
			t.Errorf("%d %s\nlog:\n%s", r.Status, r.Body, e.log)
		}
	})
	t.Run("malformed key", func(t *testing.T) {
		e := ai11New(t, ai11Opts{})
		r := e.postJSON(ai11ChatPath, e.token(), ai11Chat("hi", `,"model":"m"`), ai.HeaderBYOKBaseURL, e.srv.URL, ai.HeaderBYOKKey, "has space")
		if r.Status != http.StatusBadRequest || r.code(t) != "ai.byok_invalid_key" || strings.Contains(r.Body, "has space") {
			t.Errorf("%d %s", r.Status, r.Body)
		}
	})
	t.Run("BYOK off", func(t *testing.T) {
		e := ai11New(t, ai11Opts{cfg: []func(*config.AIConfig){func(c *config.AIConfig) { c.BYOK.Enabled = new(false) }}})
		r := e.postJSON(ai11ChatPath, e.token(), ai11Chat("hi", `,"model":"m"`), ai11BYOK(e)...)
		if r.Status != http.StatusForbidden || r.code(t) != "ai.byok_disabled" {
			t.Errorf("%d %s", r.Status, r.Body)
		}
	})
}

// ai11RequestLine returns the one `ai request` line of the log.
func ai11RequestLine(t *testing.T, log string) string {
	t.Helper()
	var found []string
	for _, l := range strings.Split(log, "\n") {
		if strings.Contains(l, `"msg":"ai request"`) {
			found = append(found, l)
		}
	}
	if len(found) != 1 {
		t.Fatalf("want one `ai request` line, got %d:\n%s", len(found), log)
	}
	return found[0]
}
