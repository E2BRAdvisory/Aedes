package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"strings"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

type t18Dir map[string]bool

func (d t18Dir) Snapshot(context.Context) ([]room.RoomSummary, error) { return nil, nil }
func (d t18Dir) IsActive(_ context.Context, id string) bool           { return d[id] }
func (d t18Dir) IsMember(string, string) bool                         { return false }

type t18Env struct {
	h   http.Handler
	cfg *config.Config
}

// t18New builds a router whose shell echoes "shell <path>" so that tests see what was delegated.
func t18New(t *testing.T, mut func(*config.Config)) *t18Env {
	t.Helper()
	cfg := config.Default()
	if mut != nil {
		mut(cfg)
	}
	shell := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/join/") && !protocol.IsMainRoomID(strings.TrimPrefix(r.URL.Path, "/join/")) {
			w.WriteHeader(http.StatusNotFound)
		}
		_, _ = w.Write([]byte("shell " + r.URL.Path + "?" + r.URL.RawQuery))
	})
	rt := NewRouter(Options{Guard: NewGuard(config.APIConfig{}, nil)})
	if err := RegisterPageHelpers(rt, PageHelpersOptions{
		HasAsset:         func(string) bool { return false },
		ActiveMiddleware: []Middleware{func(h http.Handler) http.Handler { return h }},
		Config:           func() *config.Config { return cfg }, Directory: t18Dir{"live": true, "support": true}, Shell: shell,
	}); err != nil {
		t.Fatal(err)
	}
	return &t18Env{h: rt.Handler(), cfg: cfg}
}

func (e *t18Env) do(method, target, body string, hdr ...string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, target, strings.NewReader(body))
	if body != "" {
		r.Header.Set("Content-Type", "application/json")
	}
	for i := 0; i+1 < len(hdr); i += 2 {
		r.Header.Set(hdr[i], hdr[i+1])
	}
	w := httptest.NewRecorder()
	e.h.ServeHTTP(w, r)
	return w
}

func TestPagesRegisterRequiresDeps(t *testing.T) {
	rt := NewRouter(Options{Guard: NewGuard(config.APIConfig{}, nil)})
	if RegisterPageHelpers(rt, PageHelpersOptions{}) == nil {
		t.Fatal("want error without Config and Shell")
	}
	err := RegisterPageHelpers(rt, PageHelpersOptions{
		Config: func() *config.Config { return config.Default() }, Shell: http.NotFoundHandler(),
	})
	if err == nil || !strings.Contains(err.Error(), "ActiveMiddleware") {
		t.Fatalf("want error without ActiveMiddleware, got %v", err)
	}
}

func TestPagesRoomShortcut(t *testing.T) {
	e := t18New(t, nil)
	tests := []struct {
		path     string
		code     int
		location string
		shell    bool
	}{
		{"/demo-room", 302, "/join/demo-room", false},
		{"/Demo.Room_1", 302, "/join/Demo.Room_1", false},
		{"/login", 200, "", true}, // reserved: owned by its page
		{"/LOGIN", 200, "", true}, // reserved, case-insensitive
		{"/isRoomActive", 200, "", true},
		{"/robots.txt", 200, "", true},
		{"/a..b", 200, "", true},      // grammar violation: never redirected
		{"/-x", 200, "", true},        // must start alphanumeric
		{"/caf%C3%A9", 200, "", true}, // non-ASCII
		{"/" + strings.Repeat("a", 65), 200, "", true},
	}
	for _, tc := range tests {
		w := e.do("GET", tc.path, "")
		if w.Code != tc.code || w.Header().Get("Location") != tc.location {
			t.Errorf("%s: got %d %q, want %d %q", tc.path, w.Code, w.Header().Get("Location"), tc.code, tc.location)
		}
		if tc.shell != strings.HasPrefix(w.Body.String(), "shell ") && w.Code == 200 {
			t.Errorf("%s: shell delegation = %v", tc.path, !tc.shell)
		}
	}
}

