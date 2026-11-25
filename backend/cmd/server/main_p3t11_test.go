package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/ai"
	"github.com/E2BRAdvisory/aedes/backend/internal/ai/aitest"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// P3-T11 wiring: the REST endpoints /api/v1/ai/* are mounted by newApp on the AI stack (P3-T12), behind the room
// session of the app. The joins are real (room.JoinCmd on the process's own manager: the apiToken is the one of
// the hub's room.joined, the role the live one), the provider is the fake of aitest. Names carry the t11rest prefix.

const (
	t11restKey     = "sk-t11rest-SERVERKEY-canary-5b8e1f03"
	t11restBYOKKey = "sk-t11rest-BYOKKEY-canary-9a47d2c6"
	t11restPrompt  = "t11rest-prompt-canary-budget-review"
)

// t11restAI is the ai: section of a server whose only provider is the fake at fakeURL, with BYOK allowed towards it.
func t11restAI(fakeURL string, otherPorts ...string) string {
	u, err := url.Parse(fakeURL)
	if err != nil {
		panic(err)
	}
	ports := strings.Join(append([]string{u.Port()}, otherPorts...), ", ")
	return fmt.Sprintf("ai:\n  enabled: true\n  default_provider: fake\n"+
		"  byok:\n    enabled: true\n    allow_http: true\n    deny_private_networks: false\n    allowed_ports: [%s]\n"+
		"  capabilities:\n    chat:\n      enabled: true\n    summarize:\n      enabled: true\n      presenter_only: true\n      provider: fake\n"+
		"    translate:\n      enabled: true\n      provider: fake\n    transcribe:\n      enabled: true\n      provider: fake\n      model: whisper-1\n"+
		"  providers:\n    - id: fake\n      name: Fake Model\n      base_url: %s\n      api_key: %s\n      default_model: m1\n      models: [m1, m2, whisper-1]\n"+
		"      capabilities: [chat, translate, summarize, transcribe, models]\n", ports, fakeURL, t11restKey)
}

type t11restEnv struct {
	*testServer
	srv *aitest.Server
	m   room.RoomManager
	a   *app
}

func t11restStart(t *testing.T, otherPorts ...string) *t11restEnv {
	t.Helper()
	srv := aitest.New(t, aitest.WithReply("A reply from the model."))
	ts, m, a := startT12(t, t11restAI(srv.URL, otherPorts...), hooks{})
	return &t11restEnv{testServer: ts, srv: srv, m: m, a: a}
}

func t11restBearer(tok string) []string { return []string{"Authorization", "Bearer " + tok} }

const t11restSummarize = `{"captions":[{"speaker_name":"Zed","text":"We agreed to ship on Friday.","ts":1794825600000}],"language":"en","stream":false}`

const t11restDoc = "## Executive summary\nWe agreed.\n\n## Decisions\n- Ship.\n\n## Action items\n| Owner | Action | Due |\n|---|---|---|\n| Unassigned | Ship | — |\n\n## Open questions\n- None.\n"

