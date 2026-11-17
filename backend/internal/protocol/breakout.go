package protocol

// Breakout room payloads (02 section 5.16, R9). Managers address rooms by
// 0-based index; -1 is the main room.

// Breakout limits.
const (
	BreakoutMaxRooms = 20
	// BreakoutRoomNameMaxLen is the maximum length of a room name, in code points.
	BreakoutRoomNameMaxLen = 40
	// BreakoutMaxDurationMin is the maximum session duration in minutes (0 = no limit).
	BreakoutMaxDurationMin = 240
	// BreakoutMessageMaxLen is the maximum length of a broadcast message, in code points.
	BreakoutMessageMaxLen = 300
	// BreakoutMaxAssignments bounds BreakoutOpen.Assignments: the upper bound of
	// room.max_participants (config validation).
	BreakoutMaxAssignments = 64
	// BreakoutMainRoomIndex addresses the main room.
	BreakoutMainRoomIndex = -1
)

// BreakoutStateReason is why a breakout state push was sent.
type BreakoutStateReason string

// Breakout state push reasons.
const (
	BreakoutReasonOpened  BreakoutStateReason = "opened"
	BreakoutReasonClosed  BreakoutStateReason = "closed"
	BreakoutReasonTimeout BreakoutStateReason = "timeout"
	BreakoutReasonIdle    BreakoutStateReason = "idle"
)

// BreakoutMoveReason is why a peer is ordered to change room.
type BreakoutMoveReason string

// Breakout move reasons.
const (
	BreakoutMoveHost    BreakoutMoveReason = "host"    // moved by a presenter
	BreakoutMoveSelf    BreakoutMoveReason = "self"    // join or return
	BreakoutMoveClosed  BreakoutMoveReason = "closed"  // session closed
	BreakoutMoveTimeout BreakoutMoveReason = "timeout" // duration elapsed
	BreakoutMoveIdle    BreakoutMoveReason = "idle"    // session rooms empty for 60 s
)

// BreakoutMember is a member of a room as shown to managers (S to C).
type BreakoutMember struct {
	PeerID      string `json:"peerId"`
	DisplayName string `json:"displayName"` // up to 60, plain text
	Presenter   bool   `json:"presenter"`
}

// BreakoutHelp is a pending help request (S to C).
type BreakoutHelp struct {
	PeerName string `json:"peerName"`
	At       int64  `json:"at"`
}

// BreakoutRoomView is a session room as shown to managers (S to C).
type BreakoutRoomView struct {
	Index   int              `json:"index"`
	Name    string           `json:"name"`
	Members []BreakoutMember `json:"members"`
	Help    *BreakoutHelp    `json:"help,omitempty"`
}

// BreakoutRoomRef names a session room without exposing its room id (S to C).
type BreakoutRoomRef struct {
	Index int    `json:"index"`
	Name  string `json:"name"`
}

// BreakoutState is the breakout state as one recipient sees it (S to C).
type BreakoutState struct {
	Active        bool               `json:"active"`
	IsManager     bool               `json:"isManager"`
	Now           int64              `json:"now"` // server unix ms (clock offset aid)
	IsMain        bool               `json:"isMain"`
	Room          *BreakoutRoomRef   `json:"room,omitempty"` // the recipient's sub-room
	EndsAt        int64              `json:"endsAt"`         // 0 = no limit
	AllowReturn   bool               `json:"allowReturn"`
	HelpRequested bool               `json:"helpRequested"`
	MainMembers   []BreakoutMember   `json:"mainMembers,omitempty"` // managers only
	Rooms         []BreakoutRoomView `json:"rooms,omitempty"`       // managers only
}

// BreakoutStatePush is the breakout.state push (S to C).
type BreakoutStatePush struct {
	State  BreakoutState       `json:"state"`
	Reason BreakoutStateReason `json:"reason,omitempty"`
}

// BreakoutStateRequest is the breakout.state request (C to S, "{}"); the result is a BreakoutState.
type BreakoutStateRequest struct{}

// Validate accepts any object: the request carries no fields.
func (BreakoutStateRequest) Validate(*Validator) error { return nil }

// BreakoutOpen opens a breakout session (C to S, presenter in a main room).
type BreakoutOpen struct {
	Rooms       []string       `json:"rooms"`       // 1..20 names
	DurationMin int            `json:"durationMin"` // 0..240
	AllowReturn bool           `json:"allowReturn"`
	Assignments map[string]int `json:"assignments"` // peerId -> room index (0-based)
}

