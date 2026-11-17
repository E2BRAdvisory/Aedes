package protocol

import (
	"fmt"
	"testing"
)

const t02SDP = "v=0\r\no=- 4611731400430051336 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=group:BUNDLE 0 1\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n"

// t02SDPOfSize returns a "v=0" SDP of exactly n bytes.
func t02SDPOfSize(n int) string { return "v=0" + repeatStr("a", n-3) }

func t02Roles(n int) map[string]TransceiverRole {
	m := make(map[string]TransceiverRole, n)
	for i := 0; i < n; i++ {
		m[fmt.Sprint(i)] = TransceiverMic
	}
	return m
}

func TestPayloadsWebRTCOffer(t *testing.T) {
	o := WebRTCOffer{Gen: 1, SDP: t02SDP, Transceivers: map[string]TransceiverRole{"0": TransceiverMic, "1": TransceiverCam, "2": TransceiverScreen, "3": TransceiverScreenAudio}}
	t02Check[WebRTCOffer](t, []t02Case{
		{"valid", t02Mut(t, o), "", ""},
		{"valid ice restart with fpAuth", t02Mut(t, o, "iceRestart", true, "fpAuth", t02Token), "", ""},
		{"gen 4294967295", t02Mut(t, o, "gen", 4294967295), "", ""},
		{"gen zero", t02Mut(t, o, "gen", 0), "/payload/gen", ""},
		{"gen missing", t02Mut(t, o, "gen", t02Del{}), "/payload/gen", ""},
		{"gen negative", t02Mut(t, o, "gen", -1), "-", ""},
		{"gen over uint32", t02Mut(t, o, "gen", 4294967296), "-", ""},
		{"gen fractional", t02Mut(t, o, "gen", 1.5), "-", ""},

		{"sdp 60000 bytes", t02Mut(t, o, "sdp", t02SDPOfSize(60000)), "", ""},
		{"sdp 60001 bytes", t02Mut(t, o, "sdp", t02SDPOfSize(60001)), "/payload/sdp", CodeProtocolTooLarge},
		{"sdp empty", t02Mut(t, o, "sdp", ""), "/payload/sdp", ""},
		{"sdp missing", t02Mut(t, o, "sdp", t02Del{}), "/payload/sdp", ""},
		{"sdp does not start with v=0", t02Mut(t, o, "sdp", "o=- 1 2 IN IP4 127.0.0.1\r\nv=0\r\n"), "/payload/sdp", ""},
		{"sdp leading space", t02Mut(t, o, "sdp", " v=0\r\n"), "/payload/sdp", ""},
		{"sdp v=1", t02Mut(t, o, "sdp", "v=1\r\n"), "/payload/sdp", ""},
		{"sdp exactly v=0", t02Mut(t, o, "sdp", "v=0"), "", ""},
		{"sdp with NUL", t02Mut(t, o, "sdp", "v=0\r\na=\x00\r\n"), "/payload/sdp", ""},
		{"sdp with DEL", t02Mut(t, o, "sdp", "v=0\r\na=\x7f\r\n"), "/payload/sdp", ""},
		{"sdp with tab and LF", t02Mut(t, o, "sdp", "v=0\n\ta=x\n"), "", ""},

		{"transceivers missing", t02Mut(t, o, "transceivers", t02Del{}), "/payload/transceivers", ""},
		{"transceivers null", t02Mut(t, o, "transceivers", nil), "/payload/transceivers", ""},
		{"transceivers empty", t02Mut(t, o, "transceivers", map[string]string{}), "", ""},
		{"transceivers 16 entries", t02Mut(t, o, "transceivers", t02Roles(16)), "", ""},
		{"transceivers 17 entries", t02Mut(t, o, "transceivers", t02Roles(17)), "/payload/transceivers", ""},
		{"mid 32 bytes", t02Mut(t, o, "transceivers", map[string]string{repeatStr("m", 32): "mic"}), "", ""},
		{"mid 33 bytes", t02Mut(t, o, "transceivers", map[string]string{repeatStr("m", 33): "mic"}), "/payload/transceivers", ""},
		{"mid empty", t02Mut(t, o, "transceivers", map[string]string{"": "mic"}), "/payload/transceivers", ""},
		{"mid with a space", t02Mut(t, o, "transceivers", map[string]string{"a b": "mic"}), "/payload/transceivers", ""},
		{"role unknown", t02Mut(t, o, "transceivers", map[string]string{"0": "speaker"}), "/payload/transceivers/0", ""},
		{"role wrong case", t02Mut(t, o, "transceivers", map[string]string{"0": "Mic"}), "/payload/transceivers/0", ""},
		{"mid is escaped in the pointer", t02Mut(t, o, "transceivers", map[string]string{"a/b": "x"}), "/payload/transceivers/a~1b", ""},

		{"fpAuth 42 chars", t02Mut(t, o, "fpAuth", t02Token[:42]), "/payload/fpAuth", ""},
		{"fpAuth padded", t02Mut(t, o, "fpAuth", t02Token[:42]+"="), "/payload/fpAuth", ""},
		{"fpAuth not canonical", t02Mut(t, o, "fpAuth", t02Token[:42]+"B"), "/payload/fpAuth", ""},
		{"fpAuth empty is absent", t02Mut(t, o, "fpAuth", ""), "", ""},
	})
}

