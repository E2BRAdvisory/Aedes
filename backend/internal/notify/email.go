// Package notify sends the operator alert for the first join of a room ([01] 3.x step 17,
// the "Email alert on first join" feature).
//
// What it does, and what it deliberately does not:
//
//   - One SMTP message per first join: user, OS, browser, room URL and date, as multipart
//     alternative (text/plain and an html/template part, every field escaped). It is never
//     called from a hub: FirstJoin only queues, one worker goroutine speaks SMTP, and Close
//     (or the parent context) ends it.
//   - Policy (ShouldSend): notify.email.enabled is the operator's master switch; the join
//     parameter `notify` can only narrow it. `notify=false` suppresses the alert, absent or
//     `true` sends it. A client can therefore never cause a mail the operator did not enable,
//     and only the first join of a room can cause one (FirstJoinTracker).
//   - SMTP down is an expected condition, not an incident: the failure is logged with its
//     class (never the server text, the password or the recipients), counted, and the notifier
//     backs off (1 min, doubling up to 15 min) during which new alerts are dropped and counted
//     instead of attempted. There is no retry of a failed alert and no growth of the queue.
//   - Header injection: every value that reaches a header (From, To, Subject) is stripped of
//     control, bidi-override and line-separator characters, addresses go through
//     net/mail.ParseAddress, the subject is RFC 2047-encoded, and the SMTP envelope is
//     checked again by net/smtp (CR/LF in an address are refused).
//   - Transport: implicit TLS on port 465, otherwise STARTTLS whenever the server offers it
//     (certificate verified; a failed handshake is a failed send, never a downgrade). The
//     password is sent only over TLS or to a loopback server (net/smtp.PlainAuth).
//
// The package depends on config and logging only ([01] 2.5); the mapping from room events is
// in cmd/server.
package notify

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/tls"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"html/template"
	"log/slog"
	"mime/quotedprintable"
	"net"
	"net/mail"
	"net/smtp"
	"net/textproto"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

// Limits and defaults.
const (
	DefaultQueueSize      = 16
	DefaultSessionTimeout = 20 * time.Second
	// BackoffBase is the pause after the first failed session; it doubles up to BackoffMax.
	BackoffBase = time.Minute
	BackoffMax  = 15 * time.Minute

	maxUserRunes    = 128
	maxClientRunes  = 64
	maxRoomRunes    = 128
	maxSubjectRunes = 200
	appName         = "Aedes"
)

// Clock is the time source of the date line and of the backoff.
type Clock interface{ Now() time.Time }

type realClock struct{}

func (realClock) Now() time.Time { return time.Now() }

// Config configures a Notifier.
type Config struct {
	Host     string
	Port     int
	User     string
	Password config.Secret
	From     string
	To       []string

	// PublicURL (server.public_url) is the base of the room link; empty: the alert carries the
	// room id only.
	PublicURL string

	// SessionTimeout bounds one SMTP session (default DefaultSessionTimeout).
	SessionTimeout time.Duration
	// QueueSize bounds the alerts waiting for the worker (default DefaultQueueSize).
	QueueSize int

	// Injection points (nil = production).
	Clock  Clock
	Logger *slog.Logger
	// Dial replaces the TCP dial (tests).
	Dial func(ctx context.Context, network, addr string) (net.Conn, error)
	// TLSConfig is the base of the TLS configuration (tests set RootCAs); ServerName and the
	// minimum version are always forced.
	TLSConfig *tls.Config
}

// FromConfig maps notify.email and server.public_url.
func FromConfig(c config.EmailConfig, publicURL string) Config {
	return Config{
		Host: c.SMTP.Host, Port: c.SMTP.Port, User: c.SMTP.User, Password: c.SMTP.Password, From: c.SMTP.From,
		To: append([]string(nil), c.To...), PublicURL: publicURL,
	}
}

// JoinInfo is what the alert reports about the first member of a room. Every string is
// untrusted (it comes from a browser) and is cleaned before it is used.
type JoinInfo struct {
	RoomID   string
	UserName string
	OS       string
	Browser  string
	// At is the join time; zero means "now".
	At time.Time
	// Notify is the `notify` join parameter (nil when absent).
	Notify *bool
}

