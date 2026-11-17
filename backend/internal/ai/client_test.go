package ai

import (
	"context"
	"errors"
	"fmt"
	"html"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/ai/aitest"
	"github.com/E2BRAdvisory/aedes/backend/internal/buildinfo"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

func fptr(v float64) *float64 { return &v }

func TestClientChatBody(t *testing.T) {
	allowed := []string{"model", "messages", "stream", "stream_options", "max_tokens", "max_completion_tokens",
		"temperature", "top_p", "stop", "seed", "presence_penalty", "frequency_penalty", "reasoning_effort"}
	seed := int64(42)
	tests := []struct {
		name    string
		cfg     func(*ClientConfig)
		req     func(*ChatRequest)
		want    map[string]any // keys that must be present with these values
		absent  []string
		wantNum map[string]float64
	}{
		{
			name:    "defaults from the provider",
			cfg:     func(c *ClientConfig) { c.MaxTokens = 800; c.Temperature = fptr(0.3); c.TopP = fptr(0.9) },
			want:    map[string]any{"model": "fake-model", "stream": false},
			wantNum: map[string]float64{"max_tokens": 800, "temperature": 0.3, "top_p": 0.9},
			absent:  []string{"max_completion_tokens", "stream_options", "reasoning_effort", "tools", "tool_choice", "functions"},
		},
		{
			name:    "token_param max_completion_tokens",
			cfg:     func(c *ClientConfig) { c.MaxTokens = 500; c.TokenParam = "max_completion_tokens" },
			wantNum: map[string]float64{"max_completion_tokens": 500},
			absent:  []string{"max_tokens"},
		},
		{
			name:    "request max_tokens is clamped to the provider cap",
			cfg:     func(c *ClientConfig) { c.MaxTokens = 500 },
			req:     func(r *ChatRequest) { r.Params.MaxTokens = 4000 },
			wantNum: map[string]float64{"max_tokens": 500},
		},
		{
			name:    "request max_tokens below the cap is kept",
			cfg:     func(c *ClientConfig) { c.MaxTokens = 500 },
			req:     func(r *ChatRequest) { r.Params.MaxTokens = 120 },
			wantNum: map[string]float64{"max_tokens": 120},
		},
		{
			name:   "reasoning effort drops temperature and top_p",
			cfg:    func(c *ClientConfig) { c.Temperature = fptr(0.3); c.TopP = fptr(0.9) },
			req:    func(r *ChatRequest) { r.Params.ReasoningEffort = "high"; r.Params.Temperature = fptr(0.7) },
			want:   map[string]any{"reasoning_effort": "high"},
			absent: []string{"temperature", "top_p"},
		},
		{
			name:   "provider reasoning effort drops temperature too",
			cfg:    func(c *ClientConfig) { c.ReasoningEffort = "low"; c.Temperature = fptr(0.3) },
			want:   map[string]any{"reasoning_effort": "low"},
			absent: []string{"temperature"},
		},
		{
			name:    "reasoning effort none keeps temperature",
			req:     func(r *ChatRequest) { r.Params.ReasoningEffort = "none"; r.Params.Temperature = fptr(0.7) },
			want:    map[string]any{"reasoning_effort": "none"},
			wantNum: map[string]float64{"temperature": 0.7},
		},
		{
			name:    "request model and optional parameters",
			req:     func(r *ChatRequest) { r.Params.Model = "other"; r.Params.Seed = &seed; r.Params.Stop = []string{"END"} },
			want:    map[string]any{"model": "other"},
			wantNum: map[string]float64{"seed": 42},
		},
		{
			name: "stream adds stream_options",
			req:  func(r *ChatRequest) { r.Stream = true },
			want: map[string]any{"stream": true, "stream_options": map[string]any{"include_usage": true}},
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			srv := aitest.New(t)
			c, _, _ := t02aiNewClient(t, srv, tc.cfg)
			req := t02aiChatReq(false)
			if tc.req != nil {
				tc.req(&req)
			}
			resp, err := c.Chat(context.Background(), req)
			if err != nil {
				t.Fatal(err)
			}
			_ = resp.Close()
			got := srv.Requests(aitest.Chat)
			if len(got) != 1 {
				t.Fatalf("requests = %d", len(got))
			}
			body := got[0].JSON()
			for k := range body {
				if !slices.Contains(allowed, k) {
					t.Errorf("upstream body carries %q, which is not a forwarded field", k)
				}
			}
			for k, v := range tc.want {
				if fmt.Sprint(body[k]) != fmt.Sprint(v) {
					t.Errorf("body[%q] = %v, want %v", k, body[k], v)
				}
			}
			for k, v := range tc.wantNum {
				if f, _ := body[k].(float64); f != v {
					t.Errorf("body[%q] = %v, want %v", k, body[k], v)
				}
			}
			for _, k := range tc.absent {
				if _, ok := body[k]; ok {
					t.Errorf("body has %q, want it absent", k)
				}
			}
			if strings.Contains(string(got[0].Body), "tools") {
				t.Error("a tools field was sent upstream")
			}
		})
	}
}

func TestClientChatRejectsInvalidRequests(t *testing.T) {
	srv := aitest.New(t)
	c, _, _ := t02aiNewClient(t, srv, func(c *ClientConfig) { c.DefaultModel = "" })
	for name, mut := range map[string]func(*ChatRequest){
		"no messages":    func(r *ChatRequest) { r.Messages = nil },
		"tool role":      func(r *ChatRequest) { r.Messages[1].Role = "tool" },
		"function role":  func(r *ChatRequest) { r.Messages[1].Role = "function" },
		"empty role":     func(r *ChatRequest) { r.Messages[1].Role = "" },
		"no model":       func(r *ChatRequest) {},
		"too many stops": func(r *ChatRequest) { r.Params.Model = "m"; r.Params.Stop = []string{"1", "2", "3", "4", "5"} },
	} {
		t.Run(name, func(t *testing.T) {
			req := t02aiChatReq(false)
			mut(&req)
			_, err := c.Chat(context.Background(), req)
			if !errors.Is(err, ErrInvalidRequest) {
				t.Fatalf("err = %v, want ErrInvalidRequest", err)
			}
			if m := MapError(err); m.Code != protocol.CodeAPIValidationFailed || m.HTTPStatus != 400 {
				t.Fatalf("mapping = %+v", m)
			}
		})
	}
	if n := srv.Count(aitest.Chat); n != 0 {
		t.Fatalf("an invalid request reached the upstream (%d)", n)
	}
}

