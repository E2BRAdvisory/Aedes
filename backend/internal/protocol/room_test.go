package protocol

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

func t02Join() RoomJoin {
	return RoomJoin{
		DisplayName: "Zoë", ClientUUID: t02UUID4,
		Media:  PeerMedia{HasAudio: true, HasVideo: true, Audio: true},
		Client: PeerClient{OS: "macOS 15.1", Browser: "Chrome 131", Device: DeviceDesktop},
	}
}

func TestPayloadsRoomJoin(t *testing.T) {
	j := t02Join()
	t02Check[RoomJoin](t, []t02Case{
		{"valid", t02Mut(t, j), "", ""},
		{"valid minimal", `{"displayName":"A","clientUuid":"` + t02UUID4 + `","media":{},"client":{}}`, "", ""},
		{"valid with every optional", t02Mut(t, j, "avatar", tinyImage("webp"), "password", "s3cret", "breakoutTicket", t02JWT, "durationSec", 3600, "notify", true), "", ""},

		{"displayName empty", t02Mut(t, j, "displayName", ""), "/payload/displayName", ""},
		{"displayName missing", t02Mut(t, j, "displayName", t02Del{}), "/payload/displayName", ""},
		{"displayName whitespace only", t02Mut(t, j, "displayName", " \t \u200b "), "/payload/displayName", ""},
		{"displayName 64", t02Mut(t, j, "displayName", repeatStr("n", 64)), "", ""},
		{"displayName 65", t02Mut(t, j, "displayName", repeatStr("n", 65)), "/payload/displayName", ""},
		{"displayName 64 astral code points", t02Mut(t, j, "displayName", repeatStr("\U0001F600", 64)), "", ""},
		{"displayName 65 astral code points", t02Mut(t, j, "displayName", repeatStr("\U0001F600", 65)), "/payload/displayName", ""},
		{"displayName only a bidi override", t02Mut(t, j, "displayName", "\u202e"), "/payload/displayName", ""},
		{"displayName with newline is single line", t02Mut(t, j, "displayName", "a\nb"), "", ""},

		{"avatar https url", t02Mut(t, j, "avatar", "https://example.com/a.webp"), "", ""},
		{"avatar png data url", t02Mut(t, j, "avatar", tinyImage("png")), "", ""},
		{"avatar http url", t02Mut(t, j, "avatar", "http://example.com/a.png"), "/payload/avatar", ""},
		{"avatar svg data url", t02Mut(t, j, "avatar", "data:image/svg+xml;base64,PHN2Zy8+"), "/payload/avatar", ""},
		{"avatar javascript url", t02Mut(t, j, "avatar", "javascript:alert(1)"), "/payload/avatar", ""},
		{"avatar private ip literal", t02Mut(t, j, "avatar", "https://10.0.0.1/a.png"), "/payload/avatar", ""},
		{"avatar loopback", t02Mut(t, j, "avatar", "https://localhost/a.png"), "/payload/avatar", ""},
		{"avatar over 2048", t02Mut(t, j, "avatar", "https://example.com/"+repeatStr("a", 2040)), "/payload/avatar", ""},
		{"avatar data url with wrong magic", t02Mut(t, j, "avatar", "data:image/png;base64,AAAA"), "/payload/avatar", ""},

		{"clientUuid uppercase is any-case valid", t02Mut(t, j, "clientUuid", strings.ToUpper(t02UUID4)), "", ""},
		{"clientUuid missing", t02Mut(t, j, "clientUuid", t02Del{}), "/payload/clientUuid", ""},
		{"clientUuid not a uuid", t02Mut(t, j, "clientUuid", "not-a-uuid"), "/payload/clientUuid", ""},
		{"clientUuid with braces", t02Mut(t, j, "clientUuid", "{"+t02UUID4+"}"), "/payload/clientUuid", ""},
		{"clientUuid 100 chars", t02Mut(t, j, "clientUuid", t02UUID4+repeatStr("0", 64)), "/payload/clientUuid", ""},

		{"password 128 bytes", t02Mut(t, j, "password", repeatStr("p", 128)), "", ""},
		{"password 129 bytes", t02Mut(t, j, "password", repeatStr("p", 129)), "/payload/password", ""},
		{"password 64 two-byte chars is 128 bytes", t02Mut(t, j, "password", repeatStr("è", 64)), "", ""},
		{"password 65 two-byte chars is 130 bytes", t02Mut(t, j, "password", repeatStr("è", 65)), "/payload/password", ""},

		{"breakoutTicket 2048", t02Mut(t, j, "breakoutTicket", "a."+repeatStr("b", 2044)+".c"), "", ""},
		{"breakoutTicket 2049", t02Mut(t, j, "breakoutTicket", "a."+repeatStr("b", 2045)+".c"), "/payload/breakoutTicket", ""},
		{"breakoutTicket not a jwt", t02Mut(t, j, "breakoutTicket", "token"), "/payload/breakoutTicket", ""},
		{"breakoutTicket with space", t02Mut(t, j, "breakoutTicket", "a.b.c d"), "/payload/breakoutTicket", ""},

		{"client os 65", t02Mut(t, j, "client.os", repeatStr("o", 65)), "/payload/client/os", ""},
		{"client browser 65", t02Mut(t, j, "client.browser", repeatStr("b", 65)), "/payload/client/browser", ""},
		{"client device unknown", t02Mut(t, j, "client.device", "tv"), "/payload/client/device", ""},
		{"client device mobile", t02Mut(t, j, "client.device", "mobile"), "", ""},
		{"media is an object", t02Mut(t, j, "media", true), "-", ""},

		{"durationSec absent", t02Mut(t, j, "durationSec", t02Del{}), "", ""},
		{"durationSec 1", t02Mut(t, j, "durationSec", 1), "", ""},
		{"durationSec 359999", t02Mut(t, j, "durationSec", 359999), "", ""},
		{"durationSec 360000", t02Mut(t, j, "durationSec", 360000), "/payload/durationSec", ""},
		{"durationSec negative", t02Mut(t, j, "durationSec", -1), "/payload/durationSec", ""},
		{"durationSec fractional", t02Mut(t, j, "durationSec", 1.5), "-", ""},
		{"notify false", t02Mut(t, j, "notify", false), "", ""},
	})
}

