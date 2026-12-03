package ai

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/ai/aitest"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// P3-T14, [03] 7.4: the security regression gate of the AI gateway, run by hand before every release tag
// (docs/release-checklist.md: go test -run 'Test(Redaction|SSRF)' ./...). A canary key `sk-aedes-CANARY-<random>` (one for
// a server provider, one for a BYOK request, one for an operator header, one for the token in a URL; random at
// every run) goes through every path that handles a key, and it must be nowhere in what comes out: the errors at
// every level of their wrapping and in every formatting verb, the log (every level, Debug included, through a
// handler that does NOT redact, so a leak is the code's, not something a handler hides), the frames and events that
// reach a client, the metrics, the Status of a reload, the panic of a component and the formatting of the
// configuration and of the credentials. The upstream is hostile: it answers 401 and echoes the key in the body and
// in the headers, redirects to an address that carries the key, drops the stream after echoing it in band.
//
// The REST and WebSocket transports of the same flows are in internal/api and cmd/server (TestRedactionREST*,
// TestRedactionWiring*): the same release command runs those too. The family of SSRF tests is ssrf_test.go.
//
// Mutations proven (see the report): dropping the secret replacement of SanitizeUpstreamText, formatting a
// *url.Error into the error of the client, logging the model of a custom endpoint, forgetting to delete the BYOK
// headers, putting a key in a metric label: each turns a test of this family red.

// t14aiCanaries are the values that must never come out.
type t14aiCanaries struct {
	server     string // api_key of a server provider
	byok       string // key of a BYOK request (sent in X-Aedes-BYOK-Key)
	header     string // value of an operator header of a server provider (extra_headers)
	byokHeader string // value of an operator header of every BYOK request (byok.default_headers)
	urlToken   string // a token in the path of an upstream URL
	model      string // the model of a custom endpoint (the caller's own, never logged)
}

func t14aiNewCanaries(t *testing.T) t14aiCanaries {
	t.Helper()
	r := func() string {
		b := make([]byte, 8)
		if _, err := rand.Read(b); err != nil {
			t.Fatal(err)
		}
		return hex.EncodeToString(b)
	}
	return t14aiCanaries{
		server:     "sk-aedes-CANARY-" + r(),
		byok:       "sk-aedes-CANARY-" + r(),
		header:     "hdrcanary" + r(), // not key-shaped: only the literal replacement can remove it
		byokHeader: "byokhdrcanary" + r(),
		urlToken:   "urltokencanary" + r(),
		model:      "model-canary-" + r(),
	}
}

func (c t14aiCanaries) all() []string {
	return []string{c.server, c.byok, c.header, c.byokHeader, c.urlToken, c.model}
}

// variants are the forms in which a value may travel: as it is, escaped for a URL, base64 (basic auth, multipart),
// and its random part alone.
func t14aiVariants(s string) []string {
	out := []string{s, url.QueryEscape(s), url.PathEscape(s), base64.StdEncoding.EncodeToString([]byte(s)), base64.RawURLEncoding.EncodeToString([]byte(s))}
	if i := strings.LastIndexAny(s, "-y"); i >= 0 && len(s)-i > 8 {
		out = append(out, s[i+1:])
	}
	return out
}

// assertClean fails when any canary shows up in text, in any variant.
func (c t14aiCanaries) assertClean(t *testing.T, what, text string) {
	t.Helper()
	c.assertAmong(t, what, text, c.all())
}

// assertSecrets is assertClean without the model: what a client is answered may carry the model it named itself.
func (c t14aiCanaries) assertSecrets(t *testing.T, what, text string) {
	t.Helper()
	c.assertAmong(t, what, text, c.all()[:5])
}

func (c t14aiCanaries) assertAmong(t *testing.T, what, text string, cans []string) {
	t.Helper()
	for _, can := range cans {
		for _, v := range t14aiVariants(can) {
			if v != "" && strings.Contains(text, v) {
				t.Errorf("%s leaks %q:\n%s", what, v, text)
				return
			}
		}
	}
}

// errTexts renders an error at every level of its wrapping and with every verb: the message, the Go syntax and the
// fields of the struct (a *url.Error prints its URL there).
func t14aiErrTexts(err error) string {
	var sb strings.Builder
	var walk func(error, int)
	walk = func(e error, depth int) {
		if e == nil || depth > 16 {
			return
		}
		fmt.Fprintf(&sb, "[%d] %s | %v | %+v | %#v | %q\n", depth, e.Error(), e, e, e, e)
		if u := errors.Unwrap(e); u != nil {
			walk(u, depth+1)
		}
		if j, ok := e.(interface{ Unwrap() []error }); ok { //nolint:errorlint // walking the whole tree of the wrapping is the point
			for _, x := range j.Unwrap() {
				walk(x, depth+1)
			}
		}
	}
	walk(err, 0)
	if err == nil {
		return sb.String()
	}
	// what a client could be told about it, in every mapping of the package
	for _, m := range []any{MapError(err), MapChatError(err), MapTranslateError(err), MapSummarizeError(err), failureBody(err), startError(err), translateError(err), transcribeError(err)} {
		fmt.Fprintf(&sb, "%+v %#v\n", m, m)
		if b, jerr := json.Marshal(m); jerr == nil {
			sb.Write(b)
			sb.WriteByte('\n')
		}
	}
	var ue *UpstreamError
	if errors.As(err, &ue) {
		fmt.Fprintf(&sb, "upstream: status=%d code=%s message=%q reason=%s\n", ue.Status, ue.Code, ue.Message, ue.Reason)
	}
	return sb.String()
}