func TestClientHeaders(t *testing.T) {
	srv := aitest.New(t)
	c, _, _ := t02aiNewClient(t, srv)
	resp, err := c.Chat(context.Background(), t02aiChatReq(false))
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Close()
	h := srv.Requests(aitest.Chat)[0].Header
	checks := map[string]string{
		"Authorization": "Bearer " + t02aiKey,
		"X-Org-Token":   t02aiHeaderSecret,
		"User-Agent":    "Aedes/" + buildinfo.Version + " (+ai-gateway)",
		"X-Request-Id":  "req-123",
		"Content-Type":  "application/json",
		"Accept":        "application/json",
	}
	for k, want := range checks {
		if got := h.Get(k); got != want {
			t.Errorf("%s = %q, want %q", k, got, want)
		}
	}

	// No key: no Authorization header at all.
	srv2 := aitest.New(t)
	c2, _, _ := t02aiNewClient(t, srv2, func(c *ClientConfig) { c.APIKey = ""; c.ExtraHeaders = nil })
	if _, err := c2.Models(context.Background()); err != nil {
		t.Fatal(err)
	}
	h2 := srv2.Requests(aitest.Models)[0].Header
	if _, ok := h2["Authorization"]; ok {
		t.Error("Authorization sent without a key")
	}

	// A request id with odd characters is not forwarded.
	req := t02aiChatReq(false)
	req.Meta.RequestID = "bad id\r\nX-Evil: 1"
	if resp, err = c.Chat(context.Background(), req); err != nil {
		t.Fatal(err)
	}
	_ = resp.Close()
	last := srv.Requests(aitest.Chat)[1].Header
	if last.Get("X-Request-Id") != "" || last.Get("X-Evil") != "" {
		t.Errorf("unsafe request id was forwarded: %v", last)
	}
}

func TestClientBaseURLQueryIsKeptOnTheRequestAndOutOfLogs(t *testing.T) {
	srv := aitest.New(t)
	base := srv.URL + "?api-version=2024-02-01&api-key=" + t02aiKey
	c, _, logs := t02aiNewClient(t, srv, func(c *ClientConfig) { c.BaseURL = base })
	resp, err := c.Chat(context.Background(), t02aiChatReq(false))
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Close()
	if _, err := c.Models(context.Background()); err != nil {
		t.Fatal(err)
	}
	for _, r := range srv.Requests() {
		if r.RawQuery != "api-version=2024-02-01&api-key="+t02aiKey {
			t.Errorf("%s: upstream query = %q", r.Path, r.RawQuery)
		}
	}
	text := logs.String()
	if text == "" {
		t.Fatal("no log lines to check")
	}
	t02aiAssertNoCanary(t, "logs", text)
	if strings.Contains(text, "api-version") || strings.Contains(text, "?") {
		t.Errorf("the query reached the logs: %s", text)
	}
}

func TestClientNewClientRejectsBadBaseURLWithoutEchoingIt(t *testing.T) {
	for _, u := range []string{"", "not a url", "ftp://x.example/v1", "http://", "/relative", "https://user:" + t02aiKey + "@%zz"} {
		_, err := NewClient(ClientConfig{ID: "p", BaseURL: u})
		if err == nil {
			t.Errorf("%q accepted", u)
			continue
		}
		t02aiAssertNoCanary(t, "error", err.Error())
		if u != "" && strings.Contains(err.Error(), u) {
			t.Errorf("error echoes the URL: %v", err)
		}
	}
	if _, err := NewClient(ClientConfig{ID: "p", BaseURL: "https://x.example/v1", TokenParam: "max_whatever"}); err == nil {
		t.Error("unknown token_param accepted")
	}
}

func TestClientChatNonStream(t *testing.T) {
	srv := aitest.New(t, aitest.WithReply("Ciao a tutti"))
	c, _, _ := t02aiNewClient(t, srv)
	resp, err := c.Chat(context.Background(), t02aiChatReq(false))
	if err != nil {
		t.Fatal(err)
	}
	if resp.Stream || resp.Body != nil || resp.Text != "Ciao a tutti" || resp.FinishReason != "stop" || resp.Model != "fake-model" ||
		resp.Usage != (Usage{PromptTokens: 7, CompletionTokens: 5, TotalTokens: 12}) || resp.Attempts != 1 {
		t.Fatalf("response = %+v", resp)
	}
	if err := resp.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestClientChatStreamExposesTheRawBodyAndCloseCancelsUpstream(t *testing.T) {
	t02aiNoLeak(t)
	srv := aitest.New(t)
	// An endless-looking stream: one event now, then a long pause.
	srv.Script(aitest.Chat, aitest.Step{Events: []aitest.Event{
		{Data: `{"choices":[{"delta":{"content":"Hel"}}]}`},
		{Data: `{"choices":[{"delta":{"content":"lo"}}]}`, Delay: time.Minute},
	}})
	c, _, _ := t02aiNewClient(t, srv)
	resp, err := c.Chat(context.Background(), t02aiChatReq(true))
	if err != nil {
		t.Fatal(err)
	}
	if !resp.Stream || resp.Body == nil || resp.Header.Get("Content-Type") != "text/event-stream" {
		t.Fatalf("response = %+v", resp)
	}
	buf := make([]byte, 256)
	n, err := resp.Body.Read(buf)
	if err != nil || !strings.HasPrefix(string(buf[:n]), "data: {") {
		t.Fatalf("first read = %q, %v", buf[:n], err)
	}
	start := time.Now()
	if err := resp.Close(); err != nil {
		t.Fatal(err)
	}
	if !srv.WaitCancelled(1, time.Second) {
		t.Fatal("closing the body did not cancel the upstream request")
	}
	if d := time.Since(start); d > 500*time.Millisecond {
		t.Fatalf("cancellation took %v", d)
	}
	if err := resp.Close(); err != nil {
		t.Fatalf("second Close: %v", err)
	}
}

func TestClientChatStreamHonoursTheCallersContext(t *testing.T) {
	t02aiNoLeak(t)
	srv := aitest.New(t)
	srv.Script(aitest.Chat, aitest.Step{Events: []aitest.Event{
		{Data: `{"choices":[{"delta":{"content":"a"}}]}`},
		{Data: `{"choices":[{"delta":{"content":"b"}}]}`, Delay: time.Minute},
	}})
	c, _, _ := t02aiNewClient(t, srv)
	ctx, cancel := context.WithCancel(context.Background())
	resp, err := c.Chat(ctx, t02aiChatReq(true))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Close() }()
	buf := make([]byte, 256)
	if _, err := resp.Body.Read(buf); err != nil {
		t.Fatal(err)
	}
	cancel()
	_, err = io.ReadAll(resp.Body)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("read after cancel = %v, want context.Canceled", err)
	}
	if m := MapError(err); m.Code != protocol.CodeAICancelled || m.HTTPStatus != 0 {
		t.Fatalf("mapping = %+v", m)
	}
}