func TestMainWiringAIEndpoints(t *testing.T) {
	e := t11restStart(t)
	if e.a.roomSession == nil {
		t.Fatal("the app has no room session")
	}
	host, guest := t27Join(t, e.m, "rest-room", nil), t27Join(t, e.m, "rest-room", nil)
	if host.token == "" || guest.token == "" {
		t.Fatal("room.joined carries no apiToken")
	}

	// The gate: only a member of a room, with the apiToken of its room.joined.
	if resp, body := e.get("/api/v1/ai/providers"); resp.StatusCode != http.StatusUnauthorized || t27Code(t, body) != "auth.unauthorized" {
		t.Fatalf("no token: %d %s", resp.StatusCode, body)
	}
	resp, body := e.get("/api/v1/ai/providers", t11restBearer(host.token)...)
	if resp.StatusCode != http.StatusOK || !strings.Contains(body, `"id":"fake"`) || !strings.Contains(body, `"has_server_key":true`) {
		t.Fatalf("providers: %d %s", resp.StatusCode, body)
	}
	for _, bad := range []string{t11restKey, e.srv.URL, "127.0.0.1"} {
		if strings.Contains(body, bad) {
			t.Fatalf("the provider list carries %q: %s", bad, body)
		}
	}

	// Chat: the streamed answer of the provider, relayed.
	e.srv.Script(aitest.Chat, aitest.Stream("Hello ", "from ", "REST"))
	resp, body = e.do(http.MethodPost, "/api/v1/ai/chat/completions", `{"messages":[{"role":"user","content":"`+t11restPrompt+`"}]}`, t11restBearer(host.token)...)
	if resp.StatusCode != http.StatusOK || !strings.HasPrefix(resp.Header.Get("Content-Type"), "text/event-stream") || !strings.Contains(body, "data: [DONE]") ||
		!strings.Contains(body, `"content":"Hello "`) {
		t.Fatalf("chat: %d %v %s", resp.StatusCode, resp.Header, body)
	}
	if reqs := e.srv.Requests(aitest.Chat); len(reqs) != 1 || reqs[0].Header.Get("Authorization") != "Bearer "+t11restKey {
		t.Fatalf("upstream chat requests = %+v", reqs)
	}

	// The role is the hub's, read from the live member: the host summarizes, the guest does not.
	e.srv.Script(aitest.Chat, aitest.Stream(t11restDoc))
	if resp, body = e.do(http.MethodPost, "/api/v1/ai/summarize", t11restSummarize, t11restBearer(host.token)...); resp.StatusCode != http.StatusOK ||
		!strings.Contains(body, `"markdown":"## Executive summary`) {
		t.Fatalf("summarize as the host: %d %s", resp.StatusCode, body)
	}
	if resp, body = e.do(http.MethodPost, "/api/v1/ai/summarize", t11restSummarize, t11restBearer(guest.token)...); resp.StatusCode != http.StatusForbidden ||
		t27Code(t, body) != "ai.role_not_allowed" {
		t.Fatalf("summarize as a guest: %d %s", resp.StatusCode, body)
	}

	// Translate and the connection tester go through the same services and limiter.
	e.srv.Script(aitest.Chat, aitest.OK())
	if resp, body = e.do(http.MethodPost, "/api/v1/ai/translate", `{"text":"Good morning","targetLanguage":"it"}`, t11restBearer(guest.token)...); resp.StatusCode != http.StatusOK ||
		!strings.Contains(body, `"targetLanguage":"it"`) {
		t.Fatalf("translate: %d %s", resp.StatusCode, body)
	}
	if resp, body = e.do(http.MethodPost, "/api/v1/ai/test", `{"probe":"models"}`, t11restBearer(guest.token)...); resp.StatusCode != http.StatusOK ||
		!strings.Contains(body, `"ok":true`) {
		t.Fatalf("test: %d %s", resp.StatusCode, body)
	}

	// The access of a peer ends with its membership, token or not.
	t27Leave(t, e.m, "rest-room", guest)
	if resp, body = e.get("/api/v1/ai/providers", t11restBearer(guest.token)...); resp.StatusCode != http.StatusForbidden || t27Code(t, body) != "room.not_joined" {
		t.Fatalf("token of a peer that left: %d %s", resp.StatusCode, body)
	}

	// The prompt and the keys are in no log line.
	for _, bad := range []string{t11restKey, t11restPrompt, "Good morning", "ship on Friday"} {
		if strings.Contains(e.log.String(), bad) {
			t.Fatalf("the log carries %q:\n%s", bad, e.log.String())
		}
	}
}

