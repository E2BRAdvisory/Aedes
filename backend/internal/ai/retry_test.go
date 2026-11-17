package ai

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/ai/aitest"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

func TestRetryTable(t *testing.T) {
	date := newT02aiClock().Now().Add(3 * time.Second).UTC().Format(http.TimeFormat)
	tests := []struct {
		name      string
		steps     []aitest.Step
		wantReqs  int
		wantOK    bool
		wantCode  protocol.ErrorCode
		wantSleep int
	}{
		{"503 503 ok", []aitest.Step{aitest.Status(503, ""), aitest.Status(503, ""), aitest.OK()}, 3, true, "", 2},
		{"500 x3 fails", []aitest.Step{aitest.Status(500, "")}, 3, false, protocol.CodeAIUpstreamUnavailable, 2},
		{"502 then ok", []aitest.Step{aitest.Status(502, ""), aitest.OK()}, 2, true, "", 1},
		{"504 then ok", []aitest.Step{aitest.Status(504, ""), aitest.OK()}, 2, true, "", 1},
		{"429 retry-after 1 then ok", []aitest.Step{aitest.RetryAfter(429, "1"), aitest.OK()}, 2, true, "", 1},
		{"429 http date", []aitest.Step{aitest.RetryAfter(429, date), aitest.OK()}, 2, true, "", 1},
		{"429 no header", []aitest.Step{aitest.Status(429, ""), aitest.OK()}, 2, true, "", 1},
		{"429 retry-after too long", []aitest.Step{aitest.RetryAfter(429, "30"), aitest.OK()}, 1, false, protocol.CodeAIUpstreamRateLimited, 0},
		{"400", []aitest.Step{aitest.JSONError(400, "x"), aitest.OK()}, 1, false, protocol.CodeAIUpstreamRejected, 0},
		{"401", []aitest.Step{aitest.Status(401, ""), aitest.OK()}, 1, false, protocol.CodeAIUpstreamUnauthorized, 0},
		{"404", []aitest.Step{aitest.Status(404, ""), aitest.OK()}, 1, false, protocol.CodeAIUpstreamRejected, 0},
		{"413", []aitest.Step{aitest.Status(413, ""), aitest.OK()}, 1, false, protocol.CodeAPIPayloadTooLarge, 0},
		{"422", []aitest.Step{aitest.Status(422, ""), aitest.OK()}, 1, false, protocol.CodeAIUpstreamRejected, 0},
		{"html 502 then ok", []aitest.Step{aitest.HTMLPage(502, "Bad"), aitest.OK()}, 2, true, "", 1},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			srv := aitest.New(t)
			srv.Script(aitest.Chat, tc.steps...)
			c, clock, _ := t02aiNewClient(t, srv)
			resp, err := c.Chat(context.Background(), t02aiChatReq(false))
			if resp != nil {
				_ = resp.Close()
			}
			if tc.wantOK != (err == nil) {
				t.Fatalf("err = %v", err)
			}
			if !tc.wantOK && MapError(err).Code != tc.wantCode {
				t.Fatalf("code = %v", MapError(err).Code)
			}
			if n := srv.Count(aitest.Chat); n != tc.wantReqs {
				t.Fatalf("requests = %d, want %d", n, tc.wantReqs)
			}
			if n := len(clock.Sleeps()); n != tc.wantSleep {
				t.Fatalf("sleeps = %v", clock.Sleeps())
			}
		})
	}
}

func TestRetryBackoffJitterAndRetryAfter(t *testing.T) {
	srv := aitest.New(t)
	srv.Script(aitest.Chat, aitest.Status(503, ""))
	c, clock, _ := t02aiNewClient(t, srv) // jitter 0.5
	_, _ = c.Chat(context.Background(), t02aiChatReq(false))
	got := clock.Sleeps()
	if len(got) != 2 || got[0] != 250*time.Millisecond || got[1] != 500*time.Millisecond {
		t.Fatalf("delays = %v", got)
	}
	// Retry-After longer than the backoff wins.
	srv.Script(aitest.Chat, aitest.RetryAfter(503, "3"), aitest.OK())
	c2, clock2, _ := t02aiNewClient(t, srv)
	resp, err := c2.Chat(context.Background(), t02aiChatReq(false))
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Close()
	if s := clock2.Sleeps(); len(s) != 1 || s[0] != 3*time.Second {
		t.Fatalf("delays = %v", s)
	}
	// Out-of-range jitter is clamped.
	srv.Script(aitest.Chat, aitest.Status(503, ""))
	c3, clock3, _ := t02aiNewClient(t, srv, func(c *ClientConfig) { c.Jitter = func() float64 { return 7 } })
	_, _ = c3.Chat(context.Background(), t02aiChatReq(false))
	for _, d := range clock3.Sleeps() {
		if d >= time.Second {
			t.Fatalf("unclamped delay %v", d)
		}
	}
}

func TestRetryNeverAfterFirstByte(t *testing.T) {
	srv := aitest.New(t)
	srv.Script(aitest.Chat, aitest.TruncatedStream("a", "b"))
	c, clock, _ := t02aiNewClient(t, srv)
	resp, err := c.Chat(context.Background(), t02aiChatReq(true))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Close() }()
	_, err = io.ReadAll(resp.Body)
	var ue *UpstreamError
	if !errors.As(err, &ue) || ue.Reason != ReasonInterrupted {
		t.Fatalf("read err = %v", err)
	}
	if srv.Count(aitest.Chat) != 1 || len(clock.Sleeps()) != 0 {
		t.Fatalf("a started stream was retried: %d requests", srv.Count(aitest.Chat))
	}
}

