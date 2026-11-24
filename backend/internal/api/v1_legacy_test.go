package api_test

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/api"
	"github.com/E2BRAdvisory/aedes/backend/internal/api/apitest"
	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

const (
	t17Key  = "key-t17-0123456789abcdef0123456789abcdef"
	t17Root = "t17-root-secret-0123456789abcdef0123456789abcdef"
	t17Base = "https://meet.example.test"
)

type t17Dir struct {
	rooms []room.RoomSummary
	err   error
}

func (d *t17Dir) Snapshot(context.Context) ([]room.RoomSummary, error) { return d.rooms, d.err }
func (d *t17Dir) IsActive(context.Context, string) bool                { return false }
func (d *t17Dir) IsMember(string, string) bool                         { return false }

type t17Env struct {
	rt         *api.Router
	dir        *t17Dir
	jwt        *auth.PeerJWT
	settings   api.LegacySettings
	session    bool
	deps       api.LegacyDeps
	registered bool
}

type t17Opt func(*t17Env, *config.APIConfig)

func t17New(t *testing.T, opts ...t17Opt) *t17Env {
	t.Helper()
	e := &t17Env{dir: &t17Dir{}, settings: api.LegacySettings{PublicURL: t17Base, ShowActiveRooms: true, ActiveRoomsAuth: "public"}}
	cfg := config.APIConfig{Enabled: true, Keys: config.APIKeys{{Name: "k", Key: config.Secret(t17Key)}}}
	for _, o := range opts {
		o(e, &cfg)
	}
	kr, err := auth.NewKeyring(config.Secret(t17Root))
	if err != nil {
		t.Fatal(err)
	}
	e.jwt, err = auth.NewPeerJWT(config.AuthConfig{
		JWT:   config.JWTConfig{Audience: "aedes", TTL: config.Duration(time.Hour)},
		Token: config.TokenConfig{MaxTTL: config.Duration(7 * 24 * time.Hour)},
	}, kr)
	if err != nil {
		t.Fatal(err)
	}
	e.rt = api.NewRouter(api.Options{Guard: api.NewGuard(cfg, slog.New(slog.DiscardHandler))})
	e.deps = api.LegacyDeps{
		Directory: e.dir, Settings: func() api.LegacySettings { return e.settings }, JWT: e.jwt,
		SessionAuth: func(*http.Request) bool { return e.session },
		Logger:      slog.New(slog.DiscardHandler),
		Now:         func() time.Time { return time.Date(2026, 11, 16, 10, 0, 0, 0, time.UTC) },
	}
	return e
}

func (e *t17Env) register() { e.registered = true; api.RegisterLegacyV1(e.rt, e.deps) }

type t17Resp struct {
	*httptest.ResponseRecorder
}

func (e *t17Env) do(method, path, body string, key bool, hdr ...string) t17Resp {
	e.register2()
	var rd io.Reader
	if body != "" {
		rd = strings.NewReader(body)
	}
	req := httptest.NewRequest(method, path, rd)
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	if key {
		req.Header.Set("Authorization", t17Key)
	}
	for i := 0; i+1 < len(hdr); i += 2 {
		req.Header.Set(hdr[i], hdr[i+1])
	}
	w := httptest.NewRecorder()
	e.rt.Handler().ServeHTTP(w, req)
	return t17Resp{w}
}

func (e *t17Env) register2() {
	if !e.registered {
		e.registered = true
		e.register()
	}
}

func (r t17Resp) json(t *testing.T) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal(r.Body.Bytes(), &m); err != nil {
		t.Fatalf("body %q: %v", r.Body.String(), err)
	}
	return m
}

func (r t17Resp) code(t *testing.T) string {
	t.Helper()
	m := r.json(t)
	if m["error"] == nil || m["error"] != m["message"] {
		t.Errorf("legacy error mirror missing: %v", m)
	}
	s, _ := m["code"].(string)
	return s
}

func t17Rooms(rs ...room.RoomSummary) t17Opt {
	return func(e *t17Env, _ *config.APIConfig) { e.dir.rooms = rs }
}

func TestV1LegacyAuth(t *testing.T) {
	e := t17New(t)
	e.register()
	apitest.RequireLegacyAuth(t, e.rt, "/api/v1/activeRooms")
	n := 0
	for _, r := range e.rt.Routes() {
		if strings.HasPrefix(r.Pattern, "/api/v1/") && !strings.Contains(r.Pattern, "docs") && !strings.Contains(r.Pattern, "openapi") {
			n++
		}
	}
	if n != 6 {
		t.Errorf("legacy routes = %d, want 6", n)
	}
}

