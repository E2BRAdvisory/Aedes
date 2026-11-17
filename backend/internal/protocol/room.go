package protocol

import "strings"

// Payloads of the room.* namespace (02 sections 5.3.1-5.3.4). The room id
// grammar is not defined here: RoomIDPattern, IsMainRoomID and ParseBreakoutID
// live in validate.go and Validator.RoomID / Validator.AnyRoomID wrap them.

// Limits of the room payloads.
const (
	// PasswordMaxBytes bounds every room password, in bytes (RoomJoin, RoomLock, RoomPasswordCheck).
	// bcrypt only uses the first 72 bytes: the auth layer decides how to handle 73..128.
	PasswordMaxBytes = 128
	// BreakoutTicketMaxLen bounds RoomJoin.BreakoutTicket (a JWT), in bytes.
	BreakoutTicketMaxLen = 2048
	// RoomDurationMaxSec is the longest room time limit: 99:59:59 (MiroTalk HH:MM:SS).
	RoomDurationMaxSec = 359999
	// DenyDetailMaxLen bounds RoomDenied.Detail.
	DenyDetailMaxLen = 64
)

// RoomJoin asks to join a room (C to S, req, auth session; envelope roomId = target room).
// ClientUUID and Password are client-to-server only: no S to C struct carries them.
type RoomJoin struct {
	DisplayName    string     `json:"displayName"`              // 1..64 code points (02 section 2.7); ignored if identity name is locked
	Avatar         string     `json:"avatar,omitempty"`         // https URL up to 2048, or data:image/(webp|png|jpeg);base64 up to 48 KiB
	ClientUUID     string     `json:"clientUuid"`               // install id, up to 100; never relayed
	Password       string     `json:"password,omitempty"`       // up to 128 bytes; only if the room is locked
	BreakoutTicket string     `json:"breakoutTicket,omitempty"` // JWT from breakout.move / breakout.ticket, up to 2048
	Media          PeerMedia  `json:"media"`                    // initial state
	Client         PeerClient `json:"client"`                   // display info
	DurationSec    int        `json:"durationSec,omitempty"`    // 1..359999; honoured only for presenters, first one wins
	Notify         *bool      `json:"notify,omitempty"`         // join URL param notify (email alert opt-in/out), server policy decides
}

// Validate checks what can be checked without room state: the display name
// (1..64 code points, NFC, controls stripped), the avatar (empty, https URL or
// webp/png/jpeg data URL), the clientUuid (a canonical UUID of any version, in
// practice 36 characters), the password length in bytes, the shape of the
// breakout ticket (three base64url segments of a JWT; its signature, expiry and
// binding are the hub's job), the client description, and durationSec (absent, or
// 1..359999). The room id of the envelope is validated by the router, not here.
// Everything in this payload is plaintext: it is not E2EE-eligible.
func (j *RoomJoin) Validate(v *Validator) error {
	var err error
	if j.DisplayName, err = v.DisplayName("displayName", j.DisplayName); err != nil {
		return err
	}
	if err := v.Avatar("avatar", j.Avatar); err != nil {
		return err
	}
	if err := v.ClientUUID("clientUuid", j.ClientUUID); err != nil {
		return err
	}
	if err := validateMaxBytes(v, "password", j.Password, PasswordMaxBytes); err != nil {
		return err
	}
	if j.BreakoutTicket != "" && !isJWTShape(j.BreakoutTicket, BreakoutTicketMaxLen) {
		return v.Fail("breakoutTicket", "must be a JWT")
	}
	if err := j.Client.Validate(v.At("client")); err != nil {
		return err
	}
	if j.DurationSec != 0 {
		return v.Int("durationSec", int64(j.DurationSec), 1, RoomDurationMaxSec)
	}
	return nil
}