func TestPayloadsRoomJoinNormalises(t *testing.T) {
	var a, b RoomJoin
	// "é" precomposed and decomposed, with a zero-width space and a RTL override mixed in.
	if err := json.Unmarshal([]byte(`{"displayName":"  Zé\u200bn\u202eo ","clientUuid":"`+t02UUID4+`"}`), &a); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal([]byte(`{"displayName":"Zéno","clientUuid":"`+t02UUID4+`"}`), &b); err != nil {
		t.Fatal(err)
	}
	if err := a.Validate(NewValidator()); err != nil {
		t.Fatal(err)
	}
	if err := b.Validate(NewValidator()); err != nil {
		t.Fatal(err)
	}
	if a.DisplayName != b.DisplayName || a.DisplayName != "Zéno" {
		t.Errorf("NFC-equivalent names differ: %q vs %q", a.DisplayName, b.DisplayName)
	}
	if a.Password != "" {
		t.Error("password must be untouched")
	}
	// The password is used verbatim: no trimming, no stripping.
	p := RoomJoin{DisplayName: "A", ClientUUID: t02UUID4, Password: "  pw\u200b "}
	if err := p.Validate(NewValidator()); err != nil || p.Password != "  pw\u200b " {
		t.Errorf("password was altered or rejected: %q %v", p.Password, err)
	}
}

func TestPayloadsRoomTimeLimitAndState(t *testing.T) {
	tl := TimeLimitState{DurationMs: 3600000, EndsAt: 1794829200000, RemainingMs: 3000000}
	t02Check[TimeLimitState](t, []t02Case{
		{"valid", t02Mut(t, tl), "", ""},
		{"reached", t02Mut(t, tl, "reached", true, "remainingMs", 0), "", ""},
		{"remaining negative", t02Mut(t, tl, "remainingMs", -1), "/payload/remainingMs", ""},
	})

	rs := RoomState{MaxParticipants: 8, CreatedAt: 1794825600000, HostID: t02Peer1, TimeLimit: &tl}
	t02Check[RoomState](t, []t02Case{
		{"valid", t02Mut(t, rs), "", ""},
		{"valid without host or limit", t02Mut(t, rs, "hostId", t02Del{}, "timeLimit", t02Del{}), "", ""},
		{"hostId invalid", t02Mut(t, rs, "hostId", "host"), "/payload/hostId", ""},
	})

	t02Check[TimeLimitEnded](t, []t02Case{
		{"valid", `{"graceMs":15000,"disconnectAt":1794829215000}`, "", ""},
		{"grace negative", `{"graceMs":-1,"disconnectAt":1794829215000}`, "/payload/graceMs", ""},
	})
}

