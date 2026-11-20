package notify

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"mime"
	"mime/multipart"
	"net"
	"net/http"
	"net/http/httptest"
	"net/mail"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"go.uber.org/goleak"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

func TestMain(m *testing.M) { goleak.VerifyTestMain(m) }

type mailClock struct {
	mu sync.Mutex
	t  time.Time
}

func newMailClock() *mailClock { return &mailClock{t: time.Date(2026, 3, 4, 5, 6, 7, 0, time.UTC)} }
func (c *mailClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}
func (c *mailClock) Advance(d time.Duration) {
	c.mu.Lock()
	c.t = c.t.Add(d)
	c.mu.Unlock()
}

// syncBuf is a log sink safe for the worker goroutine and the test.
type syncBuf struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuf) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}
func (s *syncBuf) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

func testLogger(buf *syncBuf) *slog.Logger {
	return slog.New(slog.NewTextHandler(buf, &slog.HandlerOptions{Level: slog.LevelDebug}))
}

// testTLS returns a server certificate for 127.0.0.1 and the client config that trusts it.
func testTLS(t *testing.T) (server, client *tls.Config) {
	t.Helper()
	srv := httptest.NewTLSServer(http.NotFoundHandler())
	defer srv.Close()
	pool := x509.NewCertPool()
	pool.AddCert(srv.Certificate())
	return &tls.Config{Certificates: srv.TLS.Certificates, MinVersion: tls.VersionTLS12}, &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12}
}

const mailSecret = "smtp-password-9f3c1"

func newTestNotifier(t *testing.T, f *smtpFake, mod func(*Config)) *Notifier {
	t.Helper()
	cfg := Config{
		Host: "127.0.0.1", Port: f.Port(), From: "Aedes <alerts@aedes.example>", To: []string{"ops@example.org", "oncall@example.org"},
		PublicURL: "https://aedes.example", SessionTimeout: 10 * time.Second, Clock: newMailClock(),
	}
	if mod != nil {
		mod(&cfg)
	}
	n, err := New(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(n.Close)
	return n
}

func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(15 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timeout waiting for %s", what)
		}
		time.Sleep(time.Millisecond)
	}
}

// parsed is a received message taken apart.
type parsed struct {
	hdr  mail.Header
	text string
	html string
}

func parseMsg(t *testing.T, data string) parsed {
	t.Helper()
	m, err := mail.ReadMessage(strings.NewReader(data))
	if err != nil {
		t.Fatalf("message does not parse: %v\n%s", err, data)
	}
	mt, params, err := mime.ParseMediaType(m.Header.Get("Content-Type"))
	if err != nil || mt != "multipart/alternative" {
		t.Fatalf("content type %q (%v)", m.Header.Get("Content-Type"), err)
	}
	p := parsed{hdr: m.Header}
	mr := multipart.NewReader(m.Body, params["boundary"])
	for {
		part, err := mr.NextPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		// multipart.Reader decodes quoted-printable by itself (and drops the header).
		body, err := io.ReadAll(part)
		if err != nil {
			t.Fatal(err)
		}
		switch {
		case strings.HasPrefix(part.Header.Get("Content-Type"), "text/plain"):
			p.text = string(body)
		case strings.HasPrefix(part.Header.Get("Content-Type"), "text/html"):
			p.html = string(body)
		default:
			t.Fatalf("unexpected part %q", part.Header.Get("Content-Type"))
		}
	}
	if p.text == "" || p.html == "" {
		t.Fatalf("missing part: text=%d html=%d", len(p.text), len(p.html))
	}
	return p
}

func decodeSubject(t *testing.T, h mail.Header) string {
	t.Helper()
	s, err := new(mime.WordDecoder).DecodeHeader(h.Get("Subject"))
	if err != nil {
		t.Fatal(err)
	}
	return s
}

var firstJoin = JoinInfo{
	RoomID: "project-alpha", UserName: "Alice", OS: "macOS 15", Browser: "Firefox 140",
	At: time.Date(2026, 3, 4, 5, 6, 7, 0, time.UTC),
}

