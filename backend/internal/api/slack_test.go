package api

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
	"github.com/E2BRAdvisory/aedes/backend/internal/webhook"
)

// Independent vector (Slack documentation, cross-checked with openssl).
const (
	t24Secret = "8f742231b10e8888abcd99yyyzzz85a5"
	t24TS     = "1531420618"
	t24Sig    = "v0=a2114d57b48eac39b9ad189dd8316235a7b4a8d21a10bd27519666489c69b503"
	t24Body   = "token=xyzz0WbapA4vBCDEFasx0q6G&team_id=T1DC2JH3J&team_domain=testteamnow&channel_id=G8PSS9T3V&channel_name=foobar&user_id=U2CERLKJA&user_name=roadrunner&command=%2Fwebhook-collect&text=&response_url=https%3A%2F%2Fhooks.slack.com%2Fcommands%2FT1DC2JH3J%2F397700885554%2F96rGlfmibIGlgcZRskXaIFfN&trigger_id=398738663015.47445629121.803a0bc887a14d10d2c447fce8b6703c"

	t24MMToken = "mm-token-0123456789abcdef"
	t24Root    = "root-secret-0123456789abcdef0123456789abcdef"
)

type t24Env struct {
	rt     *Router
	cfg    config.IntegrationsConfig
	now    time.Time
	logs   *bytes.Buffer
	grants *JoinGrants
	tokens *auth.ServiceTokens
	public string
	limit  int
}

func t24New(t *testing.T) *t24Env {
	t.Helper()
	e := &t24Env{now: time.Unix(1531420618, 0), logs: &bytes.Buffer{}, public: "https://aedes.example.org"}
	e.cfg = config.IntegrationsConfig{
		Slack:      config.SlackConfig{Enabled: true, SigningSecret: config.Secret(t24Secret)},
		Mattermost: config.MattermostConfig{Enabled: true, Token: config.Secret(t24MMToken), Secure: true, Commands: []string{"aedes"}},
	}
	lg := logging.New(config.LogConfig{Level: "debug", Format: "json"}, e.logs)
	kr, err := auth.NewKeyring(config.Secret(t24Root))
	if err != nil {
		t.Fatal(err)
	}
	e.tokens, err = auth.NewServiceTokens(kr, auth.WithServiceTokenClock(func() time.Time { return e.now }))
	if err != nil {
		t.Fatal(err)
	}
	e.grants = NewJoinGrants(func() time.Time { return e.now })
	e.rt = NewRouter(Options{Guard: NewGuard(config.APIConfig{Enabled: true}, lg)})
	io := IntegrationOptions{
		Config:    func() config.IntegrationsConfig { return e.cfg },
		PublicURL: func() string { return e.public },
		Now:       func() time.Time { return e.now },
		Logger:    lg,
		RateLimit: func(next http.Handler) http.Handler {
			return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { e.limit++; next.ServeHTTP(w, r) })
		},
	}
	RegisterSlack(e.rt, io)
	RegisterMattermost(e.rt, MattermostOptions{IntegrationOptions: io, Tokens: e.tokens, Grants: e.grants})
	return e
}

func (e *t24Env) do(r *http.Request) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	e.rt.Handler().ServeHTTP(w, r)
	return w
}

func t24Slack(body, ts, sig string) *http.Request {
	r := httptest.NewRequest(http.MethodPost, "/slack", strings.NewReader(body))
	r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	if ts != "" {
		r.Header.Set("X-Slack-Request-Timestamp", ts)
	}
	if sig != "" {
		r.Header.Set("X-Slack-Signature", sig)
	}
	return r
}

func TestSlackSlashCommand(t *testing.T) {
	e := t24New(t)
	w := e.do(t24Slack(t24Body, t24TS, t24Sig))
	if w.Code != 200 || !strings.HasPrefix(w.Header().Get("Content-Type"), "text/plain") {
		t.Fatalf("status %d ct %q body %q", w.Code, w.Header().Get("Content-Type"), w.Body.String())
	}
	if !strings.HasPrefix(w.Body.String(), "https://aedes.example.org/join/") || len(w.Body.String()) != len("https://aedes.example.org/join/")+36 {
		t.Fatalf("body = %q", w.Body.String())
	}
	if e.limit != 1 {
		t.Fatal("rate limit hook not applied")
	}
	// Host header must not influence the link.
	r := t24Slack(t24Body, t24TS, t24Sig)
	r.Host = "evil.example"
	if got := e.do(r).Body.String(); strings.Contains(got, "evil") {
		t.Fatalf("link built from Host: %q", got)
	}
}

func TestSlackRejections(t *testing.T) {
	tests := []struct {
		name   string
		mutate func(e *t24Env)
		req    func() *http.Request
		status int
		code   string
	}{
		{"no signature", nil, func() *http.Request { return t24Slack(t24Body, t24TS, "") }, 401, "slack.signature_invalid"},
		{"no timestamp", nil, func() *http.Request { return t24Slack(t24Body, "", t24Sig) }, 401, "slack.signature_invalid"},
		{"bad signature", nil, func() *http.Request { return t24Slack(t24Body, t24TS, "v0=00") }, 401, "slack.signature_invalid"},
		{"tampered body", nil, func() *http.Request { return t24Slack(t24Body+"&a=b", t24TS, t24Sig) }, 401, "slack.signature_invalid"},
		{"replay", func(e *t24Env) { e.now = e.now.Add(301 * time.Second) }, func() *http.Request { return t24Slack(t24Body, t24TS, t24Sig) }, 401, "slack.signature_invalid"},
		{"disabled", func(e *t24Env) { e.cfg.Slack.Enabled = false }, func() *http.Request { return t24Slack(t24Body, t24TS, t24Sig) }, 503, "feature.disabled"},
		{"enabled without secret", func(e *t24Env) { e.cfg.Slack.SigningSecret = "" }, func() *http.Request { return t24Slack(t24Body, t24TS, t24Sig) }, 503, "feature.disabled"},
		{"no public url", func(e *t24Env) { e.public = "" }, func() *http.Request { return t24Slack(t24Body, t24TS, t24Sig) }, 503, "server.unavailable"},
		{"oversized body", nil, func() *http.Request {
			return t24Slack(strings.Repeat("a", int(webhook.SlackMaxBodyBytes)+1), t24TS, t24Sig)
		}, 413, "api.payload_too_large"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			e := t24New(t)
			if tc.mutate != nil {
				tc.mutate(e)
			}
			w := e.do(tc.req())
			if w.Code != tc.status || !strings.Contains(w.Body.String(), `"`+tc.code+`"`) {
				t.Fatalf("status %d body %s, want %d %s", w.Code, w.Body.String(), tc.status, tc.code)
			}
			if strings.Contains(e.logs.String(), t24Sig) || strings.Contains(e.logs.String(), t24Secret) || strings.Contains(e.logs.String(), "roadrunner") {
				t.Fatalf("log leaks request data: %s", e.logs.String())
			}
		})
	}
}

func TestSlackValidSignatureMalformedForm(t *testing.T) {
	e := t24New(t)
	body := "text=hi" // no command
	sig := webhook.SlackSignature(config.Secret(t24Secret), t24TS, []byte(body))
	if w := e.do(t24Slack(body, t24TS, sig)); w.Code != 400 {
		t.Fatalf("status %d body %s", w.Code, w.Body.String())
	}
}
