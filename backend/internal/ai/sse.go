package ai

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// SSE parsing, the downstream relay and the WebSocket chunk coalescer ([03] 3.6 and 3.7).
//
// The pieces, bottom up:
//
//   - StreamReader parses the upstream body (WHATWG event-stream rules that matter for
//     OpenAI-style streams) into StreamEvent values. It has no goroutine and no clock.
//   - EventStream owns the body: a reader goroutine feeds an unbuffered channel (a slow consumer
//     stops the read, so memory never grows) and Next enforces the idle timeout, the maximum
//     duration, the context and the optional ping interval. Close ends the upstream request.
//   - RelaySSE writes an EventStream to an http.ResponseWriter as an OpenAI-compatible stream,
//     one write and one flush per event.
//   - ChunkCoalescer and DrainStream batch deltas for the hub (50 ms or 1 KiB) without any
//     goroutine of their own.
//
// Reasoning deltas (reasoning_content, reasoning) are parsed only to count as activity: they
// are never exposed. Nothing here sees the system prompt.

// Limits and defaults of the stream code.
const (
	// SSEMaxLineBytes is the longest line (and the largest event) accepted from an upstream.
	SSEMaxLineBytes = 1 << 20
	sseReadBuffer   = 64 << 10

	// DefaultStreamIdleTimeout and DefaultStreamPing follow [03] 2.2 and 3.6.
	DefaultStreamIdleTimeout = 60 * time.Second
	DefaultStreamPing        = 15 * time.Second
	// DefaultRelayWriteTimeout is the per-write deadline of the downstream writer.
	DefaultRelayWriteTimeout = 30 * time.Second
	// MaxRelayContentBytes caps the content relayed downstream ([03] 3.6 rule 8).
	MaxRelayContentBytes = 8 << 20

	// CoalesceWindow and CoalesceMaxBytes bound the hub command rate of a WS stream.
	CoalesceWindow   = 50 * time.Millisecond
	CoalesceMaxBytes = 1 << 10
	// coalesceMaxPending bounds what a hub that refuses chunks can make the coalescer hold.
	coalesceMaxPending = 64 << 10
)

// ReasonIdle is UpstreamError.Reason (details.reason on the wire) for an idle upstream.
const ReasonIdle = "idle"

var (
	// ErrStreamingUnsupported is returned by RelaySSE when the response writer cannot flush;
	// nothing was written, so the caller may still answer with a JSON error.
	ErrStreamingUnsupported = errors.New("ai: response writer does not support streaming")
	// ErrStreamClosed is what Next returns after Close.
	ErrStreamClosed = fmt.Errorf("ai: stream closed: %w", context.Canceled)
	// ErrChunkBacklog is returned by ChunkCoalescer.Add when the sink keeps refusing chunks.
	ErrChunkBacklog = errors.New("ai: chunk sink is not accepting output")
)

// ---------------------------------------------------------------------------------------------
// Parser

// StreamEventKind tells what a StreamEvent is.
type StreamEventKind int

// The kinds of StreamEvent.
const (
	// StreamDelta is a decoded chunk (its Delta may be empty: role, finish and usage chunks).
	StreamDelta StreamEventKind = iota + 1
	// StreamHeartbeat is an upstream comment line (": OPENROUTER PROCESSING"): activity only.
	StreamHeartbeat
	// StreamDone is "data: [DONE]". Next returns io.EOF afterwards.
	StreamDone
	// StreamPing is synthesised by EventStream.Next after StreamOptions.PingInterval of silence.
	StreamPing
)

// StreamEvent is one parsed element of an upstream stream.
type StreamEvent struct {
	Kind StreamEventKind
	// ID and Model are as the upstream sent them (not sanitised: do not expose them verbatim).
	ID, Model string
	// Delta is the content of choice 0, with control characters and bidi overrides removed.
	Delta string
	// HasReasoning is true when the chunk carried reasoning text; that text is dropped.
	HasReasoning bool
	// FinishReason is the finish reason of choice 0 when it is a plain token, else "".
	FinishReason string
	// Usage is the reported usage (top-level, or Groq's x_groq.usage), nil when absent.
	Usage *Usage
}

// wireUsage decodes usage counters tolerantly: floats are truncated, values are clamped to
// [0, maxUsageCount] and an invalid field is ignored. It never fails the stream.
type wireUsage struct {
	prompt, completion, total int
	valid                     bool
}

const maxUsageCount = 1 << 30

func (u *wireUsage) UnmarshalJSON(b []byte) error {
	var m map[string]json.RawMessage
	if json.Unmarshal(b, &m) != nil {
		return nil
	}
	get := func(k string) int {
		var f float64
		if json.Unmarshal(m[k], &f) != nil {
			return 0
		}
		u.valid = true
		switch {
		case f < 0:
			return 0
		case f > maxUsageCount:
			return maxUsageCount
		}
		return int(f)
	}
	u.prompt, u.completion, u.total = get("prompt_tokens"), get("completion_tokens"), get("total_tokens")
	return nil
}