// ShouldSend is the policy of the join parameter: absent or true sends, false suppresses.
// The operator's notify.email.enabled is checked by whoever builds the Notifier.
func ShouldSend(notify *bool) bool { return notify == nil || *notify }

// Stats are the counters of a Notifier (all monotonic).
type Stats struct {
	Queued     uint64 // alerts accepted into the queue
	Sent       uint64 // alerts the SMTP server accepted
	Failed     uint64 // SMTP sessions that failed
	OptedOut   uint64 // alerts suppressed by notify=false
	Suppressed uint64 // alerts dropped during the backoff after a failure
	Dropped    uint64 // alerts dropped because the queue was full or the notifier closed
}

type job struct {
	info JoinInfo
	at   time.Time
}

// Notifier delivers alerts. Safe for concurrent use.
type Notifier struct {
	cfg    Config
	from   *mail.Address
	to     []*mail.Address
	logger *slog.Logger
	clock  Clock

	queue  chan job
	cancel context.CancelFunc
	wg     sync.WaitGroup

	mu        sync.Mutex // closed
	closed    bool
	failUntil atomic.Int64 // unix nanos of the clock; 0 = no backoff
	failures  int          // consecutive failed sessions; worker goroutine only

	queued, sent, failed, optedOut, suppressed, dropped atomic.Uint64
}

// New builds a Notifier and starts its worker, which ends with ctx or Close.
func New(ctx context.Context, cfg Config) (*Notifier, error) {
	if cfg.Host == "" || strings.ContainsAny(cfg.Host, " \r\n\t/") {
		return nil, errors.New("notify: invalid smtp host")
	}
	if cfg.Port < 1 || cfg.Port > 65535 {
		return nil, errors.New("notify: invalid smtp port")
	}
	from, err := parseAddress(cfg.From)
	if err != nil {
		return nil, errors.New("notify: invalid sender address")
	}
	if len(cfg.To) == 0 {
		return nil, errors.New("notify: at least one recipient is required")
	}
	n := &Notifier{cfg: cfg, from: from, logger: cfg.Logger, clock: cfg.Clock}
	for _, raw := range cfg.To {
		a, perr := parseAddress(raw)
		if perr != nil {
			return nil, errors.New("notify: invalid recipient address")
		}
		n.to = append(n.to, a)
	}
	if n.logger == nil {
		n.logger = slog.New(slog.DiscardHandler)
	}
	if n.clock == nil {
		n.clock = realClock{}
	}
	if n.cfg.SessionTimeout <= 0 {
		n.cfg.SessionTimeout = DefaultSessionTimeout
	}
	if n.cfg.QueueSize <= 0 {
		n.cfg.QueueSize = DefaultQueueSize
	}
	n.queue = make(chan job, n.cfg.QueueSize)
	wctx, cancel := context.WithCancel(ctx)
	n.cancel = cancel
	n.wg.Add(1)
	go n.worker(wctx)
	return n, nil
}

// parseAddress accepts one RFC 5322 address (with or without a display name) and nothing
// else: a list, a group, or any control character is refused.
func parseAddress(s string) (*mail.Address, error) {
	if s == "" || strings.ContainsFunc(s, unicode.IsControl) {
		return nil, errors.New("invalid address")
	}
	a, err := mail.ParseAddress(s)
	if err != nil || a.Address == "" || strings.ContainsFunc(a.Address, func(r rune) bool { return unicode.IsControl(r) || unicode.IsSpace(r) }) {
		return nil, errors.New("invalid address")
	}
	return a, nil
}

// Close stops the worker (an SMTP session in progress is aborted) and waits for it. Alerts
// still queued are dropped (counted). Idempotent.
func (n *Notifier) Close() {
	n.mu.Lock()
	n.closed = true
	n.mu.Unlock()
	n.cancel()
	n.wg.Wait()
	for {
		select {
		case <-n.queue:
			n.dropped.Add(1)
		default:
			return
		}
	}
}