func t02PeerInfo(id string, joinedAt int64) PeerInfo {
	return PeerInfo{PeerID: id, DisplayName: "Zoë", Role: RoleGuest, JoinedAt: joinedAt, Connection: ConnOnline,
		Media: PeerMedia{HasAudio: true}}
}

func t02Joined() RoomJoined {
	self := t02PeerInfo(t02Peer1, 1794825600000)
	self.Role = RoleHost
	self.Client = &PeerClient{OS: "macOS 15.1", Browser: "Chrome 131", Device: DeviceDesktop}
	return RoomJoined{
		RoomID: "progetto-alpha", MainRoomID: "progetto-alpha",
		Self:  self,
		Peers: []PeerInfo{t02PeerInfo(t02Peer2, 1794825601000), t02PeerInfo(t02Peer3, 1794825601000)},
		Room:  RoomState{MaxParticipants: 8, CreatedAt: 1794825600000, HostID: t02Peer1},
		ICE:   ICEConfig{Servers: []ICEServer{{URLs: []string{"stun:turn.example.com:3478"}}}, TransportPolicy: ICEPolicyAll, ExpiresAt: 1794868800000},
		Polls: []PollView{{
			ID: t03ID(1), Question: "Lunch?", Open: true, CreatedAt: 1794825650000, CreatorName: "Ann", IsMine: true, MyVote: 1, TotalVotes: 2,
			Options: []PollOptionView{{Text: "Pizza", Votes: 1, Voters: []string{"Ann"}}, {Text: "Sushi", Votes: 1, Voters: []string{"Bob"}}},
		}},
		Wb: WbMeta{Version: 7, ObjectCount: 3, BgColor: "#ffffff", Open: true},
		Annotations: AnnotationsState{
			Disabled: []string{t02Peer2},
			Shapes: []StoredShape{{
				ScreenOwnerID: t02Peer2, AnnotationID: "s1", DrawerID: t02Peer3,
				Shape: Sealable(`{"tool":"pencil","color":"#ff0000","width":0.01,"points":[{"x":0.1,"y":0.2},{"x":0.3,"y":0.4}]}`),
			}},
			Texts: []StoredText{{ScreenOwnerID: t02Peer2, AnnotationID: "t1", DrawerID: t02Peer3, Text: Sealable(t03Sealed)}},
		},
		Player:   &PlayerState{URL: "https://media.example.com/clip.mp4", OpenedBy: t02Peer1, OpenedAt: 1794825700000},
		Breakout: &BreakoutState{Active: true, IsManager: true, Now: 1794825800000, IsMain: true, EndsAt: 1794829400000, AllowReturn: true, Rooms: []BreakoutRoomView{{Index: 0, Name: "Room 1", Members: []BreakoutMember{{PeerID: t02Peer2, DisplayName: "Bob"}}}}},
		AIPolicy: AIPolicy{Enabled: true, BroadcastAllowed: true, PrivateAllowed: true, BroadcastProviders: []AIPolicyProvider{{ID: "ollama", Name: "Ollama", DefaultModel: "llama3", Models: []string{"llama3"}}}},
		APIToken: APITokenGrant{
			APIToken: t02JWT, ExpiresAt: 1794826500000,
		},
	}
}

