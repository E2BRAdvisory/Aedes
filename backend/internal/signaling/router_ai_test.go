package signaling

import (
	"context"
	"errors"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// Tests of translate.request and transcribe.request through the local handlers of RegisterAIHandlers (P3-T12). The
// router is the real one, the clients real WebSockets, the backend a script. Helpers carry the t12 prefix.

type t12Call struct {
	typ          protocol.MessageType
	roomID, peer string
	translate    protocol.TranslateRequest
	transcribe   protocol.TranscribeRequest
	ctx          context.Context
}

// t12Backend is a scripted AIBackend: every call is recorded and then run through fn.
type t12Backend struct {
	mu      sync.Mutex
	calls   []t12Call
	started chan struct{}
	fn      func(ctx context.Context, c t12Call) (any, error)
}

func newT12Backend() *t12Backend { return &t12Backend{started: make(chan struct{}, 32)} }

func (b *t12Backend) run(ctx context.Context, c t12Call) (any, error) {
	c.ctx = ctx
	b.mu.Lock()
	b.calls = append(b.calls, c)
	fn := b.fn
	b.mu.Unlock()
	b.started <- struct{}{}
	if fn == nil {
		return nil, nil
	}
	return fn(ctx, c)
}

func (b *t12Backend) Translate(ctx context.Context, roomID, peerID string, req protocol.TranslateRequest) (protocol.TranslateResult, error) {
	v, err := b.run(ctx, t12Call{typ: "translate.request", roomID: roomID, peer: peerID, translate: req})
	if err != nil {
		return protocol.TranslateResult{}, err
	}
	if r, ok := v.(protocol.TranslateResult); ok {
		return r, nil
	}
	return protocol.TranslateResult{Text: "tradotto", TargetLanguage: req.TargetLanguage}, nil
}

func (b *t12Backend) Transcribe(ctx context.Context, roomID, peerID string, req protocol.TranscribeRequest) (protocol.TranscribeResult, error) {
	v, err := b.run(ctx, t12Call{typ: "transcribe.request", roomID: roomID, peer: peerID, transcribe: req})
	if err != nil {
		return protocol.TranscribeResult{}, err
	}
	if r, ok := v.(protocol.TranscribeResult); ok {
		return r, nil
	}
	return protocol.TranscribeResult{Text: "ciao", Language: "it"}, nil
}

func (b *t12Backend) count() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return len(b.calls)
}

func (b *t12Backend) call(i int) t12Call {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.calls[i]
}

// waitStarted waits until n calls have begun.
func (b *t12Backend) waitStarted(t *testing.T, n int) {
	t.Helper()
	for range n {
		select {
		case <-b.started:
		case <-time.After(t07Wait):
			t.Fatal("the backend was not called")
		}
	}
}

// newT12AI is the t09 environment with the AI handlers registered on its router.
// t12Hold blocks until the context of the call ends, extra is closed (nil: never) or a few seconds pass: a test whose
// timer or Close never comes must fail, not hang on the cleanup that waits for the worker.
func t12Hold(ctx context.Context, extra <-chan struct{}) {
	select {
	case <-ctx.Done():
	case <-extra:
	case <-time.After(5 * time.Second):
	}
}

// t12Wait is t12Hold without a context.
func t12Wait(extra <-chan struct{}) {
	select {
	case <-extra:
	case <-time.After(5 * time.Second):
	}
}

