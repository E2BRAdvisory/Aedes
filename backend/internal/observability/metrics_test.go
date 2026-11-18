package observability

import (
	"context"
	"fmt"
	"github.com/prometheus/client_golang/prometheus"
	"google.golang.org/protobuf/proto"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	dto "github.com/prometheus/client_model/go"
	"go.uber.org/goleak"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

func TestMain(m *testing.M) { goleak.VerifyTestMain(m) }

// t19Allowed is the closed list of label names per metric, from [01] 6.2. A new aedes_*
// metric or label fails TestMetricsLabelsAllowed until it is listed here on purpose.
var t19Allowed = map[string][]string{
	"aedes_rooms_active":                     {"kind"},
	"aedes_peers_connected":                  nil,
	"aedes_sessions_in_grace":                nil,
	"aedes_lobby_waiting":                    nil,
	"aedes_ws_connections":                   nil,
	"aedes_ws_messages_total":                {"dir", "type"},
	"aedes_ws_dropped_total":                 {"reason"},
	"aedes_ws_closes_total":                  {"code"},
	"aedes_hub_queue_depth":                  nil,
	"aedes_hub_command_seconds":              {"command"},
	"aedes_hub_panics_total":                 nil,
	"aedes_hub_rebuilds_total":               nil,
	"aedes_joins_total":                      {"outcome"},
	"aedes_resume_total":                     {"outcome"},
	"aedes_turn_credentials_issued_total":    nil,
	"aedes_http_requests_total":              {"code", "route"},
	"aedes_http_request_seconds":             {"code", "route"},
	"aedes_auth_failures_total":              {"mode", "reason"},
	"aedes_ratelimit_rejections_total":       {"class", "scope"},
	"aedes_webhook_deliveries_total":         {"event", "outcome"},
	"aedes_webhook_queue_depth":              nil,
	"aedes_event_sink_dropped_total":         {"sink"},
	"aedes_ai_requests_total":                {"capability", "outcome", "provider", "transport"},
	"aedes_ai_request_duration_seconds":      {"capability", "provider"},
	"aedes_ai_time_to_first_token_seconds":   {"capability", "provider"},
	"aedes_ai_tokens_total":                  {"kind", "provider"},
	"aedes_ai_active_streams":                {"transport"},
	"aedes_ai_upstream_errors_total":         {"class", "provider"},
	"aedes_ai_ssrf_blocked_total":            {"reason"},
	"aedes_ai_models_cache_total":            {"result"},
	"aedes_ai_config_reload_total":           {"result"},
	"aedes_ai_transcriptions_filtered_total": {"rule"},
	"aedes_ai_ratelimit_buckets":             nil,
	"aedes_ai_ratelimit_budgets":             nil,
	"aedes_ai_ratelimit_streams":             nil,
	"aedes_build_info":                       {"commit", "go", "version"},
}

const (
	t19Room = "0190f3a2-7b1c-7000-8000-aaaaaaaaaaaa"
	t19IP   = "203.0.113.77"
)

func t19Hostile() []string {
	return []string{t19Room, t19IP, "alice@example.com", "/join/" + t19Room, "gpt-4o-secret-model", "sk-live-abcdef", "a b", ""}
}

func t19Families(t *testing.T, m *Metrics) []*dto.MetricFamily {
	t.Helper()
	f, err := m.Registry().Gather()
	if err != nil {
		t.Fatalf("gather: %v", err)
	}
	return f
}

func t19Exercise(m *Metrics) {
	m.SetMessageTypes([]string{"room.join", "poll.vote"})
	m.SetProviders([]string{"ollama"})
	for _, h := range t19Hostile() {
		m.SetRoomsActive(h, 1)
		m.WSMessage(h, h)
		m.WSDropped(h)
		m.HubCommand(h, time.Millisecond)
		m.Join(h)
		m.Join("denied_" + h)
		m.Resume(h)
		m.AuthFailure(h, h)
		m.RateRejected(h, h)
		m.WebhookDelivery(h, h)
		m.EventSinkDropped(h)
		m.AIRequest(h, h, h, h)
		m.AIRequestDuration(h, h, time.Second)
		m.AITTFT(h, h, time.Second)
		m.AITokens(h, h, 5)
		m.AIActiveStreams(h, 1)
		m.AIUpstreamError(h, h)
		m.AISSRFBlocked(h)
		m.AIModelsCache(h)
		m.AIConfigReload(h)
		m.AIFilteredHook()(h)
		m.RateRejectHook("http")(h)
		m.HTTPObserve(h, 200, time.Millisecond)
	}
	m.AIRequest("chat", "ollama", "rest", "ok")
	m.AIRequest("chat", "byok", "ws", "timeout")
	m.WSClosed(1000)
	m.WSClosed(99999)
	m.SetPeersConnected(1)
	m.SetSessionsInGrace(1)
	m.SetLobbyWaiting(1)
	m.SetWebhookQueueDepth(1)
	m.WSConnOpened()
	m.HubQueueDepth(3)
	m.TURNCredentialsIssued()
	m.ObserveAIRateStats(func() (int, int, int) { return 1, 2, 3 })
	a := m.Room()
	a.HubPanic()
	a.HubRebuilt()
	a.EventDropped()
	a.SendDropped()
}

func t19CheckLabels(fams []*dto.MetricFamily) []string {
	var out []string
	errorf := func(format string, a ...any) { out = append(out, fmt.Sprintf(format, a...)) }
	seen := map[string]bool{}
	for _, f := range fams {
		name := f.GetName()
		if !strings.HasPrefix(name, "aedes_") {
			continue // go_* and process_* come from the Prometheus collectors
		}
		seen[name] = true
		want, ok := t19Allowed[name]
		if !ok {
			errorf("metric %s is registered but not in the allowed table", name)
			continue
		}
		wantSet := map[string]bool{}
		for _, l := range want {
			wantSet[l] = true
		}
		for _, mt := range f.GetMetric() {
			if len(mt.GetLabel()) != len(want) {
				errorf("%s: labels %v, want %v", name, mt.GetLabel(), want)
			}
			for _, lp := range mt.GetLabel() {
				if !wantSet[lp.GetName()] {
					errorf("%s: label %q is outside the allowed set %v", name, lp.GetName(), want)
				}
				for _, bad := range []string{t19Room, t19IP, "alice", "gpt-4o", "sk-live", "/join/"} {
					if strings.Contains(lp.GetValue(), bad) {
						errorf("%s{%s=%q} leaks %q", name, lp.GetName(), lp.GetValue(), bad)
					}
				}
			}
		}
	}
	return out
}

func TestMetricsLabelsAllowed(t *testing.T) {
	m := New()
	t19Exercise(m)
	fams := t19Families(t, m)
	for _, p := range t19CheckLabels(fams) {
		t.Error(p)
	}
	seen := map[string]bool{}
	for _, f := range fams {
		seen[f.GetName()] = true
	}
	for name := range t19Allowed {
		if !seen[name] {
			t.Errorf("metric %s from the allowed table is not registered", name)
		}
	}
}

func TestMetricsLabelCardinalityIsCapped(t *testing.T) {
	m := New()
	m.SetMessageTypes([]string{"room.join"})
	for i := range 5000 {
		m.HTTPObserve(fmt.Sprintf("/r%d/{id}", i), 200, 0)
		m.WSMessage(fmt.Sprintf("x.t%d", i), "in")
		m.RateRejected("http", fmt.Sprintf("c%d", i))
		m.WSClosed(1000 + i)
	}
	for _, f := range t19Families(t, m) {
		limits := map[string]int{"aedes_http_requests_total": 130, "aedes_ws_messages_total": 4, "aedes_ratelimit_rejections_total": 34, "aedes_ws_closes_total": 4001}
		if lim, ok := limits[f.GetName()]; ok && len(f.GetMetric()) > lim {
			t.Errorf("%s has %d series, cap %d", f.GetName(), len(f.GetMetric()), lim)
		}
	}
}

func TestMetricsAllRegisteredAtZero(t *testing.T) {
	m := New()
	got := map[string]bool{}
	for _, f := range t19Families(t, m) {
		got[f.GetName()] = true
	}
	// Metrics without labels must be visible before any event.
	for name, labels := range t19Allowed {
		if len(labels) == 0 && !got[name] && !strings.HasSuffix(name, "_depth") {
			t.Errorf("%s missing from a fresh registry", name)
		}
	}
	for _, name := range []string{"aedes_build_info", "go_goroutines", "aedes_rooms_active"} {
		if !got[name] {
			t.Errorf("%s missing", name)
		}
	}
}

func TestMetricsRegistryIsPrivate(t *testing.T) {
	m1, m2 := New(), New() // would panic on a shared default registry
	m1.Room().HubPanic()
	if m1.Registry() == m2.Registry() {
		t.Fatal("registries are shared")
	}
}

func t19Value(t *testing.T, m *Metrics, name string, labels map[string]string) float64 {
	t.Helper()
	for _, f := range t19Families(t, m) {
		if f.GetName() != name {
			continue
		}
	next:
		for _, mt := range f.GetMetric() {
			for _, lp := range mt.GetLabel() {
				if labels[lp.GetName()] != lp.GetValue() {
					continue next
				}
			}
			switch {
			case mt.Counter != nil:
				return mt.Counter.GetValue()
			case mt.Gauge != nil:
				return mt.Gauge.GetValue()
			case mt.Histogram != nil:
				return float64(mt.Histogram.GetSampleCount())
			}
		}
	}
	return -1
}

func TestMetricsAdapters(t *testing.T) {
	m := New()
	r := m.Room()
	r.HubPanic()
	r.HubRebuilt()
	r.EventDropped()
	r.SendDropped()
	m.RateRejectHook("http")("api")
	m.AIFilteredHook()("phrase")
	m.ObserveAIRateStats(func() (int, int, int) { return 4, 5, 6 })
	for name, want := range map[string]float64{
		"aedes_hub_panics_total": 1, "aedes_hub_rebuilds_total": 1,
		"aedes_ai_ratelimit_buckets": 4, "aedes_ai_ratelimit_budgets": 5, "aedes_ai_ratelimit_streams": 6,
	} {
		if got := t19Value(t, m, name, nil); got != want {
			t.Errorf("%s = %v, want %v", name, got, want)
		}
	}
	checks := []struct {
		name   string
		labels map[string]string
	}{
		{"aedes_event_sink_dropped_total", map[string]string{"sink": "room"}},
		{"aedes_ws_dropped_total", map[string]string{"reason": "droppable_full"}},
		{"aedes_ratelimit_rejections_total", map[string]string{"scope": "http", "class": "api"}},
		{"aedes_ai_transcriptions_filtered_total", map[string]string{"rule": "phrase"}},
	}
	for _, c := range checks {
		if got := t19Value(t, m, c.name, c.labels); got != 1 {
			t.Errorf("%s%v = %v, want 1", c.name, c.labels, got)
		}
	}
}

func TestMetricsHTTPMiddlewareUsesRoutePattern(t *testing.T) {
	m := New()
	rt := chi.NewRouter()
	rt.Get("/join/{roomId}", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusTeapot) })
	rt.Get("/boom", func(http.ResponseWriter, *http.Request) { panic("x") })
	h := m.HTTPMiddleware()(rt)

	for _, p := range []string{"/join/" + t19Room, "/join/another-room", "/scanner/../../etc/passwd?token=zzz"} {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, p, nil))
	}
	func() {
		defer func() { _ = recover() }()
		h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/boom", nil))
	}()
	if got := t19Value(t, m, "aedes_http_requests_total", map[string]string{"route": "/join/{roomId}", "code": "418"}); got != 2 {
		t.Errorf("pattern series = %v, want 2", got)
	}
	if got := t19Value(t, m, "aedes_http_requests_total", map[string]string{"route": "unmatched", "code": "404"}); got != 1 {
		t.Errorf("unmatched series = %v, want 1", got)
	}
	if got := t19Value(t, m, "aedes_http_requests_total", map[string]string{"route": "/boom", "code": "500"}); got != 1 {
		t.Errorf("panic series = %v, want 1", got)
	}
	var sb strings.Builder
	rec := httptest.NewRecorder()
	m.Handler("").ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/metrics", nil))
	sb.WriteString(rec.Body.String())
	for _, bad := range []string{t19Room, "another-room", "passwd", "zzz"} {
		if strings.Contains(sb.String(), bad) {
			t.Errorf("exposition leaks %q", bad)
		}
	}
}

