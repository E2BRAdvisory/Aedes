package main

import (
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/gif/giftest"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// P3-T13 wiring: newApp mounts /api/v1/gif/* behind the room session (apiToken of a real room.joined,
// scope gif, live membership), the feature switch and the rate class `gif`; the CSP img-src lists the
// GIF CDN of protocol.GIFMediaHosts while the feature is on; the upstream is a fake reached through
// hooks.GIFTransport. Names carry the g13 prefix.

const g13Key = "CANARY-klipy-key-c0ffee42"

type g13Env struct {
	*testServer
	m  room.RoomManager
	up *giftest.Fake
}

func g13Server(t *testing.T, extra string) *g13Env {
	t.Helper()
	up := giftest.New(t)
	var m room.RoomManager
	ts := startServer(t, extra, hooks{GIFTransport: up.Transport(), OnRooms: func(rm room.RoomManager) { m = rm }})
	if m == nil {
		t.Fatal("hooks.OnRooms was not called")
	}
	return &g13Env{testServer: ts, m: m, up: up}
}

func g13Enabled(extra string) string {
	return "gif:\n  enabled: true\n  klipy_key: " + g13Key + "\n  content_filter: medium\n" + extra
}

func g13Get(e *g13Env, path, token string) (reply, string) {
	e.t.Helper()
	if token == "" {
		return e.get(path)
	}
	return e.get(path, "Authorization", "Bearer "+token)
}

// imgSrc returns the img-src directive of a Content-Security-Policy.
func g13ImgSrc(csp string) string {
	for _, d := range strings.Split(csp, ";") {
		if d = strings.TrimSpace(d); strings.HasPrefix(d, "img-src ") {
			return d
		}
	}
	return ""
}

func TestMainWiringGIF(t *testing.T) {
	e := g13Server(t, g13Enabled(""))
	cdn := protocol.GIFMediaHosts()[0]
	items := append(giftest.Items(cdn, 2), giftest.Items("evil.example", 2)...)
	e.up.SetPage(giftest.Page{Items: items, HasNext: true})

	alice := t27Join(t, e.m, "alpha", nil)
	if alice.token == "" {
		t.Fatal("room.joined carries no apiToken")
	}

	// A member's apiToken opens search and trending; the results hold the CDN media only.
	for _, p := range []string{"/api/v1/gif/search?q=thumbs", "/api/v1/gif/trending"} {
		resp, body := g13Get(e, p, alice.token)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("%s: %d %s", p, resp.StatusCode, body)
		}
		if got := jsonField(t, body, "attribution"); got != "Powered by KLIPY" {
			t.Fatalf("%s: attribution %v", p, got)
		}
		results, _ := jsonField(t, body, "results").([]any)
		if len(results) != 2 || strings.Contains(body, "evil.example") {
			t.Fatalf("%s: %d results, want the 2 CDN ones, none off the allow-list: %s", p, len(results), body)
		}
		if strings.Contains(body, g13Key) {
			t.Fatalf("%s: the key is in the answer: %s", p, body)
		}
		// The CSP of the same response lets the browser load exactly the allow-listed CDN.
		src := g13ImgSrc(resp.Header.Get("Content-Security-Policy"))
		for _, h := range protocol.GIFMediaHosts() { // every host of the allow-list, not only the first
			if !strings.Contains(src, "https://"+h) {
				t.Fatalf("%s: img-src %q does not list the GIF CDN host %s", p, src, h)
			}
		}
		for k, v := range resp.Header {
			if strings.Contains(strings.Join(v, ","), g13Key) {
				t.Fatalf("%s: header %s carries the key", p, k)
			}
		}
	}
	// The server's key and content filter reach the upstream, and only the upstream. gif.limit (24)
	// is the page size when the request has none.
	reqs := e.up.Requests()
	if len(reqs) != 2 || !strings.Contains(reqs[0].Path, g13Key) || reqs[0].Query.Get("per_page") != "24" {
		t.Fatalf("upstream requests: %+v", reqs)
	}
	// gif.content_filter (not a built-in value) is what search AND trending send.
	for _, r := range reqs {
		if got := r.Query.Get("content_filter"); got != "medium" {
			t.Fatalf("%s sent content_filter %q, want the configured medium", r.Path, got)
		}
	}

	// The gates: no credential, a token of a session that left.
	if resp, body := g13Get(e, "/api/v1/gif/search?q=x", ""); resp.StatusCode != http.StatusUnauthorized || jsonField(t, body, "code") != "auth.unauthorized" {
		t.Fatalf("no bearer: %d %s", resp.StatusCode, body)
	}
	if resp, body := g13Get(e, "/api/v1/gif/search?q=", alice.token); resp.StatusCode != http.StatusBadRequest || jsonField(t, body, "code") != "api.bad_request" {
		t.Fatalf("empty q: %d %s", resp.StatusCode, body)
	}
	// A valid apiToken of a member without the gif scope: 403 auth.forbidden (the route asks for gif).
	st := t27Tokens(t, e.testServer, time.Now)
	aiOnly, _, err := st.IssueAPIToken(auth.APIClaims{
		PeerID: string(alice.pid), SessionID: string(alice.sid), Room: "alpha", Role: protocol.RoleGuest, Scope: []string{auth.ScopeAI},
	})
	if err != nil {
		t.Fatal(err)
	}
	if resp, body := g13Get(e, "/api/v1/gif/trending", aiOnly); resp.StatusCode != http.StatusForbidden || jsonField(t, body, "code") != "auth.forbidden" {
		t.Fatalf("a token without scope gif: %d %s", resp.StatusCode, body)
	}
	t27Leave(t, e.m, "alpha", alice)
	if resp, body := g13Get(e, "/api/v1/gif/trending", alice.token); resp.StatusCode != http.StatusForbidden || jsonField(t, body, "code") != "room.not_joined" {
		t.Fatalf("after leaving: %d %s", resp.StatusCode, body)
	}
	if strings.Contains(e.log.String(), g13Key) {
		t.Fatalf("the key is in the server log:\n%s", e.log.String())
	}
}

