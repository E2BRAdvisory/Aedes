package main

import (
	"io"
	"log/slog"
	"net/netip"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/observability"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/turn"
)

func t26Logger() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

// newRoomConfig: every key of room.* has its field, and the inverted ones are inverted.
func TestNewRoomConfigMapsEveryKey(t *testing.T) {
	cfg := config.Default()
	r := &cfg.Room
	r.MaxActiveRooms, r.HubQueue = 7, 77
	r.IdleTTL, r.ReaperInterval = config.Duration(3*time.Minute), config.Duration(5*time.Second)
	r.UniqueNames, r.ExposeClientInfo, r.FirstJoinerPresenter, r.HostReelection, r.BanEnabled = false, false, false, false, false
	r.LobbyDefault, r.SingleSessionPerIdentity = true, true
	r.BansMax = 9
	r.Annotations = config.AnnotationsConfig{MaxShapes: 11, MaxTexts: 12}
	r.TimeLimit, r.MaxDuration = config.Duration(time.Hour), config.Duration(2*time.Hour)
	r.Polls = config.PollsConfig{Max: 3, OptionsMax: 4}
	r.Whiteboard = config.WhiteboardConfig{MaxObjects: 13, MaxObjectBytes: 14, MaxBytes: 15}
	r.Breakout = config.BreakoutConfig{Enabled: false, MaxRooms: 6, MaxMinutes: 90}
	got := newRoomConfig(cfg)
	want := room.DefaultConfig()
	want.MaxActiveRooms, want.HubQueue = 7, 77
	want.IdleTTL, want.ReaperInterval = 3*time.Minute, 5*time.Second
	want.AllowDuplicateNames, want.HideClientInfo, want.NoFirstJoinerPresenter, want.NoHostReelection, want.NoBan = true, true, true, true, true
	want.LobbyDefault, want.SingleSessionPerIdentity = true, true
	want.BansMax = 9
	want.AnnotationShapesMax, want.AnnotationTextsMax = 11, 12
	want.TimeLimit, want.MaxDuration = time.Hour, 2*time.Hour
	want.PollsMax, want.PollOptionsMax = 3, 4
	want.WbObjectsMax, want.WbObjectBytesMax, want.WbRoomBytesMax = 13, 14, 15
	want.BreakoutDisabled, want.BreakoutMaxRooms, want.BreakoutMaxMinutes = true, 6, 90
	if got.CaptionLanguages != nil || len(got.CaptionLanguages) != 0 {
		t.Fatalf("CaptionLanguages has no key: %v", got.CaptionLanguages)
	}
	if !equalRoomConfig(got, want) {
		t.Fatalf("room.Config\n got %+v\nwant %+v", got, want)
	}
	// the defaults of the configuration are the defaults of the specification
	if d := newRoomConfig(config.Default()); d.ShutdownFlush != time.Second || d.AllowDuplicateNames || d.HideClientInfo || d.NoFirstJoinerPresenter || d.NoHostReelection || d.NoBan || d.LobbyDefault || d.BansMax != 500 || d.BreakoutDisabled || d.BreakoutMaxRooms != 20 || d.BreakoutMaxMinutes != 240 {
		t.Fatalf("default configuration: %+v", d)
	}
	if l := roomLimits(cfg); l.MaxParticipants != cfg.Room.MaxParticipants {
		t.Fatalf("limits: %+v", l)
	}
}

func equalRoomConfig(a, b room.Config) bool {
	a.CaptionLanguages, b.CaptionLanguages = nil, nil // slices are not comparable; both are nil here
	return a.MaxActiveRooms == b.MaxActiveRooms && a.IdleTTL == b.IdleTTL && a.ReaperInterval == b.ReaperInterval && a.HubQueue == b.HubQueue &&
		a.EventQueue == b.EventQueue && a.PanicLimit == b.PanicLimit && a.PanicWindow == b.PanicWindow && a.ShutdownFlush == b.ShutdownFlush &&
		a.SnapshotTimeout == b.SnapshotTimeout && a.AllowDuplicateNames == b.AllowDuplicateNames && a.HideClientInfo == b.HideClientInfo &&
		a.NoFirstJoinerPresenter == b.NoFirstJoinerPresenter && a.LobbyDefault == b.LobbyDefault && a.NoHostReelection == b.NoHostReelection &&
		a.BansMax == b.BansMax && a.NoBan == b.NoBan && a.LobbyMaxWait == b.LobbyMaxWait && a.AnnotationShapesMax == b.AnnotationShapesMax &&
		a.AnnotationTextsMax == b.AnnotationTextsMax && a.TimeLimit == b.TimeLimit && a.MaxDuration == b.MaxDuration &&
		a.SingleSessionPerIdentity == b.SingleSessionPerIdentity && a.PollsMax == b.PollsMax && a.PollOptionsMax == b.PollOptionsMax &&
		a.WbObjectsMax == b.WbObjectsMax && a.WbObjectBytesMax == b.WbObjectBytesMax && a.WbRoomBytesMax == b.WbRoomBytesMax &&
		a.BreakoutDisabled == b.BreakoutDisabled && a.BreakoutMaxRooms == b.BreakoutMaxRooms && a.BreakoutMaxMinutes == b.BreakoutMaxMinutes
}

