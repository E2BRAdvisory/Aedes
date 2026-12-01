package main

import (
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/room/roomtest"
)

// M-T26-1: /ws is mounted and two real clients meet in a room, exchange an offer and cannot reach a peer of another
// room. Mutations: remove a.mountWS (/ws answers 404), a.ice (no ICE servers in welcome and room.joined),
// Options.Router (the offer is not routed), Dispatcher.
func TestMainWiringWSTwoPeersExchangeOffer(t *testing.T) {
	e := t26Start(t, hooks{})
	a, b, c := e.connect("alice"), e.connect("bob"), e.connect("carol")

	// session.welcome: features from the configuration and TURN credentials of this peer
	if a.welcome.PeerID == "" || a.welcome.Features.Breakout != true || a.welcome.Limits.MaxParticipants != 8 {
		t.Fatalf("welcome: %+v", a.welcome)
	}
	if n := len(a.welcome.ICE.Servers); n != 1 || !strings.HasSuffix(a.welcome.ICE.Servers[0].Username, ":"+a.peerID()) {
		t.Fatalf("welcome.ice: %+v", a.welcome.ICE)
	}

	ja := a.mustJoin("alpha", e.joinPayload("Alice"))
	if len(ja.ICE.Servers) != 1 || !strings.HasSuffix(ja.ICE.Servers[0].Username, ":"+a.peerID()) || ja.APIToken.APIToken == "" {
		t.Fatalf("room.joined.ice / apiToken: %+v", ja.ICE)
	}
	jb := b.mustJoin("alpha", e.joinPayload("Bob"))
	if len(jb.Peers) != 1 || jb.Peers[0].PeerID != a.peerID() {
		t.Fatalf("bob sees %+v", jb.Peers)
	}
	c.mustJoin("beta", e.joinPayload("Carol"))
	if env := a.wait("room.peer.joined"); env.SenderID != "" && env.SenderID == b.peerID() {
		t.Fatal("a server push carries a sender")
	}

	// the offer reaches its target, stamped with the sender the server knows
	a.send("webrtc.offer", "alpha", b.peerID(), t26Offer())
	env := b.wait("webrtc.offer")
	if env.SenderID != a.peerID() || env.TargetPeerID != b.peerID() {
		t.Fatalf("offer: sender=%q target=%q", env.SenderID, env.TargetPeerID)
	}

	// a peer of another room is not reachable: the sender is told, the other room sees nothing
	a.send("webrtc.offer", "alpha", c.peerID(), t26Offer())
	if se := a.wait("session.error"); !strings.Contains(string(se.Payload), string(protocol.CodePeerNotFound)) {
		t.Fatalf("offer to another room: %s", se.Payload)
	}
	c.send("session.ping", "", "", map[string]any{})
	for _, f := range append(c.skipped, c.wait("session.pong")) {
		if f.Type == "webrtc.offer" {
			t.Fatal("an offer crossed into another room")
		}
	}
}

// M-T26-2: a client that loses its socket resumes the session within the grace and keeps its place; the others are
// told it is reconnecting. Mutation: RoomPort (Options.Rooms) not the dispatcher, or ConnectionResumed not wired.
func TestMainWiringWSResumeKeepsMembership(t *testing.T) {
	e := t26Start(t, hooks{})
	a, b := e.connect("alice"), e.connect("bob")
	a.mustJoin("alpha", e.joinPayload("Alice"))
	b.mustJoin("alpha", e.joinPayload("Bob"))
	token := b.welcome.ResumeToken

	_ = b.ws.CloseNow() // the network drops
	up := a.wait("room.peer.updated")
	if !strings.Contains(string(up.Payload), "reconnecting") || !strings.Contains(string(up.Payload), b.peerID()) {
		t.Fatalf("others must see reconnecting: %s", up.Payload)
	}
	if !e.rooms.IsMember("alpha", room.SessionID(b.welcome.SessionID)) {
		t.Fatal("the member left during the grace")
	}

	ws, _, err := e.dialRaw(e.ticket())
	if err != nil {
		t.Fatal(err)
	}
	b2 := &t26Client{t: t, e: e, ws: ws, name: "bob2"}
	b2.send("session.resume", "", "", map[string]any{
		"resumeToken": token, "protocol": map[string]int{"major": 1, "minor": 0},
		"client": map[string]string{"app": "aedes-web", "version": "1.0.0"},
	})
	var w protocol.SessionWelcome
	b2.decode(b2.wait("session.welcome"), &w)
	if !w.Resumed || w.PeerID != b.peerID() || w.ResumeToken == token {
		t.Fatalf("resume welcome: %+v", w)
	}
	var j protocol.RoomJoined
	b2.decode(b2.wait("room.joined"), &j)
	if !j.Resumed || j.Self.PeerID != b.peerID() || len(j.Peers) != 1 {
		t.Fatalf("resume snapshot: %+v", j)
	}
	a.send("webrtc.offer", "alpha", b.peerID(), t26Offer()) // delivered to the new connection
	if env := b2.wait("webrtc.offer"); env.SenderID != a.peerID() {
		t.Fatalf("offer after resume: %+v", env)
	}
}