func newT12AI(t *testing.T, be *t12Backend) *t09 {
	t.Helper()
	x := newT09(t)
	h, err := RegisterAIHandlers(x.rt, be, AIHandlerOptions{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(h.Close)
	return x
}

func t12Translate() protocol.TranslateRequest {
	return protocol.TranslateRequest{Text: "hello", TargetLanguage: "it"}
}

func t12Transcribe() protocol.TranscribeRequest {
	return protocol.TranscribeRequest{Audio: "AAAA", MimeType: "audio/webm;codecs=opus", DurationMs: 1500, Language: "it"}
}

func TestTranslateWS(t *testing.T) {
	be := newT12Backend()
	x := newT12AI(t, be)
	cl := x.join()
	id := cl.send("translate.request", t09Room, "", t12Translate())
	ack := cl.recvAck(id)
	if !ack.OK {
		t.Fatalf("ack = %+v", ack.Error)
	}
	if res := jtDecode[protocol.TranslateResult](t, ack.Result); res.Text != "tradotto" || res.TargetLanguage != "it" {
		t.Fatalf("result = %+v", res)
	}
	// who asks is the session's, not the payload's: the room of the envelope and the peerId of the session
	c := be.call(0)
	if c.roomID != t09Room || c.peer != cl.w.PeerID || c.translate != t12Translate() {
		t.Fatalf("backend call = %+v", c)
	}
	cl.requireQuiet()
}

func TestTranscribeWS(t *testing.T) {
	be := newT12Backend()
	x := newT12AI(t, be)
	cl := x.join()
	id := cl.send("transcribe.request", t09Room, "", t12Transcribe())
	ack := cl.recvAck(id)
	if !ack.OK {
		t.Fatalf("ack = %+v", ack.Error)
	}
	if res := jtDecode[protocol.TranscribeResult](t, ack.Result); res.Text != "ciao" || res.Language != "it" {
		t.Fatalf("result = %+v", res)
	}
	c := be.call(0)
	if c.roomID != t09Room || c.peer != cl.w.PeerID || c.transcribe.Audio != "AAAA" || c.transcribe.MimeType != "audio/webm" {
		t.Fatalf("backend call = %+v (the router normalises the mime type to its base)", c)
	}
}

// Without the registration the router answers translate.disabled / transcribe.disabled, as before.
func TestTranslateWSDisabledUntilRegistered(t *testing.T) {
	x := newT09(t)
	cl := x.join()
	id := cl.send("translate.request", t09Room, "", t12Translate())
	cl.wantFailure(id, protocol.CodeTranslateDisabled)
	id = cl.send("transcribe.request", t09Room, "", t12Transcribe())
	cl.wantFailure(id, protocol.CodeTranscribeDisabled)
}

// Only members ask: the router refuses before the handler runs.
func TestTranslateWSNeedsMembership(t *testing.T) {
	be := newT12Backend()
	x := newT12AI(t, be)
	cl := x.dial()
	id := cl.send("translate.request", t09Room, "", t12Translate())
	cl.wantFailure(id, protocol.CodeRoomNotJoined)
	cl.setMember(t09Waiting{t09Room})
	id = cl.send("transcribe.request", t09Room, "", t12Transcribe())
	cl.wantFailure(id, protocol.CodeRoomNotJoined)
	if be.count() != 0 {
		t.Fatalf("the backend was called %d times", be.count())
	}
}

// The work is not done on the reader: while a translation is running the same connection is served.
func TestTranslateWSDoesNotBlockTheReader(t *testing.T) {
	be := newT12Backend()
	release := make(chan struct{})
	be.fn = func(ctx context.Context, _ t12Call) (any, error) {
		t12Hold(ctx, release)
		return nil, nil
	}
	x := newT12AI(t, be)
	cl := x.join()
	id := cl.send("translate.request", t09Room, "", t12Translate())
	be.waitStarted(t, 1)
	pid := cl.send("session.ping", "", "", nil)
	if env := cl.recv(); env.AckOf != pid || env.Type != "session.pong" {
		t.Fatalf("got %s ackOf=%q while the translation runs, want the pong of the ping", env.Type, env.AckOf)
	}
	close(release)
	if ack := cl.recvAck(id); !ack.OK {
		t.Fatalf("ack = %+v", ack.Error)
	}
}

// Coded errors reach the client as they are, with their retry hint; anything else is internal and says nothing of itself.
func TestTranslateWSErrors(t *testing.T) {
	cases := []struct {
		name string
		err  error
		code protocol.ErrorCode
		ms   int64
	}{
		{"unsupported language", protocol.NewError(protocol.CodeTranslateUnsupportedLanguage, "targetLanguage", "unsupported language"), protocol.CodeTranslateUnsupportedLanguage, 0},
		{"rate limited with a hint", &protocol.CodedError{Code: protocol.CodeRateLimited, Message: "AI request rate exceeded", RetryAfterMs: 2500}, protocol.CodeRateLimited, 2500},
		{"upstream", protocol.NewError(protocol.CodeAIUpstreamUnavailable, "", "The AI provider is unreachable or failed."), protocol.CodeAIUpstreamUnavailable, 0},
		{"wrapped coded error", errors.Join(errors.New("context"), protocol.NewError(protocol.CodeTranslateDisabled, "", "translation is disabled")), protocol.CodeTranslateDisabled, 0},
		{"an uncoded error", errors.New("dial tcp 10.9.8.7:443: sk-SECRET-KEY refused"), protocol.CodeInternal, 0},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			be := newT12Backend()
			be.fn = func(context.Context, t12Call) (any, error) { return nil, tc.err }
			x := newT12AI(t, be)
			cl := x.join()
			id := cl.send("translate.request", t09Room, "", t12Translate())
			body := cl.wantFailure(id, tc.code)
			if body.RetryAfterMs != tc.ms {
				t.Fatalf("retryAfterMs = %d, want %d", body.RetryAfterMs, tc.ms)
			}
			for _, leak := range []string{"SECRET", "10.9.8.7", "dial tcp"} {
				if strings.Contains(body.Message, leak) || strings.Contains(x.logs.String(), leak) {
					t.Fatalf("%q leaked: message=%q", leak, body.Message)
				}
			}
		})
	}
}