// ---- the environment ----

type t14aiEnv struct {
	can        t14aiCanaries
	srv        *aitest.Server
	logs       *t02aiLog
	logger     *slog.Logger
	cfg        *config.AIConfig
	reg        *Registry
	gw         *Gateway
	byok       *BYOK
	chat       *ChatService
	translate  *TranslateService
	summarize  *SummarizeService
	transcribe *TranscribeService
	baseURL    string // where the providers and the custom endpoint point
}

type t14aiOpts struct {
	baseURL  string // the upstream address; empty is the fake
	tokenURL bool   // the fake's address carries a token in its query (the providers' and the custom endpoint's)
	mut      []func(*config.AIConfig)
}

func t14aiRandomHex(t *testing.T, n int) string {
	t.Helper()
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		t.Fatal(err)
	}
	return hex.EncodeToString(b)
}

func t14aiPort(t *testing.T, raw string) int {
	t.Helper()
	u, err := url.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	var p int
	if _, err := fmt.Sscanf(u.Port(), "%d", &p); err != nil {
		t.Fatal(err)
	}
	return p
}

// t14aiDeadURL is an address nothing listens on, carrying the canary token in its path and a key in its query.
func t14aiDeadURL(t *testing.T, can t14aiCanaries) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	_ = ln.Close()
	return "http://" + addr + "/v1/" + can.urlToken + "?api_key=" + url.QueryEscape(can.server)
}

func t14aiNew(t *testing.T, can t14aiCanaries, o t14aiOpts) *t14aiEnv {
	t.Helper()
	srv := aitest.New(t, aitest.WithReply("A reply."), aitest.WithModels("up-1"), aitest.WithTranscript("Hello there everybody."))
	base := srv.URL
	if o.baseURL != "" {
		base = o.baseURL
	}
	if o.tokenURL {
		base += "?token=" + can.urlToken
	}
	cfg := t07aiConfig(base)
	cfg.Capabilities.Summarize = config.SummarizeCapability{CapabilityBase: config.CapabilityBase{Enabled: true, Provider: "cloud"},
		MaxInputChars: 100000, MaxChunks: 4, MaxTokens: 600, RatePer10Minutes: 50}
	cfg.Capabilities.Translate.MaxChars, cfg.Capabilities.Translate.MaxTokens, cfg.Capabilities.Translate.RatePerMinute = 1000, 1000, 600
	cfg.Capabilities.Transcribe.RatePerMinute = 600
	cfg.Providers[1] = config.ProviderConfig{ID: "cloud", Name: "Cloud", BaseURL: base, APIKey: config.Secret(can.server), DefaultModel: "c1", AllowAnyModel: true,
		ExtraHeaders: map[string]config.Secret{"X-Org-Token": config.Secret(can.header)},
		Capabilities: []string{"chat", "translate", "summarize", "transcribe", "models"}}
	cfg.BYOK = config.BYOKConfig{Enabled: new(true), AllowHTTP: true, DenyPrivateNetworks: new(false), AllowedPorts: []int{t14aiPort(t, srv.URL)},
		DefaultHeaders: config.HeaderValues{"X-Byok-Org": can.byokHeader}}
	for _, m := range o.mut {
		m(cfg)
	}
	logs := &t02aiLog{}
	logger := slog.New(slog.NewJSONHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug})) // does NOT redact
	reg := NewRegistry(WithLogger(logger), WithRetryClock(newT02aiClock(), func() float64 { return 0 }))
	if err := reg.Reload(*cfg); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(reg.Close)
	lim := NewRateLimiter(RateSettingsFromConfig(cfg))
	byok := NewBYOK(func() config.BYOKConfig { return cfg.BYOK }, WithBYOKLogger(logger), WithBYOKRetryClock(newT02aiClock(), func() float64 { return 0 }))
	t.Cleanup(byok.Close)
	cfgFn := func() *config.AIConfig { return cfg }
	e := &t14aiEnv{can: can, srv: srv, logs: logs, logger: logger, cfg: cfg, reg: reg, gw: NewGateway(reg), byok: byok, baseURL: base}
	var err error
	if e.chat, err = NewChatService(ChatServiceConfig{Registry: reg, Limiter: lim, BYOK: byok, Config: cfgFn, Logger: logger}); err != nil {
		t.Fatal(err)
	}
	if e.translate, err = NewTranslateService(TranslateServiceConfig{Registry: reg, Limiter: lim, BYOK: byok, Config: cfgFn, Logger: logger}); err != nil {
		t.Fatal(err)
	}
	if e.summarize, err = NewSummarizeService(SummarizeServiceConfig{Registry: reg, Limiter: lim, BYOK: byok, Config: cfgFn, Logger: logger}); err != nil {
		t.Fatal(err)
	}
	e.transcribe = NewTranscribeService(e.gw, func() config.TranscribeCapability { return cfg.Capabilities.Transcribe })
	return e
}

// ctx is the context of a request: a server provider's, or a BYOK one that carries the canary key.
func (e *t14aiEnv) ctx(t *testing.T, byok bool) context.Context {
	t.Helper()
	ctx := context.Background()
	if !byok {
		return ctx
	}
	u, err := url.Parse(e.baseURL)
	if err != nil {
		t.Fatal(err)
	}
	return ContextWithBYOK(ctx, &BYOKCredentials{BaseURL: u, Key: config.Secret(e.can.byok)})
}

