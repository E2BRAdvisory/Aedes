//go:build sentry

package observability

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/getsentry/sentry-go"

	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
)

// fakeTransport records events instead of sending them.
type fakeTransport struct {
	mu     sync.Mutex
	events []*sentry.Event
}

func (f *fakeTransport) Flush(time.Duration) bool              { return true }
func (f *fakeTransport) FlushWithContext(context.Context) bool { return true }
func (f *fakeTransport) Configure(sentry.ClientOptions)        {}
func (f *fakeTransport) Close()                                {}
func (f *fakeTransport) SendEvent(e *sentry.Event) {
	f.mu.Lock()
	f.events = append(f.events, e)
	f.mu.Unlock()
}

const dsnForTest = "https://abc123@o1.ingest.example.com/42"

var scrubCanaries = []string{
	"CHATTEXT-hello-everyone", "Alice-Participant", "CLAVISKEY123", "tok-ABCDEFGH1234567890", "sessioncookievalue",
	"198.51.100.77", "BODYSECRET", "ticket-value-1234", "room-slug-secret",
}

// TestSentryScrub: events full of chat, names, #clavis, tokens, cookies, Authorization, query
// strings, client IPs and bodies reach the transport with none of it.
func TestSentryScrub(t *testing.T) {
	tr := &fakeTransport{}
	s, err := newSentry(SentryOptions{DSN: dsnForTest, Environment: "test", TracesSampleRate: 0.5}, tr)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close(time.Second) })
	ev := sentry.NewEvent()
	ev.Message = "failed Bearer tok-ABCDEFGH1234567890 at https://x.example/join?t=ticket-value-1234#clavis=CLAVISKEY123"
	ev.User = sentry.User{ID: "u1", Email: "alice@example.com", Username: "Alice-Participant", IPAddress: "198.51.100.77"}
	ev.Request = &sentry.Request{
		URL: "https://x/room-slug-secret?token=tok-ABCDEFGH1234567890", QueryString: "t=ticket-value-1234", Data: "BODYSECRET",
		Cookies: "sid=sessioncookievalue", Headers: map[string]string{"Authorization": "Bearer tok-ABCDEFGH1234567890", "Cookie": "sid=sessioncookievalue"},
		Env: map[string]string{"REMOTE_ADDR": "198.51.100.77"},
	}
	ev.Breadcrumbs = []*sentry.Breadcrumb{{Message: "CHATTEXT-hello-everyone"}}
	ev.Contexts = map[string]sentry.Context{"chat": {"text": "CHATTEXT-hello-everyone"}}
	ev.Tags = map[string]string{"participant": "Alice-Participant", "err_code": "internal", "token": "tok-ABCDEFGH1234567890", "error": "dial Authorization: Bearer tok-ABCDEFGH1234567890"}
	ev.Transaction = "/room-slug-secret"
	ev.ServerName = "host-internal-01"
	ev.Exception = []sentry.Exception{{Type: "E", Value: "password=hunter2 clavis=CLAVISKEY123"}}
	ev.Fingerprint = []string{"Bearer tok-ABCDEFGH1234567890"}
	s.client.CaptureEvent(ev, nil, sentry.NewScope())
	tr.mu.Lock()
	defer tr.mu.Unlock()
	if len(tr.events) != 1 {
		t.Fatalf("%d events", len(tr.events))
	}
	raw, _ := json.Marshal(tr.events[0])
	out := string(raw)
	for _, c := range append(scrubCanaries, "alice@example.com", "hunter2", "host-internal-01") {
		if strings.Contains(out, c) {
			t.Errorf("event still contains %q: %s", c, out)
		}
	}
	e := tr.events[0]
	if e.Request != nil || !e.User.IsEmpty() || len(e.Breadcrumbs) != 0 || len(e.Contexts) != 0 || e.Transaction != "" {
		t.Errorf("fields not dropped: %+v", e)
	}
	if e.Tags["err_code"] != "internal" || e.Tags["participant"] != "" || e.Tags["token"] != "" {
		t.Errorf("tags: %v", e.Tags)
	}
	if e.Environment != "test" || !strings.HasPrefix(e.Release, "aedes@") || e.ServerName != "aedes" {
		t.Errorf("env/release/server: %q %q %q", e.Environment, e.Release, e.ServerName)
	}
}