func TestClientStreamRejectsMarkupAndNon200(t *testing.T) {
	srv := aitest.New(t)
	c, _, _ := t02aiNewClient(t, srv)
	for name, st := range map[string]aitest.Step{
		"html with 200": {Status: 200, ContentType: "text/html", Body: "<html>captive portal</html>"},
		"204":           {Status: 204},
	} {
		t.Run(name, func(t *testing.T) {
			srv.Script(aitest.Chat, st)
			_, err := c.Chat(context.Background(), t02aiChatReq(true))
			var ue *UpstreamError
			if !errors.As(err, &ue) || ue.Code != protocol.CodeAIUpstreamBadResponse {
				t.Fatalf("err = %v", err)
			}
		})
	}
}

func TestClientStreamOptionsQuirkIsLearned(t *testing.T) {
	srv := aitest.New(t)
	srv.Script(aitest.Chat,
		aitest.JSONError(400, "Unrecognized request argument supplied: stream_options"),
		aitest.OK(),
	)
	c, clock, _ := t02aiNewClient(t, srv)
	resp, err := c.Chat(context.Background(), t02aiChatReq(true))
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Close()
	reqs := srv.Requests(aitest.Chat)
	if len(reqs) != 2 {
		t.Fatalf("requests = %d, want 2", len(reqs))
	}
	if _, ok := reqs[0].JSON()["stream_options"]; !ok {
		t.Error("first request had no stream_options")
	}
	if _, ok := reqs[1].JSON()["stream_options"]; ok {
		t.Error("the retry still had stream_options")
	}
	if len(clock.Sleeps()) != 0 {
		t.Errorf("the quirk retry slept: %v", clock.Sleeps())
	}
	// Remembered: the next stream does not even try.
	resp, err = c.Chat(context.Background(), t02aiChatReq(true))
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Close()
	reqs = srv.Requests(aitest.Chat)
	if len(reqs) != 3 {
		t.Fatalf("requests = %d, want 3", len(reqs))
	}
	if _, ok := reqs[2].JSON()["stream_options"]; ok {
		t.Error("stream_options sent after the quirk was learned")
	}
}

