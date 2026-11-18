package webhook

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

// ---- TestSign ----

// Vectors: the reference MAC is computed with crypto/hmac directly (not through Sign), and a
// fixed hex vector pins the construction "<t>." + body.
func TestSign(t *testing.T) {
	const (
		secret = config.Secret("whsec_test_secret")
		body   = `{"event":"join"}`
		ts     = int64(1700000000)
	)
	// Reference computed independently of Sign: HMAC-SHA256 over "<t>." + body.
	ref := t23Reference(string(secret), fmt.Sprintf("%d.%s", ts, body))
	// openssl: printf '1700000000.{"event":"join"}' | openssl dgst -sha256 -hmac 'whsec_test_secret'
	const vector = "1cef6b466966caf5bfbe6e1ced1aa87f6024dd22e2c8cfad1a085aa55ae2978b"
	if ref != vector || Sign(secret, ts, []byte(body)) != vector {
		t.Fatalf("Sign = %s, reference = %s, want %s", Sign(secret, ts, []byte(body)), ref, vector)
	}
	if got := Sign(secret, ts, []byte(body)); got != ref {
		t.Fatalf("Sign = %s, want %s", got, ref)
	}
	if got, want := SignatureValue(ts, []byte(body), secret), "t=1700000000,v1="+ref; got != want {
		t.Fatalf("SignatureValue = %q, want %q", got, want)
	}

	now := time.Unix(ts, 0)
	old := config.Secret("whsec_old_secret")
	tests := []struct {
		name    string
		header  string
		body    string
		secrets []config.Secret
		now     time.Time
		want    error
	}{
		{"valid", SignatureValue(ts, []byte(body), secret), body, []config.Secret{secret}, now, nil},
		{"valid at +300s", SignatureValue(ts, []byte(body), secret), body, []config.Secret{secret}, now.Add(300 * time.Second), nil},
		{"stale +301s", SignatureValue(ts, []byte(body), secret), body, []config.Secret{secret}, now.Add(301 * time.Second), ErrSignatureStale},
		{"future -301s", SignatureValue(ts, []byte(body), secret), body, []config.Secret{secret}, now.Add(-301 * time.Second), ErrSignatureStale},
		{"body changed by one byte", SignatureValue(ts, []byte(body), secret), body + " ", []config.Secret{secret}, now, ErrSignatureInvalid},
		{"re-serialised body is not the raw body", SignatureValue(ts, []byte(body), secret), `{ "event": "join" }`, []config.Secret{secret}, now, ErrSignatureInvalid},
		{"wrong secret", SignatureValue(ts, []byte(body), secret), body, []config.Secret{old}, now, ErrSignatureInvalid},
		{"rotation: new and old in the header, receiver has the old", SignatureValue(ts, []byte(body), secret, old), body, []config.Secret{old}, now, nil},
		{"rotation: receiver has the new", SignatureValue(ts, []byte(body), secret, old), body, []config.Secret{secret}, now, nil},
		{"rotation: receiver has neither", SignatureValue(ts, []byte(body), secret, old), body, []config.Secret{"another-secret-value"}, now, ErrSignatureInvalid},
		{"timestamp tampered", "t=1700000001,v1=" + ref, body, []config.Secret{secret}, now, ErrSignatureInvalid},
		{"no v1", "t=1700000000", body, []config.Secret{secret}, now, ErrSignatureFormat},
		{"no t", "v1=" + ref, body, []config.Secret{secret}, now, ErrSignatureFormat},
		{"bad hex", "t=1700000000,v1=zz", body, []config.Secret{secret}, now, ErrSignatureFormat},
		{"duplicate t", "t=1700000000,t=1700000000,v1=" + ref, body, []config.Secret{secret}, now, ErrSignatureFormat},
		{"empty", "", body, []config.Secret{secret}, now, ErrSignatureFormat},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			err := VerifySignature(tc.header, []byte(tc.body), tc.secrets, tc.now, SignatureTolerance)
			if !errors.Is(err, tc.want) {
				t.Fatalf("VerifySignature = %v, want %v", err, tc.want)
			}
		})
	}
	if v := SignatureValue(ts, []byte(body)); v != "" {
		t.Fatalf("no secret must give no header, got %q", v)
	}
	if v := SignatureValue(ts, []byte(body), "", secret); strings.Count(v, "v1=") != 1 {
		t.Fatalf("an empty secret must be skipped: %q", v)
	}
}

