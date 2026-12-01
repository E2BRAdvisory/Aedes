package room_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/room/roomtest"
)

// Tests of the access gates (P2-T11): room.lock / room.unlock / room.joinlock.set, the password steps of the
// join (runtime lock and static password mode), room.password.check and the participant limit. Helpers carry the ac prefix.

// acBcryptCost is the cheapest bcrypt cost: the tests compare real hashes, they do not measure them.
const acBcryptCost = 4

// ---- doubles ----

// acPool is a PasswordPool that does real bcrypt at the cheapest cost on a goroutine of its own. Jobs can be
// held (HoldVerify, HoldHash) until released, to prove what the hub does while the pool works, and a pool
// can refuse jobs (a full queue).
type acPool struct {
	t  testing.TB
	wg sync.WaitGroup

	mu               sync.Mutex
	gateV, gateH     chan struct{}
	refuseV, refuseH bool
	started          chan struct{}

	verifies, hashes atomic.Int64
}

func newACPool(t testing.TB) *acPool {
	p := &acPool{t: t, started: make(chan struct{}, 64)}
	t.Cleanup(p.close) // registered before the harness: it runs after the manager is shut down
	return p
}

func (p *acPool) close() {
	p.ReleaseVerify()
	p.ReleaseHash()
	p.wg.Wait()
}

// HoldVerify makes the comparisons accepted from now on wait for ReleaseVerify.
func (p *acPool) HoldVerify() {
	p.mu.Lock()
	p.gateV = make(chan struct{})
	p.mu.Unlock()
}

// ReleaseVerify lets the held comparisons run and stops holding.
func (p *acPool) ReleaseVerify() {
	p.mu.Lock()
	if p.gateV != nil {
		close(p.gateV)
		p.gateV = nil
	}
	p.mu.Unlock()
}

// NextVerify releases the held comparisons and holds the ones accepted from now on (a held comparison whose result makes
// the hub submit another one: the new one waits for the next call).
func (p *acPool) NextVerify() {
	p.mu.Lock()
	old := p.gateV
	p.gateV = make(chan struct{})
	p.mu.Unlock()
	if old != nil {
		close(old)
	}
}

// HoldHash and ReleaseHash are the same for the hashing jobs.
func (p *acPool) HoldHash() {
	p.mu.Lock()
	p.gateH = make(chan struct{})
	p.mu.Unlock()
}

func (p *acPool) ReleaseHash() {
	p.mu.Lock()
	if p.gateH != nil {
		close(p.gateH)
		p.gateH = nil
	}
	p.mu.Unlock()
}

// Refuse makes the pool refuse the jobs of a kind (its queue is full).
func (p *acPool) Refuse(verify, hash bool) {
	p.mu.Lock()
	p.refuseV, p.refuseH = verify, hash
	p.mu.Unlock()
}

// WaitHeld returns once a held job has reached the pool.
func (p *acPool) WaitHeld() {
	p.t.Helper()
	select {
	case <-p.started:
	case <-time.After(5 * time.Second):
		p.t.Fatal("no held job reached the pool")
	}
}

func (p *acPool) Verify(_ context.Context, hash, pw []byte, done func(bool)) bool {
	p.mu.Lock()
	refuse, gate := p.refuseV, p.gateV
	p.mu.Unlock()
	if refuse {
		return false
	}
	h, w := bytes.Clone(hash), bytes.Clone(pw)
	p.verifies.Add(1)
	p.wg.Add(1)
	go func() {
		defer p.wg.Done()
		if gate != nil {
			p.started <- struct{}{}
			<-gate
		}
		done(auth.VerifyPassword(h, w))
	}()
	return true
}

func (p *acPool) Hash(_ context.Context, pw []byte, done func([]byte, error)) bool {
	p.mu.Lock()
	refuse, gate := p.refuseH, p.gateH
	p.mu.Unlock()
	if refuse {
		return false
	}
	w := bytes.Clone(pw)
	p.hashes.Add(1)
	p.wg.Add(1)
	go func() {
		defer p.wg.Done()
		if gate != nil {
			p.started <- struct{}{}
			<-gate
		}
		done(auth.HashPassword(w, acBcryptCost))
	}()
	return true
}

// acEnv is a join environment with the access ports wired: the pool above and a real attempt limiter on the fake clock.
type acEnv struct {
	*jtEnv
	pool *acPool
	lim  *auth.AttemptLimiter
	logs *rlBuf
}

type acOpts struct {
	cfg    room.Config
	policy func(room.RoomID) auth.RoomPolicy
	// max is room.max_participants (0: the default of the join tests, 8; -1: unlimited).
	max               int
	noPool, noLimiter bool
}

