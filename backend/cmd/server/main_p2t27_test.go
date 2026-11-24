package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/room/roomtest"
)

// P2-T27 wiring: the room manager is built by newApp, REST reads the rooms through
// roomDirectory and the apiToken of room.joined authenticates GET /api/v1/turn/credentials
// with live membership. The joins are real (room.JoinCmd on the process's own manager);
// only the connection is a fake. Names carry the t27 prefix.

var t27Seq atomic.Int64

// t27Member is one scripted session of a room.
type t27Member struct {
	conn  room.PeerConn
	sid   room.SessionID
	pid   room.PeerID
	token string // the apiToken of its room.joined
}

func t27UUID(prefix string, n int64) string { return fmt.Sprintf("%s-0000-7000-8000-%012d", prefix, n) }

// t27Join joins a new session to roomID through the manager and returns it with the apiToken
// the hub put in room.joined.
func t27Join(t *testing.T, m room.RoomManager, roomID string, conn room.PeerConn) *t27Member {
	t.Helper()
	mem, err := t27TryJoin(m, roomID, conn)
	if err != nil {
		t.Fatal(err)
	}
	return mem
}

// t27TryJoin is t27Join for goroutines other than the test's: it reports instead of failing.
func t27TryJoin(m room.RoomManager, roomID string, conn room.PeerConn) (*t27Member, error) {
	n := t27Seq.Add(1)
	mem := &t27Member{
		conn: conn, sid: room.SessionID(t27UUID("01890000", 1000+n)), pid: room.PeerID(t27UUID("01891111", n)),
	}
	if conn == nil {
		mem.conn = roomtest.NewFakeConn(fmt.Sprintf("t27-conn-%d", n))
		conn = mem.conn
	}
	opts := room.CreateOptions{
		Limits: room.RoomLimits{MaxParticipants: 8},
		Policy: auth.RoomPolicy{Room: roomID, Modes: auth.NewModeSet(auth.ModeOpen), RuleIndex: -1},
	}
	uuid := fmt.Sprintf("11111111-2222-4333-8444-%012d", n)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	rep, err := room.Request(ctx, m, room.RoomID(roomID), true, opts, func(reply chan room.Reply[room.JoinResult]) room.Command {
		return room.JoinCmd{
			JoinID:  t27UUID("01892222", n),
			Session: room.SessionRef{ID: mem.sid, PeerID: mem.pid, Conn: conn, ClientUUID: uuid},
			Join: protocol.RoomJoin{
				DisplayName: fmt.Sprintf("Peer %d", n), ClientUUID: uuid,
				Media:  protocol.PeerMedia{HasAudio: true, HasVideo: true, Audio: true},
				Client: protocol.PeerClient{OS: "macOS 15.1", Browser: "Chrome 131", Device: protocol.DeviceDesktop},
			},
			Reply: reply,
		}
	})
	if err != nil || rep.Err != nil || rep.Value.Type != "room.joined" {
		return nil, fmt.Errorf("join %s: err=%w body=%+v result=%+v", roomID, err, rep.Err, rep.Value.Type)
	}
	var env protocol.Envelope
	if err := json.Unmarshal(rep.Value.Frame, &env); err != nil {
		return nil, err
	}
	var joined protocol.RoomJoined
	if err := json.Unmarshal(env.Payload, &joined); err != nil {
		return nil, err
	}
	mem.token = joined.APIToken.APIToken // empty for a manager built without a token service
	return mem, nil
}

func t27Leave(t *testing.T, m room.RoomManager, roomID string, mem *t27Member) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	rep, err := room.Request(ctx, m, room.RoomID(roomID), false, room.CreateOptions{}, func(reply chan room.Reply[struct{}]) room.Command {
		return room.LeaveCmd{Session: mem.sid, Reason: protocol.LeaveLeft, Reply: reply}
	})
	if err != nil || rep.Err != nil {
		t.Fatalf("leave: err=%v body=%+v", err, rep.Err)
	}
}

// t27Env is a running server with its room manager (from hooks.OnRooms).
type t27Env struct {
	*testServer
	m          room.RoomManager
	apiKey     string
	turnSecret string
}