func (u *wireUsage) toUsage() *Usage {
	if u == nil || !u.valid {
		return nil
	}
	return &Usage{PromptTokens: u.prompt, CompletionTokens: u.completion, TotalTokens: u.total}
}

// rawString returns the value of a JSON string and false for anything else.
func rawString(r json.RawMessage) (string, bool) {
	var s string
	if len(r) == 0 || json.Unmarshal(r, &s) != nil {
		return "", false
	}
	return s, true
}

// upstreamChunk is the whitelist of what is decoded from an event ([03] 3.6). Fields of an
// unexpected type are ignored (RawMessage), only syntactically broken JSON fails the event.
type upstreamChunk struct {
	ID      json.RawMessage `json:"id"`
	Model   json.RawMessage `json:"model"`
	Choices []struct {
		Index json.RawMessage `json:"index"`
		Delta struct {
			Content          json.RawMessage `json:"content"`
			ReasoningContent json.RawMessage `json:"reasoning_content"`
			Reasoning        json.RawMessage `json:"reasoning"`
		} `json:"delta"`
		FinishReason json.RawMessage `json:"finish_reason"`
	} `json:"choices"`
	Usage *wireUsage `json:"usage"`
	XGroq *struct {
		Usage *wireUsage `json:"usage"`
	} `json:"x_groq"`
	Error json.RawMessage `json:"error"`
}

// StreamReader parses an upstream SSE body. It is not safe for concurrent use.
type StreamReader struct {
	br      *bufio.Reader
	secrets []string

	line   []byte
	skipLF bool // the previous line ended with CR: swallow an immediately following LF
	first  bool // the next line is the first of the stream (BOM)
	done   bool

	data      bytes.Buffer
	hasData   bool
	eventName string
}

// NewStreamReader returns a parser over r. secrets are literals (the provider key, BYOK key)
// removed from any upstream text the parser returns inside an error.
func NewStreamReader(r io.Reader, secrets []string) *StreamReader {
	return &StreamReader{br: bufio.NewReaderSize(r, sseReadBuffer), secrets: secrets, first: true}
}

var errLineTooLong = &UpstreamError{Code: protocol.CodeAIUpstreamResponseTooLarge, Reason: ReasonTooLarge}

func interrupted() error {
	return &UpstreamError{Code: protocol.CodeAIUpstreamUnavailable, Reason: ReasonInterrupted}
}

func malformed() error {
	return &UpstreamError{Code: protocol.CodeAIUpstreamBadResponse, Reason: ReasonMalformed}
}

// readLine returns the next line without its terminator (LF, CRLF or CR). A final line
// without terminator is returned too; Next dispatches its event only when it is [DONE].
func (s *StreamReader) readLine() ([]byte, error) {
	s.line = s.line[:0]
	for {
		b, err := s.br.ReadByte()
		if err != nil {
			if errors.Is(err, io.EOF) && len(s.line) > 0 {
				return s.line, nil // unterminated last line: processed, its event is not dispatched
			}
			return nil, err
		}
		if s.skipLF {
			s.skipLF = false
			if b == '\n' {
				continue
			}
		}
		switch b {
		case '\n':
			return s.line, nil
		case '\r':
			s.skipLF = true
			return s.line, nil
		}
		if len(s.line) >= SSEMaxLineBytes {
			return nil, errLineTooLong
		}
		s.line = append(s.line, b)
	}
}

// Next returns the next event. It returns io.EOF after StreamDone, an *UpstreamError when the
// stream ended without [DONE] (Reason ReasonInterrupted), carried an in-band error, held a
// line over SSEMaxLineBytes (ReasonTooLarge) or an event that is not JSON (ReasonMalformed),
// and the read error of the body (cancellation, ErrClientClosed, UpstreamError) otherwise.
func (s *StreamReader) Next() (StreamEvent, error) {
	if s.done {
		return StreamEvent{}, io.EOF
	}
	for {
		line, err := s.readLine()
		if err != nil {
			if errors.Is(err, io.EOF) && s.hasData && s.eventName == "" && string(bytes.TrimSpace(s.data.Bytes())) == "[DONE]" {
				ev, _, derr := s.dispatch() // a final [DONE] without the blank line is a regular end
				return ev, derr
			}
			return StreamEvent{}, s.readErr(err)
		}
		if s.first {
			s.first = false
			line = bytes.TrimPrefix(line, []byte("\xef\xbb\xbf"))
		}
		if len(line) == 0 {
			ev, ok, err := s.dispatch()
			if err != nil || ok {
				return ev, err
			}
			continue
		}
		if line[0] == ':' {
			return StreamEvent{Kind: StreamHeartbeat}, nil
		}
		name, value := line, []byte(nil)
		if i := bytes.IndexByte(line, ':'); i >= 0 {
			name, value = line[:i], line[i+1:]
			value = bytes.TrimPrefix(value, []byte(" "))
		}
		switch string(name) {
		case "data":
			if s.data.Len()+len(value)+1 > SSEMaxLineBytes {
				return StreamEvent{}, errLineTooLong
			}
			if s.hasData {
				s.data.WriteByte('\n')
			}
			s.data.Write(value)
			s.hasData = true
		case "event":
			s.eventName = string(value)
		}
		// id, retry and unknown fields are ignored.
	}
}

