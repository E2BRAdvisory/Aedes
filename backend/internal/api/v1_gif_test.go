package api_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/api"
	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/gif"
	"github.com/E2BRAdvisory/aedes/backend/internal/gif/giftest"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// P3-T13: GET /api/v1/gif/search and /api/v1/gif/trending. Names carry the Gif prefix.

const (
	gifRoot    = "gif-root-secret-0123456789abcdef0123456789"
	gifRoom    = "alpha"
	gifPeer    = "0193a1f2-7c1e-7b2a-9f00-1a2b3c4d5e6f"
	gifSession = "0193a1f2-0000-7b2a-9f00-aaaaaaaaaaaa"
	gifKey     = "CANARY-klipy-key-77ab31"
)

type gifMembers struct {
	mu sync.Mutex
	in map[[2]string]bool
}

func (m *gifMembers) set(room, sid string, v bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.in == nil {
		m.in = map[[2]string]bool{}
	}
	m.in[[2]string{room, sid}] = v
}

func (m *gifMembers) IsMember(room, sid string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.in[[2]string{room, sid}]
}

// gifProvider is a scripted gif.Provider.
type gifProvider struct {
	enabled  bool
	calls    atomic.Int32
	lastText atomic.Value // gif.Query
	res      gif.Results
	err      error
}

func (p *gifProvider) Enabled() bool { return p.enabled }
func (p *gifProvider) Search(_ context.Context, q gif.Query) (gif.Results, error) {
	p.calls.Add(1)
	p.lastText.Store(q)
	return p.res, p.err
}
func (p *gifProvider) Trending(ctx context.Context, q gif.Query) (gif.Results, error) {
	return p.Search(ctx, q)
}

type gifEnv struct {
	t       *testing.T
	tokens  *auth.ServiceTokens
	members *gifMembers
	h       http.Handler
	rate    atomic.Int32 // how many times the rate class ran
	rateErr atomic.Bool  // make the rate class refuse
	logs    *bytes.Buffer
}

func gifNewEnv(t *testing.T, p gif.Provider, mod func(*api.GIFOptions)) *gifEnv {
	t.Helper()
	e := &gifEnv{t: t, members: &gifMembers{}, logs: &bytes.Buffer{}}
	kr, err := auth.NewKeyring(gifRoot)
	if err != nil {
		t.Fatal(err)
	}
	if e.tokens, err = auth.NewServiceTokens(kr); err != nil {
		t.Fatal(err)
	}
	rs := api.NewRoomSession(e.tokens, e.members)
	rt := api.NewRouter(api.Options{Guard: api.NewGuard(config.APIConfig{Enabled: true}, nil)})
	opts := api.GIFOptions{
		Provider:    p,
		RoomSession: rs.Middleware(auth.ScopeGIF),
		RateLimit: func(next http.Handler) http.Handler {
			return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				e.rate.Add(1)
				if e.rateErr.Load() {
					api.WriteError(w, r, protocol.CodeRateLimited, "Too many requests.", nil)
					return
				}
				next.ServeHTTP(w, r)
			})
		},
		DefaultLimit: 24,
		Logger:       slog.New(slog.NewJSONHandler(e.logs, nil)),
	}
	if mod != nil {
		mod(&opts)
	}
	if err := api.RegisterGIF(rt, opts); err != nil {
		t.Fatal(err)
	}
	e.h = rt.Handler()
	e.members.set(gifRoom, gifSession, true)
	return e
}

func (e *gifEnv) token(mod func(*auth.APIClaims)) string {
	e.t.Helper()
	c := auth.APIClaims{PeerID: gifPeer, SessionID: gifSession, Room: gifRoom, Role: protocol.RoleGuest}
	if mod != nil {
		mod(&c)
	}
	tok, _, err := e.tokens.IssueAPIToken(c)
	if err != nil {
		e.t.Fatal(err)
	}
	return tok
}

