package protocol

import (
	"encoding/base64"
	"strings"
	"unicode/utf8"
)

// Payloads of the session.* namespace and of the handshake (02 sections 4.2, 4.6
// and 5.2). Direction is noted per type: C to S payloads are validated by the
// router before they reach a session, S to C payloads are built by the server and
// carry the same Validate method for tests and receivers.

// Protocol version spoken by this build (02 section 10).
const (
	ProtocolMajor = 1
	ProtocolMinor = 0
)

// Limits of the handshake strings, in code points (ClientMeta) or entries.
const (
	ClientMetaFieldMaxLen = 32 // ClientMeta.App, Version, OS, OSVersion, Browser, BrowserVersion
	CapabilitiesMax       = 32 // SessionHello.Capabilities entries
	CapabilityMaxLen      = 32 // length of one capability
	// ProtocolVersionMax bounds Major and Minor. It is a sanity bound, not a
	// support check: an unsupported but well-formed major is answered by the
	// session layer with protocol.version_unsupported, not by validation.
	ProtocolVersionMax = 1000
	// ServerMetaFieldMaxLen bounds ServerMeta.Version and ServerMeta.Node (own bound, not in 02).
	ServerMetaFieldMaxLen = 64
	// ShutdownMessageMaxLen is the length of SessionShutdown.Message, in code points.
	ShutdownMessageMaxLen = 500
	// ReconnectAfterMinMs and ReconnectAfterMaxMs bound SessionShutdown.ReconnectAfterMs (02 section 4.8).
	ReconnectAfterMinMs = 1000
	ReconnectAfterMaxMs = 5000
	// ICEServersMax and ICEServerURLsMax bound the ICE configuration (own bounds, not in 02).
	ICEServersMax    = 16
	ICEServerURLsMax = 16
	// ICEURLMaxLen bounds one STUN/TURN URL (own bound, not in 02).
	ICEURLMaxLen = 512
	// APITokenMaxLen bounds the apiToken JWT (own bound, not in 02).
	APITokenMaxLen = 4096
	// DeprecationsMax bounds SessionWelcome.Deprecations (own bound, not in 02).
	DeprecationsMax = 64

	// Hard protocol limits that Limits may announce but never exceed.
	// MaxEnvelopeBytesCeiling is the connection read limit (1 MiB + 16 KiB, 02 section 1.5).
	MaxEnvelopeBytesCeiling = 1<<20 + 16<<10
	// WbObjectMaxBytes is the stored whiteboard object limit (R3, 512 KiB).
	WbObjectMaxBytes = 524288
	// ChatTextMaxLen is the chat body limit, in code points (ChatBody.Text, Limits.ChatMaxChars).
	ChatTextMaxLen = 4000
	// BreakoutRoomsMax is the highest number of breakout rooms (BreakoutMaxIndex).
	BreakoutRoomsMax = BreakoutMaxIndex
)

// ProtocolVersion is the protocol version negotiated in the handshake.
type ProtocolVersion struct {
	Major int `json:"major"` // 1
	Minor int `json:"minor"` // 0..n
}

// Validate checks that both numbers are non-negative and sane. Whether the major
// is supported is the session layer's decision (protocol.version_unsupported).
func (p *ProtocolVersion) Validate(v *Validator) error {
	if err := v.Int("major", int64(p.Major), 0, ProtocolVersionMax); err != nil {
		return err
	}
	return v.Int("minor", int64(p.Minor), 0, ProtocolVersionMax)
}

// ClientMeta describes the connecting client (C to S, in session.hello and session.resume).
type ClientMeta struct {
	App            string      `json:"app"`                      // "aedes-web" | "aedes-widget" | test clients; 1..32
	Version        string      `json:"version"`                  // bundle version, 1..32
	OS             string      `json:"os,omitempty"`             // up to 32
	OSVersion      string      `json:"osVersion,omitempty"`      // up to 32
	Browser        string      `json:"browser,omitempty"`        // up to 32
	BrowserVersion string      `json:"browserVersion,omitempty"` // up to 32
	Device         DeviceClass `json:"device,omitempty"`         // desktop|mobile|tablet
}

