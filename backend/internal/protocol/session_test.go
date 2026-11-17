package protocol

import (
	"encoding/json"
	"strings"
	"testing"
)

func t02Hello() SessionHello {
	return SessionHello{
		Protocol:     ProtocolVersion{Major: 1, Minor: 0},
		Client:       ClientMeta{App: "aedes-web", Version: "1.0.0", OS: "macOS", OSVersion: "15.1", Browser: "Chrome", BrowserVersion: "131", Device: DeviceDesktop},
		Capabilities: []string{"e2ee-relay", "fp-auth"},
		Locale:       "it-IT",
	}
}

func TestPayloadsSessionHello(t *testing.T) {
	h := t02Hello()
	t02Check[SessionHello](t, []t02Case{
		{"valid", t02Mut(t, h), "", ""},
		{"valid minimal", `{"protocol":{"major":1,"minor":0},"client":{"app":"x","version":"1"}}`, "", ""},
		{"unsupported but well-formed major is not a validation error", t02Mut(t, h, "protocol.major", 2), "", ""},
		{"major negative", t02Mut(t, h, "protocol.major", -1), "/payload/protocol/major", ""},
		{"major too large", t02Mut(t, h, "protocol.minor", ProtocolVersionMax+1), "/payload/protocol/minor", ""},
		{"major is not a number", t02Mut(t, h, "protocol.major", "1"), "-", ""},
		{"app empty", t02Mut(t, h, "client.app", ""), "/payload/client/app", ""},
		{"app missing", t02Mut(t, h, "client.app", t02Del{}), "/payload/client/app", ""},
		{"app 32 code points", t02Mut(t, h, "client.app", repeatStr("a", 32)), "", ""},
		{"app 33 code points", t02Mut(t, h, "client.app", repeatStr("a", 33)), "/payload/client/app", ""},
		{"app 32 multi-byte code points", t02Mut(t, h, "client.app", repeatStr("è", 32)), "", ""},
		{"version empty", t02Mut(t, h, "client.version", ""), "/payload/client/version", ""},
		{"os 33", t02Mut(t, h, "client.os", repeatStr("o", 33)), "/payload/client/os", ""},
		{"osVersion 33", t02Mut(t, h, "client.osVersion", repeatStr("o", 33)), "/payload/client/osVersion", ""},
		{"browser 33", t02Mut(t, h, "client.browser", repeatStr("b", 33)), "/payload/client/browser", ""},
		{"browserVersion 33", t02Mut(t, h, "client.browserVersion", repeatStr("b", 33)), "/payload/client/browserVersion", ""},
		{"device tablet", t02Mut(t, h, "client.device", "tablet"), "", ""},
		{"device unknown", t02Mut(t, h, "client.device", "watch"), "/payload/client/device", ""},
		{"capabilities empty", t02Mut(t, h, "capabilities", make([]string, 0)), "", ""},
		{"capability empty", t02Mut(t, h, "capabilities", []string{"fp-auth", ""}), "/payload/capabilities/1", ""},
		{"capability 33 chars", t02Mut(t, h, "capabilities", []string{repeatStr("c", 33)}), "/payload/capabilities/0", ""},
		{"capability 32 chars", t02Mut(t, h, "capabilities", []string{repeatStr("c", 32)}), "", ""},
		{"locale zh-Hant-TW", t02Mut(t, h, "locale", "zh-Hant-TW"), "", ""},
		{"locale underscore", t02Mut(t, h, "locale", "it_IT"), "/payload/locale", ""},
		{"locale one letter", t02Mut(t, h, "locale", "i"), "/payload/locale", ""},
		{"locale 35 bytes", t02Mut(t, h, "locale", "en-"+repeatStr("a", 8)+"-"+repeatStr("b", 8)+"-"+repeatStr("c", 8)+"-abcde"), "", ""},
		{"locale 36 bytes", t02Mut(t, h, "locale", "en-"+repeatStr("a", 8)+"-"+repeatStr("b", 8)+"-"+repeatStr("c", 8)+"-abcdef"), "/payload/locale", ""},
		{"locale empty subtag", t02Mut(t, h, "locale", "en--US"), "/payload/locale", ""},
	})

	// 32 capabilities pass, 33 do not.
	caps := func(n int) []string {
		out := make([]string, n)
		for i := range out {
			out[i] = "cap" + string(rune('a'+i%26))
		}
		return out
	}
	t02Check[SessionHello](t, []t02Case{
		{"32 capabilities", t02Mut(t, h, "capabilities", caps(32)), "", ""},
		{"33 capabilities", t02Mut(t, h, "capabilities", caps(33)), "/payload/capabilities", ""},
	})
}

