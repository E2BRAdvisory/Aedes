package ai

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

const t05aiKey = "sk-aedes-CANARY-t05-91c3d7e5a2"

func t05aiEnabled() config.BYOKConfig {
	return config.BYOKConfig{Enabled: new(true), AllowHTTP: true}
}

func t05aiBYOK(cfg config.BYOKConfig) *BYOK {
	return NewBYOK(func() config.BYOKConfig { return cfg })
}

func TestBYOKConsumeDeletesHeaders(t *testing.T) {
	b := t05aiBYOK(t05aiEnabled())
	h := http.Header{}
	h.Set(HeaderBYOKBaseURL, "https://API.Groq.com./openai/v1")
	h.Set(HeaderBYOKKey, t05aiKey)
	creds, err := b.Consume(h)
	if err != nil || creds == nil {
		t.Fatalf("creds %v err %v", creds, err)
	}
	if len(h) != 0 {
		t.Fatalf("headers left: %v", h)
	}
	if creds.BaseURL.String() != "https://api.groq.com/openai/v1" || !creds.Key.Equal(t05aiKey) {
		t.Fatalf("creds = %v", creds.BaseURL)
	}
	// Not a BYOK request.
	if c, err := b.Consume(http.Header{}); c != nil || err != nil {
		t.Fatalf("empty: %v %v", c, err)
	}
	// Keyless endpoint.
	h = http.Header{}
	h.Set(HeaderBYOKBaseURL, "https://llm.example/v1")
	if c, err := b.Consume(h); err != nil || c.Key.IsSet() {
		t.Fatalf("keyless: %v %v", c, err)
	}
}

func TestBYOKConsumeErrors(t *testing.T) {
	long := strings.Repeat("k", 513)
	cases := []struct {
		name   string
		cfg    config.BYOKConfig
		url    string
		keys   []string
		urls   []string
		code   protocol.ErrorCode
		reason string
	}{
		{"disabled", config.BYOKConfig{}, "https://llm.example/v1", []string{t05aiKey}, nil, protocol.CodeAIBYOKDisabled, "disabled"},
		{"explicitly disabled", config.BYOKConfig{Enabled: new(false)}, "https://llm.example/v1", nil, nil, protocol.CodeAIBYOKDisabled, "disabled"},
		{"loopback", t05aiEnabled(), "https://127.0.0.1/v1", []string{t05aiKey}, nil, protocol.CodeAIBYOKURLRejected, RejectIPLiteral},
		{"http off", config.BYOKConfig{Enabled: new(true)}, "http://llm.example/v1", nil, nil, protocol.CodeAIBYOKURLRejected, RejectScheme},
		{"url too long", t05aiEnabled(), "https://llm.example/?" + strings.Repeat("a", 2100), nil, nil, protocol.CodeAIBYOKURLRejected, RejectTooLong},
		{"two urls", t05aiEnabled(), "", nil, []string{"https://a.example", "https://b.example"}, protocol.CodeAIBYOKURLRejected, RejectMalformed},
		{"key too long", t05aiEnabled(), "https://llm.example/v1", []string{long}, nil, protocol.CodeAIBYOKInvalidKey, "key"},
		{"key with space", t05aiEnabled(), "https://llm.example/v1", []string{"sk abc"}, nil, protocol.CodeAIBYOKInvalidKey, "key"},
		{"key with newline", t05aiEnabled(), "https://llm.example/v1", []string{"sk\r\nX: y"}, nil, protocol.CodeAIBYOKInvalidKey, "key"},
		{"key non ascii", t05aiEnabled(), "https://llm.example/v1", []string{"sk-é"}, nil, protocol.CodeAIBYOKInvalidKey, "key"},
		{"two keys", t05aiEnabled(), "https://llm.example/v1", []string{"a", "b"}, nil, protocol.CodeAIBYOKInvalidKey, "key"},
		{"configured max_key_length", config.BYOKConfig{Enabled: new(true), MaxKeyLength: 8}, "https://llm.example/v1", []string{"123456789"}, nil, protocol.CodeAIBYOKInvalidKey, "key"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := http.Header{}
			if tc.url != "" {
				h.Set(HeaderBYOKBaseURL, tc.url)
			}
			for _, u := range tc.urls {
				h.Add(HeaderBYOKBaseURL, u)
			}
			for _, k := range tc.keys {
				h.Add(HeaderBYOKKey, k)
			}
			creds, err := t05aiBYOK(tc.cfg).Consume(h)
			var be *BYOKError
			if creds != nil || !errors.As(err, &be) || be.Code != tc.code || be.Reason != tc.reason {
				t.Fatalf("creds %v err %v", creds, err)
			}
			if len(h) != 0 {
				t.Fatalf("headers survive an error: %v", h)
			}
			for _, k := range tc.keys {
				if len(k) > 3 && strings.Contains(err.Error(), k) {
					t.Fatalf("the error echoes the key: %v", err)
				}
			}
			if tc.code == protocol.CodeAIBYOKURLRejected && !errors.Is(err, ErrURLRejected) {
				t.Fatal("a URL refusal must match ErrURLRejected")
			}
		})
	}
	// A key without a base URL does not select BYOK, and is still removed.
	h := http.Header{}
	h.Set(HeaderBYOKKey, t05aiKey)
	if c, err := t05aiBYOK(t05aiEnabled()).Consume(h); c != nil || err != nil || len(h) != 0 {
		t.Fatalf("key only: %v %v %v", c, err, h)
	}
}