// readErr reduces a read failure to an error that is safe to keep and classifies it.
func (s *StreamReader) readErr(err error) error {
	var ue *UpstreamError
	switch {
	case errors.As(err, &ue), errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded), errors.Is(err, ErrClientClosed):
		return err
	}
	return interrupted() // EOF without [DONE], a reset, a truncated chunked body
}

func (s *StreamReader) dispatch() (StreamEvent, bool, error) {
	name, has := s.eventName, s.hasData
	data := bytes.TrimSpace(s.data.Bytes())
	defer func() { s.data.Reset(); s.hasData = false; s.eventName = "" }()
	if !has && name == "" {
		return StreamEvent{}, false, nil
	}
	if name == "error" {
		return StreamEvent{}, false, s.inBandError(data)
	}
	if len(data) == 0 {
		return StreamEvent{}, false, nil
	}
	if string(data) == "[DONE]" {
		s.done = true
		return StreamEvent{Kind: StreamDone}, true, nil
	}
	var c upstreamChunk
	if err := json.Unmarshal(data, &c); err != nil {
		return StreamEvent{}, false, malformed()
	}
	if len(c.Error) > 0 && string(c.Error) != "null" {
		return StreamEvent{}, false, s.inBandError(data)
	}
	ev := StreamEvent{Kind: StreamDelta, Usage: c.Usage.toUsage()}
	ev.ID, _ = rawString(c.ID)
	ev.Model, _ = rawString(c.Model)
	if ev.Usage == nil && c.XGroq != nil {
		ev.Usage = c.XGroq.Usage.toUsage()
	}
	for _, ch := range c.Choices {
		if len(ch.Index) > 0 {
			var idx float64
			if json.Unmarshal(ch.Index, &idx) != nil || idx != 0 {
				continue
			}
		}
		if t, ok := rawString(ch.Delta.Content); ok {
			ev.Delta += sanitizeDelta(t)
		}
		if t, _ := rawString(ch.Delta.ReasoningContent); t != "" {
			ev.HasReasoning = true
		}
		if t, _ := rawString(ch.Delta.Reasoning); t != "" {
			ev.HasReasoning = true
		}
		if t, ok := rawString(ch.FinishReason); ok {
			ev.FinishReason = cleanFinishReason(t)
		}
	}
	return ev, true, nil
}

// inBandError turns an error carried by the stream (event: error, or a chunk with "error")
// into an UpstreamError. The upstream text is sanitised; a numeric code is an HTTP status.
func (s *StreamReader) inBandError(data []byte) error {
	ue := &UpstreamError{Code: protocol.CodeAIUpstreamUnavailable, Reason: ReasonInterrupted}
	msg, code := parseErrorBody(data)
	var env struct {
		Error struct {
			Code json.RawMessage `json:"code"`
		} `json:"error"`
	}
	if json.Unmarshal(data, &env) == nil {
		if n, err := strconv.Atoi(strings.TrimSpace(string(env.Error.Code))); err == nil && n >= 400 && n < 600 {
			ue.Status, ue.Code = n, codeForStatus(n)
		}
	}
	lc := strings.ToLower(code)
	switch {
	case lc == "content_filter" || lc == "content_policy_violation" || lc == "responsible_ai_policy_violation":
		ue.Code, ue.Reason = protocol.CodeAIContentRejected, ReasonContentFilter
	case strings.Contains(lc, "rate_limit") && ue.Status == 0:
		ue.Code = protocol.CodeAIUpstreamRateLimited
	}
	ue.Message = SanitizeUpstreamText(msg, s.secrets)
	return ue
}

func cleanFinishReason(r string) string {
	if r == "" || len(r) > 32 {
		return ""
	}
	for _, c := range r {
		if (c < 'a' || c > 'z') && c != '_' {
			return ""
		}
	}
	return r
}

