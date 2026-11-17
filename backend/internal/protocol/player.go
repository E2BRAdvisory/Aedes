package protocol

// Shared video player payloads (02 section 5.13).

// PlayerOpen starts the shared player (C to C; optional targetPeerId).
type PlayerOpen struct {
	URL string `json:"url"`
}

// Validate checks the URL with IsSafeMediaURL (http or https, up to 2048 bytes,
// no credentials, not localhost, no private/loopback/link-local/reserved IP
// literal). No DNS resolution happens and the server never fetches the URL.
// Failure has code player.invalid_url.
func (p *PlayerOpen) Validate(v *Validator) error {
	return WithCode(v.MediaURL("url", p.URL), CodePlayerInvalidURL)
}

// PlayerClose clears the shared player (C to C, "{}"; optional targetPeerId).
type PlayerClose struct{}

// Validate accepts any object: the request carries no fields.
func (PlayerClose) Validate(*Validator) error { return nil }

// PlayerState is the room player state (S to C).
type PlayerState struct {
	URL      string `json:"url"`
	OpenedBy string `json:"openedBy"`
	OpenedAt int64  `json:"openedAt"`
}

// Validate checks what 02 section 5.13 writes down for the stored state: the URL
// obeys the rules of PlayerOpen (IsSafeMediaURL) and the opener is a peerId.
func (p *PlayerState) Validate(v *Validator) error {
	if err := v.MediaURL("url", p.URL); err != nil {
		return err
	}
	return v.UUIDv7("openedBy", p.OpenedBy)
}

// CheckInvariants adds the derived rule that the open time is a non-negative integer.
func (p *PlayerState) CheckInvariants(v *Validator) error {
	return v.Int("openedAt", p.OpenedAt, 0, maxSafeInteger)
}