func TestEmailAlertContent(t *testing.T) {
	f := newSMTPFake(t, nil)
	n := newTestNotifier(t, f, nil)
	if !n.FirstJoin(firstJoin) {
		t.Fatal("alert not queued")
	}
	waitFor(t, "the message", func() bool { return len(f.Msgs()) == 1 })
	msg := f.Msgs()[0]
	if msg.From != "alerts@aedes.example" || len(msg.Rcpt) != 2 || msg.Rcpt[0] != "ops@example.org" || msg.Rcpt[1] != "oncall@example.org" {
		t.Fatalf("envelope %q -> %v", msg.From, msg.Rcpt)
	}
	p := parseMsg(t, msg.Data)
	if got := p.hdr.Get("From"); !strings.Contains(got, "alerts@aedes.example") {
		t.Fatalf("From %q", got)
	}
	if got := p.hdr.Get("To"); !strings.Contains(got, "ops@example.org") || !strings.Contains(got, "oncall@example.org") {
		t.Fatalf("To %q", got)
	}
	if got := decodeSubject(t, p.hdr); got != "Aedes: Alice joined room project-alpha" {
		t.Fatalf("Subject %q", got)
	}
	if got := p.hdr.Get("Date"); got != "Wed, 04 Mar 2026 05:06:07 +0000" {
		t.Fatalf("Date %q", got)
	}
	if p.hdr.Get("Message-Id") == "" || !strings.HasSuffix(p.hdr.Get("Message-Id"), "@aedes.example>") {
		t.Fatalf("Message-ID %q", p.hdr.Get("Message-Id"))
	}
	for _, want := range []string{"Alice", "macOS 15", "Firefox 140", "https://aedes.example/join/project-alpha", "2026-03-04 05:06:07 UTC"} {
		if !strings.Contains(p.text, want) {
			t.Errorf("text part lacks %q:\n%s", want, p.text)
		}
		if !strings.Contains(p.html, want) {
			t.Errorf("html part lacks %q:\n%s", want, p.html)
		}
	}
	if !strings.Contains(p.html, `href="https://aedes.example/join/project-alpha"`) {
		t.Errorf("room link missing:\n%s", p.html)
	}
	// The fake records the message before it answers 250: Sent is counted once the session
	// is over, so wait for it instead of reading it at once.
	waitFor(t, "the sent counter", func() bool { return n.Stats().Sent == 1 })
	if n.Stats().Failed != 0 {
		t.Fatalf("stats %+v", n.Stats())
	}
}

func TestEmailAlertWithoutPublicURLAndUnknownFields(t *testing.T) {
	f := newSMTPFake(t, nil)
	n := newTestNotifier(t, f, func(c *Config) { c.PublicURL = "" })
	n.FirstJoin(JoinInfo{RoomID: "r1", At: firstJoin.At})
	waitFor(t, "the message", func() bool { return len(f.Msgs()) == 1 })
	p := parseMsg(t, f.Msgs()[0].Data)
	if strings.Contains(p.html, "href=") || strings.Contains(p.text, "http") {
		t.Fatalf("a link without a public URL:\n%s\n%s", p.text, p.html)
	}
	if strings.Count(p.text, "unknown") != 4 || !strings.Contains(p.text, "r1") {
		t.Fatalf("text:\n%s", p.text)
	}
}

func TestEmailHTMLEscapesEveryField(t *testing.T) {
	f := newSMTPFake(t, nil)
	n := newTestNotifier(t, f, nil)
	evil := `<script>alert(1)</script>"'&<img src=x onerror=y>`
	n.FirstJoin(JoinInfo{RoomID: "room", UserName: evil, OS: evil, Browser: evil, At: firstJoin.At})
	waitFor(t, "the message", func() bool { return len(f.Msgs()) == 1 })
	p := parseMsg(t, f.Msgs()[0].Data)
	if strings.Contains(p.html, "<script") || strings.Contains(p.html, "<img") || strings.Contains(p.html, "onerror=y>") {
		t.Fatalf("a field reached the html unescaped:\n%s", p.html)
	}
	if !strings.Contains(p.html, "&lt;script&gt;alert(1)&lt;/script&gt;") {
		t.Fatalf("escaped form missing:\n%s", p.html)
	}
}

func TestEmailRoomLinkIsEscaped(t *testing.T) {
	f := newSMTPFake(t, nil)
	n := newTestNotifier(t, f, nil)
	n.FirstJoin(JoinInfo{RoomID: `a"><script>x</script>`, UserName: "u", At: firstJoin.At})
	waitFor(t, "the message", func() bool { return len(f.Msgs()) == 1 })
	p := parseMsg(t, f.Msgs()[0].Data)
	if strings.Contains(p.html, "<script") {
		t.Fatalf("room id in the html:\n%s", p.html)
	}
	if strings.Contains(p.html, `"><`) {
		t.Fatalf("attribute break-out:\n%s", p.html)
	}
}