func TestPayloadsSessionHelloNormalises(t *testing.T) {
	var h SessionHello
	in := `{"protocol":{"major":1,"minor":0},"client":{"app":"  aedes\u202e-web ","version":"1.0\u200b.0"}}`
	if err := json.Unmarshal([]byte(in), &h); err != nil {
		t.Fatal(err)
	}
	if err := h.Validate(NewValidator()); err != nil {
		t.Fatal(err)
	}
	if h.Client.App != "aedes-web" || h.Client.Version != "1.0.0" {
		t.Errorf("not normalised: %q %q", h.Client.App, h.Client.Version)
	}
}

func TestPayloadsSessionResume(t *testing.T) {
	r := SessionResume{ResumeToken: t02Token, Protocol: ProtocolVersion{Major: 1}, Client: ClientMeta{App: "aedes-web", Version: "1.0.0"}, LastRecvID: t02Msg1}
	t02Check[SessionResume](t, []t02Case{
		{"valid", t02Mut(t, r), "", ""},
		{"valid without lastRecvId", t02Mut(t, r, "lastRecvId", t02Del{}), "", ""},
		{"token 42 chars", t02Mut(t, r, "resumeToken", t02Token[:42]), "/payload/resumeToken", ""},
		{"token 44 chars", t02Mut(t, r, "resumeToken", t02Token+"A"), "/payload/resumeToken", ""},
		{"token non-canonical last char", t02Mut(t, r, "resumeToken", t02Token[:42]+"B"), "/payload/resumeToken", ""},
		{"token standard alphabet", t02Mut(t, r, "resumeToken", t02Token[:42]+"+"), "/payload/resumeToken", ""},
		{"token padded", t02Mut(t, r, "resumeToken", t02Token[:42]+"="), "/payload/resumeToken", ""},
		{"token empty", t02Mut(t, r, "resumeToken", ""), "/payload/resumeToken", ""},
		{"token missing", t02Mut(t, r, "resumeToken", t02Del{}), "/payload/resumeToken", ""},
		{"protocol minor negative", t02Mut(t, r, "protocol.minor", -3), "/payload/protocol/minor", ""},
		{"client app empty", t02Mut(t, r, "client.app", ""), "/payload/client/app", ""},
		{"lastRecvId not a uuid", t02Mut(t, r, "lastRecvId", "abc"), "/payload/lastRecvId", ""},
		{"lastRecvId v4", t02Mut(t, r, "lastRecvId", t02UUID4), "/payload/lastRecvId", ""},
	})
}

func TestPayloadsSessionEmpty(t *testing.T) {
	t02Check[SessionPing](t, []t02Case{{"empty", `{}`, "", ""}, {"unknown keys are dropped", `{"x":1}`, "", ""}})
	t02Check[SessionICERefresh](t, []t02Case{{"empty", `{}`, "", ""}})
	t02Check[SessionTokenRefresh](t, []t02Case{{"empty", `{}`, "", ""}})
}