func newAC(t *testing.T, o acOpts) *acEnv {
	t.Helper()
	x := &acEnv{pool: newACPool(t), logs: &rlBuf{}}
	x.jtEnv = newJT(t, o.cfg, func(e *jtEnv, d *room.Deps) {
		if o.policy != nil {
			e.policy = o.policy
		}
		switch {
		case o.max > 0:
			e.limits.MaxParticipants = o.max
		case o.max < 0:
			e.limits.MaxParticipants = 0
		}
		d.Logger = slog.New(slog.NewJSONHandler(x.logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
		if !o.noPool {
			d.Passwords = x.pool
		}
		if !o.noLimiter {
			x.lim = auth.NewAttemptLimiter(auth.WithLimiterClock(d.Clock))
			d.Attempts = x.lim
		}
	})
	return x
}

// acHash is the bcrypt hash of pw at the test cost.
func acHash(t testing.TB, pw string) string {
	t.Helper()
	h, err := auth.HashPassword([]byte(pw), acBcryptCost)
	if err != nil {
		t.Fatal(err)
	}
	return string(h)
}

// acStatic is a policy in password mode whose password is pw.
func acStatic(t testing.TB, pw string) func(room.RoomID) auth.RoomPolicy {
	hash := acHash(t, pw)
	return func(id room.RoomID) auth.RoomPolicy {
		pol := auth.RoomPolicy{Room: string(id), Modes: auth.NewModeSet(auth.ModePassword), RuleIndex: 0}
		acSetSecret(&pol.PasswordHash, hash) // the field is a config.Secret, which room (tests included) may not import
		return pol
	}
}

// acSetSecret stores s in a string-based secret type that the caller cannot name.
func acSetSecret[S ~string](dst *S, s string) { *dst = S(s) }

func (x *acEnv) lock(hub room.RoomHub, c *jtClient, pw string) rlOut {
	x.t.Helper()
	return x.rlSubmit(hub, c, func(b room.MemberCmd) room.Command { return room.LockCmd{MemberCmd: b, Password: pw} })
}

func (x *acEnv) unlock(hub room.RoomHub, c *jtClient) rlOut {
	x.t.Helper()
	return x.rlSubmit(hub, c, func(b room.MemberCmd) room.Command { return room.UnlockCmd{MemberCmd: b} })
}

func (x *acEnv) joinLockSet(hub room.RoomHub, c *jtClient, on bool) rlOut {
	x.t.Helper()
	return x.rlSubmit(hub, c, func(b room.MemberCmd) room.Command { return room.JoinLockCmd{MemberCmd: b, Enabled: on} })
}

func (x *acEnv) mustAck(o rlOut) {
	x.t.Helper()
	if o.Err != nil {
		x.t.Fatalf("request failed: %+v", o.Err)
	}
}

func acWantErr(t testing.TB, o rlOut, code protocol.ErrorCode) {
	t.Helper()
	if o.Err == nil || o.Err.Code != code {
		t.Fatalf("answer = %+v, want failure %s", o.Err, code)
	}
}

// acAsync is a join in flight.
type acAsync struct {
	ch  chan room.Reply[room.JoinResult]
	hub room.RoomHub
}

// startJoin submits the join of c with password pw and returns without waiting for the answer.
func (x *acEnv) startJoin(hub room.RoomHub, c *jtClient, pw string) *acAsync {
	x.t.Helper()
	c.join.Password = pw
	cmd, ch := c.cmd(fmt.Sprintf("01892222-0000-7000-8000-%012d", x.seq.Add(1)))
	if err := hub.Submit(bg(), cmd); err != nil {
		x.t.Fatalf("submit: %v", err)
	}
	return &acAsync{ch: ch, hub: hub}
}

// wait returns the answer of the join (or fails after 5 s).
func (a *acAsync) wait(t testing.TB) joinOutcome {
	t.Helper()
	ctx, cancel := context.WithTimeout(bg(), 5*time.Second)
	defer cancel()
	rep, err := room.Await(ctx, a.hub, a.ch)
	if err != nil {
		t.Fatalf("await the join: %v", err)
	}
	return joinOutcome{Res: rep.Value, Err: rep.Err}
}

// pending requires that the join has not been answered.
func (a *acAsync) pending(t testing.TB) {
	t.Helper()
	select {
	case r := <-a.ch:
		t.Fatalf("the join was answered while it must be parked: %+v %+v", r.Value, r.Err)
	default:
	}
}

// joinPW joins a new client named name with the password and returns it with the outcome.
func (x *acEnv) joinPW(hub room.RoomHub, name, pw string) (*jtClient, joinOutcome) {
	x.t.Helper()
	c := x.client(name)
	return c, x.startJoin(hub, c, pw).wait(x.t)
}

func acWantJoined(t testing.TB, o joinOutcome) protocol.RoomJoined {
	t.Helper()
	if o.Err != nil || o.Res.Type != "room.joined" {
		t.Fatalf("outcome = %s, want room.joined", o)
	}
	return jtDecodeJoined(t, o.Res.Frame)
}

func acWantDenied(t testing.TB, o joinOutcome, reason protocol.DenyReason, detail string) *protocol.RoomDenied {
	t.Helper()
	if o.Err != nil || o.Res.Type != "room.denied" || o.Res.Denied == nil || o.Res.Denied.Reason != reason || o.Res.Denied.Detail != detail {
		t.Fatalf("outcome = %s, want room.denied %s/%s", o, reason, detail)
	}
	return o.Res.Denied
}

func acWantFail(t testing.TB, o joinOutcome, code protocol.ErrorCode) {
	t.Helper()
	if o.Err == nil || o.Err.Code != code {
		t.Fatalf("outcome = %s, want failure %s", o, code)
	}
}

// acState reads the access state of the hub on its goroutine.
func acState(t testing.TB, hub room.RoomHub) (locked, joinLocked bool, gen uint64, parked int) {
	t.Helper()
	run(t, hub, func(a room.HubAccess) { locked, joinLocked, gen, parked = a.AccessState() })
	return
}

// acRoom is a room whose first member (the host) is joined.
func (x *acEnv) acRoom(id room.RoomID) (room.RoomHub, *jtClient) {
	x.t.Helper()
	hub := x.hub(id)
	host := x.client("Host")
	x.mustJoin(hub, host)
	return hub, host
}

// acPresenter joins a presenter (not the host).
func (x *acEnv) acPresenter(hub room.RoomHub, name string) *jtClient {
	x.t.Helper()
	c := x.client(name)
	c.ident = jtPresenterIdentity("jwt:" + name)
	x.mustJoin(hub, c)
	return c
}

func acPayloadOf[T any](t testing.TB, env protocol.Envelope) T {
	t.Helper()
	return jtDecode[T](t, env.Payload)
}

// ---- room.lock ----

// room.lock hashes the password in the pool, applies it, pushes room.updated{locked,by,byName} to every member (the
// sender included) BEFORE the ack, and a joiner after it must give the password.
func TestLockSetsTheHashedPasswordAndPushesBeforeTheAck(t *testing.T) {
	x := newAC(t, acOpts{})
	hub, host := x.acRoom("room-a")
	guest := x.client("Guest")
	x.mustJoin(hub, guest)
	markH, markG := len(host.conn.Frames()), len(guest.conn.Frames())

	o := x.lock(hub, host, "s3cret")
	x.mustAck(o)
	if x.pool.hashes.Load() != 1 {
		t.Fatalf("hash jobs = %d, want 1: bcrypt belongs to the pool", x.pool.hashes.Load())
	}
	fr := jtFrames(t, host.conn)[markH:]
	if len(fr) != 2 || fr[0].Type != "room.updated" || fr[1].Type != "ack" || fr[1].AckOf != o.ID {
		t.Fatalf("host frames = %v, want room.updated then the ack", jtTypes(t, host.conn)[markH:])
	}
	up := acPayloadOf[protocol.RoomUpdated](t, fr[0])
	if up.Locked == nil || !*up.Locked || up.JoinLocked != nil || up.By != string(host.pid) || up.ByName != "Host" {
		t.Fatalf("room.updated = %+v", up)
	}
	if g := jtOfType(t, guest.conn, "room.updated"); len(g) != 1 || len(jtFrames(t, guest.conn)[markG:]) != 1 {
		t.Fatalf("guest frames = %v", jtTypes(t, guest.conn)[markG:])
	}
	run(t, hub, func(a room.HubAccess) {
		locked, jl, gen, parked := a.AccessState()
		if !locked || jl || gen != 1 || parked != 0 {
			t.Errorf("state = locked %v joinLocked %v gen %d parked %d", locked, jl, gen, parked)
		}
		if h := a.LockHash(); !auth.VerifyPassword([]byte(h), []byte("s3cret")) || auth.VerifyPassword([]byte(h), []byte("other")) {
			t.Error("the stored value is not the bcrypt hash of the password")
		}
	})
	_, jo := x.joinPW(hub, "Late", "s3cret")
	if j := acWantJoined(t, jo); !j.Room.Locked || j.Room.JoinLocked {
		t.Fatalf("room state of the joiner = %+v", j.Room)
	}
}

func TestLockNeedsAPresenterRoleFromTheHubTable(t *testing.T) {
	x := newAC(t, acOpts{})
	hub, _ := x.acRoom("room-a")
	guest := x.client("Guest")
	x.mustJoin(hub, guest)
	for name, o := range map[string]rlOut{
		"lock":     x.lock(hub, guest, "pw"),
		"unlock":   x.unlock(hub, guest),
		"joinlock": x.joinLockSet(hub, guest, true),
	} {
		t.Run(name, func(t *testing.T) { acWantErr(t, o, protocol.CodeAuthForbidden) })
	}
	if x.pool.hashes.Load() != 0 {
		t.Fatal("a refused lock reached the pool")
	}
	if locked, jl, _, _ := acState(t, hub); locked || jl {
		t.Fatal("a guest changed the access state")
	}
	o := x.rlSubmit(hub, x.client("Stranger"), func(b room.MemberCmd) room.Command { return room.LockCmd{MemberCmd: b, Password: "pw"} })
	acWantErr(t, o, protocol.CodeRoomNotJoined)
}

// The lock password, the hash and the verification inputs are never in a frame, a log line, a snapshot or a rendering of a command.
func TestLockPasswordNeverEchoed(t *testing.T) {
	const pw = "needle-Pw-0451"
	x := newAC(t, acOpts{})
	hub, host := x.acRoom("room-a")
	guest := x.client("Guest")
	x.mustJoin(hub, guest)
	x.mustAck(x.lock(hub, host, pw))
	late, jo := x.joinPW(hub, "Late", pw)
	acWantJoined(t, jo)
	_, bad := x.joinPW(hub, "Bad", "wrong-"+pw)
	acWantDenied(t, bad, protocol.DenyLocked, "password_invalid")
	var hash string
	run(t, hub, func(a room.HubAccess) { hash = a.LockHash() })
	if hash == "" || !strings.HasPrefix(hash, "$2") {
		t.Fatalf("no hash stored: %q", hash)
	}
	all := ""
	for _, c := range []*jtClient{host, guest, late} {
		for _, f := range c.conn.Frames() {
			all += string(f.Bytes) + "\n"
		}
	}
	sums, err := x.h.Manager.Snapshot(bg())
	if err != nil {
		t.Fatal(err)
	}
	mi, _ := x.h.Manager.Member(hub.ID(), host.pid)
	for _, v := range []any{sums, mi} {
		b, _ := json.Marshal(v)
		all += string(b) + "\n"
	}
	all += x.logs.String()
	for _, cmd := range []any{
		room.LockCmd{MemberCmd: room.MemberCmd{Session: "s", ID: "i"}, Password: pw},
		room.PasswordCheckCmd{ID: "i", Session: "s", Password: pw},
	} {
		all += fmt.Sprintf("%v|%+v|%#v|%s\n", cmd, cmd, cmd, cmd)
		var buf bytes.Buffer
		slog.New(slog.NewJSONHandler(&buf, nil)).Info("cmd", "cmd", cmd)
		all += buf.String()
	}
	for _, secret := range []string{pw, "wrong-" + pw, hash, hash[:20]} {
		if strings.Contains(all, secret) {
			t.Fatalf("a secret appears in frames, snapshots, logs or renderings: %q", secret[:min(len(secret), 12)])
		}
	}
}

func TestLockPasswordLengthBounds(t *testing.T) {
	if auth.MaxPasswordBytes != 72 {
		t.Fatalf("auth.MaxPasswordBytes = %d: the bound of room.lock (lockPasswordMaxBytes, 72) must follow it", auth.MaxPasswordBytes)
	}
	tests := []struct {
		name string
		pw   string
		ok   bool
	}{
		{"empty", "", false},
		{"one byte", "x", true},
		{"72 bytes", strings.Repeat("a", 72), true},
		{"73 bytes: bcrypt would drop the tail", strings.Repeat("a", 73), false},
		{"25 three-byte runes are 75 bytes", strings.Repeat("€", 25), false},
		{"24 three-byte runes are 72 bytes", strings.Repeat("€", 24), true},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			x := newAC(t, acOpts{})
			hub, host := x.acRoom("room-a")
			o := x.lock(hub, host, tc.pw)
			locked, _, _, _ := acState(t, hub)
			if tc.ok {
				x.mustAck(o)
				if !locked {
					t.Fatal("not locked")
				}
				return
			}
			acWantErr(t, o, protocol.CodeProtocolInvalidPayload)
			if locked || x.pool.hashes.Load() != 0 {
				t.Fatalf("locked=%v hash jobs=%d: a refused password reached the pool", locked, x.pool.hashes.Load())
			}
		})
	}
}

func TestLockPoolSaturatedIsServerBusy(t *testing.T) {
	x := newAC(t, acOpts{})
	hub, host := x.acRoom("room-a")
	x.pool.Refuse(false, true)
	o := x.lock(hub, host, "pw")
	acWantErr(t, o, protocol.CodeServerBusy)
	if locked, _, gen, _ := acState(t, hub); locked || gen != 0 {
		t.Fatal("the room was locked although the answer was server.busy")
	}
	run(t, hub, func(a room.HubAccess) {
		if a.DeferredCount() != 0 {
			t.Errorf("deferred replies = %d: the refusal must close the deferral", a.DeferredCount())
		}
	})
	if n := len(jtOfType(t, host.conn, "room.updated")); n != 0 {
		t.Fatalf("%d room.updated pushed for a failed lock", n)
	}
	x.pool.Refuse(false, false)
	x.mustAck(x.lock(hub, host, "pw"))
}

func TestLockWithoutAPoolIsUnavailable(t *testing.T) {
	x := newAC(t, acOpts{noPool: true})
	hub, host := x.acRoom("room-a")
	acWantErr(t, x.lock(hub, host, "pw"), protocol.CodeServerUnavailable)
	if locked, _, _, _ := acState(t, hub); locked {
		t.Fatal("locked with nobody able to check the password")
	}
}

