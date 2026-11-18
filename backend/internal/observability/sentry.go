//go:build sentry

package observability

import (
	"context"
	"fmt"
	"log/slog"
	"regexp"
	"time"

	"github.com/getsentry/sentry-go"

	"github.com/E2BRAdvisory/aedes/backend/internal/buildinfo"
	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
)

// SentryBuilt reports whether this binary contains the Sentry reporter (`-tags sentry`).
const SentryBuilt = true

// Sentry reports error-level log records to Sentry after scrubbing them. Nothing but the fixed log
// message and the scrubbed `error` / `code` attributes of a record is ever sent: no request, user,
// header, cookie, breadcrumb or free-form attribute (chat text, participant names, room slugs,
// `#clavis`, tokens and client addresses never enter an event; scrubEvent enforces it again on
// whatever the SDK assembled).
type Sentry struct {
	client *sentry.Client
}

// NewSentry builds the reporter. The DSN is validated by the SDK; the error text is generic.
func NewSentry(opts SentryOptions) (*Sentry, error) { return newSentry(opts, nil) }

// newSentry is NewSentry with a replaceable transport (tests never send).
func newSentry(opts SentryOptions, tr sentry.Transport) (*Sentry, error) {
	env := opts.Environment
	if env == "" {
		env = "production"
	}
	release := opts.Release
	if release == "" {
		release = "aedes@" + buildinfo.Version
	}
	c, err := sentry.NewClient(sentry.ClientOptions{
		Dsn:                   opts.DSN.Reveal(),
		Environment:           env,
		Release:               release,
		ServerName:            "aedes", // not the host name
		SampleRate:            1,
		TracesSampleRate:      opts.TracesSampleRate,
		SendDefaultPII:        false,
		AttachStacktrace:      false,
		MaxBreadcrumbs:        -1, // none are ever recorded
		BeforeSend:            func(e *sentry.Event, _ *sentry.EventHint) *sentry.Event { return scrubEvent(e) },
		BeforeSendTransaction: func(e *sentry.Event, _ *sentry.EventHint) *sentry.Event { return scrubEvent(e) },
		Transport:             tr,
	})
	if err != nil {
		return nil, fmt.Errorf("sentry: invalid configuration") // the SDK error may quote the DSN
	}
	return &Sentry{client: c}, nil
}

// Close flushes pending events for at most timeout and releases the client. It is nil-safe and
// reports whether everything was delivered.
func (s *Sentry) Close(timeout time.Duration) bool {
	if s == nil || s.client == nil {
		return true
	}
	ok := s.client.Flush(timeout)
	s.client.Close()
	return ok
}

// Wrap returns a handler that forwards every record to next and, for records at Error level or
// above, reports a scrubbed event. Wrap the handler that sits in front of the redacting one, so
// next still sees the original record.
func (s *Sentry) Wrap(next slog.Handler) slog.Handler {
	if s == nil || s.client == nil {
		return next
	}
	return &sentryHandler{next: next, s: s}
}

type sentryHandler struct {
	next    slog.Handler
	s       *Sentry
	attrs   []slog.Attr // allowed attributes of WithAttrs (outside any group)
	grouped bool
}

func (h *sentryHandler) Enabled(ctx context.Context, l slog.Level) bool {
	return l >= slog.LevelError || h.next.Enabled(ctx, l)
}

func (h *sentryHandler) Handle(ctx context.Context, r slog.Record) error {
	if r.Level >= slog.LevelError {
		h.s.capture(r, h.attrs, h.grouped)
	}
	if !h.next.Enabled(ctx, r.Level) {
		return nil
	}
	return h.next.Handle(ctx, r) //nolint:wrapcheck // slog handler chain: pass the error through
}

func (h *sentryHandler) WithAttrs(a []slog.Attr) slog.Handler {
	nh := &sentryHandler{next: h.next.WithAttrs(a), s: h.s, attrs: h.attrs, grouped: h.grouped}
	if !h.grouped { // attributes added inside a group are not the plain keys of the allow-list
		nh.attrs = append(append([]slog.Attr(nil), h.attrs...), a...)
	}
	return nh
}

func (h *sentryHandler) WithGroup(n string) slog.Handler {
	return &sentryHandler{next: h.next.WithGroup(n), s: h.s, attrs: h.attrs, grouped: true}
}

// Tags sent with an event: the stable error code, the component and the Go type of the error
// (never its text). Keys follow internal/logging.
const sentryTagErrorType = "error_type"

var sentryTagAllow = map[string]bool{logging.KeyErrCode: true, "component": true, sentryTagErrorType: true}

