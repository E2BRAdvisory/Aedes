package api

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func t24MM(ct, body string) *http.Request {
	r := httptest.NewRequest(http.MethodPost, "/mattermost", strings.NewReader(body))
	r.Header.Set("Content-Type", ct)
	return r
}

const t24Form = "application/x-www-form-urlencoded"

func TestMattermostSlashCommand(t *testing.T) {
	for _, cmd := range []string{"%2Faedes", "%2Fp2p"} {
		e := t24New(t)
		w := e.do(t24MM(t24Form, "token="+t24MMToken+"&command="+cmd+"&user_name=%3C!here%3E"))
		if w.Code != 200 || !strings.HasPrefix(w.Header().Get("Content-Type"), "application/json") {
			t.Fatalf("%s: status %d body %s", cmd, w.Code, w.Body.String())
		}
		var resp struct{ ResponseType, Text string }
		var raw map[string]string
		if err := json.Unmarshal(w.Body.Bytes(), &raw); err != nil {
			t.Fatal(err)
		}
		resp.ResponseType, resp.Text = raw["response_type"], raw["text"]
		if resp.ResponseType != "in_channel" || !strings.HasPrefix(resp.Text, "[Join your secure private meeting](https://aedes.example.org/mattermost/join/") {
			t.Fatalf("resp = %+v", resp)
		}
		if strings.Contains(resp.Text, "here") {
			t.Fatal("user text echoed")
		}
		tok := strings.TrimSuffix(strings.TrimPrefix(resp.Text, "[Join your secure private meeting](https://aedes.example.org/mattermost/join/"), ")")
		if _, err := e.tokens.VerifyMattermostRoomToken(tok); err != nil {
			t.Fatalf("token does not verify: %v", err)
		}
		if strings.Contains(e.logs.String(), tok) {
			t.Fatal("token logged")
		}
	}
	// JSON body and non-secure mode.
	e := t24New(t)
	e.cfg.Mattermost.Secure = false
	w := e.do(t24MM("application/json", `{"token":"`+t24MMToken+`","command":"/aedes"}`))
	if w.Code != 200 || !strings.Contains(w.Body.String(), "https://aedes.example.org/join/") {
		t.Fatalf("json: %d %s", w.Code, w.Body.String())
	}
}

func TestMattermostRejections(t *testing.T) {
	tests := []struct {
		name   string
		mutate func(e *t24Env)
		req    *http.Request
		status int
		code   string
	}{
		{"wrong token", nil, t24MM(t24Form, "token=nope&command=%2Faedes"), 401, "mattermost.token_invalid"},
		{"missing token", nil, t24MM(t24Form, "command=%2Faedes"), 401, "mattermost.token_invalid"},
		{"unknown command", nil, t24MM(t24Form, "token="+t24MMToken+"&command=%2Fother"), 400, "mattermost.command_unknown"},
		{"disabled", func(e *t24Env) { e.cfg.Mattermost.Enabled = false }, t24MM(t24Form, "token="+t24MMToken+"&command=%2Faedes"), 404, "api.not_found"},
		{"enabled without token", func(e *t24Env) { e.cfg.Mattermost.Token = "" }, t24MM(t24Form, "token=&command=%2Faedes"), 404, "api.not_found"},
		{"bad json", nil, t24MM("application/json", "{"), 400, "api.bad_request"},
		{"too large", nil, t24MM(t24Form, strings.Repeat("a", 70<<10)), 413, "api.payload_too_large"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			e := t24New(t)
			if tc.mutate != nil {
				tc.mutate(e)
			}
			w := e.do(tc.req)
			if w.Code != tc.status || !strings.Contains(w.Body.String(), `"`+tc.code+`"`) {
				t.Fatalf("status %d body %s", w.Code, w.Body.String())
			}
			if strings.Contains(e.logs.String(), t24MMToken) {
				t.Fatal("token in logs")
			}
		})
	}
}

func t24Join(tok string, ua string) *http.Request {
	r := httptest.NewRequest(http.MethodGet, "/mattermost/join/"+tok, nil)
	if ua != "" {
		r.Header.Set("User-Agent", ua)
	}
	return r
}