func TestBYOKMiddleware(t *testing.T) {
	b := t05aiBYOK(t05aiEnabled())
	var seenHeaders http.Header
	var seen *BYOKCredentials
	h := b.Middleware(func(w http.ResponseWriter, _ *http.Request, err error) {
		var be *BYOKError
		if !errors.As(err, &be) {
			t.Errorf("err = %v", err)
		}
		w.WriteHeader(http.StatusBadRequest)
	})(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenHeaders = r.Header.Clone()
		seen, _ = BYOKFromContext(r.Context())
	}))
	req := httptest.NewRequest(http.MethodGet, "/x", nil)
	req.Header.Set(HeaderBYOKBaseURL, "https://llm.example/v1")
	req.Header.Set(HeaderBYOKKey, t05aiKey)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if seen == nil || !seen.Key.Equal(t05aiKey) {
		t.Fatal("credentials are not in the context")
	}
	if seenHeaders.Get(HeaderBYOKKey) != "" || seenHeaders.Get(HeaderBYOKBaseURL) != "" {
		t.Fatal("handler sees the BYOK headers")
	}
	seen = nil
	req = httptest.NewRequest(http.MethodGet, "/x", nil)
	req.Header.Set(HeaderBYOKBaseURL, "https://10.0.0.1/v1")
	req.Header.Set(HeaderBYOKKey, t05aiKey)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest || seen != nil || req.Header.Get(HeaderBYOKKey) != "" {
		t.Fatalf("code %d seen %v key %q", rec.Code, seen, req.Header.Get(HeaderBYOKKey))
	}
	if _, ok := BYOKFromContext(context.Background()); ok {
		t.Fatal("empty context has credentials")
	}
}

func TestBYOKCredentialsRedact(t *testing.T) {
	u, _ := t05aiPolicy(t, config.BYOKConfig{}).Check("https://llm.example/tok-in-path-77/v1")
	c := &BYOKCredentials{BaseURL: u, Key: t05aiKey}
	var buf bytes.Buffer
	lg := slog.New(slog.NewJSONHandler(&buf, nil))
	lg.Info("byok", "creds", c, "value", *c, "key", c.Key)
	js, _ := json.Marshal(c)
	jv, _ := json.Marshal(*c)
	out := strings.Join([]string{
		fmt.Sprintf("%v|%+v|%#v|%s|%q", c, c, c, c, c), fmt.Sprintf("%v|%+v", *c, *c),
		string(js), string(jv), buf.String(),
	}, "\n")
	for _, s := range []string{t05aiKey, "sk-aedes", "tok-in-path", "llm.example", t05aiKey[:8]} {
		if strings.Contains(out, s) {
			t.Fatalf("output contains %q:\n%s", s, out)
		}
	}
}