// M-T26-3: the handshake is guarded: a foreign Origin is refused before the upgrade and a ticket works once.
func TestMainWiringWSOriginAndTicket(t *testing.T) {
	e := t26Start(t, hooks{})
	if _, resp, err := e.dialRaw(e.ticket(), "Origin", "https://evil.example"); err == nil || resp == nil || resp.StatusCode != http.StatusForbidden {
		t.Fatalf("foreign origin: %v %v", resp, err)
	}
	tk := e.ticket()
	ws, _, err := e.dialRaw(tk)
	if err != nil {
		t.Fatal(err)
	}
	_ = ws.CloseNow()
	ws2, _, err := e.dialRaw(tk) // the ticket is burned: the upgrade happens, the connection is closed with 4001
	if err != nil {
		t.Fatal(err)
	}
	if code := (&t26Client{t: t, ws: ws2, name: "reuse"}).closeCode(); code != int(protocol.CloseAuthFailed) {
		t.Fatalf("a spent ticket: close %d, want 4001", code)
	}
}

// M-T26-4: the `ws_upgrade` rate class guards the upgrade. Mutation: wsMW not passed to the handler.
func TestMainWiringWSUpgradeRateClass(t *testing.T) {
	e := t26Start(t, hooks{}, "ratelimit:\n  http:\n    connect_token: {max: 100, window: 1m, burst: 100}\n    ws_upgrade: {max: 1, window: 1m, burst: 1}\n")
	first := e.ticket()
	second := e.ticket()
	ws, _, err := e.dialRaw(first)
	if err != nil {
		t.Fatal(err)
	}
	_ = ws.CloseNow()
	_, resp, err := e.dialRaw(second)
	if err == nil || resp == nil || resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("second upgrade: %v %v", resp, err)
	}
}

// M-T26-5: the client address (behind the trusted proxy) warms the geo-IP cache at the upgrade, and only for a valid
// ticket. Mutation: signaling.Options.OnTicketAccepted not set.
func TestMainWiringWSGeoPrefetchAtUpgrade(t *testing.T) {
	hit := make(chan string, 8)
	geo := newT23Receiver(t, func(w http.ResponseWriter, r *http.Request) {
		select {
		case hit <- r.URL.Path:
		default:
		}
		_, _ = w.Write([]byte(`{"country":"US"}`))
	})
	e := t26Start(t, hooks{}, t26Proxy, "geoip:\n  enabled: true\n  url_template: "+geo.srv.URL+"/{ip}\n")
	e.connect("alice", "X-Forwarded-For", "8.8.8.8")
	select {
	case p := <-hit:
		if p != "/8.8.8.8" {
			t.Fatalf("lookup of %q, want the client address behind the proxy", p)
		}
	case <-time.After(t26Wait):
		t.Fatal("the upgrade did not warm the geo-IP cache")
	}
}

// M-T26-6: Deps.Passwords and Deps.Attempts reach the hubs: a room can be locked with a password, a join must give it, the
// guesses are limited and the limiter runs on the clock of the rooms. Mutations: leave out d.Passwords (room.lock answers
// server.unavailable), d.Attempts (every join with a password is refused), auth.WithLimiterClock (the block never ends).
func TestMainWiringRoomPasswordLockAndGuessLimit(t *testing.T) {
	// no heartbeat on the 16 minutes that the test steps over
	e := t26Start(t, hooks{}, "signaling:\n  ping_interval: 24h\n")
	host := e.connect("host")
	host.mustJoin("gamma", e.joinPayload("Host"))
	id := host.send("room.lock", "gamma", "", map[string]string{"password": "correct horse"})
	if ack := host.wait("ack"); ack.AckOf != id || !strings.Contains(string(ack.Payload), `"ok":true`) {
		t.Fatalf("room.lock: %s", ack.Payload)
	}

	denied := func(c *t26Client, pw string) protocol.RoomDenied {
		t.Helper()
		p := e.joinPayload("Guest")
		p.Password = pw
		e.clk.Advance(2 * time.Second) // the per-connection bucket of room.join refills on the clock of the signaling
		env := c.join("gamma", p)
		var d protocol.RoomDenied
		if env.Type != "room.denied" {
			t.Fatalf("join with %q: %s %s", pw, env.Type, env.Payload)
		}
		c.decode(env, &d)
		return d
	}
	g := e.connect("guest")
	if d := denied(g, ""); d.Reason != protocol.DenyLocked || d.Detail != "password_required" {
		t.Fatalf("no password: %+v", d)
	}
	for range 5 { // a join without a password is not a guess: five wrong ones fill the budget
		if d := denied(g, "wrong"); d.Detail != "password_invalid" {
			t.Fatalf("wrong password: %+v", d)
		}
	}
	if d := denied(g, "correct horse"); d.Detail != "password_blocked" || d.RetryAfterMs <= 0 {
		t.Fatalf("the right password after five guesses must be blocked: %+v", d)
	}
	e.clk.Advance(16 * time.Minute) // the block of 15 minutes ends on the clock of the rooms
	g2 := e.connect("guest2")
	g2.mustJoin("gamma", func() protocol.RoomJoin { p := e.joinPayload("Guest"); p.Password = "correct horse"; return p }())
}