// A custom endpoint (BYOK) through the whole stack: the headers are consumed by the AI gate, the services share the
// BYOK front of the app, the user's key goes upstream for this request and is in no answer and no log line.
func TestMainWiringAIEndpointsBYOK(t *testing.T) {
	mine := aitest.New(t, aitest.WithModels("mine-1"), aitest.WithReply("From the user's endpoint."))
	mineURL, _ := url.Parse(mine.URL)
	e := t11restStart(t, mineURL.Port())
	mem := t27Join(t, e.m, "rest-byok", nil)
	hdr := append(t11restBearer(mem.token), ai.HeaderBYOKBaseURL, mine.URL, ai.HeaderBYOKKey, t11restBYOKKey)

	resp, body := e.do(http.MethodGet, "/api/v1/ai/providers/custom/models", "", hdr...)
	if resp.StatusCode != http.StatusOK || !strings.Contains(body, `"id":"mine-1"`) || !strings.Contains(body, `"provider":"custom"`) {
		t.Fatalf("custom models: %d %s", resp.StatusCode, body)
	}
	mine.Script(aitest.Chat, aitest.Stream("custom ", "reply"))
	resp, body = e.do(http.MethodPost, "/api/v1/ai/chat/completions", `{"model":"mine-1","messages":[{"role":"user","content":"`+t11restPrompt+`"}],"stream":false}`, hdr...)
	if resp.StatusCode != http.StatusOK || !strings.Contains(body, `"content":"custom reply"`) {
		t.Fatalf("custom chat: %d %s", resp.StatusCode, body)
	}
	mine.Script(aitest.Chat, aitest.OK())
	resp, body = e.do(http.MethodPost, "/api/v1/ai/translate", `{"text":"hello","targetLanguage":"it","model":"mine-1"}`, hdr...)
	if resp.StatusCode != http.StatusOK || !strings.Contains(body, `"provider":"custom"`) {
		t.Fatalf("custom translate: %d %s", resp.StatusCode, body)
	}
	// the summary and the transcription take the custom endpoint too (their services share the BYOK front)
	mine.Script(aitest.Chat, aitest.Stream(t11restDoc))
	resp, body = e.do(http.MethodPost, "/api/v1/ai/summarize", `{"captions":[{"speaker_name":"Zed","text":"We agreed to ship on Friday.","ts":1794825600000}],"model":"mine-1","stream":false}`, hdr...)
	if resp.StatusCode != http.StatusOK || !strings.Contains(body, `"markdown":"## Executive summary`) || !strings.Contains(body, `"provider":"custom"`) {
		t.Fatalf("custom summarize: %d %s", resp.StatusCode, body)
	}
	audio := "--b\r\nContent-Disposition: form-data; name=\"file\"; filename=\"s.webm\"\r\nContent-Type: audio/webm\r\n\r\n\x1a\x45\xdf\xa3" + strings.Repeat("x", 100) +
		"\r\n--b\r\nContent-Disposition: form-data; name=\"model\"\r\n\r\nmy-whisper\r\n--b--\r\n"
	resp, body = e.do(http.MethodPost, "/api/v1/ai/transcribe", audio, append(slices.Clone(hdr), "Content-Type", "multipart/form-data; boundary=b")...)
	if resp.StatusCode != http.StatusOK || !strings.Contains(body, `"text"`) {
		t.Fatalf("custom transcribe: %d %s", resp.StatusCode, body)
	}
	if n := len(mine.Requests(aitest.Transcribe)); n != 1 {
		t.Fatalf("the user's endpoint was asked %d transcriptions", n)
	}
	for _, r := range slices.Concat(mine.Requests(aitest.Models), mine.Requests(aitest.Chat), mine.Requests(aitest.Transcribe)) {
		if r.Header.Get("Authorization") != "Bearer "+t11restBYOKKey {
			t.Fatalf("the user's endpoint saw Authorization %q", r.Header.Get("Authorization"))
		}
	}
	// (the server provider's /models is called once by the start-up probe: only its completions are ours to count)
	if n := e.srv.Count(aitest.Chat); n != 0 {
		t.Fatalf("the server provider was asked %d completions by custom-endpoint requests", n)
	}
	// An address the policy refuses never reaches the network, and neither the key nor the address is echoed.
	bad := append(t11restBearer(mem.token), ai.HeaderBYOKBaseURL, "ftp://example.invalid/v1", ai.HeaderBYOKKey, t11restBYOKKey)
	if resp, body = e.do(http.MethodPost, "/api/v1/ai/test", `{}`, bad...); resp.StatusCode != http.StatusBadRequest || t27Code(t, body) != "ai.byok_url_rejected" ||
		strings.Contains(body, "example.invalid") || strings.Contains(body, t11restBYOKKey) {
		t.Fatalf("refused address: %d %s", resp.StatusCode, body)
	}
	// Not in the access log (the BYOK headers) nor anywhere else.
	for _, leak := range []string{t11restBYOKKey, t11restPrompt, "example.invalid"} {
		if strings.Contains(e.log.String(), leak) {
			t.Fatalf("the log carries %q:\n%s", leak, e.log.String())
		}
	}
}