// Stats returns a snapshot of the counters.
func (n *Notifier) Stats() Stats {
	return Stats{
		Queued: n.queued.Load(), Sent: n.sent.Load(), Failed: n.failed.Load(), OptedOut: n.optedOut.Load(),
		Suppressed: n.suppressed.Load(), Dropped: n.dropped.Load(),
	}
}

// FirstJoin queues the alert for the first member of a room. It never blocks and never does
// I/O. It reports whether the alert was queued: false when the join parameter opted out, when
// the notifier is closed, or when the queue is full (the last two are counted as Dropped).
func (n *Notifier) FirstJoin(info JoinInfo) bool {
	if !ShouldSend(info.Notify) {
		n.optedOut.Add(1)
		return false
	}
	if info.At.IsZero() {
		info.At = n.clock.Now()
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.closed {
		n.dropped.Add(1)
		return false
	}
	select {
	case n.queue <- job{info: info, at: info.At}:
		n.queued.Add(1)
		return true
	default:
		n.dropped.Add(1)
		return false
	}
}

func (n *Notifier) worker(ctx context.Context) {
	defer n.wg.Done()
	for {
		select {
		case <-ctx.Done():
			return
		case j := <-n.queue:
			if ctx.Err() != nil { // select picks at random when both are ready
				n.dropped.Add(1)
				return
			}
			n.deliver(ctx, j)
		}
	}
}

func (n *Notifier) deliver(ctx context.Context, j job) {
	if until := n.failUntil.Load(); until != 0 && n.clock.Now().UnixNano() < until {
		n.suppressed.Add(1)
		n.logger.Debug("notify: alert dropped while the SMTP server is backing off")
		return
	}
	msg, err := n.buildMessage(j)
	if err != nil { // an internal fault: never retried, never fatal
		n.logger.Error("notify: alert could not be built", slog.String("class", "build"))
		n.failed.Add(1) // after the log line: Stats().Failed orders it before whoever reads the count
		return
	}
	if class := n.send(ctx, msg); class != "" {
		n.failures++
		wait := BackoffBase << min(n.failures-1, 8)
		if wait > BackoffMax || wait <= 0 {
			wait = BackoffMax
		}
		n.failUntil.Store(n.clock.Now().Add(wait).UnixNano())
		if ctx.Err() == nil {
			// Class and delay only: the SMTP reply text may echo addresses, never log it.
			n.logger.Warn("notify: alert not sent", slog.String("class", class), slog.Duration("backoff", wait))
		}
		// Counted after the log line and the backoff, so a reader that sees the count also sees
		// both (tests wait on Stats().Failed and then read the log).
		n.failed.Add(1)
		return
	}
	n.failures = 0
	n.failUntil.Store(0)
	n.sent.Add(1)
}

// ---- SMTP ----

// send runs one session and returns the failure class ("" on success): "dial", "tls",
// "auth", "sender", "recipient", "data", "timeout", "shutdown".
func (n *Notifier) send(parent context.Context, msg []byte) (class string) {
	ctx, cancel := context.WithTimeout(parent, n.cfg.SessionTimeout)
	defer cancel()
	fail := func(c string) string {
		switch {
		case parent.Err() != nil:
			return "shutdown"
		case ctx.Err() != nil:
			return "timeout"
		}
		return c
	}

	addr := net.JoinHostPort(n.cfg.Host, strconv.Itoa(n.cfg.Port))
	dial := n.cfg.Dial
	if dial == nil {
		d := &net.Dialer{Timeout: 10 * time.Second}
		dial = d.DialContext
	}
	conn, err := dial(ctx, "tcp", addr)
	if err != nil {
		return fail("dial")
	}
	// ctx ends the session: closing the connection unblocks any read or write in progress.
	raw := conn // fixed: the closure below runs on another goroutine while conn may be wrapped in TLS
	stop := context.AfterFunc(ctx, func() { _ = raw.Close() })
	defer stop()
	defer func() { _ = raw.Close() }()
	if dl, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(dl)
	}

	tlsCfg := n.tlsConfig()
	if n.cfg.Port == 465 { // implicit TLS
		tc := tls.Client(conn, tlsCfg)
		if err := tc.HandshakeContext(ctx); err != nil {
			return fail("tls")
		}
		conn = tc
	}
	c, err := smtp.NewClient(conn, n.cfg.Host)
	if err != nil {
		return fail("dial")
	}
	defer func() { _ = c.Close() }()
	if err := c.Hello("aedes"); err != nil {
		return fail("dial")
	}
	if n.cfg.Port != 465 {
		if ok, _ := c.Extension("STARTTLS"); ok {
			if err := c.StartTLS(tlsCfg); err != nil {
				return fail("tls") // never carry on in clear after a failed upgrade
			}
		}
	}
	if n.cfg.User != "" {
		// PlainAuth refuses to send the password over an unencrypted, non-loopback connection.
		auth := smtp.PlainAuth("", n.cfg.User, n.cfg.Password.Reveal(), n.cfg.Host)
		if err := c.Auth(auth); err != nil {
			return fail("auth")
		}
	}
	if err := c.Mail(n.from.Address); err != nil {
		return fail("sender")
	}
	accepted := 0
	for _, r := range n.to {
		if err := c.Rcpt(r.Address); err == nil {
			accepted++
		}
	}
	if accepted == 0 {
		return fail("recipient")
	}
	w, err := c.Data()
	if err != nil {
		return fail("data")
	}
	if _, err := w.Write(msg); err != nil {
		_ = w.Close()
		return fail("data")
	}
	if err := w.Close(); err != nil {
		return fail("data")
	}
	_ = c.Quit() // the message is accepted; a failed QUIT is not a failed alert
	return ""
}