func TestV1Stats(t *testing.T) {
	e := t17New(t, t17Rooms(
		room.RoomSummary{ID: "alpha", Members: 3},
		room.RoomSummary{ID: "idle", Members: 0},
		room.RoomSummary{ID: "alpha~b1-0123456789ab", Members: 2, Breakout: true},
		room.RoomSummary{ID: "beta", Busy: true},
	))
	w := e.do("GET", "/api/v1/stats", "", true)
	if w.Code != 200 {
		t.Fatal(w.Code, w.Body.String())
	}
	m := w.json(t)
	if m["success"] != true || m["timestamp"] != "2026-11-16T10:00:00Z" || m["totalRooms"] != 2.0 || m["totalPeers"] != 5.0 {
		t.Errorf("stats = %v", m)
	}
	if w.Header().Get("Cache-Control") != "no-store" {
		t.Error("stats must be no-store")
	}
	for _, leak := range []string{"alpha", "beta", "idle"} {
		if strings.Contains(w.Body.String(), leak) {
			t.Errorf("stats leaks room id %q", leak)
		}
	}
	if w := e.do("GET", "/api/v1/stats", "", false); w.Code != 401 || w.code(t) != "auth.invalid_api_key" {
		t.Errorf("no key: %d", w.Code)
	}
}

// A busy hub is still a room with peers: the directory fills its member count from the
// lock-free snapshot and stats must count it (P2-T27).
func TestV1StatsCountsThePeersOfABusyRoom(t *testing.T) {
	e := t17New(t, t17Rooms(
		room.RoomSummary{ID: "alpha", Members: 3},
		room.RoomSummary{ID: "beta", Busy: true, Members: 3},
		room.RoomSummary{ID: "gamma", Busy: true},
	))
	w := e.do("GET", "/api/v1/stats", "", true)
	if w.Code != 200 {
		t.Fatal(w.Code, w.Body.String())
	}
	if m := w.json(t); m["totalRooms"] != 3.0 || m["totalPeers"] != 6.0 {
		t.Errorf("stats = %v, want 3 rooms and 6 peers", m)
	}
}

func TestV1StatsEmptyAndFailing(t *testing.T) {
	e := t17New(t)
	if m := e.do("GET", "/api/v1/stats", "", true).json(t); m["totalRooms"] != 0.0 || m["totalPeers"] != 0.0 {
		t.Errorf("empty = %v", m)
	}
	e.dir.err = errors.New("hub exploded with secret detail")
	w := e.do("GET", "/api/v1/stats", "", true)
	if w.Code != 503 || w.code(t) != "server.busy" || strings.Contains(w.Body.String(), "secret detail") {
		t.Errorf("failing directory: %d %s", w.Code, w.Body.String())
	}
	e2 := t17New(t)
	e2.deps.Directory = nil
	if w := e2.do("GET", "/api/v1/stats", "", true); w.Code != 200 {
		t.Errorf("nil directory: %d", w.Code)
	}
}

func TestV1DisabledEndpoints(t *testing.T) {
	e := t17New(t, func(_ *t17Env, c *config.APIConfig) { c.Disabled = []string{"token", "meetings", "stats"} })
	for _, rq := range [][2]string{{"POST", "/api/v1/token"}, {"GET", "/api/v1/meetings"}, {"GET", "/api/v1/stats"}} {
		w := e.do(rq[0], rq[1], `{"username":"a"}`, true)
		if w.Code != 403 || w.code(t) != "api.endpoint_disabled" {
			t.Errorf("%v: %d", rq, w.Code)
		}
	}
	if w := e.do("POST", "/api/v1/meeting", "", true); w.Code != 200 {
		t.Errorf("meeting: %d", w.Code)
	}
}

func t17Claims(t *testing.T, tok string) map[string]any {
	t.Helper()
	parts := strings.Split(tok, ".")
	if len(parts) != 3 {
		t.Fatalf("token %q", tok)
	}
	raw, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	return m
}