func TestEmailHeaderInjectionInNames(t *testing.T) {
	cases := []struct {
		name string
		info JoinInfo
	}{
		{"crlf bcc in user", JoinInfo{UserName: "Mallory\r\nBcc: victim@evil.example", RoomID: "r", OS: "o", Browser: "b"}},
		{"lf subject in user", JoinInfo{UserName: "Mallory\nSubject: pwned", RoomID: "r", OS: "o", Browser: "b"}},
		{"cr only", JoinInfo{UserName: "Mallory\rX-Evil: 1", RoomID: "r", OS: "o", Browser: "b"}},
		{"line separator", JoinInfo{UserName: "M\u2028Bcc: v@e.example", RoomID: "r", OS: "o", Browser: "b"}},
		{"nul and bidi", JoinInfo{UserName: "M\x00\u202eBcc: v@e.example", RoomID: "r", OS: "o", Browser: "b"}},
		{"crlf in room", JoinInfo{UserName: "u", RoomID: "r\r\nBcc: v@e.example", OS: "o", Browser: "b"}},
		{"crlf in os and browser", JoinInfo{UserName: "u", RoomID: "r", OS: "o\r\nBcc: v@e.example", Browser: "b\r\nBcc: v@e.example"}},
		{"encoded word", JoinInfo{UserName: "=?utf-8?B?Cg==?=Bcc: v@e.example", RoomID: "r", OS: "o", Browser: "b"}},
		{"very long", JoinInfo{UserName: strings.Repeat("A\r\n", 5000), RoomID: "r", OS: "o", Browser: "b"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newSMTPFake(t, nil)
			n := newTestNotifier(t, f, nil)
			tc.info.At = firstJoin.At
			n.FirstJoin(tc.info)
			waitFor(t, "the message", func() bool { return len(f.Msgs()) == 1 })
			msg := f.Msgs()[0]
			if len(msg.Rcpt) != 2 {
				t.Fatalf("recipients %v", msg.Rcpt)
			}
			head, _, _ := strings.Cut(msg.Data, "\r\n\r\n")
			for _, line := range strings.Split(head, "\r\n") {
				if line == "" {
					continue
				}
				if !strings.HasPrefix(line, " ") && !strings.HasPrefix(line, "\t") {
					name, _, _ := strings.Cut(line, ":")
					switch name {
					case "From", "To", "Subject", "Date", "Message-ID", "MIME-Version", "Auto-Submitted", "Content-Type":
					default:
						t.Fatalf("injected header %q in:\n%s", line, head)
					}
				}
			}
			p := parseMsg(t, msg.Data)
			for _, k := range []string{"Bcc", "X-Evil", "Cc"} {
				if p.hdr.Get(k) != "" {
					t.Fatalf("header %s injected", k)
				}
			}
			if s := decodeSubject(t, p.hdr); strings.ContainsAny(s, "\r\n\x00") || len([]rune(s)) > maxSubjectRunes {
				t.Fatalf("subject %q", s)
			}
		})
	}
}

func TestEmailNonASCIISubjectIsEncoded(t *testing.T) {
	f := newSMTPFake(t, nil)
	n := newTestNotifier(t, f, nil)
	n.FirstJoin(JoinInfo{RoomID: "r", UserName: "Zoë 田中", At: firstJoin.At})
	waitFor(t, "the message", func() bool { return len(f.Msgs()) == 1 })
	p := parseMsg(t, f.Msgs()[0].Data)
	raw := p.hdr.Get("Subject")
	for _, r := range raw {
		if r > 127 {
			t.Fatalf("raw non-ASCII in the Subject header: %q", raw)
		}
	}
	if got := decodeSubject(t, p.hdr); got != "Aedes: Zoë 田中 joined room r" {
		t.Fatalf("subject %q", got)
	}
}

func TestEmailConfigAddressesAreValidated(t *testing.T) {
	good := Config{Host: "smtp.example", Port: 587, From: "a@example.org", To: []string{"b@example.org"}}
	for _, tc := range []struct {
		name string
		mod  func(*Config)
		ok   bool
	}{
		{"good", func(*Config) {}, true},
		{"display name", func(c *Config) { c.From = `"Aedes Alerts" <a@example.org>` }, true},
		{"crlf in from", func(c *Config) { c.From = "a@example.org\r\nBcc: x@evil.example" }, false},
		{"lf in to", func(c *Config) { c.To = []string{"b@example.org\nBcc: x@evil.example"} }, false},
		{"list in from", func(c *Config) { c.From = "a@example.org, c@example.org" }, false},
		{"list in to", func(c *Config) { c.To = []string{"b@example.org, c@example.org"} }, false},
		{"empty from", func(c *Config) { c.From = "" }, false},
		{"no at", func(c *Config) { c.From = "nobody" }, false},
		{"nul in to", func(c *Config) { c.To = []string{"b\x00@example.org"} }, false},
		{"no recipients", func(c *Config) { c.To = nil }, false},
		{"empty host", func(c *Config) { c.Host = "" }, false},
		{"host with newline", func(c *Config) { c.Host = "smtp.example\r\nX: y" }, false},
		{"port 0", func(c *Config) { c.Port = 0 }, false},
		{"port high", func(c *Config) { c.Port = 70000 }, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := good
			cfg.To = append([]string(nil), good.To...)
			tc.mod(&cfg)
			n, err := New(context.Background(), cfg)
			if (err == nil) != tc.ok {
				t.Fatalf("err=%v, want ok=%v", err, tc.ok)
			}
			if n != nil {
				n.Close()
			}
		})
	}
}