func TestTranscribeWSErrors(t *testing.T) {
	be := newT12Backend()
	be.fn = func(context.Context, t12Call) (any, error) {
		return nil, protocol.NewError(protocol.CodeTranscribeBadAudio, "audio", "audio does not match its type")
	}
	x := newT12AI(t, be)
	cl := x.join()
	id := cl.send("transcribe.request", t09Room, "", t12Transcribe())
	if body := cl.wantFailure(id, protocol.CodeTranscribeBadAudio); body.Field != "audio" {
		t.Fatalf("body = %+v", body)
	}
	// the slot of the session is free again after a failure
	be.fn = nil
	id = cl.send("transcribe.request", t09Room, "", t12Transcribe())
	if ack := cl.recvAck(id); !ack.OK {
		t.Fatalf("ack = %+v", ack.Error)
	}
}

// A backend that panics fails its own request with internal and leaves the connection and the process alone.
func TestTranslateWSBackendPanic(t *testing.T) {
	be := newT12Backend()
	be.fn = func(context.Context, t12Call) (any, error) { panic("boom sk-SECRET") }
	x := newT12AI(t, be)
	cl := x.join()
	id := cl.send("translate.request", t09Room, "", t12Translate())
	cl.wantFailure(id, protocol.CodeInternal)
	if strings.Contains(x.logs.String(), "SECRET") {
		t.Fatalf("the panic value was logged: %s", x.logs.String())
	}
	cl.requireQuiet()
}

// 30 s for a translation, 35 s for a transcription, on the injected clock: the client gets one answer at the deadline,
// the call is cancelled, and what the backend returns later changes nothing.
func TestTranslateWSTimeout(t *testing.T) {
	for _, tc := range []struct {
		typ     protocol.MessageType
		payload any
		budget  time.Duration
	}{
		{"translate.request", t12Translate(), 30 * time.Second},
		{"transcribe.request", t12Transcribe(), 35 * time.Second},
	} {
		t.Run(string(tc.typ), func(t *testing.T) {
			be := newT12Backend()
			finish := make(chan struct{})
			var cancelled atomic.Bool
			be.fn = func(ctx context.Context, _ t12Call) (any, error) {
				t12Hold(ctx, nil)
				cancelled.Store(ctx.Err() != nil)
				t12Wait(finish)
				return nil, nil // a late success
			}
			x := newT12AI(t, be)
			cl := x.join()
			id := cl.send(tc.typ, t09Room, "", tc.payload)
			be.waitStarted(t, 1)
			x.clk.Advance(tc.budget - time.Second)
			cl.requireQuiet()
			x.clk.Advance(time.Second)
			cl.wantFailure(id, protocol.CodeAIUpstreamTimeout)
			t07Eventually(t, "the call is cancelled", cancelled.Load)
			close(finish)
			cl.requireQuiet() // no second answer
			// and the session can ask again
			be.fn = nil
			id = cl.send(tc.typ, t09Room, "", tc.payload)
			if ack := cl.recvAck(id); !ack.OK {
				t.Fatalf("ack = %+v", ack.Error)
			}
		})
	}
}