// Validate normalises and bounds the strings: App and Version are required, the
// rest optional, all single-line and at most 32 code points; Device is the
// DeviceClass enum. The values are informational (diagnostics), never trusted.
func (c *ClientMeta) Validate(v *Validator) error {
	var err error
	if c.App, err = v.Text("app", c.App, TextOpts{Min: 1, Max: ClientMetaFieldMaxLen}); err != nil {
		return err
	}
	if c.Version, err = v.Text("version", c.Version, TextOpts{Min: 1, Max: ClientMetaFieldMaxLen}); err != nil {
		return err
	}
	for _, f := range []struct {
		name string
		p    *string
	}{{"os", &c.OS}, {"osVersion", &c.OSVersion}, {"browser", &c.Browser}, {"browserVersion", &c.BrowserVersion}} {
		if *f.p, err = v.Text(f.name, *f.p, TextOpts{Max: ClientMetaFieldMaxLen}); err != nil {
			return err
		}
	}
	if c.Device != "" && !c.Device.Valid() {
		return v.Fail("device", "value not allowed")
	}
	return nil
}

// SessionHello is the first message of a fresh connection (C to S, req, auth pre).
type SessionHello struct {
	Protocol     ProtocolVersion `json:"protocol"`
	Client       ClientMeta      `json:"client"`
	Capabilities []string        `json:"capabilities,omitempty"` // up to 32 entries, each 1..32 chars, e.g. "e2ee-relay","fp-auth","yjs-binary"
	Locale       string          `json:"locale,omitempty"`       // BCP-47, up to 35
}

// Validate checks the version, the client meta, the capability list (unknown
// capabilities are accepted: they are how clients announce optional features) and the locale.
func (h *SessionHello) Validate(v *Validator) error {
	if err := h.Protocol.Validate(v.At("protocol")); err != nil {
		return err
	}
	if err := h.Client.Validate(v.At("client")); err != nil {
		return err
	}
	if err := v.Count("capabilities", len(h.Capabilities), 0, CapabilitiesMax); err != nil {
		return err
	}
	for i := range h.Capabilities {
		c, err := v.At("capabilities").AtIndex(i).Text("", h.Capabilities[i], TextOpts{Min: 1, Max: CapabilityMaxLen})
		if err != nil {
			return err
		}
		h.Capabilities[i] = c
	}
	return validateTag(v, "locale", h.Locale, true)
}

// SessionResume re-binds a new connection to a session in grace (C to S, req, auth pre; 02 section 4.6).
type SessionResume struct {
	ResumeToken string          `json:"resumeToken"` // 43 chars b64url (32 bytes)
	Protocol    ProtocolVersion `json:"protocol"`
	Client      ClientMeta      `json:"client"`
	LastRecvID  string          `json:"lastRecvId,omitempty"` // id of the last server message processed (diagnostics only)
}

// Validate checks that the token has the canonical 43-character shape (the server
// then looks up SHA-256(token): a well-formed but unknown token is
// session.resume_unknown, not an invalid payload), the version, the client meta
// and the optional UUIDv7 of the last received message.
func (r *SessionResume) Validate(v *Validator) error {
	if !IsBase64URL32(r.ResumeToken) {
		return v.Fail("resumeToken", "must be 32 bytes, base64url")
	}
	if err := r.Protocol.Validate(v.At("protocol")); err != nil {
		return err
	}
	if err := r.Client.Validate(v.At("client")); err != nil {
		return err
	}
	return validateOptUUIDv7(v, "lastRecvId", r.LastRecvID)
}

// SessionPing is the empty payload of session.ping (C to S, req, auth session).
type SessionPing struct{}

// Validate accepts the empty payload.
func (*SessionPing) Validate(*Validator) error { return nil }

// SessionICERefresh is the empty payload of session.ice_refresh (C to S, req, auth
// session); the response is ack.result = ICEConfig. 02 section 5.2 defines the
// payload as {} without a Go type; the type exists so that the registry has a decoder target.
type SessionICERefresh struct{}

// Validate accepts the empty payload.
func (*SessionICERefresh) Validate(*Validator) error { return nil }

// SessionTokenRefresh is the empty payload of session.token.refresh (C to S, req, auth member).
type SessionTokenRefresh struct{}

// Validate accepts the empty payload.
func (*SessionTokenRefresh) Validate(*Validator) error { return nil }

// ServerMeta identifies the server build (S to C, in session.welcome).
type ServerMeta struct {
	Version string `json:"version"`        // build version, e.g. "1.4.2"
	Node    string `json:"node,omitempty"` // instance id for support (no hostname)
}

// Validate requires a version; both strings are normalised single-line text.
func (m *ServerMeta) Validate(v *Validator) error {
	var err error
	if m.Version, err = v.Text("version", m.Version, TextOpts{Min: 1}); err != nil {
		return err
	}
	m.Node, err = v.Text("node", m.Node, TextOpts{})
	return err
}

