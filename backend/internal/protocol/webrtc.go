package protocol

import "strings"

// Payloads of the webrtc.* namespace (02 section 5.7). All four are C to C
// relays: targetPeerId is required, sender and target must be members of the same
// room and differ. The server never parses or rewrites SDP: validation is
// structural only (lengths, the "v=0" prefix, the role enum, the map size). Logs
// must never contain SDP or candidates, only type, sizes and gen.

// Limits of the webrtc payloads.
const (
	SDPMaxBytes           = 60000 // SDP, in bytes
	TransceiversMax       = 16    // entries of the mid to role map
	MidMaxLen             = 32    // length of a mid, in bytes: a key of the transceivers map and ICE sdpMid
	ICECandidateMaxLen    = 1024  // candidate string, in bytes
	ICEUsernameFragMaxLen = 256   // usernameFragment, in bytes
)

const (
	sdpRequiredPrefix    = "v=0"
	transceiverRolesNote = "mic, cam, screen or screen-audio"
)

// TransceiverRole is the role bound to a transceiver mid (02 section 8.6).
type TransceiverRole string

// Transceiver roles.
const (
	TransceiverMic         TransceiverRole = "mic"
	TransceiverCam         TransceiverRole = "cam"
	TransceiverScreen      TransceiverRole = "screen"
	TransceiverScreenAudio TransceiverRole = "screen-audio"
)

// Valid reports whether r is a known transceiver role.
func (r TransceiverRole) Valid() bool {
	return r == TransceiverMic || r == TransceiverCam || r == TransceiverScreen || r == TransceiverScreenAudio
}

// validateSDP checks the size and the structure of an SDP: at most 60000 bytes
// (protocol.too_large above), starting with "v=0", and free of control characters
// other than CR, LF and TAB. The content is never parsed.
func validateSDP(v *Validator, name, sdp string) error {
	if len(sdp) > SDPMaxBytes {
		return NewError(CodeProtocolTooLarge, v.pointer(name), "sdp too large")
	}
	if !strings.HasPrefix(sdp, sdpRequiredPrefix) {
		return v.Fail(name, "sdp must start with v=0")
	}
	for i := 0; i < len(sdp); i++ {
		if c := sdp[i]; (c < 0x20 && c != '\r' && c != '\n' && c != '\t') || c == 0x7F {
			return v.Fail(name, "sdp contains control characters")
		}
	}
	return nil
}

// validateTransceivers checks the mid to role map: at most 16 entries, every mid
// 1..32 printable ASCII bytes, every role known.
func validateTransceivers(v *Validator, name string, m map[string]TransceiverRole) error {
	if err := v.Count(name, len(m), 0, TransceiversMax); err != nil {
		return err
	}
	for mid, role := range m {
		if mid == "" || len(mid) > MidMaxLen || !printableASCII(mid) {
			// The pointer names the map, not the key: the key is untrusted and unbounded.
			return v.Fail(name, "invalid mid")
		}
		if !role.Valid() {
			return v.At(name).Fail(mid, "role must be "+transceiverRolesNote)
		}
	}
	return nil
}

// WebRTCOffer relays an SDP offer to targetPeerId (C to C, evt, auth member).
type WebRTCOffer struct {
	Gen          uint32                     `json:"gen"`          // PC generation (02 section 8.5), at least 1
	SDP          string                     `json:"sdp"`          // up to 60000 bytes, must start with "v=0"
	Transceivers map[string]TransceiverRole `json:"transceivers"` // mid to role for the pre-created transceivers; up to 16 entries, mid up to 32 chars
	ICERestart   bool                       `json:"iceRestart,omitempty"`
	FPAuth       string                     `json:"fpAuth,omitempty"` // b64url of 32 bytes (HMAC-SHA256, 02 section 2.6)
}

// Validate requires gen >= 1, an SDP of up to 60000 bytes starting with "v=0", the
// transceivers map (present, up to 16 entries) and, when given, a canonical
// base64url 32-byte fpAuth. The SDP is plaintext: it is never sealed (fpAuth
// authenticates the DTLS fingerprints instead); the fpAuth value is opaque to the
// server and verified only by the receiving client.
func (o *WebRTCOffer) Validate(v *Validator) error {
	if o.Gen < 1 {
		return v.Fail("gen", "gen must be at least 1")
	}
	if err := validateSDP(v, "sdp", o.SDP); err != nil {
		return err
	}
	if o.Transceivers == nil {
		return v.Fail("transceivers", "transceivers required")
	}
	if err := validateTransceivers(v, "transceivers", o.Transceivers); err != nil {
		return err
	}
	return validateB64URL32(v, "fpAuth", o.FPAuth)
}

