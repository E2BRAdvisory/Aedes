package middleware

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
)

func TestRoomPathRedactor(t *testing.T) {
	red := RoomPathRedactor(func(s string) string { return "H(" + s + ")" })
	cases := map[string]string{
		"/":                     "/",
		"/secretroomslug":       "/H(secretroomslug)",
		"/secretroomslug/":      "/H(secretroomslug)/",
		"/join/secretroomslug":  "/join/H(secretroomslug)",
		"/JOIN/secretroomslug":  "/JOIN/H(secretroomslug)",
		"/mattermost/join/tok":  "/mattermost/join/H(tok)",
		"/slug/extra":           "/H(slug)/extra",
		"/api/v1/meetings":      "/api/v1/meetings",
		"/api/v1/ai/providers":  "/api/v1/ai/providers",
		"/assets/app.js":        "/assets/app.js",
		"/healthz":              "/healthz",
		"/ws":                   "/ws",
		"/robots.txt":           "/robots.txt",
		"/join":                 "/join",
		"/join/":                "/join/",
		"/mattermost":           "/mattermost",
		"/mattermost/join":      "/mattermost/join",
		"//slug":                "//H(slug)",
		"/join//slug":           "/join//H(slug)",
		"///slug/":              "///H(slug)/",
		"/mattermost/join//tok": "/mattermost/join//H(tok)",
		"":                      "",
		"relative":              "relative",
	}
	for in, want := range cases {
		if got := red(in); got != want {
			t.Errorf("redact(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestAccessLogHashesRoomSlugs(t *testing.T) {
	buf := &t04Buf{}
	logger := logging.New(config.LogConfig{Level: "debug", Format: "json", HashRoomIDs: true}, buf)
	ok := http.HandlerFunc(func(http.ResponseWriter, *http.Request) {})
	h := AccessLog(logger, WithPathRedactor(RoomPathRedactor(logging.HashRoomID)))(ok)
	p := Recover(logger, WithPathRedactor(RoomPathRedactor(logging.HashRoomID)))(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { panic("x") }))
	for _, path := range []string{"/secretroomslug", "/join/secretroomslug", "/api/v1/meetings", "/assets/a.js"} {
		h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", path, nil))
		p.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", path, nil))
	}
	out := buf.String()
	if strings.Contains(out, "secretroomslug") {
		t.Fatalf("room slug in the log: %s", out)
	}
	for _, keep := range []string{`"path":"/api/v1/meetings"`, `"path":"/assets/a.js"`, `"path":"/join/` + logging.HashRoomID("secretroomslug") + `"`} {
		if !strings.Contains(out, keep) {
			t.Errorf("log lacks %s", keep)
		}
	}
	// Without a redactor the probe of the review reproduces the leak: the option is what fixes it.
	buf2 := &t04Buf{}
	l2 := logging.New(config.LogConfig{Level: "debug", Format: "json", HashRoomIDs: true}, buf2)
	AccessLog(l2)(ok).ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", "/join/secretroomslug", nil))
	if !strings.Contains(buf2.String(), "secretroomslug") {
		t.Fatal("expected the unredacted path without the option")
	}
}
