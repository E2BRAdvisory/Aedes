package protocol

import (
	"reflect"
	"strings"
	"testing"
)

// TestPayloadsWireNames pins the JSON key of every field, and whether it is
// omitempty ("?"), to the Go sketches of 02 sections 4.2, 4.6 and 5.2-5.9. tygo
// generates the TypeScript from these tags, so a typo here is a contract break.
func TestPayloadsWireNames(t *testing.T) {
	for _, tc := range []struct {
		v    any
		keys string
	}{
		{SessionHello{}, "protocol client capabilities? locale?"},
		{ClientMeta{}, "app version os? osVersion? browser? browserVersion? device?"},
		{ProtocolVersion{}, "major minor"},
		{SessionResume{}, "resumeToken protocol client lastRecvId?"},
		{SessionWelcome{}, "sessionId peerId resumeToken resumeGraceMs resumed replayTruncated? serverTime protocol server identity features limits ice heartbeat deprecations?"},
		{ServerMeta{}, "version node?"},
		{IdentitySummary{}, "authenticated kind displayName? nameLocked presenterHint"},
		{Features{}, "lobby breakout polls whiteboard annotate editor fileTransfer captions translation ai gifSearch geo player recording ban e2eeRelay survey redirect hostProtected userAuth"},
		{FileFeature{}, "enabled maxBytes"},
		{CaptionFeature{}, "webSpeech whisper"},
		{WhisperFeature{}, "enabled segmentSeconds"},
		{TranslationFeature{}, "enabled maxChars languages"},
		{TranslationLang{}, "code name"},
		{AIFeature{}, "enabled broadcast byok"},
		{LinkFeature{}, "active url?"},
		{Limits{}, "maxEnvelopeBytes maxWbObjectBytes chatMaxChars displayNameMax maxParticipants pollMaxPerRoom pollMaxOptions breakoutMaxRooms ackTimeoutMs"},
		{ICEConfig{}, "servers transportPolicy expiresAt"},
		{ICEServer{}, "urls username? credential?"},
		{HeartbeatConfig{}, "pingIntervalMs clientIdleProbeMs clientProbeTimeoutMs"},
		{Deprecation{}, "type field? removeIn note?"},
		{APITokenGrant{}, "apiToken expiresAt"},
		{SessionPong{}, "serverTime"},
		{SessionShutdown{}, "reason message reconnectAfterMs"},
		{SessionKicked{}, "kind by? byName? reason? banned"},

		{RoomJoin{}, "displayName avatar? clientUuid password? breakoutTicket? media client durationSec? notify?"},
		{RoomJoined{}, "roomId mainRoomId resumed self peers room ice polls breakout? lobby? wb annotations player? captions? recordingNotice? aiPolicy apiToken"},
		{RoomState{}, "locked joinLocked lobbyEnabled maxParticipants hostId? timeLimit? createdAt"},
		{TimeLimitState{}, "durationMs endsAt remainingMs reached"},
		{RoomDenied{}, "reason detail? retryAfterMs? loginUrl?"},
		{RoomPeerJoined{}, "peer"},
		{RoomPeerLeft{}, "peerId reason"},
		{RoomPeerUpdated{}, "peerId changes"},
		{PeerChanges{}, "displayName? avatar? role? media? connection?"},
		{PeerMediaPatch{}, "hasAudio? hasVideo? audio? video? screen? hand? rec? privacy?"},
		{RoomUpdated{}, "locked? joinLocked? lobbyEnabled? hostId? by? byName?"},
		{RoomLeave{}, "reason?"},
		{RoomLock{}, "password"},
		{RoomUnlock{}, ""},
		{RoomJoinLockSet{}, "enabled"},
		{RoomPasswordCheck{}, "password"},
		{RoomPasswordCheckResult{}, "locked ok"},
		{TimeLimitEnded{}, "graceMs disconnectAt"},

		{LobbyEntry{}, "peerId displayName avatar? waitingSince authenticated"},
		{LobbyWaiting{}, "position since"},
		{LobbyAdmitted{}, "by?"},
		{LobbyRejected{}, "reason by?"},
		{LobbyList{}, "entries"},
		{LobbyAccept{}, ""}, {LobbyReject{}, ""}, {LobbyAcceptAll{}, ""}, {LobbyRejectAll{}, ""},
		{LobbySet{}, "enabled"},

		{PeerStatus{}, "media"},
		{PeerRename{}, "displayName avatar?"},

		{ModerationMute{}, ""}, {ModerationHide{}, ""}, {ModerationStopScreen{}, ""},
		{ModerationNoiseSuppression{}, "enabled"},
		{ModerationKick{}, "reason?"}, {ModerationBan{}, "reason?"}, {ModerationEjectAll{}, "reason?"},
		{ModerationRecordingNotice{}, "active text?"},
		{ModerationRoleSet{}, "role"},
		{ModerationResult{}, "affected banned?"},

		{WebRTCOffer{}, "gen sdp transceivers iceRestart? fpAuth?"},
		{WebRTCAnswer{}, "gen sdp transceivers? fpAuth?"},
		{WebRTCIce{}, "gen candidate sdpMid? sdpMLineIndex? usernameFragment?"},
		{WebRTCRestart{}, "gen reason"},

		{ChatBody{}, "msgId text kind private replyTo? gifUrl?"},
		{ChatRelay{}, "body recipients?"},
		{ChatRoomEmoji{}, "emoji shortcodes?"},

		{CaptionRequestStart{}, "language engine"},
		{CaptionStop{}, ""},
		{CaptionConsent{}, "accepted"},
		{SpeechBody{}, "text final lang? at"},
		{CaptionRelay{}, "body"},
		{CaptionState{}, "active language engine requestedBy"},
	} {
		rt := reflect.TypeOf(tc.v)
		var got []string
		for i := 0; i < rt.NumField(); i++ {
			name, opts, _ := strings.Cut(rt.Field(i).Tag.Get("json"), ",")
			if name == "" {
				t.Errorf("%s.%s has no json name", rt.Name(), rt.Field(i).Name)
			}
			if opts != "" && opts != "omitempty" {
				t.Errorf("%s.%s: unexpected json options %q", rt.Name(), rt.Field(i).Name, opts)
			}
			if opts == "omitempty" {
				name += "?"
			}
			got = append(got, name)
		}
		want := strings.Fields(tc.keys)
		if len(got) == 0 && len(want) == 0 {
			continue
		}
		if !reflect.DeepEqual(got, want) {
			t.Errorf("%s keys = %v, want %v", rt.Name(), got, want)
		}
	}

	// Sealable fields carry their TypeScript type for tygo.
	for _, tc := range []struct {
		v     any
		field string
		ts    string
	}{{ChatRelay{}, "Body", "Sealable<ChatBody>"}, {CaptionRelay{}, "Body", "Sealable<SpeechBody>"}} {
		f, _ := reflect.TypeOf(tc.v).FieldByName(tc.field)
		if got := f.Tag.Get("tstype"); got != tc.ts {
			t.Errorf("%T.%s tstype = %q, want %q", tc.v, tc.field, got, tc.ts)
		}
	}
}