// The signature the dispatcher puts on the wire verifies against the raw body the receiver
// read, with the receiver using only constant-time comparison (VerifySignature).
func TestSignOnTheWire(t *testing.T) {
	rc := newT23Receiver(t, nil)
	old := config.Secret("rotated-out-secret-0123456789abcdef")
	d, clk, _ := t23New(t, rc.srv.URL, func(c *Config) { c.Secrets = []config.Secret{t23Secret, old} })
	if !d.Emit(t23Join("p1")) {
		t.Fatal("Emit refused")
	}
	rc.waitCount(t, 1)
	req := rc.all()[0]
	hdr := req.header.Get(SignatureHeader)
	if strings.Count(hdr, "v1=") != 2 {
		t.Fatalf("rotation must put two v1 entries: %q", hdr)
	}
	for _, s := range []config.Secret{t23Secret, old} {
		if err := VerifySignature(hdr, req.body, []config.Secret{s}, clk.Now(), SignatureTolerance); err != nil {
			t.Fatalf("receiver holding %q rejects: %v", "a secret", err)
		}
	}
	if !strings.HasPrefix(hdr, fmt.Sprintf("t=%d,", t23Epoch.Unix())) {
		t.Fatalf("t must come from the injected clock: %q", hdr)
	}
}

// ---- TestDispatcher ----