// sanitizeDelta strips C0/C1 control characters except \n and \t and the bidi overrides and
// isolates (U+202A-U+202E, U+2066-U+2069); everything else is kept.
func sanitizeDelta(s string) string {
	clean := true
	for _, r := range s {
		if dropDeltaRune(r) {
			clean = false
			break
		}
	}
	if clean {
		return s
	}
	return strings.Map(func(r rune) rune {
		if dropDeltaRune(r) {
			return -1
		}
		return r
	}, s)
}

func dropDeltaRune(r rune) bool {
	switch {
	case r == '\n' || r == '\t':
		return false
	case unicode.IsControl(r): // C0, DEL and C1
		return true
	case r >= 0x202A && r <= 0x202E, r >= 0x2066 && r <= 0x2069:
		return true
	}
	return false
}

// ---------------------------------------------------------------------------------------------
// Clock

// StreamClock is the time source of the stream code (idle, maximum duration, ping, coalescing
// window). Tests inject a manual one.
type StreamClock interface {
	Now() time.Time
	// NewTimer returns a stopped-on-fire, one-shot timer that fires after d.
	NewTimer(d time.Duration) StreamTimer
}

// StreamTimer is a one-shot timer. Reset re-arms it and discards a pending fire; Stop disarms it.
type StreamTimer interface {
	C() <-chan time.Time
	Reset(d time.Duration)
	Stop()
}

type realStreamClock struct{}

func (realStreamClock) Now() time.Time { return time.Now() }
func (realStreamClock) NewTimer(d time.Duration) StreamTimer {
	return realStreamTimer{time.NewTimer(d)}
}

type realStreamTimer struct{ t *time.Timer }

func (r realStreamTimer) C() <-chan time.Time   { return r.t.C }
func (r realStreamTimer) Reset(d time.Duration) { r.t.Reset(d) } // Go 1.23+: no stale value after Reset
func (r realStreamTimer) Stop()                 { r.t.Stop() }

// ---------------------------------------------------------------------------------------------
// EventStream

// StreamOptions configures NewEventStream. Zero durations disable the matching check, except
// where a default is noted.
type StreamOptions struct {
	// IdleTimeout is the longest gap without any event or comment (config
	// stream_idle_timeout_seconds); expiry gives an UpstreamError ai.upstream_timeout, Reason "idle".
	IdleTimeout time.Duration
	// MaxDuration caps the whole stream (max_stream_seconds); expiry gives ai.upstream_timeout, Reason "deadline".
	MaxDuration time.Duration
	// PingInterval, when positive, makes Next return a StreamPing after that long without activity.
	PingInterval time.Duration
	// Secrets are literals removed from upstream error text.
	Secrets []string
	// Clock defaults to the system clock.
	Clock StreamClock
}

type streamItem struct {
	ev  StreamEvent
	err error
}

// EventStream owns an upstream body and delivers its events with the stream limits applied.
// Next is for one consumer goroutine; Close may be called from anywhere.
type EventStream struct {
	body io.Closer
	ch   chan streamItem
	stop chan struct{}
	done chan struct{} // closed when the reader goroutine has exited

	idle, maxT, ping StreamTimer
	idleD, pingD     time.Duration

	closeOnce sync.Once
	err       error // sticky terminal error of Next (consumer goroutine only)

	clk StreamClock // the clock of the stream: the first-token time of StreamSummary is read from it
}

// NewEventStream starts reading body and takes ownership of it: Close (or the end of the
// stream, or an error of Next) closes it, which cancels the upstream request. The caller
// must still Close the stream when it is done (deferred), whatever Next returned.
func NewEventStream(body io.ReadCloser, o StreamOptions) *EventStream {
	clk := o.Clock
	if clk == nil {
		clk = realStreamClock{}
	}
	s := &EventStream{body: body, ch: make(chan streamItem), stop: make(chan struct{}), done: make(chan struct{}), idleD: o.IdleTimeout, pingD: o.PingInterval, clk: clk}
	if o.IdleTimeout > 0 {
		s.idle = clk.NewTimer(o.IdleTimeout)
	}
	if o.MaxDuration > 0 {
		s.maxT = clk.NewTimer(o.MaxDuration)
	}
	if o.PingInterval > 0 {
		s.ping = clk.NewTimer(o.PingInterval)
	}
	go s.read(NewStreamReader(body, o.Secrets))
	return s
}

func (s *EventStream) read(r *StreamReader) {
	defer close(s.done)
	defer close(s.ch)
	for {
		ev, err := r.Next()
		it := streamItem{ev: ev, err: err}
		if err == nil && ev.Kind == StreamDone {
			select {
			case s.ch <- it:
			case <-s.stop:
			}
			return
		}
		select {
		case s.ch <- it:
		case <-s.stop:
			return
		}
		if err != nil {
			return
		}
	}
}

func timerC(t StreamTimer) <-chan time.Time {
	if t == nil {
		return nil
	}
	return t.C()
}