// t27Server starts the real server with TURN, an API key and the active-rooms page on.
func t27Server(t *testing.T, h hooks) *t27Env {
	t.Helper()
	apiKey, turnSecret := randomSecret(t), randomSecret(t)
	var m room.RoomManager
	prev := h.OnRooms
	h.OnRooms = func(rm room.RoomManager) {
		m = rm
		if prev != nil {
			prev(rm)
		}
	}
	ts := startServer(t, "turn:\n  turn_urls: [\"turn:turn.example.com:3478\"]\n  secret: "+turnSecret+"\n  credential_ttl: 1h\n"+
		"api:\n  enabled: true\n  disabled: []\n  show_active_rooms: true\n  keys:\n    - name: ci\n      key: "+apiKey+"\n"+
		"brand:\n  widget:\n    room_id: lobby\n", h)
	if m == nil {
		t.Fatal("hooks.OnRooms was not called: newApp built no room manager")
	}
	return &t27Env{testServer: ts, m: m, apiKey: apiKey, turnSecret: turnSecret}
}

func t27Turn(ts *testServer, token string) (reply, string) {
	ts.t.Helper()
	return ts.get("/api/v1/turn/credentials", "Authorization", "Bearer "+token)
}

func t27Code(t *testing.T, body string) string {
	t.Helper()
	return fmt.Sprint(jsonField(t, body, "code"))
}

// t27Tokens makes apiTokens like the server's own (same auth.secret), with a clock of the
// test's choosing.
func t27Tokens(t *testing.T, ts *testServer, now func() time.Time) *auth.ServiceTokens {
	t.Helper()
	kr, err := auth.NewKeyring(config.Secret(ts.secret))
	if err != nil {
		t.Fatal(err)
	}
	st, err := auth.NewServiceTokens(kr, auth.WithServiceTokenClock(now))
	if err != nil {
		t.Fatal(err)
	}
	return st
}

func TestRoomSessionAuthWiring(t *testing.T) {
	e := t27Server(t, hooks{})
	ts, m := e.testServer, e.m
	alice := t27Join(t, m, "alpha", nil)
	bob := t27Join(t, m, "alpha", nil)
	if alice.token == "" || bob.token == "" {
		t.Fatal("room.joined carries no apiToken: the manager has no token service")
	}

	// The apiToken of a real room.joined opens the TURN credentials, for its own peer id.
	resp, body := t27Turn(ts, alice.token)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("member's apiToken: %d %s", resp.StatusCode, body)
	}
	var cfg protocol.ICEConfig
	if err := json.Unmarshal([]byte(body), &cfg); err != nil {
		t.Fatal(err)
	}
	if len(cfg.Servers) != 1 || !strings.HasSuffix(cfg.Servers[0].Username, ":"+string(alice.pid)) {
		t.Fatalf("the username must end with the peer id of the token (%s): %+v", alice.pid, cfg.Servers)
	}
	if strings.Contains(body, string(alice.sid)) || strings.Contains(body, e.turnSecret) {
		t.Fatalf("the answer leaks a session id or the TURN secret: %s", body)
	}

	// Alice leaves: her still valid token is refused at once; Bob's keeps working.
	t27Leave(t, m, "alpha", alice)
	resp, body = t27Turn(ts, alice.token)
	if resp.StatusCode != http.StatusForbidden || t27Code(t, body) != "room.not_joined" {
		t.Fatalf("token of a peer that left: %d %s, want 403 room.not_joined", resp.StatusCode, body)
	}
	if resp, body = t27Turn(ts, bob.token); resp.StatusCode != http.StatusOK {
		t.Fatalf("another member must be unaffected: %d %s", resp.StatusCode, body)
	}

	// Tokens that must never open it.
	sid := string(bob.sid)
	issue := func(st *auth.ServiceTokens, mod func(*auth.APIClaims)) string {
		c := auth.APIClaims{PeerID: string(bob.pid), SessionID: sid, Room: "alpha", Role: protocol.RoleGuest}
		if mod != nil {
			mod(&c)
		}
		tok, _, err := st.IssueAPIToken(c)
		if err != nil {
			t.Fatal(err)
		}
		return tok
	}
	fresh := t27Tokens(t, ts, time.Now)
	stale := t27Tokens(t, ts, func() time.Time { return time.Now().Add(-time.Hour) })
	if resp, body = t27Turn(ts, issue(fresh, nil)); resp.StatusCode != http.StatusOK {
		t.Fatalf("control: a token minted like the hub's for a live member must work: %d %s", resp.StatusCode, body)
	}
	tampered := bob.token[:strings.LastIndexByte(bob.token, '.')+1] + "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
	for _, tc := range []struct {
		name   string
		token  string
		status int
		code   string
	}{
		{"tampered", tampered, 401, "auth.unauthorized"},
		{"garbage", "x.y.z", 401, "auth.unauthorized"},
		{"expired", issue(stale, nil), 401, "auth.token_expired"},
		{"another room", issue(fresh, func(c *auth.APIClaims) { c.Room = "bravo" }), 403, "room.not_joined"},
		{"scope without turn", issue(fresh, func(c *auth.APIClaims) { c.Scope = []string{auth.ScopeAI} }), 403, "auth.forbidden"},
	} {
		resp, body := t27Turn(ts, tc.token)
		if resp.StatusCode != tc.status || t27Code(t, body) != tc.code {
			t.Errorf("%s: %d %s, want %d %s", tc.name, resp.StatusCode, body, tc.status, tc.code)
		}
		if strings.Contains(body, tc.token) {
			t.Errorf("%s: the token is in the answer", tc.name)
		}
	}
	if strings.Contains(ts.log.String(), bob.token) || strings.Contains(ts.log.String(), alice.token) {
		t.Fatal("an apiToken reached the log")
	}
}