func TestRetryStreamBeforeHeaders(t *testing.T) {
	srv := aitest.New(t)
	srv.Script(aitest.Chat, aitest.Status(503, ""), aitest.OK())
	c, _, _ := t02aiNewClient(t, srv)
	resp, err := c.Chat(context.Background(), t02aiChatReq(true))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Close() }()
	if resp.Attempts != 2 {
		t.Fatalf("attempts = %d", resp.Attempts)
	}
}

func TestRetryInterruptibleByContext(t *testing.T) {
	srv := aitest.New(t)
	srv.Script(aitest.Chat, aitest.Status(503, ""))
	c, clock, _ := t02aiNewClient(t, srv)
	clock.block = true
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		for len(clock.Sleeps()) == 0 {
			time.Sleep(time.Millisecond)
		}
		cancel()
	}()
	_, err := c.Chat(ctx, t02aiChatReq(false))
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v", err)
	}
	if srv.Count(aitest.Chat) != 1 {
		t.Fatal("retried after cancel")
	}
}

func TestRetryBoundedByContextDeadline(t *testing.T) {
	srv := aitest.New(t)
	srv.Script(aitest.Chat, aitest.RetryAfter(503, "4"))
	c, clock, _ := t02aiNewClient(t, srv)
	clock.now = time.Now() // the deadline check reads the injected clock
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	_, err := c.Chat(ctx, t02aiChatReq(false))
	if MapError(err).Code != protocol.CodeAIUpstreamUnavailable || len(clock.Sleeps()) != 0 {
		t.Fatalf("err = %v sleeps %v", err, clock.Sleeps())
	}
}

func TestRetryTranscribeTwoAttemptsReplaysBody(t *testing.T) {
	srv := aitest.New(t)
	srv.Script(aitest.Transcribe, aitest.Status(503, ""), aitest.OK())
	c, _, _ := t02aiNewClient(t, srv)
	req := func() TranscribeRequest {
		return TranscribeRequest{Audio: strings.NewReader("audio-bytes"), Size: 11, MIMEType: "audio/wav", Model: "m"}
	}
	if _, err := c.Transcribe(context.Background(), req()); err != nil {
		t.Fatal(err)
	}
	rs := srv.Requests(aitest.Transcribe)
	if len(rs) != 2 || rs[1].Multipart.FileBytes != 11 || rs[0].Multipart.FileBytes != 11 {
		t.Fatalf("requests = %+v", rs)
	}
	srv.Script(aitest.Transcribe, aitest.Status(503, ""), aitest.Status(503, ""), aitest.OK())
	before := srv.Count(aitest.Transcribe)
	if _, err := c.Transcribe(context.Background(), req()); err == nil {
		t.Fatal("expected failure after 2 attempts")
	}
	if n := srv.Count(aitest.Transcribe) - before; n != 2 {
		t.Fatalf("attempts = %d, want 2", n)
	}
}

func TestRetryNetworkErrorsAreRetried(t *testing.T) {
	calls := 0
	rt := t02aiRT(func(*http.Request) (*http.Response, error) {
		calls++
		return nil, &net.OpError{Op: "dial", Err: syscall.ECONNREFUSED}
	})
	c, err := NewClient(ClientConfig{ID: "p", BaseURL: "http://x.invalid/v1", Transport: rt, Clock: newT02aiClock()})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	_, err = c.Models(context.Background())
	var ue *UpstreamError
	if !errors.As(err, &ue) || ue.Reason != ReasonRefused || calls != 3 {
		t.Fatalf("err = %v calls = %d", err, calls)
	}
}

func TestRetryAfterParse(t *testing.T) {
	now := newT02aiClock().Now()
	tests := []struct {
		in   string
		want time.Duration
		ok   bool
	}{
		{"", 0, false}, {"abc", 0, false}, {"-3", 0, false}, {"0", 0, true}, {"7", 7 * time.Second, true},
		{"99999999999999999999", maxRetryAfter, true}, {"999999", maxRetryAfter, true},
		{now.Add(10 * time.Second).UTC().Format(http.TimeFormat), 10 * time.Second, true},
		{now.Add(-time.Hour).UTC().Format(http.TimeFormat), 0, true},
	}
	for _, tc := range tests {
		got, ok := parseRetryAfter(tc.in, now)
		if got != tc.want || ok != tc.ok {
			t.Errorf("%q = %v,%v want %v,%v", tc.in, got, ok, tc.want, tc.ok)
		}
	}
}

func TestRetryDeadlineUsesTheInjectedClock(t *testing.T) {
	srv := aitest.New(t)
	srv.Script(aitest.Chat, aitest.Status(503, ""), aitest.OK())
	c, clock, _ := t02aiNewClient(t, srv)
	clock.now = time.Now()
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	// Plenty of time on the fake clock: retried.
	if resp, err := c.Chat(ctx, t02aiChatReq(false)); err != nil {
		t.Fatal(err)
	} else {
		_ = resp.Close()
	}
	// The fake clock jumps to just before the deadline: the 250 ms wait no longer fits, no retry.
	srv.Reset()
	srv.Script(aitest.Chat, aitest.Status(503, ""), aitest.OK())
	dl, _ := ctx.Deadline()
	clock.now = dl.Add(-100 * time.Millisecond)
	if _, err := c.Chat(ctx, t02aiChatReq(false)); MapError(err).Code != protocol.CodeAIUpstreamUnavailable {
		t.Fatalf("err = %v", err)
	}
	if n := srv.Count(aitest.Chat); n != 1 {
		t.Fatalf("requests = %d, want 1", n)
	}
}