// Next returns the next event, honouring ctx and the limits. After the first error it keeps
// returning it; after StreamDone it returns io.EOF. See StreamReader.Next for the errors of
// the stream itself; ctx ending gives ctx.Err(); the idle and duration limits give an
// *UpstreamError with Code ai.upstream_timeout (Reason ReasonIdle / ReasonDeadline).
func (s *EventStream) Next(ctx context.Context) (StreamEvent, error) {
	ev, _, err := s.NextOrTimer(ctx, nil)
	return ev, err
}

// NextOrTimer is Next that also returns (zero event, true, nil) when tick fires first. The
// coalescer uses it to flush its window while the upstream is silent.
func (s *EventStream) NextOrTimer(ctx context.Context, tick <-chan time.Time) (StreamEvent, bool, error) {
	if s.err != nil {
		return StreamEvent{}, false, s.err
	}
	select {
	case <-ctx.Done():
		return StreamEvent{}, false, s.fail(ctx.Err())
	case <-timerC(s.maxT):
		return StreamEvent{}, false, s.fail(&UpstreamError{Code: protocol.CodeAIUpstreamTimeout, Reason: ReasonDeadline})
	case <-timerC(s.idle):
		return StreamEvent{}, false, s.fail(&UpstreamError{Code: protocol.CodeAIUpstreamTimeout, Reason: ReasonIdle})
	case <-timerC(s.ping):
		s.ping.Reset(s.pingD)
		return StreamEvent{Kind: StreamPing}, false, nil
	case <-tick:
		return StreamEvent{}, true, nil
	case it, ok := <-s.ch:
		switch {
		case !ok:
			select {
			case <-s.stop:
				return StreamEvent{}, false, s.fail(ErrStreamClosed)
			default:
			}
			return StreamEvent{}, false, s.fail(io.EOF)
		case it.err != nil:
			return StreamEvent{}, false, s.fail(it.err)
		}
		if s.idle != nil {
			s.idle.Reset(s.idleD)
		}
		if s.ping != nil {
			s.ping.Reset(s.pingD)
		}
		return it.ev, false, nil
	}
}

// fail records the terminal error and ends the upstream request.
func (s *EventStream) fail(err error) error {
	s.err = err
	_ = s.Close()
	return err
}

// Close ends the stream: the body is closed (cancelling the upstream request), the reader
// goroutine has exited and the timers are stopped when it returns. It is idempotent.
func (s *EventStream) Close() error {
	var err error
	s.closeOnce.Do(func() {
		close(s.stop)
		err = s.body.Close()
		<-s.done
		for _, t := range []StreamTimer{s.idle, s.maxT, s.ping} {
			if t != nil {
				t.Stop()
			}
		}
	})
	return err
}

// ---------------------------------------------------------------------------------------------
// Summary

// StreamSummary is what a drained or relayed stream produced.
type StreamSummary struct {
	// Text is the content collected by DrainStream (empty for RelaySSE).
	Text string
	// FinishReason is the upstream finish reason ("stop" when [DONE] came without one).
	FinishReason string
	// Usage is the reported usage, nil when the upstream sent none.
	Usage *Usage
	// OutputChars is the number of characters (runes) of content produced.
	OutputChars int
	// Done is true when the stream ended with [DONE].
	Done bool
	// FirstTokenAt is when the first content was relayed or collected, on the clock of the stream; zero when none was.
	FirstTokenAt time.Time
}

// OutputUsage is the accounting to give OutputHold.Settle / RateLimiter.Charge: the reported
// completion tokens, or the character count for the estimate.
func (s StreamSummary) OutputUsage() OutputUsage {
	u := OutputUsage{OutputChars: s.OutputChars}
	if s.Usage != nil {
		u.CompletionTokens = s.Usage.CompletionTokens
	}
	return u
}

// note records the finish reason and the usage of an event.
func (s *StreamSummary) note(ev StreamEvent) {
	if ev.FinishReason != "" {
		s.FinishReason = ev.FinishReason
	}
	if ev.Usage != nil {
		s.Usage = ev.Usage
	}
}

// sent counts content that was relayed or collected.
func (s *StreamSummary) sent(delta string, now time.Time) {
	s.OutputChars += utf8.RuneCountInString(delta)
	if s.FirstTokenAt.IsZero() && delta != "" {
		s.FirstTokenAt = now
	}
}

// ContentCap is the downstream content cap of [03] 3.6 rule 8: 8 MiB or maxTokens*16 bytes,
// whichever is smaller (8 MiB when maxTokens is not positive).
func ContentCap(maxTokens int) int {
	if maxTokens <= 0 || maxTokens > MaxRelayContentBytes/16 {
		return MaxRelayContentBytes
	}
	return maxTokens * 16
}