// Validate checks 1..20 room names (single-line, at most 40 code points, empty
// allowed: the server names them "Room <n>"; normalised in place), the duration,
// and at most BreakoutMaxAssignments assignments whose keys are peerIds and whose
// values are valid indices of Rooms. Whether the peers are members is for the hub
// (non-members are skipped).
func (b *BreakoutOpen) Validate(v *Validator) error {
	if err := v.Count("rooms", len(b.Rooms), 1, BreakoutMaxRooms); err != nil {
		return err
	}
	for i, name := range b.Rooms {
		var err error
		if b.Rooms[i], err = v.At("rooms").AtIndex(i).Text("", name, TextOpts{Max: BreakoutRoomNameMaxLen}); err != nil {
			return err
		}
	}
	if err := v.Int("durationMin", int64(b.DurationMin), 0, BreakoutMaxDurationMin); err != nil {
		return err
	}
	if err := v.Count("assignments", len(b.Assignments), 0, BreakoutMaxAssignments); err != nil {
		return err
	}
	for peerID, idx := range b.Assignments {
		if !IsUUIDv7(peerID) {
			return v.Fail("assignments", "assignment key must be a peerId")
		}
		if idx < 0 || idx >= len(b.Rooms) {
			return v.Fail("assignments", "room index out of range")
		}
	}
	return nil
}

// BreakoutOpenResult is the ack result of breakout.open (S to C).
type BreakoutOpenResult struct {
	SessionID string            `json:"sessionId"`
	Rooms     []BreakoutRoomRef `json:"rooms"`
	Skipped   []string          `json:"skipped,omitempty"`
}

// BreakoutClose closes the session (C to S, "{}").
type BreakoutClose struct{}

// Validate accepts any object: the request carries no fields.
func (BreakoutClose) Validate(*Validator) error { return nil }

// BreakoutMoveReq asks to move a peer (targetPeerId) to a room (C to S, presenter).
type BreakoutMoveReq struct {
	RoomIndex int `json:"roomIndex"` // -1 = main
}

// Validate checks that roomIndex is -1..19.
func (m *BreakoutMoveReq) Validate(v *Validator) error {
	return v.Int("roomIndex", int64(m.RoomIndex), BreakoutMainRoomIndex, BreakoutMaxRooms-1)
}

// BreakoutMoveOrder is the order to migrate to another room (S to C). It is
// addressed to the peer being moved; Ticket is that peer's join ticket.
type BreakoutMoveOrder struct {
	RoomID    string             `json:"roomId"`
	RoomName  string             `json:"roomName"`
	IsMain    bool               `json:"isMain"`
	Reason    BreakoutMoveReason `json:"reason"`
	Ticket    string             `json:"ticket"`
	ExpiresAt int64              `json:"expiresAt"`
}

// BreakoutJoin moves the sending presenter to a room (C to S).
type BreakoutJoin struct {
	RoomIndex int `json:"roomIndex"`
}

// Validate checks that roomIndex is -1..19 (-1 is the main room).
func (j *BreakoutJoin) Validate(v *Validator) error {
	return v.Int("roomIndex", int64(j.RoomIndex), BreakoutMainRoomIndex, BreakoutMaxRooms-1)
}

// BreakoutReturn returns the sender to the main room (C to S, "{}").
type BreakoutReturn struct{}

// Validate accepts any object: the request carries no fields.
func (BreakoutReturn) Validate(*Validator) error { return nil }

// BreakoutBroadcast sends a message to the members of one or all rooms (C to S, presenter).
type BreakoutBroadcast struct {
	Message   string `json:"message"`             // 1..300, multi-line
	RoomIndex *int   `json:"roomIndex,omitempty"` // nil = all rooms, including main
}

// Validate normalises the message (1..300 code points, multi-line; empty:
// breakout.message_required) and checks roomIndex -1..19 when present.
func (b *BreakoutBroadcast) Validate(v *Validator) error {
	msg, err := v.Text("message", b.Message, TextOpts{Max: BreakoutMessageMaxLen, Multiline: true})
	if err != nil {
		return err
	}
	if msg == "" {
		return NewError(CodeBreakoutMessageRequired, v.pointer("message"), "message is required")
	}
	b.Message = msg
	if b.RoomIndex != nil {
		return v.Int("roomIndex", int64(*b.RoomIndex), BreakoutMainRoomIndex, BreakoutMaxRooms-1)
	}
	return nil
}

// BreakoutHelpReq asks the presenters for help (C to S, "{}").
type BreakoutHelpReq struct{}

// Validate accepts any object: the request carries no fields.
func (BreakoutHelpReq) Validate(*Validator) error { return nil }

// BreakoutHelpNotice tells the managers that a peer asked for help (S to C).
type BreakoutHelpNotice struct {
	RoomIndex int    `json:"roomIndex"`
	RoomName  string `json:"roomName"`
	PeerName  string `json:"peerName"`
}

// BreakoutTicket is a rejoin ticket for the room the peer is in (S to C).
type BreakoutTicket struct {
	RoomID    string `json:"roomId"`
	Ticket    string `json:"ticket"`
	ExpiresAt int64  `json:"expiresAt"`
}

// BreakoutMessage is a presenter broadcast (S to C).
type BreakoutMessage struct {
	Message    string `json:"message"`
	FromName   string `json:"fromName"`
	FromPeerID string `json:"fromPeerId"`
}

// BreakoutWarning announces the end of the session (S to C).
type BreakoutWarning struct {
	EndsAt      int64 `json:"endsAt"`
	RemainingMs int64 `json:"remainingMs"`
}
