package signaling

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// Tests of the access controls over the real router and real WebSocket clients (P2-T11): room.lock, room.unlock,
// room.joinlock.set, the password of room.join and room.password.check. The pool is the real bcrypt worker pool (cheapest
// cost) and the limiter the real one, on the fake clock. Names carry the ta11 prefix.

type ta11 struct {
	*t13
}

func newTA11(t *testing.T, access ...config.AccessConfig) *ta11 {
	t.Helper()
	cfg := t10Open()
	if len(access) > 0 {
		cfg = access[0]
	}
	pol, err := auth.NewAccessPolicy(cfg)
	if err != nil {
		t.Fatal(err)
	}
	kr, err := auth.NewKeyring(t10Secret)
	if err != nil {
		t.Fatal(err)
	}
	tokens, err := auth.NewServiceTokens(kr)
	if err != nil {
		t.Fatal(err)
	}
	x := &t13{}
	ctx, cancel := context.WithCancel(context.Background())
	pool := auth.NewBcryptWorkerPool(ctx, auth.WithPoolCost(4))
	rooms := &t13Rooms{t07Rooms: &t07Rooms{}}
	install := func(o *Options) {
		x.mgr = room.NewManager(ctx, room.Deps{
			Clock: o.Clock, Tokens: tokens, Logger: o.Logger,
			Passwords: pool, Attempts: auth.NewAttemptLimiter(auth.WithLimiterClock(o.Clock)),
		}, room.Config{IdleTTL: 48 * time.Hour})
		d, err := NewHubDispatcher(ctx, HubDispatcherOptions{
			Rooms: x.mgr, Policy: func() *auth.AccessPolicy { return pol },
			Limits: func() room.RoomLimits { return room.RoomLimits{MaxParticipants: 3} },
			Clock:  o.Clock, Logger: o.Logger,
		})
		if err != nil {
			t.Fatal(err)
		}
		x.disp = d
		rooms.disp.Store(d)
		rt, err := NewMessageRouter(MessageRouterOptions{Dispatcher: d, Clock: o.Clock, Logger: o.Logger, ICE: o.Welcome})
		if err != nil {
			t.Fatal(err)
		}
		o.Router, o.Rooms = rt, rooms
		x.t09 = &t09{disp: &t09Disp{}, rt: rt}
	}
	env := newT07(t, install)
	env.rooms = rooms.t07Rooms
	x.t07Env = env
	t.Cleanup(func() { // runs before the handler's own cleanup
		x.disp.Close()
		sctx, c := context.WithTimeout(context.Background(), 20*time.Second)
		defer c()
		done := make(chan struct{})
		go func() { _ = x.mgr.Shutdown(sctx, "test cleanup"); close(done) }()
		for stop := false; !stop; {
			select {
			case <-done:
				stop = true
			case <-time.After(5 * time.Millisecond):
				env.clk.Advance(time.Second)
			}
		}
		cancel()
		pool.Close()
	})
	return &ta11{t13: x}
}

// joinPW sends room.join with a password and returns its id.
func (cl *t09Client) joinPW(roomID, name, pw string) string {
	cl.t.Helper()
	cl.n++
	p := t10JoinPayload(name, cl.n)
	p.Password = pw
	return cl.send("room.join", roomID, "", p)
}

// recvDenied reads the typed response of the join id and requires room.denied.
func (cl *t09Client) recvDenied(id string) protocol.RoomDenied {
	cl.t.Helper()
	env := cl.recvType("room.denied")
	if env.AckOf != id {
		cl.t.Fatalf("room.denied ackOf = %q, want %q", env.AckOf, id)
	}
	return jtDecode[protocol.RoomDenied](cl.t, env.Payload)
}

// check sends room.password.check for roomID and returns the id.
func (cl *t09Client) check(roomID, pw string) string {
	cl.t.Helper()
	return cl.send("room.password.check", roomID, "", protocol.RoomPasswordCheck{Password: pw})
}

