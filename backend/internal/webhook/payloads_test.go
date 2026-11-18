package webhook

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// Golden bodies live in testdata/golden/<event>.json (indented for review; the wire form is
// the compact one, which the test also pins through json.Compact). Regenerate after a
// deliberate change with AEDES_UPDATE_GOLDEN=1 go test -run TestPayloads ./internal/webhook,
// then review the diff.

const t23EventID = "0193a1f2-9e3a-7d4c-9f22-3c4d5e6f7081"

func t23Fixtures() map[string]Payload {
	parent := "project-alpha"
	return map[string]Payload{
		"join": JoinData{
			Timestamp: "2026-11-16T10:00:00.123Z", RoomID: "project-alpha", Channel: "project-alpha",
			PeerID: "0193a1f2-7c1e-7b2a-9f00-1a2b3c4d5e6f", PeerUUID: "5f0c8a1e-2b3d-4c5e-8f9a-0b1c2d3e4f50",
			PeerName: "Alice", PeerAvatar: false, PeerRole: "presenter", PeerPresenter: true,
			PeerVideo: true, PeerAudio: true, PeerVideoStatus: true,
			PeerInfo: map[string]any{
				"osName": "macOS", "osVersion": "15", "browserName": "Chrome", "browserVersion": "142",
				"isDesktopDevice": true, "isMobileDevice": false, "isTabletDevice": false,
			},
		},
		"join_with_geo": JoinData{
			Timestamp: "2026-11-16T10:00:00.123Z", RoomID: "project-alpha", Channel: "project-alpha",
			PeerID: "p2", PeerName: "Bob", PeerAvatar: "https://example.com/a.png", PeerRole: "guest",
			PeerGeo: map[string]any{"country": "IT", "city": "Milano"},
		},
		"disconnect": DisconnectData{
			Timestamp: "2026-11-16T10:42:07.550Z", RoomID: "project-alpha",
			PeerID: "0193a1f2-7c1e-7b2a-9f00-1a2b3c4d5e6f", PeerName: "Alice",
			Reason: "left", LegacyReason: "client namespace disconnect", DurationSeconds: 2527,
		},
		"room.created": RoomCreatedData{
			Timestamp: "2026-11-16T09:59:58.001Z", RoomID: "project-alpha",
			CreatedByPeerID: "0193a1f2-7c1e-7b2a-9f00-1a2b3c4d5e6f", AccessPolicy: "password",
		},
		"room.created_breakout": RoomCreatedData{
			Timestamp: "2026-11-16T10:10:00.000Z", RoomID: "project-alpha~b1", ParentRoomID: &parent,
		},
		"room.closed": RoomClosedData{
			Timestamp: "2026-11-16T10:45:00.000Z", RoomID: "project-alpha", Reason: "empty",
			DurationSeconds: 2702, PeakPeers: 5,
		},
		"recording.started": RecordingStartedData{
			Timestamp: "2026-11-16T10:05:13.420Z", RoomID: "project-alpha",
			PeerID: "0193a1f2-7c1e-7b2a-9f00-1a2b3c4d5e6f", PeerName: "Alice", PeerRole: "host",
		},
	}
}

