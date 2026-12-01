package room_test

import (
	"context"
	"crypto/sha1" // #nosec G505 -- test stand-in for the coturn credential shape
	"encoding/base64"
	"encoding/json"
	"fmt"
	"sync/atomic"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/room/roomtest"
)

// Helpers of the join/leave tests (P2-T10). Names carry the jt prefix.

const jtRootSecret = "0123456789abcdef0123456789abcdef" // an untyped constant converts to config.Secret

// jtTurn is a TurnIssuer whose credential names the peer, so that a test can tell whose it is.
type jtTurn struct{}

func (jtTurn) Issue(p room.PeerID, now time.Time) ([]protocol.ICEServer, time.Time) {
	exp := now.Add(time.Hour)
	user := fmt.Sprintf("%d:%s", exp.Unix(), p)
	return []protocol.ICEServer{{URLs: []string{"turn:turn.test:3478"}, Username: user, Credential: jtCredential(user)}}, exp
}

// jtCredential is a stand-in for base64(HMAC-SHA1(secret, username)): 20 bytes, base64 encoded.
func jtCredential(username string) string {
	sum := sha1.Sum([]byte(username)) // #nosec G401 -- shape of a test credential, not a security use
	return base64.StdEncoding.EncodeToString(sum[:])
}

// jtEnv is a manager with real service tokens and open rooms.
type jtEnv struct {
	t      *testing.T
	h      *roomtest.Harness
	tokens *auth.ServiceTokens
	seq    atomic.Int64
	// policy builds the policy of a room id (default: open).
	policy func(id room.RoomID) auth.RoomPolicy
	limits room.RoomLimits
	hubs   map[room.RoomID]room.RoomHub
}

func newJT(t *testing.T, cfg room.Config, mod ...func(*jtEnv, *room.Deps)) *jtEnv {
	t.Helper()
	e := &jtEnv{t: t, limits: room.RoomLimits{MaxParticipants: 8}, hubs: map[room.RoomID]room.RoomHub{}}
	e.policy = func(id room.RoomID) auth.RoomPolicy {
		return auth.RoomPolicy{Room: string(id), Modes: auth.NewModeSet(auth.ModeOpen), RuleIndex: -1}
	}
	kr, err := auth.NewKeyring(jtRootSecret)
	if err != nil {
		t.Fatal(err)
	}
	e.h = roomtest.NewHarnessDeps(t, cfg, func(d *room.Deps) {
		tk, err := auth.NewServiceTokens(kr, auth.WithServiceTokenClock(func() time.Time { return e.h.Clock.Now() }))
		if err != nil {
			t.Fatal(err)
		}
		e.tokens = tk
		d.Tokens = tk
		d.Turn = jtTurn{}
		for _, m := range mod {
			m(e, d)
		}
	})
	return e
}

// hub returns the hub of id, creating it with the environment's policy and limits.
func (e *jtEnv) hub(id room.RoomID) room.RoomHub {
	e.t.Helper()
	if h, ok := e.hubs[id]; ok {
		return h
	}
	opts := room.CreateOptions{Limits: e.limits, Policy: e.policy(id)}
	if main, ok := protocol.MainRoomOf(string(id)); ok && main != string(id) {
		opts.Parent = &room.BreakoutLink{ParentID: room.RoomID(main)}
		opts.Policy = e.policy(room.RoomID(main))
		e.hub(room.RoomID(main)) // a sub-room whose parent is not there closes itself (breakout_link.go): the fixtures have one
	}
	h, _, err := e.h.Manager.GetOrCreate(context.Background(), id, true, opts)
	if err != nil {
		e.t.Fatal(err)
	}
	e.hubs[id] = h
	return h
}

// jtClient is one scripted session.
type jtClient struct {
	conn  *roomtest.FakeConn
	sid   room.SessionID
	pid   room.PeerID
	uuid  string
	ident auth.ConnectIdentity
	join  protocol.RoomJoin
	// committed records the Committed callbacks (waiting flags), in order, and framesAtCommit how many
	// frames the connection held when each ran (the callback must precede the response frame).
	committed      []bool
	framesAtCommit []int
	// remembered records the frames passed to Remember, and framesAtRemember how many frames the
	// connection held then (the hook must precede the frame on the wire).
	remembered       [][]byte
	framesAtRemember []int
}

func jtUUID(prefix string, n int64) string { return fmt.Sprintf("%s-0000-7000-8000-%012d", prefix, n) }

// client makes a session that will ask for name.
func (e *jtEnv) client(name string) *jtClient {
	n := e.seq.Add(1)
	c := &jtClient{
		conn: roomtest.NewFakeConn(fmt.Sprintf("conn-%d", n)),
		sid:  room.SessionID(jtUUID("01890000", 1000+n)),
		pid:  room.PeerID(jtUUID("01891111", n)),
		uuid: fmt.Sprintf("11111111-2222-4333-8444-%012d", n),
	}
	c.join = protocol.RoomJoin{
		DisplayName: name, ClientUUID: c.uuid,
		Media:  protocol.PeerMedia{HasAudio: true, HasVideo: true, Audio: true},
		Client: protocol.PeerClient{OS: "macOS 15.1", Browser: "Chrome 131", Device: protocol.DeviceDesktop},
	}
	return c
}