// recvCheck reads the ack of a check and decodes the result.
func (cl *t09Client) recvCheck(id string) protocol.RoomPasswordCheckResult {
	cl.t.Helper()
	a := cl.recvAck(id)
	if !a.OK {
		cl.t.Fatalf("check failed: %+v", a.Error)
	}
	var r protocol.RoomPasswordCheckResult
	if err := json.Unmarshal(a.Result, &r); err != nil {
		cl.t.Fatal(err)
	}
	return r
}

// A request of the host: room.updated reaches the sender BEFORE its ack; the others get the push; a guest is refused by the hub.
func TestAccessLockUnlockJoinLockOverWebSocket(t *testing.T) {
	x := newTA11(t)
	cs := x.room("room-a", "Host", "Guest")
	host, guest := cs[0], cs[1]

	id := host.send("room.lock", "room-a", "", protocol.RoomLock{Password: "s3cret"})
	env := host.recvType("room.updated")
	if up := jtDecode[protocol.RoomUpdated](t, env.Payload); up.Locked == nil || !*up.Locked || up.By != host.w.PeerID {
		t.Fatalf("room.updated = %+v", up)
	}
	if a := host.recvAck(id); !a.OK || len(a.Result) != 0 {
		t.Fatalf("ack = %+v", a)
	}
	guest.recvType("room.updated")

	// the role comes from the hub's table: a guest is refused whatever it says
	gid := guest.send("room.lock", "room-a", "", protocol.RoomLock{Password: "mine"})
	guest.wantFailure(gid, protocol.CodeAuthForbidden)
	gid = guest.send("room.joinlock.set", "room-a", "", protocol.RoomJoinLockSet{Enabled: true})
	guest.wantFailure(gid, protocol.CodeAuthForbidden)
	host.requireQuiet()

	// a joiner without the password, with a wrong one, with the right one
	c := x.dial()
	jid := c.joinPW("room-a", "Carol", "")
	if d := c.recvDenied(jid); d.Reason != protocol.DenyLocked || d.Detail != "password_required" {
		t.Fatalf("denied = %+v", d)
	}
	jid = c.joinPW("room-a", "Carol", "nope")
	if d := c.recvDenied(jid); d.Reason != protocol.DenyLocked || d.Detail != "password_invalid" {
		t.Fatalf("denied = %+v", d)
	}
	jid = c.joinPW("room-a", "Carol", "s3cret")
	if env := c.recvType("room.joined"); env.AckOf != jid {
		t.Fatalf("room.joined ackOf = %q, want %q", env.AckOf, jid)
	} else if j := jtDecode[protocol.RoomJoined](t, env.Payload); !j.Room.Locked {
		t.Fatal("room.joined does not say that the room is locked")
	}
	host.recvType("room.peer.joined")

	// unlock, join lock
	id = host.send("room.unlock", "room-a", "", protocol.RoomUnlock{})
	host.recvType("room.updated")
	host.recvAck(id)
	id = host.send("room.joinlock.set", "room-a", "", protocol.RoomJoinLockSet{Enabled: true})
	env = host.recvType("room.updated")
	if up := jtDecode[protocol.RoomUpdated](t, env.Payload); up.JoinLocked == nil || !*up.JoinLocked || up.Locked != nil {
		t.Fatalf("room.updated = %+v", up)
	}
	host.recvAck(id)
	// the room has 3 members' worth of space (limit 3) but the join lock refuses a guest
	d := x.dial()
	jid = d.joinPW("room-a", "Dave", "")
	if dn := d.recvDenied(jid); dn.Reason != protocol.DenyJoinLocked {
		t.Fatalf("denied = %+v", dn)
	}
}

// The participant limit over the wire: the fourth session of a room of three is refused.
func TestAccessFullRoomOverWebSocket(t *testing.T) {
	x := newTA11(t)
	x.room("room-a", "A", "B", "C")
	d := x.dial()
	id := d.joinPW("room-a", "D", "")
	if dn := d.recvDenied(id); dn.Reason != protocol.DenyFull {
		t.Fatalf("denied = %+v", dn)
	}
}