// R7: the hub keeps answering while the pool hashes; the lock is applied, and answered, once.
func TestLockHubKeepsServingWhileHashing(t *testing.T) {
	x := newAC(t, acOpts{})
	hub, host := x.acRoom("room-a")
	guest := x.client("Guest")
	x.mustJoin(hub, guest)
	x.pool.HoldHash()
	id, ch := x.rlStart(hub, host, true, func(b room.MemberCmd) room.Command { return room.LockCmd{MemberCmd: b, Password: "pw"} })
	x.pool.WaitHeld()
	// the hub answers other requests, and a join of a third client, with the hash still being made
	o := x.rlSubmit(hub, guest, func(b room.MemberCmd) room.Command { return room.RenameCmd{MemberCmd: b, DisplayName: "Gus"} })
	x.mustAck(o)
	x.mustJoin(hub, x.client("Third"))
	roomtest.Sync(t, hub)
	select {
	case r := <-ch:
		t.Fatalf("answered before the hash was ready: %+v", r)
	default:
	}
	if locked, _, _, _ := acState(t, hub); locked {
		t.Fatal("locked before the hash was ready")
	}
	x.pool.ReleaseHash()
	rep, err := room.Await(bg(), hub, ch)
	if err != nil || rep.Err != nil {
		t.Fatalf("answer = %+v %v", rep.Err, err)
	}
	if rep.Value.Type != "ack" {
		t.Fatalf("answer type = %q", rep.Value.Type)
	}
	if locked, _, gen, _ := acState(t, hub); !locked || gen != 1 {
		t.Fatalf("locked=%v gen=%d", locked, gen)
	}
	_ = id
}

// The sender may leave while its password is being hashed: it is answered room.not_joined and the lock is not applied.
func TestLockSenderLeavesWhileHashing(t *testing.T) {
	x := newAC(t, acOpts{})
	hub, host := x.acRoom("room-a")
	p := x.acPresenter(hub, "Pat")
	x.pool.HoldHash()
	_, ch := x.rlStart(hub, p, true, func(b room.MemberCmd) room.Command { return room.LockCmd{MemberCmd: b, Password: "pw"} })
	x.pool.WaitHeld()
	if e := x.leave(hub, p, protocol.LeaveLeft); e != nil {
		t.Fatalf("leave: %+v", e)
	}
	x.pool.ReleaseHash()
	rep, err := room.Await(bg(), hub, ch)
	if err != nil || rep.Err == nil || rep.Err.Code != protocol.CodeRoomNotJoined {
		t.Fatalf("answer = %+v %v", rep.Err, err)
	}
	roomtest.Sync(t, hub)
	if locked, _, _, _ := acState(t, hub); locked {
		t.Fatal("the lock of a member who left was applied")
	}
	if n := len(jtOfType(t, host.conn, "room.updated")); n != 0 {
		t.Fatalf("%d room.updated for a lock that did not happen", n)
	}
}

// The role is checked again when the hash comes back: a presenter demoted meanwhile cannot lock.
func TestLockSenderDemotedWhileHashing(t *testing.T) {
	x := newAC(t, acOpts{})
	hub, _ := x.acRoom("room-a")
	p := x.acPresenter(hub, "Pat")
	x.pool.HoldHash()
	_, ch := x.rlStart(hub, p, true, func(b room.MemberCmd) room.Command { return room.LockCmd{MemberCmd: b, Password: "pw"} })
	x.pool.WaitHeld()
	run(t, hub, func(a room.HubAccess) { a.SetRole(p.pid, protocol.RoleGuest) })
	x.pool.ReleaseHash()
	rep, err := room.Await(bg(), hub, ch)
	if err != nil || rep.Err == nil || rep.Err.Code != protocol.CodeAuthForbidden {
		t.Fatalf("answer = %+v %v", rep.Err, err)
	}
	if locked, _, _, _ := acState(t, hub); locked {
		t.Fatal("a demoted member locked the room")
	}
}

func TestLockUnlockAndJoinLockPushOnlyChanges(t *testing.T) {
	x := newAC(t, acOpts{})
	hub, host := x.acRoom("room-a")
	guest := x.client("Guest")
	x.mustJoin(hub, guest)
	updates := func() []protocol.RoomUpdated {
		var out []protocol.RoomUpdated
		for _, e := range jtOfType(t, guest.conn, "room.updated") {
			out = append(out, acPayloadOf[protocol.RoomUpdated](t, e))
		}
		return out
	}
	x.mustAck(x.lock(hub, host, "pw"))
	x.mustAck(x.unlock(hub, host))
	x.mustAck(x.unlock(hub, host)) // already unlocked: a success that tells nobody anything
	x.mustAck(x.joinLockSet(hub, host, true))
	x.mustAck(x.joinLockSet(hub, host, true)) // already on
	x.mustAck(x.joinLockSet(hub, host, false))
	ups := updates()
	if len(ups) != 4 {
		t.Fatalf("pushes = %+v, want lock, unlock, joinlock on, joinlock off", ups)
	}
	want := []struct {
		locked, joinLocked *bool
	}{{ptr(true), nil}, {ptr(false), nil}, {nil, ptr(true)}, {nil, ptr(false)}}
	for i, u := range ups {
		if !eqPtr(u.Locked, want[i].locked) || !eqPtr(u.JoinLocked, want[i].joinLocked) || u.By != string(host.pid) {
			t.Fatalf("push %d = %+v", i, u)
		}
	}
	if locked, jl, gen, _ := acState(t, hub); locked || jl || gen != 2 {
		t.Fatalf("state = %v %v gen %d", locked, jl, gen)
	}
	// a new joiner is not asked for a password any more
	acWantJoined(t, x.join(hub, x.client("Late")))
}

func ptr[T any](v T) *T { return &v }

func eqPtr(a, b *bool) bool { return (a == nil && b == nil) || (a != nil && b != nil && *a == *b) }

// A rebuilt hub keeps the lock and the join lock: the room must not open silently, and its members are told the flags.
func TestLockSurvivesAHubRebuild(t *testing.T) {
	x := newAC(t, acOpts{})
	hub, host := x.acRoom("room-a")
	x.mustAck(x.lock(hub, host, "pw"))
	x.mustAck(x.joinLockSet(hub, host, true))
	run(t, hub, func(a room.HubAccess) {
		if l, j, g := a.SeedOf(); !l || !j || g != 1 {
			t.Errorf("seed = %v %v %d: the lock must be part of the rebuild seed", l, j, g)
		}
	})
	n := len(host.conn.Frames())
	for range 5 {
		panicOnce(t, hub)
	}
	waitDone(t, hub)
	cur := mustGet(t, x.h, "room-a")
	roomtest.Sync(t, cur)
	if locked, jl, gen, _ := acState(t, cur); !locked || !jl || gen != 1 {
		t.Fatalf("after the rebuild: locked=%v joinLocked=%v gen=%d", locked, jl, gen)
	}
	fr := jtFrames(t, host.conn)
	j := acPayloadOf[protocol.RoomJoined](t, fr[n])
	if fr[n].Type != "room.joined" || !j.Room.Locked || !j.Room.JoinLocked {
		t.Fatalf("re-announcement = %s %+v", fr[n].Type, j.Room)
	}
	_, o := x.joinPW(cur, "Late", "pw") // the password is asked first (step 10), then the join lock (step 12)
	acWantDenied(t, o, protocol.DenyJoinLocked, "")
	x.mustAck(x.joinLockSet(cur, host, false))
	_, o = x.joinPW(cur, "Late", "")
	acWantDenied(t, o, protocol.DenyLocked, "password_required")
	_, o = x.joinPW(cur, "Late", "pw")
	acWantJoined(t, o)
}

// A lock whose members are all gone dies with them: the next joiner finds a new room (as in MiroTalk, where the room is
// destroyed with its last peer), becomes its host, and is not asked for the password of the old one.
func TestLockEndsWhenTheRoomEmpties(t *testing.T) {
	x := newAC(t, acOpts{})
	hub, host := x.acRoom("room-a")
	x.mustAck(x.lock(hub, host, "pw"))
	x.mustAck(x.joinLockSet(hub, host, true))
	if e := x.leave(hub, host, protocol.LeaveLeft); e != nil {
		t.Fatal(e)
	}
	c, o := x.joinPW(hub, "Newcomer", "")
	j := acWantJoined(t, o)
	if j.Room.Locked || j.Room.JoinLocked || j.Self.Role != protocol.RoleHost || j.Room.HostID != string(c.pid) {
		t.Fatalf("room = %+v self = %+v", j.Room, j.Self)
	}
	if locked, jl, _, _ := acState(t, hub); locked || jl {
		t.Fatal("state not reset")
	}
}

// A lock being hashed when the hub is rebuilt is answered server.busy, and the late hash applies to nothing.
func TestLockPendingAtARebuildIsAnsweredBusy(t *testing.T) {
	x := newAC(t, acOpts{})
	hub, host := x.acRoom("room-a")
	x.pool.HoldHash()
	_, ch := x.rlStart(hub, host, true, func(b room.MemberCmd) room.Command { return room.LockCmd{MemberCmd: b, Password: "pw"} })
	x.pool.WaitHeld()
	for range 5 {
		panicOnce(t, hub)
	}
	waitDone(t, hub)
	rep, err := room.Await(bg(), hub, ch)
	if err != nil || rep.Err == nil || rep.Err.Code != protocol.CodeServerBusy {
		t.Fatalf("answer = %+v %v", rep.Err, err)
	}
	cur := mustGet(t, x.h, "room-a")
	x.pool.ReleaseHash()
	roomtest.Sync(t, cur)
	if locked, _, _, _ := acState(t, cur); locked {
		t.Fatal("the late hash locked the successor, although the client was told the request failed")
	}
}

