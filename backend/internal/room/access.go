package room

import (
	"context"
	"log/slog"
	"net/netip"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// The access gates of a room (P2-T11): the runtime lock with a password (room.lock / room.unlock), the
// join lock (room.joinlock.set), the pre-join password probe (room.password.check), the password steps
// of the join pipeline (steps 5 and 10 of 02 section 5.3.1, R13) and the participant limit (step 13).
//
// Where the bcrypt work runs. bcrypt never runs on the hub goroutine (R7): hashing and comparing go to
// the worker pool of the process (PasswordPool, injected through Deps.Passwords) and the result re-enters the
// hub as a command. A join that needs a password is PARKED: the hub keeps the joinState in its own
// table (no membership, nothing visible to the others), submits the comparison and goes on serving
// commands; PasswordVerified resumes it. A request that needs a hash (room.lock) defers its answer
// (member.go, recipe 2) and is completed by lockHashed.
//
// One verification, one charge. A submission of a password (a join, or a room.password.check) is
// charged ONCE on the attempt limiter (key ip|room, "charge first": Attempt before the comparison),
// whatever the number of gates it has to pass (the static password of the access policy, then the
// runtime lock): a success on the first gate must not reset the budget while the second is still
// unproven, or the password of the lock could be guessed without ever being blocked. The key is reset
// when every gate has passed, and refunded when the comparison never ran to its end (pool full, hub
// closed). The limiter is consulted BEFORE the bcrypt job is queued.
//
// The lock generation. Every change of the runtime lock (lock, unlock, the reset of an empty room) bumps
// a counter. A verification remembers the generation of the hash it compared with; a result that
// arrives after the generation moved is STALE: it says nothing about the current lock and is not
// used, the plan is made again (the room may have been unlocked meanwhile: the join then goes on
// without a password). A join that was verified keeps the generation in its joinState, so that the
// lobby admission, which re-runs the steps, honours a lock that changed while the guest waited.
//
// What is never done here: the password and the hash are not returned to a client, not put in room.updated or
// room.joined (only the flag Locked), not logged (passwordHash redacts itself; the commands that carry a
// password render only the session and the id); the password of a parked join is kept as a byte slice,
// wiped as soon as the verification ends.

// PasswordPool is the slice of the process-wide bcrypt worker pool (*auth.BcryptWorkerPool) the hub
// uses. Both calls return true when the job was accepted: then done runs exactly once, on a pool worker,
// and must not block; when the queue is full or the pool is closed they return false and done is not
// called (the hub answers server.busy). The pool copies its inputs. The hash cost of Hash (10 for the
// runtime lock, 02 section 5.3.4) is the pool's.
type PasswordPool interface {
	Verify(ctx context.Context, hash, pw []byte, done func(ok bool)) bool
	Hash(ctx context.Context, pw []byte, done func(hash []byte, err error)) bool
}

// AttemptLimiter is the slice of *auth.AttemptLimiter the hub uses (01 section 4.5): Attempt charges one
// attempt on key before the password is checked and refuses when the key is blocked; Reset forgets the key
// after a success; Refund gives the attempt back when no check took place. The key is auth.RoomKey(ip,
// room).
type AttemptLimiter interface {
	Attempt(key string) (retryAfter time.Duration, ok bool)
	Reset(key string)
	Refund(key string)
}

// passwordHash is a bcrypt hash (of the runtime lock, or of the static password of a room rule). A hash is
// not a password, but it is what an offline guess would start from: it is kept out of every rendering.
//
//aedes:secret
type passwordHash string

// String implements fmt.Stringer.
func (passwordHash) String() string { return "[redacted]" }

// GoString implements fmt.GoStringer.
func (passwordHash) GoString() string { return "room.passwordHash([redacted])" }

// LogValue implements slog.LogValuer.
func (passwordHash) LogValue() slog.Value { return slog.StringValue("[redacted]") }

var (
	errAccessBusy        = &protocol.ErrorBody{Code: protocol.CodeServerBusy, Message: "password verification is busy, retry"}
	errAccessUnavailable = &protocol.ErrorBody{Code: protocol.CodeServerUnavailable, Message: "password verification is not available"}
	errPasswordInvalid   = &protocol.ErrorBody{Code: protocol.CodeProtocolInvalidPayload, Field: "/payload/password", Message: "the password must be 1 to 72 bytes"}
)

// lockPasswordMaxBytes is what bcrypt takes into account of a password (auth.MaxPasswordBytes: pinned by a test, because room may
// use only the selectors of auth_surface_test.go). room.lock refuses a longer one instead of silently cutting it.
const lockPasswordMaxBytes = 72

// maxVerifyRestarts bounds how many times one verification is planned again because the lock changed under it.
const maxVerifyRestarts = 3

// joinAccess is what the access gates remember of a join, inside its joinState: the runtime lock was verified for
// this join at generation lockGen (a lobby admission, which re-runs the steps, must not trust it after the lock changed).
type joinAccess struct {
	lockOK  bool
	lockGen uint64
}

// accessState is the access state of a room. Only the hub goroutine reads or writes it.
type accessState struct {
	pool    PasswordPool
	limiter AttemptLimiter

	// lock is the bcrypt hash of the runtime password ("" when the room is not locked) and gen counts its changes.
	lock passwordHash
	gen  uint64
	// joinLocked is the join lock.
	joinLocked bool

	// parked are the verifications in flight (a parked join, a password check), by id.
	parked map[uint64]*verification
	nextID uint64
	// closerSet: the closer that answers the parked ones when the hub ends is registered.
	closerSet bool
}

// accessSeed is what a rebuilt hub keeps of the access state: the lock must survive a rebuild (the room must not
// open silently). The parked verifications do not: they are answered server.busy and the clients retry.
type accessSeed struct {
	lock       passwordHash
	gen        uint64
	joinLocked bool
}

func newAccessState(d Deps) *accessState {
	return &accessState{pool: d.Passwords, limiter: d.Attempts, parked: map[uint64]*verification{}}
}

func (a *accessState) seed() accessSeed {
	return accessSeed{lock: a.lock, gen: a.gen, joinLocked: a.joinLocked}
}

func (a *accessState) restore(s accessSeed) {
	a.lock, a.gen, a.joinLocked = s.lock, s.gen, s.joinLocked
}

// ready: a password can be verified (the pool and the limiter are wired).
func (a *accessState) ready() bool { return a.pool != nil && a.limiter != nil }

// resetEmpty forgets the lock and the join lock of a room that has nobody in it (and nothing saved): such a room
// is created anew by the next joiner (in MiroTalk the room is destroyed with its last peer), and a lock that
// outlived its members would lock the host out of his own room for as long as the hub idles.
func (a *accessState) resetEmpty(h *hub) {
	if a.lock == "" && !a.joinLocked {
		return
	}
	a.lock, a.joinLocked = "", false
	a.gen++
	h.publishMembers()
}

// isLocked and isJoinLocked feed room.joined (the flags only).
func (h *hub) isLocked() bool     { return h.st.access.lock != "" }
func (h *hub) isJoinLocked() bool { return h.st.access.joinLocked }

// reenter puts the result of a pool job into the inbox of the hub. It runs on a pool worker, which must not block:
// the common case is one non-blocking send; a full inbox is waited for by a goroutine bound to the life of the
// hub. A hub that has ended (or been rebuilt: the successor does not know the work, it was answered server.busy)
// drops the result.
func (h *hub) reenter(c executor) {
	if h.TrySubmit(c) == nil {
		return
	}
	go func() { _ = h.Submit(h.ctx, c) }() // ends when the inbox takes it, or with the hub
}

// ---- room.lock, room.unlock, room.joinlock.set ----

// LockCmd is room.lock: it sets the password of the room. A request of a presenter-level member (the role is the one in
// the hub's table, checked again when the hash comes back). The hash is made by the pool; the answer is deferred
// (member.go, recipe 2) and is ack{ok:true} after room.updated{locked:true, by, byName} to everybody, the sender included. The
// password is 1 to 72 bytes (what bcrypt takes into account: a longer one is refused instead of being silently
// truncated) and is never echoed.
type LockCmd struct {
	MemberCmd
	// Password is a secret: it is never rendered (MemberCmd.String, GoString and LogValue hide it).
	Password string
}

func (c LockCmd) exec(h *hub) {
	from := h.sender(&c.MemberCmd)
	if from == nil || !h.needPresenter(&c.MemberCmd, from) {
		return
	}
	a := h.st.access
	pw := []byte(c.Password)
	defer clear(pw)
	switch {
	case len(pw) == 0 || len(pw) > lockPasswordMaxBytes:
		h.refuse(&c.MemberCmd, errPasswordInvalid)
		return
	case a.pool == nil:
		h.refuse(&c.MemberCmd, errAccessUnavailable) // no way to hash: the room is not locked with a password nobody can check
		return
	}
	saved := h.deferReply(&c.MemberCmd)
	if !a.pool.Hash(h.ctx, pw, func(hash []byte, err error) { h.reenter(lockHashed{saved: saved, hash: hash, err: err}) }) {
		h.refuse(&c.MemberCmd, errAccessBusy) // the queue of the pool is full: this answer closes the deferral
	}
}

// lockHashed is the re-entry of LockCmd: the pool has hashed the password.
type lockHashed struct {
	saved MemberCmd
	hash  []byte
	err   error
}

func (lockHashed) isCommand() {}

func (c lockHashed) exec(h *hub) {
	defer clear(c.hash)
	if !h.resumeDeferred(&c.saved) {
		return // answered already (the hub was rebuilt or ended): nothing to apply
	}
	from := h.sender(&c.saved)
	if from == nil || !h.needPresenter(&c.saved, from) { // the role may have changed while the hash was made
		return
	}
	if c.err != nil || len(c.hash) == 0 {
		h.log.Warn("lock_hash_failed", "err", c.err)
		h.refuse(&c.saved, errAccessBusy)
		return
	}
	locked := true
	push, err := h.encode("room.updated", protocol.RoomUpdated{Locked: &locked, By: string(from.id), ByName: from.name})
	if err != nil {
		h.log.Error("room_updated_encode", "err", err)
		h.refuse(&c.saved, errInternal)
		return
	}
	a := h.st.access
	a.lock, a.gen = passwordHash(c.hash), a.gen+1
	h.publishMembers()
	h.respond(&c.saved, from, nil, func() { h.broadcast(OutboundFrame{Bytes: push}, "") })
}

// UnlockCmd is room.unlock: it clears the password. A parked join that waits for the comparison with the old
// hash goes on without a password when its result arrives (it is stale). Unlocking an unlocked room is a
// success that changes, and pushes, nothing.
type UnlockCmd struct{ MemberCmd }

func (c UnlockCmd) exec(h *hub) {
	from := h.sender(&c.MemberCmd)
	if from == nil || !h.needPresenter(&c.MemberCmd, from) {
		return
	}
	a := h.st.access
	if a.lock == "" {
		h.respond(&c.MemberCmd, from, nil)
		return
	}
	locked := false
	push, err := h.encode("room.updated", protocol.RoomUpdated{Locked: &locked, By: string(from.id), ByName: from.name})
	if err != nil {
		h.log.Error("room_updated_encode", "err", err)
		h.refuse(&c.MemberCmd, errInternal)
		return
	}
	a.lock, a.gen = "", a.gen+1
	h.publishMembers()
	h.respond(&c.MemberCmd, from, nil, func() { h.broadcast(OutboundFrame{Bytes: push}, "") })
}

// JoinLockCmd is room.joinlock.set: the join lock on or off. Presenters, ticket holders and sessions admitted
// from the lobby may still enter (step 12). Setting the state it already has is a success that pushes nothing.
type JoinLockCmd struct {
	MemberCmd
	Enabled bool
}

func (c JoinLockCmd) exec(h *hub) {
	from := h.sender(&c.MemberCmd)
	if from == nil || !h.needPresenter(&c.MemberCmd, from) {
		return
	}
	a := h.st.access
	if a.joinLocked == c.Enabled {
		h.respond(&c.MemberCmd, from, nil)
		return
	}
	on := c.Enabled
	push, err := h.encode("room.updated", protocol.RoomUpdated{JoinLocked: &on, By: string(from.id), ByName: from.name})
	if err != nil {
		h.log.Error("room_updated_encode", "err", err)
		h.refuse(&c.MemberCmd, errInternal)
		return
	}
	a.joinLocked = c.Enabled
	h.publishMembers()
	h.respond(&c.MemberCmd, from, nil, func() { h.broadcast(OutboundFrame{Bytes: push}, "") })
}

// Every command of this file is an executor.
var (
	_ executor = LockCmd{}
	_ executor = lockHashed{}
	_ executor = UnlockCmd{}
	_ executor = JoinLockCmd{}
	_ executor = PasswordVerified{}
	_ executor = PasswordCheckCmd{}
)

// ---- steps 12 and 13 of the join ----

// accessJoinLock is step 12: with the join lock on a guest is refused; presenters (the role was assigned at step 11),
// holders of a breakout ticket and sessions admitted from the lobby are exempt.
func (h *hub) accessJoinLock(jc *joinState) *joinStop {
	a := h.st.access
	if jc.fresh {
		a.resetEmpty(h)
	}
	if !a.joinLocked || jc.role.PresenterLevel() || jc.ticket != nil || jc.admitted {
		return nil
	}
	return denyWith(protocol.DenyJoinLocked, "")
}

// accessFull is step 13: room.max_participants over the MEMBERS (the lobby and the parked joins are not members).
// Presenters are not exempt (fix #10). The check and the commit are one command, so len(members) <= max holds
// after every command (R3).
//
// A breakout family is capped by the same number (R5 of the review of P2-T19: the manager view of room.joined lists every member
// of every room, so a family of 21 rooms of max_participants each would have outgrown the budget of the snapshot). A sub-room is
// entered only with a ticket, that is by a member that was in the family already, so the family grows only through the main
// room: a join without a ticket to a main room counts the members of its sub-rooms too, and the ones that come with a ticket
// (a return, a reload) are not additions. Every room still holds at most max_participants members by itself.
func (h *hub) accessFull(jc *joinState) *joinStop {
	m := h.opts.Limits.MaxParticipants
	if m <= 0 {
		return nil
	}
	if len(h.st.peers) >= m || (jc.ticket == nil && h.opts.Parent == nil && len(h.st.peers)+h.boChildMembers() >= m) {
		return denyWith(protocol.DenyFull, "")
	}
	return nil
}

// ---- the password steps of the join (5 and 10) ----

// gate is one comparison a verification still needs.
type gate struct {
	hash passwordHash
	// runtime: the hash is the runtime lock's, taken at generation gen.
	runtime bool
	gen     uint64
}

// verification is one submission of a password in flight: a parked join or a password check.
type verification struct {
	id      uint64
	session SessionID
	// reqID is the id of the join or of the check: what the result command names (never the password).
	reqID string
	key   string
	pw    []byte

	// static is the hash of the static password mode and needStatic tells it has not passed yet.
	static     passwordHash
	needStatic bool
	staticOK   bool
	// runtime: the runtime lock applies (no breakout ticket); rtOK and rtGen tell that it passed at generation rtGen.
	runtime  bool
	rtOK     bool
	rtGen    uint64
	cur      gate
	restarts int

	// exactly one of join and check is set.
	join  *joinState
	check *PasswordCheckCmd
}

// next is the gate that is still to pass given the CURRENT lock, or false when none is.
func (a *accessState) next(v *verification) (gate, bool) {
	if v.needStatic {
		return gate{hash: v.static}, true
	}
	if v.runtime && a.lock != "" && (!v.rtOK || v.rtGen != a.gen) {
		return gate{hash: a.lock, runtime: true, gen: a.gen}, true
	}
	return gate{}, false
}

// accessStatic is the part of step 5 for the static password mode (R13): the same machinery as step 10 (join.go delegates here).
func (h *hub) accessStatic(jc *joinState, dec auth.Decision) *joinStop {
	return h.passwordGate(jc, passwordHash(dec.PasswordHash.Reveal()), !jc.passwordOK)
}

// accessRuntime is step 10: the password of a room locked at runtime. A ticket, or a join already verified at
// the current generation of the lock (a re-run after the parking, a lobby admission), skips it (join.go delegates here).
func (h *hub) accessRuntime(jc *joinState) *joinStop { return h.passwordGate(jc, "", false) }

// passwordGate decides whether the join must prove a password now and, if so, parks it. It is used by both steps; at
// step 5 it also covers the runtime lock, so that a room with both gates costs one charge and one park.
func (h *hub) passwordGate(jc *joinState, static passwordHash, needStatic bool) *joinStop {
	a := h.st.access
	if jc.fresh {
		a.resetEmpty(h)
	}
	v := &verification{
		session: jc.cmd.Session.ID, reqID: jc.cmd.JoinID, join: jc,
		static: static, needStatic: needStatic, runtime: jc.ticket == nil,
		rtOK: jc.access.lockOK, rtGen: jc.access.lockGen,
	}
	g, need := a.next(v)
	if !need {
		return nil
	}
	if jc.cmd.Join.Password == "" {
		return denyWith(protocol.DenyLocked, "password_required")
	}
	if !a.ready() {
		return &joinStop{err: errAccessUnavailable} // a room that needs a password never opens without a way to check it
	}
	for _, o := range a.parked {
		if o.join != nil && o.session == v.session {
			return failWith(protocol.CodeRoomAlreadyJoined, "", "a join of this session is in progress")
		}
	}
	v.key = auth.RoomKey(jc.cmd.Session.Conn.RemoteIP(), string(h.id))
	if retry, ok := a.limiter.Attempt(v.key); !ok {
		return &joinStop{denied: &protocol.RoomDenied{Reason: protocol.DenyLocked, Detail: "password_blocked", RetryAfterMs: retryMs(retry)}}
	}
	v.pw = []byte(jc.cmd.Join.Password)
	if !h.parkStart(v, g) {
		return &joinStop{err: errAccessBusy}
	}
	jc.cmd.Join.Password = "" // the parked join does not keep the string; the bytes live in the verification until it ends
	return &joinStop{parked: true}
}

// retryMs rounds a delay up to whole milliseconds (at least 1).
func retryMs(d time.Duration) int64 {
	ms := (d + time.Millisecond - 1) / time.Millisecond
	if ms < 1 {
		ms = 1
	}
	return int64(ms)
}

// parkStart registers v and queues its first comparison. On false nothing was kept and the attempt was given back.
func (h *hub) parkStart(v *verification, g gate) bool {
	a := h.st.access
	a.nextID++
	v.id = a.nextID
	a.parked[v.id] = v
	if !a.closerSet {
		a.closerSet = true
		h.st.closers = append(h.st.closers, func() { a.failAll(h) })
	}
	if !a.submit(h, v, g) {
		delete(a.parked, v.id)
		a.limiter.Refund(v.key)
		clear(v.pw)
		return false
	}
	return true
}

// submit queues the comparison of g for v. The callback only re-enters the hub (it reads nothing of the state).
func (a *accessState) submit(h *hub, v *verification, g gate) bool {
	v.cur = g
	id, reqID, gen := v.id, v.reqID, g.gen
	return a.pool.Verify(h.ctx, []byte(g.hash), v.pw, func(ok bool) {
		h.reenter(PasswordVerified{JoinID: reqID, OK: ok, LockGen: gen, id: id, owner: h})
	})
}

// PasswordVerified is the result of a comparison of the worker pool re-entering the hub (R13). It resumes the parked join (or
// answers the password check) it belongs to. LockGen is the generation of the runtime lock whose hash was compared
// (0 for the static password): a result for a generation that is no longer the current one is stale and is not used; the
// verification is planned again against the lock as it is now. Only the hub itself builds it (the fields that find the
// verification are not exported), and a result for a verification that was answered already (the hub was rebuilt) is ignored.
type PasswordVerified struct {
	// JoinID is the id of the room.join (or room.password.check) envelope.
	JoinID string
	// OK: the password matched the hash.
	OK bool
	// LockGen is the generation of the runtime lock that the hash belongs to.
	LockGen uint64

	id    uint64
	owner *hub // the hub that queued the comparison: the id means something only there (a successor numbers its own)
}

func (PasswordVerified) isCommand() {}

func (c PasswordVerified) exec(h *hub) {
	a := h.st.access
	v := a.parked[c.id]
	if c.owner != h || v == nil {
		return // answered already, or queued by a hub that was rebuilt since: the id is not one of ours
	}
	defer func() {
		if r := recover(); r != nil { // the request must not be left pending by a panic: answer it, then let the guard count the panic
			a.conclude(v)
			a.answerErr(v, errInternal)
			panic(r)
		}
	}()
	if h.st.shuttingDown {
		a.conclude(v)
		a.limiter.Refund(v.key)
		a.answerErr(v, errShuttingDown)
		return
	}
	g := v.cur
	if g.runtime && g.gen != a.gen {
		a.replan(h, v) // the lock changed during the comparison: this result is about a hash that is gone
		return
	}
	if !c.OK {
		a.conclude(v)
		a.answerWrong(h, v)
		return
	}
	if g.runtime {
		v.rtOK, v.rtGen = true, g.gen
	} else {
		v.needStatic, v.staticOK = false, true
	}
	a.advance(h, v)
}

// replan makes the verification again against the lock as it is now, a bounded number of times.
func (a *accessState) replan(h *hub, v *verification) {
	v.restarts++
	if v.restarts > maxVerifyRestarts {
		a.conclude(v)
		a.limiter.Refund(v.key)
		a.answerErr(v, errAccessBusy)
		return
	}
	a.advance(h, v)
}

// advance goes on to the next gate, or completes the verification when there is none.
func (a *accessState) advance(h *hub, v *verification) {
	g, need := a.next(v)
	if need {
		if !a.submit(h, v, g) {
			a.conclude(v)
			a.limiter.Refund(v.key)
			a.answerErr(v, errAccessBusy)
		}
		return
	}
	a.conclude(v)
	a.limiter.Reset(v.key) // every gate passed: the password was right
	if v.check != nil {
		send(v.check.Reply, Reply[protocol.RoomPasswordCheckResult]{Value: protocol.RoomPasswordCheckResult{Locked: true, OK: true}})
		return
	}
	jc := v.join
	jc.passwordOK = jc.passwordOK || v.staticOK
	jc.access.lockOK, jc.access.lockGen = v.rtOK, v.rtGen
	h.runJoin(jc) // from the start: the state may have changed while the join was parked (name, ban, role, room size)
}

// conclude takes v out of the table and wipes its password. Idempotent.
func (a *accessState) conclude(v *verification) {
	delete(a.parked, v.id)
	clear(v.pw)
	v.pw = nil
}

// answerWrong answers a verification whose password did not match.
func (a *accessState) answerWrong(h *hub, v *verification) {
	if v.check != nil {
		send(v.check.Reply, Reply[protocol.RoomPasswordCheckResult]{Value: protocol.RoomPasswordCheckResult{Locked: true, OK: false}})
		return
	}
	h.stopJoin(v.join, denyWith(protocol.DenyLocked, "password_invalid"))
}

// answerErr fails a verification's request with e.
func (a *accessState) answerErr(v *verification, e *protocol.ErrorBody) {
	if v.check != nil {
		sendErr(v.check.Reply, e)
		return
	}
	sendErr(v.join.cmd.Reply, e)
}

// failAll is the closer of the hub: every verification still in flight is answered by how the hub ends. A rebuilt hub
// answers server.busy (the successor knows nothing of the work: the client retries), a room closed while idle makes the
// caller retry on a fresh room, and a shutdown answers server.shutting_down. The attempts are given back: no comparison finished.
func (a *accessState) failAll(h *hub) {
	var e *protocol.ErrorBody
	switch h.st.outcome {
	case outcomeRebuild:
		e = errRebuilt
	case outcomeIdle:
		e = errRoomGone
	default:
		e = errShuttingDown
	}
	for _, v := range a.parked {
		a.limiter.Refund(v.key)
		a.conclude(v)
		a.answerErr(v, e)
	}
}

// ---- room.password.check ----

// PasswordCheckCmd is room.password.check: the probe of a session that is NOT a member, about the room named by the
// envelope. The caller never creates the room (an unknown one is answered by the caller as {locked:false, ok:false}) and the
// hub answers the same for a room that is empty and for one that is not locked: whether a room exists is not told.
// The probe describes ONLY the runtime lock (room.lock), which is state of a live room and which the spec asks the client to be
// able to learn. The static password mode is configuration that covers every room matching a rule, existing or not: it would
// tell a live room from an idle one at no cost (an empty password charges nothing), so it is not part of the probe; the
// join answers password_required for it. The attempt limiter is the one of the join (same key). The answer is a
// RoomPasswordCheckResult, or room.password_blocked with retryAfterMs, or server.*.
type PasswordCheckCmd struct {
	// ID is the id of the envelope.
	ID      string
	Session SessionID
	// IP is the address of the connection, after the trusted proxies (the limiter key).
	IP netip.Addr
	// Password is a secret: it is never rendered.
	Password string
	Reply    chan Reply[protocol.RoomPasswordCheckResult]
}

func (PasswordCheckCmd) isCommand() {}

func (c PasswordCheckCmd) fail(e *protocol.ErrorBody) { sendErr(c.Reply, e) }

// String keeps the password out of any rendering.
func (c PasswordCheckCmd) String() string {
	return "room.PasswordCheckCmd{session=" + string(c.Session) + " id=" + c.ID + "}"
}

// GoString implements fmt.GoStringer.
func (c PasswordCheckCmd) GoString() string { return c.String() }

// LogValue implements slog.LogValuer.
func (c PasswordCheckCmd) LogValue() slog.Value {
	return slog.GroupValue(slog.String("session", string(c.Session)), slog.String("id", c.ID))
}

func (c PasswordCheckCmd) exec(h *hub) {
	a := h.st.access
	if h.st.shuttingDown {
		sendErr(c.Reply, errShuttingDown)
		return
	}
	none := Reply[protocol.RoomPasswordCheckResult]{}
	if h.isFresh() { // nobody in it: as good as unknown
		a.resetEmpty(h)
		send(c.Reply, none)
		return
	}
	if h.timeLimitIsReached() { // an expired room admits nobody: the probe must not make the user type a password for it (P2-T17)
		send(c.Reply, none)
		return
	}
	v := &verification{session: c.Session, reqID: c.ID, check: &c, runtime: true} // the runtime lock only (see the type)
	g, need := a.next(v)
	if !need {
		send(c.Reply, none) // not locked (or the room is unknown): the same answer
		return
	}
	switch {
	case c.Password == "": // the prejoin question "is there a password?" costs nothing and charges nothing
		send(c.Reply, Reply[protocol.RoomPasswordCheckResult]{Value: protocol.RoomPasswordCheckResult{Locked: true}})
		return
	case !a.ready():
		sendErr(c.Reply, errAccessUnavailable)
		return
	}
	v.key = auth.RoomKey(c.IP, string(h.id))
	if retry, ok := a.limiter.Attempt(v.key); !ok {
		sendErr(c.Reply, &protocol.ErrorBody{Code: protocol.CodeRoomPasswordBlocked, Message: "too many wrong passwords", RetryAfterMs: retryMs(retry)})
		return
	}
	v.pw = []byte(c.Password)
	if !h.parkStart(v, g) {
		sendErr(c.Reply, errAccessBusy)
	}
}