func tooLargeError() error {
	return &UpstreamError{Code: protocol.CodeAIUpstreamResponseTooLarge, Reason: ReasonTooLarge}
}

// ---------------------------------------------------------------------------------------------
// Downstream relay

// RelayOptions configures RelaySSE.
type RelayOptions struct {
	// Model is the model name written in the chunks (the resolved one; the upstream's is not echoed).
	Model string
	// ID is the completion id ("aedes-<uuidv7>" when empty).
	ID string
	// RequestID goes into the error frame.
	RequestID string
	// Created is the "created" timestamp of the chunks (the clock's now when zero).
	Created time.Time
	// MaxContentBytes is the content cap (ContentCap(max_tokens)); zero means MaxRelayContentBytes.
	MaxContentBytes int
	// WriteTimeout is the per-write deadline (DefaultRelayWriteTimeout when zero).
	WriteTimeout time.Duration
	// KeepAlive adds "Connection: keep-alive"; set it for HTTP/1.x requests only.
	KeepAlive bool
	// Clock gives Created its default.
	Clock StreamClock
}

type relayChunk struct {
	ID      string        `json:"id"`
	Object  string        `json:"object"`
	Created int64         `json:"created"`
	Model   string        `json:"model"`
	Choices []relayChoice `json:"choices"`
	Usage   *relayUsage   `json:"usage,omitempty"`
}

type relayChoice struct {
	Index        int        `json:"index"`
	Delta        relayDelta `json:"delta"`
	FinishReason *string    `json:"finish_reason"`
}

type relayDelta struct {
	Role    string  `json:"role,omitempty"`
	Content *string `json:"content,omitempty"`
}

type relayUsage struct {
	PromptTokens     int `json:"prompt_tokens"`
	CompletionTokens int `json:"completion_tokens"`
	TotalTokens      int `json:"total_tokens"`
}

type relayErrorFrame struct {
	Error struct {
		Code      protocol.ErrorCode `json:"code"`
		Message   string             `json:"message"`
		Details   map[string]string  `json:"details,omitempty"`
		RequestID string             `json:"requestId,omitempty"`
	} `json:"error"`
}