// The hash that was already in the shared inbox when the hub was rebuilt (the successor inherits the queue) must not lock
// the successor: the client was told that the request failed. The hub is held busy while the commands that follow are queued
// in the order panics, hash.
func TestLockHashQueuedAcrossARebuildDoesNotApply(t *testing.T) {
	x := newAC(t, acOpts{})
	hub, host := x.acRoom("room-a")
	x.pool.HoldHash()
	_, ch := x.rlStart(hub, host, true, func(b room.MemberCmd) room.Command { return room.LockCmd{MemberCmd: b, Password: "pw"} })
	x.pool.WaitHeld()
	block := make(chan struct{})
	entered := make(chan struct{})
	blocker, _ := room.ExecCmd(func(room.HubAccess) { close(entered); <-block })
	if err := hub.Submit(bg(), blocker); err != nil {
		t.Fatal(err)
	}
	<-entered
	for range 5 {
		cmd, _ := room.ExecCmd(func(room.HubAccess) { panic("boom") })
		if err := hub.Submit(bg(), cmd); err != nil {
			t.Fatal(err)
		}
	}
	x.pool.ReleaseHash()                                                                         // the hash joins the inbox behind the panics
	for deadline := time.Now().Add(5 * time.Second); room.QueueLen(hub) < 6; runtime.Gosched() { // the hash re-enters on its own goroutine
		if time.Now().After(deadline) {
			t.Fatalf("the hash did not reach the inbox: %d queued", room.QueueLen(hub))
		}
	}
	close(block)
	waitDone(t, hub)
	rep, err := room.Await(bg(), hub, ch)
	if err != nil || rep.Err == nil || rep.Err.Code != protocol.CodeServerBusy {
		t.Fatalf("answer = %+v %v", rep.Err, err)
	}
	cur := mustGet(t, x.h, "room-a")
	roomtest.Sync(t, cur)
	if locked, _, _, _ := acState(t, cur); locked {
		t.Fatal("the hash of a request that failed locked the successor")
	}
}

// ---- join lock (step 12) ----

func TestJoinLockRefusesGuestsAndSparesPresentersTicketsAndTheAdmitted(t *testing.T) {
	x := newAC(t, acOpts{})
	hub, host := x.acRoom("room-a")
	x.mustAck(x.joinLockSet(hub, host, true))

	_, o := x.joinPW(hub, "Guest", "")
	acWantDenied(t, o, protocol.DenyJoinLocked, "")
	if x.h.Manager.MemberCount("room-a") != 1 {
		t.Fatal("a refused guest became a member")
	}

	p := x.client("Presenter")
	p.ident = jtPresenterIdentity("jwt:p")
	if j := acWantJoined(t, x.join(hub, p)); j.Self.Role != protocol.RolePresenter {
		t.Fatalf("role = %s", j.Self.Role)
	}

	tk := x.client("Ticketed")
	tok, cl, err := x.tokens.IssueBreakoutTicket(auth.BreakoutClaims{Room: "room-a", Main: "room-a", SessionID: "s", UUID: tk.uuid})
	if err != nil {
		t.Fatal(err)
	}
	room.BreakoutAllowTicket(hub, cl)
	tk.join.BreakoutTicket = tok
	acWantJoined(t, x.join(hub, tk))

	// the lobby admission is a later task; the decision of the step is what it will call
	for _, tc := range []struct {
		name             string
		role             protocol.Role
		ticket, admitted bool
		wantRefused      bool
	}{
		{"guest", protocol.RoleGuest, false, false, true},
		{"presenter", protocol.RolePresenter, false, false, false},
		{"host", protocol.RoleHost, false, false, false},
		{"ticket", protocol.RoleGuest, true, false, false},
		{"admitted from the lobby", protocol.RoleGuest, false, true, false},
	} {
		run(t, hub, func(a room.HubAccess) {
			if got := a.JoinLockRefuses(tc.role, tc.ticket, tc.admitted); got != tc.wantRefused {
				t.Errorf("%s: refused = %v, want %v", tc.name, got, tc.wantRefused)
			}
		})
	}

	x.mustAck(x.joinLockSet(hub, host, false))
	acWantJoined(t, x.join(hub, x.client("Guest2")))
}

// ---- participant limit (step 13) ----

func TestMaxParticipants(t *testing.T) {
	t.Run("a full room refuses a guest", func(t *testing.T) {
		x := newAC(t, acOpts{max: 2})
		hub, _ := x.acRoom("room-a")
		x.mustJoin(hub, x.client("B"))
		_, o := x.joinPW(hub, "C", "")
		acWantDenied(t, o, protocol.DenyFull, "")
		if x.h.Manager.MemberCount("room-a") != 2 {
			t.Fatal("the refused guest became a member")
		}
	})
	t.Run("presenters are not exempt (fix 10)", func(t *testing.T) {
		x := newAC(t, acOpts{max: 2})
		hub, _ := x.acRoom("room-a")
		x.mustJoin(hub, x.client("B"))
		p := x.client("P")
		p.ident = jtPresenterIdentity("jwt:p")
		acWantDenied(t, x.join(hub, p), protocol.DenyFull, "")
	})
	t.Run("a ticket does not lift the limit", func(t *testing.T) {
		x := newAC(t, acOpts{max: 1})
		hub, _ := x.acRoom("room-a")
		c := x.client("T")
		tok, cl, err := x.tokens.IssueBreakoutTicket(auth.BreakoutClaims{Room: "room-a", Main: "room-a", SessionID: "s", UUID: c.uuid})
		if err != nil {
			t.Fatal(err)
		}
		room.BreakoutAllowTicket(hub, cl)
		c.join.BreakoutTicket = tok
		acWantDenied(t, x.join(hub, c), protocol.DenyFull, "")
	})
	t.Run("zero is unlimited", func(t *testing.T) {
		x := newAC(t, acOpts{max: -1})
		hub := x.hub("room-a")
		for i := range 15 {
			// (the snapshot of an unlimited room carries maxParticipants 0, which the derived invariants of the protocol refuse:
			// the limit comes from room.max_participants >= 1, so the case exists only in the hub)
			if o := x.join(hub, x.client(fmt.Sprintf("P%d", i))); o.Err != nil || o.Res.Type != "room.joined" {
				t.Fatalf("join %d: %s", i, o)
			}
		}
	})
	t.Run("a leaving member frees the place", func(t *testing.T) {
		x := newAC(t, acOpts{max: 2})
		hub, _ := x.acRoom("room-a")
		b := x.client("B")
		x.mustJoin(hub, b)
		acWantDenied(t, x.join(hub, x.client("C")), protocol.DenyFull, "")
		if e := x.leave(hub, b, protocol.LeaveLeft); e != nil {
			t.Fatal(e)
		}
		acWantJoined(t, x.join(hub, x.client("C2")))
	})
	t.Run("a member in its grace still counts", func(t *testing.T) {
		x := newAC(t, acOpts{max: 2})
		hub, _ := x.acRoom("room-a")
		b := x.client("B")
		x.mustJoin(hub, b)
		run(t, hub, func(a room.HubAccess) { a.SetConnection(b.pid, protocol.ConnReconnecting) })
		acWantDenied(t, x.join(hub, x.client("C")), protocol.DenyFull, "")
	})
	t.Run("lobby waiters are not members", func(t *testing.T) {
		x := newAC(t, acOpts{max: 3, cfg: room.Config{LobbyDefault: true}})
		hub := x.hub("room-a")
		x.mustJoin(hub, x.client("Host")) // the first joiner of a fresh room is a presenter: not held
		b := x.client("B")
		b.ident = jtVerifiedIdentity("oidc:i|1", "B", false)
		x.mustJoin(hub, b)
		for i := range 3 { // more waiters than places: none is 'full'
			if o := x.join(hub, x.client(fmt.Sprintf("W%d", i))); o.Res.Type != "lobby.waiting" {
				t.Fatalf("waiter %d: %s", i, o)
			}
		}
		if x.h.Manager.MemberCount("room-a") != 2 {
			t.Fatal("a waiter counted as a member")
		}
	})
}

// R3: len(members) <= max_participants after every Sync, however many joins race for the last places.
func TestMaxParticipantsNeverExceededUnderConcurrentJoins(t *testing.T) {
	const max, tries = 8, 64
	x := newAC(t, acOpts{max: max})
	hub := x.hub("room-a")
	var wg sync.WaitGroup
	var joined, full atomic.Int64
	stop := make(chan struct{})
	checked := make(chan struct{})
	go func() {
		defer close(checked)
		for {
			select {
			case <-stop:
				return
			default:
			}
			roomtest.Sync(t, hub)
			if n := x.h.Manager.MemberCount("room-a"); n > max {
				t.Errorf("%d members, the limit is %d", n, max)
				return
			}
		}
	}()
	for i := range tries {
		c := x.client(fmt.Sprintf("p%d", i))
		if i%5 == 0 {
			c.ident = jtPresenterIdentity(fmt.Sprintf("jwt:%d", i)) // presenters race for the places too
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			o := x.join(hub, c)
			switch {
			case o.Err == nil && o.Res.Type == "room.joined":
				joined.Add(1)
			case o.Err == nil && o.Res.Denied != nil && o.Res.Denied.Reason == protocol.DenyFull:
				full.Add(1)
			default:
				t.Errorf("join %d: %s", i, o)
			}
		}()
	}
	wg.Wait()
	close(stop)
	<-checked
	roomtest.Sync(t, hub)
	if joined.Load() != max || full.Load() != tries-max || x.h.Manager.MemberCount("room-a") != max {
		t.Fatalf("joined=%d full=%d members=%d, want %d, %d, %d", joined.Load(), full.Load(), x.h.Manager.MemberCount("room-a"), max, tries-max, max)
	}
}