func TestClientModels(t *testing.T) {
	srv := aitest.New(t, aitest.WithModels("a", "b"))
	c, _, _ := t02aiNewClient(t, srv)
	got, err := c.Models(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || got[0] != (Model{ID: "a", OwnedBy: "fake"}) || got[1].ID != "b" {
		t.Fatalf("models = %+v", got)
	}

	for name, tc := range map[string]struct {
		body string
		want []Model
		bad  bool
	}{
		"ollama native":      {body: `{"models":[{"name":"llama3:8b"},{"model":"qwen2.5:14b"},{}]}`, want: []Model{{ID: "llama3:8b"}, {ID: "qwen2.5:14b"}}},
		"empty list":         {body: `{"data":[]}`, want: []Model{}},
		"neither shape":      {body: `{"hello":1}`, bad: true},
		"not json":           {body: `<html>`, bad: true},
		"entries without id": {body: `{"data":[{"id":""},{"id":"x"}]}`, want: []Model{{ID: "x"}}},
	} {
		t.Run(name, func(t *testing.T) {
			srv.Script(aitest.Models, aitest.Status(200, tc.body))
			got, err := c.Models(context.Background())
			if tc.bad {
				var ue *UpstreamError
				if !errors.As(err, &ue) || ue.Code != protocol.CodeAIUpstreamBadResponse {
					t.Fatalf("err = %v", err)
				}
				return
			}
			if err != nil || !slices.Equal(got, tc.want) {
				t.Fatalf("got %+v, %v; want %+v", got, err, tc.want)
			}
		})
	}
}

func TestClientTranscribe(t *testing.T) {
	srv := aitest.New(t, aitest.WithTranscript("buongiorno a tutti"))
	c, _, _ := t02aiNewClient(t, srv)
	audio := []byte("RIFF....fake-audio-bytes")
	tr, err := c.Transcribe(context.Background(), TranscribeRequest{
		Audio: strings.NewReader(string(audio)), Size: int64(len(audio)), MIMEType: "audio/webm;codecs=opus",
		Language: "it", Model: "whisper-1", Meta: RequestMeta{RequestID: "req-9"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if tr.Text != "buongiorno a tutti" || tr.Language != "en" || tr.Duration != 1.5 || len(tr.Segments) != 1 || tr.Segments[0].NoSpeechProb != 0.01 {
		t.Fatalf("transcript = %+v", tr)
	}
	r := srv.Requests(aitest.Transcribe)[0]
	mp := r.Multipart
	if mp == nil || mp.FileName != "segment.webm" || mp.FileContentType != "audio/webm;codecs=opus" || mp.FileBytes != len(audio) ||
		mp.Fields["model"] != "whisper-1" || mp.Fields["response_format"] != "verbose_json" || mp.Fields["language"] != "it" {
		t.Fatalf("multipart = %+v", mp)
	}
	if !strings.HasPrefix(r.Header.Get("Content-Type"), "multipart/form-data; boundary=") || r.Header.Get("Authorization") != "Bearer "+t02aiKey {
		t.Fatalf("headers = %v", r.Header)
	}
}

func TestClientTranscribeValidation(t *testing.T) {
	srv := aitest.New(t)
	c, _, _ := t02aiNewClient(t, srv, func(c *ClientConfig) { c.MaxUploadBytes = 16 })
	ok := func() TranscribeRequest {
		return TranscribeRequest{Audio: strings.NewReader("0123456789"), Size: 10, MIMEType: "audio/wav", Model: "m"}
	}
	for name, mut := range map[string]func(*TranscribeRequest){
		"unknown mime":  func(r *TranscribeRequest) { r.MIMEType = "video/mp4" },
		"no model":      func(r *TranscribeRequest) { r.Model = "" },
		"bad language":  func(r *TranscribeRequest) { r.Language = "en\r\nX: 1" },
		"declared big":  func(r *TranscribeRequest) { r.Size = 17 },
		"actually big":  func(r *TranscribeRequest) { r.Audio = strings.NewReader(strings.Repeat("x", 40)); r.Size = 5 },
		"empty":         func(r *TranscribeRequest) { r.Audio = strings.NewReader(""); r.Size = 0 },
		"no reader":     func(r *TranscribeRequest) { r.Audio = nil },
		"negative size": func(r *TranscribeRequest) { r.Size = -1 },
	} {
		t.Run(name, func(t *testing.T) {
			req := ok()
			mut(&req)
			if _, err := c.Transcribe(context.Background(), req); !errors.Is(err, ErrInvalidRequest) {
				t.Fatalf("err = %v, want ErrInvalidRequest", err)
			}
		})
	}
	if n := srv.Count(aitest.Transcribe); n != 0 {
		t.Fatalf("%d invalid uploads reached the upstream", n)
	}
	// Every accepted type maps to an extension.
	for mt, ext := range map[string]string{"audio/ogg": "ogg", "audio/mp4": "mp4", "audio/mpeg": "mp3", "audio/wav": "wav", "audio/webm": "webm"} {
		req := ok()
		req.MIMEType = mt
		if _, err := c.Transcribe(context.Background(), req); err != nil {
			t.Fatal(err)
		}
		rs := srv.Requests(aitest.Transcribe)
		if got := rs[len(rs)-1].Multipart.FileName; got != "segment."+ext {
			t.Errorf("%s: file name %q", mt, got)
		}
	}
}

func TestClientRedirectIsNotFollowedByDefault(t *testing.T) {
	other := aitest.New(t)
	srv := aitest.New(t)
	for _, code := range []int{301, 302, 303, 307, 308} {
		t.Run(fmt.Sprint(code), func(t *testing.T) {
			srv.Reset()
			srv.Script(aitest.Chat, aitest.Redirect(code, other.URL+"/chat/completions"))
			c, clock, _ := t02aiNewClient(t, srv)
			_, err := c.Chat(context.Background(), t02aiChatReq(false))
			var ue *UpstreamError
			if !errors.As(err, &ue) || ue.Code != protocol.CodeAIUpstreamRedirect || ue.Status != code {
				t.Fatalf("err = %v", err)
			}
			if n := srv.Count(aitest.Chat); n != 1 || len(clock.Sleeps()) != 0 {
				t.Fatalf("requests = %d, sleeps = %v: a redirect must not be retried", n, clock.Sleeps())
			}
			if other.Count(aitest.Chat) != 0 {
				t.Fatal("the redirect target was contacted")
			}
		})
	}
	// Also for the streamed call.
	srv.Reset()
	srv.Script(aitest.Chat, aitest.Redirect(302, other.URL+"/chat/completions"))
	c, _, _ := t02aiNewClient(t, srv)
	if _, err := c.Chat(context.Background(), t02aiChatReq(true)); MapError(err).Code != protocol.CodeAIUpstreamRedirect {
		t.Fatalf("stream err = %v", err)
	}
}

func TestClientRedirectInjectedPolicy(t *testing.T) {
	other := aitest.New(t)
	srv := aitest.New(t)
	other.Script(aitest.Chat, aitest.OK())

	t.Run("allowed hop to another origin loses every credential", func(t *testing.T) {
		srv.Reset()
		other.Reset()
		srv.Script(aitest.Chat, aitest.Redirect(307, other.URL+"/chat/completions"))
		var seen []string
		c, _, _ := t02aiNewClient(t, srv, func(c *ClientConfig) {
			c.CheckRedirect = func(req *http.Request, via []*http.Request) error {
				seen = append(seen, req.URL.Host)
				return nil
			}
		})
		resp, err := c.Chat(context.Background(), t02aiChatReq(false))
		if err != nil {
			t.Fatal(err)
		}
		_ = resp.Close()
		if len(seen) != 1 {
			t.Fatalf("policy consulted %d times", len(seen))
		}
		h := other.Requests(aitest.Chat)[0].Header
		for _, k := range []string{"Authorization", "X-Org-Token", "Cookie"} {
			if h.Get(k) != "" {
				t.Errorf("%s was sent to the other origin", k)
			}
		}
	})

	t.Run("policy refusal is ai.upstream_redirect", func(t *testing.T) {
		srv.Reset()
		other.Reset()
		srv.Script(aitest.Chat, aitest.Redirect(302, other.URL+"/chat/completions"))
		c, clock, _ := t02aiNewClient(t, srv, func(c *ClientConfig) {
			c.CheckRedirect = func(*http.Request, []*http.Request) error { return fmt.Errorf("%w: 127.0.0.1", ErrURLRejected) }
		})
		_, err := c.Chat(context.Background(), t02aiChatReq(false))
		var ue *UpstreamError
		if !errors.As(err, &ue) || ue.Code != protocol.CodeAIUpstreamRedirect {
			t.Fatalf("err = %v", err)
		}
		if other.Count(aitest.Chat) != 0 || len(clock.Sleeps()) != 0 {
			t.Fatal("refused redirect was followed or retried")
		}
	})

	t.Run("ErrUseLastResponse keeps the 3xx", func(t *testing.T) {
		srv.Reset()
		srv.Script(aitest.Chat, aitest.Redirect(302, other.URL))
		c, _, _ := t02aiNewClient(t, srv, func(c *ClientConfig) {
			c.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
		})
		if _, err := c.Chat(context.Background(), t02aiChatReq(false)); MapError(err).Code != protocol.CodeAIUpstreamRedirect {
			t.Fatalf("err = %v", err)
		}
	})

	t.Run("hop limit", func(t *testing.T) {
		srv.Reset()
		srv.Script(aitest.Chat, aitest.Redirect(307, srv.URL+"/chat/completions")) // loops on itself
		c, _, _ := t02aiNewClient(t, srv, func(c *ClientConfig) {
			c.CheckRedirect = func(*http.Request, []*http.Request) error { return nil }
		})
		_, err := c.Chat(context.Background(), t02aiChatReq(false))
		if MapError(err).Code != protocol.CodeAIUpstreamRedirect {
			t.Fatalf("err = %v", err)
		}
		if n := srv.Count(aitest.Chat); n > maxRedirectHops+1 {
			t.Fatalf("followed %d hops", n)
		}
	})
}

func TestClientTransportIsInjectable(t *testing.T) {
	called := 0
	rt := t02aiRT(func(r *http.Request) (*http.Response, error) {
		called++
		rec := httptest.NewRecorder()
		rec.Header().Set("Content-Type", "application/json")
		_, _ = rec.WriteString(`{"data":[{"id":"x"}]}`)
		return rec.Result(), nil
	})
	c, err := NewClient(ClientConfig{ID: "p", BaseURL: "https://unreachable.invalid/v1", Transport: rt})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	got, err := c.Models(context.Background())
	if err != nil || len(got) != 1 || called != 1 {
		t.Fatalf("got %v, %v, calls %d", got, err, called)
	}
}

func TestClientTimeoutIsPerAttemptAndCallerContextWins(t *testing.T) {
	t02aiNoLeak(t)
	srv := aitest.New(t)
	srv.Script(aitest.Chat, aitest.Hang())
	c, clock, _ := t02aiNewClient(t, srv, func(c *ClientConfig) { c.Timeout = 60 * time.Millisecond })
	start := time.Now()
	_, err := c.Chat(context.Background(), t02aiChatReq(false))
	var ue *UpstreamError
	if !errors.As(err, &ue) || ue.Code != protocol.CodeAIUpstreamTimeout || ue.Reason != ReasonHeader {
		t.Fatalf("err = %v", err)
	}
	if n := srv.Count(aitest.Chat); n != chatAttempts {
		t.Fatalf("attempts = %d, want %d (a header timeout is retried)", n, chatAttempts)
	}
	if len(clock.Sleeps()) != chatAttempts-1 {
		t.Fatalf("sleeps = %v", clock.Sleeps())
	}
	if d := time.Since(start); d > 2*time.Second {
		t.Fatalf("took %v", d)
	}
	if m := MapError(err); m.HTTPStatus != 504 || m.Code != protocol.CodeAIUpstreamTimeout || m.Reason != "header" {
		t.Fatalf("mapping = %+v", m)
	}

	// The caller's deadline ends the call without a retry.
	srv.Reset()
	srv.Script(aitest.Chat, aitest.Hang())
	c2, clock2, _ := t02aiNewClient(t, srv, func(c *ClientConfig) { c.Timeout = 10 * time.Second })
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Millisecond)
	defer cancel()
	_, err = c2.Chat(ctx, t02aiChatReq(false))
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("err = %v, want the caller's deadline", err)
	}
	if n := srv.Count(aitest.Chat); n != 1 || len(clock2.Sleeps()) != 0 {
		t.Fatalf("requests = %d, sleeps = %v", n, clock2.Sleeps())
	}
	if m := MapError(err); m.Code != protocol.CodeAIUpstreamTimeout || m.Reason != ReasonDeadline {
		t.Fatalf("mapping = %+v", m)
	}
}

func TestClientContextCancelStopsTheCall(t *testing.T) {
	t02aiNoLeak(t)
	srv := aitest.New(t)
	srv.Script(aitest.Chat, aitest.Hang())
	c, _, _ := t02aiNewClient(t, srv)
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		for srv.InFlight() == 0 {
			time.Sleep(time.Millisecond)
		}
		cancel()
	}()
	start := time.Now()
	_, err := c.Chat(ctx, t02aiChatReq(false))
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v", err)
	}
	if time.Since(start) > time.Second {
		t.Fatal("cancellation was not prompt")
	}
	if !srv.WaitCancelled(1, time.Second) {
		t.Fatal("the upstream request was not cancelled")
	}
}