// A collaborator that is not built is a nil interface, never a typed nil: the room then refuses what needs it (fail closed).
func TestNewRoomDepsFailsClosedWithoutCollaborators(t *testing.T) {
	a := &app{metrics: observability.New()}
	d := newRoomDeps(a, t26Logger(), nil)
	if d.Turn != nil || d.Passwords != nil || d.Attempts != nil || d.AI != nil || d.Tokens != nil {
		t.Fatalf("an unbuilt collaborator must stay nil: %+v", d)
	}
	a.ice = turn.NewIssuer(func() config.TURNConfig { return config.TURNConfig{} })
	a.roomPool = auth.NewBcryptWorkerPool(t.Context())
	t.Cleanup(a.roomPool.Close)
	a.roomAttempts = auth.NewAttemptLimiter()
	d = newRoomDeps(a, t26Logger(), nil)
	if d.Turn == nil || d.Passwords == nil || d.Attempts == nil {
		t.Fatalf("a built collaborator must reach the deps: %+v", d)
	}
	if _, ok := d.Turn.(room.ICEIssuer); !ok {
		t.Fatal("the TURN adapter must give the whole ICEConfig (force_relay)")
	}
}

// The adapter keeps turn.force_relay: room.joined carries the transport policy of the configuration.
func TestRoomICECarriesForceRelay(t *testing.T) {
	tc := config.TURNConfig{TURNURLs: []string{"turn:t.example.com:3478"}, Secret: "0123456789abcdef0123456789abcdef", CredentialTTL: config.Duration(time.Hour), ForceRelay: true}
	r := roomICE{turn.NewIssuer(func() config.TURNConfig { return tc })}
	cfg := r.ICE("peer-1", time.Unix(1_800_000_000, 0))
	if cfg.TransportPolicy != protocol.ICEPolicyRelay || len(cfg.Servers) != 1 || cfg.ExpiresAt == 0 {
		t.Fatalf("ICE: %+v", cfg)
	}
	if servers, exp := r.Issue("peer-1", time.Unix(1_800_000_000, 0)); len(servers) != 1 || exp.IsZero() {
		t.Fatalf("Issue: %v %v", servers, exp)
	}
}

// The profile of the peer is held while the consumers handle PeerJoined and dropped right after: a peer that has already
// left the member snapshot is still described to the webhook and to the email alert, and nothing is kept afterwards.
// Mutation: leave `a.events.held = a.facts` out (the consumers see nothing).
func TestJoinFactsAreHeldWhileTheEventIsHandled(t *testing.T) {
	held := newJoinFacts()
	src := &memberSource{held: held, members: func(room.RoomID, room.PeerID) (room.MemberInfo, bool) { return room.MemberInfo{}, false }} // already gone
	notify := true
	mi := room.MemberInfo{Peer: "p1", Name: "Alice", ClientUUID: "u-1", Role: protocol.RoleHost, IP: netip.MustParseAddr("8.8.8.8"), Notify: &notify,
		Media:  protocol.PeerMedia{HasAudio: true, Audio: true},
		Client: protocol.PeerClient{OS: "macOS 15.1", Browser: "Chrome 131", Device: protocol.DeviceDesktop}}
	var seenFacts peerFacts
	var seenOK bool
	var seenJoin map[string]any
	consumer := sinkFunc(func(e room.Event) {
		if _, ok := e.(room.PeerJoined); !ok {
			return
		}
		seenFacts, seenOK = src.PeerFacts("", "p1")
		if d, ok := src.PeerJoin("", "p1"); ok {
			seenJoin = d.PeerInfo
		}
	})
	f := newFanoutSink(nil, namedSink{"consumer", consumer})
	f.held = held
	f.Publish(room.PeerJoined{Peer: "p1", Member: mi}) // the event of a zero room id: the key of the store is (room, peer)
	if !seenOK || seenFacts.Name != "Alice" || seenFacts.IP != mi.IP || seenFacts.OS != "macOS 15.1" || seenFacts.Notify == nil || !*seenFacts.Notify {
		t.Fatalf("facts during the delivery: %+v %v", seenFacts, seenOK)
	}
	if seenJoin["browserName"] != "Chrome" || seenJoin["osVersion"] != "15.1" || seenJoin["isDesktopDevice"] != true {
		t.Fatalf("peer_info: %v", seenJoin)
	}
	if held.len() != 0 {
		t.Fatal("the profile outlived the delivery")
	}
	if _, ok := src.PeerFacts("", "p1"); ok {
		t.Fatal("facts of a peer that left and was delivered")
	}
}

