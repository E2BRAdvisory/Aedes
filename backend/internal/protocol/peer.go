package protocol

// Payloads of the peer.* namespace (02 section 5.5) and the peer-shaped values
// they produce: PeerInfo validation (the type itself lives in common.go),
// PeerMediaPatch and PeerChanges (02 section 5.3.3, grouped here because they
// describe a change of peer state).

// PeerMediaPatch is a partial PeerMedia: only the flags that are present are changed.
type PeerMediaPatch struct {
	HasAudio *bool `json:"hasAudio,omitempty"`
	HasVideo *bool `json:"hasVideo,omitempty"`
	Audio    *bool `json:"audio,omitempty"`
	Video    *bool `json:"video,omitempty"`
	Screen   *bool `json:"screen,omitempty"`
	Hand     *bool `json:"hand,omitempty"`
	Rec      *bool `json:"rec,omitempty"`
	Privacy  *bool `json:"privacy,omitempty"`
}

// Empty reports whether the patch carries no flag.
func (p *PeerMediaPatch) Empty() bool {
	return p.HasAudio == nil && p.HasVideo == nil && p.Audio == nil && p.Video == nil &&
		p.Screen == nil && p.Hand == nil && p.Rec == nil && p.Privacy == nil
}

// Validate requires at least one flag: an empty patch changes nothing (02 section 5.5: "at least 1 key").
func (p *PeerMediaPatch) Validate(v *Validator) error {
	if p.Empty() {
		return v.Fail("", "at least one media flag is required")
	}
	return nil
}

// PeerStatus reports the sender's own media state (C to S, evt, auth member). The
// hub pushes room.peer.updated{media} to everybody including the sender.
type PeerStatus struct {
	Media PeerMediaPatch `json:"media"`
}

// Validate requires at least one media flag. There is no identity in the payload:
// the subject is always the session's own peer.
func (s *PeerStatus) Validate(v *Validator) error { return s.Media.Validate(v.At("media")) }

// PeerRename changes the sender's display name and optionally avatar (C to S, req, auth member).
type PeerRename struct {
	DisplayName string  `json:"displayName"`      // 1..64 code points
	Avatar      *string `json:"avatar,omitempty"` // as RoomJoin.Avatar; "" clears
}

// Validate normalises the name (1..64 code points) and checks the avatar when
// present: an https URL, a webp/png/jpeg data URL, or "" to clear it. Whether the
// name may change (peer.name_locked) and whether it is unique (room.name_taken)
// are hub decisions.
func (r *PeerRename) Validate(v *Validator) error {
	var err error
	if r.DisplayName, err = v.DisplayName("displayName", r.DisplayName); err != nil {
		return err
	}
	if r.Avatar != nil {
		return v.Avatar("avatar", *r.Avatar)
	}
	return nil
}

// PeerChanges carries only the changed fields of a peer (S to C, in room.peer.updated).
type PeerChanges struct {
	DisplayName *string         `json:"displayName,omitempty"`
	Avatar      *string         `json:"avatar,omitempty"`
	Role        *Role           `json:"role,omitempty"`
	Media       *PeerMediaPatch `json:"media,omitempty"`
	Connection  *ConnState      `json:"connection,omitempty"`
}

// CheckInvariants requires at least one change ("only changed fields") and, when
// media is present, a non-empty patch.
func (c *PeerChanges) CheckInvariants(v *Validator) error {
	if c.DisplayName == nil && c.Avatar == nil && c.Role == nil && c.Media == nil && c.Connection == nil {
		return v.Fail("", "at least one change is required")
	}
	if c.Media != nil {
		return c.Media.Validate(v.At("media"))
	}
	return nil
}

// Validate checks each present field: a display name of 1..64 code points, an
// avatar ("" clears), a known role, a known connection state.
func (c *PeerChanges) Validate(v *Validator) error {
	if c.DisplayName != nil {
		name, err := v.DisplayName("displayName", *c.DisplayName)
		if err != nil {
			return err
		}
		*c.DisplayName = name
	}
	if c.Avatar != nil {
		if err := v.Avatar("avatar", *c.Avatar); err != nil {
			return err
		}
	}
	if c.Role != nil && !c.Role.Valid() {
		return v.Fail("role", "value not allowed")
	}
	if c.Connection != nil && !c.Connection.Valid() {
		return v.Fail("connection", "value not allowed")
	}
	return nil
}

// Validate checks a PeerInfo built by the server (S to C): UUIDv7 id, display name
// of 1..64 code points, avatar, known role, optional client description, a
// non-negative join time and a known connection state. The type has no field that can
// carry clientUuid, an IP address or a password (see TestNoSecretsInOutbound).
func (p *PeerInfo) Validate(v *Validator) error {
	if err := v.UUIDv7("peerId", p.PeerID); err != nil {
		return err
	}
	var err error
	if p.DisplayName, err = v.DisplayName("displayName", p.DisplayName); err != nil {
		return err
	}
	if err := v.Avatar("avatar", p.Avatar); err != nil {
		return err
	}
	if !p.Role.Valid() {
		return v.Fail("role", "value not allowed")
	}
	if p.Client != nil {
		if err := p.Client.Validate(v.At("client")); err != nil {
			return err
		}
	}
	if err := v.Int("joinedAt", p.JoinedAt, 0, maxSafeInteger); err != nil {
		return err
	}
	if !p.Connection.Valid() {
		return v.Fail("connection", "value not allowed")
	}
	return nil
}