func TestClientCloseAbortsInFlightAndRefusesNewCalls(t *testing.T) {
	t02aiNoLeak(t)
	srv := aitest.New(t)
	srv.Script(aitest.Chat, aitest.Step{Events: []aitest.Event{
		{Data: `{"choices":[{"delta":{"content":"a"}}]}`},
		{Data: `{"choices":[{"delta":{"content":"b"}}]}`, Delay: time.Minute},
	}})
	c, _, _ := t02aiNewClient(t, srv)
	resp, err := c.Chat(context.Background(), t02aiChatReq(true))
	if err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, 256)
	if _, err := resp.Body.Read(buf); err != nil {
		t.Fatal(err)
	}
	c.Close()
	c.Close() // idempotent
	_, err = io.ReadAll(resp.Body)
	if !errors.Is(err, ErrClientClosed) {
		t.Fatalf("read after Close = %v, want ErrClientClosed", err)
	}
	_ = resp.Close()
	if _, err := c.Chat(context.Background(), t02aiChatReq(false)); !errors.Is(err, ErrClientClosed) {
		t.Fatalf("call after Close = %v", err)
	}
	if _, err := c.Models(context.Background()); !errors.Is(err, ErrClientClosed) {
		t.Fatalf("Models after Close = %v", err)
	}
	if m := MapError(ErrClientClosed); m.Code != protocol.CodeAICancelled {
		t.Fatalf("mapping = %+v", m)
	}
}