func TestDispatcher(t *testing.T) {
	t.Run("delivery shape", func(t *testing.T) {
		rc := newT23Receiver(t, nil)
		d, _, met := t23New(t, rc.srv.URL, func(c *Config) { c.UserAgent = "" })
		d.Emit(t23Join("p1"))
		rc.waitCount(t, 1)
		req := rc.all()[0]
		h := req.header
		if h.Get("Content-Type") != "application/json" || h.Get("User-Agent") != "Aedes-Webhook/1" ||
			h.Get("X-Aedes-Event") != "join" {
			t.Fatalf("headers: %v", h)
		}
		var body map[string]any
		if err := json.Unmarshal(req.body, &body); err != nil {
			t.Fatal(err)
		}
		if body["event"] != "join" || body["api_version"] != "1" || body["event_id"] != h.Get("X-Aedes-Delivery") {
			t.Fatalf("body %s vs delivery %q", req.body, h.Get("X-Aedes-Delivery"))
		}
		id := h.Get("X-Aedes-Delivery")
		if len(id) != 36 || id[14] != '7' { // UUIDv7
			t.Fatalf("delivery id is not a UUIDv7: %q", id)
		}
		t23WaitFor(t, "ok outcome", func() bool { return met.get("ok") == 1 })
	})

	t.Run("only enabled events are sent", func(t *testing.T) {
		rc := newT23Receiver(t, nil)
		d, _, met := t23New(t, rc.srv.URL, func(c *Config) { c.Events = []string{EventJoin} })
		if d.Emit(DisconnectData{PeerID: "p1"}) || d.Emit(RoomClosedData{}) || d.Emit(RecordingStartedData{}) || d.Emit(RoomCreatedData{}) {
			t.Fatal("a disabled event was queued")
		}
		if !d.Emit(t23Join("p1")) {
			t.Fatal("enabled event refused")
		}
		rc.waitCount(t, 1)
		time.Sleep(20 * time.Millisecond)
		if rc.count() != 1 || met.get("dropped") != 0 {
			t.Fatalf("requests=%d dropped=%d", rc.count(), met.get("dropped"))
		}
	})

	t.Run("every event type is deliverable", func(t *testing.T) {
		rc := newT23Receiver(t, nil)
		d, _, _ := t23New(t, rc.srv.URL, nil)
		for _, p := range []Payload{t23Join("p"), DisconnectData{PeerID: "p"}, RoomCreatedData{}, RoomClosedData{}, RecordingStartedData{PeerID: "p"}} {
			if !d.Emit(p) {
				t.Fatalf("%s refused", p.EventName())
			}
		}
		rc.waitCount(t, 5)
		got := map[string]bool{}
		for _, r := range rc.all() {
			got[r.header.Get("X-Aedes-Event")] = true
		}
		for _, e := range AllEvents() {
			if !got[e] {
				t.Fatalf("event %s never arrived: %v", e, got)
			}
		}
	})

	t.Run("retries with backoff 1/4/16/64/256 s, same delivery id and body", func(t *testing.T) {
		rc := newT23Receiver(t, func(n int, w http.ResponseWriter, _ *http.Request) {
			if n < 6 {
				w.WriteHeader(http.StatusInternalServerError)
			}
		})
		d, clk, met := t23New(t, rc.srv.URL, nil)
		d.Emit(t23Join("p1"))
		for i, step := range []time.Duration{time.Second, 4 * time.Second, 16 * time.Second, 64 * time.Second, 256 * time.Second} {
			rc.waitCount(t, i+1)
			t23WaitFor(t, "backoff timer", func() bool { return clk.waiters() == 1 })
			if got := clk.requested(); got[len(got)-1] != step {
				t.Fatalf("wait %d = %v, want %v", i+1, got[len(got)-1], step)
			}
			if rc.count() != i+1 {
				t.Fatalf("an attempt was made before the backoff elapsed: %d", rc.count())
			}
			clk.Advance(step)
		}
		rc.waitCount(t, 6)
		t23WaitFor(t, "ok", func() bool { return met.get("ok") == 1 })
		reqs := rc.all()
		for _, r := range reqs {
			if r.header.Get("X-Aedes-Delivery") != reqs[0].header.Get("X-Aedes-Delivery") || string(r.body) != string(reqs[0].body) {
				t.Fatal("delivery id and body must be identical across the attempts")
			}
			// each attempt is signed with its own fresh timestamp over the very same body
			if err := VerifySignature(r.header.Get(SignatureHeader), r.body, []config.Secret{t23Secret}, clk.Now(), time.Hour); err != nil {
				t.Fatalf("attempt signature: %v", err)
			}
		}
		if met.get("retry") != 5 {
			t.Fatalf("retry outcomes = %d, want 5", met.get("retry"))
		}
	})

	t.Run("gives up after 6 attempts", func(t *testing.T) {
		rc := newT23Receiver(t, func(_ int, w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusBadGateway) })
		d, clk, met := t23New(t, rc.srv.URL, nil)
		d.Emit(t23Join("p1"))
		for i := 1; i <= 5; i++ {
			rc.waitCount(t, i)
			t23WaitFor(t, "timer", func() bool { return clk.waiters() == 1 })
			clk.Advance(time.Hour)
		}
		rc.waitCount(t, 6)
		t23WaitFor(t, "failed", func() bool { return met.get("failed") == 1 })
		time.Sleep(20 * time.Millisecond)
		if rc.count() != 6 || clk.waiters() != 0 {
			t.Fatalf("attempts = %d waiters = %d", rc.count(), clk.waiters())
		}
	})

	t.Run("max_attempts is honoured", func(t *testing.T) {
		rc := newT23Receiver(t, func(_ int, w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusServiceUnavailable) })
		d, clk, met := t23New(t, rc.srv.URL, func(c *Config) { c.MaxAttempts = 2 })
		d.Emit(t23Join("p1"))
		rc.waitCount(t, 1)
		t23WaitFor(t, "timer", func() bool { return clk.waiters() == 1 })
		clk.Advance(time.Minute)
		t23WaitFor(t, "failed", func() bool { return met.get("failed") == 1 })
		if rc.count() != 2 {
			t.Fatalf("attempts = %d, want 2", rc.count())
		}
	})

	t.Run("jitter and Retry-After", func(t *testing.T) {
		rnd := 0.0
		d := &Dispatcher{cfg: Config{Rand: func() float64 { return rnd }}}
		tests := []struct {
			name       string
			rnd        float64
			attempt    int
			retryAfter time.Duration
			want       time.Duration
		}{
			{"1 low", 0, 1, 0, 800 * time.Millisecond},
			{"1 mid", 0.5, 1, 0, time.Second},
			{"1 high", 1, 1, 0, 1200 * time.Millisecond},
			{"2", 0.5, 2, 0, 4 * time.Second},
			{"3", 0.5, 3, 0, 16 * time.Second},
			{"4", 0.5, 4, 0, 64 * time.Second},
			{"5", 0.5, 5, 0, 256 * time.Second},
			{"5 low", 0, 5, 0, 204800 * time.Millisecond},
			{"6 stays at the cap", 0.5, 6, 0, 256 * time.Second},
			{"Retry-After longer wins", 0.5, 1, 120 * time.Second, 120 * time.Second},
			{"Retry-After shorter than backoff loses", 0.5, 3, 2 * time.Second, 16 * time.Second},
			{"Retry-After capped at 1 h", 0.5, 1, 5 * time.Hour, time.Hour},
		}
		for _, tc := range tests {
			rnd = tc.rnd
			if got := d.delay(tc.attempt, tc.retryAfter); got != tc.want {
				t.Errorf("%s: delay = %v, want %v", tc.name, got, tc.want)
			}
		}
		now := t23Epoch
		for _, tc := range []struct {
			in   string
			want time.Duration
		}{
			{"", 0}, {"abc", 0}, {"-5", 0}, {"0", 0}, {"30", 30 * time.Second}, {"99999999", time.Hour},
			{now.Add(90 * time.Second).UTC().Format(http.TimeFormat), 90 * time.Second},
			{now.Add(-time.Minute).UTC().Format(http.TimeFormat), 0},
		} {
			if got := parseRetryAfter(tc.in, now); got != tc.want {
				t.Errorf("parseRetryAfter(%q) = %v, want %v", tc.in, got, tc.want)
			}
		}
	})

	t.Run("Retry-After on 429 is waited for", func(t *testing.T) {
		rc := newT23Receiver(t, func(n int, w http.ResponseWriter, _ *http.Request) {
			if n == 1 {
				w.Header().Set("Retry-After", "120")
				w.WriteHeader(http.StatusTooManyRequests)
			}
		})
		d, clk, met := t23New(t, rc.srv.URL, nil)
		d.Emit(t23Join("p1"))
		rc.waitCount(t, 1)
		t23WaitFor(t, "timer", func() bool { return clk.waiters() == 1 })
		if got := clk.requested(); got[0] != 120*time.Second {
			t.Fatalf("wait = %v, want 120s", got[0])
		}
		clk.Advance(119 * time.Second)
		time.Sleep(20 * time.Millisecond)
		if rc.count() != 1 {
			t.Fatal("retried before Retry-After elapsed")
		}
		clk.Advance(time.Second)
		t23WaitFor(t, "ok", func() bool { return met.get("ok") == 1 })
	})

	t.Run("status classes", func(t *testing.T) {
		tests := []struct {
			status    int
			retried   bool
			permanent bool
		}{
			{http.StatusBadRequest, false, true},
			{http.StatusUnauthorized, false, true},
			{http.StatusForbidden, false, true},
			{http.StatusNotFound, false, true},
			{http.StatusUnprocessableEntity, false, true},
			{http.StatusMovedPermanently, false, true},
			{http.StatusFound, false, true},
			{http.StatusRequestTimeout, true, false},
			{http.StatusTooEarly, true, false},
			{http.StatusTooManyRequests, true, false},
			{http.StatusInternalServerError, true, false},
			{http.StatusBadGateway, true, false},
			{http.StatusServiceUnavailable, true, false},
		}
		for _, tc := range tests {
			t.Run(fmt.Sprint(tc.status), func(t *testing.T) {
				rc := newT23Receiver(t, func(_ int, w http.ResponseWriter, _ *http.Request) {
					if tc.status/100 == 3 {
						w.Header().Set("Location", "/elsewhere")
					}
					w.WriteHeader(tc.status)
				})
				d, clk, met := t23New(t, rc.srv.URL, nil)
				d.Emit(t23Join("p1"))
				rc.waitCount(t, 1)
				if tc.retried {
					t23WaitFor(t, "backoff timer", func() bool { return clk.waiters() == 1 })
					if met.get("retry") != 1 {
						t.Fatalf("retry = %d", met.get("retry"))
					}
					return
				}
				t23WaitFor(t, "failed", func() bool { return met.get("failed") == 1 })
				time.Sleep(20 * time.Millisecond)
				if rc.count() != 1 || clk.waiters() != 0 || met.get("retry") != 0 {
					t.Fatalf("permanent status %d was retried: requests=%d waiters=%d", tc.status, rc.count(), clk.waiters())
				}
			})
		}
	})

	t.Run("410 disables the endpoint until restart", func(t *testing.T) {
		rc := newT23Receiver(t, func(_ int, w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusGone) })
		d, clk, met := t23New(t, rc.srv.URL, nil)
		d.Emit(t23Join("p1"))
		t23WaitFor(t, "failed", func() bool { return met.get("failed") == 1 })
		if clk.waiters() != 0 {
			t.Fatal("410 must not be retried")
		}
		if d.Emit(t23Join("p2")) {
			t.Fatal("Emit accepted an event for a disabled endpoint")
		}
		time.Sleep(20 * time.Millisecond)
		if rc.count() != 1 || met.get("dropped") != 1 {
			t.Fatalf("requests=%d dropped=%d", rc.count(), met.get("dropped"))
		}
	})

	t.Run("410 also drops the deliveries already queued", func(t *testing.T) {
		gate := make(chan struct{})
		rc := newT23Receiver(t, func(n int, w http.ResponseWriter, _ *http.Request) {
			<-gate
			w.WriteHeader(http.StatusGone)
		})
		d, _, met := t23New(t, rc.srv.URL, nil)
		d.Emit(t23Join("p1"))
		rc.waitCount(t, 1)
		d.Emit(t23Join("p2"))
		d.Emit(t23Join("p3"))
		close(gate)
		t23WaitFor(t, "queued deliveries dropped", func() bool { return met.get("dropped") == 2 })
		if rc.count() != 1 {
			t.Fatalf("requests = %d, want 1", rc.count())
		}
	})

	t.Run("per-attempt timeout", func(t *testing.T) {
		release := make(chan struct{})
		rc := newT23Receiver(t, func(_ int, _ http.ResponseWriter, r *http.Request) {
			select {
			case <-release:
			case <-r.Context().Done():
			}
		})
		t.Cleanup(func() { close(release) })
		d, clk, met := t23New(t, rc.srv.URL, func(c *Config) { c.Timeout = 80 * time.Millisecond })
		start := time.Now()
		d.Emit(t23Join("p1"))
		rc.waitCount(t, 1)
		t23WaitFor(t, "retry after the timeout", func() bool { return met.get("retry") == 1 && clk.waiters() == 1 })
		if el := time.Since(start); el > 3*time.Second {
			t.Fatalf("attempt took %v", el)
		}
	})

	t.Run("response bodies are not buffered without limit", func(t *testing.T) {
		rc := newT23Receiver(t, func(_ int, w http.ResponseWriter, _ *http.Request) {
			chunk := make([]byte, 1<<20)
			for i := 0; i < 64; i++ { // 64 MiB the dispatcher must not read to the end
				if _, err := w.Write(chunk); err != nil {
					return
				}
			}
		})
		d, _, met := t23New(t, rc.srv.URL, nil)
		d.Emit(t23Join("p1"))
		t23WaitFor(t, "ok", func() bool { return met.get("ok") == 1 })
		_ = rc
	})

	t.Run("queue full drops the oldest", func(t *testing.T) {
		gate := make(chan struct{})
		rc := newT23Receiver(t, func(n int, _ http.ResponseWriter, _ *http.Request) {
			if n == 1 {
				<-gate
			}
		})
		d, _, met := t23New(t, rc.srv.URL, func(c *Config) { c.QueueSize = 2 })
		d.Emit(t23Join("A")) // taken by the worker, blocked at the receiver
		rc.waitCount(t, 1)
		d.Emit(t23Join("B"))
		d.Emit(t23Join("C"))
		d.Emit(t23Join("D")) // queue holds B, C: B (the oldest) is dropped
		d.Emit(t23Join("E")) // C dropped
		if got := met.get("dropped"); got != 2 {
			t.Fatalf("dropped = %d, want 2", got)
		}
		close(gate)
		rc.waitCount(t, 3)
		t23WaitFor(t, "all done", func() bool { return met.get("ok") == 3 })
		var peers []string
		for _, r := range rc.all() {
			var b struct {
				Data struct {
					PeerID string `json:"peer_id"`
				} `json:"data"`
			}
			if err := json.Unmarshal(r.body, &b); err != nil {
				t.Fatal(err)
			}
			peers = append(peers, b.Data.PeerID)
		}
		if strings.Join(peers, "") != "ADE" {
			t.Fatalf("delivered %v, want A D E (FIFO, oldest pending dropped)", peers)
		}
	})

	t.Run("a blocked receiver never blocks Emit", func(t *testing.T) {
		release := make(chan struct{})
		rc := newT23Receiver(t, func(_ int, _ http.ResponseWriter, r *http.Request) {
			select {
			case <-release:
			case <-r.Context().Done():
			}
		})
		t.Cleanup(func() { close(release) })
		d, _, met := t23New(t, rc.srv.URL, func(c *Config) { c.QueueSize = 8; c.Timeout = time.Minute })
		d.Emit(t23Join("first"))
		rc.waitCount(t, 1)
		var worst time.Duration
		start := time.Now()
		for i := 0; i < 5000; i++ {
			s := time.Now()
			d.Emit(t23Join(fmt.Sprint(i)))
			worst = max(worst, time.Since(s))
		}
		if el := time.Since(start); el > 5*time.Second || worst > 500*time.Millisecond {
			t.Fatalf("Emit blocked: total %v, worst %v", el, worst)
		}
		if got := met.get("dropped"); got != 5000-8 {
			t.Fatalf("dropped = %d, want %d", got, 5000-8)
		}
	})

	t.Run("concurrent Emit is race free and bounded", func(t *testing.T) {
		rc := newT23Receiver(t, nil)
		d, _, met := t23New(t, rc.srv.URL, func(c *Config) { c.QueueSize = 16; c.Workers = 4 })
		var wg sync.WaitGroup
		for g := 0; g < 8; g++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for i := 0; i < 200; i++ {
					d.Emit(t23Join(fmt.Sprint(g, "-", i)))
				}
			}()
		}
		wg.Wait()
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := d.Flush(ctx); err != nil {
			t.Fatalf("Flush: %v", err)
		}
		if got := met.get("ok") + met.get("dropped"); got != 1600 {
			t.Fatalf("ok+dropped = %d, want 1600", got)
		}
		if met.depth != 0 {
			t.Fatalf("queue depth gauge = %d after flush", met.depth)
		}
	})

	t.Run("Flush waits for the queue and refuses new events", func(t *testing.T) {
		rc := newT23Receiver(t, func(_ int, _ http.ResponseWriter, _ *http.Request) { time.Sleep(30 * time.Millisecond) })
		d, _, met := t23New(t, rc.srv.URL, nil)
		for i := 0; i < 3; i++ {
			d.Emit(t23Join(fmt.Sprint(i)))
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := d.Flush(ctx); err != nil {
			t.Fatalf("Flush: %v", err)
		}
		if met.get("ok") != 3 {
			t.Fatalf("ok = %d after Flush, want 3", met.get("ok"))
		}
		if d.Emit(t23Join("late")) {
			t.Fatal("Emit accepted after Flush")
		}
		if err := d.Flush(ctx); err != nil {
			t.Fatalf("second Flush: %v", err)
		}
	})

	t.Run("Flush returns when its context expires", func(t *testing.T) {
		release := make(chan struct{})
		rc := newT23Receiver(t, func(_ int, _ http.ResponseWriter, r *http.Request) {
			select {
			case <-release:
			case <-r.Context().Done():
			}
		})
		d, _, _ := t23New(t, rc.srv.URL, func(c *Config) { c.Timeout = time.Minute })
		d.Emit(t23Join("p1"))
		rc.waitCount(t, 1)
		ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
		defer cancel()
		start := time.Now()
		if err := d.Flush(ctx); !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("Flush = %v, want deadline exceeded", err)
		}
		if time.Since(start) > 2*time.Second {
			t.Fatal("Flush did not return at the deadline")
		}
		close(release)
	})

	t.Run("Flush abandons the backoff of a failed delivery", func(t *testing.T) {
		rc := newT23Receiver(t, func(_ int, w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusInternalServerError) })
		d, clk, met := t23New(t, rc.srv.URL, nil)
		d.Emit(t23Join("p1"))
		rc.waitCount(t, 1)
		t23WaitFor(t, "timer", func() bool { return clk.waiters() == 1 })
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := d.Flush(ctx); err != nil {
			t.Fatalf("Flush = %v", err)
		}
		if met.get("failed") != 1 || rc.count() != 1 {
			t.Fatalf("failed=%d requests=%d", met.get("failed"), rc.count())
		}
	})

	t.Run("Close stops an attempt in flight and the retry wait", func(t *testing.T) {
		rc := newT23Receiver(t, func(_ int, _ http.ResponseWriter, r *http.Request) { <-r.Context().Done() })
		d, _, _ := t23New(t, rc.srv.URL, func(c *Config) { c.Timeout = time.Hour })
		d.Emit(t23Join("p1"))
		rc.waitCount(t, 1)
		done := make(chan struct{})
		go func() { d.Close(); close(done) }()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Fatal("Close did not return")
		}
		d.Close() // idempotent
	})

	t.Run("the transport never uses the environment proxy", func(t *testing.T) {
		d, _, _ := t23New(t, "http://127.0.0.1:1/", nil)
		tr, ok := d.client.Transport.(*http.Transport)
		if !ok {
			t.Fatalf("transport is %T", d.client.Transport)
		}
		if tr.Proxy != nil {
			t.Fatal("Proxy must be nil: an environment proxy would bypass the SSRF guard")
		}
		if !tr.DisableKeepAlives {
			t.Fatal("keep-alives must be off: every attempt has to resolve and vet again")
		}
	})

	t.Run("Close counts the queue it discards as dropped", func(t *testing.T) {
		rc := newT23Receiver(t, func(_ int, _ http.ResponseWriter, r *http.Request) { <-r.Context().Done() })
		d, _, met := t23New(t, rc.srv.URL, func(c *Config) { c.Timeout = time.Hour })
		d.Emit(t23Join("in-flight"))
		rc.waitCount(t, 1)
		d.Emit(t23Join("q1"))
		d.Emit(t23Join("q2"))
		d.Close()
		if got := met.get("dropped"); got != 2 {
			t.Fatalf("dropped = %d, want 2 (the queued ones)", got)
		}
		if got := met.get("failed"); got != 1 {
			t.Fatalf("failed = %d, want 1 (the aborted in-flight one)", got)
		}
		d.mu.Lock()
		out := d.outstanding
		d.mu.Unlock()
		if out != 0 {
			t.Fatalf("outstanding = %d after Close", out)
		}
	})

	t.Run("the parent context ends the workers", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		d, err := New(ctx, Config{URL: "http://127.0.0.1:1/", Secrets: []config.Secret{t23Secret}, Events: AllEvents(), AllowPrivate: true})
		if err != nil {
			t.Fatal(err)
		}
		cancel()
		d.wg.Wait() // returns only if every worker left
	})

	t.Run("secret and URL are not logged", func(t *testing.T) {
		var buf t23LockedBuffer
		rc := newT23Receiver(t, func(_ int, w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusBadRequest) })
		d, _, met := t23New(t, rc.srv.URL+"/hook/path-secret-xyz?token=query-secret", func(c *Config) {
			c.Logger = newT23Logger(&buf)
		})
		d.Emit(t23Join("p1"))
		t23WaitFor(t, "failed", func() bool { return met.get("failed") == 1 })
		out := buf.String()
		for _, leak := range []string{string(t23Secret), "path-secret-xyz", "query-secret", "Alice", "room-1"} {
			if strings.Contains(out, leak) {
				t.Fatalf("log leaks %q: %s", leak, out)
			}
		}
		if !strings.Contains(out, "delivery") {
			t.Fatalf("expected a log line: %q", out)
		}
	})
}