// gif.limit is the page size of a request without `limit`; the client's limit wins, within 1..50.
func TestMainWiringGIFLimit(t *testing.T) {
	e := g13Server(t, g13Enabled("  limit: 7\n"))
	e.up.SetPage(giftest.Page{Items: giftest.Items(protocol.GIFMediaHosts()[0], 3)})
	tok := t27Join(t, e.m, "alpha", nil).token
	for _, p := range []string{"/api/v1/gif/trending", "/api/v1/gif/trending?limit=9"} {
		if resp, body := g13Get(e, p, tok); resp.StatusCode != http.StatusOK {
			t.Fatalf("%s: %d %s", p, resp.StatusCode, body)
		}
	}
	reqs := e.up.Requests()
	if len(reqs) != 2 || reqs[0].Query.Get("per_page") != "7" || reqs[1].Query.Get("per_page") != "9" {
		t.Fatalf("upstream per_page: %+v", reqs)
	}
}

// The rate class `gif` is applied (per client address), after the session gate.
func TestMainWiringGIFRateClass(t *testing.T) {
	e := g13Server(t, g13Enabled("ratelimit:\n  http:\n    gif: {max: 2, window: 1m, burst: 2}\n"))
	tok := t27Join(t, e.m, "alpha", nil).token
	for i := range 2 {
		if resp, body := g13Get(e, fmt.Sprintf("/api/v1/gif/trending?page=%d", i+1), tok); resp.StatusCode != http.StatusOK {
			t.Fatalf("request %d: %d %s", i+1, resp.StatusCode, body)
		}
	}
	resp, body := g13Get(e, "/api/v1/gif/trending?page=3", tok)
	if resp.StatusCode != http.StatusTooManyRequests || jsonField(t, body, "code") != "rate.limited" || resp.Header.Get("Retry-After") == "" {
		t.Fatalf("third request: %d %s", resp.StatusCode, body)
	}
	// A request the session gate refuses does not spend the budget of the class.
	if resp, _ := g13Get(e, "/api/v1/gif/trending", ""); resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("no bearer while limited: %d, want 401 (the session gate comes first)", resp.StatusCode)
	}
}

// With gif.enabled false (the default) the routes answer 503 gif.disabled to a member, nothing
// reaches the upstream, and the CSP does not list the CDN.
func TestMainWiringGIFDisabled(t *testing.T) {
	e := g13Server(t, "")
	tok := t27Join(t, e.m, "alpha", nil).token
	for _, p := range []string{"/api/v1/gif/search?q=cat", "/api/v1/gif/trending"} {
		resp, body := g13Get(e, p, tok)
		if resp.StatusCode != http.StatusServiceUnavailable || jsonField(t, body, "code") != "gif.disabled" {
			t.Fatalf("%s: %d %s", p, resp.StatusCode, body)
		}
		src := g13ImgSrc(resp.Header.Get("Content-Security-Policy"))
		if src == "" {
			t.Fatalf("%s: no img-src", p)
		}
		for _, h := range protocol.GIFMediaHosts() {
			if strings.Contains(src, h) {
				t.Fatalf("%s: img-src %q lists the GIF CDN host %s while the feature is off", p, src, h)
			}
		}
	}
	if resp, body := g13Get(e, "/api/v1/gif/search?q=cat", ""); resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("disabled, no bearer: %d %s (the feature state is not revealed to a stranger)", resp.StatusCode, body)
	}
	if e.up.Count() != 0 {
		t.Fatalf("%d upstream requests while disabled", e.up.Count())
	}
}