func TestPagesReservedNeverRedirect(t *testing.T) {
	e := t18New(t, nil)
	for _, id := range protocol.ReservedRoomIDs {
		for _, p := range []string{"/" + id, "/" + strings.ToUpper(id)} {
			if id == "join" && p == "/join" {
				continue // /join without a query redirects to / by design
			}
			if w := e.do("GET", p, ""); w.Code == http.StatusFound {
				t.Errorf("%s redirected to %q", p, w.Header().Get("Location"))
			}
		}
	}
}

func TestJoinRouting(t *testing.T) {
	e := t18New(t, nil)
	tests := []struct {
		name, target string
		code         int
		location     string
		body         string
	}{
		{"no query", "/join", 302, "/", ""},
		{"query without room", "/join?name=x", 302, "/", ""},
		{"valid", "/join?room=demo&name=Ann", 200, "", "shell /join?room=demo&name=Ann"},
		{"token forwarded intact", "/join?room=demo&token=a.b-c_d", 200, "", "shell /join?room=demo&token=a.b-c_d"},
		{"spaces normalised", "/join?room=my%20room&token=a.b", 302, "/join?room=my-room&token=a.b", ""},
		{"plus normalised", "/join?name=x&room=my+room", 302, "/join?name=x&room=my-room", ""},
		{"reserved", "/join?room=login", 404, "", "shell /join/."},
		{"reserved case", "/join?room=ApI", 404, "", "shell /join/."},
		{"invalid grammar", "/join?room=a..b", 404, "", "shell /join/."},
		{"empty room", "/join?room=", 404, "", "shell /join/."},
		{"two rooms", "/join?room=a&room=b", 404, "", "shell /join/."},
		{"injection attempt", "/join?room=" + url.QueryEscape("a b\r\nX: y"), 404, "", "shell /join/."},
		{"bad escape", "/join?room=%zz", 404, "", "shell /join/."},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			w := e.do("GET", tc.target, "")
			if w.Code != tc.code || w.Header().Get("Location") != tc.location {
				t.Fatalf("got %d %q, want %d %q", w.Code, w.Header().Get("Location"), tc.code, tc.location)
			}
			if tc.body != "" && !strings.HasPrefix(w.Body.String(), tc.body) {
				t.Fatalf("body %q, want prefix %q", w.Body.String(), tc.body)
			}
			if tc.code == 404 && strings.Contains(w.Body.String(), "room=") {
				t.Fatal("404 page must not carry the query")
			}
		})
	}
}