func TestEmailFromConfig(t *testing.T) {
	c := FromConfig(config.EmailConfig{
		Enabled: true,
		SMTP:    config.SMTPConfig{Host: "smtp.example", Port: 465, User: "u", Password: config.Secret("pw"), From: "a@example.org"},
		To:      []string{"b@example.org"},
	}, "https://aedes.example")
	if c.Host != "smtp.example" || c.Port != 465 || c.User != "u" || c.Password.Reveal() != "pw" || c.From != "a@example.org" ||
		len(c.To) != 1 || c.PublicURL != "https://aedes.example" {
		t.Fatalf("%+v", c)
	}
}

func TestEmailNotifyParameterPolicy(t *testing.T) {
	yes, no := true, false
	for _, tc := range []struct {
		name   string
		notify *bool
		send   bool
	}{{"absent", nil, true}, {"true", &yes, true}, {"false", &no, false}} {
		t.Run(tc.name, func(t *testing.T) {
			if ShouldSend(tc.notify) != tc.send {
				t.Fatalf("ShouldSend = %v", !tc.send)
			}
			f := newSMTPFake(t, nil)
			n := newTestNotifier(t, f, nil)
			info := firstJoin
			info.Notify = tc.notify
			if got := n.FirstJoin(info); got != tc.send {
				t.Fatalf("FirstJoin = %v", got)
			}
			if tc.send {
				waitFor(t, "the message", func() bool { return len(f.Msgs()) == 1 })
				return
			}
			// A later alert goes through; the opted-out one must not have produced a mail.
			if !n.FirstJoin(firstJoin) {
				t.Fatal("follow-up not queued")
			}
			waitFor(t, "the follow-up", func() bool { return len(f.Msgs()) >= 1 })
			if len(f.Msgs()) != 1 || n.Stats().OptedOut != 1 {
				t.Fatalf("msgs=%d stats=%+v", len(f.Msgs()), n.Stats())
			}
		})
	}
}

// SMTP down: logged, counted, and the server is not hammered: after a failure the next
// alerts are dropped for the backoff window, which doubles on each failed session.
func TestEmailSMTPDownBacksOffWithoutRetryStorm(t *testing.T) {
	clk := newMailClock()
	var dials atomic.Int64
	up := atomic.Bool{}
	f := newSMTPFake(t, nil)
	var logs syncBuf
	n := newTestNotifier(t, f, func(c *Config) {
		c.Clock = clk
		c.Logger = testLogger(&logs)
		c.Dial = func(ctx context.Context, network, addr string) (net.Conn, error) {
			dials.Add(1)
			if !up.Load() {
				return nil, errors.New("dial tcp 10.9.8.7:587: connect: connection refused (smtp.internal.example)")
			}
			var d net.Dialer
			return d.DialContext(ctx, network, addr)
		}
	})
	send := func() { n.FirstJoin(firstJoin) }
	wait := func(want func(Stats) bool) {
		t.Helper()
		waitFor(t, "stats", func() bool { return want(n.Stats()) })
	}

	send()
	wait(func(s Stats) bool { return s.Failed == 1 })
	for range 5 { // inside the first backoff window (1 min): dropped without a dial
		send()
	}
	wait(func(s Stats) bool { return s.Suppressed == 5 })
	if dials.Load() != 1 {
		t.Fatalf("%d dials during the backoff, want 1", dials.Load())
	}

	clk.Advance(BackoffBase) // window over: one more attempt, whose failure doubles the pause
	send()
	wait(func(s Stats) bool { return s.Failed == 2 })
	if dials.Load() != 2 {
		t.Fatalf("%d dials, want 2", dials.Load())
	}
	clk.Advance(BackoffBase) // 1 min is no longer enough
	send()
	wait(func(s Stats) bool { return s.Suppressed == 6 })
	if dials.Load() != 2 {
		t.Fatalf("%d dials inside the doubled window, want 2", dials.Load())
	}

	up.Store(true)
	clk.Advance(BackoffBase) // 2 min in total: the doubled window is over
	send()
	wait(func(s Stats) bool { return s.Sent == 1 })
	if len(f.Msgs()) != 1 {
		t.Fatalf("messages %d", len(f.Msgs()))
	}
	// Success clears the backoff: the next alert goes out at once.
	send()
	wait(func(s Stats) bool { return s.Sent == 2 })

	if out := logs.String(); !strings.Contains(out, "alert not sent") || !strings.Contains(out, "class=dial") {
		t.Fatalf("failure not logged: %s", out)
	}
	if out := logs.String(); strings.Contains(out, "10.9.8.7") || strings.Contains(out, "smtp.internal.example") || strings.Contains(out, "ops@example.org") {
		t.Fatalf("the log leaks the error text or the recipients: %s", out)
	}
}