// CheckInvariants adds the own bound of 64 code points on both strings (not in 02).
func (m *ServerMeta) CheckInvariants(v *Validator) error {
	if utf8.RuneCountInString(m.Version) > ServerMetaFieldMaxLen {
		return v.Fail("version", "value too long")
	}
	if utf8.RuneCountInString(m.Node) > ServerMetaFieldMaxLen {
		return v.Fail("node", "value too long")
	}
	return nil
}

// IdentityKind is the kind of identity bound to a session.
type IdentityKind string

// Identity kinds (IdentitySummary.Kind).
const (
	IdentityAnonymous IdentityKind = "anonymous"
	IdentityHostUser  IdentityKind = "host_user"
	IdentityOIDC      IdentityKind = "oidc"
	IdentityPeerJWT   IdentityKind = "peer_jwt"
)

// Valid reports whether k is a known identity kind.
func (k IdentityKind) Valid() bool {
	return k == IdentityAnonymous || k == IdentityHostUser || k == IdentityOIDC || k == IdentityPeerJWT
}

// IdentitySummary is the part of the session Principal that the client may see (S to C).
type IdentitySummary struct {
	Authenticated bool         `json:"authenticated"`
	Kind          IdentityKind `json:"kind"`                  // anonymous|host_user|oidc|peer_jwt
	DisplayName   string       `json:"displayName,omitempty"` // verified name, if any
	NameLocked    bool         `json:"nameLocked"`            // OIDC/HOST_USERS name cannot be changed
	PresenterHint bool         `json:"presenterHint"`         // identity grants presenter on join (PRESENTERS / JWT claim)
}

// Validate checks the kind and the verified name (1..64 when present).
func (i *IdentitySummary) Validate(v *Validator) error {
	if !i.Kind.Valid() {
		return v.Fail("kind", "value not allowed")
	}
	if i.DisplayName != "" {
		var err error
		if i.DisplayName, err = v.DisplayName("displayName", i.DisplayName); err != nil {
			return err
		}
	}
	return nil
}

// CheckInvariants adds that an anonymous identity is never authenticated and never locks a name.
func (i *IdentitySummary) CheckInvariants(v *Validator) error {
	if i.Kind == IdentityAnonymous && (i.Authenticated || i.NameLocked) {
		return v.Fail("authenticated", "anonymous identity cannot be authenticated")
	}
	return nil
}

// FileFeature describes P2P file transfer availability.
type FileFeature struct {
	Enabled  bool  `json:"enabled"`
	MaxBytes int64 `json:"maxBytes"` // fileTransfer.maxBytes
}

// WhisperFeature describes server-side transcription for captions.
type WhisperFeature struct {
	Enabled        bool `json:"enabled"`
	SegmentSeconds int  `json:"segmentSeconds"`
}

// CaptionFeature describes the caption engines on offer.
type CaptionFeature struct {
	WebSpeech bool           `json:"webSpeech"`
	Whisper   WhisperFeature `json:"whisper"`
}

// TranslationLang is one entry of the translation catalogue.
type TranslationLang struct {
	Code string `json:"code"` // BCP 47-ish catalogue code, e.g. "it", "zh-TW"
	Name string `json:"name"` // native name, e.g. "Italiano"
}

// TranslationFeature describes the translation proxy.
type TranslationFeature struct {
	Enabled   bool              `json:"enabled"`
	MaxChars  int               `json:"maxChars"`
	Languages []TranslationLang `json:"languages"` // 35 entries with the default config (03 section 5.2 catalogue)
}

// AIFeature is the capability summary of the AI gateway (details in 03).
type AIFeature struct {
	Enabled   bool `json:"enabled"`
	Broadcast bool `json:"broadcast"` // room-visible @ai allowed
	BYOK      bool `json:"byok"`
}

// LinkFeature is an operator-configured external link (MiroTalk serverInfo.survey / redirect).
type LinkFeature struct {
	Active bool   `json:"active"`
	URL    string `json:"url,omitempty"`
}