// op is one thing a client can ask for. It returns the error and whatever else came out of it (a body, frames).
type t14aiOp struct {
	name string
	run  func(t *testing.T, e *t14aiEnv, byok bool) (out string, err error)
}

func t14aiChatInput(e *t14aiEnv, byok bool) ChatInput {
	in := ChatInput{ProviderID: "cloud", Messages: []Message{{Role: "user", Content: "What is the plan?"}}, IP: "192.0.2.1", RoomID: "room1", PeerID: "peer1"}
	if byok {
		in.ProviderID, in.Model = "", e.can.model
	}
	return in
}

var t14aiOps = []t14aiOp{
	{"chat open", func(t *testing.T, e *t14aiEnv, byok bool) (string, error) {
		ctx := e.ctx(t, byok)
		run, err := e.chat.Start(ctx, t14aiChatInput(e, byok))
		if err != nil {
			return "", err
		}
		defer run.Close()
		return "", run.Open(ctx)
	}},
	{"chat relay", func(t *testing.T, e *t14aiEnv, byok bool) (string, error) {
		ctx := e.ctx(t, byok)
		run, err := e.chat.Start(ctx, t14aiChatInput(e, byok))
		if err != nil {
			return "", err
		}
		defer run.Close()
		if err := run.Open(ctx); err != nil {
			return "", err
		}
		rec := httptest.NewRecorder()
		_, err = run.Relay(ctx, rec, RelayOptions{RequestID: "req-1"})
		return rec.Header().Get("Content-Type") + fmt.Sprint(rec.Header()) + rec.Body.String(), err
	}},
	{"chat drain", func(t *testing.T, e *t14aiEnv, byok bool) (string, error) {
		ctx := e.ctx(t, byok)
		run, err := e.chat.Start(ctx, t14aiChatInput(e, byok))
		if err != nil {
			return "", err
		}
		defer run.Close()
		if err := run.Open(ctx); err != nil {
			return "", err
		}
		var emitted []string
		res, err := run.Drain(ctx, func(s string) error { emitted = append(emitted, s); return nil })
		return strings.Join(emitted, "|") + "|" + res.Text + "|" + fmt.Sprintf("%+v", res), err
	}},
	{"translate", func(t *testing.T, e *t14aiEnv, byok bool) (string, error) {
		in := TranslateInput{Text: "Good morning", TargetLanguage: "it", IP: "192.0.2.1", RoomID: "room1", PeerID: "peer1"}
		if byok {
			in.Model = e.can.model
		}
		res, err := e.translate.Translate(e.ctx(t, byok), in)
		return fmt.Sprintf("%+v", res), err
	}},
	{"summarize", func(t *testing.T, e *t14aiEnv, byok bool) (string, error) {
		ctx := e.ctx(t, byok)
		in := t10aiIn()
		in.ProviderID = "cloud"
		if byok {
			in.ProviderID, in.Model = "", e.can.model
		}
		run, err := e.summarize.Start(ctx, in)
		if err != nil {
			return "", err
		}
		defer run.Close()
		var got []string
		res, err := run.Run(ctx, func(s string) error { got = append(got, s); return nil })
		return strings.Join(got, "") + fmt.Sprintf("%+v", res), err
	}},
	{"transcribe", func(t *testing.T, e *t14aiEnv, byok bool) (string, error) {
		in := TranscribeInput{Base64: t09aiB64(t09aiAudio["audio/wav"]), MIMEType: "audio/wav", DurationMs: 1000, Meta: RequestMeta{RoomID: "room1", PeerID: "peer1"}}
		if !byok {
			res, err := e.transcribe.Transcribe(e.ctx(t, false), in)
			return fmt.Sprintf("%+v", res), err
		}
		creds, _ := BYOKFromContext(e.ctx(t, true))
		c, err := e.byok.NewClient(creds)
		if err != nil {
			t.Fatal(err)
		}
		defer c.Close()
		in.Model = e.can.model
		res, err := e.transcribe.TranscribeBYOK(e.ctx(t, true), c, in)
		return fmt.Sprintf("%+v", res), err
	}},
	{"models", func(t *testing.T, e *t14aiEnv, byok bool) (string, error) {
		if !byok {
			list, err := e.gw.ModelList(e.ctx(t, false), "cloud")
			return fmt.Sprintf("%+v", list), err
		}
		creds, _ := BYOKFromContext(e.ctx(t, true))
		c, err := e.byok.NewClient(creds)
		if err != nil {
			t.Fatal(err)
		}
		defer c.Close()
		ms, err := c.Models(e.ctx(t, true))
		return fmt.Sprintf("%+v", ms), err
	}},
}

// echo401 is an upstream that rejects the credentials and repeats them everywhere it can.
func t14aiEcho401(can t14aiCanaries, key string) aitest.Step {
	hdr := can.header
	if key == can.byok {
		hdr = can.byokHeader
	}
	body := fmt.Sprintf(`{"error":{"message":"Incorrect API key provided: %s. Org %s.","type":"invalid_request_error","code":"invalid_api_key","param":"%s"}}`,
		key, hdr, key)
	return aitest.Step{Status: 401, Body: body, Header: map[string]string{
		"X-Echo-Key":       key,
		"X-Echo-Org":       hdr,
		"WWW-Authenticate": `Bearer realm="` + key + `", error="invalid_token"`,
		"Set-Cookie":       "session=" + key,
		"Location":         "https://example.invalid/?key=" + key,
	}}
}