func t02Welcome() SessionWelcome {
	return SessionWelcome{
		SessionID: t02Peer2, PeerID: t02Peer1, ResumeToken: t02Token, ResumeGraceMs: 30000, ServerTime: 1794825600050,
		Protocol: ProtocolVersion{Major: 1}, Server: ServerMeta{Version: "1.0.0"},
		Identity: IdentitySummary{Kind: IdentityAnonymous},
		Features: Features{
			FileTransfer: FileFeature{Enabled: true, MaxBytes: 2147483648},
			Captions:     CaptionFeature{WebSpeech: true, Whisper: WhisperFeature{SegmentSeconds: 3}},
			Translation:  TranslationFeature{MaxChars: 1000, Languages: []TranslationLang{{Code: "en", Name: "English"}, {Code: "zh-TW", Name: "中文 (繁體)"}}},
			AI:           AIFeature{Enabled: true, Broadcast: true},
			Survey:       LinkFeature{}, Redirect: LinkFeature{},
		},
		Limits: DefaultLimits(),
		ICE: ICEConfig{
			Servers:         []ICEServer{{URLs: []string{"stun:turn.example.com:3478"}}},
			TransportPolicy: ICEPolicyAll, ExpiresAt: 1794868800000,
		},
		Heartbeat: HeartbeatConfig{PingIntervalMs: 15000, ClientIdleProbeMs: 20000, ClientProbeTimeoutMs: 10000},
	}
}

func TestPayloadsSessionWelcome(t *testing.T) {
	w := t02Welcome()
	t02Check[SessionWelcome](t, []t02Case{
		{"valid", t02Mut(t, w), "", ""},
		{"valid resumed with truncated replay", t02Mut(t, w, "resumed", true, "replayTruncated", true), "", ""},
		{"limits negative", t02Mut(t, w, "limits.pollMaxOptions", -1), "/payload/limits/pollMaxOptions", ""},
		{"heartbeat negative", t02Mut(t, w, "heartbeat.pingIntervalMs", -1), "/payload/heartbeat/pingIntervalMs", ""},
		{"resumeGraceMs negative", t02Mut(t, w, "resumeGraceMs", -1), "/payload/resumeGraceMs", ""},
		{"deprecation removeIn empty", t02Mut(t, w, "deprecations", []any{map[string]any{"type": "poll.list", "removeIn": ""}}), "/payload/deprecations/0/removeIn", ""},
		{"sessionId not a uuid", t02Mut(t, w, "sessionId", "x"), "/payload/sessionId", ""},
		{"peerId v4", t02Mut(t, w, "peerId", t02UUID4), "/payload/peerId", ""},
		{"resumeToken short", t02Mut(t, w, "resumeToken", "short"), "/payload/resumeToken", ""},
		{"serverTime negative", t02Mut(t, w, "serverTime", -1), "/payload/serverTime", ""},
		{"protocol major negative", t02Mut(t, w, "protocol.major", -1), "/payload/protocol/major", ""},
		{"server version empty", t02Mut(t, w, "server.version", ""), "/payload/server/version", ""},
		{"server node 64", t02Mut(t, w, "server.node", repeatStr("n", 64)), "", ""},
		{"identity kind unknown", t02Mut(t, w, "identity.kind", "root"), "/payload/identity/kind", ""},
		{"identity oidc authenticated", t02Mut(t, w, "identity.kind", "oidc", "identity.authenticated", true, "identity.displayName", "Zoë", "identity.nameLocked", true), "", ""},
		{"identity displayName 65", t02Mut(t, w, "identity.kind", "oidc", "identity.displayName", repeatStr("n", 65)), "/payload/identity/displayName", ""},
		{"translation languages null", t02Mut(t, w, "features.translation.languages", nil), "/payload/features/translation/languages", ""},
		{"translation languages empty", t02Mut(t, w, "features.translation.languages", []any{}), "", ""},
		{"survey https url", t02Mut(t, w, "features.survey.active", true, "features.survey.url", "https://example.com/s?x=1"), "", ""},
		{"survey internal http url is operator config", t02Mut(t, w, "features.survey.url", "http://intranet.local/s"), "", ""},
		{"limits maxWbObjectBytes 524288", t02Mut(t, w, "limits.maxWbObjectBytes", 524288), "", ""},
		{"limits maxEnvelopeBytes at read limit", t02Mut(t, w, "limits.maxEnvelopeBytes", 1064960), "", ""},
		{"ice servers null", t02Mut(t, w, "ice.servers", nil), "/payload/ice/servers", ""},
		{"ice transportPolicy relay", t02Mut(t, w, "ice.transportPolicy", "relay"), "", ""},
		{"ice transportPolicy unknown", t02Mut(t, w, "ice.transportPolicy", "none"), "/payload/ice/transportPolicy", ""},
		{"ice expiresAt negative", t02Mut(t, w, "ice.expiresAt", -1), "/payload/ice/expiresAt", ""},
		{"deprecation valid", t02Mut(t, w, "deprecations", []any{map[string]any{"type": "poll.list", "removeIn": "2.0", "note": "use poll.state"}}), "", ""},
		{"deprecation type malformed", t02Mut(t, w, "deprecations", []any{map[string]any{"type": "Poll List", "removeIn": "2.0"}}), "/payload/deprecations/0/type", ""},
	})
}