func TestEmailBackoffIsCapped(t *testing.T) {
	clk := newMailClock()
	n := newTestNotifier(t, newSMTPFake(t, nil), func(c *Config) {
		c.Clock = clk
		c.Dial = func(context.Context, string, string) (net.Conn, error) { return nil, errors.New("down") }
	})
	for want := uint64(1); want <= 14; want++ {
		clk.Advance(BackoffMax)
		n.FirstJoin(firstJoin)
		waitFor(t, "failure", func() bool { return n.Stats().Failed == want })
	}
	if n.failUntil.Load()-clk.Now().UnixNano() > int64(BackoffMax) {
		t.Fatal("backoff exceeds the cap")
	}
}

// A stuck SMTP server must not block FirstJoin (the hub's caller), and the queue is bounded.
func TestEmailFirstJoinNeverBlocks(t *testing.T) {
	release := make(chan struct{})
	entered := make(chan struct{}, 1)
	n := newTestNotifier(t, newSMTPFake(t, nil), func(c *Config) {
		c.QueueSize = 2
		c.Dial = func(ctx context.Context, _, _ string) (net.Conn, error) {
			select {
			case entered <- struct{}{}:
			default:
			}
			select {
			case <-release:
			case <-ctx.Done():
			}
			return nil, errors.New("down")
		}
	})
	done := make(chan struct{})
	go func() {
		defer close(done)
		for range 100 {
			n.FirstJoin(firstJoin)
		}
	}()
	select {
	case <-done:
	case <-time.After(15 * time.Second):
		t.Fatal("FirstJoin blocked on a stuck SMTP server")
	}
	<-entered
	s := n.Stats()
	if s.Queued+s.Dropped != 100 || s.Dropped < 90 || s.Queued > 4 {
		t.Fatalf("queue not bounded: %+v", s)
	}
	close(release)
}

func TestEmailAuth(t *testing.T) {
	f := newSMTPFake(t, func(f *smtpFake) { f.AuthUser, f.AuthPass = "mailer", mailSecret })
	var logs syncBuf
	n := newTestNotifier(t, f, func(c *Config) {
		c.User, c.Password, c.Logger = "mailer", config.Secret(mailSecret), testLogger(&logs)
	})
	n.FirstJoin(firstJoin)
	waitFor(t, "the message", func() bool { return len(f.Msgs()) == 1 })
	if a := f.Auths(); len(a) != 1 || a[0] != "mailer:"+mailSecret {
		t.Fatalf("auth attempts %v", a)
	}
	if strings.Contains(f.Msgs()[0].Data, mailSecret) || strings.Contains(logs.String(), mailSecret) {
		t.Fatal("the password is in the message or in the log")
	}
}

func TestEmailWrongPasswordFailsAndIsNotLogged(t *testing.T) {
	f := newSMTPFake(t, func(f *smtpFake) { f.AuthUser, f.AuthPass = "mailer", mailSecret })
	var logs syncBuf
	n := newTestNotifier(t, f, func(c *Config) {
		c.User, c.Password, c.Logger = "mailer", config.Secret("wrong-pw-123"), testLogger(&logs)
	})
	n.FirstJoin(firstJoin)
	waitFor(t, "the failure", func() bool { return n.Stats().Failed == 1 })
	if len(f.Msgs()) != 0 {
		t.Fatal("a message was delivered with bad credentials")
	}
	out := logs.String()
	if !strings.Contains(out, "class=auth") || strings.Contains(out, "wrong-pw-123") || strings.Contains(out, mailSecret) || strings.Contains(out, "535") {
		t.Fatalf("log: %s", out)
	}
}

