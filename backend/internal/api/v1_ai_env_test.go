package api

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/ai"
	"github.com/E2BRAdvisory/aedes/backend/internal/ai/aitest"
	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// P3-T11: the REST endpoints /api/v1/ai/*. The fixture is the real router with the real services over the fake
// upstream of aitest; only the membership of the rooms is a table the test edits. Names carry the t11 prefix.

const (
	ai11Root    = "ai11-root-secret-0123456789abcdef0123456789abcd"
	ai11Room    = "alpha"
	ai11Peer    = "0193a1f2-7c1e-7b2a-9f00-1a2b3c4d5e6f"
	ai11Session = "0193a1f2-0000-7b2a-9f00-aaaaaaaaaaaa"
	// canaries: values that must never come out of the server, whatever path a request takes
	ai11ServerKey = "sk-ai11-SERVERKEY-canary-4f3a9c1d7e2b"
	ai11BYOKKey   = "sk-ai11-BYOKKEY-canary-8d21c07b5a96"
	ai11Prompt    = "ai11-prompt-canary-quarterly-numbers"
)

// ai11Members is the live membership the test edits while the server runs.
type ai11Members struct {
	mu      sync.Mutex
	members map[[2]string]LiveMember // room, peer
}

func (m *ai11Members) set(room, peer string, lm LiveMember) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.members == nil {
		m.members = map[[2]string]LiveMember{}
	}
	m.members[[2]string{room, peer}] = lm
}

func (m *ai11Members) IsMember(room, sid string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	for k, v := range m.members {
		if k[0] == room && v.Session == sid {
			return true
		}
	}
	return false
}

func (m *ai11Members) LiveMember(room, peer string) (LiveMember, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	lm, ok := m.members[[2]string{room, peer}]
	return lm, ok
}

// ai11Log collects log lines through a plain JSON handler: it does not redact, so a secret in it is a bug of the
// code under test, not something the handler hides.
type ai11Log struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (l *ai11Log) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.buf.Write(p)
}

func (l *ai11Log) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.buf.String()
}

// ai11BYOKConfig lets a custom endpoint be the fake of aitest: plain http on its port, on the loopback.
func ai11BYOKConfig(fakeURL string) config.BYOKConfig {
	u, err := url.Parse(fakeURL)
	if err != nil {
		panic(err)
	}
	port, err := strconv.Atoi(u.Port())
	if err != nil {
		panic(err)
	}
	return config.BYOKConfig{Enabled: new(true), AllowHTTP: true, DenyPrivateNetworks: new(false), AllowedPorts: []int{port}}
}

type ai11Opts struct {
	cfg       []func(*config.AIConfig)
	readLimit Middleware
	clientIP  func(*http.Request) (netip.Addr, bool)
	// pingTicker replaces the clock of the summary heartbeat (with a tiny interval, so that every tick pings).
	pingTicker func(time.Duration) (<-chan time.Time, func())
	// bodyDeadline and uploads set AIOptions.BodyDeadline and AIOptions.TranscribeMaxInFlight.
	bodyDeadline time.Duration
	uploads      int
	// P3-T14: the metrics sink, the ticks of the membership watcher of a running stream, and a look at the request
	// as the caller's own object after the router has run (headers are deleted in place).
	metrics      ai.Metrics
	memberTicker func(time.Duration) (<-chan time.Time, func())
	inspect      func(*http.Request)
}

type ai11Env struct {
	t       *testing.T
	srv     *aitest.Server
	ts      *httptest.Server
	tokens  *auth.ServiceTokens
	members *ai11Members
	lim     *ai.RateLimiter
	log     *ai11Log
	logger  *slog.Logger
	nowNS   atomic.Int64 // the clock of the token verifier (unix nanoseconds)
	// bodyRead counts the bytes the handlers read from request bodies (the bytes net/http discards are not counted).
	bodyRead atomic.Int64
	opts     AIOptions // what the routes were mounted with

	mu  sync.RWMutex
	cfg *config.AIConfig
}

