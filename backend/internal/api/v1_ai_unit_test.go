package api

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/ai"
	"github.com/E2BRAdvisory/aedes/backend/internal/ai/aitest"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// ---- the read deadline of a body ----------------------------------------------------------------------

// ai11DeadlineWriter records the read deadlines that http.ResponseController sets on it.
type ai11DeadlineWriter struct {
	*httptest.ResponseRecorder
	mu    sync.Mutex
	calls []time.Time
}

func (w *ai11DeadlineWriter) SetReadDeadline(t time.Time) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.calls = append(w.calls, t)
	return nil
}

func (w *ai11DeadlineWriter) deadlines() []time.Time {
	w.mu.Lock()
	defer w.mu.Unlock()
	return append([]time.Time(nil), w.calls...)
}

// brokenReader returns data and then err.
type brokenReader struct {
	data string
	err  error
}

func (r *brokenReader) Read(p []byte) (int, error) {
	if r.data == "" {
		return 0, r.err
	}
	n := copy(p, r.data)
	r.data = r.data[n:]
	return n, nil
}

func TestAIEndpointsBodyDeadline(t *testing.T) {
	t.Run("armed at the start, lifted at the end of the body, once", func(t *testing.T) {
		w := &ai11DeadlineWriter{ResponseRecorder: httptest.NewRecorder()}
		r := httptest.NewRequest(http.MethodPost, "/x", strings.NewReader("hello"))
		before := time.Now()
		b := armBodyDeadline(w, r, 15*time.Second)
		after := time.Now()
		d := w.deadlines()
		if len(d) != 1 || d[0].Before(before.Add(15*time.Second)) || d[0].After(after.Add(15*time.Second)) {
			t.Fatalf("deadlines after arming = %v, want one at now+15s", d)
		}
		if got, err := io.ReadAll(r.Body); err != nil || string(got) != "hello" {
			t.Fatalf("body = %q, %v", got, err)
		}
		d = w.deadlines()
		if len(d) != 2 || !d[1].IsZero() {
			t.Fatalf("the deadline must be lifted (zero time) when the body is read to its end: %v", d)
		}
		b.lift()
		if n := len(w.deadlines()); n != 2 {
			t.Errorf("lifting twice made %d calls, want it to happen once", n)
		}
	})
	t.Run("the handler can lift it before it answers", func(t *testing.T) {
		w := &ai11DeadlineWriter{ResponseRecorder: httptest.NewRecorder()}
		r := httptest.NewRequest(http.MethodPost, "/x", strings.NewReader("hello"))
		armBodyDeadline(w, r, time.Second).lift()
		if d := w.deadlines(); len(d) != 2 || !d[1].IsZero() {
			t.Errorf("deadlines = %v", d)
		}
	})
	t.Run("a deadline that fires closes the connection and is not lifted", func(t *testing.T) {
		w := &ai11DeadlineWriter{ResponseRecorder: httptest.NewRecorder()}
		r := httptest.NewRequest(http.MethodPost, "/x", nil)
		r.Body = io.NopCloser(&brokenReader{data: "par", err: os.ErrDeadlineExceeded})
		armBodyDeadline(w, r, time.Second)
		if _, err := io.ReadAll(r.Body); !errors.Is(err, os.ErrDeadlineExceeded) {
			t.Fatalf("err = %v", err)
		}
		if w.Header().Get("Connection") != "close" {
			t.Error("a client that trickles its body must not keep the connection")
		}
		if d := w.deadlines(); len(d) != 1 {
			t.Errorf("deadlines = %v: the armed one must stay so that what is left to discard is bounded", d)
		}
	})
	t.Run("a writer without deadline support passes through", func(t *testing.T) {
		w := httptest.NewRecorder()
		r := httptest.NewRequest(http.MethodPost, "/x", strings.NewReader("hello"))
		if armBodyDeadline(w, r, time.Second) != nil {
			t.Error("a writer that cannot take a deadline must not be wrapped")
		}
		if b, err := io.ReadAll(r.Body); err != nil || string(b) != "hello" {
			t.Errorf("body = %q, %v", b, err)
		}
	})
}

