package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/textproto"
	"reflect"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unsafe"

	"github.com/E2BRAdvisory/aedes/backend/internal/geoip"
	"github.com/E2BRAdvisory/aedes/backend/internal/notify"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/webhook"
)

// P2-T25 wiring: the first-join email alert and the geo-IP lookup are consumers of the room
// event fan-out, built from notify.email.* and geoip.*, fed with peer facts through
// attachPeers, closed with the application.

// t25SMTP is a minimal in-process SMTP receiver (no external network).
type t25SMTP struct {
	ln   net.Listener
	mu   sync.Mutex
	msgs []string
	wg   sync.WaitGroup
}

func newT25SMTP(t *testing.T) *t25SMTP {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	s := &t25SMTP{ln: ln}
	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			s.wg.Add(1)
			go func() {
				defer s.wg.Done()
				defer func() { _ = c.Close() }()
				s.serve(c)
			}()
		}
	}()
	t.Cleanup(func() { _ = ln.Close(); s.wg.Wait() })
	return s
}

func (s *t25SMTP) serve(c net.Conn) {
	tp := textproto.NewConn(c)
	_ = tp.PrintfLine("220 t25 ESMTP")
	for {
		line, err := tp.ReadLine()
		if err != nil {
			return
		}
		switch strings.ToUpper(strings.Fields(line + " x")[0]) {
		case "EHLO", "HELO":
			_ = tp.PrintfLine("250 t25")
		case "DATA":
			_ = tp.PrintfLine("354 go")
			b, err := io.ReadAll(tp.DotReader())
			if err != nil {
				return
			}
			s.mu.Lock()
			s.msgs = append(s.msgs, string(b))
			s.mu.Unlock()
			_ = tp.PrintfLine("250 queued")
		case "QUIT":
			_ = tp.PrintfLine("221 bye")
			return
		default: // MAIL, RCPT, RSET, NOOP
			_ = tp.PrintfLine("250 ok")
		}
	}
}

func (s *t25SMTP) port() int { return s.ln.Addr().(*net.TCPAddr).Port }
func (s *t25SMTP) messages() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string(nil), s.msgs...)
}

func (s *t25SMTP) waitMessages(t *testing.T, n int) []string {
	t.Helper()
	deadline := time.Now().Add(15 * time.Second)
	for {
		if m := s.messages(); len(m) >= n {
			return m
		}
		if time.Now().After(deadline) {
			t.Fatalf("SMTP server got %d messages, want %d", len(s.messages()), n)
		}
		time.Sleep(2 * time.Millisecond)
	}
}

func t25EmailConfig(port int) string {
	return fmt.Sprintf(`notify:
  email:
    enabled: true
    smtp:
      host: 127.0.0.1
      port: %d
      from: alerts@aedes.example
    to: [ops@example.org]
`, port)
}

// t25Facts is the fake peer source: facts by peer id, plus a webhook template.
type t25Facts struct {
	mu    sync.Mutex
	facts map[room.PeerID]peerFacts
	tpl   map[room.PeerID]webhook.JoinData
}

func (f *t25Facts) PeerFacts(_ room.RoomID, p room.PeerID) (peerFacts, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	v, ok := f.facts[p]
	return v, ok
}
func (f *t25Facts) PeerJoin(_ room.RoomID, p room.PeerID) (webhook.JoinData, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	v, ok := f.tpl[p]
	return v, ok
}
func (f *t25Facts) RoomInfo(room.RoomID) (webhook.RoomCreatedData, bool) {
	return webhook.RoomCreatedData{}, false
}

// t25Start runs the server with the fake peer source attached and returns the event sink.
func t25Start(t *testing.T, extra string, src *t25Facts) room.EventSink {
	t.Helper()
	var sink room.EventSink
	startServer(t, extra, hooks{
		OnEvents: func(s room.EventSink) { sink = s },
		OnPeers:  func(attach func(webhookDirectory, peerFactsSource)) { attach(src, src) },
	})
	if sink == nil {
		t.Fatal("no event sink")
	}
	return sink
}