func TestV1TokenNoHostUsers(t *testing.T) {
	e := t17New(t)
	w := e.do("POST", "/api/v1/token", `{"username":"alice","password":"hunter2-secret","presenter":true,"expire":"30m"}`, true)
	if w.Code != 200 {
		t.Fatal(w.Code, w.Body.String())
	}
	tok, _ := w.json(t)["token"].(string)
	if w.Header().Get("Cache-Control") != "no-store" {
		t.Error("token response must be no-store")
	}
	c := t17Claims(t, tok)
	if c["sub"] != "alice" || c["presenter"] != true || c["scope"] == nil || c["jti"] == nil {
		t.Errorf("claims = %v", c)
	}
	if exp, iat := c["exp"].(float64), c["iat"].(float64); exp-iat != 1800 {
		t.Errorf("ttl = %v", exp-iat)
	}
	if strings.Contains(string(mustDecode(t, strings.Split(tok, ".")[1])), "hunter2") {
		t.Error("password embedded in the token")
	}
	p, _, err := e.jwt.Verify(tok)
	if err != nil || p.Subject == "" || !p.Presenter {
		t.Errorf("verify: %v %+v", err, p)
	}
}

func mustDecode(t *testing.T, s string) []byte {
	t.Helper()
	b, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestV1TokenValidation(t *testing.T) {
	e := t17New(t)
	cases := []struct {
		name, body string
		status     int
		code       string
	}{
		{"missing username", `{}`, 422, "api.validation_failed"},
		{"empty username", `{"username":""}`, 422, "api.validation_failed"},
		{"control username", `{"username":"a\u0000b"}`, 422, "api.validation_failed"},
		{"long username", `{"username":"` + strings.Repeat("a", 255) + `"}`, 422, "api.validation_failed"},
		{"long password", `{"username":"a","password":"` + strings.Repeat("p", 257) + `"}`, 422, "api.validation_failed"},
		{"bad expire", `{"username":"a","expire":"1w"}`, 422, "api.validation_failed"},
		{"negative expire", `{"username":"a","expire":"-1h"}`, 422, "api.validation_failed"},
		{"bad room pattern", `{"username":"a","rooms":["bad room"]}`, 422, "api.validation_failed"},
		{"unknown field", `{"username":"a","admin":true}`, 400, "api.bad_request"},
		{"not json", `nope`, 400, "api.bad_request"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			w := e.do("POST", "/api/v1/token", c.body, true)
			if w.Code != c.status || w.code(t) != c.code {
				t.Errorf("%d %s", w.Code, w.Body.String())
			}
		})
	}
	req := httptest.NewRequest("POST", "/api/v1/token", strings.NewReader(`{"username":"a"}`))
	req.Header.Set("Authorization", t17Key)
	req.Header.Set("Content-Type", "text/plain")
	e.register2()
	rec := httptest.NewRecorder()
	e.rt.Handler().ServeHTTP(rec, req)
	if rec.Code != 415 {
		t.Errorf("content type: %d", rec.Code)
	}
}

func TestV1TokenMaxTTLClamp(t *testing.T) {
	e := t17New(t)
	w := e.do("POST", "/api/v1/token", `{"username":"alice","expire":"9999d"}`, true)
	c := t17Claims(t, w.json(t)["token"].(string))
	if d := c["exp"].(float64) - c["iat"].(float64); d != 7*24*3600 {
		t.Errorf("ttl = %v, want clamp to 7d", d)
	}
}

func t17Hosts(t *testing.T, pool bool) func(*t17Env, *config.APIConfig) {
	return func(e *t17Env, _ *config.APIConfig) {
		h, err := auth.LoadHostUsers(config.HostUsers{
			{Username: "alice", Password: "alice-password-1", DisplayName: "Alice A", AllowedRooms: []string{"ops-*"}},
		}, auth.WithHashCost(4))
		if err != nil {
			t.Fatal(err)
		}
		e.deps.Hosts = h
		e.deps.Limiter = auth.NewAttemptLimiter()
		e.deps.ClientIP = func(*http.Request) (netip.Addr, bool) { return netip.MustParseAddr("203.0.113.9"), true }
		if pool {
			p := auth.NewBcryptWorkerPool(context.Background(), auth.WithPoolCost(4))
			t.Cleanup(p.Close)
			e.deps.Pool = p
		}
	}
}