// ---- parking (steps 5 and 10) ----

// The runtime lock: no password is password_required (nothing is charged, nothing queued), a wrong one
// password_invalid (charged), the right one joins (and forgets the failures).
func TestPasswordParkingRuntimeLock(t *testing.T) {
	x := newAC(t, acOpts{})
	hub, host := x.acRoom("room-a")
	x.mustAck(x.lock(hub, host, "pw"))
	x.pool.verifies.Store(0)

	_, o := x.joinPW(hub, "A", "")
	acWantDenied(t, o, protocol.DenyLocked, "password_required")
	if x.pool.verifies.Load() != 0 || x.lim.Len() != 0 {
		t.Fatalf("a join without a password reached the pool (%d) or the limiter (%d keys)", x.pool.verifies.Load(), x.lim.Len())
	}
	_, o = x.joinPW(hub, "B", "nope")
	acWantDenied(t, o, protocol.DenyLocked, "password_invalid")
	if x.pool.verifies.Load() != 1 || x.lim.Len() != 1 {
		t.Fatalf("verifies=%d limiter keys=%d, want 1 and 1", x.pool.verifies.Load(), x.lim.Len())
	}
	if x.h.Manager.MemberCount("room-a") != 1 {
		t.Fatal("a wrong password made a member")
	}
	c, o := x.joinPW(hub, "C", "pw")
	j := acWantJoined(t, o)
	if !j.Room.Locked || x.lim.Len() != 0 {
		t.Fatalf("locked=%v limiter keys=%d: a right password forgets the failures", j.Room.Locked, x.lim.Len())
	}
	if !x.h.Manager.IsMember("room-a", c.sid) {
		t.Fatal("not a member")
	}
	// the joiner is told only what the others are told, and the others see room.peer.joined once it is a member
	if n := len(jtOfType(t, host.conn, "room.peer.joined")); n != 1 {
		t.Fatalf("room.peer.joined = %d", n)
	}
	// the answer carries the id of the join
	if jtEnvelope(t, o.Res.Frame).AckOf == "" {
		t.Fatal("the typed response has no ackOf")
	}
}

// 5 failures per ip|room block the key; the limiter answers BEFORE any bcrypt job is queued, with the time left.
func TestPasswordParkingBlockedBeforeBcrypt(t *testing.T) {
	x := newAC(t, acOpts{})
	hub, host := x.acRoom("room-a")
	x.mustAck(x.lock(hub, host, "pw"))
	for i := range 5 {
		_, o := x.joinPW(hub, fmt.Sprintf("W%d", i), "wrong")
		acWantDenied(t, o, protocol.DenyLocked, "password_invalid")
	}
	before := x.pool.verifies.Load()
	_, o := x.joinPW(hub, "Right", "pw") // even the right password: the key is blocked
	d := acWantDenied(t, o, protocol.DenyLocked, "password_blocked")
	if d.RetryAfterMs != int64((15 * time.Minute).Milliseconds()) {
		t.Fatalf("retryAfterMs = %d, want 900000", d.RetryAfterMs)
	}
	if x.pool.verifies.Load() != before {
		t.Fatal("a blocked attempt reached the pool")
	}
	x.h.Clock.Advance(10 * time.Minute)
	_, o = x.joinPW(hub, "Right", "pw")
	if d := acWantDenied(t, o, protocol.DenyLocked, "password_blocked"); d.RetryAfterMs != int64((5 * time.Minute).Milliseconds()) {
		t.Fatalf("retryAfterMs after 10 minutes = %d, want 300000", d.RetryAfterMs)
	}
	x.h.Clock.Advance(5*time.Minute + time.Second)
	_, o = x.joinPW(hub, "Right", "pw")
	acWantJoined(t, o)
}

// Failures of another room do not block this one (the key is ip|room), and a success clears the failures.
func TestPasswordParkingLimiterKeysAndReset(t *testing.T) {
	x := newAC(t, acOpts{})
	hubA, hostA := x.acRoom("room-a")
	hubB, hostB := x.acRoom("room-b")
	x.mustAck(x.lock(hubA, hostA, "pw"))
	x.mustAck(x.lock(hubB, hostB, "pw"))
	for i := range 5 {
		x.joinPW(hubA, fmt.Sprintf("A%d", i), "wrong")
	}
	_, o := x.joinPW(hubB, "B", "pw")
	acWantJoined(t, o)
	for i := range 4 { // 4 failures, then a success, then 4 more: never blocked
		x.joinPW(hubB, fmt.Sprintf("F%d", i), "wrong")
	}
	_, o = x.joinPW(hubB, "Ok", "pw")
	acWantJoined(t, o)
	for i := range 4 {
		_, o = x.joinPW(hubB, fmt.Sprintf("G%d", i), "wrong")
		acWantDenied(t, o, protocol.DenyLocked, "password_invalid")
	}
}

// R7: with a comparison in the pool the hub serves the others; the parked join has no membership and the
// room hears nothing of it until it is resolved; then it commits once.
func TestPasswordParkingHubServesWhileParked(t *testing.T) {
	x := newAC(t, acOpts{})
	hub, host := x.acRoom("room-a")
	guest := x.client("Guest")
	x.mustJoin(hub, guest)
	x.mustAck(x.lock(hub, host, "pw"))
	x.pool.HoldVerify()
	b := x.client("Bob")
	j := x.startJoin(hub, b, "pw")
	x.pool.WaitHeld()
	mark := rlMark(host, guest)

	// requests, a relay and Sync are served while the comparison runs
	x.mustAck(x.rlSubmit(hub, guest, func(m room.MemberCmd) room.Command { return room.RenameCmd{MemberCmd: m, DisplayName: "Gus"} }))
	x.mustAck(x.lock(hub, host, "pw2")) // even another comparison-free hash job: the lock changes under the parked join
	roomtest.Sync(t, hub)
	j.pending(t)
	if x.h.Manager.IsMember("room-a", b.sid) || x.h.Manager.MemberCount("room-a") != 2 {
		t.Fatal("the parked join has a membership")
	}
	if got := jtOfType(t, host.conn, "room.peer.joined"); len(got) != 1 { // only guest's own join
		t.Fatalf("room.peer.joined seen by the host = %d", len(got))
	}
	for i, c := range []*jtClient{host, guest} {
		for _, e := range rlSince(t, c, mark[i]) {
			if e.Type == "room.peer.joined" {
				t.Fatal("the room heard of a join that is parked")
			}
		}
	}
	if len(b.conn.Frames()) != 0 {
		t.Fatal("the parked join was answered")
	}
	_, _, _, parked := acState(t, hub)
	if parked != 1 {
		t.Fatalf("parked = %d", parked)
	}
	x.pool.ReleaseVerify()
	// "pw" no longer is the password (the lock changed during the comparison): the result is stale, the plan is made again
	acWantDenied(t, j.wait(t), protocol.DenyLocked, "password_invalid")
	if _, _, _, parked := acState(t, hub); parked != 0 {
		t.Fatalf("parked = %d after the answer", parked)
	}
}

// The same, for a join that is resolved as a success: it commits exactly once, room.peer.joined goes out once.
func TestPasswordParkingResolvesToOneCommit(t *testing.T) {
	x := newAC(t, acOpts{})
	hub, host := x.acRoom("room-a")
	x.mustAck(x.lock(hub, host, "pw"))
	x.pool.HoldVerify()
	b := x.client("Bob")
	j := x.startJoin(hub, b, "pw")
	x.pool.WaitHeld()
	roomtest.Sync(t, hub)
	j.pending(t)
	x.pool.ReleaseVerify()
	jo := j.wait(t)
	acWantJoined(t, jo)
	if len(b.committed) != 1 || b.committed[0] || len(b.remembered) != 1 {
		t.Fatalf("committed=%v remembered=%d", b.committed, len(b.remembered))
	}
	if b.framesAtCommit[0] != 0 || b.framesAtRemember[0] != 0 {
		t.Fatal("the callbacks must run before the response frame is queued")
	}
	if n := len(jtOfType(t, host.conn, "room.peer.joined")); n != 1 {
		t.Fatalf("room.peer.joined = %d", n)
	}
	if n := len(jtOfType(t, b.conn, "room.joined")); n != 1 {
		t.Fatalf("room.joined = %d", n)
	}
}

// Unlock while a join is parked: the join goes on without a password, whatever it sent.
func TestPasswordParkingUnlockWhileParked(t *testing.T) {
	x := newAC(t, acOpts{})
	hub, host := x.acRoom("room-a")
	x.mustAck(x.lock(hub, host, "pw"))
	x.pool.HoldVerify()
	b := x.client("Bob")
	j := x.startJoin(hub, b, "not-the-password")
	x.pool.WaitHeld()
	x.mustAck(x.unlock(hub, host))
	x.pool.ReleaseVerify()
	acWantJoined(t, j.wait(t))
	if x.pool.verifies.Load() != 1 {
		t.Fatalf("verifies = %d: the stale result must not be compared again", x.pool.verifies.Load())
	}
	if x.lim.Len() != 0 {
		t.Fatal("the charge of a comparison that turned out unnecessary was kept")
	}
}