func TestPayloadsRoomJoined(t *testing.T) {
	r := t02Joined()
	t02Check[RoomJoined](t, []t02Case{
		{"valid", t02Mut(t, r), "", ""},
		{"valid without peers", t02Mut(t, r, "peers", []any{}), "", ""},
		{"valid in a breakout room", t02Mut(t, r, "roomId", "progetto-alpha~b1-0123456789ab"), "", ""},
		{"valid with lobby for the host", t02Mut(t, r, "lobby", []any{map[string]any{"peerId": t02Peer3, "displayName": "Ann", "waitingSince": 1794825602000, "authenticated": false}}), "", ""},
		{"valid with captions and recording notice", t02Mut(t, r,
			"captions", map[string]any{"active": true, "language": "it-IT", "engine": "webspeech", "requestedBy": t02Peer1},
			"recordingNotice", map[string]any{"active": true, "text": "Recording"}), "", ""},

		{"roomId reserved", t02Mut(t, r, "roomId", "login", "mainRoomId", "login"), "/payload/roomId", CodeRoomInvalidID},
		{"roomId with double dot", t02Mut(t, r, "roomId", "a..b"), "/payload/roomId", CodeRoomInvalidID},
		{"mainRoomId is a breakout id", t02Mut(t, r, "mainRoomId", "progetto-alpha~b1-0123456789ab"), "/payload/mainRoomId", CodeRoomInvalidID},
		{"self invalid", t02Mut(t, r, "self.peerId", "me"), "/payload/self/peerId", ""},
		{"peers null", t02Mut(t, r, "peers", nil), "/payload/peers", ""},
		{"peer invalid", t02Mut(t, r, "peers.1.displayName", ""), "/payload/peers/1/displayName", ""},
		{"ice invalid", t02Mut(t, r, "ice.transportPolicy", "x"), "/payload/ice/transportPolicy", ""},
		{"polls null", t02Mut(t, r, "polls", nil), "/payload/polls", ""},
		{"valid without breakout, player and polls", t02Mut(t, r, "breakout", t02Del{}, "player", t02Del{}, "polls", []any{}), "", ""},
		{"poll invalid", t02Mut(t, r, "polls.0.question", ""), "/payload/polls/0/question", ""},
		{"poll anonymous with voters", t02Mut(t, r, "polls.0.anonymous", true), "/payload/polls/0/options/0/voters", ""},
		{"breakout invalid", t02Mut(t, r, "breakout.rooms.0.members.0.peerId", "x"), "/payload/breakout/rooms/0/members/0/peerId", ""},
		{"breakout room index", t02Mut(t, r, "breakout.rooms.0.index", 20), "/payload/breakout/rooms/0/index", ""},
		{"wb invalid", t02Mut(t, r, "wb.bgColor", "red"), "/payload/wb/bgColor", ""},
		{"wb over the object quota", t02Mut(t, r, "wb.objectCount", WbObjectsMax+1), "/payload/wb/objectCount", ""},
		{"annotations null lists", t02Mut(t, r, "annotations.shapes", nil), "/payload/annotations/shapes", ""},
		{"annotations bad owner", t02Mut(t, r, "annotations.disabled", []any{"x"}), "/payload/annotations/disabled/0", ""},
		{"annotations bad annotation id", t02Mut(t, r, "annotations.shapes.0.annotationId", "a b"), "/payload/annotations/shapes/0/annotationId", ""},
		{"annotations stored text is null", t02Mut(t, r, "annotations.texts.0.text", nil), "/payload/annotations/texts/0/text", ""},
		{"player invalid url", t02Mut(t, r, "player.url", "http://localhost/x.mp4"), "/payload/player/url", ""},
		{"player invalid opener", t02Mut(t, r, "player.openedBy", "x"), "/payload/player/openedBy", ""},
		{"aiPolicy providers null", t02Mut(t, r, "aiPolicy.broadcastProviders", nil), "/payload/aiPolicy/broadcastProviders", ""},
		{"aiPolicy models null", t02Mut(t, r, "aiPolicy.broadcastProviders.0.models", nil), "/payload/aiPolicy/broadcastProviders/0/models", ""},
		{"valid aiPolicy with provider names the spec does not restrict", t02Mut(t, r, "aiPolicy.broadcastProviders.0.defaultModel", "my model", "aiPolicy.broadcastProviders.0.models", []any{"my model", "other/model:7b"}, "aiPolicy.broadcastProviders.0.id", repeatStr("p", AIProviderIDMaxLen+1)), "", ""},
		{"valid with negative times and a counts mismatch (derived rules only)", t02Mut(t, r, "player.openedAt", -1, "breakout.now", -1, "polls.0.totalVotes", 9, "polls.0.myVote", 7), "", ""},
		{"valid annotation bodies of any size (derived rule only)", t02Mut(t, r, "annotations.texts.0.text", repeatStr("a", DefaultMessageMaxBytes)), "", ""},
		{"lobby entry invalid", t02Mut(t, r, "lobby", []any{map[string]any{"peerId": "x", "displayName": "Ann", "waitingSince": 1}}), "/payload/lobby/0/peerId", ""},
		{"captions invalid", t02Mut(t, r, "captions", map[string]any{"active": true, "language": "it", "engine": "x", "requestedBy": t02Peer1}), "/payload/captions/engine", ""},
		{"recordingNotice text too long", t02Mut(t, r, "recordingNotice", map[string]any{"active": true, "text": repeatStr("r", 301)}), "/payload/recordingNotice/text", ""},
	})
}