// Every route arms the read deadline of its body before any gate, with its own value, and keeps it armed whenever
// the request is refused without its body having been read to the end: net/http discards what is left of the body
// before it answers, and that discard must be bounded (the global deadline skips /api/v1/ai).
func TestAIEndpointsBodyDeadlineIsTheFirstGate(t *testing.T) {
	e := ai11New(t, ai11Opts{})
	h := ai11Handler(t, ai11Deps(t))
	want := map[string]time.Duration{
		AIProvidersPath: aiJSONBodyDeadline, AIModelsPath: aiJSONBodyDeadline, AIChatPath: aiJSONBodyDeadline, AITestPath: aiJSONBodyDeadline,
		AITranslatePath: aiJSONBodyDeadline, AISummarizePath: aiSummarizeBodyDeadline, AITranscribePath: aiTranscribeBodyDeadline,
	}
	for _, rt := range ai11Routes {
		t.Run(rt.method+" "+rt.pattern, func(t *testing.T) {
			// no token, a body that is never sent in full: refused by the first gate, the deadline is armed and stays
			w := &ai11DeadlineWriter{ResponseRecorder: httptest.NewRecorder()}
			r := httptest.NewRequest(rt.method, rt.path, io.NopCloser(&brokenReader{data: "par", err: os.ErrDeadlineExceeded}))
			before := time.Now()
			h.ServeHTTP(w, r)
			d := w.deadlines()
			if w.Code != http.StatusUnauthorized {
				t.Fatalf("status %d, want 401", w.Code)
			}
			if len(d) != 1 || d[0].Before(before.Add(want[rt.pattern])) || d[0].After(time.Now().Add(want[rt.pattern])) {
				t.Fatalf("deadlines = %v, want one armed at now+%v and never lifted by the refusal", d, want[rt.pattern])
			}

			// a valid token, a refusal before the body (wrong content type): still armed
			w = &ai11DeadlineWriter{ResponseRecorder: httptest.NewRecorder()}
			r = httptest.NewRequest(rt.method, rt.path, strings.NewReader("partial body"))
			r.Header.Set("Content-Type", "text/plain")
			r.Header.Set("Authorization", "Bearer "+e.token())
			h2 := ai11Handler(t, e.opts)
			h2.ServeHTTP(w, r)
			if d := w.deadlines(); len(d) != 1 || (rt.method == http.MethodPost && w.Code/100 != 4) {
				t.Errorf("request with a token: status %d, deadlines %v, want one deadline, still armed (and a 4xx for a POST)", w.Code, d)
			}
		})
	}

	t.Run("the body read to its end lifts it, and a failure in the middle does not", func(t *testing.T) {
		hh := ai11Handler(t, e.opts)
		post := func(path, body string) *ai11DeadlineWriter {
			w := &ai11DeadlineWriter{ResponseRecorder: httptest.NewRecorder()}
			r := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
			r.Header.Set("Content-Type", "application/json")
			r.Header.Set("Authorization", "Bearer "+e.token())
			hh.ServeHTTP(w, r)
			return w
		}
		// a complete body: armed, then lifted exactly once, before the answer
		w := post(AITranslatePath, `{"text":"hi","targetLanguage":"it","sourceLanguage":"it"}`)
		if d := w.deadlines(); w.Code != 200 || len(d) != 2 || !d[1].IsZero() {
			t.Errorf("complete body: status %d deadlines %v", w.Code, d)
		}
		// an unknown field ends the decoding before the end of the body: stays armed
		w = post(AITranslatePath, `{"text":"hi","bogus":1}`)
		if d := w.deadlines(); w.Code != 400 || len(d) != 1 {
			t.Errorf("failure in the middle: status %d deadlines %v, want 400 and the deadline still armed", w.Code, d)
		}
	})

	t.Run("the hook replaces the values", func(t *testing.T) {
		o := e.opts
		o.BodyDeadline = 123 * time.Millisecond
		w := &ai11DeadlineWriter{ResponseRecorder: httptest.NewRecorder()}
		r := httptest.NewRequest(http.MethodPost, AIChatPath, strings.NewReader("x"))
		before := time.Now()
		ai11Handler(t, o).ServeHTTP(w, r)
		if d := w.deadlines(); len(d) != 1 || d[0].After(before.Add(time.Second)) {
			t.Errorf("deadlines = %v", d)
		}
	})
}

// ai11Handler mounts the AI routes with o on a fresh router and returns it as a handler.
func ai11Handler(t *testing.T, o AIOptions) http.Handler {
	t.Helper()
	rt := NewRouter(Options{Guard: NewGuard(config.APIConfig{Enabled: true}, nil)})
	RegisterAI(rt, o)
	return rt.Handler()
}

// ---- the BYOK headers ---------------------------------------------------------------------------------