func TestMainWiringNotifyFirstJoinEmail(t *testing.T) {
	smtpSrv := newT25SMTP(t)
	src := &t25Facts{facts: map[room.PeerID]peerFacts{
		"p1": {Name: "Alice", OS: "macOS 15", Browser: "Firefox 140", IP: netip.MustParseAddr("8.8.8.8")},
		"p2": {Name: "Bob", OS: "Linux", Browser: "Chrome 130"},
		"p3": {Name: "Carol", OS: "Windows 11", Browser: "Edge 130"},
	}}
	sink := t25Start(t, t25EmailConfig(smtpSrv.port()), src)

	sink.Publish(room.PeerJoined{Peer: "p1"})
	first := smtpSrv.waitMessages(t, 1)[0]
	for _, want := range []string{"Alice", "macOS 15", "Firefox 140", "alerts@aedes.example", "joined room"} {
		if !strings.Contains(first, want) {
			t.Errorf("alert lacks %q:\n%s", want, first)
		}
	}
	if strings.Contains(first, "8.8.8.8") {
		t.Error("the client address is in the alert")
	}

	// A second member of the same room is not a first join. The room is then closed, so the
	// next join starts a new conversation: its mail proves the one for Bob was never queued
	// (the worker is FIFO).
	sink.Publish(room.PeerJoined{Peer: "p2"})
	sink.Publish(room.RoomClosed{Reason: room.CloseReasonIdle})
	sink.Publish(room.PeerJoined{Peer: "p3"})
	msgs := smtpSrv.waitMessages(t, 2)
	if len(msgs) != 2 || !strings.Contains(msgs[1], "Carol") || strings.Contains(msgs[1], "Bob") {
		t.Fatalf("messages: %d\n%v", len(msgs), msgs)
	}
	if strings.Contains(strings.Join(msgs, "\n"), "Bob") {
		t.Fatal("the second member of a room produced an alert")
	}
}

// Exactly one alert for any number of concurrent first joins of the same room.
func TestMainWiringNotifyConcurrentFirstJoinsAlertOnce(t *testing.T) {
	smtpSrv := newT25SMTP(t)
	src := &t25Facts{facts: map[room.PeerID]peerFacts{}}
	for i := range 32 {
		src.facts[room.PeerID(fmt.Sprintf("p%d", i))] = peerFacts{Name: fmt.Sprintf("racer%d", i)}
	}
	src.facts["after"] = peerFacts{Name: "barrier"}
	sink := t25Start(t, t25EmailConfig(smtpSrv.port()), src)

	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := range 32 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			sink.Publish(room.PeerJoined{Peer: room.PeerID(fmt.Sprintf("p%d", i))})
		}()
	}
	close(start)
	wg.Wait()
	sink.Publish(room.RoomClosed{})
	sink.Publish(room.PeerJoined{Peer: "after"})
	msgs := smtpSrv.waitMessages(t, 2)
	if len(msgs) != 2 || !strings.Contains(msgs[1], "barrier") || strings.Contains(msgs[1], "racer") {
		t.Fatalf("%d messages; the barrier mail must be the second and last", len(msgs))
	}
	if !strings.Contains(msgs[0], "racer") {
		t.Fatalf("the first alert is not one of the racers:\n%s", msgs[0])
	}
}

// notify=false on the first join suppresses the alert (and a later join does not make up for it).
func TestMainWiringNotifyJoinParameterOptOut(t *testing.T) {
	smtpSrv := newT25SMTP(t)
	no := false
	src := &t25Facts{facts: map[room.PeerID]peerFacts{
		"quiet":   {Name: "Quiet", Notify: &no},
		"second":  {Name: "Second"},
		"barrier": {Name: "Barrier"},
	}}
	sink := t25Start(t, t25EmailConfig(smtpSrv.port()), src)
	sink.Publish(room.PeerJoined{Peer: "quiet"})
	sink.Publish(room.PeerJoined{Peer: "second"})
	sink.Publish(room.RoomClosed{})
	sink.Publish(room.PeerJoined{Peer: "barrier"})
	msgs := smtpSrv.waitMessages(t, 1)
	if len(msgs) != 1 || !strings.Contains(msgs[0], "Barrier") {
		t.Fatalf("messages %d: the opt-out must produce no mail\n%v", len(msgs), msgs)
	}
	if strings.Contains(msgs[0], "Quiet") || strings.Contains(msgs[0], "Second") {
		t.Fatal("a suppressed alert was sent")
	}
}