// Features is the feature flag set of the server (S to C, in session.welcome).
type Features struct {
	Lobby         bool               `json:"lobby"`
	Breakout      bool               `json:"breakout"`
	Polls         bool               `json:"polls"`
	Whiteboard    bool               `json:"whiteboard"`
	Annotate      bool               `json:"annotate"`
	Editor        bool               `json:"editor"`
	FileTransfer  FileFeature        `json:"fileTransfer"`
	Captions      CaptionFeature     `json:"captions"`
	Translation   TranslationFeature `json:"translation"`
	AI            AIFeature          `json:"ai"`        // details in 03
	GifSearch     bool               `json:"gifSearch"` // proxied, no key to browser
	Geo           bool               `json:"geo"`
	Player        bool               `json:"player"`
	Recording     bool               `json:"recording"`
	Ban           bool               `json:"ban"`
	E2EERelay     bool               `json:"e2eeRelay"`
	Survey        LinkFeature        `json:"survey"`   // MiroTalk serverInfo.survey
	Redirect      LinkFeature        `json:"redirect"` // MiroTalk serverInfo.redirect
	HostProtected bool               `json:"hostProtected"`
	UserAuth      bool               `json:"userAuth"`
}

// Validate requires the translation catalogue as an array (not null); every
// other rule is an invariant (CheckInvariants).
func (f *Features) Validate(v *Validator) error {
	return validateRequiredList(v.At("translation"), "languages", f.Translation.Languages == nil)
}

// CheckInvariants checks the numeric fields (non-negative), the catalogue entries
// (language tag shape plus a native name of 1..64 code points) and the two operator
// links (http or https only, so a link can never be a javascript: or data: URL).
func (f *Features) CheckInvariants(v *Validator) error {
	if err := v.At("fileTransfer").Int("maxBytes", f.FileTransfer.MaxBytes, 0, 1<<62); err != nil {
		return err
	}
	if err := v.At("captions").At("whisper").Int("segmentSeconds", int64(f.Captions.Whisper.SegmentSeconds), 0, 3600); err != nil {
		return err
	}
	if err := v.At("translation").Int("maxChars", int64(f.Translation.MaxChars), 0, MaxTextCodePoints); err != nil {
		return err
	}
	langs := v.At("translation").At("languages")
	for i := range f.Translation.Languages {
		if err := f.Translation.Languages[i].Validate(langs.AtIndex(i)); err != nil {
			return err
		}
	}
	if err := f.Survey.Validate(v.At("survey")); err != nil {
		return err
	}
	return f.Redirect.Validate(v.At("redirect"))
}

// Validate checks the catalogue code (language tag shape) and the native name (1..64 code points).
func (l *TranslationLang) Validate(v *Validator) error {
	if !IsBCP47Tag(l.Code) {
		return v.Fail("code", "invalid language tag")
	}
	var err error
	l.Name, err = v.Text("name", l.Name, TextOpts{Min: 1, Max: DisplayNameMaxLen})
	return err
}

// Validate requires an http(s) URL when one is given (it is an operator-configured
// navigation target, so no host policy applies) and an empty value otherwise.
func (l *LinkFeature) Validate(v *Validator) error {
	if l.URL == "" {
		return nil
	}
	if _, ok := parseWebURL(l.URL, "http", "https"); !ok {
		return v.Fail("url", "must be an http or https URL")
	}
	return nil
}

// Limits are the numeric limits the server announces so that the client can validate before sending (S to C).
type Limits struct {
	MaxEnvelopeBytes int `json:"maxEnvelopeBytes"` // 65536
	MaxWbObjectBytes int `json:"maxWbObjectBytes"` // 524288 (512 KiB per stored object, R3)
	ChatMaxChars     int `json:"chatMaxChars"`     // 4000
	DisplayNameMax   int `json:"displayNameMax"`   // 64
	MaxParticipants  int `json:"maxParticipants"`  // room.max_participants (default 8)
	PollMaxPerRoom   int `json:"pollMaxPerRoom"`   // 20
	PollMaxOptions   int `json:"pollMaxOptions"`   // 10
	BreakoutMaxRooms int `json:"breakoutMaxRooms"` // 20
	AckTimeoutMs     int `json:"ackTimeoutMs"`     // 10000
}

// DefaultLimits returns the limits of 02 section 4.2 with the default configuration.
func DefaultLimits() Limits {
	return Limits{
		MaxEnvelopeBytes: DefaultMaxMessageBytes,
		MaxWbObjectBytes: WbObjectMaxBytes,
		ChatMaxChars:     ChatTextMaxLen,
		DisplayNameMax:   DisplayNameMaxLen,
		MaxParticipants:  8,
		PollMaxPerRoom:   20,
		PollMaxOptions:   10,
		BreakoutMaxRooms: BreakoutRoomsMax,
		AckTimeoutMs:     10000,
	}
}