func TestPayloadsSessionWelcomeDefaultLimits(t *testing.T) {
	l := DefaultLimits()
	want := Limits{MaxEnvelopeBytes: 65536, MaxWbObjectBytes: 524288, ChatMaxChars: 4000, DisplayNameMax: 64, MaxParticipants: 8,
		PollMaxPerRoom: 20, PollMaxOptions: 10, BreakoutMaxRooms: 20, AckTimeoutMs: 10000}
	if l != want {
		t.Errorf("DefaultLimits = %+v, want %+v (02 section 4.2)", l, want)
	}
	if err := l.Validate(NewValidator()); err != nil {
		t.Errorf("default limits rejected: %v", err)
	}
	b, _ := json.Marshal(l)
	for _, key := range []string{"maxEnvelopeBytes", "maxWbObjectBytes", "chatMaxChars", "displayNameMax", "maxParticipants", "pollMaxPerRoom", "pollMaxOptions", "breakoutMaxRooms", "ackTimeoutMs"} {
		if !strings.Contains(string(b), `"`+key+`":`) {
			t.Errorf("Limits JSON lacks key %q: %s", key, b)
		}
	}
}

func TestPayloadsSessionICE(t *testing.T) {
	turn := ICEServer{
		URLs:       []string{"turn:turn.example.com:3478?transport=udp", "turns:turn.example.com:443?transport=tcp"},
		Username:   "1794868800:" + t02Peer1,
		Credential: "AAAAAAAAAAAAAAAAAAAAAAAAAAA=", // 20 zero bytes, standard base64
	}
	stun := ICEServer{URLs: []string{"stun:turn.example.com:3478"}}
	t02Check[ICEServer](t, []t02Case{
		{"valid turn", t02Mut(t, turn), "", ""},
		{"valid stun without credentials", t02Mut(t, stun), "", ""},
		{"valid stuns", t02Mut(t, stun, "urls", []string{"stuns:example.com:5349"}), "", ""},
		{"urls empty", t02Mut(t, stun, "urls", []string{}), "/payload/urls", ""},
		{"urls null", `{"urls":null}`, "/payload/urls", ""},
		{"16 urls", t02Mut(t, stun, "urls", t02StunURLs(16)), "", ""},
	})
}

func TestPayloadsSessionAPITokenGrant(t *testing.T) {
	g := APITokenGrant{APIToken: t02JWT, ExpiresAt: 1794826500000}
	t02Check[APITokenGrant](t, []t02Case{
		{"valid", t02Mut(t, g), "", ""},
		{"empty token", t02Mut(t, g, "apiToken", ""), "/payload/apiToken", ""},
		{"token 4096 bytes", t02Mut(t, g, "apiToken", "a."+repeatStr("b", 4092)+".c"), "", ""},
	})
}

