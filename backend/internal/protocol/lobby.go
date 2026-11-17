package protocol

// Payloads of the lobby.* namespace (02 section 5.4). Lobby entries never carry
// clientUuid or identity details.

// LobbyEntry is one session waiting in the lobby (S to presenters).
type LobbyEntry struct {
	PeerID        string `json:"peerId"`
	DisplayName   string `json:"displayName"`
	Avatar        string `json:"avatar,omitempty"`
	WaitingSince  int64  `json:"waitingSince"`
	Authenticated bool   `json:"authenticated"`
}

// Validate checks the UUIDv7 id, the display name (1..64), the avatar and a positive wait start.
func (e *LobbyEntry) Validate(v *Validator) error {
	if err := v.UUIDv7("peerId", e.PeerID); err != nil {
		return err
	}
	var err error
	if e.DisplayName, err = v.DisplayName("displayName", e.DisplayName); err != nil {
		return err
	}
	if err := v.Avatar("avatar", e.Avatar); err != nil {
		return err
	}
	return v.Int("waitingSince", e.WaitingSince, 1, maxSafeInteger)
}

// LobbyWaiting is the typed response to room.join of a session that must wait (S to C).
type LobbyWaiting struct {
	Position int   `json:"position"` // 1-based
	Since    int64 `json:"since"`
}

// Validate requires a 1-based position and a positive start time.
func (w *LobbyWaiting) Validate(v *Validator) error {
	if err := v.Int("position", int64(w.Position), 1, 1<<31-1); err != nil {
		return err
	}
	return v.Int("since", w.Since, 1, maxSafeInteger)
}

// LobbyAdmitted tells a waiting session it was admitted (S to C push, followed by room.joined).
type LobbyAdmitted struct {
	By string `json:"by,omitempty"`
}

// Validate checks the optional UUIDv7 of the admitting presenter.
func (a *LobbyAdmitted) Validate(v *Validator) error { return validateOptUUIDv7(v, "by", a.By) }

// LobbyRejectReason is why a lobby wait ended without admission.
type LobbyRejectReason string

// Lobby rejection reasons.
const (
	LobbyRejectedByPresenter LobbyRejectReason = "rejected"
	LobbyRejectedTimeout     LobbyRejectReason = "timeout"
	LobbyRejectedRoomClosed  LobbyRejectReason = "room_closed"
)

// Valid reports whether r is a known lobby rejection reason.
func (r LobbyRejectReason) Valid() bool {
	return r == LobbyRejectedByPresenter || r == LobbyRejectedTimeout || r == LobbyRejectedRoomClosed
}

// LobbyRejected tells a waiting session it will not be admitted (S to C push).
type LobbyRejected struct {
	Reason LobbyRejectReason `json:"reason"` // "rejected" | "timeout" | "room_closed"
	By     string            `json:"by,omitempty"`
}

// Validate checks the reason and the optional UUIDv7 of the rejecting presenter.
func (r *LobbyRejected) Validate(v *Validator) error {
	if !r.Reason.Valid() {
		return v.Fail("reason", "value not allowed")
	}
	return validateOptUUIDv7(v, "by", r.By)
}

// LobbyList is the current lobby (S to presenters, push on every change).
type LobbyList struct {
	Entries []LobbyEntry `json:"entries"`
}

// Validate requires the entries array and validates each entry.
func (l *LobbyList) Validate(v *Validator) error {
	if err := validateRequiredList(v, "entries", l.Entries == nil); err != nil {
		return err
	}
	for i := range l.Entries {
		if err := l.Entries[i].Validate(v.At("entries").AtIndex(i)); err != nil {
			return err
		}
	}
	return nil
}

// LobbyAccept admits the waiting session named by the envelope targetPeerId (C to S, req, auth presenter).
type LobbyAccept struct{}

// Validate accepts the empty payload; the target is an envelope field.
func (*LobbyAccept) Validate(*Validator) error { return nil }

// LobbyReject rejects the waiting session named by the envelope targetPeerId (C to S, req, auth presenter).
type LobbyReject struct{}

// Validate accepts the empty payload; the target is an envelope field.
func (*LobbyReject) Validate(*Validator) error { return nil }

// LobbyAcceptAll admits everyone waiting (C to S, req, auth presenter).
type LobbyAcceptAll struct{}

// Validate accepts the empty payload.
func (*LobbyAcceptAll) Validate(*Validator) error { return nil }

// LobbyRejectAll rejects everyone waiting (C to S, req, auth presenter).
type LobbyRejectAll struct{}

// Validate accepts the empty payload.
func (*LobbyRejectAll) Validate(*Validator) error { return nil }

// LobbySet turns the lobby on or off (C to S, req, auth presenter).
type LobbySet struct {
	Enabled bool `json:"enabled"`
}

// Validate accepts any value.
func (*LobbySet) Validate(*Validator) error { return nil }