// limitFields lists the numeric limits with their protocol ceiling, for Validate and CheckInvariants.
func (l *Limits) limitFields() []struct {
	name string
	n    int
	hi   int64
} {
	return []struct {
		name string
		n    int
		hi   int64
	}{
		{"maxEnvelopeBytes", l.MaxEnvelopeBytes, MaxEnvelopeBytesCeiling},
		{"maxWbObjectBytes", l.MaxWbObjectBytes, WbObjectMaxBytes},
		{"chatMaxChars", l.ChatMaxChars, ChatTextMaxLen},
		{"displayNameMax", l.DisplayNameMax, DisplayNameMaxLen},
		{"maxParticipants", l.MaxParticipants, 1 << 20},
		{"pollMaxPerRoom", l.PollMaxPerRoom, 1 << 20},
		{"pollMaxOptions", l.PollMaxOptions, 1 << 20},
		{"breakoutMaxRooms", l.BreakoutMaxRooms, BreakoutRoomsMax},
		{"ackTimeoutMs", l.AckTimeoutMs, 3_600_000},
	}
}

// Validate requires every limit to be non-negative.
func (l *Limits) Validate(v *Validator) error {
	for _, f := range l.limitFields() {
		if err := v.Int(f.name, int64(f.n), 0, 1<<62); err != nil {
			return err
		}
	}
	return nil
}

// CheckInvariants requires every limit to be at least 1 and not above the protocol
// ceiling where one exists: the envelope limit cannot exceed the connection read
// limit, a whiteboard object cannot exceed 512 KiB (R3), chat text 4000 and
// display names 64 code points, breakout rooms 20.
func (l *Limits) CheckInvariants(v *Validator) error {
	for _, f := range l.limitFields() {
		if err := v.Int(f.name, int64(f.n), 1, f.hi); err != nil {
			return err
		}
	}
	return nil
}

// ICETransportPolicy is the RTCIceTransportPolicy sent to the client.
type ICETransportPolicy string

// Transport policies (turn.force_relay selects relay).
const (
	ICEPolicyAll   ICETransportPolicy = "all"
	ICEPolicyRelay ICETransportPolicy = "relay"
)

// Valid reports whether p is a known transport policy.
func (p ICETransportPolicy) Valid() bool { return p == ICEPolicyAll || p == ICEPolicyRelay }

// ICEServer is one RTCIceServer. TURN entries carry ephemeral credentials; the
// static secret of coturn never appears in any message.
type ICEServer struct {
	URLs       []string `json:"urls"`
	Username   string   `json:"username,omitempty"`   // "<expiryUnixSec>:<peerId>"
	Credential string   `json:"credential,omitempty"` // base64(HMAC-SHA1(secret, username)), 20 bytes
}

// hasTURNScheme reports whether u is a turn: or turns: URL.
func hasTURNScheme(u string) bool {
	l := asciiLower(u)
	return strings.HasPrefix(l, "turn:") || strings.HasPrefix(l, "turns:")
}

// Validate requires at least one URL.
func (s *ICEServer) Validate(v *Validator) error {
	if len(s.URLs) == 0 {
		return v.Fail("urls", "at least one URL is required")
	}
	return nil
}

// CheckInvariants checks every URL (stun:, stuns:, turn: or turns: scheme, a host,
// printable ASCII, at most 16 of 512 bytes). When any URL is a TURN URL the username
// must be "<digits>:<UUIDv7>" and the credential the standard base64 of a 20-byte
// HMAC-SHA1; a STUN-only entry carries neither.
func (s *ICEServer) CheckInvariants(v *Validator) error {
	if err := v.Count("urls", len(s.URLs), 1, ICEServerURLsMax); err != nil {
		return err
	}
	turn := false
	for i, u := range s.URLs {
		l := asciiLower(u)
		scheme, rest, ok := strings.Cut(l, ":")
		if !ok || (scheme != "stun" && scheme != "stuns" && scheme != "turn" && scheme != "turns") ||
			rest == "" || len(u) > ICEURLMaxLen || !printableASCII(u) {
			return v.At("urls").AtIndex(i).Fail("", "invalid ICE server URL")
		}
		turn = turn || hasTURNScheme(u)
	}
	if !turn {
		if s.Username != "" || s.Credential != "" {
			return v.Fail("username", "credentials only belong to turn URLs")
		}
		return nil
	}
	exp, peer, ok := strings.Cut(s.Username, ":")
	if !ok || exp == "" || len(exp) > 13 || !allBytes(exp, isDigit) || !IsUUIDv7(peer) {
		return v.Fail("username", "must be <expiryUnixSec>:<peerId>")
	}
	if raw, err := base64.StdEncoding.Strict().DecodeString(s.Credential); err != nil || len(raw) != 20 {
		return v.Fail("credential", "must be the base64 of an HMAC-SHA1")
	}
	return nil
}