func TestPayloadsWebRTCAnswer(t *testing.T) {
	a := WebRTCAnswer{Gen: 2, SDP: t02SDP}
	t02Check[WebRTCAnswer](t, []t02Case{
		{"valid without transceivers", t02Mut(t, a), "", ""},
		{"valid with transceivers and fpAuth", t02Mut(t, a, "transceivers", map[string]string{"0": "mic", "1": "cam"}, "fpAuth", t02Token), "", ""},
		{"gen zero", t02Mut(t, a, "gen", 0), "/payload/gen", ""},
		{"sdp not v=0", t02Mut(t, a, "sdp", "answer"), "/payload/sdp", ""},
		{"sdp 60001 bytes", t02Mut(t, a, "sdp", t02SDPOfSize(60001)), "/payload/sdp", CodeProtocolTooLarge},
		{"sdp 60000 bytes", t02Mut(t, a, "sdp", t02SDPOfSize(60000)), "", ""},
		{"transceivers 17", t02Mut(t, a, "transceivers", t02Roles(17)), "/payload/transceivers", ""},
		{"transceivers 16", t02Mut(t, a, "transceivers", t02Roles(16)), "", ""},
		{"role unknown", t02Mut(t, a, "transceivers", map[string]string{"0": "x"}), "/payload/transceivers/0", ""},
		{"fpAuth invalid", t02Mut(t, a, "fpAuth", "x"), "/payload/fpAuth", ""},
	})
}

func TestPayloadsWebRTCIce(t *testing.T) {
	c := WebRTCIce{Gen: 1, Candidate: "candidate:842163049 1 udp 1677729535 203.0.113.7 51234 typ srflx raddr 0.0.0.0 rport 0 generation 0",
		SDPMid: t02Ptr("0"), SDPMLineIndex: t02Ptr(uint16(0)), UsernameFragment: "Xk4d"}
	t02Check[WebRTCIce](t, []t02Case{
		{"valid", t02Mut(t, c), "", ""},
		{"end of candidates", t02Mut(t, c, "candidate", ""), "", ""},
		{"minimal", `{"gen":1,"candidate":"candidate:1 1 udp 1 1.2.3.4 5 typ host"}`, "", ""},
		{"gen zero", t02Mut(t, c, "gen", 0), "/payload/gen", ""},
		{"candidate 1024 bytes", t02Mut(t, c, "candidate", repeatStr("c", 1024)), "", ""},
		{"candidate 1025 bytes", t02Mut(t, c, "candidate", repeatStr("c", 1025)), "/payload/candidate", ""},
		{"candidate with newline", t02Mut(t, c, "candidate", "candidate:1\r\na=evil"), "/payload/candidate", ""},
		{"sdpMid 32 bytes", t02Mut(t, c, "sdpMid", repeatStr("m", 32)), "", ""},
		{"sdpMid 33 bytes", t02Mut(t, c, "sdpMid", repeatStr("m", 33)), "/payload/sdpMid", ""},
		{"sdpMid with control", t02Mut(t, c, "sdpMid", "a\x00"), "/payload/sdpMid", ""},
		{"sdpMLineIndex 65535", t02Mut(t, c, "sdpMLineIndex", 65535), "", ""},
		{"sdpMLineIndex 65536", t02Mut(t, c, "sdpMLineIndex", 65536), "-", ""},
		{"sdpMLineIndex negative", t02Mut(t, c, "sdpMLineIndex", -1), "-", ""},
		{"usernameFragment 256 bytes", t02Mut(t, c, "usernameFragment", repeatStr("u", 256)), "", ""},
		{"usernameFragment 257 bytes", t02Mut(t, c, "usernameFragment", repeatStr("u", 257)), "/payload/usernameFragment", ""},
		{"usernameFragment with control", t02Mut(t, c, "usernameFragment", "a\nb"), "/payload/usernameFragment", ""},
	})
}

func TestPayloadsWebRTCRestart(t *testing.T) {
	var rows []t02Case
	for _, r := range []RestartReason{RestartICEFailed, RestartRebuild, RestartResync, RestartNoOffer, RestartFPMismatch} {
		rows = append(rows, t02Case{"reason " + string(r), fmt.Sprintf(`{"gen":3,"reason":%q}`, r), "", ""})
	}
	rows = append(rows,
		t02Case{"reason unknown", `{"gen":3,"reason":"because"}`, "/payload/reason", ""},
		t02Case{"reason missing", `{"gen":3}`, "/payload/reason", ""},
		t02Case{"gen zero", `{"gen":0,"reason":"rebuild"}`, "/payload/gen", ""},
		t02Case{"gen negative", `{"gen":-1,"reason":"rebuild"}`, "-", ""},
	)
	t02Check[WebRTCRestart](t, rows)
}