// The password is never sent in clear to a server that is not on loopback.
func TestEmailPlainAuthRefusedOverClearTextToRemoteHost(t *testing.T) {
	f := newSMTPFake(t, func(f *smtpFake) { f.AuthUser, f.AuthPass = "mailer", mailSecret })
	n := newTestNotifier(t, f, func(c *Config) {
		c.Host, c.Port, c.User, c.Password = "mail.example.test", 587, "mailer", config.Secret(mailSecret)
		c.Dial = func(ctx context.Context, network, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, network, f.Addr())
		}
	})
	n.FirstJoin(firstJoin)
	waitFor(t, "the failure", func() bool { return n.Stats().Failed == 1 })
	if len(f.Auths()) != 0 {
		t.Fatalf("the password reached the server in clear: %v", f.Auths())
	}
	for _, c := range f.Cmds() {
		if c == "AUTH" {
			t.Fatal("AUTH was attempted over a clear-text remote connection")
		}
	}
}

func TestEmailSTARTTLS(t *testing.T) {
	srvTLS, cliTLS := testTLS(t)
	f := newSMTPFake(t, func(f *smtpFake) { f.TLS, f.AuthUser, f.AuthPass = srvTLS, "mailer", mailSecret })
	n := newTestNotifier(t, f, func(c *Config) {
		c.TLSConfig, c.User, c.Password = cliTLS, "mailer", config.Secret(mailSecret)
	})
	n.FirstJoin(firstJoin)
	waitFor(t, "the message", func() bool { return len(f.Msgs()) == 1 })
	if !f.Msgs()[0].OnTLS {
		t.Fatal("the message travelled in clear although STARTTLS was offered")
	}
	if len(f.Auths()) != 1 {
		t.Fatalf("auth %v", f.Auths())
	}
}

// An untrusted certificate fails the send; the notifier does not fall back to clear text.
func TestEmailSTARTTLSWithUntrustedCertificateDoesNotDowngrade(t *testing.T) {
	srvTLS, _ := testTLS(t)
	f := newSMTPFake(t, func(f *smtpFake) { f.TLS, f.AuthUser, f.AuthPass = srvTLS, "mailer", mailSecret })
	var logs syncBuf
	n := newTestNotifier(t, f, func(c *Config) {
		c.User, c.Password, c.Logger = "mailer", config.Secret(mailSecret), testLogger(&logs)
	})
	n.FirstJoin(firstJoin)
	waitFor(t, "the failure", func() bool { return n.Stats().Failed == 1 })
	if len(f.Msgs()) != 0 || len(f.Auths()) != 0 {
		t.Fatalf("delivered or authenticated over an unverified channel: msgs=%d auths=%v", len(f.Msgs()), f.Auths())
	}
	if !strings.Contains(logs.String(), "class=tls") {
		t.Fatalf("log: %s", logs.String())
	}
}

func TestEmailImplicitTLSOnPort465(t *testing.T) {
	srvTLS, cliTLS := testTLS(t)
	f := newSMTPFake(t, func(f *smtpFake) { f.TLS, f.Implicit = srvTLS, true })
	n := newTestNotifier(t, f, func(c *Config) {
		c.Port, c.TLSConfig = 465, cliTLS
		c.Dial = func(ctx context.Context, network, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, network, f.Addr())
		}
	})
	n.FirstJoin(firstJoin)
	waitFor(t, "the message", func() bool { return len(f.Msgs()) == 1 })
	if !f.Msgs()[0].OnTLS {
		t.Fatal("not on TLS")
	}
}

func TestEmailRecipientHandling(t *testing.T) {
	t.Run("one refused, one accepted", func(t *testing.T) {
		f := newSMTPFake(t, func(f *smtpFake) { f.RejectRcpt = map[string]string{"ops@example.org": "550 no such user"} })
		n := newTestNotifier(t, f, nil)
		n.FirstJoin(firstJoin)
		waitFor(t, "the message", func() bool { return len(f.Msgs()) == 1 })
		if r := f.Msgs()[0].Rcpt; len(r) != 1 || r[0] != "oncall@example.org" {
			t.Fatalf("rcpt %v", r)
		}
	})
	t.Run("all refused", func(t *testing.T) {
		f := newSMTPFake(t, func(f *smtpFake) {
			f.RejectRcpt = map[string]string{"ops@example.org": "550 no", "oncall@example.org": "550 no"}
		})
		n := newTestNotifier(t, f, nil)
		n.FirstJoin(firstJoin)
		waitFor(t, "the failure", func() bool { return n.Stats().Failed == 1 })
		if len(f.Msgs()) != 0 {
			t.Fatal("delivered")
		}
	})
}