// TimeLimitState is the room time limit (S to C: room.joined.room.timeLimit and room.timelimit.started).
type TimeLimitState struct {
	DurationMs  int64 `json:"durationMs"`
	EndsAt      int64 `json:"endsAt"`      // unix ms (server clock)
	RemainingMs int64 `json:"remainingMs"` // at send time
	Reached     bool  `json:"reached"`
}

// TimeLimitStarted is the payload of room.timelimit.started (S to all, push).
type TimeLimitStarted = TimeLimitState

// Validate requires non-negative durations and end time.
func (s *TimeLimitState) Validate(v *Validator) error {
	for _, f := range []struct {
		name string
		n    int64
	}{{"durationMs", s.DurationMs}, {"endsAt", s.EndsAt}, {"remainingMs", s.RemainingMs}} {
		if err := v.Int(f.name, f.n, 0, maxSafeInteger); err != nil {
			return err
		}
	}
	return nil
}

// CheckInvariants requires a positive duration of at most 99:59:59, a positive end
// time, and a remaining time within the duration (zero once the limit is reached).
func (s *TimeLimitState) CheckInvariants(v *Validator) error {
	if err := v.Int("durationMs", s.DurationMs, 1, RoomDurationMaxSec*1000); err != nil {
		return err
	}
	if err := v.Int("endsAt", s.EndsAt, 1, maxSafeInteger); err != nil {
		return err
	}
	if err := v.Int("remainingMs", s.RemainingMs, 0, s.DurationMs); err != nil {
		return err
	}
	if s.Reached && s.RemainingMs != 0 {
		return v.Fail("remainingMs", "a reached limit has nothing remaining")
	}
	return nil
}

// RoomState is the room-level flags and limits (S to C, in room.joined).
type RoomState struct {
	Locked          bool            `json:"locked"` // password protected (the password itself is never sent, fix 7)
	JoinLocked      bool            `json:"joinLocked"`
	LobbyEnabled    bool            `json:"lobbyEnabled"`
	MaxParticipants int             `json:"maxParticipants"`
	HostID          string          `json:"hostId,omitempty"`
	TimeLimit       *TimeLimitState `json:"timeLimit,omitempty"` // breakout rooms report the main room limit
	CreatedAt       int64           `json:"createdAt"`
}

// Validate requires a non-negative participant limit and creation time, an
// optional UUIDv7 host id, and a valid time limit when present.
func (s *RoomState) Validate(v *Validator) error {
	if err := v.Int("maxParticipants", int64(s.MaxParticipants), 0, maxSafeInteger); err != nil {
		return err
	}
	if err := validateOptUUIDv7(v, "hostId", s.HostID); err != nil {
		return err
	}
	if s.TimeLimit != nil {
		if err := s.TimeLimit.Validate(v.At("timeLimit")); err != nil {
			return err
		}
	}
	return v.Int("createdAt", s.CreatedAt, 0, maxSafeInteger)
}

// CheckInvariants requires a participant limit of 1..2^20, a positive creation time
// and the invariants of the time limit.
func (s *RoomState) CheckInvariants(v *Validator) error {
	if err := v.Int("maxParticipants", int64(s.MaxParticipants), 1, 1<<20); err != nil {
		return err
	}
	if s.TimeLimit != nil {
		if err := s.TimeLimit.CheckInvariants(v.At("timeLimit")); err != nil {
			return err
		}
	}
	return v.Int("createdAt", s.CreatedAt, 1, maxSafeInteger)
}