func TestAIEndpointsDropBYOKHeaders(t *testing.T) {
	var seen http.Header
	h := dropBYOKHeaders(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) { seen = r.Header.Clone() }))
	r := httptest.NewRequest(http.MethodGet, "/x", nil)
	r.Header.Set(ai.HeaderBYOKKey, ai11BYOKKey)
	r.Header.Set(ai.HeaderBYOKBaseURL, "https://example.com/v1")
	r.Header.Set("X-Other", "kept")
	h.ServeHTTP(httptest.NewRecorder(), r)
	if seen.Get(ai.HeaderBYOKKey) != "" || seen.Get(ai.HeaderBYOKBaseURL) != "" || seen.Get("X-Other") != "kept" {
		t.Errorf("headers seen downstream = %v", seen)
	}
}

// The key of a request is in no answer and no log line, on any route and at any gate that can refuse the request.
func TestAIEndpointsBYOKKeyNeverLeaks(t *testing.T) {
	for _, rt := range ai11Routes {
		t.Run(rt.method+" "+rt.pattern, func(t *testing.T) {
			e := ai11New(t, ai11Opts{})
			do := func(tok string, hdr []string) ai11Reply {
				body := `{"messages":[{"role":"user","content":"hi"}],"model":"m","captions":[{"speaker_name":"a","text":"b","ts":1}],"text":"hi","targetLanguage":"it"}`
				if rt.method == http.MethodGet {
					return e.get(rt.path, tok, hdr...)
				}
				if rt.pattern == AITranscribePath {
					return e.transcribe(tok, hdr, ai11File(100), ai11Part{name: "model", data: []byte("m")})
				}
				return e.postJSON(rt.path, tok, body, hdr...)
			}
			good := ai11BYOK(e)
			bad := []string{ai.HeaderBYOKBaseURL, "ftp://example.invalid", ai.HeaderBYOKKey, ai11BYOKKey}
			badKey := []string{ai.HeaderBYOKBaseURL, e.srv.URL, ai.HeaderBYOKKey, ai11BYOKKey + " with space"}
			var replies []ai11Reply
			replies = append(replies, do("", good), do("garbage", good), do(e.token(), bad), do(e.token(), badKey), do(e.token(), good))
			e.update(func(c *config.AIConfig) { c.Enabled = false })
			replies = append(replies, do(e.token(), good))
			e.update(func(c *config.AIConfig) { c.Enabled = true })
			e.srv.Script(ai11Endpoint(rt.pattern), aitest.JSONError(500, "upstream says "+ai11BYOKKey))
			replies = append(replies, do(e.token(), good))
			for i, r := range replies {
				if strings.Contains(r.Body, ai11BYOKKey) || strings.Contains(headerText(r.Header), ai11BYOKKey) {
					t.Errorf("reply %d carries the key: %d %s", i, r.Status, ai11Clip(r.Body))
				}
			}
			if lg := e.log.String(); strings.Contains(lg, ai11BYOKKey) || strings.Contains(lg, "with space") {
				t.Errorf("the log carries the key:\n%s", lg)
			}
		})
	}
}

// ---- the event stream of the summary ------------------------------------------------------------------

// ai11StreamWriter is a flushing ResponseWriter that keeps what is written and says when a ping goes out.
type ai11StreamWriter struct {
	mu      sync.Mutex
	header  http.Header
	status  int
	buf     strings.Builder
	failAt  int // the Write that fails (1-based), 0 never
	writes  int
	pinged  chan struct{}
	flushes int
}

func newAI11StreamWriter() *ai11StreamWriter {
	return &ai11StreamWriter{header: http.Header{}, pinged: make(chan struct{}, 16)}
}

func (w *ai11StreamWriter) Header() http.Header { return w.header }
func (w *ai11StreamWriter) WriteHeader(code int) {
	w.mu.Lock()
	w.status = code
	w.mu.Unlock()
}

func (w *ai11StreamWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.writes++
	if w.failAt > 0 && w.writes >= w.failAt {
		return 0, errors.New("broken pipe")
	}
	w.buf.Write(p)
	if strings.HasPrefix(string(p), ": ping") {
		w.pinged <- struct{}{}
	}
	return len(p), nil
}

func (w *ai11StreamWriter) Flush() {
	w.mu.Lock()
	w.flushes++
	w.mu.Unlock()
}

func (w *ai11StreamWriter) body() string {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.buf.String()
}