func TestClientNoGoroutinesAfterClose(t *testing.T) {
	t02aiNoLeak(t)
	srv := aitest.New(t)
	c, _, _ := t02aiNewClient(t, srv)
	for range 5 {
		resp, err := c.Chat(context.Background(), t02aiChatReq(false))
		if err != nil {
			t.Fatal(err)
		}
		_ = resp.Close()
		resp, err = c.Chat(context.Background(), t02aiChatReq(true))
		if err != nil {
			t.Fatal(err)
		}
		_, _ = io.Copy(io.Discard, resp.Body)
		_ = resp.Close()
		if _, err := c.Models(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	// An abandoned stream (never read, closed) must not leave anything behind either.
	resp, err := c.Chat(context.Background(), t02aiChatReq(true))
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Close()
	c.Close()
	srv.Close()
}

func TestClientHugeResponsesAreCapped(t *testing.T) {
	srv := aitest.New(t)
	c, clock, _ := t02aiNewClient(t, srv)
	for name, call := range map[string]func() error{
		"chat": func() error { _, err := c.Chat(context.Background(), t02aiChatReq(false)); return err },
		"models": func() error {
			_, err := c.Models(context.Background())
			return err
		},
		"transcribe": func() error {
			_, err := c.Transcribe(context.Background(), TranscribeRequest{Audio: strings.NewReader("abc"), Size: 3, MIMEType: "audio/wav", Model: "m"})
			return err
		},
	} {
		t.Run(name, func(t *testing.T) {
			srv.Reset()
			srv.Script(aitest.Chat, aitest.HugeBody(3<<20))
			srv.Script(aitest.Models, aitest.HugeBody(3<<20))
			srv.Script(aitest.Transcribe, aitest.HugeBody(3<<20))
			err := call()
			var ue *UpstreamError
			if !errors.As(err, &ue) || ue.Code != protocol.CodeAIUpstreamResponseTooLarge {
				t.Fatalf("err = %v", err)
			}
			if m := MapError(err); m.HTTPStatus != 502 {
				t.Fatalf("mapping = %+v", m)
			}
			if len(clock.Sleeps()) != 0 {
				t.Fatal("an oversized body was retried")
			}
		})
	}
	// A declared length over the cap is refused before reading.
	big := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Length", fmt.Sprint(5<<20))
		w.WriteHeader(200)
		_, _ = w.Write([]byte("{"))
	}))
	defer big.Close()
	c2, _, _ := t02aiNewClient(t, srv, func(c *ClientConfig) { c.BaseURL = big.URL })
	if _, err := c2.Models(context.Background()); MapError(err).Code != protocol.CodeAIUpstreamResponseTooLarge {
		t.Fatalf("declared-length err = %v", err)
	}
}

func TestClientMalformedAnswers(t *testing.T) {
	srv := aitest.New(t)
	c, clock, _ := t02aiNewClient(t, srv)
	for name, body := range map[string]string{
		"truncated json": aitest.MalformedJSON().Body,
		"no choices":     `{"choices":[]}`,
		"not an object":  `[1,2]`,
		"bad content":    `{"choices":[{"message":{"content":{"a":1}}}]}`,
		"empty":          ``,
	} {
		t.Run(name, func(t *testing.T) {
			srv.Reset()
			srv.Script(aitest.Chat, aitest.Status(200, body))
			_, err := c.Chat(context.Background(), t02aiChatReq(false))
			var ue *UpstreamError
			if !errors.As(err, &ue) || ue.Code != protocol.CodeAIUpstreamBadResponse {
				t.Fatalf("err = %v", err)
			}
			if len(clock.Sleeps()) != 0 {
				t.Fatal("a malformed answer was retried")
			}
		})
	}
	// Content arrays and null content are tolerated.
	srv.Reset()
	srv.Script(aitest.Chat, aitest.Status(200, `{"model":"m","choices":[{"message":{"content":[{"type":"text","text":"ab"},{"type":"text","text":"cd"}]},"finish_reason":"stop"}]}`))
	resp, err := c.Chat(context.Background(), t02aiChatReq(false))
	if err != nil || resp.Text != "abcd" {
		t.Fatalf("array content: %+v, %v", resp, err)
	}
	srv.Script(aitest.Chat, aitest.Status(200, `{"choices":[{"message":{"content":null},"finish_reason":"length"}]}`))
	if resp, err = c.Chat(context.Background(), t02aiChatReq(false)); err != nil || resp.Text != "" || resp.FinishReason != "length" {
		t.Fatalf("null content: %+v, %v", resp, err)
	}
	// An error reported inside a 200 is an error, not a completion.
	srv.Script(aitest.Chat, aitest.Status(200, `{"error":{"message":"model overloaded","code":"overloaded"}}`))
	if _, err = c.Chat(context.Background(), t02aiChatReq(false)); MapError(err).Code != protocol.CodeAIUpstreamRejected {
		t.Fatalf("in-band error: %v", err)
	}
}

func TestClientSanitizeUpstream(t *testing.T) {
	secrets := []string{t02aiKey, t02aiHeaderSecret}
	long := strings.Repeat("abcdefghij", 60)
	tests := []struct {
		name, in string
		want     string // exact; or contains/absent below
		contains []string
		absent   []string
		max      int
	}{
		{name: "plain", in: "model not found", want: "model not found"},
		{name: "collapses whitespace", in: "a \n\t  b\r\n\r\nc", want: "a b c"},
		{name: "literal key", in: "bad key " + t02aiKey + " given", absent: []string{t02aiKey, "CANARY"}, contains: []string{"[redacted]"}},
		{name: "header secret", in: "header X-Org-Token: " + t02aiHeaderSecret, absent: []string{t02aiHeaderSecret}},
		{name: "bearer", in: "Authorization: Bearer abc.def-123_xyz rejected", absent: []string{"abc.def-123_xyz"}},
		{name: "bearer lowercase", in: "got bearer tok_0123456789", absent: []string{"tok_0123456789"}},
		{name: "key shaped", in: "Incorrect API key provided: sk-proj-AbCdEf0123456789", absent: []string{"sk-proj-AbCdEf0123456789"}},
		{name: "groq and openrouter keys", in: "gsk-abcdefgh12345 or-abcdefgh12345 rk-abcdefgh12345 pk-abcdefgh12345", absent: []string{"abcdefgh12345"}},
		{name: "userinfo", in: "see https://admin:hunter2@example.com/x", absent: []string{"hunter2", "admin"}, contains: []string{"https://example.com/x"}},
		{name: "query string", in: "at https://api.example.com/v1/chat?api-version=1&key=zzz999 failed", absent: []string{"zzz999", "api-version"}, contains: []string{"https://api.example.com/v1/chat"}},
		{name: "html page", in: "<html><head><title>Bad gateway</title><style>x{}</style></head><body><script>steal()</script><h1>502</h1><p>Retry &amp; wait</p></body></html>",
			absent: []string{"<", "steal", "x{}"}, contains: []string{"Bad gateway", "502", "Retry & wait"}},
		{name: "control characters", in: "a\x00b\x1b[31mc\u202ed", absent: []string{"\x00", "\x1b"}},
		{name: "invalid utf8", in: "ok\xff\xfe!", want: "ok!"},
		{name: "truncated to 300 characters", in: long, max: 300},
		{name: "multibyte truncation", in: strings.Repeat("è", 500), max: 300},
		{name: "empty", in: "", want: ""},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := sanitizeText(tc.in, secrets)
			if tc.want != "" && got != tc.want {
				t.Errorf("got %q, want %q", got, tc.want)
			}
			if tc.max > 0 && len([]rune(got)) != tc.max {
				t.Errorf("length = %d, want %d", len([]rune(got)), tc.max)
			}
			for _, s := range tc.contains {
				if !strings.Contains(got, s) {
					t.Errorf("%q does not contain %q", got, s)
				}
			}
			for _, s := range tc.absent {
				if strings.Contains(got, s) {
					t.Errorf("%q still contains %q", got, s)
				}
			}
		})
	}
	if got := sanitizeText(strings.Repeat("a", 1<<20), nil); len(got) > 300 {
		t.Errorf("a huge input produced %d bytes", len(got))
	}
}