// cmd builds the JoinCmd of c and the channel of its answer.
func (c *jtClient) cmd(id string) (room.JoinCmd, chan room.Reply[room.JoinResult]) {
	ch := room.NewReply[room.JoinResult]()
	return room.JoinCmd{
		JoinID:   id,
		Session:  room.SessionRef{ID: c.sid, PeerID: c.pid, Conn: c.conn, ClientUUID: c.uuid},
		Identity: c.ident, Join: c.join,
		Committed: func(w bool) {
			c.committed = append(c.committed, w)
			c.framesAtCommit = append(c.framesAtCommit, len(c.conn.Frames()))
		},
		Remember: func(f []byte) {
			c.remembered = append(c.remembered, f)
			c.framesAtRemember = append(c.framesAtRemember, len(c.conn.Frames()))
		},
		Reply: ch,
	}, ch
}

// joinOutcome is what one join returned.
type joinOutcome struct {
	Res room.JoinResult
	Err *protocol.ErrorBody
}

// String keeps failure messages short (the frame is JSON, not worth printing as bytes).
func (o joinOutcome) String() string {
	return fmt.Sprintf("{type=%q denied=%+v err=%+v frame=%d bytes}", o.Res.Type, o.Res.Denied, o.Err, len(o.Res.Frame))
}

// join submits the JoinCmd of c to hub and waits for the answer.
func (e *jtEnv) join(hub room.RoomHub, c *jtClient) joinOutcome {
	e.t.Helper()
	return e.joinID(hub, c, fmt.Sprintf("01892222-0000-7000-8000-%012d", e.seq.Add(1)))
}

func (e *jtEnv) joinID(hub room.RoomHub, c *jtClient, id string) joinOutcome {
	e.t.Helper()
	cmd, ch := c.cmd(id)
	if err := hub.Submit(context.Background(), cmd); err != nil {
		e.t.Fatalf("submit: %v", err)
	}
	rep, err := room.Await(context.Background(), hub, ch)
	if err != nil {
		e.t.Fatalf("await: %v", err)
	}
	return joinOutcome{Res: rep.Value, Err: rep.Err}
}

// mustJoin joins and requires room.joined.
func (e *jtEnv) mustJoin(hub room.RoomHub, c *jtClient) protocol.RoomJoined {
	e.t.Helper()
	o := e.join(hub, c)
	if o.Err != nil || o.Res.Type != "room.joined" {
		e.t.Fatalf("join %q: type=%s err=%+v denied=%+v", c.join.DisplayName, o.Res.Type, o.Err, o.Res.Denied)
	}
	return jtDecodeJoined(e.t, o.Res.Frame)
}

// leave submits a LeaveCmd and returns the error body (nil on success).
func (e *jtEnv) leave(hub room.RoomHub, c *jtClient, reason protocol.LeaveReason) *protocol.ErrorBody {
	e.t.Helper()
	ch := room.NewReply[struct{}]()
	if err := hub.Submit(context.Background(), room.LeaveCmd{Session: c.sid, Reason: reason, Reply: ch}); err != nil {
		e.t.Fatalf("submit leave: %v", err)
	}
	rep, err := room.Await(context.Background(), hub, ch)
	if err != nil {
		e.t.Fatalf("await leave: %v", err)
	}
	return rep.Err
}

func jtEnvelope(t testing.TB, b []byte) protocol.Envelope {
	t.Helper()
	var env protocol.Envelope
	if err := json.Unmarshal(b, &env); err != nil {
		t.Fatalf("frame is not an envelope: %v: %s", err, b)
	}
	return env
}

// frames decodes what the connection received.
func jtFrames(t testing.TB, c *roomtest.FakeConn) []protocol.Envelope {
	t.Helper()
	var out []protocol.Envelope
	for _, f := range c.Frames() {
		out = append(out, jtEnvelope(t, f.Bytes))
	}
	return out
}

func jtOfType(t testing.TB, c *roomtest.FakeConn, typ protocol.MessageType) []protocol.Envelope {
	t.Helper()
	var out []protocol.Envelope
	for _, e := range jtFrames(t, c) {
		if e.Type == typ {
			out = append(out, e)
		}
	}
	return out
}

func jtTypes(t testing.TB, c *roomtest.FakeConn) []string {
	t.Helper()
	var out []string
	for _, e := range jtFrames(t, c) {
		out = append(out, string(e.Type))
	}
	return out
}

func jtDecode[T any](t testing.TB, raw json.RawMessage) T {
	t.Helper()
	var v T
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatalf("payload: %v: %s", err, raw)
	}
	return v
}

// jtDecodeJoined decodes a room.joined frame and requires it to be a well-formed snapshot: it passes
// the Validate and the CheckInvariants of the protocol package.
func jtDecodeJoined(t testing.TB, frame []byte) protocol.RoomJoined {
	t.Helper()
	env := jtEnvelope(t, frame)
	if env.Type != "room.joined" {
		t.Fatalf("type = %s, want room.joined", env.Type)
	}
	j := jtDecode[protocol.RoomJoined](t, env.Payload)
	if err := j.Validate(protocol.NewValidator()); err != nil {
		t.Fatalf("room.joined does not validate: %v", err)
	}
	if err := j.CheckInvariants(protocol.NewValidator()); err != nil {
		t.Fatalf("room.joined breaks an invariant: %v", err)
	}
	return j
}

func jtPresenterIdentity(subject string) auth.ConnectIdentity {
	return auth.ConnectIdentity{Principal: auth.Principal{Subject: subject, Name: "Presenter", Presenter: true, Source: auth.SourceOIDC}}
}

func jtVerifiedIdentity(subject, name string, lock bool) auth.ConnectIdentity {
	return auth.ConnectIdentity{Principal: auth.Principal{Subject: subject, Name: name, Source: auth.SourceOIDC, LockName: lock}}
}

// jtCountEvents counts the events of one name.
func jtCountEvents(evs []room.Event, name string) int {
	n := 0
	for _, e := range evs {
		if e.EventName() == name {
			n++
		}
	}
	return n
}
