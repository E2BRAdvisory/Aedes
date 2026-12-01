package main

import (
	"io"
	"net/http"
	"strings"
	"syscall"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/ai"
	"github.com/E2BRAdvisory/aedes/backend/internal/ai/aitest"
)

// W14c wiring: the four counters around the AI requests reach /metrics. Names carry the w14c prefix.

func (r *reloadRig) w14cMetrics() string {
	r.t.Helper()
	req, err := http.NewRequest(http.MethodGet, r.base+"/metrics", nil)
	if err != nil {
		r.t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+r.token)
	resp, err := r.client.Do(req)
	if err != nil {
		r.t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	b, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK {
		r.t.Fatalf("/metrics: %d", resp.StatusCode)
	}
	return string(b)
}

// aedes_ai_config_reload_total counts the SIGHUPs that were honoured by their result; an ignored one counts nothing.
func TestW14cConfigReloadIsCounted(t *testing.T) {
	const on = "ai:\n  hot_reload: true\n"
	r := startReloadRig(t, on)
	series := func(result string) string { return `aedes_ai_config_reload_total{result="` + result + `"}` }
	body := r.w14cMetrics()
	for _, res := range []string{ai.ReloadOK, ai.ReloadError} {
		if got := t14Value(body, series(res)); got != "0" {
			t.Fatalf("%s before any reload = %q, want 0", series(res), got)
		}
	}
	r.write("bogus: 1\n")
	r.reload <- syscall.SIGHUP
	r.waitLog("keeping the running configuration")
	body = r.w14cMetrics()
	if got := t14Value(body, series(ai.ReloadError)); got != "1" || t14Value(body, series(ai.ReloadOK)) != "0" {
		t.Fatalf("after a broken file: error=%q ok=%q", got, t14Value(body, series(ai.ReloadOK)))
	}
	r.write(testConfig("127.0.0.1:0", r.secret, r.token, on+"  max_context_messages: 7\n"))
	r.hup("generation=2")
	body = r.w14cMetrics()
	if t14Value(body, series(ai.ReloadOK)) != "1" || t14Value(body, series(ai.ReloadError)) != "1" {
		t.Fatalf("after a good file: ok=%q error=%q", t14Value(body, series(ai.ReloadOK)), t14Value(body, series(ai.ReloadError)))
	}
}

func TestW14cConfigReloadIgnoredCountsNothing(t *testing.T) {
	r := startReloadRig(t, "")
	r.hup("SIGHUP ignored")
	body := r.w14cMetrics()
	for _, res := range []string{ai.ReloadOK, ai.ReloadError} {
		if got := t14Value(body, `aedes_ai_config_reload_total{result="`+res+`"}`); got != "0" {
			t.Errorf("result %s = %q after an ignored SIGHUP, want 0", res, got)
		}
	}
}

// An upstream failure, a models lookup (miss, then hit) and a refused BYOK address reach /metrics with the closed labels.
func TestW14cAIEventMetricsReachMetrics(t *testing.T) {
	// a provider with no static models list: its models are discovered, through the cache
	srv := aitest.New(t, aitest.WithReply("A reply from the model."), aitest.WithModels("m1", "m2"))
	yaml := strings.Replace(t11restAI(srv.URL), "      models: [m1, m2, whisper-1]\n", "", 1)
	ts, m, a := startT12(t, yaml, hooks{})
	e := &t11restEnv{testServer: ts, srv: srv, m: m, a: a}
	host := t27Join(t, e.m, "events-room", nil)
	chat := func(extra string, hdr ...string) int {
		resp, _ := e.do(http.MethodPost, "/api/v1/ai/chat/completions", `{"messages":[{"role":"user","content":"`+t11restPrompt+`"}]`+extra+`}`, append(t11restBearer(host.token), hdr...)...)
		return resp.StatusCode
	}

	// upstream: a 500 of the provider (retried by the client, counted once)
	e.srv.Script(aitest.Chat, aitest.Status(500, ""))
	if code := chat(`,"aedes":{"provider":"fake"}`); code < 500 {
		t.Fatalf("chat on a failing upstream: %d", code)
	}
	// models cache: the first listing fetches (miss), the second is served from the cache (hit)
	for i := 0; i < 2; i++ {
		if resp, body := e.get("/api/v1/ai/providers/fake/models", t11restBearer(host.token)...); resp.StatusCode != http.StatusOK {
			t.Fatalf("models %d: %d %s", i, resp.StatusCode, body)
		}
	}
	// SSRF: a BYOK address with credentials in it
	if code := chat("", ai.HeaderBYOKBaseURL, "https://user@api.example/v1"); code != http.StatusBadRequest {
		t.Fatalf("BYOK with userinfo: %d", code)
	}

	body := t14Scrape(t, e.testServer)
	for series, want := range map[string]string{
		`aedes_ai_upstream_errors_total{class="5xx",provider="fake"}`: "1",
		`aedes_ai_models_cache_total{result="miss"}`:                  "1",
		`aedes_ai_models_cache_total{result="hit"}`:                   "1",
		`aedes_ai_ssrf_blocked_total{reason="userinfo"}`:              "1",
	} {
		if got := t14Value(body, series); got != want {
			t.Errorf("%s = %q, want %s", series, got, want)
		}
	}
	if strings.Contains(body, "api.example") || strings.Contains(body, "events-room") {
		t.Error("/metrics carries what the client chose")
	}
}