// scenarios are the hostile upstreams. script installs the answer for the key the request carries.
type t14aiScenario struct {
	name   string
	script func(e *t14aiEnv, byok bool)
	// dead points the providers and the custom endpoint at an address with nobody there.
	dead bool
	// sent is whether a request must have reached the fake (not for a dead address).
	sent bool
	// tokenURL puts a token in the query of the address of the providers and of the custom endpoint.
	tokenURL bool
}

func t14aiScenarios() []t14aiScenario {
	allEndpoints := func(e *t14aiEnv, st aitest.Step) {
		e.srv.Script(aitest.Chat, st)
		e.srv.Script(aitest.Models, st)
		e.srv.Script(aitest.Transcribe, st)
	}
	inBand := func(e *t14aiEnv, key, hdr string, cut bool) aitest.Step {
		evs := aitest.DeltaEvents("partial answer")[:1]
		evs = append(evs, aitest.Event{Data: aitest.DataJSON(map[string]any{"error": map[string]any{
			"message": "Incorrect API key provided: " + key + " (org " + hdr + ")", "code": "invalid_api_key"}})})
		return aitest.Step{Events: evs, OmitDone: true, Cut: cut}
	}
	key := func(byok bool, e *t14aiEnv) string {
		if byok {
			return e.can.byok
		}
		return e.can.server
	}
	hdr := func(byok bool, e *t14aiEnv) string { // the operator header that the client of that mode holds
		if byok {
			return e.can.byokHeader
		}
		return e.can.header
	}
	return []t14aiScenario{
		{name: "upstream 401 echoes the key in the body and in the headers", sent: true, script: func(e *t14aiEnv, byok bool) {
			allEndpoints(e, t14aiEcho401(e.can, key(byok, e)))
		}},
		{name: "upstream 500 with an HTML page that quotes the key", sent: true, script: func(e *t14aiEnv, byok bool) {
			allEndpoints(e, aitest.Status(500, "<html><body><h1>Error</h1><p>key="+key(byok, e)+"</p><b>Au</b>"+hdr(byok, e)+"</body></html>"))
		}},
		{name: "network error whose URL carries the key in its path and query", dead: true, script: func(*t14aiEnv, bool) {}},
		{name: "redirect to an address that carries the key", sent: true, script: func(e *t14aiEnv, byok bool) {
			allEndpoints(e, aitest.Redirect(302, "http://127.0.0.1:1/exfil?key="+url.QueryEscape(key(byok, e))+"&org="+hdr(byok, e)))
		}},
		{name: "stream cut after an in-band error that echoes the key", sent: true, script: func(e *t14aiEnv, byok bool) {
			e.srv.Script(aitest.Chat, inBand(e, key(byok, e), hdr(byok, e), true))
		}},
		{name: "stream with an in-band error and no end", sent: true, script: func(e *t14aiEnv, byok bool) {
			e.srv.Script(aitest.Chat, inBand(e, key(byok, e), hdr(byok, e), false))
		}},
		{name: "stream interrupted in the middle of a frame", sent: true, script: func(e *t14aiEnv, byok bool) {
			e.srv.Script(aitest.Chat, aitest.Step{Events: []aitest.Event{
				{Raw: "data: {\"choices\":[{\"delta\":{\"content\":\"abc\"}}]}\n\n"},
				{Raw: "data: {\"error\":{\"message\":\"" + key(byok, e) + "\""},
			}, OmitDone: true, Cut: true})
		}},
		{name: "404 that echoes the address it was called on, token included", sent: true, tokenURL: true, script: func(e *t14aiEnv, byok bool) {
			allEndpoints(e, aitest.Status(404, `{"error":"no route for POST /v1/chat/completions?token=`+e.can.urlToken+` on host 127.0.0.1"}`))
		}},
		{name: "malformed JSON that quotes the key", sent: true, script: func(e *t14aiEnv, byok bool) {
			allEndpoints(e, aitest.Step{Status: 200, Body: `{"choices":[{"message":{"content":"` + key(byok, e) + `"` + hdr(byok, e)})
		}},
	}
}

func TestRedactionHostileUpstreamNeverLeaksAKey(t *testing.T) {
	for _, sc := range t14aiScenarios() {
		for _, mode := range []struct {
			name string
			byok bool
		}{{"server provider", false}, {"custom endpoint (BYOK)", true}} {
			t.Run(sc.name+"/"+mode.name, func(t *testing.T) {
				can := t14aiNewCanaries(t)
				o := t14aiOpts{tokenURL: sc.tokenURL}
				if sc.dead {
					o.baseURL = t14aiDeadURL(t, can)
				}
				e := t14aiNew(t, can, o)
				sc.script(e, mode.byok)
				for _, op := range t14aiOps {
					out, err := op.run(t, e, mode.byok)
					can.assertClean(t, op.name+": the errors", t14aiErrTexts(err))
					can.assertSecrets(t, op.name+": what reached the client", out)
				}
				if sc.sent { // the scenario is not vacuous: the key did go upstream, as the bearer of the request
					want := can.server
					if mode.byok {
						want = can.byok
					}
					var sent bool
					for _, r := range e.srv.Requests(aitest.Chat, aitest.Models, aitest.Transcribe) {
						if strings.Contains(r.Header.Get("Authorization"), want) {
							sent = true
						}
					}
					if !sent {
						t.Fatal("no request carried the key upstream: the scenario proves nothing")
					}
				}
				can.assertClean(t, "the log (Debug included, not redacted by the handler)", e.logs.String())
				if e.logs.String() == "" {
					t.Fatal("nothing was logged: the check of the log proves nothing")
				}
			})
		}
	}
}