// RelaySSE writes the stream to w as an OpenAI-compatible SSE response and takes ownership of
// es (it is closed on return, which cancels the upstream request). Call it only after the
// upstream answered 200: it commits the headers. Pre-stream failures are the caller's JSON errors.
//
// The writer sends ": ok", an initial role chunk, one frame per content event (one Write and
// one Flush each, a write deadline before each), a ": ping" after DefaultStreamPing of silence
// (es must have been built with PingInterval), then a final chunk carrying finish_reason and
// usage and "data: [DONE]". A failure after the headers is one error frame
// (`{"error":{code,message,details?,requestId}}`, fixed message from MapError) and the close,
// without [DONE]; a cancelled context or a failed write ends silently. The returned summary
// holds what was relayed so far even on error; the error is the cause (MapError-able).
func RelaySSE(ctx context.Context, w http.ResponseWriter, es *EventStream, o RelayOptions) (StreamSummary, error) {
	defer func() { _ = es.Close() }()
	var sum StreamSummary
	clk := o.Clock
	if clk == nil {
		clk = realStreamClock{}
	}
	id := o.ID
	if id == "" {
		id = "aedes-" + logging.NewID()
	}
	created := o.Created
	if created.IsZero() {
		created = clk.Now()
	}
	maxBytes := o.MaxContentBytes
	if maxBytes <= 0 {
		maxBytes = MaxRelayContentBytes
	}
	wt := o.WriteTimeout
	if wt <= 0 {
		wt = DefaultRelayWriteTimeout
	}

	if !canFlush(w) { // checked before status or headers are touched
		return sum, ErrStreamingUnsupported
	}
	rc := http.NewResponseController(w)
	h := w.Header()
	h.Set("Content-Type", "text/event-stream; charset=utf-8")
	h.Set("Cache-Control", "no-cache, no-transform")
	h.Set("X-Accel-Buffering", "no")
	if o.KeepAlive {
		h.Set("Connection", "keep-alive")
	}
	write := func(p []byte) error {
		if err := rc.SetWriteDeadline(time.Now().Add(wt)); err != nil && !errors.Is(err, http.ErrNotSupported) {
			return err
		}
		if _, err := w.Write(p); err != nil {
			return err
		}
		return rc.Flush()
	}
	w.WriteHeader(http.StatusOK)
	if err := rc.Flush(); err != nil {
		return sum, fmt.Errorf("%w: %w", errRelayWrite, err)
	}
	frame := func(c relayChunk) error {
		b, err := json.Marshal(c)
		if err != nil {
			return err
		}
		return write(append(append([]byte("data: "), b...), '\n', '\n'))
	}
	mk := func(delta relayDelta, finish *string, u *relayUsage) relayChunk {
		return relayChunk{ID: id, Object: "chat.completion.chunk", Created: created.Unix(), Model: o.Model,
			Choices: []relayChoice{{Delta: delta, FinishReason: finish}}, Usage: u}
	}
	fail := func(cause error) (StreamSummary, error) {
		m := MapError(cause)
		if m.Code == protocol.CodeAICancelled || errors.Is(cause, errRelayWrite) {
			return sum, cause // the client is gone or cancelled: nothing to tell it
		}
		var f relayErrorFrame
		f.Error.Code, f.Error.Message, f.Error.RequestID = m.Code, m.Message, o.RequestID
		if m.Code == protocol.CodeAIUpstreamTimeout && m.Reason != "" {
			f.Error.Details = map[string]string{"reason": m.Reason}
		}
		if b, err := json.Marshal(f); err == nil {
			_ = write(append(append([]byte("data: "), b...), '\n', '\n'))
		}
		return sum, cause
	}
	wfail := func(err error) (StreamSummary, error) {
		return sum, fmt.Errorf("%w: %w", errRelayWrite, err)
	}

	if err := write([]byte(": ok\n\n")); err != nil {
		return wfail(err)
	}
	empty := ""
	if err := frame(mk(relayDelta{Role: "assistant", Content: &empty}, nil, nil)); err != nil {
		return wfail(err)
	}
	content := 0
	for {
		ev, err := es.Next(ctx)
		if err != nil {
			if errors.Is(err, io.EOF) { // cannot happen before [DONE]; be safe
				err = interrupted()
			}
			return fail(err)
		}
		switch ev.Kind {
		case StreamPing:
			if err := write([]byte(": ping\n\n")); err != nil {
				return wfail(err)
			}
		case StreamDelta:
			sum.note(ev)
			if ev.Delta == "" {
				continue
			}
			content += len(ev.Delta)
			if content > maxBytes {
				return fail(tooLargeError())
			}
			d := ev.Delta
			if err := frame(mk(relayDelta{Content: &d}, nil, nil)); err != nil {
				return wfail(err)
			}
			sum.sent(d, clk.Now())
		case StreamDone:
			sum.Done = true
			if sum.FinishReason == "" {
				sum.FinishReason = "stop"
			}
			fr := sum.FinishReason
			var u *relayUsage
			if sum.Usage != nil {
				u = &relayUsage{PromptTokens: sum.Usage.PromptTokens, CompletionTokens: sum.Usage.CompletionTokens, TotalTokens: sum.Usage.TotalTokens}
			}
			if err := frame(mk(relayDelta{}, &fr, u)); err != nil {
				return wfail(err)
			}
			if err := write([]byte("data: [DONE]\n\n")); err != nil {
				return wfail(err)
			}
			return sum, nil
		}
	}
}

// canFlush reports whether w, or a writer it wraps (Unwrap() http.ResponseWriter), can flush.
func canFlush(w http.ResponseWriter) bool {
	for i := 0; i < 16; i++ {
		switch w.(type) {
		case http.Flusher, interface{ FlushError() error }:
			return true
		}
		u, ok := w.(interface{ Unwrap() http.ResponseWriter })
		if !ok {
			return false
		}
		w = u.Unwrap()
	}
	return false
}

// errRelayWrite marks a failed downstream write (the client went away or is too slow).
var errRelayWrite = errors.New("ai: downstream write failed")

// ---------------------------------------------------------------------------------------------
// WebSocket chunk coalescer

// ChunkCoalescer batches deltas for the hub: it emits when CoalesceMaxBytes are buffered or
// the window since the first buffered delta has passed, whichever comes first, so a stream
// costs the hub at most about 20 commands per second for small deltas; a delta (or a buffer)
// of CoalesceMaxBytes or more is emitted at every Add, the "50 ms or 1 KiB" rule of [03], so a
// stream faster than about 20 KiB/s can exceed that rate. It has no goroutine: the owner selects on
// C() (or passes it to EventStream.NextOrTimer) and calls Flush when it fires.
//
// Text is emitted in order and complete; a chunk never ends inside a UTF-8 sequence. When emit
// returns an error the text is kept and merged into the next chunk (retried at the next
// window), never lost; ErrChunkBacklog stops a run whose sink refuses everything. Not safe
// for concurrent use.
type ChunkCoalescer struct {
	emit     func(string) error
	window   time.Duration
	maxBytes int
	timer    StreamTimer
	armed    bool
	buf      []byte
}