func ai11Config(url string) *config.AIConfig {
	return &config.AIConfig{
		Enabled: true, DefaultProvider: "local", RequestTimeoutSeconds: 5, MaxStreamSeconds: 10, StreamIdleTimeoutSeconds: 5,
		MaxContextMessages: 20, MaxMessageChars: 8000, MaxMeetingInstructionsChars: 2000,
		RateLimits: config.AIRateLimits{
			PerPeer: config.Bucket{Rate: 600, Burst: 100, ConcurrentStreams: 2},
			PerRoom: config.Bucket{Rate: 600, Burst: 100, ConcurrentStreams: 4, MaxOutputTokensPerHour: 100000},
			PerIP:   config.Bucket{Rate: 600, Burst: 100},
			Test:    config.Bucket{Rate: 600, Burst: 100},
		},
		Capabilities: config.AICapabilities{
			Chat:      config.ChatCapability{CapabilityBase: config.CapabilityBase{Enabled: true}, AllowBroadcast: true, MaxExcerptMessages: 20},
			Translate: config.TranslateCapability{CapabilityBase: config.CapabilityBase{Enabled: true, Provider: "cloud"}, MaxChars: 1000, RatePerMinute: 600},
			Summarize: config.SummarizeCapability{CapabilityBase: config.CapabilityBase{Enabled: true, Provider: "cloud"},
				MaxInputChars: 100000, MaxChunks: 4, MaxTokens: 600, RatePer10Minutes: 50, PresenterOnly: true},
			Transcribe: config.TranscribeCapability{CapabilityBase: config.CapabilityBase{Enabled: true, Provider: "cloud", Model: "whisper-1"},
				SegmentSeconds: 3, MaxAudioBytes: 1 << 20, TimeoutSeconds: 5, RatePerMinute: 600,
				HallucinationFilter: config.HallucinationFilter{Enabled: true, NoSpeechProbThreshold: 0.6, AvgLogprobThreshold: -0.4}},
		},
		Providers: []config.ProviderConfig{
			{ID: "local", Name: "Local", BaseURL: url, DefaultModel: "m1", Models: []string{"m1", "m2"}, Capabilities: []string{"chat", "models"}},
			{ID: "cloud", Name: "Cloud", BaseURL: url, APIKey: config.Secret(ai11ServerKey), DefaultModel: "c1", AllowAnyModel: true,
				Capabilities: []string{"chat", "translate", "summarize", "transcribe", "models"}},
		},
	}
}