// WebRTCAnswer relays an SDP answer to targetPeerId (C to C, evt, auth member).
type WebRTCAnswer struct {
	Gen          uint32                     `json:"gen"`
	SDP          string                     `json:"sdp"`
	Transceivers map[string]TransceiverRole `json:"transceivers,omitempty"` // answerer's sending roles (normally identical)
	FPAuth       string                     `json:"fpAuth,omitempty"`
}

// Validate applies the rules of WebRTCOffer; the transceivers map is optional here.
func (a *WebRTCAnswer) Validate(v *Validator) error {
	if a.Gen < 1 {
		return v.Fail("gen", "gen must be at least 1")
	}
	if err := validateSDP(v, "sdp", a.SDP); err != nil {
		return err
	}
	if err := validateTransceivers(v, "transceivers", a.Transceivers); err != nil {
		return err
	}
	return validateB64URL32(v, "fpAuth", a.FPAuth)
}

// WebRTCIce relays an ICE candidate to targetPeerId (C to C, evt, auth member).
type WebRTCIce struct {
	Gen              uint32  `json:"gen"`
	Candidate        string  `json:"candidate"`        // up to 1024; "" = end-of-candidates
	SDPMid           *string `json:"sdpMid,omitempty"` // up to 32
	SDPMLineIndex    *uint16 `json:"sdpMLineIndex,omitempty"`
	UsernameFragment string  `json:"usernameFragment,omitempty"` // up to 256
}

// Validate requires gen >= 1 and bounds the strings in bytes: candidate 1024
// (empty marks the end of candidates), sdpMid 32, usernameFragment 256, none with
// control characters. The candidate grammar is not checked: the receiving browser
// parses it and rejects a malformed one.
func (c *WebRTCIce) Validate(v *Validator) error {
	if c.Gen < 1 {
		return v.Fail("gen", "gen must be at least 1")
	}
	for _, f := range []struct {
		name string
		s    string
		max  int
	}{{"candidate", c.Candidate, ICECandidateMaxLen}, {"usernameFragment", c.UsernameFragment, ICEUsernameFragMaxLen}} {
		if err := validateMaxBytes(v, f.name, f.s, f.max); err != nil {
			return err
		}
		if hasControl(f.s) {
			return v.Fail(f.name, "contains control characters")
		}
	}
	if c.SDPMid != nil {
		if err := validateMaxBytes(v, "sdpMid", *c.SDPMid, MidMaxLen); err != nil {
			return err
		}
		if hasControl(*c.SDPMid) {
			return v.Fail("sdpMid", "contains control characters")
		}
	}
	return nil
}

// RestartReason is why a peer asks for a restart of the pair (02 section 8.5).
type RestartReason string

// Restart reasons.
const (
	RestartICEFailed  RestartReason = "ice_failed"
	RestartRebuild    RestartReason = "rebuild"
	RestartResync     RestartReason = "resync"
	RestartNoOffer    RestartReason = "no_offer"
	RestartFPMismatch RestartReason = "fp_mismatch"
)

// Valid reports whether r is a known restart reason.
func (r RestartReason) Valid() bool {
	switch r {
	case RestartICEFailed, RestartRebuild, RestartResync, RestartNoOffer, RestartFPMismatch:
		return true
	}
	return false
}

// WebRTCRestart asks the target to restart or rebuild the pair (C to C, evt, auth member).
//
// Gen depends on Reason (02 section 8.5): ice_failed carries the current
// generation, no_offer and rebuild current+1, resync max(local, known)+1,
// fp_mismatch the generation being aborted. The server does not know the
// generations of the pair, so it validates only that gen >= 1 and the reason.
type WebRTCRestart struct {
	Gen    uint32        `json:"gen"`
	Reason RestartReason `json:"reason"`
}

// Validate requires gen >= 1 and a known reason.
func (r *WebRTCRestart) Validate(v *Validator) error {
	if r.Gen < 1 {
		return v.Fail("gen", "gen must be at least 1")
	}
	if !r.Reason.Valid() {
		return v.Fail("reason", "value not allowed")
	}
	return nil
}