func TestPayloadsSessionPongShutdownKicked(t *testing.T) {
	t02Check[SessionPong](t, []t02Case{
		{"valid", `{"serverTime":1794825600050}`, "", ""},
		{"negative", `{"serverTime":-1}`, "/payload/serverTime", ""},
	})

	sd := SessionShutdown{Reason: ShutdownRestart, Message: "back in a minute", ReconnectAfterMs: 2500}
	t02Check[SessionShutdown](t, []t02Case{
		{"valid", t02Mut(t, sd), "", ""},
		{"maintenance", t02Mut(t, sd, "reason", "maintenance"), "", ""},
		{"empty message", t02Mut(t, sd, "message", ""), "", ""},
		{"reason unknown", t02Mut(t, sd, "reason", "reboot"), "/payload/reason", ""},
		{"message 500", t02Mut(t, sd, "message", repeatStr("m", 500)), "", ""},
		{"message 501", t02Mut(t, sd, "message", repeatStr("m", 501)), "/payload/message", ""},
		{"reconnect 1000", t02Mut(t, sd, "reconnectAfterMs", 1000), "", ""},
		{"reconnect 999", t02Mut(t, sd, "reconnectAfterMs", 999), "/payload/reconnectAfterMs", ""},
		{"reconnect 5000", t02Mut(t, sd, "reconnectAfterMs", 5000), "", ""},
		{"reconnect 5001", t02Mut(t, sd, "reconnectAfterMs", 5001), "/payload/reconnectAfterMs", ""},
	})

	kk := SessionKicked{Kind: KickKindKick, By: t02Peer1, ByName: "Host", Reason: "spam"}
	t02Check[SessionKicked](t, []t02Case{
		{"valid kick", t02Mut(t, kk), "", ""},
		{"valid ban", t02Mut(t, kk, "kind", "ban", "banned", true), "", ""},
		{"valid eject_all", t02Mut(t, kk, "kind", "eject_all", "by", t02Del{}, "byName", t02Del{}), "", ""},
		{"valid duplicate", t02Mut(t, kk, "kind", "duplicate"), "", ""},
		{"kind unknown", t02Mut(t, kk, "kind", "shadowban"), "/payload/kind", ""},
		{"ban that fell back to a kick (banned false)", t02Mut(t, kk, "kind", "ban"), "", ""},
		{"kick marked banned", t02Mut(t, kk, "banned", true), "/payload/banned", ""},
		{"by not a uuid", t02Mut(t, kk, "by", "x"), "/payload/by", ""},
		{"byName 65", t02Mut(t, kk, "byName", repeatStr("n", 65)), "/payload/byName", ""},
		{"reason 200", t02Mut(t, kk, "reason", repeatStr("r", 200)), "", ""},
		{"reason 201", t02Mut(t, kk, "reason", repeatStr("r", 201)), "/payload/reason", ""},
	})
}

// TestPayloadsSessionPatterns keeps the patterns emitted for TypeScript equivalent to the Go validators.
func TestPayloadsSessionPatterns(t *testing.T) {
	grammarCross(t, "IsBase64URL32", Base64URL32Pattern, IsBase64URL32, nil,
		[]string{t02Token, t02Token[:42] + "B", t02Token[:42] + "w", t02Token[:42] + "8", t02Token[:42] + "9", "", t02Token + "A", t02Token[:42] + "-"},
		"AEIMQUYcgkosw048B9-_=+/ ")
	grammarCross(t, "IsBCP47Tag", BCP47TagPattern, IsBCP47Tag, func(s string) bool { return len(s) <= BCP47TagMaxLen },
		[]string{"it", "it-IT", "zh-Hant-TW", "en-", "-en", "e", "en--US", "x-private", "en-123456789", "", "eé", "en-US-"},
		"enit-ZHT01 _")
	for name, p := range map[string]string{"Base64URL32": Base64URL32Pattern, "BCP47Tag": BCP47TagPattern} {
		if !strings.HasPrefix(p, "^") || !strings.HasSuffix(p, "$") || strings.Contains(p, "(?") {
			t.Errorf("%s pattern %q must be anchored and free of (? syntax", name, p)
		}
	}
	if !strings.Contains(Base64URL32Pattern, `\-`) {
		t.Error("Base64URL32Pattern needs an escaped dash inside its class")
	}
}