func TestMetricsHandlerAuth(t *testing.T) {
	m := New()
	const tok = "t19-metrics-token-0123456789abcdef"
	h := m.Handler(config.Secret(tok))
	cases := []struct {
		name, auth string
		want       int
	}{
		{"none", "", 401},
		{"wrong", "Bearer nope", 401},
		{"prefix of token", "Bearer " + tok[:10], 401},
		{"wrong scheme", "Basic " + tok, 401},
		{"ok", "Bearer " + tok, 200},
		{"ok case-insensitive scheme", "bearer " + tok, 200},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, "/metrics", nil)
			if c.auth != "" {
				req.Header.Set("Authorization", c.auth)
			}
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != c.want {
				t.Fatalf("status %d, want %d", rec.Code, c.want)
			}
			if c.want == 401 && (strings.Contains(rec.Body.String(), tok) || rec.Header().Get("WWW-Authenticate") == "") {
				t.Errorf("bad 401: %q %v", rec.Body.String(), rec.Header())
			}
			if c.want == 200 && !strings.Contains(rec.Body.String(), "aedes_build_info{") {
				t.Error("aedes_build_info missing from the exposition")
			}
		})
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/metrics", nil))
	if rec.Code != http.StatusMethodNotAllowed {
		t.Errorf("POST = %d", rec.Code)
	}
}

