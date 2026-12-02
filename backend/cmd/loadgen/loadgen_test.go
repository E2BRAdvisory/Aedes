//go:build loadgen

package main

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

func TestHistQuantiles(t *testing.T) {
	var h hist
	for i := 1; i <= 1000; i++ {
		h.add(time.Duration(i) * time.Millisecond)
	}
	for _, tc := range []struct {
		q    float64
		want time.Duration
	}{{0.5, 500 * time.Millisecond}, {0.9, 900 * time.Millisecond}, {0.99, 990 * time.Millisecond}} {
		got := h.quantile(tc.q)
		if lo, hi := time.Duration(float64(tc.want)*0.95), time.Duration(float64(tc.want)*1.06); got < lo || got > hi {
			t.Errorf("q%.2f = %v, want about %v", tc.q, got, tc.want)
		}
	}
	if s := h.summary(); s.Count != 1000 || s.MaxMs != 1000 {
		t.Errorf("summary = %+v", s)
	}
	var empty hist
	if empty.quantile(0.99) != 0 {
		t.Error("an empty histogram must report 0")
	}
}

func TestParseFlags(t *testing.T) {
	for _, tc := range []struct {
		name    string
		args    []string
		rooms   int
		peers   int
		dur     time.Duration
		churn   time.Duration
		wantErr bool
	}{
		{"slo defaults", nil, 500, 6, 10 * time.Minute, 0, false},
		{"soak defaults", []string{"-scenario", "soak"}, 1000, 6, 30 * time.Minute, 0, false},
		{"churn defaults", []string{"-scenario", "churn"}, 100, 6, 3 * time.Minute, 20 * time.Second, false},
		{"overrides", []string{"-rooms", "50", "-peers", "4", "-duration", "2m"}, 50, 4, 2 * time.Minute, 0, false},
		{"unknown scenario", []string{"-scenario", "x"}, 0, 0, 0, 0, true},
		{"bad target", []string{"-target", "ftp://x"}, 0, 0, 0, 0, true},
		{"bad fraction", []string{"-churn-fraction", "2"}, 0, 0, 0, 0, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c, err := parseFlags(append([]string{"-out", t.TempDir()}, tc.args...), io.Discard)
			if (err != nil) != tc.wantErr {
				t.Fatalf("err = %v, wantErr %v", err, tc.wantErr)
			}
			if err != nil {
				return
			}
			if c.rooms != tc.rooms || c.peers != tc.peers || c.duration != tc.dur || c.churnEvery != tc.churn {
				t.Errorf("got %d x %d, %v, churn %v", c.rooms, c.peers, c.duration, c.churnEvery)
			}
		})
	}
}

func TestRelayLatencyParse(t *testing.T) {
	g := &gen{st: &stats{}}
	g.st.inSteady.Store(true)
	g.relayLatency("v=0\r\na=" + tsMarker + "abc") // not a number after the marker: ignored
	g.relayLatency("no marker")
	g.relayLatency("x " + tsMarker + "1 trailing")
	if g.st.relay.count() != 1 || g.st.steady.count() != 1 {
		t.Fatalf("relay samples = %d, steady = %d, want 1 and 1", g.st.relay.count(), g.st.steady.count())
	}
}

func TestVerdicts(t *testing.T) {
	mk := func(scenario string, p99 float64, busy int64) *Report {
		g := &gen{cfg: &config{scenario: scenario}, st: &stats{}}
		g.st.c.serverBusy.Store(busy)
		g.st.steady.add(time.Duration(p99 * float64(time.Millisecond)))
		rep := &Report{Sessions: 6, JoinedAtSteady: 6, Goroutines: GoroutineReport{Baseline: -1, After: -1}}
		g.finish(rep)
		return rep
	}
	if !mk("slo", 10, 0).Pass {
		t.Error("10 ms and no busy must pass")
	}
	if mk("slo", 80, 0).Pass {
		t.Error("an 80 ms p99 must fail the SLO")
	}
	if mk("slo", 10, 1).Pass {
		t.Error("a server.busy must fail the SLO")
	}
	if !mk("soak", 80, 1).Pass {
		t.Error("the soak is reported, not a gate")
	}
	if !mk("churn", 80, 0).Pass {
		t.Error("the churn latency is informational")
	}
	if mk("churn", 10, 1).Pass {
		t.Error("server.busy still fails the churn scenario")
	}
	// The RSS and goroutine checks that could not be made are reported as such, never as a pass.
	for _, ck := range mk("slo", 10, 0).Checks {
		if (ck.Name == "server RSS < 2 GiB" || ck.Name == "goroutines back to baseline") && ck.Pass != nil {
			t.Errorf("%s: unmeasured check reported as %v", ck.Name, *ck.Pass)
		}
	}
}