// The lock changed during the comparison: the result is stale and the password is compared with the new hash.
func TestPasswordParkingLockChangedDuringTheComparison(t *testing.T) {
	for _, tc := range []struct {
		name, pw string
		joins    bool
	}{
		{"the old password no longer works", "pw1", false},
		{"the new password works", "pw2", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			x := newAC(t, acOpts{})
			hub, host := x.acRoom("room-a")
			x.mustAck(x.lock(hub, host, "pw1"))
			x.pool.HoldVerify()
			b := x.client("Bob")
			j := x.startJoin(hub, b, tc.pw)
			x.pool.WaitHeld()
			x.mustAck(x.lock(hub, host, "pw2"))
			x.pool.ReleaseVerify()
			o := j.wait(t)
			if tc.joins {
				acWantJoined(t, o)
			} else {
				acWantDenied(t, o, protocol.DenyLocked, "password_invalid")
			}
			if x.pool.verifies.Load() != 2 {
				t.Fatalf("verifies = %d, want the stale one and the new one", x.pool.verifies.Load())
			}
		})
	}
}

// The whole pipeline runs again when the join resumes: what changed while it was parked (a name, the room filling up) counts.
func TestPasswordParkingRerunsThePipeline(t *testing.T) {
	for _, tc := range []struct {
		name       string
		bob, carol string
		max        int
		wantFail   protocol.ErrorCode
		wantDenied protocol.DenyReason
	}{
		{"the name was taken meanwhile", "Zed", "Zed", 8, protocol.CodeRoomNameTaken, ""},
		{"the room filled up meanwhile", "Bob", "Carl", 2, "", protocol.DenyFull},
	} {
		t.Run(tc.name, func(t *testing.T) {
			x := newAC(t, acOpts{max: tc.max})
			hub, host := x.acRoom("room-a")
			x.mustAck(x.lock(hub, host, "pw"))
			x.pool.HoldVerify()
			b := x.client(tc.bob)
			j := x.startJoin(hub, b, "pw")
			x.pool.WaitHeld()
			x.mustAck(x.unlock(hub, host)) // lets Carol in without a password
			x.mustJoin(hub, x.client(tc.carol))
			x.pool.ReleaseVerify()
			o := j.wait(t)
			if tc.wantFail != "" {
				acWantFail(t, o, tc.wantFail)
			} else {
				acWantDenied(t, o, tc.wantDenied, "")
			}
			if x.h.Manager.IsMember("room-a", b.sid) {
				t.Fatal("the parked join committed on stale checks")
			}
		})
	}
}

// A result that no parked join asked for (a forged one, or one of a hub that was rebuilt) changes nothing.
func TestPasswordParkingIgnoresAForgedResult(t *testing.T) {
	x := newAC(t, acOpts{})
	hub, host := x.acRoom("room-a")
	x.mustAck(x.lock(hub, host, "pw"))
	x.pool.HoldVerify()
	b := x.client("Bob")
	j := x.startJoin(hub, b, "wrong")
	x.pool.WaitHeld()
	for _, gen := range []uint64{0, 1, 2} {
		if err := hub.Submit(bg(), room.PasswordVerified{JoinID: "x", OK: true, LockGen: gen}); err != nil {
			t.Fatal(err)
		}
	}
	roomtest.Sync(t, hub)
	j.pending(t)
	if x.h.Manager.IsMember("room-a", b.sid) {
		t.Fatal("a forged PasswordVerified admitted a join")
	}
	x.pool.ReleaseVerify()
	acWantDenied(t, j.wait(t), protocol.DenyLocked, "password_invalid")
}

// The result a predecessor hub left in the shared inbox carries an id that the successor also uses: it must not resolve its verification.
func TestPasswordParkingIgnoresAResultOfAPredecessor(t *testing.T) {
	x := newAC(t, acOpts{})
	hub, host := x.acRoom("room-a")
	x.mustAck(x.lock(hub, host, "pw"))
	x.pool.HoldVerify()
	b := x.client("Bob")
	j := x.startJoin(hub, b, "wrong")
	x.pool.WaitHeld()
	var ids []uint64
	var gen uint64
	run(t, hub, func(a room.HubAccess) { ids = a.ParkedIDs(); _, _, gen, _ = a.AccessState() })
	if len(ids) != 1 {
		t.Fatalf("parked = %v", ids)
	}
	if err := hub.Submit(bg(), room.ForeignResult(ids[0], true, gen)); err != nil {
		t.Fatal(err)
	}
	roomtest.Sync(t, hub)
	j.pending(t)
	if x.h.Manager.IsMember("room-a", b.sid) {
		t.Fatal("a result of another hub admitted a join")
	}
	x.pool.ReleaseVerify()
	acWantDenied(t, j.wait(t), protocol.DenyLocked, "password_invalid")
}

// "The password of the join is not kept longer than needed": the parked state holds no copy of the string.
func TestPasswordParkingDoesNotKeepThePasswordOfTheJoin(t *testing.T) {
	x := newAC(t, acOpts{})
	hub, host := x.acRoom("room-a")
	x.mustAck(x.lock(hub, host, "pw"))
	x.pool.HoldVerify()
	j := x.startJoin(hub, x.client("Bob"), "pw")
	x.pool.WaitHeld()
	run(t, hub, func(a room.HubAccess) {
		if got := a.ParkedJoinPasswords(); len(got) != 1 || got[0] != "" {
			t.Errorf("parked join passwords = %q, want one empty string", got)
		}
	})
	x.pool.ReleaseVerify()
	acWantJoined(t, j.wait(t))
}

// A lock that keeps changing under the comparison cannot keep a join parked forever: after maxVerifyRestarts plans the join
// is answered server.busy and the attempt is given back.
func TestPasswordParkingRestartsAreBounded(t *testing.T) {
	x := newAC(t, acOpts{})
	hub, host := x.acRoom("room-a")
	x.mustAck(x.lock(hub, host, "pw0"))
	x.pool.HoldVerify()
	j := x.startJoin(hub, x.client("Bob"), "pw0")
	x.pool.WaitHeld()
	for i := 1; i <= 3; i++ { // three stale results are planned again...
		x.mustAck(x.lock(hub, host, fmt.Sprintf("pw%d", i)))
		x.pool.NextVerify()
		x.pool.WaitHeld()
		j.pending(t)
	}
	x.mustAck(x.lock(hub, host, "pw4")) // ...the fourth is the end of it
	x.pool.NextVerify()
	acWantFail(t, j.wait(t), protocol.CodeServerBusy)
	if x.pool.verifies.Load() != 4 || x.lim.Len() != 0 {
		t.Fatalf("verifies=%d limiter keys=%d, want 4 and 0 (the attempt is given back)", x.pool.verifies.Load(), x.lim.Len())
	}
	if _, _, _, parked := acState(t, hub); parked != 0 {
		t.Fatalf("parked = %d", parked)
	}
	x.pool.ReleaseVerify()
}

// The room empties while a join is parked and a newcomer starts it afresh: the lock that died with the old room must make
// the parked result stale (the generation moves), so that the parked join is judged against the room as it is now.
func TestPasswordParkingEmptiedRoomMakesTheResultStale(t *testing.T) {
	x := newAC(t, acOpts{})
	hub, host := x.acRoom("room-a")
	x.mustAck(x.lock(hub, host, "pw"))
	x.pool.HoldVerify()
	b := x.client("Bob")
	j := x.startJoin(hub, b, "wrong") // would be denied against the old lock
	x.pool.WaitHeld()
	if e := x.leave(hub, host, protocol.LeaveLeft); e != nil {
		t.Fatal(e)
	}
	_, o := x.joinPW(hub, "Newcomer", "") // a fresh room: no password, and the old lock is forgotten
	acWantJoined(t, o)
	x.pool.ReleaseVerify()
	acWantJoined(t, j.wait(t))
	if locked, _, gen, _ := acState(t, hub); locked || gen != 2 {
		t.Fatalf("locked=%v gen=%d, want an unlocked room at generation 2 (lock, reset)", locked, gen)
	}
}

// A second join of a session whose join is parked is refused (defence in depth: the dispatcher serialises them), and the first one goes on.
func TestPasswordParkingSecondJoinOfTheSameSessionIsRefused(t *testing.T) {
	x := newAC(t, acOpts{})
	hub, host := x.acRoom("room-a")
	x.mustAck(x.lock(hub, host, "pw"))
	x.pool.HoldVerify()
	c := x.client("Bob")
	first := x.startJoin(hub, c, "pw")
	x.pool.WaitHeld()
	second := x.startJoin(hub, c, "pw")
	acWantFail(t, second.wait(t), protocol.CodeRoomAlreadyJoined)
	first.pending(t)
	x.pool.ReleaseVerify()
	acWantJoined(t, first.wait(t))
	if x.pool.verifies.Load() != 1 {
		t.Fatalf("verifies = %d: the refused join must not reach the pool", x.pool.verifies.Load())
	}
}

func TestPasswordParkingPoolSaturated(t *testing.T) {
	x := newAC(t, acOpts{})
	hub, host := x.acRoom("room-a")
	x.mustAck(x.lock(hub, host, "pw"))
	x.pool.Refuse(true, false)
	_, o := x.joinPW(hub, "Bob", "pw")
	acWantFail(t, o, protocol.CodeServerBusy)
	if x.lim.Len() != 0 {
		t.Fatal("an overloaded pool burned an attempt of the user")
	}
	if _, _, _, parked := acState(t, hub); parked != 0 {
		t.Fatalf("parked = %d", parked)
	}
	x.pool.Refuse(false, false)
	_, o = x.joinPW(hub, "Bob", "pw")
	acWantJoined(t, o)
}