func TestEmailServerRefusals(t *testing.T) {
	for _, tc := range []struct {
		name, class string
		mod         func(*smtpFake)
	}{
		{"greeting 421", "dial", func(f *smtpFake) { f.Greeting = "421 try later" }},
		{"data rejected", "data", func(f *smtpFake) { f.DataReply = "554 spam" }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newSMTPFake(t, tc.mod)
			var logs syncBuf
			n := newTestNotifier(t, f, func(c *Config) { c.Logger = testLogger(&logs) })
			n.FirstJoin(firstJoin)
			waitFor(t, "the failure", func() bool { return n.Stats().Failed == 1 })
			if !strings.Contains(logs.String(), "class="+tc.class) {
				t.Fatalf("log: %s", logs.String())
			}
			if strings.Contains(logs.String(), "spam") || strings.Contains(logs.String(), "try later") {
				t.Fatalf("server text in the log: %s", logs.String())
			}
		})
	}
}

// A server that accepts the connection and never speaks costs one session timeout, not a
// stuck worker.
func TestEmailSessionTimeout(t *testing.T) {
	n := newTestNotifier(t, newSMTPFake(t, nil), func(c *Config) {
		c.SessionTimeout = 30 * time.Millisecond
		c.Dial = func(context.Context, string, string) (net.Conn, error) {
			a, b := net.Pipe()
			t.Cleanup(func() { _ = b.Close() }) // the peer stays silent
			return a, nil
		}
	})
	n.FirstJoin(firstJoin)
	waitFor(t, "the failure", func() bool { return n.Stats().Failed == 1 })
}