func (n *Notifier) tlsConfig() *tls.Config {
	var cfg *tls.Config
	if n.cfg.TLSConfig != nil {
		cfg = n.cfg.TLSConfig.Clone()
	} else {
		cfg = &tls.Config{MinVersion: tls.VersionTLS12}
	}
	cfg.ServerName = n.cfg.Host
	cfg.MinVersion = tls.VersionTLS12
	cfg.InsecureSkipVerify = false // #nosec G402 -- certificates are always verified
	return cfg
}

// ---- message ----

// RoomURL is the link to a room under base (server.public_url); "" when base is empty.
func RoomURL(base, roomID string) string {
	base = strings.TrimRight(strings.TrimSpace(base), "/")
	if base == "" || roomID == "" {
		return ""
	}
	return base + "/join/" + url.PathEscape(roomID)
}

// CleanField makes an untrusted value safe for a header, a text line and a log: control,
// format (bidi overrides, zero-width), line/paragraph separators and other space characters
// are removed or turned into a single space, the length is bounded in runes and the ends
// are trimmed.
func CleanField(s string, maxRunes int) string {
	if !utf8.ValidString(s) {
		s = strings.ToValidUTF8(s, "")
	}
	var b strings.Builder
	n := 0
	space := false
	for _, r := range s {
		if n >= maxRunes {
			break
		}
		switch {
		case r == '\t' || r == '\r' || r == '\n' || r == '\u00a0' || r == ' ' || r == '\u2028' || r == '\u2029':
			space = true
			continue
		case unicode.IsControl(r) || unicode.Is(unicode.Cf, r) || unicode.Is(unicode.Z, r) || r == '�':
			continue
		}
		if space && b.Len() > 0 {
			b.WriteByte(' ')
			n++
			if n >= maxRunes {
				break
			}
		}
		space = false
		b.WriteRune(r)
		n++
	}
	return strings.TrimSpace(b.String())
}

// fields are the cleaned values of an alert.
type fields struct {
	App, User, OS, Browser, Room, URL, Date string
}

var htmlBody = template.Must(template.New("alert").Parse(`<!DOCTYPE html>
<html><body style="font-family: sans-serif">
<h2>{{.App}}: new room activity</h2>
<p><strong>{{.User}}</strong> was the first to join the room <strong>{{.Room}}</strong>.</p>
<table cellpadding="4">
<tr><td>User</td><td>{{.User}}</td></tr>
<tr><td>OS</td><td>{{.OS}}</td></tr>
<tr><td>Browser</td><td>{{.Browser}}</td></tr>
<tr><td>Room</td><td>{{if .URL}}<a href="{{.URL}}">{{.URL}}</a>{{else}}{{.Room}}{{end}}</td></tr>
<tr><td>Date</td><td>{{.Date}}</td></tr>
</table>
</body></html>
`))