// TestPayloadsEnumValues pins the string values of the union types to the spec.
func TestPayloadsEnumValues(t *testing.T) {
	for _, tc := range []struct {
		name string
		got  []string
		want []string
	}{
		{"IdentityKind", []string{string(IdentityAnonymous), string(IdentityHostUser), string(IdentityOIDC), string(IdentityPeerJWT)}, []string{"anonymous", "host_user", "oidc", "peer_jwt"}},
		{"ICETransportPolicy", []string{string(ICEPolicyAll), string(ICEPolicyRelay)}, []string{"all", "relay"}},
		{"ShutdownReason", []string{string(ShutdownRestart), string(ShutdownMaintenance)}, []string{"restart", "maintenance"}},
		{"KickKind", []string{string(KickKindKick), string(KickKindBan), string(KickKindEjectAll), string(KickKindDuplicate)}, []string{"kick", "ban", "eject_all", "duplicate"}},
		{"LeaveReason", []string{string(LeaveLeft), string(LeaveTimeout), string(LeaveKicked), string(LeaveBanned), string(LeaveEjected), string(LeaveMoved), string(LeaveTimeLimit), string(LeaveSuperseded), string(LeaveRoomClosed)},
			[]string{"left", "timeout", "kicked", "banned", "ejected", "moved", "time_limit", "superseded", "room_closed"}},
		{"RoomLeaveReason", []string{string(RoomLeaveUser), string(RoomLeaveBreakout), string(RoomLeaveNavigate)}, []string{"user", "breakout", "navigate"}},
		{"LobbyRejectReason", []string{string(LobbyRejectedByPresenter), string(LobbyRejectedTimeout), string(LobbyRejectedRoomClosed)}, []string{"rejected", "timeout", "room_closed"}},
		{"TransceiverRole", []string{string(TransceiverMic), string(TransceiverCam), string(TransceiverScreen), string(TransceiverScreenAudio)}, []string{"mic", "cam", "screen", "screen-audio"}},
		{"RestartReason", []string{string(RestartICEFailed), string(RestartRebuild), string(RestartResync), string(RestartNoOffer), string(RestartFPMismatch)}, []string{"ice_failed", "rebuild", "resync", "no_offer", "fp_mismatch"}},
		{"ChatKind", []string{string(ChatKindText), string(ChatKindGif), string(ChatKindFileRef), string(ChatKindAI)}, []string{"text", "gif", "file_ref", "ai"}},
		{"CaptionEngine", []string{string(CaptionEngineWebSpeech), string(CaptionEngineWhisper)}, []string{"webspeech", "whisper"}},
	} {
		if !reflect.DeepEqual(tc.got, tc.want) {
			t.Errorf("%s values = %v, want %v", tc.name, tc.got, tc.want)
		}
	}
}

// TestPayloadsZeroValuesNoPanic: Validate on a zero value (what a decoder yields for
// "{}") and with a nil Validator reports an error or accepts, and never panics.
func TestPayloadsZeroValuesNoPanic(t *testing.T) {
	roots := append([]reflect.Type(nil), t02OutboundRoots...)
	for _, s := range []any{RoomJoin{}, RoomLock{}, RoomPasswordCheck{}, SessionPing{}, SessionICERefresh{}, SessionTokenRefresh{},
		LobbyAccept{}, LobbyReject{}, LobbyAcceptAll{}, LobbyRejectAll{}, ModerationMute{}, ModerationHide{}, ModerationStopScreen{}, CaptionStop{}} {
		roots = append(roots, reflect.TypeOf(s))
	}
	checked := 0
	for _, rt := range roots {
		pv, ok := reflect.New(rt).Interface().(interface{ Validate(*Validator) error })
		if !ok {
			continue
		}
		checked++
		for _, v := range []*Validator{NewValidator(), nil} {
			func() {
				defer func() {
					if r := recover(); r != nil {
						t.Errorf("%s.Validate panicked on a zero value: %v", rt.Name(), r)
					}
				}()
				_ = pv.Validate(v)
				if ci, ok := pv.(interface{ CheckInvariants(*Validator) error }); ok {
					_ = ci.CheckInvariants(v)
				}
			}()
		}
	}
	if checked < 50 {
		t.Errorf("checked only %d types", checked)
	}
}