func TestPayloadsRoomDenied(t *testing.T) {
	d := RoomDenied{Reason: DenyLocked, Detail: "password_blocked", RetryAfterMs: 900000, LoginURL: "/login?next=%2Fprogetto-alpha"}
	t02Check[RoomDenied](t, []t02Case{
		{"valid", t02Mut(t, d), "", ""},
		{"valid minimal", `{"reason":"full"}`, "", ""},
		{"every reason is accepted", `{"reason":"invalid_room"}`, "", ""},
		{"reason unknown", t02Mut(t, d, "reason", "nope"), "/payload/reason", ""},
		{"reason missing", `{}`, "/payload/reason", ""},
		{"detail 64", t02Mut(t, d, "detail", repeatStr("d", 64)), "", ""},
		{"retryAfterMs negative", t02Mut(t, d, "retryAfterMs", -1), "/payload/retryAfterMs", ""},
		{"loginUrl absolute", t02Mut(t, d, "loginUrl", "https://evil.example/login"), "/payload/loginUrl", ""},
		{"loginUrl protocol relative", t02Mut(t, d, "loginUrl", "//evil.example/login"), "/payload/loginUrl", ""},
		{"loginUrl backslash", t02Mut(t, d, "loginUrl", "/\\evil.example"), "/payload/loginUrl", ""},
		{"loginUrl javascript", t02Mut(t, d, "loginUrl", "javascript:alert(1)"), "/payload/loginUrl", ""},
		{"loginUrl with space", t02Mut(t, d, "loginUrl", "/a b"), "/payload/loginUrl", ""},
	})
}

func TestPayloadsRoomMembershipPushes(t *testing.T) {
	t02Check[RoomPeerJoined](t, []t02Case{
		{"valid", t02Mut(t, RoomPeerJoined{Peer: t02PeerInfo(t02Peer2, 1794825601000)}), "", ""},
		{"peer invalid", t02Mut(t, RoomPeerJoined{Peer: t02PeerInfo(t02Peer2, 1794825601000)}, "peer.role", "root"), "/payload/peer/role", ""},
	})
	var rows []t02Case
	for _, r := range []LeaveReason{LeaveLeft, LeaveTimeout, LeaveKicked, LeaveBanned, LeaveEjected, LeaveMoved, LeaveTimeLimit, LeaveSuperseded, LeaveRoomClosed} {
		rows = append(rows, t02Case{"reason " + string(r), `{"peerId":"` + t02Peer2 + `","reason":"` + string(r) + `"}`, "", ""})
	}
	rows = append(rows,
		t02Case{"reason unknown", `{"peerId":"` + t02Peer2 + `","reason":"vanished"}`, "/payload/reason", ""},
		t02Case{"peerId invalid", `{"peerId":"x","reason":"left"}`, "/payload/peerId", ""},
	)
	t02Check[RoomPeerLeft](t, rows)

	mk := func(changes string) string { return `{"peerId":"` + t02Peer2 + `","changes":` + changes + `}` }
	t02Check[RoomPeerUpdated](t, []t02Case{
		{"displayName", mk(`{"displayName":"Ann"}`), "", ""},
		{"avatar cleared", mk(`{"avatar":""}`), "", ""},
		{"role", mk(`{"role":"presenter"}`), "", ""},
		{"media patch", mk(`{"media":{"audio":false}}`), "", ""},
		{"connection", mk(`{"connection":"reconnecting"}`), "", ""},
		{"peerId invalid", `{"peerId":"x","changes":{"role":"guest"}}`, "/payload/peerId", ""},
		{"displayName empty", mk(`{"displayName":""}`), "/payload/changes/displayName", ""},
		{"displayName 65", mk(`{"displayName":"` + repeatStr("n", 65) + `"}`), "/payload/changes/displayName", ""},
		{"avatar unsafe", mk(`{"avatar":"http://example.com/a.png"}`), "/payload/changes/avatar", ""},
		{"role unknown", mk(`{"role":"owner"}`), "/payload/changes/role", ""},
		{"connection unknown", mk(`{"connection":"offline"}`), "/payload/changes/connection", ""},
	})

	t02Check[RoomUpdated](t, []t02Case{
		{"locked", `{"locked":true,"by":"` + t02Peer1 + `","byName":"Host"}`, "", ""},
		{"locked false is a change", `{"locked":false}`, "", ""},
		{"hostId", `{"hostId":"` + t02Peer2 + `"}`, "", ""},
		{"joinLocked and lobbyEnabled", `{"joinLocked":true,"lobbyEnabled":false}`, "", ""},
		{"hostId invalid", `{"hostId":"x"}`, "/payload/hostId", ""},
		{"by invalid", `{"locked":true,"by":"x"}`, "/payload/by", ""},
		{"byName 65", `{"locked":true,"byName":"` + repeatStr("n", 65) + `"}`, "/payload/byName", ""},
	})
}