func t27Stats(t *testing.T, ts *testServer, key string) (rooms, peers int) {
	t.Helper()
	resp, body := ts.get("/api/v1/stats", "Authorization", "Bearer "+key)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("/api/v1/stats: %d %s", resp.StatusCode, body)
	}
	return int(jsonField(t, body, "totalRooms").(float64)), int(jsonField(t, body, "totalPeers").(float64))
}

func TestDirectoryServesStatsMeetingsAndActiveRooms(t *testing.T) {
	e := t27Server(t, hooks{})
	ts, m, key := e.testServer, e.m, e.apiKey
	if rooms, peers := t27Stats(t, ts, key); rooms != 0 || peers != 0 {
		t.Fatalf("no room yet: %d rooms, %d peers", rooms, peers)
	}
	a1 := t27Join(t, m, "alpha", nil)
	a2 := t27Join(t, m, "alpha", nil)
	t27Join(t, m, "bravo", nil)

	if rooms, peers := t27Stats(t, ts, key); rooms != 2 || peers != 3 {
		t.Fatalf("stats: %d rooms, %d peers, want 2 and 3", rooms, peers)
	}

	resp, body := ts.get("/api/v1/activeRooms")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("activeRooms: %d %s", resp.StatusCode, body)
	}
	var active api27ActiveRooms
	if err := json.Unmarshal([]byte(body), &active); err != nil {
		t.Fatal(err)
	}
	got := map[string]int{}
	for _, r := range active.ActiveRooms {
		got[r.ID] = r.Peers
	}
	if len(got) != 2 || got["alpha"] != 2 || got["bravo"] != 1 {
		t.Fatalf("activeRooms: %s", body)
	}

	resp, body = ts.get("/api/v1/meetings", "Authorization", "Bearer "+key)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("meetings: %d %s", resp.StatusCode, body)
	}
	var meetings struct {
		Meetings []struct {
			RoomID    string `json:"roomId"`
			PeerCount int    `json:"peerCount"`
		} `json:"meetings"`
	}
	if err := json.Unmarshal([]byte(body), &meetings); err != nil {
		t.Fatal(err)
	}
	counts := map[string]int{}
	for _, mt := range meetings.Meetings {
		counts[mt.RoomID] = mt.PeerCount
	}
	if len(counts) != 2 || counts["alpha"] != 2 || counts["bravo"] != 1 {
		t.Fatalf("meetings: %s", body)
	}

	// A peer leaves: the count follows; the last one leaves: the room is no longer listed.
	t27Leave(t, m, "alpha", a1)
	if rooms, peers := t27Stats(t, ts, key); rooms != 2 || peers != 2 {
		t.Fatalf("after one leave: %d rooms, %d peers, want 2 and 2", rooms, peers)
	}
	t27Leave(t, m, "alpha", a2)
	if rooms, peers := t27Stats(t, ts, key); rooms != 1 || peers != 1 {
		t.Fatalf("after the last one left: %d rooms, %d peers, want 1 and 1", rooms, peers)
	}
	resp, body = ts.get("/api/v1/activeRooms")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("activeRooms: %d %s", resp.StatusCode, body)
	}
	active = api27ActiveRooms{}
	if err := json.Unmarshal([]byte(body), &active); err != nil {
		t.Fatal(err)
	}
	if len(active.ActiveRooms) != 1 || active.ActiveRooms[0].ID != "bravo" {
		t.Fatalf("the emptied room must not be listed: %s", body)
	}
	resp, body = ts.get("/api/v1/meetings", "Authorization", "Bearer "+key)
	if resp.StatusCode != http.StatusOK || strings.Contains(body, "alpha") {
		t.Fatalf("the emptied room must not be in meetings: %d %s", resp.StatusCode, body)
	}
}

