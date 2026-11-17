// Package aitest is a scriptable fake OpenAI-compatible server for the tests of the AI gateway
// and for the end-to-end runs ([03] 7.1). It is a test fixture: production code never imports
// it, and it imports nothing from the Aedes packages.
//
// A Server answers /chat/completions (streamed and not), /models and /audio/transcriptions
// under a base path ("/v1" by default). Without a script it behaves like a healthy provider.
// Script gives an endpoint a list of Steps, consumed one per request (the last repeats), so
// "503, 503, then success" is Script(Chat, Status(503, ""), Status(503, ""), OK()).
// Every request is recorded for assertions: headers, body, multipart fields.
package aitest

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// Endpoint is a path below the base path.
type Endpoint string

// The endpoints of the fake.
const (
	Chat       Endpoint = "/chat/completions"
	Models     Endpoint = "/models"
	Transcribe Endpoint = "/audio/transcriptions"
)

// maxRecordedBody bounds what is kept of each request body.
const maxRecordedBody = 8 << 20

// Event is one element of a Server-Sent Events body.
type Event struct {
	// Data is written as "data: <Data>" (use DataJSON to build it).
	Data string
	// Comment is written as ": <Comment>" instead of data (keep-alives).
	Comment string
	// Raw is written verbatim instead of data (CRLF endings, multi-line data, huge lines).
	Raw string
	// Delay is waited before the event is written.
	Delay time.Duration
}

// Step is one scripted answer.
type Step struct {
	// Delay is waited before anything is written (the context of the request ends it early).
	Delay time.Duration
	// Status defaults to 200.
	Status int
	// Header is added to the response.
	Header map[string]string
	// ContentType defaults to application/json, or text/event-stream with Events.
	ContentType string
	// Body is the response body (ignored when Events or Huge is set).
	Body string
	// Events makes the answer a Server-Sent Events stream.
	Events []Event
	// OmitDone leaves out the closing "data: [DONE]" of a stream.
	OmitDone bool
	// Cut aborts the connection after the events, without ending the chunked body (a truncated stream).
	Cut bool
	// Huge makes the body this many filler bytes (after Body).
	Huge int
	// Hang never answers: the request waits until its context ends or the server closes.
	Hang bool

	healthy bool // OK(): the default answer of the endpoint
}

// Request is a recorded request.
type Request struct {
	Method   string
	Path     string // below the base path, e.g. "/chat/completions"
	RawQuery string
	Header   http.Header
	Body     []byte
	// Multipart is set for /audio/transcriptions.
	Multipart *Multipart
	At        time.Time
}

// Multipart is what the fake read of a transcription upload.
type Multipart struct {
	Fields          map[string]string
	FileName        string
	FileContentType string
	FileBytes       int
}

// JSON decodes the body as a JSON object (nil when it is not one).
func (r Request) JSON() map[string]any {
	var m map[string]any
	if json.Unmarshal(r.Body, &m) != nil {
		return nil
	}
	return m
}

// Server is the fake. Create it with New; it closes itself with the test.
type Server struct {
	// URL is the base URL a provider points at: http://127.0.0.1:port/v1.
	URL string
	// Root is the URL without the base path.
	Root string

	srv  *httptest.Server
	base string

	mu       sync.Mutex
	reqs     []Request
	scripts  map[Endpoint][]Step
	served   map[Endpoint]int
	reply    string
	text     string
	modelIDs []string

	done      chan struct{}
	closeOnce sync.Once
	cancelled atomic.Int64
	inflight  atomic.Int64
}

// Option configures New.
type Option func(*Server)

// WithBasePath sets the base path (default "/v1"; "" serves at the root).
func WithBasePath(p string) Option { return func(s *Server) { s.base = p } }

// WithReply sets the text the default chat answer says.
func WithReply(text string) Option { return func(s *Server) { s.reply = text } }

// WithModels sets the ids the default /models answer lists.
func WithModels(ids ...string) Option { return func(s *Server) { s.modelIDs = ids } }

// WithTranscript sets the text the default transcription answer returns.
func WithTranscript(text string) Option { return func(s *Server) { s.text = text } }

// New starts a fake server and registers its shutdown with t.
func New(t testing.TB, opts ...Option) *Server {
	t.Helper()
	s := &Server{
		base: "/v1", scripts: map[Endpoint][]Step{}, served: map[Endpoint]int{}, done: make(chan struct{}),
		reply: "Hello from the fake server", text: "hello world", modelIDs: []string{"fake-model", "fake-model-large"},
	}
	for _, o := range opts {
		o(s)
	}
	s.srv = httptest.NewServer(http.HandlerFunc(s.handle))
	s.Root = s.srv.URL
	s.URL = s.srv.URL + s.base
	t.Cleanup(s.Close)
	return s
}