func (f fields) text() string {
	var b strings.Builder
	fmt.Fprintf(&b, "%s: new room activity\r\n\r\n", f.App)
	fmt.Fprintf(&b, "%s was the first to join the room %s.\r\n\r\n", f.User, f.Room)
	fmt.Fprintf(&b, "User:    %s\r\n", f.User)
	fmt.Fprintf(&b, "OS:      %s\r\n", f.OS)
	fmt.Fprintf(&b, "Browser: %s\r\n", f.Browser)
	if f.URL != "" {
		fmt.Fprintf(&b, "Room:    %s\r\n", f.URL)
	} else {
		fmt.Fprintf(&b, "Room:    %s\r\n", f.Room)
	}
	fmt.Fprintf(&b, "Date:    %s\r\n", f.Date)
	return b.String()
}

func orUnknown(s string) string {
	if s == "" {
		return "unknown"
	}
	return s
}

func (n *Notifier) fields(j job) fields {
	room := CleanField(j.info.RoomID, maxRoomRunes)
	f := fields{
		App:     appName,
		User:    orUnknown(CleanField(j.info.UserName, maxUserRunes)),
		OS:      orUnknown(CleanField(j.info.OS, maxClientRunes)),
		Browser: orUnknown(CleanField(j.info.Browser, maxClientRunes)),
		Room:    orUnknown(room),
		Date:    j.at.UTC().Format("2006-01-02 15:04:05 UTC"),
	}
	// The link is built from the raw id only when cleaning left it unchanged: an id that had
	// to be altered would point to another room.
	if room != "" && room == j.info.RoomID {
		f.URL = RoomURL(n.cfg.PublicURL, room)
	}
	return f
}

// buildMessage renders the whole RFC 5322 message with CRLF line ends.
func (n *Notifier) buildMessage(j job) ([]byte, error) {
	f := n.fields(j)
	subject := CleanField(fmt.Sprintf("%s: %s joined room %s", f.App, f.User, f.Room), maxSubjectRunes)
	// A literal RFC 2047 encoded-word in a name would be decoded by the reader's mail client
	// (it could carry a line break): break the "=?" opener.
	subject = strings.ReplaceAll(subject, "=?", "= ?")

	var htmlBuf bytes.Buffer
	if err := htmlBody.Execute(&htmlBuf, f); err != nil {
		return nil, fmt.Errorf("notify: render html: %w", err)
	}
	var idRaw [16]byte
	if _, err := rand.Read(idRaw[:]); err != nil {
		return nil, fmt.Errorf("notify: message id: %w", err)
	}
	var bRaw [12]byte
	if _, err := rand.Read(bRaw[:]); err != nil {
		return nil, fmt.Errorf("notify: boundary: %w", err)
	}
	boundary := "aedes-" + hex.EncodeToString(bRaw[:])
	domain := "localhost"
	if i := strings.LastIndexByte(n.from.Address, '@'); i >= 0 && i+1 < len(n.from.Address) {
		domain = n.from.Address[i+1:]
	}

	to := make([]string, 0, len(n.to))
	for _, a := range n.to {
		to = append(to, a.String())
	}

	var b bytes.Buffer
	hdr := func(k, v string) { b.WriteString(k + ": " + v + "\r\n") }
	hdr("From", n.from.String())
	hdr("To", strings.Join(to, ",\r\n "))
	hdr("Subject", encodeSubject(subject))
	hdr("Date", j.at.UTC().Format(time.RFC1123Z))
	hdr("Message-ID", "<"+hex.EncodeToString(idRaw[:])+"@"+domain+">")
	hdr("MIME-Version", "1.0")
	hdr("Auto-Submitted", "auto-generated")
	hdr("Content-Type", `multipart/alternative; boundary="`+boundary+`"`)
	b.WriteString("\r\n")
	for _, p := range []struct{ typ, body string }{{"text/plain", f.text()}, {"text/html", htmlBuf.String()}} {
		b.WriteString("--" + boundary + "\r\n")
		hdr("Content-Type", p.typ+`; charset="utf-8"`)
		hdr("Content-Transfer-Encoding", "quoted-printable")
		b.WriteString("\r\n")
		qp := quotedprintable.NewWriter(&b)
		if _, err := qp.Write([]byte(strings.ReplaceAll(p.body, "\r\n", "\n"))); err != nil {
			return nil, fmt.Errorf("notify: encode body: %w", err)
		}
		if err := qp.Close(); err != nil {
			return nil, fmt.Errorf("notify: encode body: %w", err)
		}
		b.WriteString("\r\n")
	}
	b.WriteString("--" + boundary + "--\r\n")
	// Defence in depth: the only CR/LF allowed in a header block are the line ends we wrote.
	if err := checkHeaders(b.Bytes()); err != nil {
		return nil, err
	}
	return b.Bytes(), nil
}