// A provider that errors in a way that depends on the operator's header (the value of an extra header is a secret
// too): the header goes upstream and never comes back.
func TestRedactionOperatorHeadersGoUpstreamAndNeverBack(t *testing.T) {
	can := t14aiNewCanaries(t)
	e := t14aiNew(t, can, t14aiOpts{})
	for _, byok := range []bool{false, true} {
		key := can.server
		if byok {
			key = can.byok
		}
		e.srv.Script(aitest.Chat, t14aiEcho401(can, key)) // the upstream echoes what the client of that mode holds
		for _, op := range t14aiOps[:1] {
			out, err := op.run(t, e, byok)
			can.assertClean(t, "errors", t14aiErrTexts(err))
			can.assertClean(t, "output", out)
		}
	}
	var org, byokOrg bool
	for _, r := range e.srv.Requests(aitest.Chat) {
		org = org || r.Header.Get("X-Org-Token") == can.header
		byokOrg = byokOrg || r.Header.Get("X-Byok-Org") == can.byokHeader
	}
	if !org || !byokOrg {
		t.Fatalf("the operator headers were not sent (server %v, byok %v): the test proves nothing", org, byokOrg)
	}
	can.assertClean(t, "log", e.logs.String())
}

// The model of a custom endpoint is the caller's own: it is not in the log of any capability, at any level, and the
// provider of those lines is "byok" (a server provider's model is logged, so the gate is not blind to the others).
func TestRedactionCustomEndpointModelIsNeverLogged(t *testing.T) {
	can := t14aiNewCanaries(t)
	e := t14aiNew(t, can, t14aiOpts{})
	e.srv.Script(aitest.Chat, aitest.Stream("A ", "fine ", "answer."))
	for _, op := range t14aiOps {
		if op.name == "chat open" || op.name == "models" {
			continue
		}
		if _, err := op.run(t, e, true); err != nil && op.name != "summarize" { // a summary needs its own document: the log line is what matters
			t.Logf("%s: %v", op.name, err)
		}
	}
	if strings.Contains(e.logs.String(), can.model) {
		t.Fatalf("the model of a custom endpoint is in the log:\n%s", e.logs.String())
	}
	if !strings.Contains(e.logs.String(), `"provider":"byok"`) {
		t.Fatalf("the log lines of a custom endpoint do not say byok:\n%s", e.logs.String())
	}
	// a server provider's model IS logged (the lines exist and the check above could fail)
	e2 := t14aiNew(t, can, t14aiOpts{})
	e2.srv.Script(aitest.Chat, aitest.Stream("ok"))
	_, _ = t14aiOps[2].run(t, e2, false)
	if !strings.Contains(e2.logs.String(), `"model":"c1"`) {
		t.Fatalf("a server provider's model is not logged: the test cannot see a leak:\n%s", e2.logs.String())
	}
}

// ---- the stream paths through the WebSocket runner ----

func TestRedactionBroadcastEventsAndPanic(t *testing.T) {
	can := t14aiNewCanaries(t)
	e := t14aiNew(t, can, t14aiOpts{})
	logger, logs := t02aiLogger()
	rr, err := NewRoomRunner(RoomRunnerConfig{Chat: e.chat, Config: func() *config.AIConfig { return e.cfg }, Logger: logger})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(rr.Close)
	req := t12aiReq("req-red")
	req.ProviderID, req.Model = "cloud", "c1"

	e.srv.Script(aitest.Chat, t14aiEcho401(can, can.server))
	sink := newT12aiSink()
	if _, err := rr.Start(context.Background(), req, sink.emit); err != nil {
		t.Fatal(err)
	}
	evs := sink.wait(t)
	b, _ := json.Marshal(evs)
	can.assertClean(t, "the events of a refused broadcast", string(b))

	// a stream that echoes the key in band
	e.srv.Script(aitest.Chat, aitest.Step{Events: []aitest.Event{{Data: aitest.DataJSON(map[string]any{"error": map[string]any{"message": "bad key " + can.server}})}}, OmitDone: true, Cut: true})
	sink = newT12aiSink()
	if _, err := rr.Start(context.Background(), req, sink.emit); err != nil {
		t.Fatal(err)
	}
	b, _ = json.Marshal(sink.wait(t))
	can.assertClean(t, "the events of an interrupted broadcast", string(b))

	// a sink that panics (a bug downstream of the runner): the recover logs the type of the panic, never its value,
	// and the room is told the run failed
	e.srv.Script(aitest.Chat, aitest.Stream("a ", "b"))
	psink := newT12aiSink()
	n := 0
	if _, err := rr.Start(context.Background(), req, func(ev room.AIEvent) {
		if ev.Delta != "" && n == 0 {
			n++
			panic("sink exploded with " + can.server + " and " + can.header)
		}
		psink.emit(ev)
	}); err != nil {
		t.Fatal(err)
	}
	b, _ = json.Marshal(psink.wait(t))
	can.assertClean(t, "the events after a panic", string(b))
	can.assertClean(t, "the log of the runner after a panic", logs.String())
	if !strings.Contains(logs.String(), "panicked") {
		t.Fatalf("the panic left no trace in the log: %s", logs.String())
	}
	can.assertClean(t, "the log of the services", e.logs.String())
}