func TestPagesIsRoomActive(t *testing.T) {
	protectedCfg := func(c *config.Config) { c.Access.HostProtected = true }
	tests := []struct {
		name, path, body string
		mut              func(*config.Config)
		code             int
		want             string // error code or "true"/"false"
	}{
		{"open deployment disabled", "/isRoomActive", `{"roomId":"live"}`, nil, 403, "api.endpoint_disabled"},
		{"host protected active", "/isRoomActive", `{"roomId":"live"}`, protectedCfg, 200, "true"},
		{"host protected idle", "/isRoomActive", `{"roomId":"idle"}`, protectedCfg, 200, "false"},
		{"user auth", "/isRoomActive", `{"roomId":"live"}`, func(c *config.Config) { c.Access.UserAuth = true }, 200, "true"},
		{"oidc", "/isRoomActive", `{"roomId":"live"}`, func(c *config.Config) { c.Auth.OIDC.Enabled = true }, 200, "true"},
		{"invalid id", "/isRoomActive", `{"roomId":"a..b"}`, protectedCfg, 400, "room.invalid_id"},
		{"reserved id", "/isRoomActive", `{"roomId":"login"}`, protectedCfg, 400, "room.invalid_id"},
		{"missing id", "/isRoomActive", `{}`, protectedCfg, 400, "room.invalid_id"},
		{"unknown field", "/isRoomActive", `{"roomId":"live","x":1}`, protectedCfg, 400, "api.bad_request"},
		{"not json", "/isRoomActive", `nope`, protectedCfg, 400, "api.bad_request"},
		{"widget configured active", "/isWidgetRoomActive", `{"roomId":"support"}`, func(c *config.Config) { c.Brand.Widget = config.StringMap{"room_id": "support"} }, 200, "true"},
		{"widget other room", "/isWidgetRoomActive", `{"roomId":"live"}`, func(c *config.Config) { c.Brand.Widget = config.StringMap{"room_id": "support"} }, 200, "false"},
		{"widget not configured", "/isWidgetRoomActive", `{"roomId":"support"}`, nil, 200, "false"},
		{"widget invalid id", "/isWidgetRoomActive", `{"roomId":"../x"}`, nil, 400, "room.invalid_id"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			e := t18New(t, tc.mut)
			w := e.do("POST", tc.path, tc.body)
			if w.Code != tc.code {
				t.Fatalf("status %d (%s), want %d", w.Code, w.Body.String(), tc.code)
			}
			var m map[string]any
			if err := json.Unmarshal(w.Body.Bytes(), &m); err != nil {
				t.Fatal(err)
			}
			if tc.code == 200 {
				if got := m["message"]; got != (tc.want == "true") {
					t.Fatalf("message = %v, want %s", got, tc.want)
				}
				if w.Header().Get("Cache-Control") != "no-store" {
					t.Fatalf("Cache-Control = %q", w.Header().Get("Cache-Control"))
				}
			} else if m["code"] != tc.want {
				t.Fatalf("code = %v, want %s", m["code"], tc.want)
			}
		})
	}
	if w := t18New(t, protectedCfg).do("POST", "/isRoomActive", `{"roomId":"live"}`, "Content-Type", "text/plain"); w.Code != 415 {
		t.Fatalf("text/plain: %d", w.Code)
	}
	if w := t18New(t, protectedCfg).do("POST", "/isRoomActive", `{"roomId":"`+strings.Repeat("a", 8192)+`"}`); w.Code != 413 {
		t.Fatalf("oversized body: %d", w.Code)
	}
}

func TestBrandETagAndCache(t *testing.T) {
	e := t18New(t, func(c *config.Config) {
		c.Brand.About = config.StringMap{"title": "About us"}
		c.Brand.AppSwitcher = config.StringMap{"x": "y"}
	})
	w := e.do("GET", "/brand", "")
	if w.Code != 200 || w.Header().Get("Cache-Control") != "no-cache" || w.Header().Get("ETag") == "" {
		t.Fatalf("got %d %v", w.Code, w.Header())
	}
	var m struct {
		Message struct {
			App         map[string]string `json:"app"`
			About       map[string]string `json:"about"`
			AppSwitcher map[string]string `json:"appSwitcher"`
		} `json:"message"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &m); err != nil {
		t.Fatal(err)
	}
	if m.Message.App["name"] != "Aedes" || m.Message.About["title"] != "About us" || m.Message.AppSwitcher["x"] != "y" {
		t.Fatalf("body %s", w.Body.String())
	}
	etag := w.Header().Get("ETag")
	if w2 := e.do("GET", "/brand", "", "If-None-Match", etag); w2.Code != 304 || w2.Body.Len() != 0 {
		t.Fatalf("revalidation: %d", w2.Code)
	}
	if w2 := e.do("GET", "/brand", "", "If-None-Match", `W/"other"`); w2.Code != 200 {
		t.Fatalf("stale etag: %d", w2.Code)
	}
	e.cfg.Brand.App.Name = "Other"
	if w2 := e.do("GET", "/brand", "", "If-None-Match", etag); w2.Code != 200 || w2.Header().Get("ETag") == etag {
		t.Fatal("ETag must change with the content")
	}
}

func TestBrandFalseWhenEmpty(t *testing.T) {
	e := t18New(t, func(c *config.Config) { c.Brand = config.BrandConfig{} })
	if w := e.do("GET", "/brand", ""); !strings.Contains(w.Body.String(), `"message":false`) {
		t.Fatalf("body %s", w.Body.String())
	}
}

func TestPagesButtons(t *testing.T) {
	e := t18New(t, nil)
	if w := e.do("GET", "/buttons", ""); !strings.Contains(w.Body.String(), `"message":false`) {
		t.Fatalf("no flags: %s", w.Body.String())
	}
	e = t18New(t, func(c *config.Config) {
		c.Buttons.Main = map[string]bool{"pip": true}
		c.Buttons.AI = map[string]bool{"showAIButton": false}
	})
	w := e.do("GET", "/buttons", "")
	var m struct {
		Message map[string]map[string]bool `json:"message"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &m); err != nil {
		t.Fatal(err)
	}
	if !m.Message["main"]["pip"] || m.Message["ai"]["showAIButton"] {
		t.Fatalf("body %s", w.Body.String())
	}
	for _, g := range []string{"main", "chat", "caption", "settings", "remote", "local", "whiteboard", "ai"} {
		if m.Message[g] == nil {
			t.Errorf("group %s missing", g)
		}
	}
	// The flags are a copy: mutating the result leaves the configuration alone.
	f := ButtonFlags(e.cfg.Buttons)
	f["main"]["pip"] = false
	if !e.cfg.Buttons.Main["pip"] {
		t.Fatal("ButtonFlags aliases the configuration")
	}
}