// ICEConfig is the ICE server configuration (S to C: session.welcome, room.joined, ack.result of session.ice_refresh).
type ICEConfig struct {
	Servers         []ICEServer        `json:"servers"`
	TransportPolicy ICETransportPolicy `json:"transportPolicy"` // "all"|"relay"
	ExpiresAt       int64              `json:"expiresAt"`       // unix ms when TURN creds expire
}

// Validate requires the server list as an array, a known policy and a non-negative expiry.
func (c *ICEConfig) Validate(v *Validator) error {
	if err := validateRequiredList(v, "servers", c.Servers == nil); err != nil {
		return err
	}
	for i := range c.Servers {
		if err := c.Servers[i].Validate(v.At("servers").AtIndex(i)); err != nil {
			return err
		}
	}
	if !c.TransportPolicy.Valid() {
		return v.Fail("transportPolicy", "value not allowed")
	}
	return v.Int("expiresAt", c.ExpiresAt, 0, 1<<62)
}

// CheckInvariants bounds the list at 16 servers and checks each one (ICEServer.CheckInvariants).
func (c *ICEConfig) CheckInvariants(v *Validator) error {
	if err := v.Count("servers", len(c.Servers), 0, ICEServersMax); err != nil {
		return err
	}
	for i := range c.Servers {
		if err := c.Servers[i].CheckInvariants(v.At("servers").AtIndex(i)); err != nil {
			return err
		}
	}
	return nil
}

// HeartbeatConfig are the liveness timings the client must follow (S to C).
type HeartbeatConfig struct {
	PingIntervalMs       int `json:"pingIntervalMs"`       // 15000 (server WS ping)
	ClientIdleProbeMs    int `json:"clientIdleProbeMs"`    // 20000 (app-level probe after inbound silence)
	ClientProbeTimeoutMs int `json:"clientProbeTimeoutMs"` // 10000
}

func (h *HeartbeatConfig) timings() []struct {
	name string
	n    int
} {
	return []struct {
		name string
		n    int
	}{{"pingIntervalMs", h.PingIntervalMs}, {"clientIdleProbeMs", h.ClientIdleProbeMs}, {"clientProbeTimeoutMs", h.ClientProbeTimeoutMs}}
}

// Validate requires non-negative timings.
func (h *HeartbeatConfig) Validate(v *Validator) error {
	for _, f := range h.timings() {
		if err := v.Int(f.name, int64(f.n), 0, 1<<62); err != nil {
			return err
		}
	}
	return nil
}

// CheckInvariants requires positive timings of at most one hour.
func (h *HeartbeatConfig) CheckInvariants(v *Validator) error {
	for _, f := range h.timings() {
		if err := v.Int(f.name, int64(f.n), 1, 3_600_000); err != nil {
			return err
		}
	}
	return nil
}

// Deprecation announces the removal of a message type or field.
type Deprecation struct {
	Type     MessageType `json:"type"`
	Field    string      `json:"field,omitempty"`
	RemoveIn string      `json:"removeIn"` // protocol version, e.g. "2.0"
	Note     string      `json:"note,omitempty"`
}

// Validate checks the type grammar, a present removal version, and the normalised optional note.
func (d *Deprecation) Validate(v *Validator) error {
	if !IsMessageType(string(d.Type)) {
		return v.Fail("type", "malformed type")
	}
	if d.RemoveIn == "" {
		return v.Fail("removeIn", "removeIn required")
	}
	var err error
	d.Note, err = v.Text("note", d.Note, TextOpts{})
	return err
}

// CheckInvariants checks the removal version ("<major>.<minor>"), the field pointer
// (at most 128 bytes, no control characters) and the note (at most 200 code points).
func (d *Deprecation) CheckInvariants(v *Validator) error {
	if maj, min, ok := strings.Cut(d.RemoveIn, "."); !ok || maj == "" || min == "" || len(d.RemoveIn) > 16 ||
		!allBytes(maj, isDigit) || !allBytes(min, isDigit) {
		return v.Fail("removeIn", "must be <major>.<minor>")
	}
	if err := validateMaxBytes(v, "field", d.Field, 128); err != nil {
		return err
	}
	if hasControl(d.Field) {
		return v.Fail("field", "invalid field")
	}
	if utf8.RuneCountInString(d.Note) > 200 {
		return v.Fail("note", "value too long")
	}
	return nil
}

