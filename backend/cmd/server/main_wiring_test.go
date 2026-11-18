package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/signaling"
)

// Wiring tests: each one proves, end to end through the real run(), that one component of
// newApp is connected to the rest. A nil or mis-wired argument makes it fail.

// wiringServer starts the server with extra lines inside the server, log and auth sections
// (each line indented by the caller) and extra top-level sections.
func wiringServer(t *testing.T, serverExtra, logExtra, authExtra, rest string, h hooks) *testServer {
	t.Helper()
	return startServerWith(t, func(listen, secret, _ string) string {
		return fmt.Sprintf("server:\n  listen: %s\n  public_url: http://127.0.0.1\n  shutdown_timeout: 3s\n%slog:\n  level: info\n  format: text\n%sauth:\n  secret: %s\n%s%s\n",
			listen, serverExtra, logExtra, secret, authExtra, rest)
	}, h)
}

const wiringProxy = "  trusted_proxies: [\"127.0.0.1/32\"]\n"

// M1: the `login` rate class guards POST /login (distinct user names, so that it is the
// class and not the attempt limiter that answers).
func TestMainWiringLoginRateClass(t *testing.T) {
	ts := startServer(t, "ratelimit:\n  http:\n    login: {max: 2, window: 1m, burst: 2}\n", hooks{})
	for i := 0; i < 2; i++ {
		body := fmt.Sprintf(`{"username":"user%d","password":"x"}`, i)
		if resp, _ := ts.do(http.MethodPost, "/login", body); resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("login %d: %d, want 401", i, resp.StatusCode)
		}
	}
	resp, body := ts.do(http.MethodPost, "/login", `{"username":"user9","password":"x"}`)
	if resp.StatusCode != http.StatusTooManyRequests || jsonField(t, body, "code") != "rate.limited" || resp.Header.Get("Retry-After") == "" ||
		resp.Header.Get("RateLimit-Limit") == "" {
		t.Fatalf("third login: %d %v %q", resp.StatusCode, resp.Header, body)
	}
}

// M2: with signaling.ticket_bind_ip behind a trusted proxy, the ticket is bound to the
// client the proxy vouches for (X-Forwarded-For), not to the proxy's own address, and a
// request from a proxy that names no client gets no ticket.
func TestMainWiringTicketBoundToForwardedClient(t *testing.T) {
	var tickets *signaling.TicketRegistry
	ts := wiringServer(t, wiringProxy, "", "", "signaling:\n  ticket_bind_ip: true\n", hooks{OnTickets: func(r *signaling.TicketRegistry) { tickets = r }})
	mint := func() string {
		resp, body := ts.do(http.MethodPost, "/api/v1/session/connect-token", "{}", "X-Forwarded-For", "203.0.113.7")
		ticket, _ := jsonField(t, body, "ticket").(string)
		if resp.StatusCode != http.StatusOK || ticket == "" {
			t.Fatalf("connect-token: %d %q", resp.StatusCode, body)
		}
		return ticket
	}
	if _, err := tickets.Consume(mint(), netip.MustParseAddr("127.0.0.1")); err == nil {
		t.Fatal("the ticket was bound to the proxy address, not to the client")
	}
	if _, err := tickets.Consume(mint(), netip.MustParseAddr("203.0.113.7")); err != nil {
		t.Fatalf("the forwarded client cannot redeem its ticket: %v", err)
	}
	// A peer that is a trusted proxy but names no client is not a client: with the binding
	// on, no ticket is minted for the proxy's own address.
	resp, body := ts.do(http.MethodPost, "/api/v1/session/connect-token", "{}")
	if ticket, _ := jsonField(t, body, "ticket").(string); resp.StatusCode == http.StatusOK || ticket != "" {
		t.Fatalf("a ticket was minted for a degraded client address: %d %q", resp.StatusCode, body)
	}
}

// M4: POST /login and POST /api/v1/token draw on one attempt budget per address and user.
func TestMainWiringSharedAttemptBudget(t *testing.T) {
	apiKey := randomSecret(t)
	ts := wiringServer(t, "", "", "  host_users: \"alice:correct-horse:Alice\"\n",
		"api:\n  enabled: true\n  disabled: []\n  keys:\n    - name: ci\n      key: "+apiKey+"\n", hooks{})
	login := func() int {
		resp, _ := ts.do(http.MethodPost, "/login", `{"username":"alice","password":"wrong"}`)
		return resp.StatusCode
	}
	token := func() int {
		resp, _ := ts.do(http.MethodPost, "/api/v1/token", `{"username":"alice","password":"wrong"}`, "Authorization", "Bearer "+apiKey)
		return resp.StatusCode
	}
	for i := 0; i < 3; i++ {
		if got := login(); got != http.StatusUnauthorized {
			t.Fatalf("login failure %d: %d", i+1, got)
		}
	}
	for i := 0; i < 2; i++ {
		if got := token(); got != http.StatusUnauthorized {
			t.Fatalf("token failure %d: %d", i+1, got)
		}
	}
	// Five failures in all, three on one door and two on the other: the sixth is refused on either.
	if got := login(); got != http.StatusTooManyRequests {
		t.Fatalf("login after 5 shared failures: %d, want 429 (separate budgets?)", got)
	}
	if got := token(); got != http.StatusTooManyRequests {
		t.Fatalf("token after 5 shared failures: %d, want 429", got)
	}
}

