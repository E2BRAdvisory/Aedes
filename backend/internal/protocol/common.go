package protocol

// Role is the authorization level of a peer inside a room (02 section 0).
type Role string

// Roles. "Presenter-level" authorization means RolePresenter or RoleHost.
const (
	RoleHost      Role = "host"
	RolePresenter Role = "presenter"
	RoleGuest     Role = "guest"
)

// Valid reports whether r is a known role.
func (r Role) Valid() bool { return r == RoleHost || r == RolePresenter || r == RoleGuest }

// PresenterLevel reports whether r is presenter or host.
func (r Role) PresenterLevel() bool { return r == RoleHost || r == RolePresenter }

// PeerMedia mirrors MiroTalk peer_video/peer_audio (device present) and the *_status flags.
type PeerMedia struct {
	HasAudio bool `json:"hasAudio"` // microphone available
	HasVideo bool `json:"hasVideo"` // camera available
	Audio    bool `json:"audio"`    // mic enabled
	Video    bool `json:"video"`    // camera on
	Screen   bool `json:"screen"`   // screen sharing
	Hand     bool `json:"hand"`     // hand raised
	Rec      bool `json:"rec"`      // recording locally
	Privacy  bool `json:"privacy"`  // privacy blur on own tile
}

// DeviceClass is the coarse device class in PeerClient.Device.
type DeviceClass string

// Device classes.
const (
	DeviceDesktop DeviceClass = "desktop"
	DeviceMobile  DeviceClass = "mobile"
	DeviceTablet  DeviceClass = "tablet"
)

// Valid reports whether d is a known device class.
func (d DeviceClass) Valid() bool {
	return d == DeviceDesktop || d == DeviceMobile || d == DeviceTablet
}

// Limits of PeerClient strings, in code points.
const (
	PeerClientOSMaxLen      = 64
	PeerClientBrowserMaxLen = 64
)

// PeerClient is the optional client description (omitted when room.expose_client_info=false).
type PeerClient struct {
	OS      string      `json:"os,omitempty"`      // "macOS 15.1", up to 64
	Browser string      `json:"browser,omitempty"` // "Chrome 131", up to 64
	Device  DeviceClass `json:"device,omitempty"`  // desktop|mobile|tablet
}

// Validate checks lengths and the device enum; strings are normalised in place.
func (c *PeerClient) Validate(v *Validator) error {
	var err error
	if c.OS, err = v.Text("os", c.OS, TextOpts{Max: PeerClientOSMaxLen}); err != nil {
		return err
	}
	if c.Browser, err = v.Text("browser", c.Browser, TextOpts{Max: PeerClientBrowserMaxLen}); err != nil {
		return err
	}
	if c.Device != "" && !c.Device.Valid() {
		return v.Fail("device", "value not allowed")
	}
	return nil
}

// ConnState is the connection state of a peer as seen by the room.
type ConnState string

// Connection states.
const (
	ConnOnline       ConnState = "online"
	ConnReconnecting ConnState = "reconnecting"
)

// Valid reports whether s is a known connection state.
func (s ConnState) Valid() bool { return s == ConnOnline || s == ConnReconnecting }

// PeerInfo is the public description of a peer (server-built, S to C).
type PeerInfo struct {
	PeerID        string      `json:"peerId"`
	DisplayName   string      `json:"displayName"`      // 1..64 code points
	Avatar        string      `json:"avatar,omitempty"` // https URL up to 2048 or data:image/(webp|png|jpeg);base64 up to 48 KiB
	Role          Role        `json:"role"`
	Media         PeerMedia   `json:"media"`
	Client        *PeerClient `json:"client,omitempty"` // omitted when room.expose_client_info=false
	JoinedAt      int64       `json:"joinedAt"`         // unix ms (server)
	Connection    ConnState   `json:"connection"`
	Authenticated bool        `json:"authenticated"`
	NameVerified  bool        `json:"nameVerified"`
}

// Point is a 2D coordinate, normalised to 0..1 unless the owning message states otherwise.
type Point struct {
	X float64 `json:"x"`
	Y float64 `json:"y"`
}