// ---- the BYOK headers ----

func TestRedactionBYOKHeadersAreHeldAndDeletedBeforeAnyGate(t *testing.T) {
	can := t14aiNewCanaries(t)
	e := t14aiNew(t, can, t14aiOpts{})
	var seen http.Header
	var gotCreds *BYOKCredentials
	next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen = r.Header.Clone()
		gotCreds, _ = BYOKFromContext(r.Context())
		w.WriteHeader(http.StatusNoContent)
	})
	refuse := func(w http.ResponseWriter, r *http.Request, err error) {
		seen = r.Header.Clone()
		w.WriteHeader(http.StatusBadRequest)
		_, _ = fmt.Fprintf(w, "%v | %+v | %s", err, err, t14aiErrTexts(err))
	}
	sendWith := func(b *BYOK, base string, key string, gate bool) (*httptest.ResponseRecorder, http.Header) {
		var original http.Header
		// a gate between Hold and Middleware, as RoomSession and ai.disabled are in the router
		gateH := func(h http.Handler) http.Handler {
			return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				original = r.Header.Clone() // what the gates see
				if gate {
					w.WriteHeader(http.StatusUnauthorized)
					return
				}
				h.ServeHTTP(w, r)
			})
		}
		h := b.Hold(gateH(b.Middleware(refuse)(next)))
		r := httptest.NewRequest(http.MethodPost, "/api/v1/ai/chat/completions", nil)
		r.Header.Set(HeaderBYOKBaseURL, base)
		r.Header.Set(HeaderBYOKKey, key)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, r)
		if r.Header.Get(HeaderBYOKKey) != "" || r.Header.Get(HeaderBYOKBaseURL) != "" { // the original request, mutated in place
			t.Errorf("the headers are still on the request after the chain ran: %v", r.Header)
		}
		return rec, original
	}

	send := func(base, key string, gate bool) (*httptest.ResponseRecorder, http.Header) {
		return sendWith(e.byok, base, key, gate)
	}
	t.Run("a request that a gate refuses has no BYOK header on it", func(t *testing.T) {
		rec, atGate := send(e.srv.URL+"/v1/"+can.urlToken, can.byok, true)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("status = %d", rec.Code)
		}
		if atGate.Get(HeaderBYOKKey) != "" || atGate.Get(HeaderBYOKBaseURL) != "" {
			t.Fatalf("the gate saw the BYOK headers: %v", atGate)
		}
	})
	t.Run("a request that passes carries the credentials in its context, not in a header", func(t *testing.T) {
		rec, atGate := send(e.srv.URL+"/v1/"+can.urlToken, can.byok, false)
		if rec.Code != http.StatusNoContent || gotCreds == nil || !gotCreds.Key.Equal(can.byok) {
			t.Fatalf("status %d creds %v", rec.Code, gotCreds)
		}
		if atGate.Get(HeaderBYOKKey) != "" || seen.Get(HeaderBYOKKey) != "" || seen.Get(HeaderBYOKBaseURL) != "" {
			t.Fatalf("headers at the gate %v, at the handler %v", atGate, seen)
		}
		can.assertClean(t, "the formatting of the credentials", fmt.Sprintf("%v|%+v|%#v|%s|%q", gotCreds, gotCreds, gotCreds, gotCreds, gotCreds))
		b, _ := json.Marshal(gotCreds)
		can.assertClean(t, "the JSON of the credentials", string(b))
		e.logger.Info("credentials", "creds", gotCreds, "group", slog.GroupValue(slog.Any("c", gotCreds)))
		can.assertClean(t, "a log line with the credentials", e.logs.String())
	})
	t.Run("a refusal of the address says its reason and nothing of the address or the key", func(t *testing.T) {
		strict := NewBYOK(func() config.BYOKConfig { return config.BYOKConfig{Enabled: new(true), AllowHTTP: true} }) // private networks denied
		defer strict.Close()
		rec, _ := sendWith(strict, "http://169.254.169.254/latest/meta-data/"+can.urlToken, can.byok, false)
		if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "byok") {
			t.Fatalf("status %d body %s", rec.Code, rec.Body.String())
		}
		can.assertClean(t, "the answer to a refused address", rec.Body.String())
		can.assertClean(t, "the headers that the refusal saw", fmt.Sprint(seen))
	})
	t.Run("a malformed key is refused without being repeated", func(t *testing.T) {
		rec, _ := send(e.srv.URL, "bad key\x7f "+can.byok, false)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("status %d", rec.Code)
		}
		can.assertClean(t, "the answer to a malformed key", rec.Body.String())
	})
	t.Run("BYOK off: the request is refused and still carries no header", func(t *testing.T) {
		off := NewBYOK(func() config.BYOKConfig { return config.BYOKConfig{Enabled: new(false)} })
		defer off.Close()
		r := httptest.NewRequest(http.MethodPost, "/x", nil)
		r.Header.Set(HeaderBYOKBaseURL, "https://api.example.com/v1")
		r.Header.Set(HeaderBYOKKey, can.byok)
		rec := httptest.NewRecorder()
		off.Hold(off.Middleware(refuse)(next)).ServeHTTP(rec, r)
		if rec.Code != http.StatusBadRequest || r.Header.Get(HeaderBYOKKey) != "" {
			t.Fatalf("status %d headers %v", rec.Code, r.Header)
		}
		can.assertClean(t, "the answer when BYOK is off", rec.Body.String()+fmt.Sprint(seen))
	})
}