func TestAIEndpointsSSEWriter(t *testing.T) {
	ctx := context.Background()
	t.Run("the frames", func(t *testing.T) {
		w := newAI11StreamWriter()
		s := newAISSE(w, "m1", "req-9", true, time.Hour, nil)
		if s.started() {
			t.Fatal("started before the first write")
		}
		if err := s.delta(ctx, ""); err != nil || s.started() {
			t.Fatalf("an empty delta must write nothing: %v", err)
		}
		if err := s.delta(ctx, "Hello"); err != nil {
			t.Fatal(err)
		}
		if err := s.finish(ctx, "stop", &aiChatUsage{PromptTokens: 3, CompletionTokens: 2, TotalTokens: 5}); err != nil {
			t.Fatal(err)
		}
		s.stop()
		data, comments := ai11Frames(w.body())
		if len(comments) != 1 || comments[0] != "ok" || len(data) != 4 || data[3] != "[DONE]" {
			t.Fatalf("frames = %q / %q", data, comments)
		}
		if !strings.Contains(data[0], `"delta":{"role":"assistant","content":""}`) || !strings.Contains(data[1], `"delta":{"content":"Hello"}`) ||
			!strings.Contains(data[2], `"finish_reason":"stop"`) || !strings.Contains(data[2], `"total_tokens":5`) || !strings.Contains(data[1], `"finish_reason":null`) {
			t.Errorf("chunks = %q", data)
		}
		if w.status != 200 || w.header.Get("Content-Type") != "text/event-stream; charset=utf-8" || w.header.Get("Connection") != "keep-alive" || w.flushes == 0 {
			t.Errorf("status %d headers %v flushes %d", w.status, w.header, w.flushes)
		}
	})
	t.Run("a heartbeat only after a quiet interval", func(t *testing.T) {
		w := newAI11StreamWriter()
		ticks := make(chan time.Time)
		s := newAISSE(w, "m", "r", false, time.Hour, func(time.Duration) (<-chan time.Time, func()) { return ticks, func() {} })
		if err := s.start(ctx); err != nil {
			t.Fatal(err)
		}
		ticks <- time.Now() // the stream wrote a moment ago: not quiet
		ticks <- time.Now() // accepted only after the first was handled
		select {
		case <-w.pinged:
			t.Fatal("a ping went out although the stream was not quiet")
		default:
		}
		s.stop()
	})
	t.Run("a quiet stream is pinged, and nothing is written after stop", func(t *testing.T) {
		w := newAI11StreamWriter()
		ticks := make(chan time.Time)
		s := newAISSE(w, "m", "r", false, time.Nanosecond, func(time.Duration) (<-chan time.Time, func()) { return ticks, func() {} })
		if err := s.start(ctx); err != nil {
			t.Fatal(err)
		}
		ticks <- time.Now()
		<-w.pinged
		s.stop()
		select {
		case ticks <- time.Now():
			t.Fatal("the heartbeat is still running after stop")
		default:
		}
		before := w.body()
		if w.body() != before {
			t.Error("bytes written after stop")
		}
	})
	t.Run("a failed write kills the stream", func(t *testing.T) {
		w := newAI11StreamWriter()
		w.failAt = 3 // ": ok" and the role chunk go out, the first delta does not
		s := newAISSE(w, "m", "r", false, time.Hour, nil)
		if err := s.delta(ctx, "a"); err == nil {
			t.Fatal("a failed write must be reported")
		}
		if err := s.delta(ctx, "b"); err == nil {
			t.Error("a dead stream must keep refusing")
		}
		if err := s.finish(ctx, "stop", nil); err == nil {
			t.Error("a dead stream cannot finish")
		}
		s.stop()
		if strings.Contains(w.body(), "[DONE]") {
			t.Errorf("body = %q", w.body())
		}
	})
	t.Run("a failure is one error frame and no [DONE]", func(t *testing.T) {
		w := newAI11StreamWriter()
		s := newAISSE(w, "m", "req-7", false, time.Hour, nil)
		if err := s.start(ctx); err != nil {
			t.Fatal(err)
		}
		s.fail(ai.MapError(&ai.UpstreamError{Code: protocol.CodeAIUpstreamTimeout, Reason: ai.ReasonIdle}), "req-7")
		s.stop()
		data, _ := ai11Frames(w.body())
		last := data[len(data)-1]
		if !strings.HasPrefix(last, `{"error":{"code":"ai.upstream_timeout"`) || !strings.Contains(last, `"details":{"reason":"idle"}`) ||
			!strings.Contains(last, `"requestId":"req-7"`) || strings.Contains(w.body(), "[DONE]") {
			t.Errorf("body = %q", w.body())
		}
	})
	t.Run("a cancelled run says nothing", func(t *testing.T) {
		w := newAI11StreamWriter()
		s := newAISSE(w, "m", "r", false, time.Hour, nil)
		if err := s.start(ctx); err != nil {
			t.Fatal(err)
		}
		before := w.body()
		s.fail(ai.MapError(context.Canceled), "r")
		s.stop()
		if w.body() != before {
			t.Errorf("the client is gone: nothing may be written, got %q", w.body()[len(before):])
		}
	})
}