func TestMetricsServeSeparateListener(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	_ = ln.Close()
	m := New()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	deny := func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get("X-Block") != "" {
				w.WriteHeader(http.StatusForbidden)
				return
			}
			next.ServeHTTP(w, r)
		})
	}
	go func() {
		done <- m.Serve(ctx, addr, "tok-0123456789abcdef0123456789abcdef", slog.New(slog.NewTextHandler(io.Discard, nil)), deny)
	}()
	get := func(path string, hdr map[string]string) int {
		var last error
		for range 50 {
			req, _ := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+addr+path, nil)
			for k, v := range hdr {
				req.Header.Set(k, v)
			}
			resp, err := http.DefaultClient.Do(req)
			if err == nil {
				_ = resp.Body.Close()
				return resp.StatusCode
			}
			last = err
			time.Sleep(20 * time.Millisecond)
		}
		t.Fatalf("listener: %v", last)
		return 0
	}
	if c := get("/metrics", map[string]string{"Authorization": "Bearer tok-0123456789abcdef0123456789abcdef"}); c != 200 {
		t.Errorf("authorised = %d", c)
	}
	if c := get("/metrics", nil); c != 401 {
		t.Errorf("no token = %d", c)
	}
	if c := get("/other", nil); c != 404 {
		t.Errorf("other path = %d", c)
	}
	if c := get("/metrics", map[string]string{"X-Block": "1"}); c != 403 {
		t.Errorf("wrapped middleware not applied: %d", c)
	}
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Errorf("Serve returned %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Serve did not stop with its context")
	}
	http.DefaultClient.CloseIdleConnections()
}

