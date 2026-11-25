package room_test

import (
	"encoding/json"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// P3-T13: a plaintext chat.relay of kind "gif" may only point at the GIF CDN allow-list
// (protocol.GIFMediaHosts), the list the GIF proxy and the CSP use. The tests of this file are
// named TestGifChat...

func gifChatBody(kind protocol.ChatKind, gifURL string) json.RawMessage {
	b, err := json.Marshal(protocol.ChatBody{
		MsgID: "01893333-0000-7000-8000-00000000abcd", Text: "gif", Kind: kind, GifURL: gifURL,
	})
	if err != nil {
		panic(err)
	}
	return b
}

func TestGifChatRelayChecksTheCDNAllowList(t *testing.T) {
	cdn := protocol.GIFMediaHosts()[0]
	for _, tc := range []struct {
		name string
		body json.RawMessage
		ok   bool
	}{
		{"allowed host", gifChatBody(protocol.ChatKindGif, "https://"+cdn+"/ii/1/g.gif"), true},
		{"upper-case host", gifChatBody(protocol.ChatKindGif, "https://"+"STATIC.KLIPY.COM"+"/ii/1/g.gif"), true},
		{"another host", gifChatBody(protocol.ChatKindGif, "https://media.example.com/g.gif"), false},
		{"look-alike suffix", gifChatBody(protocol.ChatKindGif, "https://"+cdn+".evil.example/g.gif"), false},
		{"look-alike prefix", gifChatBody(protocol.ChatKindGif, "https://evil-"+cdn+"/g.gif"), false},
		{"sub-domain", gifChatBody(protocol.ChatKindGif, "https://a."+cdn+"/g.gif"), false},
		{"credentials trick", gifChatBody(protocol.ChatKindGif, "https://"+cdn+"@evil.example/g.gif"), false},
		{"explicit port", gifChatBody(protocol.ChatKindGif, "https://"+cdn+":8443/g.gif"), false},
		{"plain http", gifChatBody(protocol.ChatKindGif, "http://"+cdn+"/g.gif"), false},
		{"no URL", gifChatBody(protocol.ChatKindGif, ""), false},
		{"text kind", rlPlain("hello", false), true},
		{"sealed (#clavis) body cannot be read", json.RawMessage(rlSealed), true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := newJT(t, room.Config{})
			hub := e.hub("room-a")
			cs := e.rlRoom(hub, "Alice", "Bob")
			m := rlMark(cs[1])
			o := e.rlSubmit(hub, cs[0], rlChat(cs[1].pid, nil, tc.body))
			if tc.ok {
				if o.Err != nil || rlDelivered(t, o) != 1 {
					t.Fatalf("refused: %+v", o.Err)
				}
				return
			}
			if o.Err == nil || o.Err.Code != protocol.CodeProtocolInvalidPayload || o.Err.Field != "/payload/body/gifUrl" {
				t.Fatalf("err = %+v, want protocol.invalid_payload on /payload/body/gifUrl", o.Err)
			}
			rlQuiet(t, cs[1:], m) // nothing was relayed
		})
	}
}

// A refused GIF is refused for the broadcast fallback (a recipient list) as well.
func TestGifChatRelayRefusedForTheRecipientList(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.rlRoom(hub, "Alice", "Bob", "Carol")
	m := rlMark(cs[1], cs[2])
	o := e.rlSubmit(hub, cs[0], rlChat("", rlIDs(cs[1], cs[2]), gifChatBody(protocol.ChatKindGif, "https://evil.example/g.gif")))
	if o.Err == nil || o.Err.Field != "/payload/body/gifUrl" {
		t.Fatalf("%+v", o.Err)
	}
	rlQuiet(t, cs[1:], m)
}