// M-T26-7: room.* of the configuration reaches the hubs. Mutation: newRoomConfig returns room.DefaultConfig() (the second
// Alice is refused as a duplicate name).
func TestMainWiringRoomConfigReachesTheHubs(t *testing.T) {
	e := t26Start(t, hooks{}, "room:\n  max_participants: 2\n  unique_names: false\n")
	a, b, c := e.connect("a"), e.connect("b"), e.connect("c")
	a.mustJoin("delta", e.joinPayload("Alice"))
	b.mustJoin("delta", e.joinPayload("Alice")) // a duplicate name is fine with unique_names: false
	env := c.join("delta", e.joinPayload("Carol"))
	var d protocol.RoomDenied
	c.decode(env, &d)
	if env.Type != "room.denied" || d.Reason != protocol.DenyFull {
		t.Fatalf("third member of a room of two: %s %s", env.Type, env.Payload)
	}
	if a.welcome.Limits.MaxParticipants != 2 {
		t.Fatalf("welcome.limits.maxParticipants = %d", a.welcome.Limits.MaxParticipants)
	}
}

// The webhook `join` carries the real profile of the peer (the event holds it: facts.go) and the shutdown goes in order:
// the hubs notify and close their peers (4010, PeerLeft server_shutdown), the connection that is in no room is closed by
// the handler, the webhook queue is flushed after the hubs, the process exits 0. The flush waits of the hubs and of the
// handler are on the fake clock of the test. Mutations: leave out a.stopRealtime (nobody is told), swap rooms and handler
// in stopRealtime (the disconnects say `left`), drop the PeerJoined.Member of the event (the join has no name).
func TestShutdownEndToEnd(t *testing.T) {
	rc := newT23Receiver(t, nil)
	e := t26Start(t, hooks{}, t23WebhookConfig(rc.srv.URL, randomSecret(t), "[join, disconnect]"))
	a, b, p := e.connect("alice"), e.connect("bob"), e.connect("prejoin")
	a.mustJoin("alpha", e.joinPayload("Alice"))
	b.mustJoin("alpha", e.joinPayload("Bob"))

	joins := rc.waitHits(t, 2)
	names := map[string]map[string]any{}
	for _, h := range joins {
		var ev struct {
			Event string         `json:"event"`
			Data  map[string]any `json:"data"`
		}
		if err := json.Unmarshal([]byte(h.body), &ev); err != nil || ev.Event != "join" {
			t.Fatalf("hit %q: %v", h.body, err)
		}
		names[ev.Data["peer_name"].(string)] = ev.Data
	}
	al := names["Alice"]
	info, _ := al["peer_info"].(map[string]any)
	if al == nil || al["peer_uuid"] == "" || al["peer_role"] != "host" || al["peer_audio"] != true || info["browserName"] != "Chrome" || info["browserVersion"] != "131" || info["osName"] != "macOS" {
		t.Fatalf("join webhook of Alice: %v", al)
	}

	e.cancel() // SIGTERM
	for _, c := range []*t26Client{a, b} {
		var sd protocol.SessionShutdown
		c.decode(c.wait("session.shutdown"), &sd)
		if sd.Reason != protocol.ShutdownRestart || sd.ReconnectAfterMs < 1000 || sd.ReconnectAfterMs > 5000 {
			t.Fatalf("%s: %+v", c.name, sd)
		}
	}
	hub, _ := e.rooms.Get("alpha")
	roomtest.Sync(t, hub) // the hub has processed the shutdown and armed its flush
	if !e.rooms.IsMember("alpha", room.SessionID(a.welcome.SessionID)) {
		t.Fatal("the peers were closed before the flush interval")
	}

	codes := make(chan int, 3)
	for _, c := range []*t26Client{a, b} {
		go func() { codes <- c.closeCode() }()
	}
	go func() { // the connection in no room: told and closed by the handler once the hubs are done
		for {
			env, err := p.read()
			if err != nil {
				codes <- -2
				return
			}
			if env.Type == "session.shutdown" {
				break
			}
		}
		codes <- p.closeCode()
	}()
	allClosed := make(chan struct{})
	go func() {
		for range 3 {
			if c := <-codes; c != int(protocol.CloseServerShutdown) {
				t.Errorf("close code %d, want 4010", c)
			}
		}
		close(allClosed)
	}()
	e.advanceUntil(time.Second, allClosed)
	code := <-e.done
	e.done <- code // the cleanup of startServer waits for it too
	if code != 0 {
		t.Fatalf("exit code %d:\n%s", code, e.log.String())
	}
	reasons := map[string]int{}
	for _, h := range rc.waitHits(t, 4) {
		var ev struct {
			Event string `json:"event"`
			Data  struct {
				Reason string `json:"reason"`
			} `json:"data"`
		}
		if json.Unmarshal([]byte(h.body), &ev) == nil && ev.Event == "disconnect" {
			reasons[ev.Data.Reason]++
		}
	}
	if reasons["server_shutdown"] != 2 || len(reasons) != 1 {
		t.Fatalf("disconnect reasons %v, want two server_shutdown", reasons)
	}
}