// Without facts (no source attached yet, or the peer is gone) the alert still carries the room
// and the date.
func TestMainWiringNotifyWithoutFacts(t *testing.T) {
	smtpSrv := newT25SMTP(t)
	var sink room.EventSink
	startServer(t, t25EmailConfig(smtpSrv.port()), hooks{OnEvents: func(s room.EventSink) { sink = s }})
	sink.Publish(room.PeerJoined{Peer: "ghost"})
	m := smtpSrv.waitMessages(t, 1)[0]
	if !strings.Contains(m, "joined room") || !strings.Contains(m, "unknown") {
		t.Fatalf("alert:\n%s", m)
	}
}

// With notify.email off the notifier is not built and the sink is not registered; with it on,
// both are.
func TestMainWiringNotifyOffUnlessEnabled(t *testing.T) {
	for _, tc := range []struct {
		name    string
		enabled bool
	}{{"off", false}, {"on", true}} {
		t.Run(tc.name, func(t *testing.T) {
			smtpSrv := newT25SMTP(t)
			cfg := t25EmailConfig(smtpSrv.port())
			if !tc.enabled {
				cfg = strings.Replace(cfg, "enabled: true", "enabled: false", 1)
			}
			var built *app
			startServer(t, cfg, hooks{OnApp: func(a *app) { built = a }})
			names := t25SinkNames(built)
			if tc.enabled != (built.notifier != nil) || tc.enabled != slices.Contains(names, "notify") {
				t.Fatalf("enabled=%v notifier=%v sinks=%v", tc.enabled, built.notifier != nil, names)
			}
		})
	}
}

func t25SinkNames(a *app) []string {
	var out []string
	for _, s := range a.events.sinks {
		out = append(out, s.name)
	}
	return out
}

// Shutdown closes what the application owns: the notifier and the geo resolver are in the
// closers. The test closer registered first runs last, after theirs, and looks at them.
func TestMainWiringNotifyAndGeoIPClosedAtShutdown(t *testing.T) {
	smtpSrv := newT25SMTP(t)
	geo := newT25Geo(t)
	cfg := t25EmailConfig(smtpSrv.port()) + fmt.Sprintf("geoip:\n  enabled: true\n  url_template: %s/json/{ip}\n", geo.srv.URL)
	var built atomic.Pointer[app]
	verdict := make(chan string, 1)
	ts := startServer(t, cfg, hooks{
		OnApp: func(a *app) { built.Store(a) },
		Closers: []func(){func() {
			a := built.Load()
			switch {
			case a == nil || a.notifier == nil || a.geo == nil:
				verdict <- "components not built"
			case a.notifier.FirstJoin(notify.JoinInfo{RoomID: "late"}):
				verdict <- "the notifier still accepts alerts after the shutdown"
			case a.notifier.Stats().Dropped != 1:
				verdict <- "the notifier did not count the refused alert"
			default:
				if _, err := a.geo.Lookup(context.Background(), netip.MustParseAddr("8.8.8.8")); !errors.Is(err, geoip.ErrClosed) {
					verdict <- fmt.Sprintf("the geo resolver still works after the shutdown (%v)", err)
					return
				}
				verdict <- ""
			}
		}},
	})
	ts.cancel()
	select {
	case v := <-verdict:
		if v != "" {
			t.Fatal(v)
		}
	case <-time.After(15 * time.Second):
		t.Fatal("the closers did not run")
	}
}

// A real manager feeds the same fan-out: a sub-room created with a Parent is remembered as a
// breakout from its RoomCreated event (so it never alerts) and forgotten when it closes.
func TestMainWiringNotifySinkTracksBreakoutRooms(t *testing.T) {
	out := &t25Sender{}
	ns := newNotifySink(out, &peerBinding{})
	m := t23Manager(t, ns)
	ctx := context.Background()
	const child room.RoomID = "alpha~b1-0123456789ab"
	const plain room.RoomID = "custom-sub" // not in the breakout grammar: only the event tells
	if _, _, err := m.GetOrCreate(ctx, "alpha", true, room.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	for _, id := range []room.RoomID{child, plain} {
		if _, _, err := m.GetOrCreate(ctx, id, true, room.CreateOptions{Parent: &room.BreakoutLink{ParentID: "alpha"}}); err != nil {
			t.Fatal(err)
		}
	}
	waitCond(t, "RoomCreated events", func() bool { return ns.isBreakout(plain) })
	if !ns.isBreakout(child) || ns.isBreakout("alpha") {
		t.Fatal("breakout detection")
	}
	sctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := m.Shutdown(sctx, "test"); err != nil {
		t.Fatal(err)
	}
	waitCond(t, "RoomClosed events", func() bool {
		ns.mu.Lock()
		defer ns.mu.Unlock()
		return len(ns.breakouts) == 0
	})
	if out.count() != 0 {
		t.Fatalf("alerts without any join: %d", out.count())
	}
}

type t25Sender struct {
	mu   sync.Mutex
	got  []notify.JoinInfo
	full bool
}

func (s *t25Sender) FirstJoin(i notify.JoinInfo) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.got = append(s.got, i)
	return !s.full
}
func (s *t25Sender) count() int { s.mu.Lock(); defer s.mu.Unlock(); return len(s.got) }