// TestClientErrorsNeverLeakSecrets drives every error path with a canary key as the server
// key, as an extra header and in the query of the base URL, an upstream that echoes it, and
// asserts that it appears in no error text, mapping, JSON rendering or log line.
func TestClientErrorsNeverLeakSecrets(t *testing.T) {
	echo := func(s string) string { return fmt.Sprintf("%s %s %s", s, t02aiKey, t02aiHeaderSecret) }
	closed := aitest.New(t)
	closedURL := closed.URL
	closed.Close()
	other := aitest.New(t)

	scenarios := []struct {
		name string
		step *aitest.Step
		base func(*aitest.Server) string
	}{
		{name: "4xx json echoing the key", step: ptr(aitest.JSONError(401, echo("Incorrect API key provided:")))},
		{name: "4xx json echoing the key, content filter", step: ptr(aitest.JSONErrorCode(400, "content_filter", echo("blocked")))},
		{name: "429", step: ptr(aitest.RetryAfter(429, "2"))},
		{name: "5xx html page echoing the key", step: ptr(aitest.Status(503, echo("<html><body><h1>Service Unavailable</h1><p>key=")+"</p></body></html>"))},
		{name: "500 plain text", step: ptr(aitest.Status(500, echo("boom")))},
		{name: "redirect with the key in Location", step: ptr(aitest.Redirect(302, other.URL+"/x?api-key="+t02aiKey))},
		{name: "huge body", step: ptr(aitest.HugeBody(4 << 20))},
		{name: "huge error body echoing the key", step: ptr(aitest.Status(500, echo("start")+strings.Repeat(" pad", 5000)))},
		{name: "malformed json echoing the key", step: ptr(aitest.Status(200, `{"choices": [ {"message": "`+echo("x")))},
		{name: "in-band error echoing the key", step: ptr(aitest.Status(200, `{"error":{"message":"`+echo("nope")+`"}}`))},
		{name: "timeout", step: ptr(aitest.Hang())},
		{name: "truncated stream", step: ptr(aitest.TruncatedStream("a", "b"))},
		{name: "connection refused", base: func(*aitest.Server) string { return closedURL + "?api-key=" + t02aiKey }},
	}
	for _, sc := range scenarios {
		for _, stream := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/stream=%v", sc.name, stream), func(t *testing.T) {
				srv := aitest.New(t)
				if sc.step != nil {
					srv.Script(aitest.Chat, *sc.step)
					srv.Script(aitest.Models, *sc.step)
				}
				base := srv.URL + "?api-key=" + t02aiKey
				if sc.base != nil {
					base = sc.base(srv)
				}
				c, _, logs := t02aiNewClient(t, srv, func(c *ClientConfig) {
					c.BaseURL = base
					c.Timeout = 50 * time.Millisecond
				})
				var errs []error
				resp, err := c.Chat(context.Background(), t02aiChatReq(stream))
				errs = append(errs, err)
				if err == nil && stream {
					_, rerr := io.ReadAll(resp.Body)
					errs = append(errs, rerr)
				}
				if resp != nil {
					_ = resp.Close()
				}
				_, err = c.Models(context.Background())
				errs = append(errs, err)

				for _, err := range errs {
					if err == nil {
						continue
					}
					t02aiAssertNoCanary(t, "error text", err.Error())
					t02aiAssertNoCanary(t, "error %+v", fmt.Sprintf("%+v", err))
					t02aiAssertNoCanary(t, "error %#v", fmt.Sprintf("%#v", err))
					m := MapError(err)
					t02aiAssertNoCanary(t, "mapping", fmt.Sprintf("%+v", m))
					var ue *UpstreamError
					if errors.As(err, &ue) {
						t02aiAssertNoCanary(t, "UpstreamError.Message", ue.Message)
						if len([]rune(ue.Message)) > sanitizedMessageMax {
							t.Errorf("message of %d characters", len([]rune(ue.Message)))
						}
						if strings.Contains(ue.Error(), ue.Message) && ue.Message != "" {
							t.Errorf("Error() carries the upstream text: %q", ue.Error())
						}
					}
					if strings.Contains(err.Error(), "http://") || strings.Contains(err.Error(), "127.0.0.1") {
						t.Errorf("error carries a URL: %v", err)
					}
				}
				t02aiAssertNoCanary(t, "logs", logs.String())
				if strings.Contains(logs.String(), t02aiPrompt) {
					t.Errorf("a prompt reached the logs: %s", logs.String())
				}
				if strings.Contains(logs.String(), "api-key") {
					t.Errorf("the base URL query reached the logs: %s", logs.String())
				}
			})
		}
	}
}

func ptr[T any](v T) *T { return &v }

func TestClientLogLine(t *testing.T) {
	srv := aitest.New(t)
	c, _, logs := t02aiNewClient(t, srv)
	resp, err := c.Chat(context.Background(), t02aiChatReq(false))
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Close()
	text := logs.String()
	for _, want := range []string{`"msg":"ai upstream call"`, `"provider":"p1"`, `"capability":"chat"`, `"model":"fake-model"`,
		`"upstream_host":"127.0.0.1:`, `"input_chars":`, `"output_chars":`, `"prompt_tokens":7`, `"completion_tokens":5`, `"total_tokens":12`, `"attempts":1`} {
		if !strings.Contains(text, want) {
			t.Errorf("log line lacks %s: %s", want, text)
		}
	}
	t02aiAssertNoCanary(t, "logs", text)
	for _, bad := range []string{t02aiPrompt, "Hello from the fake server", "Authorization", "Bearer", "/chat/completions", "http://"} {
		if strings.Contains(text, bad) {
			t.Errorf("log line carries %q: %s", bad, text)
		}
	}

	// BYOK: neither the model nor the host.
	srv2 := aitest.New(t)
	c2, _, logs2 := t02aiNewClient(t, srv2, func(c *ClientConfig) { c.BYOK = true; c.ID = "ignored" })
	resp, err = c2.Chat(context.Background(), t02aiChatReq(false))
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Close()
	text = logs2.String()
	if !strings.Contains(text, `"provider":"byok"`) || strings.Contains(text, "fake-model") || strings.Contains(text, "127.0.0.1") || strings.Contains(text, "ignored") {
		t.Errorf("BYOK log line = %s", text)
	}
}