// Close aborts a session in progress and ends the worker (goleak verifies the rest).
func TestEmailCloseAbortsTheSessionInProgress(t *testing.T) {
	started := make(chan struct{}, 1)
	peer := make(chan net.Conn, 1)
	n, err := New(context.Background(), Config{
		Host: "127.0.0.1", Port: 2525, From: "a@example.org", To: []string{"b@example.org"}, SessionTimeout: time.Hour,
		Dial: func(context.Context, string, string) (net.Conn, error) {
			a, b := net.Pipe()
			peer <- b
			started <- struct{}{}
			return a, nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	n.FirstJoin(firstJoin)
	<-started
	b := <-peer
	defer func() { _ = b.Close() }()
	done := make(chan struct{})
	go func() { n.Close(); close(done) }()
	select {
	case <-done:
	case <-time.After(15 * time.Second):
		t.Fatal("Close did not abort the SMTP session")
	}
	if n.FirstJoin(firstJoin) {
		t.Fatal("a closed notifier accepts alerts")
	}
	n.Close() // idempotent
}

func TestEmailParentContextEndsTheWorker(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	n, err := New(ctx, Config{Host: "127.0.0.1", Port: 2525, From: "a@example.org", To: []string{"b@example.org"}})
	if err != nil {
		t.Fatal(err)
	}
	cancel()
	n.Close() // returns: the worker already left
}

func TestEmailQueuedAlertsAreDroppedOnClose(t *testing.T) {
	entered := make(chan struct{}, 1)
	n, err := New(context.Background(), Config{
		Host: "127.0.0.1", Port: 2525, From: "a@example.org", To: []string{"b@example.org"}, QueueSize: 4,
		Dial: func(ctx context.Context, _, _ string) (net.Conn, error) {
			entered <- struct{}{}
			<-ctx.Done()
			return nil, ctx.Err()
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	n.FirstJoin(firstJoin)
	<-entered
	for range 3 {
		n.FirstJoin(firstJoin)
	}
	n.Close()
	if s := n.Stats(); s.Queued != 4 || s.Dropped != 3 || s.Sent != 0 {
		t.Fatalf("stats %+v", s)
	}
}

func TestEmailRoomURL(t *testing.T) {
	for _, tc := range []struct{ base, room, want string }{
		{"https://aedes.example", "alpha", "https://aedes.example/join/alpha"},
		{"https://aedes.example/", "alpha", "https://aedes.example/join/alpha"},
		{"https://aedes.example/base//", "a b", "https://aedes.example/base/join/a%20b"},
		{"", "alpha", ""},
		{"https://aedes.example", "", ""},
		{"https://aedes.example", "a/../b", "https://aedes.example/join/a%2F..%2Fb"},
	} {
		if got := RoomURL(tc.base, tc.room); got != tc.want {
			t.Errorf("RoomURL(%q,%q) = %q, want %q", tc.base, tc.room, got, tc.want)
		}
	}
}

func TestEmailCleanField(t *testing.T) {
	for _, tc := range []struct {
		in   string
		max  int
		want string
	}{
		{"Alice", 10, "Alice"},
		{"  Alice \t  Smith  ", 20, "Alice Smith"},
		{"a\r\nb", 10, "a b"},
		{"a\x00b", 10, "ab"},
		{"a\u202eb\u200bc\u2066d", 10, "abcd"},
		{"a\u2028b\u2029c", 10, "a b c"},
		{"é田", 10, "é田"},
		{"abcdef", 3, "abc"},
		{"\xff\xfeok", 10, "ok"},
		{"\r\n", 10, ""},
		{"", 10, ""},
	} {
		if got := CleanField(tc.in, tc.max); got != tc.want {
			t.Errorf("CleanField(%q,%d) = %q, want %q", tc.in, tc.max, got, tc.want)
		}
	}
}

func TestEmailTemplateKeepsFieldsOutOfAttributes(t *testing.T) {
	// The only attribute built from data is the room link: an injected scheme must be neutralised.
	n, err := New(context.Background(), Config{
		Host: "127.0.0.1", Port: 2525, From: "a@example.org", To: []string{"b@example.org"}, PublicURL: "javascript:alert(1)//",
		Dial: func(context.Context, string, string) (net.Conn, error) { return nil, errors.New("unused") },
	})
	if err != nil {
		t.Fatal(err)
	}
	defer n.Close()
	raw, err := n.buildMessage(job{info: JoinInfo{RoomID: "r", UserName: "u"}, at: firstJoin.At})
	if err != nil {
		t.Fatal(err)
	}
	p := parseMsg(t, string(raw))
	if strings.Contains(p.html, `href="javascript:`) {
		t.Fatalf("javascript: URL in an attribute:\n%s", p.html)
	}
}

func TestEmailBuildMessageHeaderCheck(t *testing.T) {
	if err := checkHeaders([]byte("From: a\r\nTo: b\r\nSubject: s\r\nBcc: x\r\n\r\nbody")); err == nil {
		t.Fatal("an unexpected header is accepted")
	}
	if err := checkHeaders([]byte("From: a\r\nFrom: b\r\nTo: b\r\n\r\nbody")); err == nil {
		t.Fatal("a duplicated header is accepted")
	}
	if err := checkHeaders([]byte("From: a\r\nTo: b\r\nSubject: s\r\nDate: d\r\nContent-Type: x\r\n\r\n")); err != nil {
		t.Fatalf("a valid block is refused: %v", err)
	}
}

// Long subjects with non-ASCII names must be folded: the standard library's Q encoder does not,
// and a header line over 998 octets is refused by real MTAs.
func TestEmailSubjectIsFoldedWithinHeaderLimits(t *testing.T) {
	long := strings.Repeat("word ", 40)
	for _, tc := range []struct{ name, user string }{
		{"64 emoji", strings.Repeat("\U0001F600", 64)},
		{"128 CJK", strings.Repeat("\u7530", 128)},
		{"mixed", strings.Repeat("Zo\u00eb \u7530\U0001F600 ", 20)},
		{"long ascii", long},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newSMTPFake(t, nil)
			n := newTestNotifier(t, f, nil)
			n.FirstJoin(JoinInfo{RoomID: "r", UserName: tc.user, At: firstJoin.At})
			waitFor(t, "the message", func() bool { return len(f.Msgs()) == 1 })
			data := f.Msgs()[0].Data
			head, _, _ := strings.Cut(data, "\r\n\r\n")
			for _, line := range strings.Split(head, "\r\n") {
				if len(line) > 998 {
					t.Fatalf("header line of %d octets", len(line))
				}
				if len(line) > foldWidth && !strings.HasPrefix(line, "Content-Type") {
					t.Fatalf("header line of %d characters (want <= %d): %q", len(line), foldWidth, line)
				}
			}
			p := parseMsg(t, data)
			want := CleanField("Aedes: "+CleanField(tc.user, maxUserRunes)+" joined room r", maxSubjectRunes)
			want = strings.ReplaceAll(want, "=?", "= ?")
			if got := decodeSubject(t, p.hdr); got != want {
				t.Fatalf("subject decodes to %q, want %q", got, want)
			}
		})
	}
}

func TestEmailManyRecipientsAreFolded(t *testing.T) {
	var to []string
	for i := range 60 {
		to = append(to, fmt.Sprintf("recipient-number-%02d@example.org", i))
	}
	f := newSMTPFake(t, nil)
	n := newTestNotifier(t, f, func(c *Config) { c.To = to })
	n.FirstJoin(firstJoin)
	waitFor(t, "the message", func() bool { return len(f.Msgs()) == 1 })
	head, _, _ := strings.Cut(f.Msgs()[0].Data, "\r\n\r\n")
	for _, line := range strings.Split(head, "\r\n") {
		if len(line) > 998 {
			t.Fatalf("To line of %d octets", len(line))
		}
	}
	if got, err := mail.ParseAddressList(parseMsg(t, f.Msgs()[0].Data).hdr.Get("To")); err != nil || len(got) != 60 {
		t.Fatalf("To list: %d (%v)", len(got), err)
	}
}