func TestPagesThemes(t *testing.T) {
	e := t18New(t, func(c *config.Config) { c.Themes.Default = "" })
	if w := e.do("GET", "/themes", ""); !strings.Contains(w.Body.String(), `"message":false`) {
		t.Fatalf("no themes: %s", w.Body.String())
	}
	e = t18New(t, func(c *config.Config) {
		c.Themes.Presets = map[string]config.StringMap{
			"dune":     {"--accent-primary": "#aabbcc", "--bg": "rgb(1, 2, 3)", "background": "red", "--x": "url(https://evil/x)", "--y": "red; } body { display:none"},
			"bad name": {"--a": "#fff"},
		}
		c.Themes.Custom = config.StringMap{"--accent-warn": "#c9a227", "--evil": "expression(1)"}
	})
	w := e.do("GET", "/themes", "")
	var m struct {
		Message themesView `json:"message"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &m); err != nil {
		t.Fatal(err)
	}
	d := m.Message.Presets["dune"]
	if len(d) != 2 || d["--accent-primary"] != "#aabbcc" || d["--bg"] != "rgb(1, 2, 3)" {
		t.Fatalf("preset %v", d)
	}
	if _, ok := m.Message.Presets["bad name"]; ok {
		t.Fatal("invalid preset name served")
	}
	if len(m.Message.Custom) != 1 || m.Message.Custom["--accent-warn"] != "#c9a227" {
		t.Fatalf("custom %v", m.Message.Custom)
	}
}

const p6t11StatsID = "7d9c2a40-1f7e-4c55-9a51-0d2f4b6e8a13"

func TestPagesStats(t *testing.T) {
	tests := []struct {
		name string
		st   config.StatsConfig
		want string
	}{
		{"disabled hides everything", config.StatsConfig{Src: "https://u.example/s.js", WebsiteID: p6t11StatsID}, `{"enabled":false}`},
		{"enabled", config.StatsConfig{Enabled: true, Src: "https://u.example/s.js", WebsiteID: p6t11StatsID}, `{"enabled":true,"src":"https://u.example/s.js","id":"` + p6t11StatsID + `"}`},
		{"no website id", config.StatsConfig{Enabled: true, Src: "https://u.example/s.js"}, `{"enabled":false}`},
		{"javascript src", config.StatsConfig{Enabled: true, Src: "javascript:alert(1)", WebsiteID: p6t11StatsID}, `{"enabled":false}`},
		{"website id is not a uuid", config.StatsConfig{Enabled: true, Src: "https://u.example/s.js", WebsiteID: "id1"}, `{"enabled":false}`}, // P6-T11
		{"wildcard host", config.StatsConfig{Enabled: true, Src: "https://*.example/s.js", WebsiteID: p6t11StatsID}, `{"enabled":false}`},     // P6-T11
		{"credentials in src", config.StatsConfig{Enabled: true, Src: "https://a:b@u.example/s.js", WebsiteID: p6t11StatsID}, `{"enabled":false}`},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			e := t18New(t, func(c *config.Config) { c.Stats = tc.st })
			if got := strings.TrimSpace(e.do("GET", "/stats", "").Body.String()); got != tc.want {
				t.Fatalf("got %s, want %s", got, tc.want)
			}
		})
	}
}

func TestPagesHeadAndMethods(t *testing.T) {
	e := t18New(t, nil)
	if w := e.do("HEAD", "/demo", ""); w.Code != 302 {
		t.Fatalf("HEAD shortcut: %d", w.Code)
	}
	if w := e.do("HEAD", "/brand", ""); w.Code != http.StatusMethodNotAllowed && w.Code != 200 {
		t.Fatalf("HEAD brand: %d", w.Code)
	}
	if w := e.do("POST", "/brand", "{}"); w.Code == 200 {
		t.Fatal("POST /brand must not succeed")
	}
}

func TestBrandServedWithOnlyMusicURL(t *testing.T) {
	e := t18New(t, func(c *config.Config) {
		c.Brand = config.BrandConfig{}
		c.Brand.Pages.WaitingRoom.MusicURL = "https://m.example/a.mp3"
	})
	if w := e.do("GET", "/brand", ""); !strings.Contains(w.Body.String(), "m.example/a.mp3") || strings.Contains(w.Body.String(), `"message":false`) {
		t.Fatalf("body %s", w.Body.String())
	}
}

func TestPagesETagLists(t *testing.T) {
	e := t18New(t, nil)
	etag := e.do("GET", "/brand", "").Header().Get("ETag")
	tests := []struct {
		inm  string
		code int
	}{
		{"*", 304},
		{`"nope", ` + etag, 304},
		{`W/"nope", W/` + etag, 304},
		{`"nope", W/"other"`, 200},
	}
	for _, tc := range tests {
		if w := e.do("GET", "/brand", "", "If-None-Match", tc.inm); w.Code != tc.code {
			t.Errorf("If-None-Match %q: %d, want %d", tc.inm, w.Code, tc.code)
		}
	}
}

func TestBrandZeroDetectionCoversEveryField(t *testing.T) {
	if !isZeroBrand(config.BrandConfig{}) {
		t.Fatal("zero value must be zero")
	}
	set := func(v reflect.Value) {
		switch v.Kind() {
		case reflect.String:
			v.SetString("x")
		case reflect.Bool:
			v.SetBool(true)
		case reflect.Int, reflect.Int64:
			v.SetInt(1)
		case reflect.Map:
			m := reflect.MakeMap(v.Type())
			m.SetMapIndex(reflect.ValueOf("k"), reflect.ValueOf("v"))
			v.Set(m)
		default:
			t.Fatalf("unsupported leaf kind %s: extend the test", v.Kind())
		}
	}
	n := 0
	var walk func(root, v reflect.Value, path string)
	walk = func(root, v reflect.Value, path string) {
		if v.Kind() == reflect.Struct {
			for i := 0; i < v.NumField(); i++ {
				walk(root, v.Field(i), path+"."+v.Type().Field(i).Name)
			}
			return
		}
		set(v)
		n++
		if isZeroBrand(root.Interface().(config.BrandConfig)) {
			t.Errorf("setting %s still reads as zero brand", path)
		}
		v.SetZero()
	}
	root := reflect.New(reflect.TypeOf(config.BrandConfig{})).Elem()
	walk(root, root, "Brand")
	if n == 0 {
		t.Fatal("no leaf visited")
	}
}