// Close stops the server: hanging and streaming handlers are released, connections closed.
// It is idempotent.
func (s *Server) Close() {
	s.closeOnce.Do(func() {
		close(s.done)
		s.srv.CloseClientConnections()
		s.srv.Close()
	})
}

// Script sets the steps of an endpoint and resets its counter. Without steps the endpoint
// answers like a healthy provider.
func (s *Server) Script(e Endpoint, steps ...Step) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.scripts[e] = append([]Step(nil), steps...)
	s.served[e] = 0
}

// Requests returns a copy of the recorded requests, oldest first, for one endpoint or (with
// no argument) all of them.
func (s *Server) Requests(e ...Endpoint) []Request {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []Request
	for _, r := range s.reqs {
		if len(e) == 0 || matches(r.Path, e) {
			out = append(out, r.clone())
		}
	}
	return out
}

func matches(path string, es []Endpoint) bool {
	for _, e := range es {
		if path == string(e) {
			return true
		}
	}
	return false
}

func (r Request) clone() Request {
	r.Header = r.Header.Clone()
	r.Body = append([]byte(nil), r.Body...)
	if r.Multipart != nil {
		m := *r.Multipart
		f := make(map[string]string, len(m.Fields))
		for k, v := range m.Fields {
			f[k] = v
		}
		m.Fields = f
		r.Multipart = &m
	}
	return r
}

// Count is the number of requests received for an endpoint.
func (s *Server) Count(e Endpoint) int { return len(s.Requests(e)) }

// Reset forgets the recorded requests and the scripts.
func (s *Server) Reset() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.reqs = nil
	s.scripts = map[Endpoint][]Step{}
	s.served = map[Endpoint]int{}
}

// Cancelled is the number of requests whose context ended while the fake was still answering
// (a client that went away, a timeout, a closed stream).
func (s *Server) Cancelled() int { return int(s.cancelled.Load()) }

// InFlight is the number of requests being handled now.
func (s *Server) InFlight() int { return int(s.inflight.Load()) }

// WaitCancelled waits until at least n requests were cancelled, or the timeout passes.
func (s *Server) WaitCancelled(n int, timeout time.Duration) bool {
	return waitFor(timeout, func() bool { return s.Cancelled() >= n })
}

// WaitIdle waits until no request is in flight, or the timeout passes.
func (s *Server) WaitIdle(timeout time.Duration) bool {
	return waitFor(timeout, func() bool { return s.InFlight() == 0 })
}

func waitFor(timeout time.Duration, cond func() bool) bool {
	deadline := time.Now().Add(timeout)
	for !cond() {
		if time.Now().After(deadline) {
			return false
		}
		time.Sleep(time.Millisecond)
	}
	return true
}

// ---------------------------------------------------------------------------------------------
// Step constructors

// OK is a healthy answer: the default behaviour of the endpoint.
func OK() Step { return Step{healthy: true} }

// Status answers with a status and a raw body (JSON content type).
func Status(code int, body string) Step { return Step{Status: code, Body: body} }

// JSONError answers like an OpenAI-style error.
func JSONError(code int, message string) Step {
	b, _ := json.Marshal(map[string]any{"error": map[string]any{"message": message, "type": "invalid_request_error"}})
	return Step{Status: code, Body: string(b)}
}

// JSONErrorCode is JSONError with a machine code (for example "content_filter").
func JSONErrorCode(code int, errCode, message string) Step {
	b, _ := json.Marshal(map[string]any{"error": map[string]any{"message": message, "code": errCode}})
	return Step{Status: code, Body: string(b)}
}

// HTMLPage answers with an HTML error page (a proxy or a gateway in front of the upstream).
func HTMLPage(code int, title string) Step {
	return Step{Status: code, ContentType: "text/html; charset=utf-8",
		Body: "<!DOCTYPE html><html><head><title>" + title + "</title><style>body{color:red}</style></head>" +
			"<body><script>alert(1)</script><h1>" + title + "</h1><p>Please try again later.</p></body></html>"}
}

// RetryAfter answers with a status and a Retry-After header (seconds or an HTTP date).
func RetryAfter(code int, value string) Step {
	return Step{Status: code, Header: map[string]string{"Retry-After": value}, Body: `{"error":{"message":"slow down"}}`}
}

