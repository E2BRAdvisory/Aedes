package protocol

import (
	"encoding/json"
	"reflect"
	"regexp"
	"sort"
	"strings"
	"testing"
)

func TestGrammarCommonTypes(t *testing.T) {
	for _, r := range []Role{RoleHost, RolePresenter, RoleGuest} {
		if !r.Valid() {
			t.Errorf("role %q invalid", r)
		}
	}
	for _, r := range []Role{"", "admin", "Host", "owner"} {
		if r.Valid() || r.PresenterLevel() {
			t.Errorf("role %q accepted", r)
		}
	}
	if !RoleHost.PresenterLevel() || !RolePresenter.PresenterLevel() || RoleGuest.PresenterLevel() {
		t.Error("PresenterLevel: host and presenter only")
	}
	if !ConnOnline.Valid() || !ConnReconnecting.Valid() || ConnState("offline").Valid() || ConnState("").Valid() {
		t.Error("ConnState.Valid")
	}
}

func TestGrammarPeerInfoJSON(t *testing.T) {
	in := PeerInfo{
		PeerID: envID1, DisplayName: "Zo\u00eb", Role: RolePresenter,
		Media:    PeerMedia{HasAudio: true, Audio: true, Hand: true},
		Client:   &PeerClient{OS: "macOS 15.1", Browser: "Chrome 131", Device: DeviceDesktop},
		JoinedAt: 1700000000000, Connection: ConnOnline, Authenticated: true,
	}
	b, err := json.Marshal(in)
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(b, &m); err != nil {
		t.Fatal(err)
	}
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	wantKeys := []string{"authenticated", "client", "connection", "displayName", "joinedAt", "media", "nameVerified", "peerId", "role"}
	if !reflect.DeepEqual(keys, wantKeys) {
		t.Errorf("PeerInfo keys = %v, want %v (avatar omitted when empty)", keys, wantKeys)
	}
	media := m["media"].(map[string]any)
	mediaKeys := make([]string, 0, len(media))
	for k := range media {
		mediaKeys = append(mediaKeys, k)
	}
	sort.Strings(mediaKeys)
	if want := []string{"audio", "hand", "hasAudio", "hasVideo", "privacy", "rec", "screen", "video"}; !reflect.DeepEqual(mediaKeys, want) {
		t.Errorf("PeerMedia keys = %v, want %v", mediaKeys, want)
	}
	var out PeerInfo
	if err := json.Unmarshal(b, &out); err != nil || !reflect.DeepEqual(in, out) {
		t.Errorf("round trip: %v\n%+v\n%+v", err, in, out)
	}
	in.Client = nil
	b, _ = json.Marshal(in)
	if strings.Contains(string(b), `"client"`) {
		t.Error("client must be omitted when nil")
	}
	pb, _ := json.Marshal(Point{X: 0.25, Y: 1})
	if string(pb) != `{"x":0.25,"y":1}` {
		t.Errorf("Point JSON = %s", pb)
	}
}

func TestGrammarDeviceClass(t *testing.T) {
	for _, d := range []DeviceClass{DeviceDesktop, DeviceMobile, DeviceTablet} {
		if !d.Valid() {
			t.Errorf("%q invalid", d)
		}
	}
	for _, d := range []DeviceClass{"", "tv", "Desktop", "phone"} {
		if d.Valid() {
			t.Errorf("%q accepted", d)
		}
	}
	b, _ := json.Marshal(PeerClient{Device: DeviceTablet})
	if string(b) != `{"device":"tablet"}` {
		t.Errorf("PeerClient JSON = %s", b)
	}
}

func TestGrammarPeerClientValidate(t *testing.T) {
	v := NewValidator().At("client")
	c := PeerClient{OS: "  macOS\u202e 15 ", Browser: "Chrome 131", Device: "mobile"}
	if err := c.Validate(v); err != nil {
		t.Fatal(err)
	}
	if c.OS != "macOS 15" {
		t.Errorf("OS not normalised: %q", c.OS)
	}
	empty := PeerClient{}
	if err := empty.Validate(v); err != nil {
		t.Errorf("empty client rejected: %v", err)
	}
	long := strings.Repeat("x", 65)
	for _, tc := range []struct {
		name  string
		c     PeerClient
		field string
	}{
		{"os too long", PeerClient{OS: long}, "/payload/client/os"},
		{"browser too long", PeerClient{Browser: long}, "/payload/client/browser"},
		{"device unknown", PeerClient{Device: DeviceClass("tv")}, "/payload/client/device"},
		{"os invalid utf8", PeerClient{OS: "a\xff"}, "/payload/client/os"},
	} {
		err := tc.c.Validate(v)
		if b := BodyOf(err); b.Code != CodeProtocolInvalidPayload || b.Field != tc.field {
			t.Errorf("%s: %+v", tc.name, b)
		}
	}
	ok := PeerClient{OS: strings.Repeat("x", 64), Browser: strings.Repeat("y", 64)}
	if err := ok.Validate(v); err != nil {
		t.Errorf("64-char values rejected: %v", err)
	}
}

// TestGrammarSpecDrift compares the exported grammars with the spec documents.
func TestGrammarSpecDrift(t *testing.T) {
	spec := t01SpecFile(t, "02-SIGNALING-PROTOCOL.md")
	i := strings.Index(spec, "**Reserved first path segments**")
	if i < 0 {
		t.Fatal("reserved list not found in 02 section 2.3")
	}
	para := spec[i:]
	para = para[strings.Index(para, "`api`"):]
	para = para[:strings.Index(para, "These are the top-level routes")]
	var want []string
	for _, m := range regexp.MustCompile("`([^`]+)`").FindAllStringSubmatch(para, -1) {
		want = append(want, m[1])
	}
	got := append([]string(nil), ReservedRoomIDs...)
	sort.Strings(want)
	sort.Strings(got)
	if !reflect.DeepEqual(got, want) {
		t.Errorf("ReservedRoomIDs differs from 02 section 2.3:\n go:   %v\n spec: %v", got, want)
	}

	// Patterns that the spec writes down verbatim.
	unescaped := func(p string) string { return strings.ReplaceAll(p, `\-`, "-") } // the spec writes the class dash bare
	for _, p := range []string{UUIDv7Pattern, ObjectIDPattern, AnnotationIDPattern, MessageTypePattern} {
		if !strings.Contains(spec, "`"+unescaped(p)+"`") {
			t.Errorf("pattern %s not found in spec 02", p)
		}
	}
	api := t01SpecFile(t, "04-REST-API-AND-INTEGRATIONS.yaml")
	if !strings.Contains(api, "pattern: '"+unescaped(RoomIDPattern)+"'") {
		t.Errorf("RoomIDPattern %s not found as a pattern in 04", RoomIDPattern)
	}
}