func ai11New(t *testing.T, o ai11Opts) *ai11Env {
	t.Helper()
	e := &ai11Env{t: t, srv: aitest.New(t, aitest.WithReply("The model answers."), aitest.WithModels("up-1", "up-2"), aitest.WithTranscript("Let's start with the numbers.")),
		members: &ai11Members{}, log: &ai11Log{}}
	e.nowNS.Store(time.Unix(1_700_000_000, 0).UnixNano())
	e.logger = slog.New(slog.NewJSONHandler(e.log, &slog.HandlerOptions{Level: slog.LevelDebug}))
	e.cfg = ai11Config(e.srv.URL)
	e.cfg.BYOK = ai11BYOKConfig(e.srv.URL)
	for _, m := range o.cfg {
		m(e.cfg)
	}
	cfgFn := func() *config.AIConfig {
		e.mu.RLock()
		defer e.mu.RUnlock()
		return e.cfg
	}
	reg := ai.NewRegistry(ai.WithLogger(e.logger))
	if err := reg.Reload(*e.cfg); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(reg.Close)
	e.lim = ai.NewRateLimiter(ai.RateSettingsFromConfig(e.cfg))
	b := ai.NewBYOK(func() config.BYOKConfig { return cfgFn().BYOK }, ai.WithBYOKLogger(e.logger))
	t.Cleanup(b.Close)
	gw := ai.NewGateway(reg)
	chat, err := ai.NewChatService(ai.ChatServiceConfig{Registry: reg, Limiter: e.lim, BYOK: b, Config: cfgFn, Logger: e.logger})
	if err != nil {
		t.Fatal(err)
	}
	tr, err := ai.NewTranslateService(ai.TranslateServiceConfig{Registry: reg, Limiter: e.lim, BYOK: b, Config: cfgFn, Logger: e.logger})
	if err != nil {
		t.Fatal(err)
	}
	sum, err := ai.NewSummarizeService(ai.SummarizeServiceConfig{Registry: reg, Limiter: e.lim, BYOK: b, Config: cfgFn, Logger: e.logger})
	if err != nil {
		t.Fatal(err)
	}
	// without the limiter: the handler spends the per-peer bucket before it reads the audio
	ts := ai.NewTranscribeService(gw, func() config.TranscribeCapability { return cfgFn().Capabilities.Transcribe })

	kr, err := auth.NewKeyring(ai11Root)
	if err != nil {
		t.Fatal(err)
	}
	e.tokens, err = auth.NewServiceTokens(kr, auth.WithServiceTokenClock(func() time.Time { return time.Unix(0, e.nowNS.Load()) }))
	if err != nil {
		t.Fatal(err)
	}
	rl := o.readLimit
	if rl == nil {
		rl = func(next http.Handler) http.Handler { return next }
	}
	clientIP := o.clientIP
	if clientIP == nil {
		clientIP = func(*http.Request) (netip.Addr, bool) { return netip.MustParseAddr("192.0.2.10"), true }
	}
	rt := NewRouter(Options{Guard: NewGuard(config.APIConfig{Enabled: true}, nil)})
	e.opts = AIOptions{
		RoomSession: NewRoomSession(e.tokens, e.members), Config: cfgFn, Gateway: gw, Chat: chat, Translate: tr, Summarize: sum,
		Transcribe: ts, BYOK: b, Limiter: e.lim, Members: e.members, RateLimit: rl, ClientIP: clientIP, Logger: e.logger,
		pingTicker: o.pingTicker, pingEvery: map[bool]time.Duration{true: time.Nanosecond}[o.pingTicker != nil],
		BodyDeadline: o.bodyDeadline, TranscribeMaxInFlight: o.uploads,
		Metrics: o.metrics, memberTicker: o.memberTicker,
	}
	RegisterAI(rt, e.opts)
	// What the global chain does before the router: a request id in the context (and in the header).
	var seq atomic.Int64
	h := rt.Handler()
	e.ts = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id := "req-" + strconv.FormatInt(seq.Add(1), 10)
		w.Header().Set("X-Request-Id", id)
		if r.Body != nil && r.Body != http.NoBody {
			r.Body = &ai11CountingBody{ReadCloser: r.Body, n: &e.bodyRead}
		}
		h.ServeHTTP(w, r.WithContext(logging.WithRequestID(r.Context(), id)))
		if o.inspect != nil {
			o.inspect(r)
		}
	}))
	t.Cleanup(e.ts.Close)
	e.join(ai11Peer, ai11Session, protocol.RoleHost, "Host Hanna")
	return e
}

// join makes peer a live member of the fixture room.
func (e *ai11Env) join(peer, session string, role protocol.Role, name string) {
	e.members.set(ai11Room, peer, LiveMember{Session: session, Name: name, Role: role})
}

// advance moves the clock of the token verifier (and of the tokens minted afterwards).
func (e *ai11Env) advance(d time.Duration) { e.nowNS.Add(int64(d)) }

// update edits the live configuration the services read.
func (e *ai11Env) update(f func(*config.AIConfig)) {
	e.mu.Lock()
	defer e.mu.Unlock()
	c := *e.cfg
	f(&c)
	e.cfg = &c
}

// token mints an apiToken for the fixture peer; claims may override its fields.
func (e *ai11Env) token(mod ...func(*auth.APIClaims)) string {
	e.t.Helper()
	c := auth.APIClaims{PeerID: ai11Peer, SessionID: ai11Session, Room: ai11Room, Role: protocol.RoleGuest}
	for _, m := range mod {
		m(&c)
	}
	tok, _, err := e.tokens.IssueAPIToken(c)
	if err != nil {
		e.t.Fatal(err)
	}
	return tok
}