// RoomJoined is the complete authoritative snapshot (S to C: typed response to
// room.join, or push on lobby admission, breakout migration and resume).
type RoomJoined struct {
	RoomID          string           `json:"roomId"`
	MainRoomID      string           `json:"mainRoomId"` // == RoomID outside breakout rooms
	Resumed         bool             `json:"resumed"`
	Self            PeerInfo         `json:"self"`
	Peers           []PeerInfo       `json:"peers"` // other members, ordered by JoinedAt
	Room            RoomState        `json:"room"`
	ICE             ICEConfig        `json:"ice"`
	Polls           []PollView       `json:"polls"`              // 02 section 5.15, recipient view
	Breakout        *BreakoutState   `json:"breakout,omitempty"` // 02 section 5.16, recipient view
	Lobby           []LobbyEntry     `json:"lobby,omitempty"`    // presenters only
	Wb              WbMeta           `json:"wb"`                 // objects follow as wb.snapshot parts
	Annotations     AnnotationsState `json:"annotations"`        // 02 section 5.11
	Player          *PlayerState     `json:"player,omitempty"`
	Captions        *CaptionState    `json:"captions,omitempty"`
	RecordingNotice *RecordingNotice `json:"recordingNotice,omitempty"`
	AIPolicy        AIPolicy         `json:"aiPolicy"` // 02 section 5.17
	APIToken        APITokenGrant    `json:"apiToken"` // room-scoped REST token
}

// Validate checks the structure of the snapshot: the room id (main or breakout)
// and the main room id grammar, the own PeerInfo, the other peers (an array), the
// room state, the ICE configuration, the polls (an array of PollView), the
// breakout state, the whiteboard metadata, the annotations, the player, the lobby
// entries, the captions, the recording notice, the AI policy and the API token,
// each with the Validate method of its own type.
func (r *RoomJoined) Validate(v *Validator) error {
	if err := v.AnyRoomID("roomId", r.RoomID); err != nil {
		return err
	}
	if err := v.RoomID("mainRoomId", r.MainRoomID); err != nil {
		return err
	}
	if err := r.Self.Validate(v.At("self")); err != nil {
		return err
	}
	if err := validateRequiredList(v, "peers", r.Peers == nil); err != nil {
		return err
	}
	for i := range r.Peers {
		if err := r.Peers[i].Validate(v.At("peers").AtIndex(i)); err != nil {
			return err
		}
	}
	if err := r.Room.Validate(v.At("room")); err != nil {
		return err
	}
	if err := r.ICE.Validate(v.At("ice")); err != nil {
		return err
	}
	if err := validateRequiredList(v, "polls", r.Polls == nil); err != nil {
		return err
	}
	for i := range r.Polls {
		if err := r.Polls[i].Validate(v.At("polls").AtIndex(i)); err != nil {
			return err
		}
	}
	if r.Breakout != nil {
		if err := r.Breakout.Validate(v.At("breakout")); err != nil {
			return err
		}
	}
	if err := r.Wb.Validate(v.At("wb")); err != nil {
		return err
	}
	if err := r.Annotations.Validate(v.At("annotations")); err != nil {
		return err
	}
	if r.Player != nil {
		if err := r.Player.Validate(v.At("player")); err != nil {
			return err
		}
	}
	for i := range r.Lobby {
		if err := r.Lobby[i].Validate(v.At("lobby").AtIndex(i)); err != nil {
			return err
		}
	}
	if r.Captions != nil {
		if err := r.Captions.Validate(v.At("captions")); err != nil {
			return err
		}
	}
	if r.RecordingNotice != nil {
		if err := r.RecordingNotice.Validate(v.At("recordingNotice")); err != nil {
			return err
		}
	}
	if err := r.AIPolicy.Validate(v.At("aiPolicy")); err != nil {
		return err
	}
	return r.APIToken.Validate(v.At("apiToken"))
}