// Audio goes through the stack too: multipart, one segment, the transcript of the provider.
func TestMainWiringAIEndpointsTranscribe(t *testing.T) {
	e := t11restStart(t)
	mem := t27Join(t, e.m, "rest-audio", nil)
	e.srv.Script(aitest.Transcribe, aitest.Step{Body: `{"text":"Hello everyone","language":"en","duration":1.5,"segments":[]}`})
	body := "--b\r\nContent-Disposition: form-data; name=\"file\"; filename=\"s.webm\"\r\nContent-Type: audio/webm\r\n\r\n\x1a\x45\xdf\xa3" +
		strings.Repeat("x", 100) + "\r\n--b--\r\n"
	resp, out := e.do(http.MethodPost, "/api/v1/ai/transcribe", body, append(t11restBearer(mem.token), "Content-Type", "multipart/form-data; boundary=b")...)
	if resp.StatusCode != http.StatusOK || !strings.Contains(out, `"text":"Hello everyone"`) {
		t.Fatalf("transcribe: %d %s", resp.StatusCode, out)
	}
	if strings.Contains(e.log.String(), "Hello everyone") {
		t.Fatalf("the log carries the transcript:\n%s", e.log.String())
	}
}

// AI off: the routes exist and answer 503 ai.disabled to a member, 401 to anyone else.
func TestMainWiringAIEndpointsDisabled(t *testing.T) {
	ts, m, _ := startT12(t, "", hooks{})
	mem := t27Join(t, m, "rest-off", nil)
	resp, body := ts.get("/api/v1/ai/providers", t11restBearer(mem.token)...)
	if resp.StatusCode != http.StatusServiceUnavailable || t27Code(t, body) != "ai.disabled" {
		t.Fatalf("member: %d %s", resp.StatusCode, body)
	}
	if resp, body = ts.get("/api/v1/ai/providers"); resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("anyone else: %d %s", resp.StatusCode, body)
	}
}

// The class of the read-only routes is the app's: ratelimit.http.api, per address, applied to /providers and the
// models only. The other routes are limited by the AI limiter, not by it.
func TestMainWiringAIEndpointsReadLimit(t *testing.T) {
	srv := aitest.New(t)
	ts, m, _ := startT12(t, t11restAI(srv.URL)+"ratelimit:\n  http:\n    api: {max: 1, window: 1m, burst: 1}\n", hooks{})
	mem := t27Join(t, m, "rest-limit", nil)
	if resp, body := ts.get("/api/v1/ai/providers", t11restBearer(mem.token)...); resp.StatusCode != http.StatusOK {
		t.Fatalf("first request: %d %s", resp.StatusCode, body)
	}
	resp, body := ts.get("/api/v1/ai/providers", t11restBearer(mem.token)...)
	if resp.StatusCode != http.StatusTooManyRequests || t27Code(t, body) != "rate.limited" || resp.Header.Get("Retry-After") == "" || resp.Header.Get("RateLimit-Limit") != "1" {
		t.Fatalf("second request: %d %v %s, want the 429 of the class", resp.StatusCode, resp.Header, body)
	}
	if resp, body = ts.get("/api/v1/ai/providers/fake/models", t11restBearer(mem.token)...); resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("models share the class: %d %s", resp.StatusCode, body)
	}
	if resp, body = ts.do(http.MethodPost, "/api/v1/ai/translate", `{"text":"hi","targetLanguage":"it","sourceLanguage":"it"}`, t11restBearer(mem.token)...); resp.StatusCode != http.StatusOK {
		t.Fatalf("translate is not under the class: %d %s", resp.StatusCode, body)
	}
}

// The audio of a refused request is not read: the REST transcription is built without the limiter and the handler
// spends the per-peer bucket before the body, so the second request of a peer at 1/min is a 429.
func TestMainWiringAIEndpointsTranscribeRate(t *testing.T) {
	srv := aitest.New(t, aitest.WithTranscript("hello"))
	yaml := strings.Replace(t11restAI(srv.URL), "model: whisper-1\n", "model: whisper-1\n      rate_per_minute: 1\n", 1)
	ts, m, a := startT12(t, yaml, hooks{})
	mem := t27Join(t, m, "rest-rate", nil)
	if a.ai.transcribeREST == nil || a.ai.transcribeREST == a.ai.transcribe {
		t.Fatal("the REST transcription must be its own, without the limiter")
	}
	body := "--b\r\nContent-Disposition: form-data; name=\"file\"; filename=\"s.webm\"\r\nContent-Type: audio/webm\r\n\r\n\x1a\x45\xdf\xa3" + strings.Repeat("x", 100) + "\r\n--b--\r\n"
	hdr := append(t11restBearer(mem.token), "Content-Type", "multipart/form-data; boundary=b")
	if resp, out := ts.do(http.MethodPost, "/api/v1/ai/transcribe", body, hdr...); resp.StatusCode != http.StatusOK {
		t.Fatalf("first: %d %s", resp.StatusCode, out)
	}
	resp, out := ts.do(http.MethodPost, "/api/v1/ai/transcribe", body, hdr...)
	if resp.StatusCode != http.StatusTooManyRequests || t27Code(t, out) != "rate.limited" || resp.Header.Get("Retry-After") == "" {
		t.Fatalf("second: %d %v %s", resp.StatusCode, resp.Header, out)
	}
	if n := srv.Count(aitest.Transcribe); n != 1 {
		t.Fatalf("the upstream was asked %d transcriptions, want 1 (the bucket is charged once per request)", n)
	}
}