func TestMattermostJoinGrant(t *testing.T) {
	e := t24New(t)
	tok, _, err := e.tokens.IssueMattermostRoomToken("0f3c2d9e-5b7a-4c1e-9d2f-8a6b4c3d2e1f")
	if err != nil {
		t.Fatal(err)
	}
	w := e.do(t24Join(tok, "Mozilla/5.0"))
	if w.Code != http.StatusFound || w.Header().Get("Location") != "/join/0f3c2d9e-5b7a-4c1e-9d2f-8a6b4c3d2e1f" {
		t.Fatalf("status %d loc %q", w.Code, w.Header().Get("Location"))
	}
	if strings.Contains(w.Header().Get("Location"), tok) {
		t.Fatal("token in Location")
	}
	cs := w.Result().Cookies()
	if len(cs) != 1 {
		t.Fatalf("cookies = %v", cs)
	}
	c := cs[0]
	if c.Name != "aedes_join_grant" || c.Path != "/api/v1/session" || !c.HttpOnly || !c.Secure || c.SameSite != http.SameSiteLaxMode || c.MaxAge != 120 {
		t.Fatalf("cookie attrs: %+v", c)
	}
	if c.Value == tok || strings.Contains(c.Value, ".") {
		t.Fatal("cookie must be opaque")
	}
	if w.Header().Get("Referrer-Policy") != "no-referrer" || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("missing privacy headers")
	}
	// Single use, bound to the room.
	if room, ok := e.grants.Consume(c.Value); !ok || room != "0f3c2d9e-5b7a-4c1e-9d2f-8a6b4c3d2e1f" {
		t.Fatalf("consume = %q %v", room, ok)
	}
	if _, ok := e.grants.Consume(c.Value); ok {
		t.Fatal("grant consumed twice")
	}
	if strings.Contains(e.logs.String(), tok) || strings.Contains(e.logs.String(), c.Value) {
		t.Fatal("secret in logs")
	}
}

func TestMattermostJoinGrantExpires(t *testing.T) {
	e := t24New(t)
	v, err := e.grants.Issue("room-a")
	if err != nil {
		t.Fatal(err)
	}
	e.now = e.now.Add(JoinGrantTTL + time.Second)
	if _, ok := e.grants.Consume(v); ok {
		t.Fatal("expired grant accepted")
	}
}

func TestMattermostJoinRejections(t *testing.T) {
	e := t24New(t)
	good, _, _ := e.tokens.IssueMattermostRoomToken("room-a")
	other, _, _ := e.tokens.IssueCreateRoom("room-a") // wrong purpose
	tests := []struct {
		name   string
		mutate func()
		req    *http.Request
		status int
		code   string
	}{
		{"garbage", nil, t24Join("abc.def.ghi", ""), 401, "auth.unauthorized"},
		{"wrong purpose", nil, t24Join(other, ""), 401, "auth.unauthorized"},
		{"too long", nil, t24Join(strings.Repeat("a", 2049), ""), 400, "api.bad_request"},
		{"expired", func() { e.now = e.now.Add(16 * time.Minute) }, t24Join(good, ""), 401, "auth.token_expired"},
		{"disabled", func() { e.cfg.Mattermost.Enabled = false }, t24Join(good, ""), 403, "api.endpoint_disabled"},
	}
	for _, tc := range tests {
		if tc.mutate != nil {
			tc.mutate()
		}
		w := e.do(tc.req)
		if w.Code != tc.status || !strings.Contains(w.Body.String(), `"`+tc.code+`"`) {
			t.Fatalf("%s: status %d body %s", tc.name, w.Code, w.Body.String())
		}
		if len(w.Result().Cookies()) != 0 {
			t.Fatalf("%s: cookie set on failure", tc.name)
		}
	}
}

func TestMattermostJoinUnfurlBot(t *testing.T) {
	e := t24New(t)
	tok, _, _ := e.tokens.IssueMattermostRoomToken("room-a")
	for _, ua := range []string{"Mattermost-Bot/1.0", "Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)"} {
		w := e.do(t24Join(tok, ua))
		if w.Code != 200 || !strings.HasPrefix(w.Header().Get("Content-Type"), "text/html") || len(w.Result().Cookies()) != 0 {
			t.Fatalf("%s: %d cookies=%v", ua, w.Code, w.Result().Cookies())
		}
		if !strings.Contains(w.Body.String(), "og:title") || strings.Contains(w.Body.String(), tok) {
			t.Fatalf("bad preview page: %s", w.Body.String())
		}
	}
	if e.grants.Len() != 0 {
		t.Fatal("bot consumed or issued a grant")
	}
}

func TestMattermostJoinNoOpenRedirect(t *testing.T) {
	e := t24New(t)
	tok, _, _ := e.tokens.IssueMattermostRoomToken("room-a")
	w := e.do(t24Join(tok, ""))
	u, err := url.Parse(w.Header().Get("Location"))
	if err != nil || u.Host != "" || u.Scheme != "" || !strings.HasPrefix(u.Path, "/join/") || strings.HasPrefix(w.Header().Get("Location"), "//") {
		t.Fatalf("location %q", w.Header().Get("Location"))
	}
}

func TestMattermostRegisterRequiresDeps(t *testing.T) {
	defer func() {
		if recover() == nil {
			t.Fatal("expected panic")
		}
	}()
	RegisterMattermost(t24New(t).rt, MattermostOptions{})
}