func TestV1TokenHostUsers(t *testing.T) {
	for _, pool := range []bool{true, false} {
		e := t17New(t)
		t17Hosts(t, pool)(e, nil)
		ok := e.do("POST", "/api/v1/token", `{"username":"ALICE","password":"alice-password-1","rooms":["ops-1"]}`, true)
		if ok.Code != 200 {
			t.Fatalf("pool=%v: %d %s", pool, ok.Code, ok.Body.String())
		}
		c := t17Claims(t, ok.json(t)["token"].(string))
		if c["sub"] != "alice" || c["name"] != "Alice A" || len(c["rooms"].([]any)) != 1 || c["rooms"].([]any)[0] != "ops-1" {
			t.Errorf("claims = %v", c)
		}
		// Default rooms are the host user's, never wider.
		c = t17Claims(t, e.do("POST", "/api/v1/token", `{"username":"alice","password":"alice-password-1"}`, true).json(t)["token"].(string))
		if r := c["rooms"].([]any); len(r) != 1 || r[0] != "ops-*" {
			t.Errorf("default rooms = %v", r)
		}
		for name, body := range map[string]string{
			"wrong password": `{"username":"alice","password":"nope"}`,
			"unknown user":   `{"username":"mallory","password":"alice-password-1"}`,
			"no password":    `{"username":"alice"}`,
		} {
			w := e.do("POST", "/api/v1/token", body, true)
			if w.Code != 401 || w.code(t) != "auth.login_failed" {
				t.Errorf("%s: %d %s", name, w.Code, w.Body.String())
			}
		}
		w := e.do("POST", "/api/v1/token", `{"username":"alice","password":"alice-password-1","rooms":["*"]}`, true)
		if w.Code != 422 {
			t.Errorf("wider rooms: %d %s", w.Code, w.Body.String())
		}
		if strings.Contains(w.Body.String(), "alice-password-1") {
			t.Error("password echoed")
		}
	}
}

func TestV1TokenWithoutIssuerIsDisabled(t *testing.T) {
	e := t17New(t)
	e.deps.JWT = nil
	if w := e.do("POST", "/api/v1/token", `{"username":"a"}`, true); w.Code != 403 {
		t.Errorf("%d", w.Code)
	}
}

func TestV1Meetings(t *testing.T) {
	e := t17New(t, t17Rooms(
		room.RoomSummary{ID: "zeta", Members: 1},
		room.RoomSummary{ID: "alpha", Members: 4, Lobby: 2},
		room.RoomSummary{ID: "busy", Busy: true},
		room.RoomSummary{ID: "idle"},
		room.RoomSummary{ID: "alpha~b2-0123456789ab", Members: 1, Breakout: true},
	))
	w := e.do("GET", "/api/v1/meetings", "", true)
	if w.Code != 200 || w.Header().Get("Cache-Control") != "no-store" || w.Header().Get("X-Total-Count") != "3" {
		t.Fatal(w.Code, w.Header())
	}
	ms := w.json(t)["meetings"].([]any)
	if len(ms) != 3 {
		t.Fatalf("meetings = %v", ms)
	}
	first := ms[0].(map[string]any)
	if first["roomId"] != "alpha" || first["peerCount"] != 4.0 || first["peers"] == nil {
		t.Errorf("first = %v", first)
	}
	if b := ms[1].(map[string]any); b["roomId"] != "busy" || b["busy"] != true {
		t.Errorf("busy room not reported: %v", b)
	}
	for _, k := range []string{"password", "hash", "lock", "token", "secret"} {
		if strings.Contains(strings.ToLower(w.Body.String()), k) {
			t.Errorf("meetings mention %q", k)
		}
	}
	lm := e.do("GET", "/api/v1/meetings?format=legacy-map", "", true).json(t)["meetings"].(map[string]any)
	if _, ok := lm["alpha"].(map[string]any); !ok || len(lm) != 3 {
		t.Errorf("legacy-map = %v", lm)
	}
	pg := e.do("GET", "/api/v1/meetings?limit=1&offset=1", "", true).json(t)["meetings"].([]any)
	if len(pg) != 1 || pg[0].(map[string]any)["roomId"] != "busy" {
		t.Errorf("page = %v", pg)
	}
	for _, q := range []string{"format=xml", "limit=0", "limit=100000", "offset=-1", "limit=x"} {
		if w := e.do("GET", "/api/v1/meetings?"+q, "", true); w.Code != 400 || w.code(t) != "api.bad_request" {
			t.Errorf("%s: %d", q, w.Code)
		}
	}
	empty := t17New(t)
	if ms := empty.do("GET", "/api/v1/meetings", "", true).json(t)["meetings"].([]any); len(ms) != 0 {
		t.Errorf("empty = %v", ms)
	}
}