// TestBYOKEndToEndNeverLeaksKey drives a BYOK client against an upstream that echoes the key in
// its 401, with a captured logger, and checks that the key is nowhere: not in the error, not
// in the log, and the request used the key only as the bearer of that one request.
func TestBYOKEndToEndNeverLeaksKey(t *testing.T) {
	cfg := t05aiEnabled()
	cfg.DefaultHeaders = map[string]string{"X-Title": "Aedes"}
	res := newT05aiResolver(map[string][][]netip.Addr{"llm.test": {t05aiAddrs("93.184.215.14")}})
	var logs bytes.Buffer
	lg := slog.New(slog.NewJSONHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
	var gotAuth, gotTitle string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth, gotTitle = r.Header.Get("Authorization"), r.Header.Get("X-Title")
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = fmt.Fprintf(w, `{"error":{"message":"Incorrect API key provided: %s (also %s...)"}}`, t05aiKey, t05aiKey[:12])
	}))
	defer srv.Close()
	b := NewBYOK(func() config.BYOKConfig { return cfg }, WithBYOKResolver(res), WithBYOKLogger(lg))
	defer b.Close()
	b.guard.dial = func(ctx context.Context, _, _ string) (net.Conn, error) {
		return t05aiDialAddr(ctx, srv.Listener.Addr().String())
	}
	h := http.Header{}
	h.Set(HeaderBYOKBaseURL, "http://llm.test/v1")
	h.Set(HeaderBYOKKey, t05aiKey)
	creds, err := b.Consume(h)
	if err != nil {
		t.Fatal(err)
	}
	c, err := b.NewClient(creds)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	_, err = c.Models(context.Background())
	if err == nil {
		t.Fatal("expected an error")
	}
	var ue *UpstreamError
	if !errors.As(err, &ue) {
		t.Fatalf("err = %v", err)
	}
	if gotAuth != "Bearer "+t05aiKey || gotTitle != "Aedes" {
		t.Fatalf("upstream got Authorization %q X-Title %q", gotAuth, gotTitle)
	}
	all := err.Error() + "|" + ue.Message + "|" + logs.String() + "|" + fmt.Sprintf("%v %+v %#v", ue, ue, ue)
	for _, s := range []string{t05aiKey, t05aiKey[:12], "CANARY-t05", "llm.test"} {
		if strings.Contains(all, s) {
			t.Fatalf("leak of %q in:\n%s", s, all)
		}
	}
	// SanitizeUpstreamText scrubs the key (and a prefix of it) from arbitrary text.
	if got := SanitizeUpstreamText("bad key "+t05aiKey, []string{t05aiKey}); strings.Contains(got, t05aiKey) {
		t.Fatalf("sanitize: %q", got)
	}
}

func TestBYOKClientUsesGuardedTransport(t *testing.T) {
	b := t05aiBYOK(t05aiEnabled())
	defer b.Close()
	if tr, ok := b.transport().(*http.Transport); !ok || tr.Proxy != nil {
		t.Fatal("BYOK transport must have no proxy")
	}
	// Hot reload: the policy of the next request follows the config.
	cfg := t05aiEnabled()
	b2 := NewBYOK(func() config.BYOKConfig { return cfg })
	h := http.Header{}
	h.Set(HeaderBYOKBaseURL, "http://llm.example/v1")
	if _, err := b2.Consume(h); err != nil {
		t.Fatal(err)
	}
	cfg.AllowHTTP = false
	h.Set(HeaderBYOKBaseURL, "http://llm.example/v1")
	if _, err := b2.Consume(h); RejectionReason(err) != RejectScheme && !errors.Is(err, ErrURLRejected) {
		t.Fatalf("after reload: %v", err)
	}
}

func t05aiDialAddr(ctx context.Context, addr string) (net.Conn, error) {
	var d net.Dialer
	return d.DialContext(ctx, "tcp", addr)
}