// The slog hook reports Error records only, with the allowlisted attributes, scrubbed.
func TestSentrySlogHook(t *testing.T) {
	tr := &fakeTransport{}
	s, err := newSentry(SentryOptions{DSN: dsnForTest}, tr)
	if err != nil {
		t.Fatal(err)
	}
	var sink strings.Builder
	l := slog.New(s.Wrap(slog.NewTextHandler(&sink, nil)))
	l.Info("info is not reported", "error", "x")
	l.Warn("warn is not reported")
	l = l.With("component", "ai")
	l.Error("boom", "error", errors.New("upstream Bearer tok-ABCDEFGH1234567890 for alice@example.com"), "peer_name", "Alice-Participant", "text", "CHATTEXT-hello-everyone", logging.ErrCode("ai.upstream"))
	s.Close(time.Second)
	tr.mu.Lock()
	defer tr.mu.Unlock()
	if len(tr.events) != 1 {
		t.Fatalf("%d events, want 1", len(tr.events))
	}
	raw, _ := json.Marshal(tr.events[0])
	for _, c := range []string{"tok-ABCDEFGH1234567890", "Alice-Participant", "CHATTEXT-hello-everyone", "alice@example.com", "Bearer"} {
		if strings.Contains(string(raw), c) {
			t.Errorf("event contains %q", c)
		}
	}
	if tr.events[0].Message != "boom" || tr.events[0].Tags["err_code"] != "ai.upstream" || tr.events[0].Tags["component"] != "ai" || tr.events[0].Tags["error_type"] != "*errors.errorString" {
		t.Errorf("event: %+v", tr.events[0])
	}
	if !strings.Contains(sink.String(), "info is not reported") {
		t.Error("the wrapped handler lost records")
	}
}

func TestSentryInvalidDSNDoesNotLeak(t *testing.T) {
	_, err := NewSentry(SentryOptions{DSN: "https://SECRETKEY@/x"})
	if err == nil || strings.Contains(err.Error(), "SECRETKEY") {
		t.Fatalf("err = %v", err)
	}
	var nilS *Sentry
	if !nilS.Close(time.Millisecond) || nilS.Wrap(slog.Default().Handler()) == nil {
		t.Fatal("nil Sentry must be inert")
	}
}

// The reviewer's canaries: session cookie, e-mail, IP, API key and a JSON fragment, in the message
// and in an exception text, never reach the transport; Modules are dropped.
func TestSentryScrubFreeText(t *testing.T) {
	tr := &fakeTransport{}
	s, err := newSentry(SentryOptions{DSN: dsnForTest}, tr)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close(time.Second) })
	text := `req failed aedes_session=SESSCANARY99 user bob@example.org from 203.0.113.9 and 2001:db8::1 key sk-proj-ABCDEF1234567890XYZ body {"msg":"JSONCANARY"}`
	ev := sentry.NewEvent()
	ev.Message = text
	ev.Exception = []sentry.Exception{{Type: "*net.OpError", Value: text}}
	ev.Modules = map[string]string{"x": "1"}
	s.client.CaptureEvent(ev, nil, sentry.NewScope())
	tr.mu.Lock()
	defer tr.mu.Unlock()
	raw, _ := json.Marshal(tr.events[0])
	for _, c := range []string{"SESSCANARY99", "bob@example.org", "203.0.113.9", "2001:db8", "sk-proj-ABCDEF", "JSONCANARY", `"modules"`} {
		if strings.Contains(string(raw), c) {
			t.Errorf("event contains %q: %s", c, raw)
		}
	}
	if tr.events[0].Exception[0].Type != "*net.OpError" {
		t.Error("the exception type must survive")
	}
}

// A request answered in maintenance is not a fault: no event.
func TestSentryHookIgnoresInfoAndGroupedAttrs(t *testing.T) {
	tr := &fakeTransport{}
	s, err := newSentry(SentryOptions{DSN: dsnForTest}, tr)
	if err != nil {
		t.Fatal(err)
	}
	var sink strings.Builder
	l := slog.New(s.Wrap(slog.NewTextHandler(&sink, nil)))
	l.Info("http request", "status", 503)
	l.WithGroup("g").Error("boom", "component", "leak")
	s.Close(time.Second)
	tr.mu.Lock()
	defer tr.mu.Unlock()
	if len(tr.events) != 1 || tr.events[0].Tags["component"] != "" {
		t.Fatalf("events: %+v", tr.events)
	}
}