func TestV1Meeting(t *testing.T) {
	e := t17New(t)
	seen := map[string]bool{}
	for range 20 {
		w := e.do("POST", "/api/v1/meeting", "", true, "Host", "evil.example")
		if w.Code != 200 {
			t.Fatal(w.Code)
		}
		u := w.json(t)["meeting"].(string)
		id, ok := strings.CutPrefix(u, t17Base+"/join/")
		if !ok {
			t.Fatalf("meeting url %q not from public_url", u)
		}
		if !protocol.IsMainRoomID(id) || len(id) != 36 || seen[id] {
			t.Errorf("room id %q invalid or repeated", id)
		}
		seen[id] = true
	}
	e.settings.PublicURL = ""
	if w := e.do("POST", "/api/v1/meeting", "", true, "Host", "evil.example"); w.Code != 500 || strings.Contains(w.Body.String(), "evil") {
		t.Errorf("no public url: %d %s", w.Code, w.Body.String())
	}
	e.settings.PublicURL = t17Base + "/"
	if u := e.do("POST", "/api/v1/meeting", "", true).json(t)["meeting"].(string); strings.Contains(u, "//join") {
		t.Errorf("double slash: %s", u)
	}
}

func t17Join(t *testing.T, e *t17Env, body string) (url.Values, string) {
	t.Helper()
	w := e.do("POST", "/api/v1/join", body, true)
	if w.Code != 200 {
		t.Fatalf("%d %s", w.Code, w.Body.String())
	}
	raw := w.json(t)["join"].(string)
	u, err := url.Parse(raw)
	if err != nil || u.Scheme+"://"+u.Host != t17Base || u.Path != "/join" {
		t.Fatalf("join url %q: %v", raw, err)
	}
	q, err := url.ParseQuery(u.RawQuery)
	if err != nil {
		t.Fatal(err)
	}
	return q, raw
}

func TestV1Join(t *testing.T) {
	e := t17New(t)
	q, raw := t17Join(t, e, `{"room":"project alpha","name":"Al & Bo=#1","avatar":"https://img.example.org/a.png","audio":true,"notify":true,"duration":"01:30:00","noiseSuppression":false}`)
	want := map[string]string{
		"room": "project-alpha", "name": "Al & Bo=#1", "avatar": "https://img.example.org/a.png", "audio": "true", "video": "false",
		"screen": "false", "chat": "false", "hide": "false", "notify": "true", "duration": "01:30:00", "noiseSuppression": "false",
	}
	for k, v := range want {
		if q.Get(k) != v {
			t.Errorf("%s = %q, want %q", k, q.Get(k), v)
		}
	}
	if q.Has("token") || len(q) != len(want) {
		t.Errorf("query = %v", q)
	}
	if !strings.HasPrefix(raw, t17Base+"/join?room=project-alpha&name=") || strings.Contains(raw, "#") {
		t.Errorf("raw = %s", raw)
	}
	if i, j := strings.Index(raw, "&audio="), strings.Index(raw, "&duration="); i < 0 || j < i {
		t.Errorf("parameter order: %s", raw)
	}
}

func TestV1JoinDefaults(t *testing.T) {
	e := t17New(t)
	for _, body := range []string{"", `{}`} {
		q, _ := t17Join(t, e, body)
		if !protocol.IsMainRoomID(q.Get("room")) || !strings.HasPrefix(q.Get("name"), "User-") || len(q.Get("name")) != 11 ||
			q.Get("avatar") != "false" || q.Get("duration") != "unlimited" || q.Has("noiseSuppression") || q.Has("token") {
			t.Errorf("defaults = %v", q)
		}
	}
}