func TestMattermostJoinGrantPerTokenCap(t *testing.T) {
	e := t24New(t)
	a, err := e.grants.Issue("room-a")
	if err != nil {
		t.Fatal(err)
	}
	b, err := e.grants.Issue("room-a")
	if err != nil || a == b {
		t.Fatalf("second grant: %v (distinct=%v)", err, a != b)
	}
	if e.grants.Len() != 2 {
		t.Fatalf("Len = %d, want 2", e.grants.Len())
	}
	for _, v := range []string{a, b} {
		if room, ok := e.grants.Consume(v); !ok || room != "room-a" {
			t.Fatal("grant not consumable")
		}
		if _, ok := e.grants.Consume(v); ok {
			t.Fatal("grant consumed twice")
		}
	}
	if e.grants.Len() != 0 {
		t.Fatalf("Len = %d, want 0", e.grants.Len())
	}
	live := make([]string, 0, joinGrantPerRoomMax)
	for i := 0; i < joinGrantPerRoomMax; i++ {
		v, err := e.grants.Issue("room-a")
		if err != nil {
			t.Fatalf("grant %d: %v", i+1, err)
		}
		live = append(live, v)
	}
	if _, err := e.grants.Issue("room-a"); !errors.Is(err, ErrGrantsFull) {
		t.Fatalf("grant %d: err = %v, want ErrGrantsFull", joinGrantPerRoomMax+1, err)
	}
	if _, err := e.grants.Issue("room-b"); err != nil {
		t.Fatalf("other room: %v", err)
	}
	// Expiry frees room.
	e.now = e.now.Add(JoinGrantTTL + time.Second)
	if _, err := e.grants.Issue("room-a"); err != nil {
		t.Fatalf("after expiry: %v", err)
	}
	for _, v := range live {
		if _, ok := e.grants.Consume(v); ok {
			t.Fatal("expired grant accepted")
		}
	}
}

func TestMattermostJoinGrantGroupLink(t *testing.T) {
	e := t24New(t)
	tok, _, _ := e.tokens.IssueMattermostRoomToken("room-a")
	var vals []string
	for _, ua := range []string{"Mozilla/5.0 A", "Mozilla/5.0 B"} {
		w := e.do(t24Join(tok, ua))
		cs := w.Result().Cookies()
		if w.Code != http.StatusFound || len(cs) != 1 {
			t.Fatalf("status %d cookies %v", w.Code, cs)
		}
		vals = append(vals, cs[0].Value)
	}
	if vals[0] == vals[1] {
		t.Fatal("same grant handed to two users")
	}
	for _, v := range vals {
		if room, ok := e.grants.Consume(v); !ok || room != "room-a" {
			t.Fatal("a group member's grant is not valid")
		}
	}
}

func TestMattermostJoinGrantConcurrent(t *testing.T) {
	g := NewJoinGrants(nil)
	var wg sync.WaitGroup
	var ok atomic.Int64
	for i := 0; i < 200; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			v, err := g.Issue("room-a")
			if err != nil {
				return
			}
			if _, c := g.Consume(v); c {
				ok.Add(1)
			}
			if _, c := g.Consume(v); c {
				t.Error("double consume")
			}
		}()
	}
	wg.Wait()
	if ok.Load() == 0 || g.Len() != 0 {
		t.Fatalf("consumed=%d len=%d", ok.Load(), g.Len())
	}
}

func TestMattermostJoinGrantFullStoreRefuses(t *testing.T) {
	e := t24New(t)
	live := make([]string, 0, joinGrantPerRoomMax)
	for i := 0; i < joinGrantPerRoomMax; i++ {
		v, err := e.grants.Issue("room-a")
		if err != nil {
			t.Fatal(err)
		}
		live = append(live, v)
	}
	tok, _, _ := e.tokens.IssueMattermostRoomToken("room-a")
	w := e.do(t24Join(tok, ""))
	if w.Code != http.StatusServiceUnavailable || !strings.Contains(w.Body.String(), `"server.busy"`) || len(w.Result().Cookies()) != 0 {
		t.Fatalf("status %d body %s", w.Code, w.Body.String())
	}
	for _, v := range live {
		if room, ok := e.grants.Consume(v); !ok || room != "room-a" {
			t.Fatal("a legitimate grant was evicted")
		}
	}
	g := NewJoinGrants(nil)
	for i := 0; i < joinGrantMax; i++ {
		if _, err := g.Issue("r" + strconv.Itoa(i/10)); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := g.Issue("new"); !errors.Is(err, ErrGrantsFull) || g.Len() != joinGrantMax {
		t.Fatalf("global cap: err=%v len=%d", err, g.Len())
	}
}