func waitCond(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timeout waiting for %s", what)
		}
		time.Sleep(2 * time.Millisecond)
	}
}

// The notify sink passes the facts and the event time to the alert and never blocks on a full queue.
func TestNotifySinkPassesFactsAndIgnoresOtherEvents(t *testing.T) {
	out := &t25Sender{full: true} // the notifier refuses (queue full): the sink must not care
	no := false
	ns := newNotifySink(out, &t25Facts{facts: map[room.PeerID]peerFacts{
		"p1": {Name: "Alice", OS: "os", Browser: "br", Notify: &no},
	}})
	for _, e := range []room.Event{room.RoomCreated{}, room.PeerLeft{Peer: "p1"}, room.RoomRebuilt{}} {
		ns.Publish(e)
	}
	if out.count() != 0 {
		t.Fatal("an event that is not a join caused an alert")
	}
	ns.Publish(room.PeerJoined{Peer: "p1"})
	ns.Publish(room.PeerJoined{Peer: "p2"})
	if out.count() != 1 {
		t.Fatalf("%d alerts, want 1", out.count())
	}
	got := out.got[0]
	if got.UserName != "Alice" || got.OS != "os" || got.Browser != "br" || got.Notify == nil || *got.Notify {
		t.Fatalf("%+v", got)
	}
}

// ---- geo-IP ----

type t25Geo struct {
	srv   *httptest.Server
	mu    sync.Mutex
	paths []string
}

func newT25Geo(t *testing.T) *t25Geo {
	t.Helper()
	g := &t25Geo{}
	g.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		g.mu.Lock()
		g.paths = append(g.paths, r.URL.Path)
		g.mu.Unlock()
		_, _ = w.Write([]byte(`{"country":"Italy","city":"Milan","status":"success"}`))
	}))
	t.Cleanup(g.srv.Close)
	return g
}

func (g *t25Geo) requests() []string {
	g.mu.Lock()
	defer g.mu.Unlock()
	return append([]string(nil), g.paths...)
}

func t25GeoWebhookConfig(t *testing.T, receiverURL, geoURL string) string {
	t.Helper()
	return t23WebhookConfig(receiverURL, randomSecret(t), "[join]") +
		fmt.Sprintf("geoip:\n  enabled: true\n  url_template: %s/json/{ip}\n  timeout: 2s\n  cache_ttl: 1h\n", geoURL)
}

func TestMainWiringGeoIPAttachesPeerGeoToJoinWebhook(t *testing.T) {
	rc := newT23Receiver(t, nil)
	geo := newT25Geo(t)
	pub := netip.MustParseAddr("8.8.8.8")
	src := &t25Facts{
		facts: map[room.PeerID]peerFacts{
			"first":   {IP: pub},
			"private": {IP: netip.MustParseAddr("10.1.2.3")},
			"nofacts": {},
		},
		tpl: map[room.PeerID]webhook.JoinData{"first": {PeerName: "Alice"}, "private": {PeerName: "Priv"}},
	}
	sink := t25Start(t, t25GeoWebhookConfig(t, rc.srv.URL, geo.srv.URL), src)

	// The cache is cold: the first join is delivered with peer_geo null (never waits), and the
	// lookup starts in the background.
	sink.Publish(room.PeerJoined{Peer: "first"})
	h := rc.waitHits(t, 1)[0]
	if !strings.Contains(h.body, `"peer_name":"Alice"`) || !strings.Contains(h.body, `"peer_geo":null`) {
		t.Fatalf("cold join: %s", h.body)
	}
	// Once the answer is cached, the next join of the same address carries it.
	var last string
	for i := 2; ; i++ {
		sink.Publish(room.PeerJoined{Peer: "first"})
		last = rc.waitHits(t, i)[i-1].body
		if !strings.Contains(last, `"peer_geo":null`) {
			break
		}
		if i > 400 {
			t.Fatalf("peer_geo never attached: %s", last)
		}
		time.Sleep(5 * time.Millisecond)
	}
	if !strings.Contains(last, `"country":"Italy"`) || !strings.Contains(last, `"city":"Milan"`) {
		t.Fatalf("peer_geo: %s", last)
	}
	// Private and unknown addresses are never looked up.
	sink.Publish(room.PeerJoined{Peer: "private"})
	sink.Publish(room.PeerJoined{Peer: "nofacts"})
	n := len(rc.snapshot())
	rc.waitHits(t, n+2)
	for _, p := range geo.requests() {
		if p != "/json/8.8.8.8" {
			t.Fatalf("the geo service was asked %q", p)
		}
	}
	if len(geo.requests()) != 1 {
		t.Fatalf("the geo service was asked %d times for one address: %v", len(geo.requests()), geo.requests())
	}
}