func TestClientConfigFromProviderCopies(t *testing.T) {
	p := config.ProviderConfig{
		ID: "a", BaseURL: "https://x.example/v1", APIKey: config.Secret(t02aiKey), DefaultModel: "m", MaxTokens: 9,
		ExtraHeaders: map[string]config.Secret{"X-A": "v"}, Temperature: fptr(0.1), TokenParam: "max_completion_tokens",
	}
	cc := ClientConfigFromProvider(p, 7*time.Second)
	*p.Temperature = 0.9
	p.ExtraHeaders["X-A"] = "changed"
	if *cc.Temperature != 0.1 || cc.ExtraHeaders["X-A"] != "v" || cc.Timeout != 7*time.Second || cc.TokenParam != "max_completion_tokens" || cc.ID != "a" {
		t.Fatalf("config shares memory with the provider: %+v", cc)
	}
	// The client keeps its own copy of the header map too.
	c, err := NewClient(cc)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	cc.ExtraHeaders["X-A"] = "again"
	if c.cfg.ExtraHeaders["X-A"] != "v" {
		t.Fatal("the client retained the caller's header map")
	}
}

// TestClientSecretRevealOnlyInClient enforces the rule of [03] 3.4 and of the task: the
// secret is read in client.go (and in a future byok.go), nowhere else in the package or in
// aitest. The marker is built so that this file does not contain it.
func TestClientSecretRevealOnlyInClient(t *testing.T) {
	marker := "." + "Reveal" + "("
	var found []string
	for _, dir := range []string{".", "aitest"} {
		entries, err := os.ReadDir(dir)
		if err != nil {
			t.Fatal(err)
		}
		for _, e := range entries {
			if e.IsDir() || !strings.HasSuffix(e.Name(), ".go") {
				continue
			}
			b, err := os.ReadFile(filepath.Join(dir, e.Name()))
			if err != nil {
				t.Fatal(err)
			}
			if strings.Contains(string(b), marker) {
				found = append(found, filepath.ToSlash(filepath.Join(dir, e.Name())))
			}
		}
	}
	for _, f := range found {
		if f != "client.go" && f != "byok.go" {
			t.Errorf("%s reads a secret: Secret.Reveal is allowed only in client.go and byok.go", f)
		}
	}
	if !slices.Contains(found, "client.go") {
		t.Error("client.go no longer reads the key: has the check rotted?")
	}
}

func TestClientSanitizeSecretsAcrossLimitsAndMarkup(t *testing.T) {
	key := t02aiKey
	secrets := []string{key, t02aiHeaderSecret}
	check := func(t *testing.T, name, in string) {
		t.Helper()
		got := SanitizeUpstreamText(in, secrets)
		for _, frag := range []string{"sk-aedes", "CANARY", "4f3a9c", "hdrcanary", "82ba17"} {
			if strings.Contains(got, frag) {
				t.Errorf("%s: %q survives in %q", name, frag, got)
			}
		}
		if len([]rune(got)) > sanitizedMessageMax {
			t.Errorf("%s: %d characters", name, len([]rune(got)))
		}
	}
	// The key straddles every cut point: the 64 KiB input cap and the 300-character cut.
	for cut := 1; cut < len(key); cut++ {
		check(t, "input cap", strings.Repeat("a", maxSanitizeInput-cut)+key+" tail")
	}
	for cut := 1; cut < len(key); cut++ {
		check(t, "message cap", strings.Repeat("b", sanitizedMessageMax-cut)+key+" tail")
		check(t, "message cap hdr", strings.Repeat("b", sanitizedMessageMax-cut)+t02aiHeaderSecret)
	}
	// The reported reproduction: markup before the key, text, not JSON.
	check(t, "repro", "x"+strings.Repeat("<i>", 1360)+key+" more")
	// Tags that split the key; entities; URL-encoding.
	check(t, "split by tags", key[:8]+"<b>"+key[8:14]+"</b><!-- c -->"+key[14:])
	check(t, "html escaped", strings.ReplaceAll(key, "-", "&#45;")+" and "+html.EscapeString(`a"`+key))
	check(t, "url encoded", url.QueryEscape(key+"/x y")+" "+url.PathEscape(key+" z"))
	check(t, "extra header", "header value "+t02aiHeaderSecret+" rejected")
	check(t, "entity-escaped markup", "&lt;b&gt;"+key)
}

func TestClientSanitizeInBandErrorAndHeaderSecrets(t *testing.T) {
	srv := aitest.New(t)
	c, _, _ := t02aiNewClient(t, srv)
	pad := strings.Repeat("p", sanitizedMessageMax-9)
	for name, body := range map[string]string{
		"in-band 200":  `{"error":{"message":"` + pad + t02aiKey + `"}}`,
		"in-band hdr":  `{"error":{"message":"` + pad + t02aiHeaderSecret + `"}}`,
		"4xx non-json": "x" + strings.Repeat("<i>", 1360) + t02aiKey + " tail",
	} {
		t.Run(name, func(t *testing.T) {
			st := aitest.Status(200, body)
			if strings.HasPrefix(name, "4xx") {
				st = aitest.Status(400, body)
			}
			srv.Script(aitest.Chat, st)
			_, err := c.Chat(context.Background(), t02aiChatReq(false))
			var ue *UpstreamError
			if !errors.As(err, &ue) {
				t.Fatalf("err = %v", err)
			}
			t02aiAssertNoCanary(t, "Message", ue.Message)
			for _, frag := range []string{"sk-aedes", "hdrcan"} {
				if strings.Contains(ue.Message, frag) {
					t.Errorf("fragment %q in %q", frag, ue.Message)
				}
			}
		})
	}
}