// SessionWelcome answers session.hello and session.resume (S to C, typed response).
type SessionWelcome struct {
	SessionID       string          `json:"sessionId"`
	PeerID          string          `json:"peerId"`
	ResumeToken     string          `json:"resumeToken"`   // 32 random bytes b64url; rotated on every welcome
	ResumeGraceMs   int64           `json:"resumeGraceMs"` // 30000
	Resumed         bool            `json:"resumed"`
	ReplayTruncated bool            `json:"replayTruncated,omitempty"` // grace buffer overflowed (02 section 4.6)
	ServerTime      int64           `json:"serverTime"`                // unix ms at send
	Protocol        ProtocolVersion `json:"protocol"`                  // negotiated
	Server          ServerMeta      `json:"server"`
	Identity        IdentitySummary `json:"identity"`
	Features        Features        `json:"features"`
	Limits          Limits          `json:"limits"`
	ICE             ICEConfig       `json:"ice"`
	Heartbeat       HeartbeatConfig `json:"heartbeat"`
	Deprecations    []Deprecation   `json:"deprecations,omitempty"`
}

// Validate checks every member of the welcome: UUIDv7 ids, the canonical resume
// token, a non-negative grace, and the nested structs and deprecations.
func (w *SessionWelcome) Validate(v *Validator) error {
	if err := v.UUIDv7("sessionId", w.SessionID); err != nil {
		return err
	}
	if err := v.UUIDv7("peerId", w.PeerID); err != nil {
		return err
	}
	if !IsBase64URL32(w.ResumeToken) {
		return v.Fail("resumeToken", "must be 32 bytes, base64url")
	}
	if err := v.Int("resumeGraceMs", w.ResumeGraceMs, 0, 1<<62); err != nil {
		return err
	}
	if err := v.Int("serverTime", w.ServerTime, 0, 1<<62); err != nil {
		return err
	}
	for _, step := range []func() error{
		func() error { return w.Protocol.Validate(v.At("protocol")) },
		func() error { return w.Server.Validate(v.At("server")) },
		func() error { return w.Identity.Validate(v.At("identity")) },
		func() error { return w.Features.Validate(v.At("features")) },
		func() error { return w.Limits.Validate(v.At("limits")) },
		func() error { return w.ICE.Validate(v.At("ice")) },
		func() error { return w.Heartbeat.Validate(v.At("heartbeat")) },
	} {
		if err := step(); err != nil {
			return err
		}
	}
	for i := range w.Deprecations {
		if err := w.Deprecations[i].Validate(v.At("deprecations").AtIndex(i)); err != nil {
			return err
		}
	}
	return nil
}

// CheckInvariants adds the derived rules: a positive grace of at most a day, a fresh
// welcome (Resumed false) cannot report a truncated replay, at most 64 deprecations,
// and the invariants of every nested struct.
func (w *SessionWelcome) CheckInvariants(v *Validator) error {
	if err := v.Int("resumeGraceMs", w.ResumeGraceMs, 1, 86_400_000); err != nil {
		return err
	}
	if w.ReplayTruncated && !w.Resumed {
		return v.Fail("replayTruncated", "only a resumed session can have a truncated replay")
	}
	for _, step := range []func() error{
		func() error { return w.Server.CheckInvariants(v.At("server")) },
		func() error { return w.Identity.CheckInvariants(v.At("identity")) },
		func() error { return w.Features.CheckInvariants(v.At("features")) },
		func() error { return w.Limits.CheckInvariants(v.At("limits")) },
		func() error { return w.ICE.CheckInvariants(v.At("ice")) },
		func() error { return w.Heartbeat.CheckInvariants(v.At("heartbeat")) },
	} {
		if err := step(); err != nil {
			return err
		}
	}
	if err := v.Count("deprecations", len(w.Deprecations), 0, DeprecationsMax); err != nil {
		return err
	}
	for i := range w.Deprecations {
		if err := w.Deprecations[i].CheckInvariants(v.At("deprecations").AtIndex(i)); err != nil {
			return err
		}
	}
	return nil
}

// APITokenGrant is the room-scoped REST token (S to C: room.joined.apiToken, ack.result of session.token.refresh).
type APITokenGrant struct {
	APIToken  string `json:"apiToken"`  // JWT HS256, ~15 min
	ExpiresAt int64  `json:"expiresAt"` // unix ms
}

// Validate requires a non-empty token and a non-negative expiry.
func (g *APITokenGrant) Validate(v *Validator) error {
	if g.APIToken == "" {
		return v.Fail("apiToken", "apiToken required")
	}
	return v.Int("expiresAt", g.ExpiresAt, 0, 1<<62)
}