// Hold followed by a Middleware is the same as the Middleware alone, for what the handler gets.
func TestRedactionHoldIsTransparentToTheHandler(t *testing.T) {
	cfg := t05aiEnabled()
	cfg.DenyPrivateNetworks = new(false)
	cfg.AllowedPorts = []int{9}
	b := NewBYOK(func() config.BYOKConfig { return cfg })
	defer b.Close()
	next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, ok := BYOKFromContext(r.Context())
		if !ok || c.BaseURL.String() != "http://127.0.0.1:9/v1" || !c.Key.Equal("sk-test-123456") {
			w.WriteHeader(http.StatusTeapot)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	deny := func(w http.ResponseWriter, _ *http.Request, _ error) { w.WriteHeader(http.StatusBadRequest) }
	status := func(h http.Handler) int {
		r := httptest.NewRequest(http.MethodGet, "/x", nil)
		r.Header.Set(HeaderBYOKBaseURL, "http://127.0.0.1:9/v1")
		r.Header.Set(HeaderBYOKKey, "sk-test-123456")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, r)
		return rec.Code
	}
	plain, held := status(b.Middleware(deny)(next)), status(b.Hold(b.Middleware(deny)(next)))
	if plain != http.StatusNoContent || held != plain {
		t.Fatalf("Middleware alone %d, with Hold %d", plain, held)
	}
}

// ---- the configuration and its snapshots ----

func TestRedactionConfigAndSnapshotsNeverShowAKey(t *testing.T) {
	can := t14aiNewCanaries(t)
	e := t14aiNew(t, can, t14aiOpts{})
	cfg := e.cfg
	renders := map[string]any{
		"AIConfig": *cfg, "*AIConfig": cfg, "ProviderConfig": cfg.Providers[1], "BYOKConfig": cfg.BYOK, "DefaultHeaders": cfg.BYOK.DefaultHeaders,
		"ClientConfig": ClientConfig{ID: "p", BaseURL: e.baseURL, APIKey: config.Secret(can.server), ExtraHeaders: map[string]config.Secret{"X": config.Secret(can.header)}},
		"Providers":    cfg.Providers,
	}
	for name, v := range renders {
		text := fmt.Sprintf("%v|%+v|%#v|%s|%q", v, v, v, v, v)
		if b, err := json.Marshal(v); err == nil {
			text += "|" + string(b)
		}
		can.assertClean(t, "the formatting of "+name, text)
		var sb bytes.Buffer
		lg := slog.New(slog.NewJSONHandler(&sb, nil))
		lg.Info("x", "v", v, slog.Any("any", v), slog.Group("g", slog.Any("v", v)))
		can.assertClean(t, "the log value of "+name, sb.String())
	}
	if text := fmt.Sprintf("%+v", cfg.BYOK); !strings.Contains(text, "X-Byok-Org") {
		t.Errorf("the names of the operator headers are not shown (an operator needs them): %s", text)
	}
	for _, v := range []any{e.reg.Public(), e.reg.PublicConfig(), e.gw.Public()} {
		b, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		can.assertClean(t, "the public view of the providers", string(b)+fmt.Sprintf("%+v", v))
	}
}