// Without a pool or a limiter nothing can be verified: a room that needs a password never opens.
func TestPasswordParkingWithoutPoolOrLimiterFailsClosed(t *testing.T) {
	for _, tc := range []struct {
		name string
		opts acOpts
	}{
		{"no pool", acOpts{noPool: true}},
		{"no limiter", acOpts{noLimiter: true}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tc.opts.policy = acStatic(t, "pw")
			x := newAC(t, tc.opts)
			hub := x.hub("room-a")
			_, o := x.joinPW(hub, "A", "")
			acWantDenied(t, o, protocol.DenyLocked, "password_required")
			_, o = x.joinPW(hub, "A", "pw")
			acWantFail(t, o, protocol.CodeServerUnavailable)
			if x.h.Manager.MemberCount("room-a") != 0 {
				t.Fatal("a room that needs a password opened without a way to check it")
			}
		})
	}
}

// R13: the static password mode takes the same path: parked, limiter first, bcrypt in the pool.
func TestPasswordParkingStaticPassword(t *testing.T) {
	tests := []struct {
		name, pw string
		want     string // "", or the detail of the denial
	}{
		{"right", "room-pass", ""},
		{"wrong", "room-pasS", "password_invalid"},
		{"none", "", "password_required"},
		{"the right one with a tail (bcrypt would cut it)", "room-pass" + strings.Repeat("x", 80), "password_invalid"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			x := newAC(t, acOpts{policy: acStatic(t, "room-pass")})
			hub := x.hub("room-a")
			c, o := x.joinPW(hub, "Ann", tc.pw)
			if tc.want == "" {
				if j := acWantJoined(t, o); j.Self.Role != protocol.RoleHost {
					t.Fatalf("role = %s: the first joiner of a fresh room is the host", j.Self.Role)
				}
				if !x.h.Manager.IsMember("room-a", c.sid) {
					t.Fatal("not a member")
				}
				return
			}
			acWantDenied(t, o, protocol.DenyLocked, tc.want)
			wantVerifies := int64(1)
			if tc.want == "password_required" {
				wantVerifies = 0
			}
			if x.pool.verifies.Load() != wantVerifies {
				t.Fatalf("verifies = %d, want %d", x.pool.verifies.Load(), wantVerifies)
			}
		})
	}
}

func TestPasswordParkingStaticPasswordBlockedAndHubServes(t *testing.T) {
	x := newAC(t, acOpts{policy: acStatic(t, "room-pass")})
	hub := x.hub("room-a")
	host, o := x.joinPW(hub, "Host", "room-pass")
	acWantJoined(t, o)
	for i := range 5 {
		_, o = x.joinPW(hub, fmt.Sprintf("W%d", i), "wrong")
		acWantDenied(t, o, protocol.DenyLocked, "password_invalid")
	}
	_, o = x.joinPW(hub, "Late", "room-pass")
	acWantDenied(t, o, protocol.DenyLocked, "password_blocked")
	_ = host
	// and while a comparison is in the pool the hub serves
	x.h.Clock.Advance(16 * time.Minute)
	x.pool.HoldVerify()
	b := x.client("Bob")
	j := x.startJoin(hub, b, "room-pass")
	x.pool.WaitHeld()
	x.mustAck(x.rlSubmit(hub, host, func(m room.MemberCmd) room.Command { return room.RenameCmd{MemberCmd: m, DisplayName: "Hosty"} }))
	j.pending(t)
	x.pool.ReleaseVerify()
	acWantJoined(t, j.wait(t))
}

// Both gates apply, and one success does not pay for the other: the password of the static mode is not the key of the runtime lock,
// and guessing the lock with the static password never resets the budget of the attempts.
func TestPasswordParkingStaticAndRuntimeAreAllOf(t *testing.T) {
	x := newAC(t, acOpts{policy: acStatic(t, "guest-pass")})
	hub := x.hub("room-a")
	host, o := x.joinPW(hub, "Host", "guest-pass")
	acWantJoined(t, o)
	x.mustAck(x.lock(hub, host, "host-pass"))
	x.pool.verifies.Store(0)
	for i := range 5 {
		_, o = x.joinPW(hub, fmt.Sprintf("G%d", i), "guest-pass")
		acWantDenied(t, o, protocol.DenyLocked, "password_invalid")
	}
	if x.pool.verifies.Load() != 10 {
		t.Fatalf("verifies = %d, want the static and the runtime comparison of each of the 5 attempts", x.pool.verifies.Load())
	}
	_, o = x.joinPW(hub, "G6", "guest-pass")
	acWantDenied(t, o, protocol.DenyLocked, "password_blocked")
	if x.pool.verifies.Load() != 10 {
		t.Fatal("a blocked attempt reached the pool")
	}
	// a password that satisfies both gates enters (after the block)
	x.h.Clock.Advance(16 * time.Minute)
	x.mustAck(x.unlock(hub, host))
	x.mustAck(x.lock(hub, host, "guest-pass"))
	c, o := x.joinPW(hub, "Both", "guest-pass")
	acWantJoined(t, o)
	if !x.h.Manager.IsMember("room-a", c.sid) {
		t.Fatal("not a member")
	}
}

// A ticket holder skips both password gates.
func TestPasswordParkingTicketSkipsBothGates(t *testing.T) {
	x := newAC(t, acOpts{policy: acStatic(t, "guest-pass")})
	hub := x.hub("room-a")
	host, o := x.joinPW(hub, "Host", "guest-pass")
	acWantJoined(t, o)
	x.mustAck(x.lock(hub, host, "host-pass"))
	c := x.client("Ticketed")
	tok, cl, err := x.tokens.IssueBreakoutTicket(auth.BreakoutClaims{Room: "room-a", Main: "room-a", SessionID: "s", UUID: c.uuid})
	if err != nil {
		t.Fatal(err)
	}
	room.BreakoutAllowTicket(hub, cl)
	c.join.BreakoutTicket = tok
	before := x.pool.verifies.Load()
	acWantJoined(t, x.join(hub, c))
	if x.pool.verifies.Load() != before {
		t.Fatal("a ticket holder was compared with a password")
	}
}

// A parked join when the hub is rebuilt is answered server.busy; the late result of the old hub is ignored by the successor.
func TestPasswordParkingRebuildAnswersBusy(t *testing.T) {
	x := newAC(t, acOpts{})
	hub, host := x.acRoom("room-a")
	x.mustAck(x.lock(hub, host, "pw"))
	x.pool.HoldVerify()
	b := x.client("Bob")
	j := x.startJoin(hub, b, "pw")
	x.pool.WaitHeld()
	for range 5 {
		panicOnce(t, hub)
	}
	waitDone(t, hub)
	acWantFail(t, j.wait(t), protocol.CodeServerBusy)
	if x.lim.Len() != 0 {
		t.Fatal("the attempt of a comparison that never finished was not given back")
	}
	cur := mustGet(t, x.h, "room-a")
	// the successor starts its own verification with the same numbering: the old result must not answer it
	c := x.client("Carl")
	k := x.startJoin(cur, c, "wrong")
	x.pool.WaitHeld()
	x.pool.ReleaseVerify() // the old and the new comparison return now
	acWantDenied(t, k.wait(t), protocol.DenyLocked, "password_invalid")
	roomtest.Sync(t, cur)
	if x.h.Manager.IsMember("room-a", b.sid) || x.h.Manager.IsMember("room-a", c.sid) {
		t.Fatal("a stale result admitted somebody")
	}
}

// An empty room closed while a join is parked: the join is told to retry (ErrRoomGone), not left hanging.
func TestPasswordParkingIdleCloseIsRetryable(t *testing.T) {
	x := newAC(t, acOpts{policy: acStatic(t, "pw"), cfg: room.Config{IdleTTL: time.Minute}})
	hub := x.hub("room-a")
	x.pool.HoldVerify()
	c := x.client("Ann")
	c.join.Password = "pw"
	cmd, ch := c.cmd("01892222-0000-7000-8000-00000000f001")
	if err := hub.Submit(bg(), cmd); err != nil {
		t.Fatal(err)
	}
	x.pool.WaitHeld()
	roomtest.Sync(t, hub)
	x.h.Clock.Advance(2 * time.Minute)
	waitDone(t, hub)
	ctx, cancel := context.WithTimeout(bg(), 5*time.Second)
	defer cancel()
	if _, err := room.Await(ctx, hub, ch); !errors.Is(err, room.ErrRoomGone) {
		t.Fatalf("await = %v, want ErrRoomGone", err)
	}
	if x.lim.Len() != 0 {
		t.Fatal("attempt not given back")
	}
	x.pool.ReleaseVerify()
}

// A shutdown answers the parked joins server.shutting_down.
func TestPasswordParkingShutdownAnswersTheParked(t *testing.T) {
	x := newAC(t, acOpts{policy: acStatic(t, "pw")})
	hub := x.hub("room-a")
	x.pool.HoldVerify()
	j := x.startJoin(hub, x.client("Ann"), "pw")
	x.pool.WaitHeld()
	ctx, cancel := context.WithTimeout(bg(), 5*time.Second)
	defer cancel()
	if err := x.h.Manager.Shutdown(ctx, "bye"); err != nil {
		t.Fatal(err)
	}
	acWantFail(t, j.wait(t), protocol.CodeServerShuttingDown)
	x.pool.ReleaseVerify()
}

// A comparison finishing after the hub started shutting down does not commit a member into a closing room.
func TestPasswordParkingResultDuringShutdownIsRefused(t *testing.T) {
	x := newAC(t, acOpts{policy: acStatic(t, "pw")})
	hub := x.hub("room-a")
	host, o := x.joinPW(hub, "Host", "pw")
	acWantJoined(t, o)
	x.pool.HoldVerify()
	b := x.client("Bob")
	j := x.startJoin(hub, b, "pw")
	x.pool.WaitHeld()
	if err := hub.Submit(bg(), room.ShutdownCmd{}); err != nil {
		t.Fatal(err)
	}
	roomtest.Sync(t, hub)
	x.pool.ReleaseVerify()
	acWantFail(t, j.wait(t), protocol.CodeServerShuttingDown)
	if x.h.Manager.IsMember("room-a", b.sid) {
		t.Fatal("committed into a room that is closing")
	}
	_ = host
	x.h.Clock.Advance(time.Second)
}