// A client that sends the headers and trickles the body is cut on every AI route, also when a gate refuses the
// request before its body is read: the deadline is armed before the gates and is what bounds the discard of the
// rest of the body. (The global deadline skips /api/v1/ai.) The deadline is shortened through hooks.BodyReadTimeout;
// the test only waits for the answer, with a limit far above it that a regression exceeds.
func TestMainWiringAIBodyDeadline(t *testing.T) {
	srv := aitest.New(t)
	ts, m, _ := startT12(t, t11restAI(srv.URL), hooks{BodyReadTimeout: 300 * time.Millisecond})
	mem := t27Join(t, m, "rest-slow", nil)
	multipartStart := "--b\r\nContent-Disposition: form-data; name=\"evil\"\r\n\r\nxx"
	cases := []struct {
		name   string
		path   string
		header string // extra request headers, one per line, each ending in \r\n
		body   string // what is sent of the body, the rest never comes
		status int
	}{
		{"no token, JSON", "/api/v1/ai/chat/completions", "Content-Type: application/json\r\nContent-Length: 1000\r\n", "{\"mes", 401},
		{"no token, multipart, chunked", "/api/v1/ai/transcribe", "Content-Type: multipart/form-data; boundary=b\r\nTransfer-Encoding: chunked\r\n", "5\r\nhello\r\n", 401},
		{"no token, summarize", "/api/v1/ai/summarize", "Content-Type: application/json\r\nContent-Length: 100000\r\n", "{\"cap", 401},
		{"token, wrong content type", "/api/v1/ai/translate", "Authorization: Bearer " + mem.token + "\r\nContent-Type: text/plain\r\nContent-Length: 1000\r\n", "partial", 400},
		{"token, forbidden multipart field", "/api/v1/ai/transcribe", "Authorization: Bearer " + mem.token + "\r\nContent-Type: multipart/form-data; boundary=b\r\nContent-Length: 100000\r\n", multipartStart, 400},
	}
	// The success path too: a body that is complete as far as the handler can tell, but longer in its headers than
	// what is sent (Content-Length 1000 bytes more, or a chunked body without its terminator). The deadline must
	// not be lifted before the EOF: otherwise the answer waits for the rest of the body without limit.
	auth := "Authorization: Bearer " + mem.token + "\r\n"
	audio := "--b\r\nContent-Disposition: form-data; name=\"file\"; filename=\"s.webm\"\r\nContent-Type: audio/webm\r\n\r\n\x1a\x45\xdf\xa3" + strings.Repeat("x", 100) + "\r\n--b--\r\n"
	for _, r := range []struct{ name, path, ctype, body string }{
		{"chat", "/api/v1/ai/chat/completions", "application/json", `{"messages":[{"role":"user","content":"hi"}]}`},
		{"test", "/api/v1/ai/test", "application/json", `{"probe":"models"}`},
		{"translate", "/api/v1/ai/translate", "application/json", `{"text":"hi","targetLanguage":"it","sourceLanguage":"it"}`},
		{"summarize", "/api/v1/ai/summarize", "application/json", `{"captions":[{"speaker_name":"a","text":"b","ts":1}],"stream":false}`},
		{"transcribe", "/api/v1/ai/transcribe", "multipart/form-data; boundary=b", audio},
	} {
		cases = append(cases, struct {
			name   string
			path   string
			header string
			body   string
			status int
		}{"token, complete " + r.name + " body, declared tail never sent", r.path,
			auth + "Content-Type: " + r.ctype + "\r\nContent-Length: " + strconv.Itoa(len(r.body)+1000) + "\r\n", r.body, 400})
	}
	cases = append(cases, struct {
		name   string
		path   string
		header string
		body   string
		status int
	}{"token, chunked JSON without its terminator", "/api/v1/ai/chat/completions",
		auth + "Content-Type: application/json\r\nTransfer-Encoding: chunked\r\n",
		fmt.Sprintf("%x\r\n%s\r\n", len(`{"messages":[{"role":"user","content":"hi"}]}`), `{"messages":[{"role":"user","content":"hi"}]}`), 400})
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			conn, err := net.Dial("tcp", ts.addr.String())
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = conn.Close() }()
			if _, err := fmt.Fprintf(conn, "POST %s HTTP/1.1\r\nHost: x\r\n%s\r\n%s", c.path, c.header, c.body); err != nil {
				t.Fatal(err)
			}
			_ = conn.SetReadDeadline(time.Now().Add(20 * time.Second))
			br := bufio.NewReader(conn)
			resp, err := http.ReadResponse(br, nil)
			if err != nil {
				t.Fatalf("no answer to a request whose body never arrives: %v", err)
			}
			_, _ = io.Copy(io.Discard, resp.Body)
			_ = resp.Body.Close()
			if resp.StatusCode != c.status {
				t.Errorf("status %d, want %d", resp.StatusCode, c.status)
			}
			if !resp.Close {
				t.Error("the connection must be closed after the deadline cut the body")
			}
			if _, err := br.ReadByte(); err == nil {
				t.Error("the connection is still open")
			}
		})
	}
}