// ai11Endpoint is the upstream endpoint a route ends up calling (when it calls one).
func ai11Endpoint(pattern string) aitest.Endpoint {
	switch pattern {
	case AITranscribePath:
		return aitest.Transcribe
	case AIProvidersPath, AIModelsPath:
		return aitest.Models
	}
	return aitest.Chat
}

// The deadline is lifted only when the body has been read up to its EOF, on every route that reads a body. A body
// that is complete as far as the handler can tell but that the client declared longer (Content-Length larger than
// what it sends, a chunked body without its terminator) must not get the deadline lifted: it would be answered after
// net/http had discarded the rest of it, without limit.
func TestAIEndpointsBodyDeadlineIsLiftedOnlyAtEOF(t *testing.T) {
	e := ai11New(t, ai11Opts{})
	multipart, mpType := ai11Multipart(t, ai11File(100))
	routes := []struct {
		name, path, ctype, body string
	}{
		{"chat", AIChatPath, "application/json", `{"messages":[{"role":"user","content":"hi"}]}`},
		{"test", AITestPath, "application/json", `{"probe":"models"}`},
		{"translate", AITranslatePath, "application/json", `{"text":"hi","targetLanguage":"it","sourceLanguage":"it"}`},
		{"summarize", AISummarizePath, "application/json", `{"captions":[{"speaker_name":"a","text":"b","ts":1}],"stream":false}`},
		{"transcribe", AITranscribePath, mpType, multipart},
	}
	do := func(path, ctype string, body io.Reader) (*ai11DeadlineWriter, *http.Request) {
		w := &ai11DeadlineWriter{ResponseRecorder: httptest.NewRecorder()}
		r := httptest.NewRequest(http.MethodPost, path, io.NopCloser(body))
		r.Header.Set("Content-Type", ctype)
		r.Header.Set("Authorization", "Bearer "+e.token())
		ai11Handler(t, e.opts).ServeHTTP(w, r)
		return w, r
	}
	for _, rt := range routes {
		t.Run(rt.name+": declared tail that never comes", func(t *testing.T) {
			w, _ := do(rt.path, rt.ctype, &brokenReader{data: rt.body, err: os.ErrDeadlineExceeded})
			if d := w.deadlines(); len(d) != 1 {
				t.Errorf("deadlines = %v: the deadline must stay armed, the body never reached its EOF", d)
			}
			if w.Code != http.StatusBadRequest || w.Header().Get("Connection") != "close" {
				t.Errorf("status %d, Connection %q, want 400 and the connection closed", w.Code, w.Header().Get("Connection"))
			}
		})
		t.Run(rt.name+": the body read to its EOF lifts it once", func(t *testing.T) {
			w, _ := do(rt.path, rt.ctype, strings.NewReader(rt.body))
			if d := w.deadlines(); len(d) != 2 || !d[1].IsZero() {
				t.Errorf("deadlines = %v, want armed and then lifted at the EOF (status %d %s)", d, w.Code, ai11Clip(w.Body.String()))
			}
		})
	}
	t.Run("transcribe: data after the closing boundary", func(t *testing.T) {
		w, _ := do(AITranscribePath, mpType, strings.NewReader(multipart+strings.Repeat("x", 3*aiEpilogueMax)))
		if d := w.deadlines(); len(d) != 1 || w.Code != http.StatusBadRequest {
			t.Errorf("status %d deadlines %v: more than the epilogue is a 400, the deadline stays armed", w.Code, d)
		}
	})
	t.Run("transcribe: a short epilogue is read to the EOF", func(t *testing.T) {
		w, _ := do(AITranscribePath, mpType, strings.NewReader(multipart+"\r\n"))
		if d := w.deadlines(); len(d) != 2 || !d[1].IsZero() || w.Code != http.StatusOK {
			t.Errorf("status %d deadlines %v", w.Code, d)
		}
	})
}