// ---- room.password.check ----

func (x *acEnv) check(hub room.RoomHub, c *jtClient, pw string) (protocol.RoomPasswordCheckResult, *protocol.ErrorBody) {
	x.t.Helper()
	ch := room.NewReply[protocol.RoomPasswordCheckResult]()
	cmd := room.PasswordCheckCmd{ID: fmt.Sprintf("01894444-0000-7000-8000-%012d", x.seq.Add(1)), Session: c.sid, IP: c.conn.RemoteIP(), Password: pw, Reply: ch}
	if err := hub.Submit(bg(), cmd); err != nil {
		x.t.Fatalf("submit: %v", err)
	}
	ctx, cancel := context.WithTimeout(bg(), 5*time.Second)
	defer cancel()
	rep, err := room.Await(ctx, hub, ch)
	if err != nil {
		x.t.Fatalf("await: %v", err)
	}
	return rep.Value, rep.Err
}

func TestPasswordCheck(t *testing.T) {
	type res = protocol.RoomPasswordCheckResult
	t.Run("an empty room answers like an unknown one", func(t *testing.T) {
		x := newAC(t, acOpts{policy: acStatic(t, "pw")})
		v, e := x.check(x.hub("room-a"), x.client("Probe"), "pw")
		if e != nil || v != (res{}) || x.pool.verifies.Load() != 0 || x.lim.Len() != 0 {
			t.Fatalf("answer = %+v %+v verifies=%d", v, e, x.pool.verifies.Load())
		}
	})
	t.Run("a room without a password answers like an unknown one", func(t *testing.T) {
		x := newAC(t, acOpts{})
		hub, _ := x.acRoom("room-a")
		v, e := x.check(hub, x.client("Probe"), "pw")
		if e != nil || v != (res{}) || x.pool.verifies.Load() != 0 {
			t.Fatalf("answer = %+v %+v", v, e)
		}
	})
	t.Run("locked: the question, a wrong password, the right one", func(t *testing.T) {
		x := newAC(t, acOpts{})
		hub, host := x.acRoom("room-a")
		x.mustAck(x.lock(hub, host, "pw"))
		probe := x.client("Probe")
		if v, e := x.check(hub, probe, ""); e != nil || v != (res{Locked: true}) || x.pool.verifies.Load() != 0 || x.lim.Len() != 0 {
			t.Fatalf("empty probe = %+v %+v: it costs nothing and charges nothing", v, e)
		}
		if v, e := x.check(hub, probe, "nope"); e != nil || v != (res{Locked: true}) || x.lim.Len() != 1 {
			t.Fatalf("wrong = %+v %+v keys=%d", v, e, x.lim.Len())
		}
		if v, e := x.check(hub, probe, "pw"); e != nil || v != (res{Locked: true, OK: true}) || x.lim.Len() != 0 {
			t.Fatalf("right = %+v %+v keys=%d", v, e, x.lim.Len())
		}
		if x.h.Manager.IsMember("room-a", probe.sid) {
			t.Fatal("a check made a member")
		}
	})
	// The static password mode covers every room that matches a rule, existing or not: if the probe described it, an empty
	// password (which costs nothing) would tell a live room from an idle one. The probe describes the runtime lock only.
	t.Run("a static password rule does not tell a live room from an idle one", func(t *testing.T) {
		x := newAC(t, acOpts{policy: acStatic(t, "room-pass")})
		idle := x.hub("room-a") // exists as a hub, nobody in it
		live, _ := x.joinRoom(t, "room-b", "room-pass")
		const bo = "room-c~b1-0123456789ab"
		breakout := x.hub(bo)
		tk := x.client("Ticketed")
		tok, cl, err := x.tokens.IssueBreakoutTicket(auth.BreakoutClaims{Room: bo, Main: "room-c", SessionID: "s", UUID: tk.uuid})
		if err != nil {
			t.Fatal(err)
		}
		room.BreakoutAllowTicket(breakout, cl)
		tk.join.BreakoutTicket = tok
		acWantJoined(t, x.join(breakout, tk))
		before := x.pool.verifies.Load()
		for name, hub := range map[string]room.RoomHub{"idle": idle, "live": live, "live breakout": breakout} {
			for _, pw := range []string{"", "room-pass", "wrong"} {
				if v, e := x.check(hub, x.client("Probe"), pw); e != nil || v != (res{}) {
					t.Fatalf("%s room, password %q: answer = %+v %+v, want {locked:false ok:false}", name, pw, v, e)
				}
			}
		}
		if x.pool.verifies.Load() != before || x.lim.Len() != 0 {
			t.Fatal("a probe of a room without a runtime lock reached the pool or the limiter")
		}
		// the runtime lock, which is state of a live room, is what the probe reveals
		hostOf := x.client("Host2")
		hostOf.ident = jtPresenterIdentity("jwt:h2")
		hostOf.join.Password = "room-pass"
		acWantJoined(t, x.startJoin(live, hostOf, "room-pass").wait(t))
		x.mustAck(x.lock(live, hostOf, "room-pass"))
		if v, e := x.check(live, x.client("Probe"), ""); e != nil || v != (res{Locked: true}) {
			t.Fatalf("locked live room = %+v %+v", v, e)
		}
		if v, e := x.check(idle, x.client("Probe"), ""); e != nil || v != (res{}) {
			t.Fatalf("idle room = %+v %+v", v, e)
		}
	})
	t.Run("blocked after five failures, before bcrypt, with the time left", func(t *testing.T) {
		x := newAC(t, acOpts{})
		hub, host := x.acRoom("room-a")
		x.mustAck(x.lock(hub, host, "pw"))
		probe := x.client("Probe")
		for range 5 {
			x.check(hub, probe, "nope")
		}
		before := x.pool.verifies.Load()
		v, e := x.check(hub, probe, "pw")
		if e == nil || e.Code != protocol.CodeRoomPasswordBlocked || e.RetryAfterMs != (15*time.Minute).Milliseconds() || v != (res{}) {
			t.Fatalf("answer = %+v %+v", v, e)
		}
		if x.pool.verifies.Load() != before {
			t.Fatal("a blocked probe reached the pool")
		}
		// a join from the same address is blocked by the same key
		_, o := x.joinPW(hub, "Bob", "pw")
		acWantDenied(t, o, protocol.DenyLocked, "password_blocked")
	})
	t.Run("the join and the check share the budget", func(t *testing.T) {
		x := newAC(t, acOpts{})
		hub, host := x.acRoom("room-a")
		x.mustAck(x.lock(hub, host, "pw"))
		probe := x.client("Probe")
		for i := range 3 {
			x.joinPW(hub, fmt.Sprintf("J%d", i), "nope")
		}
		x.check(hub, probe, "nope")
		x.check(hub, probe, "nope")
		_, e := x.check(hub, probe, "pw")
		if e == nil || e.Code != protocol.CodeRoomPasswordBlocked {
			t.Fatalf("the sixth attempt was not blocked: %+v", e)
		}
	})
	t.Run("a full pool is server.busy and the attempt is given back", func(t *testing.T) {
		x := newAC(t, acOpts{})
		hub, host := x.acRoom("room-a")
		x.mustAck(x.lock(hub, host, "pw"))
		x.pool.Refuse(true, false)
		_, e := x.check(hub, x.client("Probe"), "pw")
		if e == nil || e.Code != protocol.CodeServerBusy || x.lim.Len() != 0 {
			t.Fatalf("answer = %+v keys=%d", e, x.lim.Len())
		}
	})
	t.Run("no limiter: unavailable on a locked room", func(t *testing.T) {
		x := newAC(t, acOpts{noLimiter: true})
		hub, host := x.acRoom("room-a")
		x.mustAck(x.lock(hub, host, "pw")) // the pool alone can hash
		if _, e := x.check(hub, x.client("Probe"), "pw"); e == nil || e.Code != protocol.CodeServerUnavailable {
			t.Fatalf("answer = %+v", e)
		}
		if v, e := x.check(hub, x.client("Probe"), ""); e != nil || !v.Locked {
			t.Fatalf("the question without a password is answered anyway: %+v %+v", v, e)
		}
	})
	t.Run("a pending check is answered when the hub ends", func(t *testing.T) {
		x := newAC(t, acOpts{})
		hub, host := x.acRoom("room-a")
		x.mustAck(x.lock(hub, host, "pw"))
		x.pool.HoldVerify()
		ch := room.NewReply[protocol.RoomPasswordCheckResult]()
		probe := x.client("Probe")
		if err := hub.Submit(bg(), room.PasswordCheckCmd{ID: "01894444-0000-7000-8000-00000000ffff", Session: probe.sid, IP: probe.conn.RemoteIP(), Password: "pw", Reply: ch}); err != nil {
			t.Fatal(err)
		}
		x.pool.WaitHeld()
		for range 5 {
			panicOnce(t, hub)
		}
		waitDone(t, hub)
		rep, err := room.Await(bg(), hub, ch)
		if err != nil || rep.Err == nil || rep.Err.Code != protocol.CodeServerBusy {
			t.Fatalf("answer = %+v %v", rep.Err, err)
		}
		x.pool.ReleaseVerify()
	})
}

// joinRoom joins a client with pw to a new hub and returns both.
func (x *acEnv) joinRoom(t *testing.T, id room.RoomID, pw string) (room.RoomHub, *jtClient) {
	t.Helper()
	hub := x.hub(id)
	c, o := x.joinPW(hub, "Host", pw)
	acWantJoined(t, o)
	return hub, c
}