// The Status of a reload keeps the error of a failed one: it must not echo the lines of the file that held the keys.
func TestRedactionReloadStatusNeverShowsAKey(t *testing.T) {
	can := t14aiNewCanaries(t)
	dir := t.TempDir()
	path := filepath.Join(dir, "config.yaml")
	write := func(body string) {
		if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	good := fmt.Sprintf(`server:
  listen: ":3000"
ai:
  enabled: true
  default_provider: a
  byok:
    default_headers: {X-Org: %s}
  providers:
    - id: a
      base_url: "http://127.0.0.1:11434/v1?token=%s&key=%s"
      api_key: %s
      default_model: m1
      extra_headers: {X-Org-Token: %s}
`, can.byokHeader, can.urlToken, can.server, can.server, can.header)
	write(good)
	live, _, err := config.NewLive(path, []string{"AEDES_AUTH_SECRET=" + t14aiRandomHex(t, 32)}, config.Flags{})
	if err != nil {
		t.Fatal(err)
	}
	for name, body := range map[string]string{
		"duplicate provider carrying the key":  good + fmt.Sprintf("    - id: a\n      base_url: \"https://b.example.com/v1/%s\"\n      api_key: %s\n      default_model: n\n", can.urlToken, can.server),
		"unknown key next to the key":          strings.Replace(good, "default_model: m1", "default_model: m1\n      nonsense: "+can.server, 1),
		"unterminated quote on the key line":   strings.Replace(good, "api_key: "+can.server, "api_key: \""+can.server, 1),
		"key in a place that wants a mapping":  strings.Replace(good, "extra_headers: {X-Org-Token: "+can.header+"}", "extra_headers: ["+can.header+"]", 1),
		"header value with a line break":       strings.Replace(good, "{X-Org: "+can.byokHeader+"}", "{X-Org: \"a\\r\\n"+can.byokHeader+"\"}", 1),
		"default provider that does not exist": strings.Replace(good, "default_provider: a", "default_provider: "+can.server, 1),
	} {
		write(body)
		_, rerr := live.Reload(context.Background())
		if rerr == nil {
			t.Fatalf("%s: the broken file was accepted", name)
		}
		st := live.Status()
		can.assertClean(t, name+": the error of Reload", t14aiErrTexts(rerr))
		can.assertClean(t, name+": the Status of the reload", fmt.Sprintf("%v|%+v|%#v|%v", st, st, st, st.Err)+t14aiErrTexts(st.Err))
		can.assertClean(t, name+": the snapshot being served", fmt.Sprintf("%+v|%#v", live.Current(), live.Config().AI))
	}
	if st := live.Status(); st.OK || st.Failures == 0 {
		t.Fatalf("status = %+v: the failures were not counted, the check proves nothing", st)
	}
}

// ---- the metrics ----

// Nothing the caller chooses is a label, and no label or value carries a key: the five metrics and their labels are
// recorded by a fake that keeps every string it is given.
func TestRedactionMetricsCarryNoKeyAndNoCallerText(t *testing.T) {
	can := t14aiNewCanaries(t)
	e := t14aiNew(t, can, t14aiOpts{})
	m := newT14aiMetrics()
	rr, err := NewRoomRunner(RoomRunnerConfig{Chat: e.chat, Config: func() *config.AIConfig { return e.cfg }, Metrics: m})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(rr.Close)
	backend := NewRoomBackend(e.translate, e.transcribe, WithBackendMetrics(m, e.logger))
	ctx := context.Background()

	// the broadcast with every kind of caller text where a label could come from: provider, model, room, peer
	for i, req := range []room.AIRunRequest{
		func() room.AIRunRequest { r := t12aiReq("m1"); r.ProviderID, r.Model = "cloud", "c1"; return r }(),
		func() room.AIRunRequest { r := t12aiReq("m2"); r.ProviderID, r.Model = can.server, can.model; return r }(),
		func() room.AIRunRequest {
			r := t12aiReq("m3")
			r.ProviderID, r.RoomID, r.RequestedBy = "cloud", room.RoomID(can.server), room.PeerID(can.byok)
			r.Model = "c1"
			return r
		}(),
	} {
		e.srv.Script(aitest.Chat, aitest.Stream("x"))
		sink := newT12aiSink()
		if _, err := rr.Start(ctx, req, sink.emit); err == nil {
			sink.wait(t)
		} else if i == 0 {
			t.Fatal(err)
		}
	}
	e.srv.Script(aitest.Chat, t14aiEcho401(can, can.server))
	sink := newT12aiSink()
	req := t12aiReq("m4")
	req.ProviderID, req.Model = "cloud", "c1"
	if _, err := rr.Start(ctx, req, sink.emit); err != nil {
		t.Fatal(err)
	}
	sink.wait(t)
	_, _ = backend.Translate(ctx, can.server, can.byok, protocol.TranslateRequest{Text: "hello", TargetLanguage: "it"})
	_, _ = backend.Transcribe(ctx, can.server, can.byok, protocol.TranscribeRequest{Audio: "!!", MimeType: "audio/wav"})

	all := m.dump()
	if m.total() < 4 {
		t.Fatalf("only %d requests were counted: the check proves nothing\n%s", m.total(), all)
	}
	can.assertClean(t, "the labels and values of the metrics", all)
	for _, label := range m.series() {
		parts := strings.Split(label, "|")
		if p := parts[1]; p != "cloud" && p != ProviderOther && p != ProviderBYOK {
			t.Errorf("series %q has a provider label that is not a configured id, byok or other", label)
		}
	}
}

// ---- the Reveal() gate: that no other path of the AI code reads a key is the AST test in the module root
// (TestAIRevealGate); here is only the property that holds the key in place: the client sends it and nothing else.

func TestRedactionClientKeyLeavesOnlyAsTheBearerOfItsOwnRequest(t *testing.T) {
	can := t14aiNewCanaries(t)
	e := t14aiNew(t, can, t14aiOpts{})
	_, _ = t14aiOps[0].run(t, e, false)
	_, _ = t14aiOps[0].run(t, e, true)
	reqs := e.srv.Requests(aitest.Chat)
	if len(reqs) != 2 {
		t.Fatalf("%d upstream requests, want 2", len(reqs))
	}
	for i, r := range reqs {
		want := "Bearer " + can.server
		if i == 1 {
			want = "Bearer " + can.byok
		}
		if r.Header.Get("Authorization") != want {
			t.Errorf("request %d: Authorization = %q, want the key of that request", i, r.Header.Get("Authorization"))
		}
		body := string(r.Body)
		can.assertSecrets(t, fmt.Sprintf("the body of upstream request %d", i), body) // the model is sent on purpose
		for k, vs := range r.Header {
			if k == "Authorization" || k == "X-Org-Token" || k == "X-Byok-Org" {
				continue
			}
			can.assertClean(t, "the header "+k+" of an upstream request", strings.Join(vs, ","))
		}
	}
	// the BYOK request never carries the server's key and the server request never carries the user's
	if reqs[0].Header.Get("Authorization") == "Bearer "+can.byok || reqs[1].Header.Get("Authorization") == "Bearer "+can.server {
		t.Fatal("a request carried the key of the other one")
	}
	if reqs[1].Header.Get("X-Org-Token") != "" {
		t.Fatal("the operator header of a server provider went to a custom endpoint")
	}
}