// NewChunkCoalescer returns a coalescer that calls emit with batched text. A nil clock is the
// system clock; non-positive window or maxBytes take the defaults (50 ms, 1 KiB).
func NewChunkCoalescer(clock StreamClock, window time.Duration, maxBytes int, emit func(string) error) *ChunkCoalescer {
	if clock == nil {
		clock = realStreamClock{}
	}
	if window <= 0 {
		window = CoalesceWindow
	}
	if maxBytes <= 0 {
		maxBytes = CoalesceMaxBytes
	}
	t := clock.NewTimer(window)
	t.Stop()
	return &ChunkCoalescer{emit: emit, window: window, maxBytes: maxBytes, timer: t}
}

// C is the channel of the window timer: it fires when buffered text is due. It never fires
// while nothing is buffered.
func (c *ChunkCoalescer) C() <-chan time.Time { return c.timer.C() }

// Add buffers delta and emits full chunks. It returns ErrChunkBacklog when emit has refused so
// much text that the buffer passed its bound.
func (c *ChunkCoalescer) Add(delta string) error {
	if delta == "" {
		return nil
	}
	c.buf = append(c.buf, delta...)
	if len(c.buf) >= c.maxBytes {
		_ = c.drain(false)
	}
	if len(c.buf) > coalesceMaxPending {
		return ErrChunkBacklog
	}
	c.arm()
	return nil
}

func (c *ChunkCoalescer) arm() {
	if len(c.buf) == 0 {
		c.timer.Stop()
		c.armed = false
		return
	}
	if !c.armed {
		c.timer.Reset(c.window)
		c.armed = true
	}
}

// drain emits the buffer in chunks of at most maxBytes (cut at rune boundaries); with all set
// it also emits the final partial chunk. A refused chunk stays buffered and ends the drain.
func (c *ChunkCoalescer) drain(all bool) error {
	for len(c.buf) > 0 && (all || len(c.buf) >= c.maxBytes) {
		n := min(len(c.buf), c.maxBytes)
		for n > 0 && n < len(c.buf) && !utf8.RuneStart(c.buf[n]) {
			n--
		}
		if n == 0 { // a rune longer than maxBytes: emit it whole
			n = min(len(c.buf), utf8.UTFMax)
			for n < len(c.buf) && !utf8.RuneStart(c.buf[n]) {
				n++
			}
		}
		if err := c.emit(string(c.buf[:n])); err != nil {
			return err
		}
		c.buf = c.buf[n:]
	}
	if len(c.buf) == 0 {
		c.buf = nil
	}
	return nil
}

// Flush emits everything buffered (the window fired, or the stream ended). On a refusal the
// text stays buffered, the window is re-armed and the error is returned.
func (c *ChunkCoalescer) Flush() error {
	c.armed = false
	err := c.drain(true)
	c.arm()
	return err
}

// Pending is the number of buffered bytes.
func (c *ChunkCoalescer) Pending() int { return len(c.buf) }

// Stop disarms the timer. Buffered text is dropped only if the owner does not Flush first.
func (c *ChunkCoalescer) Stop() { c.timer.Stop(); c.armed = false }

// DrainStream consumes es to its end, feeds each delta to co (nil: no coalescing) and returns
// the summary with the whole text. The window is flushed while the upstream is silent and the
// remainder at the end of the stream (also on error, so the text produced so far is not
// lost). maxBytes caps the collected content (ContentCap; zero means MaxRelayContentBytes).
// It takes ownership of es like RelaySSE: es is closed on return.
func DrainStream(ctx context.Context, es *EventStream, co *ChunkCoalescer, maxBytes int) (StreamSummary, error) {
	defer func() { _ = es.Close() }()
	if maxBytes <= 0 {
		maxBytes = MaxRelayContentBytes
	}
	var sum StreamSummary
	var text strings.Builder
	var tick <-chan time.Time
	if co != nil {
		tick = co.C()
		defer co.Stop()
	}
	finish := func(err error) (StreamSummary, error) {
		sum.Text = text.String()
		if co != nil {
			if ferr := co.Flush(); ferr != nil && err == nil {
				err = ferr
			}
		}
		return sum, err
	}
	for {
		ev, fired, err := es.NextOrTimer(ctx, tick)
		if err != nil {
			if errors.Is(err, io.EOF) {
				err = interrupted()
			}
			return finish(err)
		}
		if fired {
			_ = co.Flush() // a refusal is retried at the next window
			continue
		}
		switch ev.Kind {
		case StreamDelta:
			sum.note(ev)
			if text.Len()+len(ev.Delta) > maxBytes {
				return finish(tooLargeError())
			}
			text.WriteString(ev.Delta)
			sum.sent(ev.Delta, es.clk.Now())
			if co != nil {
				if err := co.Add(ev.Delta); err != nil {
					return finish(err)
				}
			}
		case StreamDone:
			sum.Done = true
			if sum.FinishReason == "" {
				sum.FinishReason = "stop"
			}
			return finish(nil)
		}
	}
}