func TestPayloadsRoomControl(t *testing.T) {
	t02Check[RoomLeave](t, []t02Case{
		{"no reason", `{}`, "", ""},
		{"user", `{"reason":"user"}`, "", ""},
		{"breakout", `{"reason":"breakout"}`, "", ""},
		{"navigate", `{"reason":"navigate"}`, "", ""},
		{"unknown", `{"reason":"rage"}`, "/payload/reason", ""},
	})
	t02Check[RoomLock](t, []t02Case{
		{"valid", `{"password":"s3cret"}`, "", ""},
		{"128 bytes", `{"password":"` + repeatStr("p", 128) + `"}`, "", ""},
		{"empty", `{"password":""}`, "/payload/password", ""},
		{"missing", `{}`, "/payload/password", ""},
		{"129 bytes", `{"password":"` + repeatStr("p", 129) + `"}`, "/payload/password", ""},
	})
	t02Check[RoomUnlock](t, []t02Case{{"empty", `{}`, "", ""}})
	t02Check[RoomJoinLockSet](t, []t02Case{{"on", `{"enabled":true}`, "", ""}, {"off", `{"enabled":false}`, "", ""}, {"not a bool", `{"enabled":"yes"}`, "-", ""}})
	t02Check[RoomPasswordCheck](t, []t02Case{
		{"valid", `{"password":"pw"}`, "", ""},
		{"empty probe", `{"password":""}`, "", ""},
		{"128 bytes", `{"password":"` + repeatStr("p", 128) + `"}`, "", ""},
		{"129 bytes", `{"password":"` + repeatStr("p", 129) + `"}`, "/payload/password", ""},
	})
	t02Check[RoomPasswordCheckResult](t, []t02Case{
		{"locked and ok", `{"locked":true,"ok":true}`, "", ""},
		{"locked and wrong", `{"locked":true,"ok":false}`, "", ""},
		{"unknown room looks unlocked", `{"locked":false,"ok":false}`, "", ""},
	})
}

// TestPayloadsRoomNoStateLeak: the password only exists in the C to S structs and
// is never echoed by the room state the server builds.
func TestPayloadsRoomNoStateLeak(t *testing.T) {
	b, err := json.Marshal(t02Joined())
	if err != nil {
		t.Fatal(err)
	}
	for _, banned := range []string{"password", "clientUuid", "\"ip\""} {
		if strings.Contains(string(b), banned) {
			t.Errorf("room.joined JSON contains %q: %s", banned, b)
		}
	}
	var ce *CodedError
	j := t02Join()
	j.ClientUUID = ""
	if err := j.Validate(NewValidator()); !errors.As(err, &ce) || ce.Field != "/payload/clientUuid" {
		t.Errorf("clientUuid must be required: %v", err)
	}
}

