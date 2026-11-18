package main

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/ai"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/webhook"
)

// P2-T23 wiring: the webhook dispatcher is a consumer of the room-event fan-out, built from
// webhook.*, flushed during the shutdown and closed with the application.

type t23Hit struct {
	header http.Header
	body   string
}

// t23Receiver is a fake webhook endpoint on loopback (the test config opts in with
// webhook.allow_private_networks).
type t23Receiver struct {
	srv  *httptest.Server
	mu   sync.Mutex
	hits []t23Hit
}

func newT23Receiver(t *testing.T, h func(w http.ResponseWriter, r *http.Request)) *t23Receiver {
	t.Helper()
	rc := &t23Receiver{}
	rc.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		rc.mu.Lock()
		rc.hits = append(rc.hits, t23Hit{header: r.Header.Clone(), body: string(b)})
		rc.mu.Unlock()
		if h != nil {
			h(w, r)
		}
	}))
	t.Cleanup(rc.srv.Close)
	return rc
}

func (rc *t23Receiver) snapshot() []t23Hit {
	rc.mu.Lock()
	defer rc.mu.Unlock()
	return append([]t23Hit(nil), rc.hits...)
}

func (rc *t23Receiver) waitHits(t *testing.T, n int) []t23Hit {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		if h := rc.snapshot(); len(h) >= n {
			return h
		}
		if time.Now().After(deadline) {
			t.Fatalf("receiver got %d requests, want %d", len(rc.snapshot()), n)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func t23WaitStarted(t *testing.T, started *atomic.Bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for !started.Load() {
		if time.Now().After(deadline) {
			t.Fatal("the delivery never reached the receiver")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func t23WebhookConfig(url, secret string, events string) string {
	return fmt.Sprintf("webhook:\n  enabled: true\n  url: %s\n  secret: %s\n  events: %s\n  allow_private_networks: true\n  workers: 1\n", url, secret, events)
}

// t23Manager returns a real RoomManager publishing into the fan-out the server built, so
// that the events are the real ones.
func t23Manager(t *testing.T, sink room.EventSink) room.RoomManager {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	m := room.NewManager(ctx, room.Deps{Sink: sink}, room.DefaultConfig())
	t.Cleanup(func() {
		sctx, scancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer scancel()
		_ = m.Shutdown(sctx, "test end")
		cancel()
	})
	return m
}

func TestMainWiringWebhookDelivery(t *testing.T) {
	rc := newT23Receiver(t, nil)
	secret := randomSecret(t)
	var sink room.EventSink
	startServer(t, t23WebhookConfig(rc.srv.URL, secret, "[room.created]"), hooks{OnEvents: func(s room.EventSink) { sink = s }})
	m := t23Manager(t, sink)
	if _, _, err := m.GetOrCreate(context.Background(), "alpha", true, room.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	h := rc.waitHits(t, 1)[0]
	if h.header.Get("X-Aedes-Event") != "room.created" || h.header.Get("X-Aedes-Delivery") == "" ||
		h.header.Get("User-Agent") != "Aedes-Webhook/1" {
		t.Fatalf("headers: %v", h.header)
	}
	if err := webhook.VerifySignature(h.header.Get("X-Aedes-Signature"), []byte(h.body), []config.Secret{config.Secret(secret)}, time.Now(), webhook.SignatureTolerance); err != nil {
		t.Fatalf("signature does not verify with webhook.secret: %v", err)
	}
	if !strings.Contains(h.body, `"event":"room.created"`) || !strings.Contains(h.body, `"room_id":"alpha"`) || !strings.Contains(h.body, `"api_version":"1"`) {
		t.Fatalf("body: %s", h.body)
	}
	if strings.Contains(h.body, secret) {
		t.Fatal("the secret is in the body")
	}
}

// webhook.events decides what is sent: room.created is not enabled, room.closed is.
func TestMainWiringWebhookEventsFromConfig(t *testing.T) {
	rc := newT23Receiver(t, nil)
	var sink room.EventSink
	startServer(t, t23WebhookConfig(rc.srv.URL, randomSecret(t), "[room.closed]"), hooks{OnEvents: func(s room.EventSink) { sink = s }})
	m := t23Manager(t, sink)
	if _, _, err := m.GetOrCreate(context.Background(), "beta", true, room.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	sctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := m.Shutdown(sctx, "bye"); err != nil {
		t.Fatal(err)
	}
	rc.waitHits(t, 1)
	time.Sleep(50 * time.Millisecond)
	hits := rc.snapshot()
	if len(hits) != 1 || hits[0].header.Get("X-Aedes-Event") != "room.closed" {
		t.Fatalf("hits: %+v", hits)
	}
	if !strings.Contains(hits[0].body, `"reason":"server_shutdown"`) || !strings.Contains(hits[0].body, `"room_id":"beta"`) {
		t.Fatalf("body: %s", hits[0].body)
	}
}

func TestMainWiringWebhookOffUnlessEnabled(t *testing.T) {
	rc := newT23Receiver(t, nil)
	var sink room.EventSink
	cfg := strings.Replace(t23WebhookConfig(rc.srv.URL, randomSecret(t), "[room.created]"), "enabled: true", "enabled: false", 1)
	startServer(t, cfg, hooks{OnEvents: func(s room.EventSink) { sink = s }})
	m := t23Manager(t, sink)
	if _, _, err := m.GetOrCreate(context.Background(), "gamma", true, room.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	time.Sleep(200 * time.Millisecond)
	if n := len(rc.snapshot()); n != 0 {
		t.Fatalf("a disabled webhook delivered %d requests", n)
	}
}

// The shutdown gives a delivery in flight the chance to finish (Flush) before the dispatcher
// is closed: without the flush step Close would abort the request.
func TestMainWiringWebhookFlushOnShutdown(t *testing.T) {
	var started, completed atomic.Bool
	rc := newT23Receiver(t, func(w http.ResponseWriter, r *http.Request) {
		started.Store(true)
		select {
		case <-time.After(400 * time.Millisecond):
			completed.Store(true)
			w.WriteHeader(http.StatusOK)
		case <-r.Context().Done():
		}
	})
	var sink room.EventSink
	ts := startServer(t, t23WebhookConfig(rc.srv.URL, randomSecret(t), "[room.created]"), hooks{OnEvents: func(s room.EventSink) { sink = s }})
	m := t23Manager(t, sink)
	if _, _, err := m.GetOrCreate(context.Background(), "delta", true, room.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	t23WaitStarted(t, &started)
	ts.cancel() // SIGTERM while the delivery is in flight
	code := <-ts.done
	ts.done <- code // the cleanup of startServer waits for it too
	if code != 0 {
		t.Fatalf("exit code %d:\n%s", code, ts.log.String())
	}
	if !completed.Load() {
		t.Fatalf("the in-flight delivery was aborted by the shutdown: it was not flushed\n%s", ts.log.String())
	}
}

// A receiver that never answers does not hold the shutdown past the flush budget.
func TestMainWiringWebhookFlushIsBounded(t *testing.T) {
	var started atomic.Bool
	release := make(chan struct{})
	rc := newT23Receiver(t, func(_ http.ResponseWriter, r *http.Request) {
		started.Store(true)
		select {
		case <-release:
		case <-r.Context().Done():
		}
	})
	t.Cleanup(func() { close(release) })
	var sink room.EventSink
	ts := startServer(t, t23WebhookConfig(rc.srv.URL, randomSecret(t), "[room.created]"), hooks{OnEvents: func(s room.EventSink) { sink = s }})
	m := t23Manager(t, sink)
	if _, _, err := m.GetOrCreate(context.Background(), "eps", true, room.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	t23WaitStarted(t, &started)
	start := time.Now()
	ts.cancel()
	code := <-ts.done
	ts.done <- code
	if el := time.Since(start); el > 8*time.Second {
		t.Fatalf("the shutdown took %v", el)
	}
	if !strings.Contains(ts.log.String(), "webhook flush incomplete") {
		t.Fatalf("an incomplete flush must be reported:\n%s", ts.log.String())
	}
}

// An internal receiver address without webhook.allow_private_networks stops the start-up.
func TestMainWiringWebhookRefusesInternalURL(t *testing.T) {
	path := writeConfig(t, testConfig("127.0.0.1:0", randomSecret(t), randomSecret(t),
		"webhook:\n  enabled: true\n  url: http://169.254.169.254/latest\n  secret: "+randomSecret(t)+"\n"))
	var errBuf syncBuffer
	code := run(context.Background(), []string{"--config", path}, nil, io.Discard, &errBuf, hooks{PasswordCost: testBcryptCost})
	if code != 1 || !strings.Contains(errBuf.String(), "webhook") {
		t.Fatalf("exit %d, log:\n%s", code, errBuf.String())
	}
}

// ---- the adapter ----

type t23Emitted struct {
	mu  sync.Mutex
	got []webhook.Payload
}

func (e *t23Emitted) Emit(p webhook.Payload) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.got = append(e.got, p)
	return true
}

type t23Dir struct{}

func (t23Dir) PeerJoin(_ room.RoomID, peer room.PeerID) (webhook.JoinData, bool) {
	return webhook.JoinData{PeerName: "Name-" + string(peer), PeerRole: "host", PeerAudio: true}, true
}

func (t23Dir) RoomInfo(id room.RoomID) (webhook.RoomCreatedData, bool) {
	parent := "main"
	if id == "main~b1" {
		return webhook.RoomCreatedData{ParentRoomID: &parent, AccessPolicy: "open"}, true
	}
	return webhook.RoomCreatedData{AccessPolicy: "password", CreatedByPeerID: "p1"}, true
}

func TestWebhookSinkMapping(t *testing.T) {
	at := time.Date(2026, 11, 16, 10, 0, 0, 0, time.UTC)
	out := &t23Emitted{}
	w := newWebhookSink(out, t23Dir{})

	created := w.roomCreated("main~b1", at).(webhook.RoomCreatedData)
	if created.RoomID != "main~b1" || created.Timestamp != "2026-11-16T10:00:00.000Z" || created.ParentRoomID == nil || *created.ParentRoomID != "main" {
		t.Fatalf("created: %+v", created)
	}
	j1 := w.peerJoined("main~b1", "p1", at.Add(time.Minute)).(webhook.JoinData)
	w.peerJoined("main~b1", "p2", at.Add(2*time.Minute))
	if j1.PeerID != "p1" || j1.RoomID != "main~b1" || j1.Channel != "main~b1" || j1.PeerName != "Name-p1" || !j1.PeerAudio || j1.Timestamp != "2026-11-16T10:01:00.000Z" {
		t.Fatalf("join: %+v", j1)
	}
	// RK-6: the timestamp is the disconnect time handed in, the duration runs to it.
	lostAt := at.Add(10 * time.Minute)
	left := w.peerLeft("main~b1", "p1", lostAt, "timeout").(webhook.DisconnectData)
	if left.Timestamp != "2026-11-16T10:10:00.000Z" || left.DurationSeconds != 9*60 || left.PeerName != "Name-p1" ||
		left.Reason != "connection_lost" || left.LegacyReason != "ping timeout" || left.Peer != "p1" || left.PeerID != "p1" {
		t.Fatalf("disconnect: %+v", left)
	}
	again := w.peerLeft("main~b1", "p1", lostAt, "left").(webhook.DisconnectData) // unknown peer: no panic, no duration
	if again.DurationSeconds != 0 || again.Reason != "left" {
		t.Fatalf("unknown peer: %+v", again)
	}
	closed := w.roomClosed("main~b1", at.Add(time.Hour), room.CloseReasonIdle).(webhook.RoomClosedData)
	if closed.PeakPeers != 2 || closed.DurationSeconds != 3600 || closed.Reason != "empty" || closed.ParentRoomID == nil || *closed.ParentRoomID != "main" {
		t.Fatalf("closed: %+v", closed)
	}
	if len(w.rooms) != 0 {
		t.Fatalf("the per-room state must be dropped on close: %v", w.rooms)
	}
	if c := w.roomClosed("never-seen", at, room.CloseReasonShutdown).(webhook.RoomClosedData); c.Reason != "server_shutdown" || c.PeakPeers != 0 {
		t.Fatalf("closed without state: %+v", c)
	}
}

// Publish maps the real event types and ignores the others.
func TestWebhookSinkPublish(t *testing.T) {
	out := &t23Emitted{}
	w := newWebhookSink(out, nil)
	for _, e := range []room.Event{room.RoomCreated{}, room.PeerJoined{Peer: "p1"}, room.PeerLeft{Peer: "p1", Reason: protocol.LeaveKicked}, room.RoomRebuilt{}, room.RoomClosed{Reason: room.CloseReasonShutdown}} {
		w.Publish(e)
	}
	var names []string
	for _, p := range out.got {
		names = append(names, p.EventName())
	}
	if strings.Join(names, ",") != "room.created,join,disconnect,room.closed" {
		t.Fatalf("emitted %v", names)
	}
	if d := out.got[2].(webhook.DisconnectData); d.Reason != "kicked" || d.LegacyReason != "server namespace disconnect" {
		t.Fatalf("disconnect: %+v", d)
	}
}

// A hub never waits for the receiver: Publish returns while the dispatcher's queue absorbs.
func TestWebhookSinkNeverBlocks(t *testing.T) {
	release := make(chan struct{})
	rc := newT23Receiver(t, func(_ http.ResponseWriter, r *http.Request) {
		select {
		case <-release:
		case <-r.Context().Done():
		}
	})
	t.Cleanup(func() { close(release) })
	ctx, cancel := context.WithCancel(context.Background())
	d, err := webhook.New(ctx, webhook.Config{URL: rc.srv.URL, Secrets: []config.Secret{"0123456789abcdef0123456789abcdef"}, Events: webhook.AllEvents(), AllowPrivate: true, QueueSize: 4, Workers: 1})
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	t.Cleanup(func() { d.Close(); cancel() })
	w := newWebhookSink(d, nil)
	w.Publish(room.RoomCreated{})
	rc.waitHits(t, 1)
	start := time.Now()
	for i := 0; i < 2000; i++ {
		w.Publish(room.PeerJoined{Peer: room.PeerID(fmt.Sprint(i))})
	}
	if el := time.Since(start); el > 3*time.Second {
		t.Fatalf("Publish blocked for %v behind a hung receiver", el)
	}
}

// RK-6: an event that knows when the connection was lost gives the disconnect its timestamp;
// the zero time falls back to At().
type t23TimedLeft struct {
	room.PeerLeft
	lost time.Time
}

func (e t23TimedLeft) Unwrap() room.Event        { return e.PeerLeft }
func (e t23TimedLeft) DisconnectedAt() time.Time { return e.lost }

func TestWebhookSinkDisconnectedAt(t *testing.T) {
	lost := time.Date(2026, 11, 16, 10, 42, 7, 0, time.UTC)
	for _, tc := range []struct {
		name string
		at   time.Time
		want string
	}{
		{"real disconnect time", lost, "2026-11-16T10:42:07.000Z"},
		{"zero falls back to At()", time.Time{}, "0001-01-01T00:00:00.000Z"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			out := &t23Emitted{}
			newWebhookSink(out, nil).Publish(t23TimedLeft{PeerLeft: room.PeerLeft{Peer: "p1", Reason: protocol.LeaveTimeout}, lost: tc.at})
			if len(out.got) != 1 {
				t.Fatalf("emitted %d", len(out.got))
			}
			if d := out.got[0].(webhook.DisconnectData); d.Timestamp != tc.want || d.Reason != "connection_lost" {
				t.Fatalf("disconnect: %+v", d)
			}
		})
	}
}

func TestFlushBudget(t *testing.T) {
	s := time.Second
	for _, tc := range []struct{ total, elapsed, want time.Duration }{
		{10 * s, 0, 3 * s},
		{10 * s, 5 * s, 3 * s},
		{10 * s, 7 * s, 2 * s}, // 9 s mark minus 7 s
		{10 * s, 9 * s, 0},     // nothing left: never negative
		{10 * s, 12 * s, 0},
		{3 * s, 0, 2700 * time.Millisecond}, // shorter timeout: proportional, ends before the hard exit
	} {
		if got := flushBudget(tc.total, tc.elapsed); got != tc.want {
			t.Errorf("flushBudget(%v, %v) = %v, want %v", tc.total, tc.elapsed, got, tc.want)
		}
	}
}

// webhook keeps a local copy of the address policy (it cannot import ai): the two must agree.
func TestWebhookDeniedAddrAlignedWithAI(t *testing.T) {
	for _, s := range []string{
		"127.0.0.1", "10.0.0.1", "172.16.5.4", "192.168.0.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "255.255.255.255",
		"192.0.0.192", "192.0.2.1", "198.18.0.1", "198.51.100.7", "203.0.113.9", "240.0.0.1", "224.0.0.1", "100.100.100.200",
		"::", "::1", "fc00::1", "fd00:ec2::254", "fe80::1", "fec0::1", "2001:db8::1", "100::1", "ff02::1",
		"::ffff:127.0.0.1", "::ffff:10.1.1.1", "::ffff:8.8.8.8", "64:ff9b::7f00:1", "64:ff9b::808:808", "64:ff9b:1::1",
		"64:ff9b::a9fe:a9fe", "2002:a9fe:a9fe::1", "2002:808:808::1", "::a9fe:a9fe", "::808:808", "2001:0:4136:e378:8000:63bf:3fff:fdd2",
		"fe80::5efe:10.0.0.1", "8.8.8.8", "93.184.216.34", "1.1.1.1", "2606:4700::1111", "2001:4860:4860::8888",
	} {
		a := netip.MustParseAddr(s)
		if w, x := webhook.IsDeniedAddr(a), ai.IsDeniedAddr(a); w != x {
			t.Errorf("%s: webhook=%v ai=%v: the local copy drifted from ai.IsDeniedAddr", s, w, x)
		}
	}
}

// The dispatcher is closed with the application: deliveries still queued at that point are
// discarded and reported. Without the closer the log line never appears.
func TestMainWiringWebhookClosedWithApp(t *testing.T) {
	release := make(chan struct{})
	var started atomic.Bool
	rc := newT23Receiver(t, func(_ http.ResponseWriter, r *http.Request) {
		started.Store(true)
		select {
		case <-release:
		case <-r.Context().Done():
		}
	})
	t.Cleanup(func() { close(release) })
	var sink room.EventSink
	ts := startServerWith(t, func(listen, secret, token string) string {
		cfg := testConfig(listen, secret, token, t23WebhookConfig(rc.srv.URL, randomSecret(t), "[room.created]"))
		return strings.Replace(cfg, "shutdown_timeout: 3s", "shutdown_timeout: 1s", 1)
	}, hooks{OnEvents: func(s room.EventSink) { sink = s }})
	m := t23Manager(t, sink)
	for _, id := range []room.RoomID{"c1", "c2", "c3"} { // one in flight, the others queued (1 worker)
		if _, _, err := m.GetOrCreate(context.Background(), id, true, room.CreateOptions{}); err != nil {
			t.Fatal(err)
		}
	}
	t23WaitStarted(t, &started)
	time.Sleep(100 * time.Millisecond) // let the other two reach the queue
	ts.cancel()
	code := <-ts.done
	ts.done <- code
	if !strings.Contains(ts.log.String(), "webhook dispatcher closed with deliveries still queued") {
		t.Fatalf("the dispatcher was not closed with the app (or nothing was queued):\n%s", ts.log.String())
	}
}