// geoip.enabled=false: peer_geo stays null and no lookup is made.
func TestMainWiringGeoIPOffUnlessEnabled(t *testing.T) {
	rc := newT23Receiver(t, nil)
	geo := newT25Geo(t)
	src := &t25Facts{
		facts: map[room.PeerID]peerFacts{"p": {IP: netip.MustParseAddr("8.8.8.8")}},
		tpl:   map[room.PeerID]webhook.JoinData{"p": {PeerName: "Alice"}},
	}
	cfg := t23WebhookConfig(rc.srv.URL, randomSecret(t), "[join]") +
		fmt.Sprintf("geoip:\n  enabled: false\n  url_template: %s/json/{ip}\n", geo.srv.URL)
	sink := t25Start(t, cfg, src)
	for range 3 {
		sink.Publish(room.PeerJoined{Peer: "p"})
	}
	for _, h := range rc.waitHits(t, 3) {
		if !strings.Contains(h.body, `"peer_geo":null`) {
			t.Fatalf("body: %s", h.body)
		}
	}
	if len(geo.requests()) != 0 {
		t.Fatalf("geo lookups with geoip disabled: %v", geo.requests())
	}
}

// A geo service that is down never delays or fails the join webhook.
func TestMainWiringGeoIPDownDoesNotBlockJoin(t *testing.T) {
	rc := newT23Receiver(t, nil)
	dead := httptest.NewServer(http.NotFoundHandler())
	deadURL := dead.URL
	dead.Close()
	src := &t25Facts{
		facts: map[room.PeerID]peerFacts{"p": {IP: netip.MustParseAddr("8.8.8.8")}},
		tpl:   map[room.PeerID]webhook.JoinData{"p": {PeerName: "Alice"}},
	}
	sink := t25Start(t, t25GeoWebhookConfig(t, rc.srv.URL, deadURL), src)
	for range 5 {
		sink.Publish(room.PeerJoined{Peer: "p"})
	}
	for _, h := range rc.waitHits(t, 5) {
		if !strings.Contains(h.body, `"peer_geo":null`) || !strings.Contains(h.body, `"peer_name":"Alice"`) {
			t.Fatalf("body: %s", h.body)
		}
	}
}

// A template that puts {ip} in the host is refused at start-up with a clear message.
func TestMainGeoIPTemplateWithIPInHostIsRefused(t *testing.T) {
	path := writeConfig(t, testConfig("127.0.0.1:0", randomSecret(t), randomSecret(t),
		"geoip:\n  enabled: true\n  url_template: http://{ip}.geo.example/json\n"))
	var errBuf syncBuffer
	code := run(context.Background(), []string{"--config", path}, nil, io.Discard, &errBuf, hooks{PasswordCost: testBcryptCost})
	if code == 0 || !strings.Contains(errBuf.String(), "geoip") || strings.Contains(errBuf.String(), "geoip: geoip") {
		t.Fatalf("exit %d:\n%s", code, errBuf.String())
	}
}