func TestWebhookPeerInfoAndAvatar(t *testing.T) {
	for _, tc := range []struct{ in, name, ver string }{
		{"Chrome 131", "Chrome", "131"}, {"Mac OS X 10.15", "Mac OS X", "10.15"}, {"Linux", "Linux", ""}, {"", "", ""}, {"Safari x", "Safari x", ""},
	} {
		if n, v := splitVersion(tc.in); n != tc.name || v != tc.ver {
			t.Errorf("splitVersion(%q) = %q,%q", tc.in, n, v)
		}
	}
	if webhookPeerInfo(protocol.PeerClient{}) != nil {
		t.Error("no client info: no peer_info")
	}
	if webhookAvatar("") != false || webhookAvatar("https://x/a.png") != "https://x/a.png" || webhookAvatar("data:image/png;base64,AAAA") != true {
		t.Error("peer_avatar")
	}
}

func TestRoomInfoOfABreakoutNamesItsParent(t *testing.T) {
	s := &memberSource{}
	d, ok := s.RoomInfo("main~b1-0123456789ab")
	if !ok || d.ParentRoomID == nil || *d.ParentRoomID != "main" {
		t.Fatalf("breakout: %+v", d)
	}
	if d, _ := s.RoomInfo("main"); d.ParentRoomID != nil {
		t.Fatalf("main room: %+v", d)
	}
}

// session.welcome follows the configuration: the features, the limits, the catalogue.
func TestWelcomeSourceFollowsTheConfiguration(t *testing.T) {
	write := func(body string) *config.Live {
		p := filepath.Join(t.TempDir(), "c.yaml")
		if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		live, _, err := config.NewLive(p, []string{"AEDES_AUTH_SECRET=" + randomSecret(t)}, config.Flags{})
		if err != nil {
			t.Fatal(err)
		}
		return live
	}
	pol := protocol.AIPolicy{}
	w := &welcomeSource{live: write("room:\n  max_participants: 5\n  ban_enabled: false\n  breakout: {enabled: false, max_rooms: 5, max_minutes: 60}\nsurvey:\n  enabled: true\n  url: https://survey.example.com/x\n"),
		ice: turn.NewIssuer(func() config.TURNConfig { return config.TURNConfig{} }), policy: func() protocol.AIPolicy { return pol }}
	f, l := w.Features(), w.Limits()
	if f.Ban || f.Breakout || !f.Survey.Active || f.Survey.URL != "https://survey.example.com/x" || f.AI.Enabled || f.GifSearch || f.HostProtected {
		t.Fatalf("features: %+v", f)
	}
	if f.Translation.Languages == nil || len(f.Translation.Languages) != 35 || f.Translation.MaxChars != 1000 || f.FileTransfer.MaxBytes != protocol.FileBytesMaxDefault {
		t.Fatalf("catalogue / limits of features: %+v", f)
	}
	if l.MaxParticipants != 5 || l.BreakoutMaxRooms != 5 {
		t.Fatalf("limits: %+v", l)
	}
	pol = protocol.AIPolicy{Enabled: true, BroadcastAllowed: true}
	if g := w.Features(); !g.AI.Enabled || !g.AI.Broadcast {
		t.Fatalf("the AI policy is read at every call: %+v", g.AI)
	}
}