// fakeServer is the smallest server a session can talk to: a ticket mint and a WebSocket that answers hello and join,
// echoes every offer back as an answer and records what the client sent.
type fakeServer struct {
	*httptest.Server
	mu       sync.Mutex
	types    []string
	closeErr atomic.Value // the close status the client ended with
	tickets  atomic.Int64
}

func newFakeServer(t *testing.T) *fakeServer {
	t.Helper()
	f := &fakeServer{}
	mux := http.NewServeMux()
	mux.HandleFunc("/api/v1/session/connect-token", func(w http.ResponseWriter, r *http.Request) {
		f.tickets.Add(1)
		_, _ = io.WriteString(w, `{"ticket":"SECRETTICKET","expiresAt":1,"url":"/ws"}`)
	})
	mux.HandleFunc("/ws", func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, &websocket.AcceptOptions{Subprotocols: []string{"aedes.v1"}})
		if err != nil {
			return
		}
		defer func() { _ = c.CloseNow() }()
		ctx := r.Context()
		reply := func(typ, ackOf string, payload any) {
			raw, _ := json.Marshal(payload)
			b, _ := json.Marshal(protocol.Envelope{ID: "s", Type: protocol.MessageType(typ), AckOf: ackOf, Payload: raw})
			_ = c.Write(ctx, websocket.MessageText, b)
		}
		for {
			_, data, err := c.Read(ctx)
			if err != nil {
				f.closeErr.Store(int(websocket.CloseStatus(err)))
				return
			}
			var env protocol.Envelope
			if json.Unmarshal(data, &env) != nil {
				continue
			}
			f.mu.Lock()
			f.types = append(f.types, string(env.Type))
			f.mu.Unlock()
			switch env.Type {
			case "session.hello":
				reply("session.welcome", env.ID, map[string]any{"peerId": "me", "resumeToken": "tok", "server": map[string]string{"version": "fake"}})
			case "room.join":
				reply("room.joined", env.ID, map[string]any{"peers": []map[string]string{{"peerId": "other"}, {"peerId": "me"}}})
			case "webrtc.offer":
				reply("webrtc.answer", "", env.Payload)
			case "wb.object.upsert", "chat.relay", "poll.create":
				reply("ack", env.ID, map[string]any{"ok": true})
			}
		}
	})
	f.Server = httptest.NewServer(mux)
	t.Cleanup(f.Close)
	return f
}

func (f *fakeServer) seen(typ string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, x := range f.types {
		if x == typ {
			n++
		}
	}
	return n
}

