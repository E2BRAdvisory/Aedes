package main

import (
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/ai"
	"github.com/E2BRAdvisory/aedes/backend/internal/ai/aitest"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room/roomtest"
)

// P3-T14 wiring: the five metrics of [03] 3.11 reach /metrics from the REST handlers, the broadcast runner and the
// socket backend, and no key reaches the responses, the frames, the log, the access log or /metrics. The real
// server, the joins of the process's own manager, the fake of aitest as the provider. Names carry the t14 prefix.

func t14Scrape(t *testing.T, ts *testServer) string {
	t.Helper()
	resp, body := ts.get("/metrics", "Authorization", "Bearer "+ts.token)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("/metrics: %d", resp.StatusCode)
	}
	return body
}

// t14Series is the value line of a series: name{labels} value, with the labels in the order Prometheus writes them.
func t14Has(body, series string) bool {
	for _, l := range strings.Split(body, "\n") {
		if strings.HasPrefix(l, series+" ") {
			return true
		}
	}
	return false
}

func t14Value(body, series string) string {
	for _, l := range strings.Split(body, "\n") {
		if rest, ok := strings.CutPrefix(l, series+" "); ok {
			return rest
		}
	}
	return ""
}

func TestMainWiringAIMetrics(t *testing.T) {
	e := t11restStart(t)
	host := t27Join(t, e.m, "metrics-room", nil)
	chat := func(extra string, hdr ...string) (reply, string) {
		return e.do(http.MethodPost, "/api/v1/ai/chat/completions", `{"messages":[{"role":"user","content":"`+t11restPrompt+`"}]`+extra+`}`, append(t11restBearer(host.token), hdr...)...)
	}

	// REST: a streamed answer of the server provider, one of a custom endpoint, one refused, one for an unknown provider
	e.srv.Script(aitest.Chat, aitest.Stream("Hello ", "REST"))
	if resp, body := chat(`,"aedes":{"provider":"fake"}`); resp.StatusCode != http.StatusOK {
		t.Fatalf("chat: %d %s", resp.StatusCode, body)
	}
	e.srv.Script(aitest.Chat, aitest.Stream("byok"))
	if resp, body := chat(`,"model":"any"`, ai.HeaderBYOKBaseURL, e.srv.URL, ai.HeaderBYOKKey, t11restBYOKKey); resp.StatusCode != http.StatusOK {
		t.Fatalf("byok chat: %d %s", resp.StatusCode, body)
	}
	if resp, _ := chat(`,"tools":[]`); resp.StatusCode != http.StatusUnprocessableEntity {
		t.Fatalf("forbidden field: %d", resp.StatusCode)
	}
	if resp, _ := e.get("/api/v1/ai/providers/client-chose-this/models", t11restBearer(host.token)...); resp.StatusCode == http.StatusOK {
		t.Fatal("unknown provider listed")
	}

	// WebSocket: a broadcast answer and a translation
	e.srv.Script(aitest.Chat, aitest.Stream("Hello ", "room"))
	if _, rep := t12Ask(t, e.m, "metrics-room", host, protocol.AIRequest{Prompt: "What can you do?"}); rep.Err != nil {
		t.Fatalf("ai.request: %+v", rep.Err)
	}
	t12Frames(t, host.conn.(*roomtest.FakeConn), "ai.done")
	e.srv.Script(aitest.Chat, aitest.OK())
	if _, err := e.a.ai.backend.Translate(context.Background(), "metrics-room", string(host.pid), protocol.TranslateRequest{Text: "Good morning", TargetLanguage: "it"}); err != nil {
		t.Fatalf("translate: %v", err)
	}

	body := t14Scrape(t, e.testServer)
	for series, want := range map[string]string{
		`aedes_ai_requests_total{capability="chat",outcome="ok",provider="fake",transport="rest"}`:          "1",
		`aedes_ai_requests_total{capability="chat",outcome="ok",provider="byok",transport="rest"}`:          "1",
		`aedes_ai_requests_total{capability="chat",outcome="rejected",provider="fake",transport="rest"}`:    "1",
		`aedes_ai_requests_total{capability="models",outcome="rejected",provider="other",transport="rest"}`: "1",
		`aedes_ai_requests_total{capability="chat",outcome="ok",provider="fake",transport="ws"}`:            "1",
		`aedes_ai_requests_total{capability="translate",outcome="ok",provider="fake",transport="ws"}`:       "1",
		`aedes_ai_active_streams{transport="rest"}`:                                                         "0",
		`aedes_ai_active_streams{transport="ws"}`:                                                           "0",
		`aedes_ai_request_duration_seconds_count{capability="chat",provider="fake"}`:                        "2",
		`aedes_ai_time_to_first_token_seconds_count{capability="chat",provider="fake"}`:                     "2",
	} {
		if got := t14Value(body, series); got != want {
			t.Errorf("%s = %q, want %s", series, got, want)
		}
	}
	// the fake reports 7 prompt tokens per answer: three on fake (rest chat, ws broadcast, ws translate), one on byok
	if got := t14Value(body, `aedes_ai_tokens_total{kind="prompt",provider="fake"}`); got != "21" {
		t.Errorf("prompt tokens of fake = %q, want 21", got)
	}
	if got := t14Value(body, `aedes_ai_tokens_total{kind="prompt",provider="byok"}`); got != "7" {
		t.Errorf("prompt tokens of byok = %q, want 7", got)
	}
	// nothing the client chose is a label
	for _, bad := range []string{"client-chose-this", "any", t11restPrompt, "metrics-room", string(host.pid), t11restKey, t11restBYOKKey} {
		if strings.Contains(body, bad) {
			t.Errorf("/metrics carries %q", bad)
		}
	}
	for _, name := range []string{"aedes_ai_requests_total", "aedes_ai_request_duration_seconds", "aedes_ai_time_to_first_token_seconds", "aedes_ai_tokens_total", "aedes_ai_active_streams"} {
		if !strings.Contains(body, "# TYPE "+name+" ") {
			t.Errorf("metric %s is not exposed", name)
		}
	}
	// the sizes of the rate-limit tables and the providers are connected too
	if !t14Has(body, `aedes_ai_ratelimit_buckets`) {
		t.Error("aedes_ai_ratelimit_buckets is missing")
	}
	if got := t14Value(body, `aedes_ai_ratelimit_buckets`); got == "0" || got == "" {
		t.Errorf("the rate-limit table size is not connected to the limiter: %q", got)
	}
}

