package webhook

import (
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// Payloads of the outbound webhooks ([04] webhooks). The body of every delivery is
//
//	{"event": "<name>", "event_id": "<uuid>", "api_version": "1", "data": {...}}
//
// The join/disconnect shapes are the contract kept compatible with MiroTalk receivers, with
// the documented corrections. Data types are closed structs: no field that could carry a
// credential exists (channel_password, peer_token, create_room_token, identity_token,
// oidc_presenter_token, breakout_token are simply not part of them), and the two free-form
// maps (peer_info, peer_geo) are scrubbed of keys that look sensitive before marshalling.

// APIVersion is the value of the top-level api_version field.
const APIVersion = "1"

// Event names (the values of webhook.events and of X-Aedes-Event).
const (
	EventJoin             = "join"
	EventDisconnect       = "disconnect"
	EventRoomCreated      = "room.created"
	EventRoomClosed       = "room.closed"
	EventRecordingStarted = "recording.started"
)

// AllEvents lists the events a deployment can enable, in [04] order.
func AllEvents() []string {
	return []string{EventJoin, EventDisconnect, EventRoomCreated, EventRoomClosed, EventRecordingStarted}
}

// IsKnownEvent reports whether name is one of AllEvents.
func IsKnownEvent(name string) bool {
	for _, e := range AllEvents() {
		if e == name {
			return true
		}
	}
	return false
}

// FormatTime renders a timestamp as ISO 8601 UTC with milliseconds ([04]: MiroTalk sent a
// locale-formatted string).
func FormatTime(t time.Time) string {
	return t.UTC().Format("2006-01-02T15:04:05.000Z")
}

// Payload is the data of one event. The implementations are the *Data types below.
type Payload interface {
	// EventName is the event the data belongs to.
	EventName() string
	// scrubbed returns the value to marshal: a copy with the free-form maps scrubbed and
	// the defaults of the schema applied.
	scrubbed() any
}

// JoinData is data of the join event.
type JoinData struct {
	Timestamp         string         `json:"timestamp"`
	RoomID            string         `json:"room_id"`
	Channel           string         `json:"channel"`
	PeerID            string         `json:"peer_id"`
	PeerUUID          string         `json:"peer_uuid,omitempty"`
	PeerName          string         `json:"peer_name"`
	PeerAvatar        any            `json:"peer_avatar"` // bool or string (a URL); false when unset
	PeerRole          string         `json:"peer_role,omitempty"`
	PeerPresenter     bool           `json:"peer_presenter"`
	PeerVideo         bool           `json:"peer_video"`
	PeerAudio         bool           `json:"peer_audio"`
	PeerVideoStatus   bool           `json:"peer_video_status"`
	PeerAudioStatus   bool           `json:"peer_audio_status"`
	PeerScreenStatus  bool           `json:"peer_screen_status"`
	PeerHandStatus    bool           `json:"peer_hand_status"`
	PeerRecStatus     bool           `json:"peer_rec_status"`
	PeerPrivacyStatus bool           `json:"peer_privacy_status"`
	PeerInfo          map[string]any `json:"peer_info,omitempty"`
	PeerGeo           map[string]any `json:"peer_geo"` // null when the IP lookup is off or has not answered
}

// EventName implements Payload.
func (JoinData) EventName() string { return EventJoin }

func (d JoinData) scrubbed() any {
	if d.PeerAvatar == nil {
		d.PeerAvatar = false
	}
	d.PeerInfo = scrubMap(d.PeerInfo)
	d.PeerGeo = scrubMap(d.PeerGeo)
	return d
}

// DisconnectData is data of the disconnect event. Peer is deprecated (it carries the peer
// id; MiroTalk put the room id there by mistake).
type DisconnectData struct {
	Timestamp       string `json:"timestamp"`
	RoomID          string `json:"room_id"`
	PeerID          string `json:"peer_id"`
	Peer            string `json:"peer"`
	PeerName        string `json:"peer_name,omitempty"`
	Reason          string `json:"reason"`
	LegacyReason    string `json:"legacy_reason,omitempty"`
	DurationSeconds int64  `json:"duration_seconds"`
}

// EventName implements Payload.
func (DisconnectData) EventName() string { return EventDisconnect }

func (d DisconnectData) scrubbed() any {
	if d.Peer == "" {
		d.Peer = d.PeerID
	}
	return d
}

// RoomCreatedData is data of the room.created event.
type RoomCreatedData struct {
	Timestamp       string  `json:"timestamp"`
	RoomID          string  `json:"room_id"`
	ParentRoomID    *string `json:"parent_room_id"`
	CreatedByPeerID string  `json:"created_by_peer_id,omitempty"`
	AccessPolicy    string  `json:"access_policy,omitempty"`
}

// EventName implements Payload.
func (RoomCreatedData) EventName() string { return EventRoomCreated }

func (d RoomCreatedData) scrubbed() any { return d }

// RoomClosedData is data of the room.closed event.
type RoomClosedData struct {
	Timestamp       string  `json:"timestamp"`
	RoomID          string  `json:"room_id"`
	ParentRoomID    *string `json:"parent_room_id"`
	Reason          string  `json:"reason"`
	DurationSeconds int64   `json:"duration_seconds"`
	PeakPeers       int     `json:"peak_peers"`
}

// EventName implements Payload.
func (RoomClosedData) EventName() string { return EventRoomClosed }

func (d RoomClosedData) scrubbed() any { return d }

// RecordingStartedData is data of the recording.started event: who and when, never media or
// file names.
type RecordingStartedData struct {
	Timestamp string `json:"timestamp"`
	RoomID    string `json:"room_id"`
	PeerID    string `json:"peer_id"`
	PeerName  string `json:"peer_name,omitempty"`
	PeerRole  string `json:"peer_role,omitempty"`
}

// EventName implements Payload.
func (RecordingStartedData) EventName() string { return EventRecordingStarted }

func (d RecordingStartedData) scrubbed() any { return d }

// envelope is the body of a delivery.
type envelope struct {
	Event      string `json:"event"`
	EventID    string `json:"event_id"`
	APIVersion string `json:"api_version"`
	Data       any    `json:"data"`
}

// BuildBody marshals the delivery body for p under eventID (the same value as the
// X-Aedes-Delivery header). The result is the raw body that is signed and sent.
func BuildBody(eventID string, p Payload) ([]byte, error) {
	if p == nil {
		return nil, fmt.Errorf("webhook: build body: nil payload")
	}
	b, err := json.Marshal(envelope{Event: p.EventName(), EventID: eventID, APIVersion: APIVersion, Data: p.scrubbed()})
	if err != nil {
		return nil, fmt.Errorf("webhook: build body: %w", err)
	}
	return b, nil
}

// sensitiveKeyParts are the fragments (lower case) that make a key of a free-form map
// sensitive. It is deliberately broad: a webhook receiver is a third party.
var sensitiveKeyParts = []string{
	"password", "passwd", "token", "secret", "key", "authorization", "cookie", "credential",
	"jwt", "bearer", "session", "clavis", "signature",
}

func sensitiveKey(k string) bool {
	l := strings.ToLower(k)
	for _, p := range sensitiveKeyParts {
		if strings.Contains(l, p) {
			return true
		}
	}
	return false
}

// scrubMap returns a deep copy of m without the sensitive keys (nil stays nil).
func scrubMap(m map[string]any) map[string]any {
	if m == nil {
		return nil
	}
	out := make(map[string]any, len(m))
	for k, v := range m {
		if sensitiveKey(k) {
			continue
		}
		out[k] = scrubValue(v)
	}
	return out
}

func scrubValue(v any) any {
	switch x := v.(type) {
	case map[string]any:
		return scrubMap(x)
	case []any:
		out := make([]any, len(x))
		for i, e := range x {
			out[i] = scrubValue(e)
		}
		return out
	default:
		return v
	}
}

// DisconnectReason maps a room leave reason (protocol.LeaveReason values and the
// event-only "server_shutdown") to the webhook reason enum and the closest Socket.IO-style
// legacy_reason ([04] WebhookDisconnect). Unknown reasons are reported as "left".
func DisconnectReason(r protocol.LeaveReason) (reason, legacy string) {
	switch string(r) {
	case "timeout":
		return "connection_lost", "ping timeout"
	case "kicked", "banned", "ejected", "time_limit":
		return string(r), "server namespace disconnect"
	case "superseded":
		return "replaced", "server namespace disconnect"
	case "room_closed":
		return "room_closed", "server namespace disconnect"
	case "server_shutdown":
		return "server_shutdown", "server shutting down"
	default: // left, moved (the peer went to another room) and anything new
		return "left", "client namespace disconnect"
	}
}

// RoomCloseReason maps a room close reason (idle, shutdown) to the room.closed enum.
func RoomCloseReason(r string) string {
	switch r {
	case "shutdown", "server_shutdown":
		return "server_shutdown"
	case "time_limit", "ended_by_host", "breakout_closed":
		return r
	default: // idle
		return "empty"
	}
}