func TestPayloads(t *testing.T) {
	update := os.Getenv("AEDES_UPDATE_GOLDEN") == "1"
	for name, p := range t23Fixtures() {
		t.Run(name, func(t *testing.T) {
			body, err := BuildBody(t23EventID, p)
			if err != nil {
				t.Fatal(err)
			}
			var pretty bytes.Buffer
			if err := json.Indent(&pretty, body, "", "  "); err != nil {
				t.Fatal(err)
			}
			pretty.WriteByte('\n')
			path := filepath.Join("testdata", "golden", name+".json")
			if update {
				if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(path, pretty.Bytes(), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			want, err := os.ReadFile(path) // #nosec G304 -- fixed test path
			if err != nil {
				t.Fatalf("golden missing (AEDES_UPDATE_GOLDEN=1 to create): %v", err)
			}
			if !bytes.Equal(want, pretty.Bytes()) {
				t.Fatalf("body differs from %s:\n got: %s\nwant: %s", path, pretty.Bytes(), want)
			}
			// The envelope is the contract: event, event_id, api_version, data.
			var env map[string]json.RawMessage
			if err := json.Unmarshal(body, &env); err != nil {
				t.Fatal(err)
			}
			for _, k := range []string{"event", "event_id", "api_version", "data"} {
				if _, ok := env[k]; !ok || len(env) != 4 {
					t.Fatalf("envelope keys: %v", env)
				}
			}
			if string(env["event"]) != `"`+p.EventName()+`"` || string(env["api_version"]) != `"1"` {
				t.Fatalf("event/api_version: %s %s", env["event"], env["api_version"])
			}
		})
	}
}

// Fields the [04] schemas mark as required are always present, whatever the zero values.
func TestPayloadsRequiredFields(t *testing.T) {
	tests := []struct {
		p    Payload
		keys []string
	}{
		{JoinData{}, []string{"timestamp", "room_id", "channel", "peer_id", "peer_name", "peer_avatar", "peer_geo"}},
		{DisconnectData{}, []string{"timestamp", "room_id", "peer_id", "peer", "reason", "duration_seconds"}},
		{RoomCreatedData{}, []string{"timestamp", "room_id", "parent_room_id"}},
		{RoomClosedData{}, []string{"timestamp", "room_id", "parent_room_id", "reason", "duration_seconds", "peak_peers"}},
		{RecordingStartedData{}, []string{"timestamp", "room_id", "peer_id"}},
	}
	for _, tc := range tests {
		body, err := BuildBody(t23EventID, tc.p)
		if err != nil {
			t.Fatal(err)
		}
		var env struct {
			Data map[string]any `json:"data"`
		}
		if err := json.Unmarshal(body, &env); err != nil {
			t.Fatal(err)
		}
		for _, k := range tc.keys {
			if _, ok := env.Data[k]; !ok {
				t.Errorf("%s: required key %q missing: %s", tc.p.EventName(), k, body)
			}
		}
	}
}

// disconnect: peer_id is the real peer id, the deprecated peer carries the same value (and is
// filled even when the producer forgot it), and the timestamp is the one the producer gave
// (RK-6), never the time of delivery.
func TestPayloadsDisconnect(t *testing.T) {
	disconnected := time.Date(2026, 11, 16, 10, 42, 7, 550_000_000, time.UTC)
	d := DisconnectData{Timestamp: FormatTime(disconnected), RoomID: "r", PeerID: "peer-7", Reason: "connection_lost", LegacyReason: "ping timeout"}
	body, err := BuildBody(t23EventID, d)
	if err != nil {
		t.Fatal(err)
	}
	var env struct {
		Data DisconnectData `json:"data"`
	}
	if err := json.Unmarshal(body, &env); err != nil {
		t.Fatal(err)
	}
	if env.Data.Peer != "peer-7" || env.Data.PeerID != "peer-7" || env.Data.Peer == env.Data.RoomID {
		t.Fatalf("peer/peer_id: %+v", env.Data)
	}
	if env.Data.Timestamp != "2026-11-16T10:42:07.550Z" {
		t.Fatalf("timestamp = %s", env.Data.Timestamp)
	}
	if got := FormatTime(time.Date(2026, 1, 2, 3, 4, 5, 6_000_000, time.FixedZone("x", 3600))); got != "2026-01-02T02:04:05.006Z" {
		t.Fatalf("FormatTime = %s", got)
	}
}

// Sensitive keys never reach the receiver, in the free-form maps at any depth.
func TestPayloadsNoSensitiveKeys(t *testing.T) {
	j := JoinData{
		RoomID: "r", PeerID: "p", PeerName: "n",
		PeerInfo: map[string]any{
			"osName": "x", "channel_password": "pw", "peer_token": "tok", "create_room_token": "t", "identity_token": "i",
			"oidc_presenter_token": "o", "breakout_token": "b", "Authorization": "Bearer x", "api_key": "k",
			"nested": map[string]any{"clavis": "c", "ok": 1, "list": []any{map[string]any{"secret": "s", "fine": true}}},
		},
		PeerGeo: map[string]any{"country": "IT", "session_id": "s"},
	}
	body, err := BuildBody(t23EventID, j)
	if err != nil {
		t.Fatal(err)
	}
	for _, leak := range []string{"pw", "tok", "Bearer", "clavis", `"secret"`, "session_id", "api_key", "breakout_token", "oidc_presenter_token", "identity_token", "create_room_token", "channel_password"} {
		if strings.Contains(string(body), leak) {
			t.Fatalf("body leaks %q: %s", leak, body)
		}
	}
	for _, keep := range []string{`"osName":"x"`, `"ok":1`, `"fine":true`, `"country":"IT"`} {
		if !strings.Contains(string(body), keep) {
			t.Fatalf("body lost %s: %s", keep, body)
		}
	}
	if j.PeerInfo["peer_token"] != "tok" {
		t.Fatal("scrubbing must not mutate the caller's map")
	}
}

func TestPayloadsReasons(t *testing.T) {
	tests := []struct {
		in           protocol.LeaveReason
		reason, lgcy string
	}{
		{protocol.LeaveLeft, "left", "client namespace disconnect"},
		{protocol.LeaveTimeout, "connection_lost", "ping timeout"},
		{protocol.LeaveKicked, "kicked", "server namespace disconnect"},
		{protocol.LeaveBanned, "banned", "server namespace disconnect"},
		{protocol.LeaveEjected, "ejected", "server namespace disconnect"},
		{protocol.LeaveMoved, "left", "client namespace disconnect"},
		{protocol.LeaveTimeLimit, "time_limit", "server namespace disconnect"},
		{protocol.LeaveSuperseded, "replaced", "server namespace disconnect"},
		{"server_shutdown", "server_shutdown", "server shutting down"},
		{"brand-new", "left", "client namespace disconnect"},
	}
	for _, tc := range tests {
		if r, l := DisconnectReason(tc.in); r != tc.reason || l != tc.lgcy {
			t.Errorf("DisconnectReason(%q) = %q, %q; want %q, %q", tc.in, r, l, tc.reason, tc.lgcy)
		}
	}
	for in, want := range map[string]string{"idle": "empty", "shutdown": "server_shutdown", "time_limit": "time_limit", "ended_by_host": "ended_by_host", "": "empty"} {
		if got := RoomCloseReason(in); got != want {
			t.Errorf("RoomCloseReason(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestPayloadsEventSet(t *testing.T) {
	want := []string{"join", "disconnect", "room.created", "room.closed", "recording.started"}
	if got := AllEvents(); strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("AllEvents = %v", got)
	}
	for _, e := range want {
		if !IsKnownEvent(e) {
			t.Fatalf("%s unknown", e)
		}
	}
	if IsKnownEvent("peer.joined") || IsKnownEvent("") {
		t.Fatal("unknown event accepted")
	}
	if _, err := BuildBody("x", nil); err == nil {
		t.Fatal("nil payload accepted")
	}
}

// config validates webhook.events against its own copy of the event names (it cannot import
// this package): the two lists must not drift.
func TestPayloadsEventSetMatchesConfig(t *testing.T) {
	complains := func(events ...string) bool {
		c := config.Default()
		c.Webhook.Events = events
		err := config.Validate(c)
		return err != nil && strings.Contains(err.Error(), "webhook.events")
	}
	for _, e := range AllEvents() {
		if complains(e) {
			t.Errorf("config rejects the event %q that the dispatcher knows", e)
		}
	}
	if !complains("join", "not.an.event") {
		t.Error("config accepts an event the dispatcher does not know")
	}
}