// The filtered transcriptions are counted (the hook of the transcription services).
func TestMainWiringAIFilteredTranscriptionsAreCounted(t *testing.T) {
	e := t11restStart(t)
	host := t27Join(t, e.m, "filter-room", nil)
	e.srv.Script(aitest.Transcribe, aitest.Step{Body: `{"text":"Thanks for watching!","language":"en"}`})
	_, err := e.a.ai.backend.Transcribe(context.Background(), "filter-room", string(host.pid), protocol.TranscribeRequest{
		Audio: t14WAVBase64(), MimeType: "audio/wav", DurationMs: 1000,
	})
	if err != nil {
		t.Fatal(err)
	}
	body := t14Scrape(t, e.testServer)
	if got := t14Value(body, `aedes_ai_transcriptions_filtered_total{rule="phrase"}`); got != "1" {
		t.Errorf("filtered{phrase} = %q, want 1\n%s", got, body)
	}
	if got := t14Value(body, `aedes_ai_requests_total{capability="transcribe",outcome="ok",provider="fake",transport="ws"}`); got != "1" {
		t.Errorf("transcribe requests = %q, want 1", got)
	}
}

// Every surface at once, against an upstream that rejects both keys and repeats them everywhere.
func TestRedactionWiringNoKeyOnAnySurface(t *testing.T) {
	e := t11restStart(t)
	host := t27Join(t, e.m, "red-room", nil)
	guest := t27Join(t, e.m, "red-room", nil)
	hc, gc := host.conn.(*roomtest.FakeConn), guest.conn.(*roomtest.FakeConn)
	echo := func(key string) aitest.Step {
		return aitest.Step{Status: 401, Body: `{"error":{"message":"Incorrect API key provided: ` + key + `.","code":"invalid_api_key"}}`,
			Header: map[string]string{"X-Echo-Key": key, "WWW-Authenticate": `Bearer realm="` + key + `"`}}
	}
	secrets := []string{t11restKey, t11restBYOKKey}
	var all strings.Builder

	// REST, server provider and custom endpoint
	for _, byok := range []bool{false, true} {
		key := t11restKey
		var hdr []string
		extra := `,"aedes":{"provider":"fake"}`
		if byok {
			key, hdr, extra = t11restBYOKKey, []string{ai.HeaderBYOKBaseURL, e.srv.URL, ai.HeaderBYOKKey, t11restBYOKKey}, `,"model":"m"`
		}
		e.srv.Script(aitest.Chat, echo(key))
		e.srv.Script(aitest.Models, echo(key))
		for _, call := range []struct{ path, body string }{
			{"/api/v1/ai/chat/completions", `{"messages":[{"role":"user","content":"hi"}]` + extra + `}`},
			{"/api/v1/ai/chat/completions", `{"messages":[{"role":"user","content":"hi"}],"stream":false` + extra + `}`},
			{"/api/v1/ai/translate", `{"text":"Good morning","targetLanguage":"it"` + strings.Replace(extra, `"aedes":{"provider":"fake"}`, `"provider":"fake"`, 1) + `}`},
			{"/api/v1/ai/test", `{"probe":"chat","provider":"fake"}`},
		} {
			resp, body := e.do(http.MethodPost, call.path, call.body, append(t11restBearer(host.token), hdr...)...)
			fmt.Fprintf(&all, "%s %d %v %s\n", call.path, resp.StatusCode, resp.Header, body)
		}
	}
	// the broadcast: the frames of every member
	e.srv.Script(aitest.Chat, echo(t11restKey))
	if _, rep := t12Ask(t, e.m, "red-room", host, protocol.AIRequest{Prompt: "What can you do?"}); rep.Err == nil {
		t12Frames(t, hc, "ai.error")
	}
	for _, c := range []*roomtest.FakeConn{hc, gc} {
		for _, f := range c.Frames() {
			all.Write(f.Bytes)
			all.WriteByte('\n')
		}
	}
	// the socket backend
	e.srv.Script(aitest.Chat, echo(t11restKey))
	_, err := e.a.ai.backend.Translate(context.Background(), "red-room", string(host.pid), protocol.TranslateRequest{Text: "Good morning", TargetLanguage: "it"})
	if err == nil {
		t.Fatal("the hostile upstream was believed")
	}
	b, _ := json.Marshal(err)
	fmt.Fprintf(&all, "%v %s\n", err, b)

	// what the server printed (through its own redacting handler: the access log included), and /metrics
	all.WriteString(e.log.String())
	all.WriteString(t14Scrape(t, e.testServer))
	for _, s := range secrets {
		if strings.Contains(all.String(), s) {
			t.Fatalf("the key %q reached a response, a frame, the log or /metrics", s)
		}
	}
	if !strings.Contains(e.log.String(), "ai request") {
		t.Fatal("nothing about the AI requests was logged: the check of the log proves nothing")
	}
	if !strings.Contains(all.String(), "ai.upstream_unauthorized") {
		t.Fatal("the hostile upstream was not reached")
	}
}

// t14WAVBase64 is a tiny, valid WAV segment (8 kHz, mono, 8 bit, a tenth of a second) in base64.
func t14WAVBase64() string {
	const rate, n = 8000, 800
	b := make([]byte, 44+n)
	copy(b, "RIFF")
	binary.LittleEndian.PutUint32(b[4:], uint32(36+n))
	copy(b[8:], "WAVEfmt ")
	binary.LittleEndian.PutUint32(b[16:], 16)
	binary.LittleEndian.PutUint16(b[20:], 1)
	binary.LittleEndian.PutUint16(b[22:], 1)
	binary.LittleEndian.PutUint32(b[24:], rate)
	binary.LittleEndian.PutUint32(b[28:], rate)
	binary.LittleEndian.PutUint16(b[32:], 1)
	binary.LittleEndian.PutUint16(b[34:], 8)
	copy(b[36:], "data")
	binary.LittleEndian.PutUint32(b[40:], n)
	return base64.StdEncoding.EncodeToString(b)
}