// ---- SSRF ----

func TestDispatcherSSRF(t *testing.T) {
	t.Run("isDeniedAddr", func(t *testing.T) {
		tests := []struct {
			addr string
			want bool
		}{
			{"127.0.0.1", true}, {"10.1.2.3", true}, {"172.16.0.1", true}, {"192.168.1.1", true},
			{"169.254.169.254", true}, {"100.64.0.1", true}, {"0.0.0.0", true}, {"::1", true},
			{"fc00::1", true}, {"fe80::1", true}, {"::ffff:10.0.0.1", true}, {"::ffff:127.0.0.1", true},
			{"64:ff9b::7f00:1", true}, {"2002:7f00:1::1", true}, {"100.100.100.200", true},
			{"93.184.216.34", false}, {"8.8.8.8", false}, {"2606:4700::1111", false},
		}
		for _, tc := range tests {
			if got := isDeniedAddr(netip.MustParseAddr(tc.addr)); got != tc.want {
				t.Errorf("isDeniedAddr(%s) = %v, want %v", tc.addr, got, tc.want)
			}
		}
		for _, a := range []string{"169.254.169.254", "0.0.0.0", "224.0.0.1", "::ffff:169.254.169.254",
			"fd00:ec2::254", "64:ff9b::a9fe:a9fe", "::a9fe:a9fe", "2002:a9fe:a9fe::1", "192.0.0.192", "100.100.100.200"} {
			if !alwaysDenied(netip.MustParseAddr(a)) {
				t.Errorf("alwaysDenied(%s) = false", a)
			}
		}
		for _, a := range []string{"10.0.0.1", "127.0.0.1", "192.168.0.9"} {
			if alwaysDenied(netip.MustParseAddr(a)) {
				t.Errorf("alwaysDenied(%s) = true: private networks are the operator's choice", a)
			}
		}
	})

	t.Run("metadata forms stay refused with private networks allowed", func(t *testing.T) {
		g := &guard{allowPrivate: true}
		for _, h := range []string{"[fd00:ec2::254]", "[64:ff9b::a9fe:a9fe]", "[::a9fe:a9fe]", "[2002:a9fe:a9fe::1]", "192.0.0.192"} {
			if _, err := g.checkURL("http://" + h + "/x"); !errors.Is(err, ErrDestinationRejected) {
				t.Errorf("%s accepted: %v", h, err)
			}
		}
	})

	t.Run("URL shape", func(t *testing.T) {
		tests := []struct {
			name, url string
			allow     bool
			reason    string
		}{
			{"ftp", "ftp://example.com/x", false, rejectScheme},
			{"file", "file://example.com/etc/passwd", false, rejectScheme},
			{"credentials", "https://user:pw@example.com/x", false, rejectUserinfo},
			{"no host", "https:///x", false, rejectMalform},
			{"relative", "/hook", false, rejectMalform},
			{"loopback literal", "http://127.0.0.1:8080/x", false, rejectAddress},
			{"private literal", "http://10.0.0.5/x", false, rejectAddress},
			{"ipv6 loopback", "http://[::1]/x", false, rejectAddress},
			{"metadata", "http://169.254.169.254/latest", false, rejectAddress},
			{"metadata even when private is allowed", "http://169.254.169.254/latest", true, rejectAddress},
			{"bad port", "https://example.com:99999/x", false, rejectMalform},
			{"public ok", "https://hooks.example.com/aedes", false, ""},
			{"private allowed by the operator", "http://10.0.0.5/x", true, ""},
		}
		for _, tc := range tests {
			t.Run(tc.name, func(t *testing.T) {
				g := &guard{allowPrivate: tc.allow}
				_, err := g.checkURL(tc.url)
				if tc.reason == "" {
					if err != nil {
						t.Fatalf("rejected: %v", err)
					}
					return
				}
				if !errors.Is(err, ErrDestinationRejected) || rejectionReason(err) != tc.reason {
					t.Fatalf("err = %v, want reason %s", err, tc.reason)
				}
				if strings.Contains(err.Error(), "pw") || strings.Contains(err.Error(), "169.254") {
					t.Fatalf("the rejection leaks the URL: %v", err)
				}
			})
		}
		if _, err := New(context.Background(), Config{URL: "http://10.0.0.5/x", Secrets: []config.Secret{t23Secret}}); !errors.Is(err, ErrDestinationRejected) {
			t.Fatalf("New must refuse a private literal: %v", err)
		}
		if _, err := New(context.Background(), Config{URL: "https://example.com/x"}); err == nil {
			t.Fatal("New must refuse a missing secret")
		}
		if _, err := New(context.Background(), Config{URL: "https://example.com/x", Secrets: []config.Secret{t23Secret}, Events: []string{"nope"}}); err == nil {
			t.Fatal("New must refuse an unknown event")
		}
	})

	// fakeResolver answers from a script, one answer per lookup.
	type answer struct {
		addrs []string
		err   error
	}
	newGuarded := func(t *testing.T, answers []answer, mod func(*Config)) (*Dispatcher, *t23Clock, *t23Metrics, *[]string, *atomic.Int32) {
		t.Helper()
		var lookups atomic.Int32
		res := t23Resolver(func(host string) ([]netip.Addr, error) {
			n := int(lookups.Add(1)) - 1
			a := answers[min(n, len(answers)-1)]
			var out []netip.Addr
			for _, s := range a.addrs {
				out = append(out, netip.MustParseAddr(s))
			}
			return out, a.err
		})
		d, clk, met := t23New(t, "http://hooks.example.com/aedes", func(c *Config) {
			c.AllowPrivate = false
			c.Resolver = res
			if mod != nil {
				mod(c)
			}
		})
		var mu sync.Mutex
		var dialed []string
		d.guard.dial = func(_ context.Context, _, addr string) (net.Conn, error) {
			mu.Lock()
			dialed = append(dialed, addr)
			mu.Unlock()
			return nil, errors.New("connection refused")
		}
		return d, clk, met, &dialed, &lookups
	}

	t.Run("a name that resolves to an internal address is refused and not retried", func(t *testing.T) {
		d, clk, met, dialed, _ := newGuarded(t, []answer{{addrs: []string{"10.0.0.5"}}}, nil)
		d.Emit(t23Join("p1"))
		t23WaitFor(t, "failed", func() bool { return met.get("failed") == 1 })
		if len(*dialed) != 0 || clk.waiters() != 0 || met.get("retry") != 0 {
			t.Fatalf("dialed=%v waiters=%d", *dialed, clk.waiters())
		}
	})

	t.Run("one internal answer among public ones refuses the set", func(t *testing.T) {
		d, _, met, dialed, _ := newGuarded(t, []answer{{addrs: []string{"93.184.216.34", "127.0.0.1"}}}, nil)
		d.Emit(t23Join("p1"))
		t23WaitFor(t, "failed", func() bool { return met.get("failed") == 1 })
		if len(*dialed) != 0 {
			t.Fatalf("dialed %v", *dialed)
		}
	})

	t.Run("DNS rebinding between two attempts", func(t *testing.T) {
		d, clk, met, dialed, lookups := newGuarded(t, []answer{{addrs: []string{"93.184.216.34"}}, {addrs: []string{"169.254.169.254"}}}, nil)
		d.Emit(t23Join("p1"))
		// attempt 1: public address, connection refused by the seam -> retried
		t23WaitFor(t, "first retry", func() bool { return met.get("retry") == 1 && clk.waiters() == 1 })
		clk.Advance(time.Hour)
		// attempt 2: the name now points at the metadata service -> permanent failure, no dial
		t23WaitFor(t, "failed", func() bool { return met.get("failed") == 1 })
		if got := *dialed; len(got) != 1 || got[0] != "93.184.216.34:80" {
			t.Fatalf("dialed %v: only the vetted public address of attempt 1 may be connected to", got)
		}
		if lookups.Load() != 2 {
			t.Fatalf("lookups = %d: every attempt must resolve again", lookups.Load())
		}
	})

	t.Run("the connection goes to the vetted IP, not to the name", func(t *testing.T) {
		d, clk, met, dialed, _ := newGuarded(t, []answer{{addrs: []string{"93.184.216.34"}}}, func(c *Config) { c.MaxAttempts = 1 })
		d.Emit(t23Join("p1"))
		t23WaitFor(t, "failed", func() bool { return met.get("failed") == 1 })
		_ = clk
		if got := *dialed; len(got) != 1 || got[0] != "93.184.216.34:80" {
			t.Fatalf("dialed %v", got)
		}
	})

	t.Run("a DNS failure is transient and retried", func(t *testing.T) {
		d, clk, met, _, _ := newGuarded(t, []answer{{err: &net.DNSError{Err: "no such host", Name: "hooks.example.com", IsNotFound: true}}}, nil)
		d.Emit(t23Join("p1"))
		t23WaitFor(t, "retry", func() bool { return met.get("retry") == 1 && clk.waiters() == 1 })
	})

	t.Run("a redirect is not followed, even to an internal address", func(t *testing.T) {
		var internalHits atomic.Int32
		internal := newT23Receiver(t, func(int, http.ResponseWriter, *http.Request) { internalHits.Add(1) })
		rc := newT23Receiver(t, func(_ int, w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Location", internal.srv.URL+"/admin")
			w.WriteHeader(http.StatusTemporaryRedirect)
		})
		d, clk, met := t23New(t, rc.srv.URL, nil)
		d.Emit(t23Join("p1"))
		t23WaitFor(t, "failed", func() bool { return met.get("failed") == 1 })
		time.Sleep(20 * time.Millisecond)
		if internalHits.Load() != 0 || rc.count() != 1 || clk.waiters() != 0 {
			t.Fatalf("internal hits=%d receiver hits=%d waiters=%d", internalHits.Load(), rc.count(), clk.waiters())
		}
	})

	t.Run("the real dialer refuses loopback when private networks are denied", func(t *testing.T) {
		rc := newT23Receiver(t, nil)
		d, _, met := t23New(t, rc.srv.URL, func(c *Config) { c.AllowPrivate = true })
		// New refuses a literal loopback URL without allow_private_networks.
		if _, err := New(context.Background(), Config{URL: rc.srv.URL, Secrets: []config.Secret{t23Secret}}); !errors.Is(err, ErrDestinationRejected) {
			t.Fatalf("New(loopback, deny) = %v", err)
		}
		// And the guard's DialContext refuses it even when the URL check was bypassed.
		g := &guard{resolver: t23Resolver(func(string) ([]netip.Addr, error) { return nil, errors.New("unused") })}
		if _, err := g.DialContext(context.Background(), "tcp", strings.TrimPrefix(rc.srv.URL, "http://")); !errors.Is(err, ErrDestinationRejected) {
			t.Fatalf("DialContext = %v", err)
		}
		d.Emit(t23Join("p1"))
		t23WaitFor(t, "ok", func() bool { return met.get("ok") == 1 })
	})
}
