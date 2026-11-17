package protocol

// Payloads of the moderation.* namespace (02 section 5.6). Every request is
// presenter-level (moderation.role.set: host only) and the hub checks the role of
// the sender, never a role in the payload. The target is the envelope
// targetPeerId; for mute, hide, stop_screen and noise_suppression an absent target
// means every member except the sender.

// Limits of the moderation payloads, in code points.
const (
	ModerationReasonMaxLen = 200 // kick, ban, eject_all reason; session.kicked reason
	RecordingTextMaxLen    = 300 // ModerationRecordingNotice.Text
)

// ModerationMute asks the target to mute its microphone (C to S, req, delivered S to target).
type ModerationMute struct{}

// Validate accepts the empty payload.
func (*ModerationMute) Validate(*Validator) error { return nil }

// ModerationHide asks the target to turn its camera off (C to S, req, delivered S to target).
type ModerationHide struct{}

// Validate accepts the empty payload.
func (*ModerationHide) Validate(*Validator) error { return nil }

// ModerationStopScreen asks the target to stop screen sharing (C to S, req, delivered S to target).
type ModerationStopScreen struct{}

// Validate accepts the empty payload.
func (*ModerationStopScreen) Validate(*Validator) error { return nil }

// ModerationNoiseSuppression asks the target to toggle noise suppression (C to S, req, delivered S to target).
type ModerationNoiseSuppression struct {
	Enabled bool `json:"enabled"`
}

// Validate accepts any value.
func (*ModerationNoiseSuppression) Validate(*Validator) error { return nil }

// validateModerationReason normalises an optional single-line reason of up to 200 code points.
func validateModerationReason(v *Validator, reason *string) error {
	r, err := v.Text("reason", *reason, TextOpts{Max: ModerationReasonMaxLen})
	if err != nil {
		return err
	}
	*reason = r
	return nil
}

// ModerationKick removes the target at once (C to S, req).
type ModerationKick struct {
	Reason string `json:"reason,omitempty"` // up to 200 code points
}

// Validate normalises the optional reason (single line, up to 200 code points).
func (k *ModerationKick) Validate(v *Validator) error { return validateModerationReason(v, &k.Reason) }

// ModerationBan removes the target and bans its clientUuid and identity (C to S, req).
type ModerationBan struct {
	Reason string `json:"reason,omitempty"` // up to 200 code points
}

// Validate normalises the optional reason (single line, up to 200 code points).
func (b *ModerationBan) Validate(v *Validator) error { return validateModerationReason(v, &b.Reason) }

// ModerationEjectAll removes every member except the sender (C to S, req).
type ModerationEjectAll struct {
	Reason string `json:"reason,omitempty"` // up to 200 code points
}

// Validate normalises the optional reason (single line, up to 200 code points).
func (e *ModerationEjectAll) Validate(v *Validator) error {
	return validateModerationReason(v, &e.Reason)
}

// ModerationRecordingNotice shows or hides the "this meeting is recorded" banner
// (C to S, req; pushed S to all including the sender and stored in the room state).
type ModerationRecordingNotice struct {
	Active bool   `json:"active"`
	Text   string `json:"text,omitempty"` // up to 300 code points
}

// RecordingNotice is the stored form of ModerationRecordingNotice (room.joined.recordingNotice).
type RecordingNotice = ModerationRecordingNotice

// Validate normalises the optional text (single line, up to 300 code points).
func (n *ModerationRecordingNotice) Validate(v *Validator) error {
	t, err := v.Text("text", n.Text, TextOpts{Max: RecordingTextMaxLen})
	if err != nil {
		return err
	}
	n.Text = t
	return nil
}

// ModerationRoleSet changes a member's role (C to S, req, auth host).
type ModerationRoleSet struct {
	Role Role `json:"role"` // "presenter" | "guest" | "host"
}

// Validate accepts the three roles; the hub enforces that only the host may send it.
func (r *ModerationRoleSet) Validate(v *Validator) error {
	if !r.Role.Valid() {
		return v.Fail("role", "value not allowed")
	}
	return nil
}

// ModerationResult is ack.result of the moderation requests (S to C).
type ModerationResult struct {
	Affected []string `json:"affected"`         // peerIds
	Banned   bool     `json:"banned,omitempty"` // moderation.ban
}

// Validate requires the affected array of UUIDv7 peer ids.
func (r *ModerationResult) Validate(v *Validator) error {
	if err := validateRequiredList(v, "affected", r.Affected == nil); err != nil {
		return err
	}
	for i, id := range r.Affected {
		if err := v.At("affected").AtIndex(i).UUIDv7("", id); err != nil {
			return err
		}
	}
	return nil
}