// ai11Reply is a finished response with its body.
type ai11Reply struct {
	Status int
	Header http.Header
	Body   string
}

func (r ai11Reply) code(t *testing.T) string {
	t.Helper()
	var b struct {
		Code string `json:"code"`
	}
	if err := json.Unmarshal([]byte(r.Body), &b); err != nil {
		t.Fatalf("body %q is not JSON: %v", r.Body, err)
	}
	return b.Code
}

func (r ai11Reply) json(t *testing.T) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal([]byte(r.Body), &m); err != nil {
		t.Fatalf("body %q is not a JSON object: %v", r.Body, err)
	}
	return m
}

func (e *ai11Env) req(ctx context.Context, method, path, contentType string, body io.Reader, hdr ...string) *http.Request {
	e.t.Helper()
	r, err := http.NewRequestWithContext(ctx, method, e.ts.URL+path, body)
	if err != nil {
		e.t.Fatal(err)
	}
	if contentType != "" {
		r.Header.Set("Content-Type", contentType)
	}
	for i := 0; i+1 < len(hdr); i += 2 {
		r.Header.Set(hdr[i], hdr[i+1])
	}
	return r
}

// do sends a request and reads the whole answer (the client is cut at 20 s, a test hang is a failure).
func (e *ai11Env) do(method, path, token, contentType, body string, hdr ...string) ai11Reply {
	e.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	if token != "" {
		hdr = append(hdr, "Authorization", "Bearer "+token)
	}
	r := e.req(ctx, method, path, contentType, strings.NewReader(body), hdr...)
	resp, err := e.ts.Client().Do(r)
	if err != nil {
		e.t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	b, err := io.ReadAll(resp.Body)
	if err != nil {
		e.t.Fatal(err)
	}
	return ai11Reply{Status: resp.StatusCode, Header: resp.Header, Body: string(b)}
}

func (e *ai11Env) postJSON(path, token, body string, hdr ...string) ai11Reply {
	e.t.Helper()
	return e.do(http.MethodPost, path, token, "application/json", body, hdr...)
}

func (e *ai11Env) get(path, token string, hdr ...string) ai11Reply {
	e.t.Helper()
	return e.do(http.MethodGet, path, token, "", "", hdr...)
}

func ai11BYOK(e *ai11Env) []string {
	return []string{ai.HeaderBYOKBaseURL, e.srv.URL, ai.HeaderBYOKKey, ai11BYOKKey}
}

// ai11Frames splits an event stream into its events: the data payloads and the comments.
func ai11Frames(body string) (data, comments []string) {
	for _, ev := range strings.Split(body, "\n\n") {
		switch {
		case strings.HasPrefix(ev, "data: "):
			data = append(data, strings.TrimPrefix(ev, "data: "))
		case strings.HasPrefix(ev, ": "):
			comments = append(comments, strings.TrimPrefix(ev, ": "))
		}
	}
	return data, comments
}

// ai11Text joins the content deltas of the chunks of a stream.
func ai11Text(t *testing.T, data []string) string {
	t.Helper()
	var sb strings.Builder
	for _, d := range data {
		if d == "[DONE]" {
			continue
		}
		var c struct {
			Choices []struct {
				Delta struct {
					Content string `json:"content"`
				} `json:"delta"`
			} `json:"choices"`
		}
		if err := json.Unmarshal([]byte(d), &c); err != nil {
			t.Fatalf("frame %q: %v", d, err)
		}
		for _, ch := range c.Choices {
			sb.WriteString(ch.Delta.Content)
		}
	}
	return sb.String()
}

// ai11CountingBody counts what is read from a request body.
type ai11CountingBody struct {
	io.ReadCloser
	n *atomic.Int64
}

func (b *ai11CountingBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	b.n.Add(int64(n))
	return n, err
}