func (e *gifEnv) get(path, bearer string) *httptest.ResponseRecorder {
	e.t.Helper()
	r := httptest.NewRequest(http.MethodGet, path, nil)
	if bearer != "" {
		r.Header.Set("Authorization", "Bearer "+bearer)
	}
	w := httptest.NewRecorder()
	e.h.ServeHTTP(w, r)
	return w
}

func gifCode(t *testing.T, w *httptest.ResponseRecorder) string {
	t.Helper()
	var b struct {
		Code string `json:"code"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &b); err != nil {
		t.Fatalf("body %q: %v", w.Body, err)
	}
	return b.Code
}

func TestGifRegisterRejectsMissingDependencies(t *testing.T) {
	good := func() api.GIFOptions {
		return api.GIFOptions{
			Provider: gif.Disabled{}, RoomSession: func(h http.Handler) http.Handler { return h },
			RateLimit: func(h http.Handler) http.Handler { return h }, DefaultLimit: 24,
		}
	}
	rt := func() *api.Router {
		return api.NewRouter(api.Options{Guard: api.NewGuard(config.APIConfig{Enabled: true}, nil)})
	}
	for _, tc := range []struct {
		name string
		mod  func(*api.GIFOptions)
	}{
		{"no provider", func(o *api.GIFOptions) { o.Provider = nil }},
		{"no room session", func(o *api.GIFOptions) { o.RoomSession = nil }},
		{"no rate limit", func(o *api.GIFOptions) { o.RateLimit = nil }},
		{"no default limit", func(o *api.GIFOptions) { o.DefaultLimit = 0 }},
		{"default limit too big", func(o *api.GIFOptions) { o.DefaultLimit = gif.LimitMax + 1 }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			o := good()
			tc.mod(&o)
			if err := api.RegisterGIF(rt(), o); err == nil {
				t.Fatal("RegisterGIF accepted it")
			}
		})
	}
	if err := api.RegisterGIF(nil, good()); err == nil {
		t.Fatal("RegisterGIF accepted a nil router")
	}
	if err := api.RegisterGIF(rt(), good()); err != nil {
		t.Fatalf("a complete set of options is refused: %v", err)
	}
}

// The gates run in the order RoomSession -> gif.disabled -> rate class -> handler, and a refusal
// at one stops the rest.
func TestGifGateOrder(t *testing.T) {
	const path = "/api/v1/gif/search?q=cat"
	for _, route := range []string{path, "/api/v1/gif/trending"} {
		t.Run(route, func(t *testing.T) {
			p := &gifProvider{enabled: true}
			e := gifNewEnv(t, p, nil)
			check := func(name, bearer string, wantStatus int, wantCode string, wantRate, wantCalls int32) {
				t.Helper()
				e.rate.Store(0)
				p.calls.Store(0)
				w := e.get(route, bearer)
				if w.Code != wantStatus || (wantCode != "" && gifCode(t, w) != wantCode) {
					t.Errorf("%s: %d %s, want %d %s", name, w.Code, w.Body, wantStatus, wantCode)
				}
				if e.rate.Load() != wantRate || p.calls.Load() != wantCalls {
					t.Errorf("%s: rate class ran %d times (want %d), provider called %d times (want %d)",
						name, e.rate.Load(), wantRate, p.calls.Load(), wantCalls)
				}
			}
			check("no bearer", "", 401, "auth.unauthorized", 0, 0)
			check("garbage bearer", "not-a-token", 401, "auth.unauthorized", 0, 0)
			check("scope without gif", e.token(func(c *auth.APIClaims) { c.Scope = []string{auth.ScopeTurn} }), 403, "auth.forbidden", 0, 0)
			e.members.set(gifRoom, gifSession, false)
			check("not a member any more", e.token(nil), 403, "room.not_joined", 0, 0)
			e.members.set(gifRoom, gifSession, true)

			e.rateErr.Store(true)
			check("rate limited", e.token(nil), 429, "rate.limited", 1, 0)
			e.rateErr.Store(false)

			check("ok", e.token(nil), 200, "", 1, 1)

			// Off: a caller without a session still gets 401 (the feature state is not revealed),
			// a member gets 503 gif.disabled before the rate class and the provider.
			p.enabled = false
			check("disabled, no bearer", "", 401, "auth.unauthorized", 0, 0)
			check("disabled", e.token(nil), 503, "gif.disabled", 0, 0)
		})
	}
}

func TestGifQueryParameters(t *testing.T) {
	for _, tc := range []struct {
		name  string
		url   string
		field string // "" = accepted
		want  gif.Query
	}{
		{"defaults", "/api/v1/gif/search?q=cat", "", gif.Query{Text: "cat", Limit: 24, Page: 1}},
		{"all", "/api/v1/gif/search?q=a+b&limit=50&page=50&locale=pt-BR", "", gif.Query{Text: "a b", Limit: 50, Page: 50, Locale: "pt-BR"}},
		{"missing q", "/api/v1/gif/search", "q", gif.Query{}},
		{"empty q", "/api/v1/gif/search?q=", "q", gif.Query{}},
		{"q too long", "/api/v1/gif/search?q=" + strings.Repeat("a", 101), "q", gif.Query{}},
		{"limit 0", "/api/v1/gif/search?q=a&limit=0", "limit", gif.Query{}},
		{"limit 51", "/api/v1/gif/search?q=a&limit=51", "limit", gif.Query{}},
		{"limit text", "/api/v1/gif/search?q=a&limit=ten", "limit", gif.Query{}},
		{"limit huge", "/api/v1/gif/search?q=a&limit=99999999999999999999", "limit", gif.Query{}},
		{"page 0", "/api/v1/gif/search?q=a&page=0", "page", gif.Query{}},
		{"page 51", "/api/v1/gif/search?q=a&page=51", "page", gif.Query{}},
		{"page negative", "/api/v1/gif/search?q=a&page=-1", "page", gif.Query{}},
		{"locale bad", "/api/v1/gif/search?q=a&locale=it_IT", "locale", gif.Query{}},
		{"locale upper", "/api/v1/gif/search?q=a&locale=IT", "locale", gif.Query{}},
		{"trending defaults", "/api/v1/gif/trending", "", gif.Query{Limit: 24, Page: 1}},
		{"trending ignores q", "/api/v1/gif/trending?q=ignored&limit=3", "", gif.Query{Limit: 3, Page: 1}},
		{"trending bad limit", "/api/v1/gif/trending?limit=51", "limit", gif.Query{}},
		{"trending bad locale", "/api/v1/gif/trending?locale=xx_YY", "locale", gif.Query{}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := &gifProvider{enabled: true}
			e := gifNewEnv(t, p, nil)
			w := e.get(tc.url, e.token(nil))
			if tc.field != "" {
				if w.Code != http.StatusBadRequest || gifCode(t, w) != "api.bad_request" {
					t.Fatalf("%d %s, want 400 api.bad_request", w.Code, w.Body)
				}
				var b struct {
					Details map[string]any `json:"details"`
				}
				if err := json.Unmarshal(w.Body.Bytes(), &b); err != nil || b.Details["field"] != tc.field {
					t.Fatalf("details.field = %v, want %q (%s)", b.Details["field"], tc.field, w.Body)
				}
				if p.calls.Load() != 0 {
					t.Fatal("an invalid request reached the provider")
				}
				return
			}
			if w.Code != http.StatusOK {
				t.Fatalf("%d %s", w.Code, w.Body)
			}
			if got, _ := p.lastText.Load().(gif.Query); got != tc.want {
				t.Fatalf("the provider got %+v, want %+v", got, tc.want)
			}
		})
	}
}

// With the real client and a fake upstream: the answer matches schema GifResults of [04] and
// holds only media on the CDN allow-list.
func TestGifEndToEndResponseMatchesTheSpec(t *testing.T) {
	cdn := protocol.GIFMediaHosts()[0]
	up := giftest.New(t)
	items := giftest.Items(cdn, 3)
	items = append(items, giftest.Items("evil.example", 2)...)
	items = append(items, giftest.Item{ID: "ad-1", Ad: true}) // an advertisement: never forwarded
	up.SetPage(giftest.Page{Items: items, HasNext: true})
	c, err := gif.New(gif.Options{
		Key: gifKey, ContentFilter: "medium", MediaAllowed: protocol.IsGIFMediaURL, Transport: up.Transport(),
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(c.Close)
	e := gifNewEnv(t, c, nil)
	spec := t17LoadSpec(t)

	for _, route := range []struct{ path, op string }{
		{"/api/v1/gif/search?q=thumbs&limit=10&page=2&locale=it-IT", "/api/v1/gif/search"},
		{"/api/v1/gif/trending?limit=10", "/api/v1/gif/trending"},
	} {
		w := e.get(route.path, e.token(nil))
		if w.Code != http.StatusOK {
			t.Fatalf("%s: %d %s", route.path, w.Code, w.Body)
		}
		if ct := w.Header().Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
			t.Errorf("Content-Type %q", ct)
		}
		var body any
		if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		if errs := spec.check(spec.responseSchema(t, route.op, "GET", "200"), body, "$"); len(errs) != 0 {
			t.Errorf("%s does not match the spec: %v\n%s", route.path, errs, w.Body)
		}
		var res api.GifResults
		if err := json.Unmarshal(w.Body.Bytes(), &res); err != nil {
			t.Fatal(err)
		}
		if len(res.Results) != 3 || res.Attribution != "Powered by KLIPY" {
			t.Fatalf("%s: %d results, attribution %q: want the 3 CDN results", route.path, len(res.Results), res.Attribution)
		}
		for _, it := range res.Results {
			for _, u := range []string{it.URL, it.PreviewURL, it.MP4URL} {
				if u != "" && !protocol.IsGIFMediaURL(u) {
					t.Errorf("%s: %q is not on the allow-list", route.path, u)
				}
			}
		}
		if strings.Contains(w.Body.String(), "ad-1") || strings.Contains(w.Body.String(), "script") {
			t.Errorf("an advertisement reached the browser: %s", w.Body)
		}
		if strings.Contains(w.Body.String(), "evil.example") {
			t.Errorf("a result off the allow-list reached the browser: %s", w.Body)
		}
		if strings.Contains(route.path, "page=2") {
			if res.NextPage == nil || *res.NextPage != 3 {
				t.Errorf("next_page %v, want 3", res.NextPage)
			}
		}
	}
	// The upstream saw the server's content filter and key; the client could not change them.
	reqs := up.Requests()
	if reqs[0].Query.Get("content_filter") != "medium" || !strings.Contains(reqs[0].Path, gifKey) {
		t.Fatalf("upstream request: %+v", reqs[0])
	}
	if reqs[1].Path != "/api/v1/"+gifKey+"/gifs/trending" || reqs[1].Query.Get("content_filter") != "medium" {
		t.Fatalf("trending must carry the operator's content filter too: %+v", reqs[1])
	}
	w := e.get("/api/v1/gif/search?q=x&content_filter=off", e.token(nil))
	if w.Code != 200 {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	last := up.Requests()[up.Count()-1]
	if last.Query.Get("content_filter") != "medium" || last.Query["content_filter"][0] != "medium" || len(last.Query["content_filter"]) != 1 {
		t.Fatalf("the client lowered the content filter: %v", last.Query)
	}
}

func TestGifEmptyResultsAreAnArrayNotNull(t *testing.T) {
	e := gifNewEnv(t, &gifProvider{enabled: true}, nil)
	w := e.get("/api/v1/gif/trending", e.token(nil))
	if w.Code != 200 {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(w.Body.Bytes(), &raw); err != nil {
		t.Fatal(err)
	}
	if string(raw["results"]) != "[]" || string(raw["next_page"]) != "null" {
		t.Fatalf("results %s next_page %s, want [] and null", raw["results"], raw["next_page"])
	}
}

// Every way the upstream can fail is gif.upstream_error (502) with a fixed message: no text of the
// upstream, no key, no URL, in the body or the logs.
func TestGifUpstreamFailureIsAFixed502(t *testing.T) {
	up := giftest.New(t)
	logs := &bytes.Buffer{}
	c, err := gif.New(gif.Options{
		Key: gifKey, ContentFilter: "high", MediaAllowed: protocol.IsGIFMediaURL, Transport: up.Transport(),
		Logger: slog.New(slog.NewJSONHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug})),
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(c.Close)
	e := gifNewEnv(t, c, nil)
	for i, h := range map[string]http.HandlerFunc{
		"500 echoing the key": func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(500)
			_, _ = w.Write([]byte("boom " + r.URL.Path))
		},
		"401": func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(401) },
		"redirect": func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, "https://evil.test/"+r.URL.Path, http.StatusFound)
		},
		"garbage": func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("{")) },
	} {
		t.Run(i, func(t *testing.T) {
			up.SetHandler(h)
			w := e.get("/api/v1/gif/search?q="+url.QueryEscape("q-"+i), e.token(nil))
			if w.Code != http.StatusBadGateway || gifCode(t, w) != "gif.upstream_error" {
				t.Fatalf("%d %s, want 502 gif.upstream_error", w.Code, w.Body)
			}
			body := w.Body.String()
			for _, bad := range []string{gifKey, "boom", "evil.test", "klipy"} {
				if strings.Contains(body, bad) {
					t.Errorf("the body leaks %q: %s", bad, body)
				}
			}
			for k, v := range w.Header() {
				if strings.Contains(strings.Join(v, ","), gifKey) {
					t.Errorf("header %s leaks the key", k)
				}
			}
		})
	}
	if strings.Contains(logs.String(), gifKey) || strings.Contains(e.logs.String(), gifKey) {
		t.Fatalf("the key is in a log: %s", logs)
	}
}

func TestGifProviderErrorsMap(t *testing.T) {
	for _, tc := range []struct {
		name       string
		err        error
		wantStatus int
		wantCode   string
	}{
		{"disabled", gif.ErrDisabled, 503, "gif.disabled"},
		{"upstream", &gif.UpstreamError{Reason: gif.ReasonTimeout}, 502, "gif.upstream_error"},
		{"wrapped upstream", fmt.Errorf("x: %w", &gif.UpstreamError{Reason: gif.ReasonNetwork}), 502, "gif.upstream_error"},
		{"query", &gif.QueryError{Field: "page"}, 400, "api.bad_request"},
		{"unexpected", errors.New("secret internal detail " + gifKey), 500, "internal"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := gifNewEnv(t, &gifProvider{enabled: true, err: tc.err}, nil)
			w := e.get("/api/v1/gif/search?q=a", e.token(nil))
			if w.Code != tc.wantStatus || gifCode(t, w) != tc.wantCode {
				t.Fatalf("%d %s, want %d %s", w.Code, w.Body, tc.wantStatus, tc.wantCode)
			}
			if strings.Contains(w.Body.String(), "secret internal detail") || strings.Contains(w.Body.String(), gifKey) {
				t.Fatalf("the body leaks the error text: %s", w.Body)
			}
			if strings.Contains(e.logs.String(), gifKey) {
				t.Fatalf("the log leaks the error text: %s", e.logs)
			}
		})
	}
}

func TestGifMethodsAndUnknownRoutes(t *testing.T) {
	e := gifNewEnv(t, &gifProvider{enabled: true}, nil)
	tok := e.token(nil)
	for _, m := range []string{http.MethodPost, http.MethodPut, http.MethodDelete} {
		r := httptest.NewRequest(m, "/api/v1/gif/search?q=a", nil)
		r.Header.Set("Authorization", "Bearer "+tok)
		w := httptest.NewRecorder()
		e.h.ServeHTTP(w, r)
		if w.Code != http.StatusMethodNotAllowed {
			t.Errorf("%s: %d, want 405", m, w.Code)
		}
	}
	if w := e.get("/api/v1/gif/other", tok); w.Code != http.StatusNotFound {
		t.Errorf("unknown gif route: %d", w.Code)
	}
}