// M8: /readyz shows the BYOK security warnings and no other load warning.
func TestMainWiringReadyzShowsOnlyByokWarnings(t *testing.T) {
	ts := wiringServer(t, "", "", "",
		"turn:\n  realm: example.org\nai:\n  byok:\n    enabled: true\n    allow_http: true\n", hooks{})
	if !strings.Contains(ts.log.String(), "turn.realm") {
		t.Fatalf("the fixture must produce a non-BYOK warning:\n%s", ts.log.String())
	}
	resp, body := ts.get("/readyz")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("/readyz: %d %s", resp.StatusCode, body)
	}
	var out struct{ Warnings []string }
	if err := json.Unmarshal([]byte(body), &out); err != nil {
		t.Fatal(err)
	}
	if len(out.Warnings) == 0 || !strings.Contains(strings.Join(out.Warnings, "\n"), "ai.byok.allow_http") {
		t.Fatalf("the BYOK warning is missing: %s", body)
	}
	if strings.Contains(body, "turn.realm") {
		t.Fatalf("a non-BYOK warning reached /readyz: %s", body)
	}
}

// M9: the connect-token mint accepts the origins of http.embed.origins (and the public URL),
// and refuses any other cross-site origin.
func TestMainWiringConnectTokenEmbedOrigins(t *testing.T) {
	ts := startServer(t, "http:\n  embed:\n    origins: [\"https://embed.example.org\"]\n", hooks{})
	mint := func(origin string) int {
		resp, _ := ts.do(http.MethodPost, "/api/v1/session/connect-token", "{}", "Origin", origin, "Sec-Fetch-Site", "cross-site")
		return resp.StatusCode
	}
	if got := mint("https://embed.example.org"); got != http.StatusOK {
		t.Errorf("listed embed origin: %d, want 200", got)
	}
	if got := mint("https://evil.example"); got != http.StatusForbidden {
		t.Errorf("unlisted origin: %d, want 403", got)
	}
}

// M11: with log.hash_room_ids the access log never carries the room id of /join/<id>.
func TestMainWiringAccessLogHashesRoomIDs(t *testing.T) {
	const room = "standup-room-4f9"
	ts := wiringServer(t, "", "  hash_room_ids: true\n", "", "", hooks{})
	ts.get("/join/" + room)
	logs := ts.log.String()
	if !strings.Contains(logs, "http request") || !strings.Contains(logs, "/join/") {
		t.Fatalf("no access log line for the request:\n%s", logs)
	}
	if strings.Contains(logs, room) {
		t.Fatalf("the room id reached the access log in clear:\n%s", logs)
	}
}

// M12: the anonymous TURN path (turn.icetest_public) fails closed when the client address
// cannot be determined: here the peer is a trusted proxy that sends no X-Forwarded-For.
func TestMainWiringIcetestFailsClosedWithoutAddress(t *testing.T) {
	ts := wiringServer(t, wiringProxy, "", "",
		"turn:\n  icetest_public: true\n  turn_urls: [\"turn:turn.example.com:3478\"]\n  secret: "+randomSecret(t)+"\n", hooks{})
	if resp, body := ts.get("/api/v1/turn/credentials", "X-Forwarded-For", "203.0.113.9"); resp.StatusCode != http.StatusOK {
		t.Fatalf("control: with a client address the anonymous path must open: %d %s", resp.StatusCode, body)
	}
	resp, body := ts.get("/api/v1/turn/credentials")
	if resp.StatusCode != http.StatusTooManyRequests || strings.Contains(body, "urls") {
		t.Fatalf("without an address: %d %s, want it refused", resp.StatusCode, body)
	}
}

// The request-body read deadline is wired: a client that trickles a body is cut, whether the
// route reads it (/login), answers without reading it (/healthz, unknown API path), has a
// path that only looks like an exempt one (/wsroom) or carries a meaningless Upgrade header.
func TestMainWiringBodyReadDeadline(t *testing.T) {
	ts := startServer(t, "", hooks{BodyReadTimeout: 200 * time.Millisecond})
	for _, tc := range []struct{ path, hdr string }{
		{"/login", ""}, {"/healthz", ""}, {"/api/v1/nope", ""}, {"/wsroom", ""}, {"/login", "Upgrade: foo\r\n"},
	} {
		c, err := net.Dial("tcp", ts.addr.String())
		if err != nil {
			t.Fatal(err)
		}
		start := time.Now()
		_, _ = io.WriteString(c, "POST "+tc.path+" HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n"+tc.hdr+"\r\n{\"a")
		_ = c.SetReadDeadline(time.Now().Add(5 * time.Second))
		_, err = io.ReadAll(c)
		_ = c.Close()
		if err != nil || time.Since(start) > 2*time.Second {
			t.Errorf("POST %s %q: connection not freed by the deadline (err %v after %v)", tc.path, tc.hdr, err, time.Since(start))
		}
	}
}