// room.password.check of a session that is not a member: no room is created, an unknown room and a room without a password are
// indistinguishable, a locked room says so and checks the password with the limiter of the join.
func TestAccessPasswordCheckOverWebSocket(t *testing.T) {
	x := newTA11(t)
	cs := x.room("room-a", "Host")
	host := cs[0]
	x.room("room-open", "Owner")
	id := host.send("room.lock", "room-a", "", protocol.RoomLock{Password: "s3cret"})
	host.recvType("room.updated")
	host.recvAck(id)

	p := x.dial() // not a member of anything
	// unknown room: {false,false}, and the room is NOT created
	if r := p.recvCheck(p.check("room-ghost", "x")); r != (protocol.RoomPasswordCheckResult{}) {
		t.Fatalf("unknown room = %+v", r)
	}
	if _, ok := x.mgr.Get("room-ghost"); ok {
		t.Fatal("a password check created a room")
	}
	// an existing room without a password gives the very same answer
	if r := p.recvCheck(p.check("room-open", "x")); r != (protocol.RoomPasswordCheckResult{}) {
		t.Fatalf("open room = %+v", r)
	}
	step := func() { x.clk.Advance(time.Second) } // the type is limited to 1/s, burst 3 per connection
	step()
	if r := p.recvCheck(p.check("room-a", "")); r != (protocol.RoomPasswordCheckResult{Locked: true}) {
		t.Fatalf("question = %+v", r)
	}
	step()
	if r := p.recvCheck(p.check("room-a", "nope")); r != (protocol.RoomPasswordCheckResult{Locked: true}) {
		t.Fatalf("wrong = %+v", r)
	}
	step()
	if r := p.recvCheck(p.check("room-a", "s3cret")); r != (protocol.RoomPasswordCheckResult{Locked: true, OK: true}) {
		t.Fatalf("right = %+v", r)
	}
	// five wrong passwords block the key; the sixth is refused with the time left
	for range 5 {
		step()
		p.recvCheck(p.check("room-a", "nope"))
	}
	step()
	id = p.check("room-a", "s3cret")
	if e := p.wantFailure(id, protocol.CodeRoomPasswordBlocked); e.RetryAfterMs != (15*time.Minute - time.Second).Milliseconds() { // a second has passed since the block began
		t.Fatalf("error = %+v", e)
	}
	// the join of the same address is blocked by the same key
	j := x.dial()
	jid := j.joinPW("room-a", "Joe", "s3cret")
	if d := j.recvDenied(jid); d.Detail != "password_blocked" || d.RetryAfterMs <= 0 {
		t.Fatalf("denied = %+v", d)
	}
	host.requireQuiet()
}

// Under a static password rule that covers every room ("*") the probe must not tell a live room from an unknown or an emptied
// one: the same answer for the three, whatever password it carries, and nothing is created.
func TestAccessPasswordCheckIsNoOracleUnderAStaticRule(t *testing.T) {
	hash, err := auth.HashPassword([]byte("room-pass"), 4)
	if err != nil {
		t.Fatal(err)
	}
	x := newTA11(t, config.AccessConfig{
		Default: config.AccessDefault{Mode: []string{"open"}},
		Rules:   []config.AccessRule{{Match: "*", Mode: []string{"password"}, PasswordHash: config.Secret(hash)}},
	})
	live := x.dial()
	live.joinPW("room-live", "Host", "room-pass")
	live.recvType("room.joined")
	gone := x.dial()
	gone.joinPW("room-gone", "Host", "room-pass")
	gone.recvType("room.joined")
	id := gone.send("room.leave", "room-gone", "", protocol.RoomLeave{})
	gone.recvAck(id) // the hub stays alive (idle ttl), empty

	p := x.dial()
	for _, room := range []string{"room-live", "room-gone", "room-ghost"} {
		for _, pw := range []string{"", "room-pass", "wrong"} {
			x.clk.Advance(time.Second)
			if r := p.recvCheck(p.check(room, pw)); r != (protocol.RoomPasswordCheckResult{}) {
				t.Fatalf("%s with password %q = %+v, want {locked:false ok:false} for every room", room, pw, r)
			}
		}
	}
	if _, ok := x.mgr.Get("room-ghost"); ok {
		t.Fatal("a password check created a room")
	}
}
