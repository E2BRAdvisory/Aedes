package signaling

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// Tests of the relays with server rules over the generic member path: captions, file metadata, the shared player and
// the geolocation (P2-T22). Real WebSocket clients, the real router, a real room manager. Helpers carry the t22 prefix.

const (
	t22Transfer = "00000000000000000000000000000001"
	t22ReqID    = "01893333-0000-7000-8000-0000000000a1"
)

// t22Late joins one more client and returns its snapshot.
// The members that were there are drained of the room.peer.joined it caused, so that they can assert silence.
func (x *t13) t22Late(roomID, name string, members ...*t09Client) protocol.RoomJoined {
	x.t.Helper()
	c := x.dial()
	c.join(roomID, name)
	j := jtDecode[protocol.RoomJoined](x.t, c.recvType("room.joined").Payload)
	for _, m := range members {
		m.recvType("room.peer.joined")
		m.sync()
	}
	return j
}

func TestCaptionsOverWebSocket(t *testing.T) {
	x := newT13(t)
	cs := x.room("room-a", "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]

	// a guest cannot ask for captions for everybody (the role is the hub's, not the payload's)
	b.wantFailure(b.send("caption.request_start", "room-a", "", protocol.CaptionRequestStart{Language: "it-IT", Engine: protocol.CaptionEngineWebSpeech}), protocol.CodeAuthForbidden)
	b.wantFailure(b.send("caption.stop", "room-a", "", map[string]any{}), protocol.CodeAuthForbidden)
	a.requireQuiet()
	c.requireQuiet()

	id := a.send("caption.request_start", "room-a", "", protocol.CaptionRequestStart{Language: "it-IT", Engine: protocol.CaptionEngineWebSpeech})
	a.recvAckOK(id)
	for _, cl := range []*t09Client{b, c} {
		env := cl.recvType("caption.request_start")
		if env.SenderID != a.w.PeerID || env.ID != id || jtDecode[protocol.CaptionRequestStart](t, env.Payload).Language != "it-IT" {
			t.Fatalf("copy = %+v", env)
		}
	}
	if j := x.t22Late("room-a", "Dave", cs...); j.Captions == nil || !j.Captions.Active || j.Captions.RequestedBy != a.w.PeerID {
		t.Fatalf("late joiner sees %+v", j.Captions)
	}

	// consent to the requester only, and the relay fallback to everybody else
	b.send("caption.consent", "room-a", a.w.PeerID, protocol.CaptionConsent{Accepted: true})
	if env := a.recvType("caption.consent"); env.SenderID != b.w.PeerID || !jtDecode[protocol.CaptionConsent](t, env.Payload).Accepted {
		t.Fatalf("consent = %+v", env)
	}
	c.requireQuiet()
	body, _ := json.Marshal(protocol.SpeechBody{Text: "ciao a tutti", Final: true, At: 1})
	b.send("caption.relay", "room-a", "", protocol.CaptionRelay{Body: body})
	for _, cl := range []*t09Client{a, c} {
		env := cl.recvType("caption.relay")
		if env.SenderID != b.w.PeerID || jtDecode[protocol.CaptionRelay](t, env.Payload).Body == nil {
			t.Fatalf("relay = %+v", env)
		}
	}
	b.requireQuiet()

	id = a.send("caption.stop", "room-a", "", map[string]any{})
	a.recvAckOK(id)
	b.recvType("caption.stop")
	if j := x.t22Late("room-a", "Eve", cs...); j.Captions != nil {
		t.Fatalf("a stopped state is replayed: %+v", j.Captions)
	}
}

func TestFileMetaOverWebSocket(t *testing.T) {
	x := newT13(t)
	cs := x.room("room-a", "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	meta := func(name string) json.RawMessage {
		raw, _ := json.Marshal(protocol.FileMeta{Name: name, Size: 10, Mime: "text/plain"})
		return raw
	}

	// the name rules are the protocol's: nothing reaches a recipient
	for _, bad := range []string{"a/b.txt", `a\b.txt`, "a?.txt", "a*.txt", "a|b.txt", "a:b.txt", `a"b.txt`, "a<b.txt", "a>b.txt", "a\x07b.txt"} {
		id := a.send("file.meta", "room-a", "", protocol.FileMetaMsg{TransferID: t22Transfer, Meta: meta(bad)})
		a.wantFailure(id, protocol.CodeFileInvalidName)
	}
	b.requireQuiet()

	id := a.send("file.meta", "room-a", "", protocol.FileMetaMsg{TransferID: t22Transfer, Meta: meta("notes.txt")})
	ack := a.recvAck(id)
	var res protocol.FileMetaResult
	if err := json.Unmarshal(ack.Result, &res); err != nil || !ack.OK || res.Delivered != 2 {
		t.Fatalf("ack = %+v result %s", ack, ack.Result)
	}
	for _, cl := range []*t09Client{b, c} {
		if env := cl.recvType("file.meta"); env.SenderID != a.w.PeerID || env.ID != id {
			t.Fatalf("copy = %+v", env)
		}
	}

	// the receiver cancels: to the sender only; the sender cancels: to the recipients of the meta
	b.send("file.receive_abort", "room-a", a.w.PeerID, protocol.FileReceiveAbort{TransferID: t22Transfer})
	if env := a.recvType("file.receive_abort"); env.SenderID != b.w.PeerID {
		t.Fatalf("receive_abort = %+v", env)
	}
	c.requireQuiet()
	a.send("file.abort", "room-a", "", protocol.FileAbort{TransferID: t22Transfer})
	b.recvType("file.abort")
	c.recvType("file.abort")
	a.requireQuiet()
}

func TestPlayerOverWebSocket(t *testing.T) {
	x := newT13(t)
	cs := x.room("room-a", "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]

	for _, u := range []string{"http://10.0.0.1/x.mp4", "http://localhost/x.mp4"} {
		a.wantFailure(a.send("player.open", "room-a", "", protocol.PlayerOpen{URL: u}), protocol.CodePlayerInvalidURL)
	}
	b.requireQuiet()
	x.clk.Advance(2 * time.Second) // the bucket of player.open is 1/s with a burst of 3

	const url = "https://example.com/talk.mp4"
	id := a.send("player.open", "room-a", "", protocol.PlayerOpen{URL: url})
	a.recvAckOK(id)
	for _, cl := range []*t09Client{b, c} {
		if env := cl.recvType("player.open"); env.SenderID != a.w.PeerID || jtDecode[protocol.PlayerOpen](t, env.Payload).URL != url {
			t.Fatalf("copy = %+v", env)
		}
	}
	if j := x.t22Late("room-a", "Dave", cs...); j.Player == nil || j.Player.URL != url || j.Player.OpenedBy != a.w.PeerID {
		t.Fatalf("late joiner sees %+v", j.Player)
	}

	// to one peer: no state change, nobody else hears
	id = b.send("player.close", "room-a", c.w.PeerID, map[string]any{})
	b.recvAckOK(id)
	if env := c.recvType("player.close"); env.TargetPeerID != c.w.PeerID {
		t.Fatalf("copy = %+v", env)
	}
	a.requireQuiet()

	id = c.send("player.close", "room-a", "", map[string]any{})
	c.recvAckOK(id)
	a.recvType("player.close")
	if j := x.t22Late("room-a", "Eve", cs...); j.Player != nil {
		t.Fatalf("closed player replayed: %+v", j.Player)
	}
}

func TestGeoOverWebSocket(t *testing.T) {
	x := newT13(t)
	cs := x.room("room-a", "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]

	// only a presenter may ask
	b.wantFailure(b.send("geo.request", "room-a", c.w.PeerID, protocol.GeoRequest{RequestID: t22ReqID}), protocol.CodeAuthForbidden)

	id := a.send("geo.request", "room-a", b.w.PeerID, protocol.GeoRequest{RequestID: t22ReqID})
	a.recvAckOK(id)
	if env := b.recvType("geo.request"); env.SenderID != a.w.PeerID || env.TargetPeerID != b.w.PeerID {
		t.Fatalf("request = %+v", env)
	}
	c.requireQuiet()

	pos := json.RawMessage(`{"lat":45.4642,"lon":9.19,"accuracy":12,"timestamp":1700000000000}`)
	// to the wrong requester: refused, and Carol hears nothing
	b.wantFailure(b.send("geo.grant", "room-a", c.w.PeerID, protocol.GeoGrant{RequestID: t22ReqID, Position: pos}), protocol.CodeGeoNoPendingRequest)
	c.requireQuiet()
	// Carol was never asked
	c.wantFailure(c.send("geo.grant", "room-a", a.w.PeerID, protocol.GeoGrant{RequestID: t22ReqID, Position: pos}), protocol.CodeGeoNoPendingRequest)
	a.requireQuiet()

	id = b.send("geo.grant", "room-a", a.w.PeerID, protocol.GeoGrant{RequestID: t22ReqID, Position: pos})
	b.recvAckOK(id)
	env := a.recvType("geo.grant")
	if env.SenderID != b.w.PeerID || !strings.Contains(string(env.Payload), "45.4642") {
		t.Fatalf("grant = %+v", env)
	}
	c.requireQuiet()
	// consumed
	b.wantFailure(b.send("geo.deny", "room-a", a.w.PeerID, protocol.GeoDeny{RequestID: t22ReqID, Reason: protocol.GeoDenied}), protocol.CodeGeoNoPendingRequest)
}

// The fallback abort of a transfer the server never saw (the offer went by DataChannel) carries a targetPeerId, and the
// dispatcher passes it on: only that member is told.
func TestFileMetaAbortWithATargetOverWebSocket(t *testing.T) {
	x := newT13(t)
	cs := x.room("room-a", "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	id := a.send("file.abort", "room-a", b.w.PeerID, protocol.FileAbort{TransferID: t22Transfer})
	env := b.recvType("file.abort")
	if env.ID != id || env.SenderID != a.w.PeerID || env.TargetPeerID != b.w.PeerID {
		t.Fatalf("copy = %+v", env)
	}
	c.requireQuiet()
	a.requireQuiet()
	// without a target and without a record nobody is told. The proof is ordered, not timed: the hub takes the events of a
	// connection in order, so when the copy of a second abort (with a target) has reached Bob, the first has been handled, and
	// anything it delivered would have reached Bob (or Carol) before it.
	first := a.send("file.abort", "room-a", "", protocol.FileAbort{TransferID: t22Transfer})
	second := a.send("file.abort", "room-a", b.w.PeerID, protocol.FileAbort{TransferID: t22Transfer})
	got := b.recvType("file.abort")
	if got.ID == first || got.ID != second {
		t.Fatalf("Bob's next abort has id %s, want the second (%s), not the first (%s)", got.ID, second, first)
	}
	c.requireQuiet()
}