// CheckInvariants requires the compact JWT shape (at most 4096 bytes) and a positive expiry.
func (g *APITokenGrant) CheckInvariants(v *Validator) error {
	if !isJWTShape(g.APIToken, APITokenMaxLen) {
		return v.Fail("apiToken", "must be a JWT")
	}
	return v.Int("expiresAt", g.ExpiresAt, 1, 1<<62)
}

// isJWTShape reports whether s has the compact JWT form: three non-empty base64url
// segments separated by dots, at most maxLen bytes. The signature is not checked.
func isJWTShape(s string, maxLen int) bool {
	if s == "" || len(s) > maxLen {
		return false
	}
	segs := strings.Split(s, ".")
	if len(segs) != 3 {
		return false
	}
	for _, seg := range segs {
		if seg == "" || !allBytes(seg, func(c byte) bool { return isAlnum(c) || c == '-' || c == '_' }) {
			return false
		}
	}
	return true
}

// SessionPong answers session.ping (S to C, typed response).
type SessionPong struct {
	ServerTime int64 `json:"serverTime"`
}

// Validate requires a non-negative server time.
func (p *SessionPong) Validate(v *Validator) error {
	return v.Int("serverTime", p.ServerTime, 0, 1<<62)
}

// ShutdownReason is the reason of session.shutdown.
type ShutdownReason string

// Shutdown reasons.
const (
	ShutdownRestart     ShutdownReason = "restart"
	ShutdownMaintenance ShutdownReason = "maintenance"
)

// Valid reports whether r is a known shutdown reason.
func (r ShutdownReason) Valid() bool { return r == ShutdownRestart || r == ShutdownMaintenance }

// SessionShutdown announces a server shutdown (S to C push; 02 section 4.8).
type SessionShutdown struct {
	Reason           ShutdownReason `json:"reason"`           // "restart" | "maintenance"
	Message          string         `json:"message"`          // operator text, up to 500 code points, plain text
	ReconnectAfterMs int64          `json:"reconnectAfterMs"` // 1000..5000, per connection
}

// Validate checks the reason, the plain-text message (may be empty) and the reconnect delay range.
func (s *SessionShutdown) Validate(v *Validator) error {
	if !s.Reason.Valid() {
		return v.Fail("reason", "value not allowed")
	}
	var err error
	if s.Message, err = v.Text("message", s.Message, TextOpts{Max: ShutdownMessageMaxLen, Multiline: true}); err != nil {
		return err
	}
	return v.Int("reconnectAfterMs", s.ReconnectAfterMs, ReconnectAfterMinMs, ReconnectAfterMaxMs)
}

// KickKind is the kind of a session.kicked push.
type KickKind string

// Kick kinds.
const (
	KickKindKick      KickKind = "kick"
	KickKindBan       KickKind = "ban"
	KickKindEjectAll  KickKind = "eject_all"
	KickKindDuplicate KickKind = "duplicate"
)

// Valid reports whether k is a known kick kind.
func (k KickKind) Valid() bool {
	return k == KickKindKick || k == KickKindBan || k == KickKindEjectAll || k == KickKindDuplicate
}

// SessionKicked tells a session that it was removed (S to C push, followed by close 4004 or 4005).
type SessionKicked struct {
	Kind   KickKind `json:"kind"`
	By     string   `json:"by,omitempty"`     // moderator peerId
	ByName string   `json:"byName,omitempty"` // moderator display name at the time
	Reason string   `json:"reason,omitempty"` // up to 200 code points
	Banned bool     `json:"banned"`
}

// Validate checks the kind, the optional moderator id and name, the reason, and
// that Banned implies kind "ban". The reverse is not required: 02 section 5.6 says a
// ban of a presenter-level target falls back to a kick and leaves the payload of
// that target open, so {kind:"ban", banned:false} is accepted.
func (k *SessionKicked) Validate(v *Validator) error {
	if !k.Kind.Valid() {
		return v.Fail("kind", "value not allowed")
	}
	if err := validateOptUUIDv7(v, "by", k.By); err != nil {
		return err
	}
	var err error
	if k.ByName != "" {
		if k.ByName, err = v.DisplayName("byName", k.ByName); err != nil {
			return err
		}
	}
	if k.Reason, err = v.Text("reason", k.Reason, TextOpts{Max: ModerationReasonMaxLen}); err != nil {
		return err
	}
	if k.Banned && k.Kind != KickKindBan {
		return v.Fail("banned", "banned is only valid for kind ban")
	}
	return nil
}
