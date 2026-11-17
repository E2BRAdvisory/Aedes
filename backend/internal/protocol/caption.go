package protocol

// Payloads of the caption.* namespace (02 section 5.9). Caption text normally
// flows peer to peer as DataChannel "speech" messages; the server coordinates
// "captions for everyone" and relays the speech fallback.

// Limits of the caption payloads.
const (
	// SpeechTextMaxLen is the length of a recognised utterance, in code points:
	// SpeechBody.Text (relay, 02 section 5.9) and DCSpeech.Text (DataChannel,
	// 02 section 7.2.1), both 1..1000.
	SpeechTextMaxLen = 1000
	// CaptionRelayBodyMaxBytes bounds CaptionRelay.Body as transmitted.
	CaptionRelayBodyMaxBytes = 8 << 10
)

// CaptionEngine is the speech recognition engine.
type CaptionEngine string

// Caption engines.
const (
	CaptionEngineWebSpeech CaptionEngine = "webspeech"
	CaptionEngineWhisper   CaptionEngine = "whisper"
)

// Valid reports whether e is a known caption engine.
func (e CaptionEngine) Valid() bool { return e == CaptionEngineWebSpeech || e == CaptionEngineWhisper }

// CaptionRequestStart asks every member to caption in a language (C to S, req,
// auth presenter; pushed S to all as a consent prompt).
type CaptionRequestStart struct {
	Language string        `json:"language"` // BCP-47, up to 35
	Engine   CaptionEngine `json:"engine"`   // "webspeech" | "whisper"
}

// Validate checks the language tag shape and the engine. Whether the language
// is one of the 36 Web Speech entries (or whether whisper is enabled) depends on
// configuration and is checked by the hub.
func (r *CaptionRequestStart) Validate(v *Validator) error {
	if err := validateTag(v, "language", r.Language, false); err != nil {
		return err
	}
	if !r.Engine.Valid() {
		return v.Fail("engine", "value not allowed")
	}
	return nil
}

// CaptionStop clears the room caption state (C to S, req, auth presenter).
type CaptionStop struct{}

// Validate accepts the empty payload.
func (*CaptionStop) Validate(*Validator) error { return nil }

// CaptionConsent answers a caption request (C to C, evt, auth member; targetPeerId = requester).
type CaptionConsent struct {
	Accepted bool `json:"accepted"`
}

// Validate accepts any value.
func (*CaptionConsent) Validate(*Validator) error { return nil }

// speechBodyKeys are the members a plaintext SpeechBody must carry: every member
// of 02 section 5.9 that is not marked optional there.
var speechBodyKeys = []string{"text", "final", "at"}

// SpeechBody is one recognised utterance. It travels sealed when #clavis is active.
type SpeechBody struct {
	Text  string `json:"text"` // 1..1000 code points
	Final bool   `json:"final"`
	Lang  string `json:"lang,omitempty"` // BCP-47
	At    int64  `json:"at"`             // unix ms (sender clock)
}

// Validate checks a plaintext body: text of 1..1000 code points (NFC, multi-line
// allowed, controls stripped), an optional language tag, and a non-negative time.
// When the body is sealed the server checks only the wrapper (see
// CaptionRelay.Validate) and receivers apply this method after decrypting.
func (b *SpeechBody) Validate(v *Validator) error {
	var err error
	if b.Text, err = v.Text("text", b.Text, TextOpts{Min: 1, Max: SpeechTextMaxLen, Multiline: true}); err != nil {
		return err
	}
	if err := validateTag(v, "lang", b.Lang, true); err != nil {
		return err
	}
	return v.Int("at", b.At, 0, maxSafeInteger)
}

// CaptionRelay is the speech fallback when DataChannels are down (C to C, evt, auth member; broadcast).
type CaptionRelay struct {
	// Body is a SpeechBody or, with #clavis, a Sealed wrapper of one; at most 8 KiB as
	// transmitted. In plaintext the hub validates every SpeechBody rule (text length and
	// normalisation, language tag, time) and relays the re-encoded struct. Sealed, it
	// validates only the envelope of the wrapper (algorithm, 12-byte IV, ciphertext
	// shape and size, kid) and relays it verbatim; the content rules are then applied
	// by receivers after decrypting.
	Body Sealable `json:"body" tstype:"Sealable<SpeechBody>"`
}

// Validate checks the body as a Sealable field of at most 8 KiB (protocol.too_large
// above that). Plaintext: decoded as SpeechBody, validated, and replaced by its
// canonical re-encoding. Sealed (#clavis): only the wrapper shape is checked and the
// raw value is relayed verbatim.
func (c *CaptionRelay) Validate(v *Validator) error {
	return sealableBody(v, "body", &c.Body, CaptionRelayBodyMaxBytes, speechBodyKeys, (*SpeechBody).Validate)
}

// CaptionState is the room caption state (S to C, in room.joined.captions).
type CaptionState struct {
	Active      bool          `json:"active"`
	Language    string        `json:"language"`
	Engine      CaptionEngine `json:"engine"`
	RequestedBy string        `json:"requestedBy"`
}

// Validate checks every value that is present: a language tag, a known engine, a
// UUIDv7 requester. Empty values are accepted here (see CheckInvariants).
func (s *CaptionState) Validate(v *Validator) error {
	if err := validateTag(v, "language", s.Language, true); err != nil {
		return err
	}
	if s.Engine != "" && !s.Engine.Valid() {
		return v.Fail("engine", "value not allowed")
	}
	return validateOptUUIDv7(v, "requestedBy", s.RequestedBy)
}

// CheckInvariants requires language, engine and requester while the captions are active.
func (s *CaptionState) CheckInvariants(v *Validator) error {
	if !s.Active {
		return nil
	}
	if s.Language == "" {
		return v.Fail("language", "language required while active")
	}
	if s.Engine == "" {
		return v.Fail("engine", "engine required while active")
	}
	if s.RequestedBy == "" {
		return v.Fail("requestedBy", "requester required while active")
	}
	return nil
}