// Redirect answers with a 3xx and a Location.
func Redirect(code int, location string) Step {
	return Step{Status: code, Header: map[string]string{"Location": location}}
}

// Delayed returns the step with a delay before the answer.
func Delayed(d time.Duration, s Step) Step { s.Delay = d; return s }

// Hang never answers.
func Hang() Step { return Step{Hang: true} }

// HugeBody answers 200 with n filler bytes.
func HugeBody(n int) Step { return Step{Huge: n} }

// MalformedJSON answers 200 with a body that is not JSON.
func MalformedJSON() Step { return Step{Body: `{"choices": [ {"message": `} }

// Stream answers with a streamed completion of the given text pieces, a usage chunk and [DONE].
func Stream(pieces ...string) Step { return Step{Events: DeltaEvents(pieces...)} }

// TruncatedStream sends the pieces and then drops the connection: no [DONE], no chunk end.
func TruncatedStream(pieces ...string) Step {
	return Step{Events: DeltaEvents(pieces...)[:len(pieces)], OmitDone: true, Cut: true}
}

// DeltaEvents builds the chunk events of a streamed completion: one delta per piece, then a
// finish chunk and a usage chunk.
func DeltaEvents(pieces ...string) []Event {
	var ev []Event
	for i, p := range pieces {
		delta := map[string]any{"content": p}
		if i == 0 {
			delta["role"] = "assistant"
		}
		ev = append(ev, Event{Data: dataJSON(map[string]any{
			"id": "chatcmpl-fake", "object": "chat.completion.chunk", "model": "fake-model",
			"choices": []any{map[string]any{"index": 0, "delta": delta, "finish_reason": nil}},
		})})
	}
	ev = append(ev, Event{Data: dataJSON(map[string]any{
		"id": "chatcmpl-fake", "object": "chat.completion.chunk", "model": "fake-model",
		"choices": []any{map[string]any{"index": 0, "delta": map[string]any{}, "finish_reason": "stop"}},
	})}, Event{Data: dataJSON(map[string]any{
		"id": "chatcmpl-fake", "object": "chat.completion.chunk", "model": "fake-model", "choices": []any{},
		"usage": map[string]any{"prompt_tokens": 7, "completion_tokens": len(pieces), "total_tokens": 7 + len(pieces)},
	})})
	return ev
}

// DataJSON marshals v for Event.Data.
func DataJSON(v any) string { return dataJSON(v) }

func dataJSON(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}

// ---------------------------------------------------------------------------------------------
// Handler

func (s *Server) handle(w http.ResponseWriter, r *http.Request) {
	s.inflight.Add(1)
	defer s.inflight.Add(-1)

	path := strings.TrimPrefix(r.URL.Path, s.base)
	ep := Endpoint(path)
	rec := Request{Method: r.Method, Path: path, RawQuery: r.URL.RawQuery, Header: r.Header.Clone(), At: time.Now()}
	body, _ := io.ReadAll(io.LimitReader(r.Body, maxRecordedBody))
	rec.Body = body
	if ep == Transcribe {
		rec.Multipart = parseMultipart(r.Header.Get("Content-Type"), body)
	}
	s.mu.Lock()
	s.reqs = append(s.reqs, rec)
	step, scripted := s.nextStep(ep)
	s.mu.Unlock()

	if !strings.HasPrefix(r.URL.Path, s.base) || (ep != Chat && ep != Models && ep != Transcribe) {
		http.NotFound(w, r)
		return
	}
	if !scripted {
		step = s.defaultStep(ep, rec)
	} else if step.healthy { // OK(), possibly delayed or with headers: the default answer
		d := s.defaultStep(ep, rec)
		d.Delay = step.Delay
		d.Header = step.Header
		step = d
	}
	s.play(w, r, step)
}

// nextStep consumes the next scripted step of ep. Callers hold s.mu.
func (s *Server) nextStep(ep Endpoint) (Step, bool) {
	steps := s.scripts[ep]
	if len(steps) == 0 {
		return Step{}, false
	}
	i := s.served[ep]
	s.served[ep] = i + 1
	if i >= len(steps) {
		i = len(steps) - 1
	}
	return steps[i], true
}