// At most two translations and one transcription at a time per session; the others are refused with server.busy and the
// backend never sees them. A slot comes back when a request ends.
func TestTranslateWSOneSessionCannotFloodTheBackend(t *testing.T) {
	be := newT12Backend()
	release := make(chan struct{})
	be.fn = func(ctx context.Context, _ t12Call) (any, error) {
		select {
		case <-release:
		case <-ctx.Done():
		}
		return nil, nil
	}
	x := newT12AI(t, be)
	cl := x.join()
	other := x.join()
	cl.send("translate.request", t09Room, "", t12Translate())
	cl.send("translate.request", t09Room, "", t12Translate())
	cl.send("transcribe.request", t09Room, "", t12Transcribe())
	be.waitStarted(t, 3)
	t3 := cl.send("translate.request", t09Room, "", t12Translate())
	cl.wantFailure(t3, protocol.CodeServerBusy)
	r2 := cl.send("transcribe.request", t09Room, "", t12Transcribe())
	cl.wantFailure(r2, protocol.CodeServerBusy)
	if be.count() != 3 {
		t.Fatalf("the backend was called %d times, want 3", be.count())
	}
	// another session has its own slots
	o1 := other.send("translate.request", t09Room, "", t12Translate())
	be.waitStarted(t, 1)
	close(release)
	for range 3 { // the three that were running, in whatever order they end
		got := cl.recv()
		if !t09Ack(t, got).OK {
			t.Fatalf("ack = %s", got.Payload)
		}
	}
	if ack := other.recvAck(o1); !ack.OK {
		t.Fatalf("ack = %+v", ack.Error)
	}
	// the slots are back
	id := cl.send("translate.request", t09Room, "", t12Translate())
	be.waitStarted(t, 1)
	if ack := cl.recvAck(id); !ack.OK {
		t.Fatalf("ack = %+v", ack.Error)
	}
}

// Close cancels the workers in flight, answers them server.shutting_down and waits for them; a request after Close is refused.
func TestTranslateWSClose(t *testing.T) {
	be := newT12Backend()
	be.fn = func(ctx context.Context, _ t12Call) (any, error) { t12Hold(ctx, nil); return nil, ctx.Err() }
	x := newT09(t)
	h, err := RegisterAIHandlers(x.rt, be, AIHandlerOptions{})
	if err != nil {
		t.Fatal(err)
	}
	cl := x.join()
	id := cl.send("translate.request", t09Room, "", t12Translate())
	be.waitStarted(t, 1)
	h.Close() // waits for the worker
	cl.wantFailure(id, protocol.CodeServerShuttingDown)
	id = cl.send("translate.request", t09Room, "", t12Translate())
	cl.wantFailure(id, protocol.CodeServerShuttingDown)
	if be.count() != 1 {
		t.Fatalf("the backend was called %d times", be.count())
	}
	h.Close() // idempotent
}

// The parent context of the handlers ends the workers too.
func TestTranslateWSParentContext(t *testing.T) {
	be := newT12Backend()
	be.fn = func(ctx context.Context, _ t12Call) (any, error) { t12Hold(ctx, nil); return nil, ctx.Err() }
	x := newT09(t)
	ctx, cancel := context.WithCancel(context.Background())
	h, err := RegisterAIHandlers(x.rt, be, AIHandlerOptions{Context: ctx})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(h.Close)
	cl := x.join()
	id := cl.send("translate.request", t09Room, "", t12Translate())
	be.waitStarted(t, 1)
	cancel()
	cl.wantFailure(id, protocol.CodeServerShuttingDown)
}

func TestRegisterAIHandlersNeedsARouterAndABackend(t *testing.T) {
	x := newT09(t)
	if _, err := RegisterAIHandlers(nil, newT12Backend(), AIHandlerOptions{}); !errors.Is(err, ErrAIHandlerOptions) {
		t.Fatalf("nil router: %v", err)
	}
	if _, err := RegisterAIHandlers(x.rt, nil, AIHandlerOptions{}); !errors.Is(err, ErrAIHandlerOptions) {
		t.Fatalf("nil backend: %v", err)
	}
}

// A request in flight when the connection drops is answered on the connection that resumes the session.
func TestTranscribeWSAnsweredAfterAResume(t *testing.T) {
	be := newT12Backend()
	release := make(chan struct{})
	be.fn = func(ctx context.Context, _ t12Call) (any, error) {
		select {
		case <-release:
		case <-ctx.Done():
		}
		return nil, nil
	}
	x := newT12AI(t, be)
	cl := x.join()
	id := cl.send("transcribe.request", t09Room, "", t12Transcribe())
	be.waitStarted(t, 1)
	x.drop(cl)
	cl2 := x.resume(cl.w.ResumeToken)
	close(release)
	if ack := cl2.recvAck(id); !ack.OK {
		t.Fatalf("ack = %+v", ack.Error)
	}
}
