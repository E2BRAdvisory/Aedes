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