// Breakout sub-rooms never alert, whether they are recognised by the grammar of their id or by
// the RoomCreated event that announced them; a main room still does.
func TestNotifySinkBreakoutRoomsNeverAlert(t *testing.T) {
	at := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	const byGrammar room.RoomID = "alpha~b1-0123456789ab"
	const byEvent room.RoomID = "custom-sub" // outside the breakout grammar: only the event says so
	t.Run("by id grammar", func(t *testing.T) {
		out := &t25Sender{}
		ns := newNotifySink(out, &peerBinding{})
		ns.peerJoined(byGrammar, "p1", at)
		if out.count() != 0 {
			t.Fatal("a breakout room alerted")
		}
	})
	t.Run("by RoomCreated", func(t *testing.T) {
		out := &t25Sender{}
		ns := newNotifySink(out, &peerBinding{})
		ns.roomCreated(byEvent, true) // what Publish(RoomCreated{Breakout: true}) does; the real event is covered with a manager above
		ns.peerJoined(byEvent, "p1", at)
		if out.count() != 0 {
			t.Fatal("a room announced as a breakout alerted")
		}
		ns.roomClosed(byEvent) // forgotten when it closes
		ns.peerJoined(byEvent, "p2", at)
		if out.count() != 1 {
			t.Fatalf("after RoomClosed the id is an ordinary room: %d alerts", out.count())
		}
	})
	t.Run("main room", func(t *testing.T) {
		out := &t25Sender{}
		ns := newNotifySink(out, &peerBinding{})
		ns.roomCreated("alpha", false)
		ns.peerJoined("alpha", "p1", at)
		ns.peerJoined("alpha", "p2", at)
		if out.count() != 1 || out.got[0].RoomID != "alpha" || !out.got[0].At.Equal(at) {
			t.Fatalf("alerts: %+v", out.got)
		}
	})
}

// t25Capture records the events a real manager publishes.
type t25Capture struct {
	mu sync.Mutex
	ev []room.Event
}

func (c *t25Capture) Publish(e room.Event) { c.mu.Lock(); c.ev = append(c.ev, e); c.mu.Unlock() }
func (c *t25Capture) first() (room.Event, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.ev) == 0 {
		return nil, false
	}
	return c.ev[0], true
}

// t25PeerJoinedLike returns a room.PeerJoined for peer that carries the room id and the time of
// a real event the manager published. room offers no way to commit a membership from outside
// (that arrives with the join pipeline), and eventBase is unexported, so its value is copied
// from the real RoomCreated. Test only.
func t25PeerJoinedLike(t *testing.T, real room.Event, peer room.PeerID) room.PeerJoined {
	t.Helper()
	src := reflect.New(reflect.TypeOf(real)).Elem()
	src.Set(reflect.ValueOf(real))
	srcBase := src.FieldByName("eventBase")
	var pj room.PeerJoined
	pj.Peer = peer
	dst := reflect.ValueOf(&pj).Elem().FieldByName("eventBase")
	if !srcBase.IsValid() || !dst.IsValid() || srcBase.Type() != dst.Type() {
		t.Fatal("room.Event layout changed: update t25PeerJoinedLike")
	}
	// #nosec G103 -- test only: reads and writes an unexported embedded struct of room events.
	reflect.NewAt(dst.Type(), unsafe.Pointer(dst.UnsafeAddr())).Elem().
		Set(reflect.NewAt(srcBase.Type(), unsafe.Pointer(srcBase.UnsafeAddr())).Elem())
	return pj
}

// An alert carries the room and the instant of the event the manager published, through Publish.
func TestMainWiringNotifyAlertCarriesTheEventTime(t *testing.T) {
	capture := &t25Capture{}
	m := t23Manager(t, capture)
	if _, _, err := m.GetOrCreate(context.Background(), "alpha", true, room.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	var created room.Event
	waitCond(t, "RoomCreated", func() bool { e, ok := capture.first(); created = e; return ok })
	if created.At().IsZero() || created.Room() != "alpha" {
		t.Fatalf("the real event carries no time or room: %v %q", created.At(), created.Room())
	}

	out := &t25Sender{}
	ns := newNotifySink(out, &t25Facts{facts: map[room.PeerID]peerFacts{"p1": {Name: "Alice"}}})
	ns.Publish(t25PeerJoinedLike(t, created, "p1"))
	if out.count() != 1 {
		t.Fatalf("%d alerts", out.count())
	}
	got := out.got[0]
	if got.RoomID != "alpha" || !got.At.Equal(created.At()) || got.UserName != "Alice" {
		t.Fatalf("alert %+v, want room alpha at %v", got, created.At())
	}
}