func parseMultipart(contentType string, body []byte) *Multipart {
	mt, params, err := mime.ParseMediaType(contentType)
	if err != nil || !strings.HasPrefix(mt, "multipart/") {
		return nil
	}
	m := &Multipart{Fields: map[string]string{}}
	mr := multipart.NewReader(bytes.NewReader(body), params["boundary"])
	for {
		p, err := mr.NextPart()
		if err != nil {
			break
		}
		data, _ := io.ReadAll(p)
		if p.FileName() != "" {
			m.FileName, m.FileContentType, m.FileBytes = p.FileName(), p.Header.Get("Content-Type"), len(data)
			continue
		}
		m.Fields[p.FormName()] = string(data)
	}
	return m
}

// defaultStep is the answer of a healthy provider.
func (s *Server) defaultStep(ep Endpoint, rec Request) Step {
	switch ep {
	case Models:
		data := make([]any, 0, len(s.modelIDs))
		for _, id := range s.modelIDs {
			data = append(data, map[string]any{"id": id, "object": "model", "owned_by": "fake"})
		}
		return Step{Body: dataJSON(map[string]any{"object": "list", "data": data})}
	case Transcribe:
		return Step{Body: dataJSON(map[string]any{
			"text": s.text, "language": "en", "duration": 1.5,
			"segments": []any{map[string]any{"start": 0.0, "end": 1.5, "text": s.text, "avg_logprob": -0.1, "no_speech_prob": 0.01}},
		})}
	default:
		req := rec.JSON()
		if stream, _ := req["stream"].(bool); stream {
			return Step{Events: DeltaEvents(strings.SplitAfter(s.reply, " ")...)}
		}
		model, _ := req["model"].(string)
		return Step{Body: dataJSON(map[string]any{
			"id": "chatcmpl-fake", "object": "chat.completion", "model": model,
			"choices": []any{map[string]any{"index": 0, "message": map[string]any{"role": "assistant", "content": s.reply}, "finish_reason": "stop"}},
			"usage":   map[string]any{"prompt_tokens": 7, "completion_tokens": 5, "total_tokens": 12},
		})}
	}
}

// sleep waits d, ending early when the request context ends or the server closes. It reports
// whether the full time passed.
func (s *Server) sleep(ctx context.Context, d time.Duration) bool {
	if d <= 0 {
		return true
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-t.C:
		return true
	case <-ctx.Done():
		s.cancelled.Add(1)
		return false
	case <-s.done:
		return false
	}
}

func (s *Server) play(w http.ResponseWriter, r *http.Request, st Step) {
	ctx := r.Context()
	if st.Hang {
		select {
		case <-ctx.Done():
			s.cancelled.Add(1)
		case <-s.done:
		}
		return
	}
	if !s.sleep(ctx, st.Delay) {
		return
	}
	for k, v := range st.Header {
		w.Header().Set(k, v)
	}
	status := st.Status
	if status == 0 {
		status = http.StatusOK
	}
	ctype := st.ContentType
	if ctype == "" {
		ctype = "application/json"
		if st.Events != nil {
			ctype = "text/event-stream"
		}
	}
	if status < 300 || status >= 400 || st.Body != "" {
		w.Header().Set("Content-Type", ctype)
	}
	if st.Events != nil {
		w.Header().Set("Cache-Control", "no-cache")
	}
	w.WriteHeader(status)
	rc := http.NewResponseController(w)
	switch {
	case st.Events != nil:
		s.playEvents(w, rc, ctx, st)
	case st.Huge > 0:
		_, _ = io.WriteString(w, st.Body)
		chunk := bytes.Repeat([]byte("x"), 32<<10)
		for left := st.Huge; left > 0; {
			n := min(left, len(chunk))
			if _, err := w.Write(chunk[:n]); err != nil {
				return
			}
			left -= n
		}
	default:
		_, _ = io.WriteString(w, st.Body)
	}
}

func (s *Server) playEvents(w http.ResponseWriter, rc *http.ResponseController, ctx context.Context, st Step) {
	_ = rc.Flush()
	write := func(text string) bool {
		if _, err := io.WriteString(w, text); err != nil {
			return false
		}
		return rc.Flush() == nil
	}
	for _, ev := range st.Events {
		if !s.sleep(ctx, ev.Delay) {
			return
		}
		var text string
		switch {
		case ev.Raw != "":
			text = ev.Raw
		case ev.Comment != "":
			text = ": " + ev.Comment + "\n\n"
		default:
			text = "data: " + ev.Data + "\n\n"
		}
		if !write(text) {
			s.cancelled.Add(1)
			return
		}
	}
	if st.Cut {
		panic(http.ErrAbortHandler) // drops the connection mid-body: the client sees an unexpected EOF
	}
	if !st.OmitDone {
		write("data: [DONE]\n\n")
	}
}