// checkHeaders reads the header block back and refuses a message whose headers are not the
// ones the builder wrote (an injected line would show up as an unexpected header).
func checkHeaders(msg []byte) error {
	r := textproto.NewReader(bufio.NewReader(bytes.NewReader(msg)))
	h, err := r.ReadMIMEHeader()
	if err != nil {
		return fmt.Errorf("notify: malformed header block: %w", err)
	}
	for k, v := range h {
		switch k {
		case "From", "To", "Subject", "Date", "Message-Id", "Mime-Version", "Auto-Submitted", "Content-Type":
			if len(v) != 1 {
				return fmt.Errorf("notify: duplicated header %s", k)
			}
		default:
			return fmt.Errorf("notify: unexpected header %s", k)
		}
	}
	return nil
}

// Header folding limits (RFC 5322 2.1.1): lines SHOULD stay within 78 characters and MUST
// stay within 998.
const (
	foldWidth = 78
	// subjectChunkBytes is the UTF-8 payload of one encoded-word: "=?utf-8?b?" and "?=" take 12
	// characters and base64 of 42 bytes takes 56, so a word is at most 68 characters: 77 on the
	// first line after "Subject: ", 69 on the continuation lines.
	subjectChunkBytes = 42
)

// encodeSubject renders the Subject value, already cleaned (no control characters, single
// spaces). Printable ASCII is folded at spaces. Anything else is carried as a sequence of
// RFC 2047 "b" encoded-words of at most 68 characters, each holding whole
// runes, joined by CRLF + space so that no header line exceeds the limits (the standard
// library's mime.QEncoding does not fold). A literal "=?" cannot reach this function: the
// caller breaks it.
func encodeSubject(s string) string {
	ascii := true
	for i := 0; i < len(s); i++ {
		if s[i] > 0x7e {
			ascii = false
			break
		}
	}
	if ascii {
		return foldASCII(s)
	}
	var words []string
	for len(s) > 0 {
		end := 0
		for end < len(s) {
			_, size := utf8.DecodeRuneInString(s[end:])
			if end+size > subjectChunkBytes {
				break
			}
			end += size
		}
		words = append(words, "=?utf-8?b?"+base64.StdEncoding.EncodeToString([]byte(s[:end]))+"?=")
		s = s[end:]
	}
	return strings.Join(words, "\r\n ")
}

// foldASCII wraps s at spaces so that the first line (after "Subject: ") and the following
// ones stay within foldWidth where a space allows it.
func foldASCII(s string) string {
	const first = foldWidth - len("Subject: ")
	var b strings.Builder
	line := 0
	limit := first
	for i, w := range strings.Split(s, " ") {
		if i > 0 {
			if line+1+len(w) > limit && line > 0 {
				b.WriteString("\r\n ")
				line, limit = 1, foldWidth
			} else {
				b.WriteByte(' ')
				line++
			}
		}
		b.WriteString(w)
		line += len(w)
	}
	return b.String()
}