func TestV1JoinValidation(t *testing.T) {
	e := t17New(t)
	cases := []struct {
		name, body string
		status     int
		code       string
	}{
		{"reserved room", `{"room":"api"}`, 400, "room.invalid_id"},
		{"reserved case", `{"room":"JOIN"}`, 400, "room.invalid_id"},
		{"dots", `{"room":"a..b"}`, 400, "room.invalid_id"},
		{"slash", `{"room":"a/b"}`, 400, "room.invalid_id"},
		{"query injection", `{"room":"a&token=x"}`, 400, "room.invalid_id"},
		{"too long", `{"room":"` + strings.Repeat("a", 65) + `"}`, 400, "room.invalid_id"},
		{"blank name", `{"name":"   "}`, 422, "api.validation_failed"},
		{"too long name", `{"name":"` + strings.Repeat("n", 255) + `"}`, 422, "api.validation_failed"},
		{"avatar true", `{"avatar":true}`, 422, "api.validation_failed"},
		{"avatar http", `{"avatar":"http://img.example.org/a.png"}`, 422, "api.validation_failed"},
		{"avatar js", `{"avatar":"javascript:alert(1)"}`, 422, "api.validation_failed"},
		{"avatar private", `{"avatar":"https://127.0.0.1/a.png"}`, 422, "api.validation_failed"},
		{"avatar number", `{"avatar":3}`, 422, "api.validation_failed"},
		{"duration", `{"duration":"100:00:00"}`, 422, "api.validation_failed"},
		{"duration minutes", `{"duration":"01:60:00"}`, 422, "api.validation_failed"},
		{"duration word", `{"duration":"forever"}`, 422, "api.validation_failed"},
		{"bool as string", `{"audio":"yes"}`, 400, "api.bad_request"},
		{"unknown", `{"password":"x"}`, 400, "api.bad_request"},
		{"token bad expire", `{"token":{"username":"a","expire":"x"}}`, 422, "api.validation_failed"},
		{"token no username", `{"token":{}}`, 422, "api.validation_failed"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			w := e.do("POST", "/api/v1/join", c.body, true)
			if w.Code != c.status || w.code(t) != c.code {
				t.Errorf("%d %s", w.Code, w.Body.String())
			}
		})
	}
	q, _ := t17Join(t, e, `{"duration":"99:59:59"}`)
	if q.Get("duration") != "99:59:59" {
		t.Errorf("max duration refused")
	}
}

func TestV1JoinToken(t *testing.T) {
	e := t17New(t)
	q, raw := t17Join(t, e, `{"room":"ops-1","token":{"username":"alice","presenter":true,"expire":"1h"}}`)
	tok := q.Get("token")
	if !strings.HasSuffix(raw, "&token="+url.QueryEscape(tok)) {
		t.Errorf("token must be the last parameter")
	}
	p, _, err := e.jwt.Verify(tok)
	if err != nil || !p.Presenter {
		t.Fatalf("verify: %v %+v", err, p)
	}
	if rooms := t17Claims(t, tok)["rooms"].([]any); len(rooms) != 1 || rooms[0] != "ops-1" {
		t.Errorf("token not bound to the room: %v", rooms)
	}
	// Host users: credentials checked, room must be allowed, password never in the URL.
	h := t17New(t)
	t17Hosts(t, true)(h, nil)
	_, raw = t17Join(t, h, `{"room":"ops-9","token":{"username":"alice","password":"alice-password-1"}}`)
	if strings.Contains(raw, "alice-password-1") {
		t.Error("password in the join URL")
	}
	if w := h.do("POST", "/api/v1/join", `{"room":"ops-9","token":{"username":"alice","password":"bad"}}`, true); w.Code != 401 || w.code(t) != "auth.login_failed" {
		t.Errorf("bad credentials: %d", w.Code)
	}
	if w := h.do("POST", "/api/v1/join", `{"room":"other","token":{"username":"alice","password":"alice-password-1"}}`, true); w.Code != 422 {
		t.Errorf("room outside allow-list: %d %s", w.Code, w.Body.String())
	}
	if w := h.do("POST", "/api/v1/join", `{"room":"ops-9","token":{"username":"alice","password":"alice-password-1"}}`, false); w.Code != 401 {
		t.Errorf("no key: %d", w.Code)
	}
}