// TestPayloadsRoomTimeLimitInvariants: rules that 02 does not write down are checked by CheckInvariants, not by Validate.
func TestPayloadsRoomTimeLimitInvariants(t *testing.T) {
	tl := TimeLimitState{DurationMs: 3600000, EndsAt: 1794829200000, RemainingMs: 3000000}
	t02CheckInv[TimeLimitState](t, []t02Case{
		{"valid", t02Mut(t, tl), "", ""},
		{"reached", t02Mut(t, tl, "reached", true, "remainingMs", 0), "", ""},
		{"duration zero", t02Mut(t, tl, "durationMs", 0), "/payload/durationMs", ""},
		{"duration over 99:59:59", t02Mut(t, tl, "durationMs", 359999*1000+1), "/payload/durationMs", ""},
		{"endsAt zero", t02Mut(t, tl, "endsAt", 0), "/payload/endsAt", ""},
		{"remaining over duration", t02Mut(t, tl, "remainingMs", 3600001), "/payload/remainingMs", ""},
		{"reached with time left", t02Mut(t, tl, "reached", true), "/payload/remainingMs", ""},
	})
}

// TestPayloadsRoomStateInvariants: rules that 02 does not write down are checked by CheckInvariants, not by Validate.
func TestPayloadsRoomStateInvariants(t *testing.T) {
	tl := TimeLimitState{DurationMs: 3600000, EndsAt: 1794829200000, RemainingMs: 3000000}
	rs := RoomState{MaxParticipants: 8, CreatedAt: 1794825600000, HostID: t02Peer1, TimeLimit: &tl}
	t02CheckInv[RoomState](t, []t02Case{
		{"valid", t02Mut(t, rs), "", ""},
		{"maxParticipants zero", t02Mut(t, rs, "maxParticipants", 0), "/payload/maxParticipants", ""},
		{"timeLimit invalid", t02Mut(t, rs, "timeLimit.durationMs", 0), "/payload/timeLimit/durationMs", ""},
		{"createdAt zero", t02Mut(t, rs, "createdAt", 0), "/payload/createdAt", ""},
	})
}

// TestPayloadsRoomTimeLimitEndedInvariants: rules that 02 does not write down are checked by CheckInvariants, not by Validate.
func TestPayloadsRoomTimeLimitEndedInvariants(t *testing.T) {

	t02CheckInv[TimeLimitEnded](t, []t02Case{
		{"valid", `{"graceMs":15000,"disconnectAt":1794829215000}`, "", ""},
		{"grace over an hour", `{"graceMs":3600001,"disconnectAt":1}`, "/payload/graceMs", ""},
		{"disconnectAt zero", `{"graceMs":15000,"disconnectAt":0}`, "/payload/disconnectAt", ""},
	})
}