// capture queues one event for the record. The SDK sends it asynchronously and never blocks.
// The text of an `error` attribute is never sent (it may quote user data): only its type.
func (s *Sentry) capture(r slog.Record, pre []slog.Attr, grouped bool) {
	ev := sentry.NewEvent()
	ev.Level = sentry.LevelError
	ev.Message = r.Message
	ev.Tags = map[string]string{}
	add := func(a slog.Attr) {
		v := a.Value.Resolve()
		switch {
		case a.Key == "error" || a.Key == "err":
			if v.Kind() == slog.KindAny {
				if err, ok := v.Any().(error); ok {
					ev.Tags[sentryTagErrorType] = fmt.Sprintf("%T", err)
				}
			}
		case sentryTagAllow[a.Key] && a.Key != sentryTagErrorType:
			ev.Tags[a.Key] = v.String()
		}
	}
	for _, a := range pre {
		add(a)
	}
	if !grouped {
		r.Attrs(func(a slog.Attr) bool { add(a); return true })
	}
	s.client.CaptureEvent(ev, nil, sentry.NewScope())
}

var (
	emailRE   = regexp.MustCompile(`[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}`)
	ipv4RE    = regexp.MustCompile(`\b\d{1,3}(?:\.\d{1,3}){3}\b`)
	ipv6RE    = regexp.MustCompile(`(?i)\b[0-9a-f]{0,4}(?::[0-9a-f]{0,4}){2,7}\b`)
	sessionRE = regexp.MustCompile(`(?i)\b[\w.-]*(?:session|sid)[\w.-]*\s*[=:]\s*[^\s;,&"']+`)
	apiKeyRE  = regexp.MustCompile(`\b(?:sk-[A-Za-z0-9_\-]{6,}|gsk_[A-Za-z0-9]{8,}|xai-[A-Za-z0-9]{8,}|AIza[A-Za-z0-9_\-]{10,}|gh[pousr]_[A-Za-z0-9]{10,}|pk_[A-Za-z0-9_]{8,})`)
	jsonRE    = regexp.MustCompile(`(?s)\{[^{}]*"[^{}]*\}`)
)

// scrubFree is logging.ScrubString plus the patterns specific to what could end up in an error
// report: session cookies, API-key prefixes, e-mail and IP addresses, JSON fragments.
func scrubFree(s string) string {
	s = logging.ScrubString(s)
	s = jsonRE.ReplaceAllString(s, "[json]")
	s = sessionRE.ReplaceAllString(s, "[redacted]")
	s = apiKeyRE.ReplaceAllString(s, "[redacted]")
	s = emailRE.ReplaceAllString(s, "[email]")
	s = ipv4RE.ReplaceAllString(s, "[ip]")
	return ipv6RE.ReplaceAllString(s, "[ip]")
}

// scrubEvent is the BeforeSend hook: it removes every field that can carry personal or secret data
// and passes the free text left through logging.ScrubString (the same rules as the logs: tokens,
// Authorization/Cookie values, `#clavis`, query tickets, URLs with credentials, SDP...).
func scrubEvent(e *sentry.Event) *sentry.Event {
	if e == nil {
		return nil
	}
	e.User = sentry.User{}       // ids, e-mail, name, client address
	e.Request = nil              // URL, query string, headers, cookies, body
	e.Breadcrumbs = nil          // may hold messages and URLs
	e.Contexts = nil             // device / os / runtime details are not needed
	e.Threads = nil              // stacks of unrelated goroutines
	e.Spans = nil                // span data carries URLs and SQL-like text
	e.Transaction = ""           // route names include room slugs
	e.TransactionInfo = nil      //
	e.Attachments = nil          //
	e.Logs, e.Metrics = nil, nil // never produced here; refuse them anyway
	e.Modules = nil              // the dependency list is not needed
	e.ServerName = "aedes"       // the host name is not reported
	e.Message = scrubFree(e.Message)
	e.Logger = scrubFree(e.Logger)
	for i := range e.Exception {
		e.Exception[i].Value = "" // the text of an error may quote user data: only the type is kept
		if e.Exception[i].Stacktrace != nil {
			for j := range e.Exception[i].Stacktrace.Frames {
				e.Exception[i].Stacktrace.Frames[j].Vars = nil
			}
		}
	}
	for i, f := range e.Fingerprint {
		e.Fingerprint[i] = scrubFree(f)
	}
	tags := make(map[string]string, len(e.Tags))
	for k, v := range e.Tags {
		if sentryTagAllow[k] && !logging.IsSensitiveKey(k) {
			tags[k] = scrubFree(v)
		}
	}
	e.Tags = tags
	return e
}