// CheckInvariants adds the derived rules of a well-formed snapshot: mainRoomId is the
// main room of roomId; the peers are ordered by joinedAt, without duplicates and
// without self; the lobby is only sent to a presenter-level recipient; every join and
// creation time is positive; and the invariants of the room state, the ICE
// configuration, the polls, the breakout state, the annotations, the player, the
// AI policy, the captions and the API token hold.
func (r *RoomJoined) CheckInvariants(v *Validator) error {
	if main, _ := MainRoomOf(r.RoomID); main != r.MainRoomID {
		return v.Fail("mainRoomId", "mainRoomId must be the main room of roomId")
	}
	if r.Self.JoinedAt < 1 {
		return v.At("self").Fail("joinedAt", "number out of range")
	}
	seen := map[string]struct{}{r.Self.PeerID: {}}
	var last int64
	for i := range r.Peers {
		pv := v.At("peers").AtIndex(i)
		if _, dup := seen[r.Peers[i].PeerID]; dup {
			return pv.Fail("peerId", "duplicate peer")
		}
		seen[r.Peers[i].PeerID] = struct{}{}
		if r.Peers[i].JoinedAt < 1 || r.Peers[i].JoinedAt < last {
			return pv.Fail("joinedAt", "peers must be ordered by a positive joinedAt")
		}
		last = r.Peers[i].JoinedAt
	}
	if len(r.Lobby) > 0 && !r.Self.Role.PresenterLevel() {
		return v.Fail("lobby", "the lobby is for presenter-level members only")
	}
	if err := r.Room.CheckInvariants(v.At("room")); err != nil {
		return err
	}
	for i := range r.Polls {
		if err := r.Polls[i].CheckInvariants(v.At("polls").AtIndex(i)); err != nil {
			return err
		}
	}
	if r.Breakout != nil {
		if err := r.Breakout.CheckInvariants(v.At("breakout")); err != nil {
			return err
		}
	}
	if err := r.Annotations.CheckInvariants(v.At("annotations")); err != nil {
		return err
	}
	if r.Player != nil {
		if err := r.Player.CheckInvariants(v.At("player")); err != nil {
			return err
		}
	}
	if err := r.AIPolicy.CheckInvariants(v.At("aiPolicy")); err != nil {
		return err
	}
	if err := r.ICE.CheckInvariants(v.At("ice")); err != nil {
		return err
	}
	if r.Captions != nil {
		if err := r.Captions.CheckInvariants(v.At("captions")); err != nil {
			return err
		}
	}
	return r.APIToken.CheckInvariants(v.At("apiToken"))
}

// RoomDenied explains a refused join (S to C, typed response or push). DenyReason
// and its values live in errors.go.
type RoomDenied struct {
	Reason       DenyReason `json:"reason"`
	Detail       string     `json:"detail,omitempty"`       // e.g. "password_required" | "password_invalid" | "password_blocked" | "breakout_ticket" | "login_required"
	RetryAfterMs int64      `json:"retryAfterMs,omitempty"` // password_blocked
	LoginURL     string     `json:"loginUrl,omitempty"`     // relative URL when login is required
}

// Validate checks that the reason is known, the retry delay is not negative, and
// the login URL is a same-origin relative reference.
func (d *RoomDenied) Validate(v *Validator) error {
	if !d.Reason.Valid() {
		return v.Fail("reason", "value not allowed")
	}
	if err := v.Int("retryAfterMs", d.RetryAfterMs, 0, maxSafeInteger); err != nil {
		return err
	}
	if d.LoginURL != "" && !isRelativeURL(d.LoginURL) {
		return v.Fail("loginUrl", "must be a relative URL")
	}
	return nil
}

// CheckInvariants requires the detail to be a short snake_case tag (the list in 02 is
// open: "e.g."): at most 64 bytes of a-z and "_".
func (d *RoomDenied) CheckInvariants(v *Validator) error {
	if d.Detail != "" && (len(d.Detail) > DenyDetailMaxLen || !allBytes(d.Detail, func(c byte) bool { return (c >= 'a' && c <= 'z') || c == '_' })) {
		return v.Fail("detail", "invalid detail")
	}
	return nil
}

// isRelativeURL reports whether s is a same-origin path reference: it starts with
// a single "/", is printable ASCII, has no backslash, and is at most URLMaxLen bytes.
func isRelativeURL(s string) bool {
	return s != "" && len(s) <= URLMaxLen && s[0] == '/' && !strings.HasPrefix(s, "//") &&
		printableASCII(s) && !strings.ContainsRune(s, '\\')
}

