package protocol

import "testing"

func TestPayloadsLobby(t *testing.T) {
	e := LobbyEntry{PeerID: t02Peer3, DisplayName: "Ann", WaitingSince: 1794825602000, Authenticated: true}
	t02Check[LobbyEntry](t, []t02Case{
		{"valid", t02Mut(t, e), "", ""},
		{"valid with avatar", t02Mut(t, e, "avatar", "https://example.com/a.webp"), "", ""},
		{"peerId invalid", t02Mut(t, e, "peerId", "x"), "/payload/peerId", ""},
		{"displayName empty", t02Mut(t, e, "displayName", ""), "/payload/displayName", ""},
		{"displayName 65", t02Mut(t, e, "displayName", t02Repeat("n", 65)), "/payload/displayName", ""},
		{"avatar unsafe", t02Mut(t, e, "avatar", "javascript:alert(1)"), "/payload/avatar", ""},
		{"waitingSince zero", t02Mut(t, e, "waitingSince", 0), "/payload/waitingSince", ""},
	})
	t02Check[LobbyWaiting](t, []t02Case{
		{"first in line", `{"position":1,"since":1794825602000}`, "", ""},
		{"position zero", `{"position":0,"since":1794825602000}`, "/payload/position", ""},
		{"position negative", `{"position":-1,"since":1794825602000}`, "/payload/position", ""},
		{"since zero", `{"position":1,"since":0}`, "/payload/since", ""},
	})
	t02Check[LobbyAdmitted](t, []t02Case{
		{"without by", `{}`, "", ""},
		{"with by", `{"by":"` + t02Peer1 + `"}`, "", ""},
		{"by invalid", `{"by":"x"}`, "/payload/by", ""},
	})
	t02Check[LobbyRejected](t, []t02Case{
		{"rejected", `{"reason":"rejected","by":"` + t02Peer1 + `"}`, "", ""},
		{"timeout", `{"reason":"timeout"}`, "", ""},
		{"room_closed", `{"reason":"room_closed"}`, "", ""},
		{"reason unknown", `{"reason":"banned"}`, "/payload/reason", ""},
		{"reason missing", `{}`, "/payload/reason", ""},
		{"by invalid", `{"reason":"rejected","by":"x"}`, "/payload/by", ""},
	})
	t02Check[LobbyList](t, []t02Case{
		{"entries", t02Mut(t, LobbyList{Entries: []LobbyEntry{e}}), "", ""},
		{"empty list", `{"entries":[]}`, "", ""},
		{"entries null", `{"entries":null}`, "/payload/entries", ""},
		{"entries missing", `{}`, "/payload/entries", ""},
		{"entry invalid", `{"entries":[{"peerId":"` + t02Peer3 + `","displayName":"A","waitingSince":1},{"peerId":"x","displayName":"A","waitingSince":1}]}`, "/payload/entries/1/peerId", ""},
	})
	t02Check[LobbyAccept](t, []t02Case{{"empty", `{}`, "", ""}})
	t02Check[LobbyReject](t, []t02Case{{"empty", `{}`, "", ""}})
	t02Check[LobbyAcceptAll](t, []t02Case{{"empty", `{}`, "", ""}})
	t02Check[LobbyRejectAll](t, []t02Case{{"empty", `{}`, "", ""}})
	t02Check[LobbySet](t, []t02Case{{"on", `{"enabled":true}`, "", ""}, {"off", `{"enabled":false}`, "", ""}, {"not a bool", `{"enabled":1}`, "-", ""}})
}