func TestMetricsMessageTypeIsClosedSet(t *testing.T) {
	m := New()
	m.SetMessageTypes([]string{"room.join"})
	for i := range 1000 {
		m.WSMessage(fmt.Sprintf("fake.type%d", i), "in") // an attacker inventing types cannot evict real ones
	}
	m.WSMessage("room.join", "in")
	if got := t19Value(t, m, "aedes_ws_messages_total", map[string]string{"type": "room.join", "dir": "in"}); got != 1 {
		t.Errorf("room.join = %v", got)
	}
	if got := t19Value(t, m, "aedes_ws_messages_total", map[string]string{"type": "other", "dir": "in"}); got != 1000 {
		t.Errorf("other = %v", got)
	}
}

func TestMetricsAIConformsTo03(t *testing.T) {
	m := New()
	m.SetProviders([]string{"ollama"})
	m.AIRequest("chat", "ollama", "ws", "client_cancelled")
	m.AIRequest("chat", "someone-elses", "rest", "cancelled") // unknown provider and outcome
	m.AIRequest("chat", "byok", "rest", "ok")
	m.AITokens("ollama", "completion", 7)
	for lbl, want := range map[string]map[string]string{
		"a": {"capability": "chat", "provider": "ollama", "transport": "ws", "outcome": "client_cancelled"},
		"b": {"capability": "chat", "provider": "other", "transport": "rest", "outcome": "other"},
		"c": {"capability": "chat", "provider": "byok", "transport": "rest", "outcome": "ok"},
	} {
		if got := t19Value(t, m, "aedes_ai_requests_total", want); got != 1 {
			t.Errorf("%s %v = %v", lbl, want, got)
		}
	}
	if got := t19Value(t, m, "aedes_ai_tokens_total", map[string]string{"provider": "ollama", "kind": "completion"}); got != 7 {
		t.Errorf("tokens = %v", got)
	}
}