type api27ActiveRooms struct {
	ActiveRooms []struct {
		ID    string `json:"id"`
		Peers int    `json:"peers"`
	} `json:"activeRooms"`
}

// The page helper that polls "is the host here yet" reads the same directory.
func TestDirectoryIsWidgetRoomActive(t *testing.T) {
	e := t27Server(t, hooks{})
	ts, m := e.testServer, e.m
	ask := func(id string) bool {
		resp, body := ts.do(http.MethodPost, "/isWidgetRoomActive", `{"roomId":"`+id+`"}`)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("isWidgetRoomActive: %d %s", resp.StatusCode, body)
		}
		return jsonField(t, body, "message") == true
	}
	if ask("lobby") {
		t.Fatal("an empty room is not active")
	}
	mem := t27Join(t, m, "lobby", nil)
	if !ask("lobby") {
		t.Fatal("a room with a member is active")
	}
	t27Leave(t, m, "lobby", mem)
	if ask("lobby") {
		t.Fatal("a room whose last member left is not active")
	}
}

// IsActive and IsMember read the member snapshot: no command, so no hub can make them wait.
func TestDirectoryAdapter(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	m := room.NewManager(ctx, room.Deps{}, room.DefaultConfig())
	defer func() {
		sctx, scancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer scancel()
		_ = m.Shutdown(sctx, "test end")
	}()
	d := roomDirectory{m: m}
	if d.IsActive(ctx, "alpha") || d.IsMember("alpha", "nobody") {
		t.Fatal("an unknown room is neither active nor has members")
	}
	if _, _, err := m.GetOrCreate(ctx, "alpha", true, room.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	if d.IsActive(ctx, "alpha") {
		t.Fatal("an existing room without members is not active")
	}
	sums, err := d.Snapshot(ctx)
	if err != nil || len(sums) != 1 || sums[0].ID != "alpha" || sums[0].Members != 0 || sums[0].Busy {
		t.Fatalf("snapshot: %+v %v", sums, err)
	}
	mem := t27Join(t, m, "bravo", nil)
	if !d.IsActive(ctx, "bravo") || !d.IsMember("bravo", string(mem.sid)) || d.IsMember("alpha", string(mem.sid)) || d.IsMember("bravo", "nobody") {
		t.Fatal("membership of the joined session is not reflected")
	}
	done, stop := context.WithCancel(ctx)
	stop()
	if d.IsActive(done, "bravo") {
		t.Fatal("a cancelled context is not active")
	}
	if _, err := d.Snapshot(done); err == nil {
		t.Fatal("snapshot with a cancelled context must fail")
	}
}

// t27BlockingConn is a connection that violates the PeerConn contract on purpose: once armed,
// Send parks, which parks the hub goroutine of its room, i.e. a busy hub.
type t27BlockingConn struct {
	*roomtest.FakeConn
	armed   atomic.Bool
	entered chan struct{}
	release chan struct{}
	once    sync.Once
}

func newT27BlockingConn(id string) *t27BlockingConn {
	return &t27BlockingConn{FakeConn: roomtest.NewFakeConn(id), entered: make(chan struct{}), release: make(chan struct{})}
}

func (c *t27BlockingConn) Send(f room.OutboundFrame) bool {
	if c.armed.Load() {
		c.once.Do(func() { close(c.entered) })
		<-c.release
	}
	return c.FakeConn.Send(f)
}

func (c *t27BlockingConn) unblock() {
	select {
	case <-c.release:
	default:
		close(c.release)
	}
}

// A hub that is busy is reported as such, REST answers anyway, and the apiToken of a member of
// that very hub is still checked (the membership read never enters the hub).
func TestDirectoryBusyHubIsReportedAndNeverBlocks(t *testing.T) {
	e := t27Server(t, hooks{})
	ts, m, key := e.testServer, e.m, e.apiKey
	t27Join(t, m, "bravo", nil) // a healthy room next to the busy one
	slow := newT27BlockingConn("t27-slow")
	alice := t27Join(t, m, "alpha", slow)

	// The next broadcast of alpha (a second member joining) parks its hub inside slow.Send.
	slow.armed.Store(true)
	joinDone := make(chan struct{})
	var joinErr error
	go func() {
		defer close(joinDone)
		_, joinErr = t27TryJoin(m, "alpha", nil)
	}()
	t.Cleanup(func() { // runs before the server stops: the hub must be free to shut down
		slow.unblock()
		<-joinDone
		if joinErr != nil {
			t.Errorf("the second join: %v", joinErr)
		}
	})
	select {
	case <-slow.entered:
	case <-time.After(10 * time.Second):
		t.Fatal("the hub never reached the blocking connection")
	}

	start := time.Now()
	resp, body := ts.get("/api/v1/meetings", "Authorization", "Bearer "+key)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("meetings with a busy hub: %d %s", resp.StatusCode, body)
	}
	if took := time.Since(start); took > 5*time.Second {
		t.Fatalf("the answer waited %v for a busy hub", took)
	}
	var meetings struct {
		Meetings []struct {
			RoomID    string `json:"roomId"`
			PeerCount int    `json:"peerCount"`
			Busy      bool   `json:"busy"`
		} `json:"meetings"`
	}
	if err := json.Unmarshal([]byte(body), &meetings); err != nil {
		t.Fatal(err)
	}
	busy := map[string]bool{}
	for _, mt := range meetings.Meetings {
		busy[mt.RoomID] = mt.Busy
		if mt.RoomID == "bravo" && mt.PeerCount != 1 {
			t.Errorf("the healthy room must keep its count: %+v", mt)
		}
		if mt.RoomID == "alpha" && mt.PeerCount < 1 {
			t.Errorf("a busy room keeps the member count of its snapshot (alice at least): %+v", mt)
		}
	}
	if len(busy) != 2 || !busy["alpha"] || busy["bravo"] {
		t.Fatalf("busy flags: %s", body)
	}
	if rooms, peers := t27Stats(t, ts, key); rooms != 2 || peers < 2 {
		t.Fatalf("stats must still count the busy room and its members: %d rooms, %d peers", rooms, peers)
	}
	if resp, body := t27Turn(ts, alice.token); resp.StatusCode != http.StatusOK {
		t.Fatalf("a member of a busy hub keeps its REST access: %d %s", resp.StatusCode, body)
	}
}

// The manager is the application's: closing the application stops it (no goroutine is left,
// the package's goleak check would fail), and a room can no longer be created.
func TestDirectoryManagerStopsWithTheApplication(t *testing.T) {
	// hooks.Closers are registered first, so they run last: when this one has run, every
	// closer of the application, the manager's included, has.
	closed := make(chan struct{})
	e := t27Server(t, hooks{Closers: []func(){func() { close(closed) }}})
	m := e.m
	t27Join(t, m, "alpha", nil)
	e.cancel()
	select {
	case <-closed:
	case <-time.After(15 * time.Second):
		t.Fatal("the application did not close")
	}
	if _, _, err := m.GetOrCreate(context.Background(), "late", true, room.CreateOptions{}); err == nil {
		t.Fatal("the manager still creates rooms after the application closed")
	}
}