// TestPayloadsSessionWelcomeInvariants: the rules that 02 does not write down are checked by CheckInvariants, not Validate.
func TestPayloadsSessionWelcomeInvariants(t *testing.T) {
	w := t02Welcome()
	t02CheckInv[SessionWelcome](t, []t02Case{
		{"valid", t02Mut(t, w), "", ""},
		{"truncated replay on a fresh session", t02Mut(t, w, "replayTruncated", true), "/payload/replayTruncated", ""},
		{"resumeGraceMs zero", t02Mut(t, w, "resumeGraceMs", 0), "/payload/resumeGraceMs", ""},
		{"server version 65", t02Mut(t, w, "server.version", repeatStr("v", 65)), "/payload/server/version", ""},
		{"anonymous cannot be authenticated", t02Mut(t, w, "identity.authenticated", true), "/payload/identity/authenticated", ""},
		{"fileTransfer maxBytes negative", t02Mut(t, w, "features.fileTransfer.maxBytes", -1), "/payload/features/fileTransfer/maxBytes", ""},
		{"whisper segmentSeconds negative", t02Mut(t, w, "features.captions.whisper.segmentSeconds", -1), "/payload/features/captions/whisper/segmentSeconds", ""},
		{"translation maxChars negative", t02Mut(t, w, "features.translation.maxChars", -5), "/payload/features/translation/maxChars", ""},
		{"language code invalid", t02Mut(t, w, "features.translation.languages.0.code", "en_US"), "/payload/features/translation/languages/0/code", ""},
		{"language name empty", t02Mut(t, w, "features.translation.languages.1.name", ""), "/payload/features/translation/languages/1/name", ""},
		{"survey javascript url", t02Mut(t, w, "features.survey.url", "javascript:alert(1)"), "/payload/features/survey/url", ""},
		{"redirect data url", t02Mut(t, w, "features.redirect.url", "data:text/html,x"), "/payload/features/redirect/url", ""},
		{"limits maxWbObjectBytes over R3", t02Mut(t, w, "limits.maxWbObjectBytes", 524289), "/payload/limits/maxWbObjectBytes", ""},
		{"limits maxWbObjectBytes zero", t02Mut(t, w, "limits.maxWbObjectBytes", 0), "/payload/limits/maxWbObjectBytes", ""},
		{"limits maxEnvelopeBytes over read limit", t02Mut(t, w, "limits.maxEnvelopeBytes", 1064961), "/payload/limits/maxEnvelopeBytes", ""},
		{"limits chatMaxChars over 4000", t02Mut(t, w, "limits.chatMaxChars", 4001), "/payload/limits/chatMaxChars", ""},
		{"limits displayNameMax over 64", t02Mut(t, w, "limits.displayNameMax", 65), "/payload/limits/displayNameMax", ""},
		{"limits breakoutMaxRooms over 20", t02Mut(t, w, "limits.breakoutMaxRooms", 21), "/payload/limits/breakoutMaxRooms", ""},
		{"limits maxParticipants zero", t02Mut(t, w, "limits.maxParticipants", 0), "/payload/limits/maxParticipants", ""},
		{"limits pollMaxOptions zero", t02Mut(t, w, "limits.pollMaxOptions", 0), "/payload/limits/pollMaxOptions", ""},
		{"limits ackTimeoutMs zero", t02Mut(t, w, "limits.ackTimeoutMs", 0), "/payload/limits/ackTimeoutMs", ""},
		{"heartbeat zero", t02Mut(t, w, "heartbeat.pingIntervalMs", 0), "/payload/heartbeat/pingIntervalMs", ""},
		{"deprecation removeIn malformed", t02Mut(t, w, "deprecations", []any{map[string]any{"type": "poll.list", "removeIn": "2"}}), "/payload/deprecations/0/removeIn", ""},
		{"deprecation field with control", t02Mut(t, w, "deprecations", []any{map[string]any{"type": "poll.list", "removeIn": "2.0", "field": "a\nb"}}), "/payload/deprecations/0/field", ""},
	})
}