// RoomPeerJoined announces a new member (S to all except the joiner, push).
type RoomPeerJoined struct {
	Peer PeerInfo `json:"peer"`
}

// Validate checks the PeerInfo.
func (p *RoomPeerJoined) Validate(v *Validator) error { return p.Peer.Validate(v.At("peer")) }

// LeaveReason is why a peer left a room.
type LeaveReason string

// Leave reasons. "moved" is a breakout migration; the destination is never revealed.
const (
	LeaveLeft       LeaveReason = "left"
	LeaveTimeout    LeaveReason = "timeout"
	LeaveKicked     LeaveReason = "kicked"
	LeaveBanned     LeaveReason = "banned"
	LeaveEjected    LeaveReason = "ejected"
	LeaveMoved      LeaveReason = "moved"
	LeaveTimeLimit  LeaveReason = "time_limit"
	LeaveSuperseded LeaveReason = "superseded"
	LeaveRoomClosed LeaveReason = "room_closed"
)

// Valid reports whether r is a known leave reason.
func (r LeaveReason) Valid() bool {
	switch r {
	case LeaveLeft, LeaveTimeout, LeaveKicked, LeaveBanned, LeaveEjected, LeaveMoved, LeaveTimeLimit, LeaveSuperseded, LeaveRoomClosed:
		return true
	}
	return false
}

// RoomPeerLeft announces that a member left (S to all, push).
type RoomPeerLeft struct {
	PeerID string      `json:"peerId"`
	Reason LeaveReason `json:"reason"`
}

// Validate checks the UUIDv7 and the reason.
func (p *RoomPeerLeft) Validate(v *Validator) error {
	if err := v.UUIDv7("peerId", p.PeerID); err != nil {
		return err
	}
	if !p.Reason.Valid() {
		return v.Fail("reason", "value not allowed")
	}
	return nil
}

// RoomPeerUpdated carries only the changed fields of a peer (S to all including the subject, push).
type RoomPeerUpdated struct {
	PeerID  string      `json:"peerId"`
	Changes PeerChanges `json:"changes"`
}

// Validate checks the UUIDv7 and the changes.
func (p *RoomPeerUpdated) Validate(v *Validator) error {
	if err := v.UUIDv7("peerId", p.PeerID); err != nil {
		return err
	}
	return p.Changes.Validate(v.At("changes"))
}

// CheckInvariants requires at least one change, with a non-empty media patch if media is present.
func (p *RoomPeerUpdated) CheckInvariants(v *Validator) error {
	return p.Changes.CheckInvariants(v.At("changes"))
}

// RoomUpdated carries the changed room flags (S to all including the sender, push).
type RoomUpdated struct {
	Locked       *bool   `json:"locked,omitempty"`
	JoinLocked   *bool   `json:"joinLocked,omitempty"`
	LobbyEnabled *bool   `json:"lobbyEnabled,omitempty"`
	HostID       *string `json:"hostId,omitempty"`
	By           string  `json:"by,omitempty"` // actor peerId (absent for server-initiated changes)
	ByName       string  `json:"byName,omitempty"`
}

// CheckInvariants requires at least one changed flag: the push carries only changes.
func (u *RoomUpdated) CheckInvariants(v *Validator) error {
	if u.Locked == nil && u.JoinLocked == nil && u.LobbyEnabled == nil && u.HostID == nil {
		return v.Fail("", "at least one change is required")
	}
	return nil
}

// Validate checks a UUIDv7 host id and actor id when present, and a display name of
// 1..64 code points for the actor.
func (u *RoomUpdated) Validate(v *Validator) error {
	if u.HostID != nil {
		if err := v.UUIDv7("hostId", *u.HostID); err != nil {
			return err
		}
	}
	if err := validateOptUUIDv7(v, "by", u.By); err != nil {
		return err
	}
	if u.ByName != "" {
		var err error
		if u.ByName, err = v.DisplayName("byName", u.ByName); err != nil {
			return err
		}
	}
	return nil
}

