package protocol

import "testing"

func TestPayloadsPeerStatus(t *testing.T) {
	t02Check[PeerStatus](t, []t02Case{
		{"audio", `{"media":{"audio":false}}`, "", ""},
		{"every flag", `{"media":{"hasAudio":true,"hasVideo":true,"audio":true,"video":true,"screen":false,"hand":true,"rec":false,"privacy":true}}`, "", ""},
		{"screen share started", `{"media":{"screen":true}}`, "", ""},
		{"empty media", `{"media":{}}`, "/payload/media", ""},
		{"media missing", `{}`, "/payload/media", ""},
		{"media is null", `{"media":null}`, "/payload/media", ""},
		{"unknown flags only", `{"media":{"mic":true}}`, "/payload/media", ""},
		{"flag not a bool", `{"media":{"audio":"yes"}}`, "-", ""},
	})
}

func TestPayloadsPeerRename(t *testing.T) {
	t02Check[PeerRename](t, []t02Case{
		{"name only", `{"displayName":"Ann"}`, "", ""},
		{"name and avatar", `{"displayName":"Ann","avatar":"https://example.com/a.webp"}`, "", ""},
		{"avatar data url", `{"displayName":"Ann","avatar":` + `"` + tinyImage("jpeg") + `"}`, "", ""},
		{"empty avatar clears it", `{"displayName":"Ann","avatar":""}`, "", ""},
		{"name empty", `{"displayName":""}`, "/payload/displayName", ""},
		{"name missing", `{}`, "/payload/displayName", ""},
		{"name 64", `{"displayName":"` + repeatStr("n", 64) + `"}`, "", ""},
		{"name 65", `{"displayName":"` + repeatStr("n", 65) + `"}`, "/payload/displayName", ""},
		{"avatar http", `{"displayName":"Ann","avatar":"http://example.com/a.png"}`, "/payload/avatar", ""},
		{"avatar svg", `{"displayName":"Ann","avatar":"data:image/svg+xml;base64,PHN2Zy8+"}`, "/payload/avatar", ""},
		{"avatar private ip", `{"displayName":"Ann","avatar":"https://192.168.1.1/a.png"}`, "/payload/avatar", ""},
	})
	// Identity never comes from the payload: unknown fields such as peerId are dropped on decode.
	var r PeerRename
	if err := t02Unmarshal(`{"displayName":"Ann","peerId":"`+t02Peer2+`","role":"host"}`, &r); err != nil {
		t.Fatal(err)
	}
	if err := r.Validate(NewValidator()); err != nil {
		t.Fatal(err)
	}
}

func TestPayloadsPeerInfo(t *testing.T) {
	p := t02PeerInfo(t02Peer1, 1794825600000)
	p.Avatar = "https://example.com/a.webp"
	p.Client = &PeerClient{OS: "macOS 15.1", Browser: "Chrome 131", Device: DeviceMobile}
	p.Authenticated, p.NameVerified = true, true
	t02Check[PeerInfo](t, []t02Case{
		{"valid", t02Mut(t, p), "", ""},
		{"valid without avatar or client", t02Mut(t, p, "avatar", t02Del{}, "client", t02Del{}), "", ""},
		{"reconnecting", t02Mut(t, p, "connection", "reconnecting"), "", ""},
		{"peerId not a uuid", t02Mut(t, p, "peerId", "x"), "/payload/peerId", ""},
		{"peerId v4", t02Mut(t, p, "peerId", t02UUID4), "/payload/peerId", ""},
		{"displayName empty", t02Mut(t, p, "displayName", ""), "/payload/displayName", ""},
		{"displayName 65", t02Mut(t, p, "displayName", repeatStr("n", 65)), "/payload/displayName", ""},
		{"avatar unsafe", t02Mut(t, p, "avatar", "http://example.com/a.png"), "/payload/avatar", ""},
		{"role unknown", t02Mut(t, p, "role", "admin"), "/payload/role", ""},
		{"role empty", t02Mut(t, p, "role", ""), "/payload/role", ""},
		{"client device unknown", t02Mut(t, p, "client.device", "tv"), "/payload/client/device", ""},
		{"client os 65", t02Mut(t, p, "client.os", repeatStr("o", 65)), "/payload/client/os", ""},
		{"joinedAt zero is not a Validate error", t02Mut(t, p, "joinedAt", 0), "", ""},
		{"joinedAt negative", t02Mut(t, p, "joinedAt", -1), "/payload/joinedAt", ""},
		{"connection unknown", t02Mut(t, p, "connection", "offline"), "/payload/connection", ""},
	})
}