// TestPayloadsRoomJoinedInvariants: rules that 02 does not write down are checked by CheckInvariants, not by Validate.
func TestPayloadsRoomJoinedInvariants(t *testing.T) {
	r := t02Joined()
	t02CheckInv[RoomJoined](t, []t02Case{
		{"valid", t02Mut(t, r), "", ""},
		{"valid in a breakout room", t02Mut(t, r, "roomId", "progetto-alpha~b1-0123456789ab"), "", ""},
		{"valid with lobby for the host", t02Mut(t, r, "lobby", []any{map[string]any{"peerId": t02Peer3, "displayName": "Ann", "waitingSince": 1794825602000, "authenticated": false}}), "", ""},
		{"mainRoomId differs from the room's main", t02Mut(t, r, "roomId", "progetto-alpha~b1-0123456789ab", "mainRoomId", "other"), "/payload/mainRoomId", ""},
		{"peer duplicates self", t02Mut(t, r, "peers.0.peerId", t02Peer1), "/payload/peers/0/peerId", ""},
		{"peers duplicated", t02Mut(t, r, "peers.1.peerId", t02Peer2), "/payload/peers/1/peerId", ""},
		{"peers out of order", t02Mut(t, r, "peers.0.joinedAt", 1794825609000), "/payload/peers/1/joinedAt", ""},
		{"room invalid", t02Mut(t, r, "room.maxParticipants", 0), "/payload/room/maxParticipants", ""},
		{"lobby sent to a guest", t02Mut(t, r, "self.role", "guest", "lobby", []any{map[string]any{"peerId": t02Peer3, "displayName": "Ann", "waitingSince": 1, "authenticated": false}}), "/payload/lobby", ""},
		{"apiToken invalid", t02Mut(t, r, "apiToken.apiToken", "x"), "/payload/apiToken/apiToken", ""},
		{"poll id is not a UUIDv7", t02Mut(t, r, "polls.0.id", "p1"), "/payload/polls/0/id", ""},
		{"poll myVote is not an option", t02Mut(t, r, "polls.0.myVote", 2), "/payload/polls/0/myVote", ""},
		{"poll creation time over the integer range", t02Mut(t, r, "polls.0.createdAt", float64(maxSafeInteger)*2), "/payload/polls/0/createdAt", ""},
		{"player open time negative", t02Mut(t, r, "player.openedAt", -1), "/payload/player/openedAt", ""},
		{"breakout time negative", t02Mut(t, r, "breakout.endsAt", -1), "/payload/breakout/endsAt", ""},
		{"aiPolicy provider id too long", t02Mut(t, r, "aiPolicy.broadcastProviders.0.id", repeatStr("p", AIProviderIDMaxLen+1)), "/payload/aiPolicy/broadcastProviders/0/id", ""},
		{"aiPolicy provider id empty", t02Mut(t, r, "aiPolicy.broadcastProviders.0.id", ""), "/payload/aiPolicy/broadcastProviders/0/id", ""},
		{"aiPolicy model too long", t02Mut(t, r, "aiPolicy.broadcastProviders.0.models", []any{repeatStr("m", AIModelMaxLen+1)}), "/payload/aiPolicy/broadcastProviders/0/models/0", ""},
		{"aiPolicy model name with a space is fine", t02Mut(t, r, "aiPolicy.broadcastProviders.0.defaultModel", "my model"), "", ""},
		{"annotation stored text too large", t02Mut(t, r, "annotations.texts.0.text", repeatStr("a", DefaultMessageMaxBytes)), "/payload/annotations/texts/0/text", CodeProtocolTooLarge},
		{"poll totalVotes differs from the votes", t02Mut(t, r, "polls.0.totalVotes", 5), "/payload/polls/0/totalVotes", ""},
	})
}

// TestPayloadsRoomDeniedInvariants: rules that 02 does not write down are checked by CheckInvariants, not by Validate.
func TestPayloadsRoomDeniedInvariants(t *testing.T) {
	d := RoomDenied{Reason: DenyLocked, Detail: "password_blocked", RetryAfterMs: 900000}
	t02CheckInv[RoomDenied](t, []t02Case{
		{"valid", t02Mut(t, d), "", ""},
		{"detail 64", t02Mut(t, d, "detail", repeatStr("d", 64)), "", ""},
		{"detail uppercase", t02Mut(t, d, "detail", "Password"), "/payload/detail", ""},
		{"detail 65", t02Mut(t, d, "detail", repeatStr("d", 65)), "/payload/detail", ""},
	})
}

// TestPayloadsRoomPeerUpdatedInvariants: rules that 02 does not write down are checked by CheckInvariants, not by Validate.
func TestPayloadsRoomPeerUpdatedInvariants(t *testing.T) {
	mk := func(changes string) string { return `{"peerId":"` + t02Peer2 + `","changes":` + changes + `}` }
	t02CheckInv[RoomPeerUpdated](t, []t02Case{
		{"one change", mk(`{"role":"guest"}`), "", ""},
		{"no change", mk(`{}`), "/payload/changes", ""},
		{"empty media patch", mk(`{"media":{}}`), "/payload/changes/media", ""},
	})
}

// TestPayloadsRoomUpdatedInvariants: rules that 02 does not write down are checked by CheckInvariants, not by Validate.
func TestPayloadsRoomUpdatedInvariants(t *testing.T) {

	t02CheckInv[RoomUpdated](t, []t02Case{
		{"one change", `{"locked":true}`, "", ""},
		{"nothing changed", `{"by":"` + t02Peer1 + `"}`, "/payload", ""},
	})
}