// While the server drains, /ws and the ticket mint answer 503 with Retry-After: 2, /readyz 503, and the access log does not
// count them as faults (they would reach Sentry). Mutation: drop a.drainingStatus from the chain (the lines are ERROR).
func TestShutdownRefusesNewUpgradesAndTicketsAsExpected(t *testing.T) {
	draining, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	e := t26Start(t, hooks{OnDraining: func() { close(draining); <-release }})
	t.Cleanup(func() { once.Do(func() { close(release) }) }) // runs before the cleanup that waits for the server
	ticket := e.ticket()
	e.cancel()
	<-draining

	if _, resp, err := e.dialRaw(ticket); err == nil || resp == nil || resp.StatusCode != http.StatusServiceUnavailable || resp.Header.Get("Retry-After") != "2" {
		t.Fatalf("/ws while draining: %v %v", resp, err)
	}
	if resp, body := e.do(http.MethodPost, "/api/v1/session/connect-token", "{}"); resp.StatusCode != http.StatusServiceUnavailable || resp.Header.Get("Retry-After") != "2" ||
		jsonField(t, body, "code") != string(protocol.CodeServerShuttingDown) {
		t.Fatalf("connect-token while draining: %d %v %s", resp.StatusCode, resp.Header, body)
	}
	if resp, _ := e.get("/readyz"); resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("/readyz while draining: %d", resp.StatusCode)
	}
	n := 0
	for _, line := range strings.Split(e.log.String(), "\n") {
		if strings.Contains(line, "status=503") {
			n++
			if strings.Contains(line, "level=ERROR") {
				t.Errorf("a deliberate 503 is logged as an error: %s", line)
			}
		}
	}
	if n < 2 { // /readyz is not in the access log
		t.Fatalf("found %d access lines with status=503 in:\n%s", n, e.log.String())
	}
	once.Do(func() { close(release) })
}

// The email alert of the first join describes a peer that is already gone from the member snapshot: the profile travels in
// the PeerJoined event and is held while the consumers handle it. The event is published into the fan-out of the process;
// no room holds the peer. Mutation: `a.events.held = a.facts` left out of newApp.
func TestMainWiringJoinProfileComesFromTheEvent(t *testing.T) {
	smtp := newT25SMTP(t)
	var sink room.EventSink
	t26Start(t, hooks{OnEvents: func(s room.EventSink) { sink = s }}, t25EmailConfig(smtp.port()))
	sink.Publish(room.PeerJoined{Peer: "ghost", Member: room.MemberInfo{Peer: "ghost", Name: "Ghost-Visitor", Client: protocol.PeerClient{OS: "macOS 15.1", Browser: "Chrome 131"}}})
	msgs := smtp.waitMessages(t, 1)
	if !strings.Contains(msgs[0], "Ghost-Visitor") {
		t.Fatalf("the alert does not describe the peer of the event:\n%s", msgs[0])
	}
}