func TestV1ActiveRooms(t *testing.T) {
	rooms := t17Rooms(
		room.RoomSummary{ID: "small", Members: 1},
		room.RoomSummary{ID: "big", Members: 5},
		room.RoomSummary{ID: "mid-b", Members: 2},
		room.RoomSummary{ID: "mid-a", Members: 2},
		room.RoomSummary{ID: "idle"},
		room.RoomSummary{ID: "big~b1-0123456789ab", Members: 3, Breakout: true},
	)
	e := t17New(t, rooms)
	w := e.do("GET", "/api/v1/activeRooms", "", false)
	if w.Code != 200 || w.Header().Get("Cache-Control") != "no-store" || w.Header().Get("X-Total-Count") != "4" {
		t.Fatal(w.Code, w.Body.String())
	}
	var got struct {
		ActiveRooms []struct {
			ID, Join string
			Peers    int
		} `json:"activeRooms"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	var ids []string
	for _, r := range got.ActiveRooms {
		ids = append(ids, r.ID)
		if r.Join != t17Base+"/join/"+r.ID {
			t.Errorf("join = %s", r.Join)
		}
	}
	if strings.Join(ids, ",") != "big,mid-a,mid-b,small" || got.ActiveRooms[0].Peers != 5 {
		t.Errorf("rooms = %v", ids)
	}
	pg := e.do("GET", "/api/v1/activeRooms?limit=2&offset=1", "", false).json(t)["activeRooms"].([]any)
	if len(pg) != 2 || pg[0].(map[string]any)["id"] != "mid-a" {
		t.Errorf("page = %v", pg)
	}
	if w := e.do("GET", "/api/v1/activeRooms?limit=501", "", false); w.Code != 400 {
		t.Errorf("limit cap: %d", w.Code)
	}
	if w := e.do("GET", "/api/v1/activeRooms?offset=99", "", false); w.Code != 200 || len(w.json(t)["activeRooms"].([]any)) != 0 {
		t.Errorf("offset past end: %d", w.Code)
	}
}

func TestV1ActiveRoomsGating(t *testing.T) {
	e := t17New(t, t17Rooms(room.RoomSummary{ID: "a", Members: 1}))
	e.settings.ShowActiveRooms = false
	if w := e.do("GET", "/api/v1/activeRooms", "", false); w.Code != 403 || w.code(t) != "api.endpoint_disabled" {
		t.Errorf("show_active_rooms=false: %d", w.Code)
	}
	e.settings.ShowActiveRooms = true
	e.settings.ActiveRoomsAuth = "required"
	// Required auth answers 401 before saying anything about the configuration.
	e.settings.ShowActiveRooms = false
	if w := e.do("GET", "/api/v1/activeRooms", "", false); w.Code != 401 {
		t.Errorf("required, disabled, anonymous: %d", w.Code)
	}
	e.settings.ShowActiveRooms = true
	if w := e.do("GET", "/api/v1/activeRooms", "", false); w.Code != 401 || w.code(t) != "auth.unauthorized" {
		t.Errorf("required, anonymous: %d", w.Code)
	}
	if w := e.do("GET", "/api/v1/activeRooms", "", true, "Authorization", "wrong"); w.Code != 401 {
		t.Errorf("required, wrong key: %d", w.Code)
	}
	if w := e.do("GET", "/api/v1/activeRooms", "", true); w.Code != 200 {
		t.Errorf("required, key: %d", w.Code)
	}
	e.session = true
	if w := e.do("GET", "/api/v1/activeRooms", "", false); w.Code != 200 {
		t.Errorf("required, session: %d", w.Code)
	}
	e.deps.SessionAuth = nil
	e2 := t17New(t)
	e2.settings.ActiveRoomsAuth = "required"
	e2.deps.SessionAuth = nil
	if w := e2.do("GET", "/api/v1/activeRooms", "", false); w.Code != 401 {
		t.Errorf("no session hook: %d", w.Code)
	}
}

func TestV1ActiveRoomsDisabledByList(t *testing.T) {
	e := t17New(t, func(_ *t17Env, c *config.APIConfig) { c.Disabled = []string{"activeRooms"} })
	if w := e.do("GET", "/api/v1/activeRooms", "", false); w.Code != 403 {
		t.Errorf("%d", w.Code)
	}
}

func TestV1JoinLongNameTruncated(t *testing.T) {
	e := t17New(t)
	for _, n := range []int{100, 254} {
		q, _ := t17Join(t, e, `{"name":"`+strings.Repeat("é", n)+`"}`)
		if got := []rune(q.Get("name")); len(got) != protocol.DisplayNameMaxLen {
			t.Errorf("n=%d: name has %d code points, want %d", n, len(got), protocol.DisplayNameMaxLen)
		}
	}
	q, _ := t17Join(t, e, `{"name":"`+strings.Repeat("a", 63)+`x\u0323bcd"}`)
	if r := []rune(q.Get("name")); len(r) != 63 {
		t.Errorf("orphan combining mark kept: %d", len(r))
	}
}

func TestV1TokenZeroExpire(t *testing.T) {
	e := t17New(t)
	w := e.do("POST", "/api/v1/token", `{"username":"a","expire":"0h"}`, true)
	if w.Code != 200 {
		t.Fatal(w.Code, w.Body.String())
	}
	c := t17Claims(t, w.json(t)["token"].(string))
	if c["exp"].(float64)-c["iat"].(float64) != 1 {
		t.Errorf("0h should be the 1 s minimum: %v", c)
	}
}

func TestV1JoinChunkedEmptyBody(t *testing.T) {
	e := t17New(t)
	e.register()
	req := httptest.NewRequest("POST", "/api/v1/join", io.NopCloser(strings.NewReader("")))
	req.ContentLength = -1
	req.Header.Set("Authorization", t17Key)
	w := httptest.NewRecorder()
	e.rt.Handler().ServeHTTP(w, req)
	if w.Code != 200 {
		t.Fatalf("empty chunked body: %d %s", w.Code, w.Body.String())
	}
	req = httptest.NewRequest("POST", "/api/v1/join", io.NopCloser(strings.NewReader(`{"room":"chunky"}`)))
	req.ContentLength = -1
	req.Header.Set("Authorization", t17Key)
	req.Header.Set("Content-Type", "application/json")
	w = httptest.NewRecorder()
	e.rt.Handler().ServeHTTP(w, req)
	if w.Code != 200 || !strings.Contains(w.Body.String(), "room=chunky") {
		t.Fatalf("non-empty chunked body: %d %s", w.Code, w.Body.String())
	}
}

func TestV1HostCredentialLimits(t *testing.T) {
	bad := `{"username":"alice","password":"nope"}`
	good := `{"username":"alice","password":"alice-password-1"}`
	e := t17New(t)
	t17Hosts(t, true)(e, nil)
	for i := range 5 {
		if w := e.do("POST", "/api/v1/token", bad, true); w.Code != 401 {
			t.Fatalf("attempt %d: %d", i, w.Code)
		}
	}
	w := e.do("POST", "/api/v1/token", bad, true)
	if w.Code != 429 || w.code(t) != "rate.limited" || w.Header().Get("Retry-After") == "" {
		t.Fatalf("sixth attempt: %d %s", w.Code, w.Body.String())
	}
	if w := e.do("POST", "/api/v1/join", `{"token":`+good+`}`, true); w.Code != 429 {
		t.Errorf("join shares the budget, even with the right password once blocked: %d", w.Code)
	}

	// Success resets the budget.
	e = t17New(t)
	t17Hosts(t, true)(e, nil)
	for range 4 {
		e.do("POST", "/api/v1/token", bad, true)
	}
	if w := e.do("POST", "/api/v1/token", good, true); w.Code != 200 {
		t.Fatal(w.Code)
	}
	for i := range 5 {
		if w := e.do("POST", "/api/v1/token", bad, true); w.Code != 401 {
			t.Fatalf("after reset, attempt %d: %d", i, w.Code)
		}
	}

	// A saturated pool refunds the attempt.
	e = t17New(t)
	t17Hosts(t, false)(e, nil)
	e.deps.Pool = t17FullPool{}
	for range 8 {
		if w := e.do("POST", "/api/v1/token", bad, true); w.Code != 503 {
			t.Fatalf("saturated pool: %d", w.Code)
		}
	}

	// Fail closed: no limiter, no client address.
	for name, mut := range map[string]func(*t17Env){
		"no limiter":   func(e *t17Env) { e.deps.Limiter = nil },
		"no client ip": func(e *t17Env) { e.deps.ClientIP = nil },
		"unknown ip": func(e *t17Env) {
			e.deps.ClientIP = func(*http.Request) (netip.Addr, bool) { return netip.Addr{}, false }
		},
	} {
		e = t17New(t)
		t17Hosts(t, true)(e, nil)
		mut(e)
		if w := e.do("POST", "/api/v1/token", good, true); w.Code != 403 || w.code(t) != "auth.forbidden" {
			t.Errorf("%s: %d %s", name, w.Code, w.Body.String())
		}
	}
	// Without host users nothing changes.
	e = t17New(t)
	if w := e.do("POST", "/api/v1/token", `{"username":"x"}`, true); w.Code != 200 {
		t.Errorf("no host users: %d", w.Code)
	}
}

type t17FullPool struct{}

func (t17FullPool) Verify(context.Context, []byte, []byte, func(bool)) bool { return false }