// RoomLeaveReason is the optional reason of room.leave.
type RoomLeaveReason string

// Reasons of room.leave. The empty value means unspecified.
const (
	RoomLeaveUser     RoomLeaveReason = "user"
	RoomLeaveBreakout RoomLeaveReason = "breakout"
	RoomLeaveNavigate RoomLeaveReason = "navigate"
)

// RoomLeave leaves the room or the lobby wait (C to S, req, auth member or lobby).
type RoomLeave struct {
	Reason RoomLeaveReason `json:"reason,omitempty"` // "user" | "breakout" | "navigate"
}

// Validate accepts an absent reason or one of the three known values.
func (l *RoomLeave) Validate(v *Validator) error {
	if l.Reason == "" {
		return nil
	}
	return v.OneOf("reason", string(l.Reason), string(RoomLeaveUser), string(RoomLeaveBreakout), string(RoomLeaveNavigate))
}

// RoomLock sets the room password (C to S, req, auth presenter).
type RoomLock struct {
	Password string `json:"password"` // 1..128 bytes; bcrypt cost 10 in the worker pool; never echoed
}

// Validate requires 1..128 bytes. The password is not normalised: it is used verbatim.
func (l *RoomLock) Validate(v *Validator) error {
	if l.Password == "" {
		return v.Fail("password", "password required")
	}
	return validateMaxBytes(v, "password", l.Password, PasswordMaxBytes)
}

// RoomUnlock clears the room password (C to S, req, auth presenter).
type RoomUnlock struct{}

// Validate accepts the empty payload.
func (*RoomUnlock) Validate(*Validator) error { return nil }

// RoomJoinLockSet turns the join lock on or off (C to S, req, auth presenter).
type RoomJoinLockSet struct {
	Enabled bool `json:"enabled"`
}

// Validate accepts any value.
func (*RoomJoinLockSet) Validate(*Validator) error { return nil }

// RoomPasswordCheck probes the password of a room before joining (C to S, req, auth session).
type RoomPasswordCheck struct {
	Password string `json:"password"` // up to 128 bytes (empty is a valid probe)
}

// Validate bounds the password at 128 bytes.
func (c *RoomPasswordCheck) Validate(v *Validator) error {
	return validateMaxBytes(v, "password", c.Password, PasswordMaxBytes)
}

// RoomPasswordCheckResult is ack.result of room.password.check (S to C).
type RoomPasswordCheckResult struct {
	Locked bool `json:"locked"` // false for unknown rooms (no existence oracle)
	OK     bool `json:"ok"`
}

// Validate accepts any combination: 02 section 5.3.4 does not say what ok means
// for an unlocked or unknown room, so the hub decides (see the report notes).
func (*RoomPasswordCheckResult) Validate(*Validator) error { return nil }

// TimeLimitEnded is the payload of room.timelimit.ended (S to all and the breakout family, push).
type TimeLimitEnded struct {
	GraceMs      int64 `json:"graceMs"`      // 15000
	DisconnectAt int64 `json:"disconnectAt"` // unix ms
}

// Validate requires a non-negative grace and disconnect time.
func (e *TimeLimitEnded) Validate(v *Validator) error {
	if err := v.Int("graceMs", e.GraceMs, 0, maxSafeInteger); err != nil {
		return err
	}
	return v.Int("disconnectAt", e.DisconnectAt, 0, maxSafeInteger)
}

// CheckInvariants requires a grace of at most one hour and a positive disconnect time.
func (e *TimeLimitEnded) CheckInvariants(v *Validator) error {
	if err := v.Int("graceMs", e.GraceMs, 0, 3_600_000); err != nil {
		return err
	}
	return v.Int("disconnectAt", e.DisconnectAt, 1, maxSafeInteger)
}