func TestMetricsZeroSeriesBeforeUse(t *testing.T) {
	m := New()
	m.SetMessageTypes([]string{"room.join"})
	rec := httptest.NewRecorder()
	m.Handler("").ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/metrics", nil))
	body := rec.Body.String()
	for _, want := range []string{
		`aedes_resume_total{outcome="unknown"} 0`,
		`aedes_event_sink_dropped_total{sink="webhook"} 0`,
		`aedes_ai_active_streams{transport="ws"} 0`,
		`aedes_ai_models_cache_total{result="stale"} 0`,
		`aedes_ai_config_reload_total{result="error"} 0`,
		`aedes_ai_transcriptions_filtered_total{rule="empty"} 0`,
		`aedes_ai_requests_total{capability="chat",outcome="timeout",provider="byok",transport="ws"} 0`,
		`aedes_ai_tokens_total{kind="prompt",provider="byok"} 0`,
		`aedes_ws_messages_total{dir="out",type="room.join"} 0`,
		`aedes_ws_dropped_total{reason="invalid"} 0`,
		`aedes_joins_total{outcome="lobby"} 0`,
	} {
		if !strings.Contains(body, want) {
			t.Errorf("missing zero series %s", want)
		}
	}
	if n := strings.Count(body, "\naedes_"); n > 400 {
		t.Errorf("%d aedes_ lines at start: cardinality exploded", n)
	}
}

// TestMetricsLabelCheckIsNotVacuous registers a metric with a forbidden label in a registry built
// like the real one and checks that the same verification used by TestMetricsLabelsAllowed rejects it.
func TestMetricsLabelCheckIsNotVacuous(t *testing.T) {
	m := New()
	bad := prometheus.NewCounterVec(prometheus.CounterOpts{Name: "aedes_ws_closes_total_probe", Help: "x"}, []string{"room_id"})
	m.Registry().MustRegister(bad)
	bad.WithLabelValues(t19Room).Inc()
	badName := prometheus.NewCounterVec(prometheus.CounterOpts{Name: "aedes_http_requests_total_probe", Help: "x"}, []string{"route", "code"})
	m.Registry().MustRegister(badName)
	badName.WithLabelValues("/join/"+t19Room, "200").Inc()
	problems := t19CheckLabels(t19Families(t, m))
	joined := strings.Join(problems, "\n")
	for _, want := range []string{"aedes_ws_closes_total_probe is registered but not in the allowed table", "aedes_http_requests_total_probe is registered"} {
		if !strings.Contains(joined, want) {
			t.Errorf("check did not reject the probe (%q); problems: %v", want, problems)
		}
	}
	// And a known metric with an extra label or a leaked value is rejected too.
	if p := t19CheckLabels(t19Families(t, New())); len(p) != 0 {
		t.Errorf("clean registry reported problems: %v", p)
	}
	leak := []*dto.MetricFamily{{Name: proto.String("aedes_ws_closes_total"), Metric: []*dto.Metric{{Label: []*dto.LabelPair{{Name: proto.String("code"), Value: proto.String(t19IP)}}}}}}
	if p := t19CheckLabels(leak); len(p) == 0 {
		t.Error("leaked label value not detected")
	}
	extra := []*dto.MetricFamily{{Name: proto.String("aedes_ws_closes_total"), Metric: []*dto.Metric{{Label: []*dto.LabelPair{{Name: proto.String("room"), Value: proto.String("x")}}}}}}
	if p := t19CheckLabels(extra); len(p) == 0 {
		t.Error("forbidden label name not detected")
	}
}