// The REST and the WebSocket transcriptions share the one cap of transcriptions in flight towards the upstream: with
// all the slots held by the WebSocket path, a REST upload is refused with server.busy (and works once they are free).
func TestMainWiringAITranscribeSlotsAreShared(t *testing.T) {
	srv := aitest.New(t, aitest.WithTranscript("hello"))
	ts, m, a := startT12(t, t11restAI(srv.URL), hooks{})
	mem := t27Join(t, m, "rest-slots", nil)
	srv.Script(aitest.Transcribe, aitest.Hang(), aitest.Hang(), aitest.Hang(), aitest.Hang(), aitest.OK()) // four hang, then it answers
	audio := base64.StdEncoding.EncodeToString(append([]byte{0x1a, 0x45, 0xdf, 0xa3}, bytes.Repeat([]byte("x"), 100)...))
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var wg sync.WaitGroup
	for i := range ai.DefaultTranscribeConcurrency {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, _ = a.ai.backend.Transcribe(ctx, "rest-slots", fmt.Sprintf("ws-peer-%d", i), protocol.TranscribeRequest{Audio: audio, MimeType: "audio/webm", DurationMs: 100})
		}()
	}
	deadline := time.Now().Add(15 * time.Second)
	for srv.InFlight() < ai.DefaultTranscribeConcurrency {
		if time.Now().After(deadline) {
			t.Fatalf("only %d WebSocket transcriptions reached the upstream", srv.InFlight())
		}
		time.Sleep(time.Millisecond)
	}
	body := "--b\r\nContent-Disposition: form-data; name=\"file\"; filename=\"s.webm\"\r\nContent-Type: audio/webm\r\n\r\n\x1a\x45\xdf\xa3" + strings.Repeat("x", 100) + "\r\n--b--\r\n"
	hdr := append(t11restBearer(mem.token), "Content-Type", "multipart/form-data; boundary=b")
	resp, out := ts.do(http.MethodPost, "/api/v1/ai/transcribe", body, hdr...)
	if resp.StatusCode != http.StatusServiceUnavailable || t27Code(t, out) != "server.busy" {
		t.Fatalf("REST upload with every slot held by the WebSocket path: %d %s, want 503 server.busy", resp.StatusCode, out)
	}
	cancel()
	wg.Wait()
	srv.WaitIdle(15 * time.Second)
	deadline = time.Now().Add(15 * time.Second)
	for {
		if resp, out = ts.do(http.MethodPost, "/api/v1/ai/transcribe", body, hdr...); resp.StatusCode == http.StatusOK {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("the slots were not released: %d %s", resp.StatusCode, out)
		}
		time.Sleep(time.Millisecond)
	}
}