func TestSessionFlow(t *testing.T) {
	f := newFakeServer(t)
	cfg := &config{
		scenario: "slo", target: f.URL, sdpEvery: 30 * time.Millisecond, wbEvery: 30 * time.Millisecond, chatEvery: 30 * time.Millisecond,
		sdpBytes: 512, iceBurst: 2, pollEvery: 0,
	}
	g := &gen{cfg: cfg, st: &stats{}, http: &http.Client{}, log: slog.New(slog.NewTextHandler(io.Discard, nil)), target: f.URL, wsURL: f.URL + "/ws"}
	g.st.cur.Store(&hist{})
	s := newSession(g, "lgtest-0001", 0)

	ctx, cancel := context.WithCancel(context.Background())
	var wg sync.WaitGroup
	wg.Add(1)
	go s.run(ctx, &wg)
	deadline := time.After(10 * time.Second)
	for g.st.relay.count() < 3 {
		select {
		case <-deadline:
			t.Fatalf("no relay latency measured; the server saw %v", f.types)
		case <-time.After(20 * time.Millisecond):
		}
	}
	cancel()
	wg.Wait()

	if g.ready.Load() != 1 || g.st.c.joined.Load() != 1 {
		t.Errorf("ready = %d, joined = %d, want 1 and 1", g.ready.Load(), g.st.c.joined.Load())
	}
	for _, typ := range []string{"session.hello", "room.join", "webrtc.offer", "webrtc.ice", "wb.object.upsert", "chat.relay", "room.leave"} {
		if f.seen(typ) == 0 {
			t.Errorf("the server never saw %s (saw %v)", typ, f.types)
		}
	}
	// Teardown is a normal closure, after room.leave.
	deadline = time.After(5 * time.Second)
	for f.closeErr.Load() == nil {
		select {
		case <-deadline:
			t.Fatal("the connection was never closed")
		case <-time.After(10 * time.Millisecond):
		}
	}
	if got := f.closeErr.Load().(int); got != int(websocket.StatusNormalClosure) {
		t.Errorf("close status = %d, want 1000", got)
	}
	if g.st.ack.count() == 0 {
		t.Error("no ack round trip recorded")
	}
	if g.st.c.unexpectedClose.Load() != 0 {
		t.Error("the teardown must not count as an unexpected close")
	}
}

func TestDialErrorsDoNotCarryTheTicket(t *testing.T) {
	// A server that refuses the upgrade: the error of the dial names the URL, which holds the ticket.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/ws" {
			http.Error(w, "no", http.StatusForbidden)
			return
		}
		_, _ = io.WriteString(w, `{"ticket":"SECRETTICKET"}`)
	}))
	defer srv.Close()
	g := &gen{cfg: &config{}, st: &stats{}, http: &http.Client{}, log: slog.New(slog.NewTextHandler(io.Discard, nil)), target: srv.URL, wsURL: srv.URL + "/ws"}
	s := newSession(g, "lgtest-0002", 0)
	_, err := s.connect(context.Background(), false)
	if err == nil {
		t.Fatal("expected an error")
	}
	if strings.Contains(err.Error(), "SECRETTICKET") {
		t.Errorf("the error carries the ticket: %v", err)
	}
}

func TestUnexpectedErrorCodes(t *testing.T) {
	run := func(scenario string, codes map[string]int64) *Report {
		g := &gen{cfg: &config{scenario: scenario}, st: &stats{}}
		g.st.steady.add(time.Millisecond)
		for k, n := range codes {
			for i := int64(0); i < n; i++ {
				bump(&g.st.c.errs, k)
			}
		}
		rep := &Report{Sessions: 6, JoinedAtSteady: 6, Goroutines: GoroutineReport{Baseline: -1, After: -1}}
		g.finish(rep)
		return rep
	}
	if !run("churn", map[string]int64{"peer.not_found": 3, "auth.forbidden": 1}).Pass {
		t.Error("the expected churn codes must pass")
	}
	if run("churn", map[string]int64{"wb.too_large": 1}).Pass {
		t.Error("an unknown code must fail churn")
	}
	if run("slo", map[string]int64{"peer.not_found": 1}).Pass {
		t.Error("no code is expected in the slo scenario")
	}
	if !run("soak", map[string]int64{"peer.not_found": 1}).Pass {
		t.Error("the soak is not a gate")
	}
}

func TestRequireMeasured(t *testing.T) {
	mk := func(require bool, scenario string) *Report {
		g := &gen{cfg: &config{scenario: scenario, requireMeasured: require}, st: &stats{}}
		g.st.steady.add(time.Millisecond)
		rep := &Report{Sessions: 6, JoinedAtSteady: 6, Goroutines: GoroutineReport{Baseline: -1, After: -1}}
		g.finish(rep)
		return rep
	}
	if !mk(false, "slo").Pass {
		t.Error("unmeasured checks pass without the flag")
	}
	if mk(true, "slo").Pass {
		t.Error("with -require-measured an unmeasured check must fail")
	}
	if mk(true, "soak").Pass {
		t.Error("-require-measured also gates the soak")
	}
}