// t02StunURLs returns n STUN URLs.
func t02StunURLs(n int) []string {
	out := make([]string, n)
	for i := range out {
		out[i] = "stun:example.com"
	}
	return out
}

// TestPayloadsSessionICEInvariants: rules that 02 does not write down are checked by CheckInvariants, not by Validate.
func TestPayloadsSessionICEInvariants(t *testing.T) {
	turn := ICEServer{
		URLs:       []string{"turn:turn.example.com:3478?transport=udp", "turns:turn.example.com:443?transport=tcp"},
		Username:   "1794868800:" + t02Peer1,
		Credential: "AAAAAAAAAAAAAAAAAAAAAAAAAAA=",
	}
	stun := ICEServer{URLs: []string{"stun:turn.example.com:3478"}}
	t02CheckInv[ICEServer](t, []t02Case{
		{"valid turn", t02Mut(t, turn), "", ""},
		{"valid stun", t02Mut(t, stun), "", ""},
		{"too many urls", t02Mut(t, stun, "urls", t02StunURLs(17)), "/payload/urls", ""},
		{"http scheme", t02Mut(t, stun, "urls", []string{"http://example.com"}), "/payload/urls/0", ""},
		{"javascript scheme", t02Mut(t, stun, "urls", []string{"javascript:alert(1)"}), "/payload/urls/0", ""},
		{"scheme without host", t02Mut(t, stun, "urls", []string{"turn:"}), "/payload/urls/0", ""},
		{"url with space", t02Mut(t, stun, "urls", []string{"stun:exa mple.com"}), "/payload/urls/0", ""},
		{"url too long", t02Mut(t, stun, "urls", []string{"stun:" + repeatStr("a", 512)}), "/payload/urls/0", ""},
		{"turn without username", t02Mut(t, turn, "username", t02Del{}), "/payload/username", ""},
		{"username without peer id", t02Mut(t, turn, "username", "1794868800"), "/payload/username", ""},
		{"username with a v4 peer id", t02Mut(t, turn, "username", "1794868800:"+t02UUID4), "/payload/username", ""},
		{"username with non-numeric expiry", t02Mut(t, turn, "username", "soon:"+t02Peer1), "/payload/username", ""},
		{"turn without credential", t02Mut(t, turn, "credential", t02Del{}), "/payload/credential", ""},
		{"credential is not base64", t02Mut(t, turn, "credential", "***"), "/payload/credential", ""},
		{"credential is not 20 bytes", t02Mut(t, turn, "credential", "AAAA"), "/payload/credential", ""},
		{"stun with credentials", t02Mut(t, stun, "username", "x", "credential", "y"), "/payload/username", ""},
	})
}

// TestPayloadsSessionAPITokenInvariants: rules that 02 does not write down are checked by CheckInvariants, not by Validate.
func TestPayloadsSessionAPITokenInvariants(t *testing.T) {
	g := APITokenGrant{APIToken: t02JWT, ExpiresAt: 1794826500000}
	t02CheckInv[APITokenGrant](t, []t02Case{
		{"valid", t02Mut(t, g), "", ""},
		{"token 4096 bytes", t02Mut(t, g, "apiToken", "a."+repeatStr("b", 4092)+".c"), "", ""},
		{"two segments", t02Mut(t, g, "apiToken", "aaa.bbb"), "/payload/apiToken", ""},
		{"empty segment", t02Mut(t, g, "apiToken", "aaa..ccc"), "/payload/apiToken", ""},
		{"space in token", t02Mut(t, g, "apiToken", "aaa.b b.ccc"), "/payload/apiToken", ""},
		{"token 4097 bytes", t02Mut(t, g, "apiToken", "a."+repeatStr("b", 4093)+".c"), "/payload/apiToken", ""},
		{"expiresAt zero", t02Mut(t, g, "expiresAt", 0), "/payload/expiresAt", ""},
	})
}