func TestMetricsMiddlewarePassesSSEAndHijack(t *testing.T) {
	m := New()
	rt := chi.NewRouter()
	rt.Get("/sse", func(w http.ResponseWriter, _ *http.Request) {
		rc := http.NewResponseController(w)
		w.Header().Set("Content-Type", "text/event-stream")
		for i := range 3 {
			_, _ = fmt.Fprintf(w, "data: %d\n\n", i)
			if err := rc.Flush(); err != nil {
				t.Errorf("flush %d through middleware: %v", i, err)
			}
		}
	})
	rt.Get("/ws", func(w http.ResponseWriter, _ *http.Request) {
		c, _, err := http.NewResponseController(w).Hijack()
		if err != nil {
			t.Errorf("hijack through middleware: %v", err)
			return
		}
		_ = c.Close()
	})
	srv := httptest.NewServer(m.HTTPMiddleware()(rt))
	defer srv.Close()

	resp, err := http.Get(srv.URL + "/sse")
	if err != nil {
		t.Fatal(err)
	}
	b, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if strings.Count(string(b), "data: ") != 3 {
		t.Errorf("sse body %q", b)
	}
	if resp, err := http.Get(srv.URL + "/ws"); err == nil { // the server closes the hijacked conn: an error is expected
		_ = resp.Body.Close()
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && t19Value(t, m, "aedes_http_requests_total", map[string]string{"route": "/ws", "code": "101"}) < 1 {
		time.Sleep(10 * time.Millisecond)
	}
	if got := t19Value(t, m, "aedes_http_requests_total", map[string]string{"route": "/sse", "code": "200"}); got != 1 {
		t.Errorf("sse series = %v", got)
	}
	if got := t19Value(t, m, "aedes_http_requests_total", map[string]string{"route": "/ws", "code": "101"}); got < 1 {
		t.Errorf("hijack series = %v", got)
	}
}

func TestMetricsSetMessageTypesResetsAndValidates(t *testing.T) {
	m := New()
	m.SetMessageTypes([]string{"room.join", "Bad Type", "x", "room.join; drop"})
	m.WSMessage("room.join", "in")
	m.WSMessage("Bad Type", "in")
	m.SetMessageTypes([]string{"poll.vote"}) // second call: room.join must be gone
	rec := httptest.NewRecorder()
	m.Handler("").ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/metrics", nil))
	body := rec.Body.String()
	if strings.Contains(body, `type="room.join"`) || strings.Contains(body, "Bad Type") {
		t.Errorf("stale or invalid type survived:\n%s", body)
	}
	if !strings.Contains(body, `aedes_ws_messages_total{dir="in",type="poll.vote"} 0`) || !strings.Contains(body, `type="other"`) {
		t.Error("expected zero series for the new type and other")
	}
}

func TestMetricsSSRFReasonsClosed(t *testing.T) {
	m := New()
	m.AISSRFBlocked("private_address")
	m.AISSRFBlocked("10.0.0.1")
	if got := t19Value(t, m, "aedes_ai_ssrf_blocked_total", map[string]string{"reason": "private_address"}); got != 1 {
		t.Errorf("private_address = %v", got)
	}
	if got := t19Value(t, m, "aedes_ai_ssrf_blocked_total", map[string]string{"reason": "other"}); got != 1 {
		t.Errorf("other = %v", got)
	}
	if got := t19Value(t, m, "aedes_ai_ssrf_blocked_total", map[string]string{"reason": "dns"}); got != 0 {
		t.Errorf("zero series dns = %v", got)
	}
}

// ServeListener serves on a listener bound by the caller and stops with the context.
func TestServeListenerUsesBoundListener(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- New().ServeListener(ctx, ln, "", slog.New(slog.NewTextHandler(io.Discard, nil))) }()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+addr+"/metrics", nil)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status %d", resp.StatusCode)
	}
	cancel()
	if err := <-done; err != nil {
		t.Fatalf("ServeListener: %v", err)
	}
	if _, err := net.DialTimeout("tcp", addr, 200*time.Millisecond); err == nil {
		t.Fatal("listener still open after the context ended")
	}
}
