package room_test

import (
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/room/roomtest"
)

// Tests of the shared player (P2-T22, player.go).

func pyOpen(url string, target room.PeerID) func(room.MemberCmd) room.Command {
	return func(b room.MemberCmd) room.Command {
		return room.PlayerOpenCmd{MemberCmd: b, Target: target, Open: protocol.PlayerOpen{URL: url}}
	}
}

func pyClose(target room.PeerID) func(room.MemberCmd) room.Command {
	return func(b room.MemberCmd) room.Command { return room.PlayerCloseCmd{MemberCmd: b, Target: target} }
}

const pyURL = "https://www.youtube.com/watch?v=abc&t=10"

// player.open to the room is stored, the others get a copy (not the sender) and a late joiner sees the player.
func TestPlayerOpenStoresStateAndTellsTheOthers(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.t22Room(hub, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	m := rlMark(a, b, c)

	o := e.t22Request(hub, b, pyOpen(pyURL, ""))
	t22OK(t, o)
	for i, cl := range []*jtClient{a, c} {
		env := t22One(t, cl, m[[]int{0, 2}[i]], "player.open")
		if env.SenderID != string(b.pid) || env.ID != o.ID || env.TargetPeerID != "" || jtDecode[protocol.PlayerOpen](t, env.Payload).URL != pyURL {
			t.Fatalf("%s copy = %+v %s", cl.join.DisplayName, env, env.Payload)
		}
	}
	if got := rlSince(t, b, m[1]); len(got) != 1 || got[0].AckOf != o.ID {
		t.Fatalf("the sender got %v, want its ack only", jtTypes(t, b.conn)[m[1]:])
	}
	j := e.t22Late(hub, "Dave")
	if j.Player == nil || j.Player.URL != pyURL || j.Player.OpenedBy != string(b.pid) || j.Player.OpenedAt != roomtest.Epoch.UnixMilli() {
		t.Fatalf("late joiner sees %+v", j.Player)
	}
}

// An unsafe URL is player.invalid_url, nothing is stored and nobody hears of it (the hub checks again what the router
// checked, because the state is replayed to every later joiner).
func TestPlayerOpenRejectsUnsafeURLs(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.t22Room(hub, "Alice", "Bob")
	a, b := cs[0], cs[1]
	t22OK(t, e.t22Request(hub, a, pyOpen("https://example.com/ok.mp4", "")))
	m := rlMark(b)
	for _, u := range []string{
		"http://10.0.0.1/x.mp4", "http://localhost/x.mp4", "http://127.0.0.1/x.mp4", "http://[::1]/x.mp4",
		"http://169.254.169.254/latest", "http://192.168.1.2:8080/a.webm", "ftp://example.com/a.mp4",
		"javascript:alert(1)", "https://user:pw@example.com/a.mp4", "", "https://example.com/" + string(make([]byte, 2100)),
	} {
		o := e.t22Request(hub, a, pyOpen(u, ""))
		t22Want(t, o, protocol.CodePlayerInvalidURL)
		if o.Err.Field != "/payload/url" {
			t.Fatalf("%q: field = %q", u, o.Err.Field)
		}
		t22Want(t, e.t22Request(hub, a, pyOpen(u, b.pid)), protocol.CodePlayerInvalidURL) // also "to one peer"
	}
	rlQuiet(t, []*jtClient{b}, m)
	if j := e.t22Late(hub, "Dave"); j.Player == nil || j.Player.URL != "https://example.com/ok.mp4" {
		t.Fatalf("the state changed: %+v", j.Player)
	}
}

// "Share to one peer": the copy names the target, nobody else hears of it, and no state is kept.
func TestPlayerShareToOnePeerHasNoState(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.t22Room(hub, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	m := rlMark(a, b, c)
	o := e.t22Request(hub, a, pyOpen(pyURL, b.pid))
	t22OK(t, o)
	env := t22One(t, b, m[1], "player.open")
	if env.SenderID != string(a.pid) || env.TargetPeerID != string(b.pid) || env.ID != o.ID {
		t.Fatalf("copy = %+v", env)
	}
	rlQuiet(t, []*jtClient{c}, []int{m[2]})
	if j := e.t22Late(hub, "Dave"); j.Player != nil {
		t.Fatalf("a targeted open left a state: %+v", j.Player)
	}
	t22Want(t, e.t22Request(hub, a, pyOpen(pyURL, a.pid)), protocol.CodePeerSelfTarget)
	if err := e.leave(hub, c, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	t22Want(t, e.t22Request(hub, a, pyOpen(pyURL, c.pid)), protocol.CodePeerNotFound)
}

// player.close to the room clears the state and is pushed to the others; a targeted close touches no state.
func TestPlayerCloseClearsTheState(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.t22Room(hub, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	t22OK(t, e.t22Request(hub, a, pyOpen(pyURL, "")))

	m := rlMark(a, b, c)
	t22OK(t, e.t22Request(hub, c, pyClose(b.pid))) // to one peer: the room player stays open
	t22One(t, b, m[1], "player.close")
	rlQuiet(t, []*jtClient{a}, []int{m[0]})
	if j := e.t22Late(hub, "Dave"); j.Player == nil {
		t.Fatal("a targeted close cleared the room player")
	}

	m = rlMark(a, b, c)
	o := e.t22Request(hub, c, pyClose(""))
	t22OK(t, o)
	for i, cl := range []*jtClient{a, b} {
		env := t22One(t, cl, m[i], "player.close")
		if env.SenderID != string(c.pid) || env.ID != o.ID || string(env.Payload) != "{}" {
			t.Fatalf("copy = %+v", env)
		}
	}
	if j := e.t22Late(hub, "Eve"); j.Player != nil {
		t.Fatalf("a closed player is still replayed: %+v", j.Player)
	}
}

// The player is the room's: it stays open when the member that opened it leaves.
func TestPlayerStateOutlivesTheOpener(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.t22Room(hub, "Alice", "Bob")
	t22OK(t, e.t22Request(hub, cs[1], pyOpen(pyURL, "")))
	if err := e.leave(hub, cs[1], protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	if j := e.t22Late(hub, "Dave"); j.Player == nil || j.Player.OpenedBy != string(cs[1].pid) {
		t.Fatalf("state = %+v", j.Player)
	}
}

// The open player is part of the last consistent state of the hub.
func TestPlayerSurvivesARebuildOfTheHub(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.t22Room(hub, "Alice", "Bob")
	t22OK(t, e.t22Request(hub, cs[0], pyOpen(pyURL, "")))
	run(t, hub, func(h room.HubAccess) {
		if _, p := h.RelaySeedState(); !p {
			t.Error("the rebuild seed carries no player")
		}
	})
	m := rlMark(cs...)
	cur := e.t22Rebuild(hub, "room-a")
	for i, cl := range cs {
		var joined *protocol.RoomJoined
		for _, f := range cl.conn.Frames()[m[i]:] {
			if jtEnvelope(t, f.Bytes).Type == "room.joined" {
				j := jtDecodeJoined(t, f.Bytes)
				joined = &j
			}
		}
		if joined == nil || joined.Player == nil || joined.Player.URL != pyURL {
			t.Fatalf("%s: snapshot after the rebuild = %+v", cl.join.DisplayName, joined)
		}
	}
	t22OK(t, e.t22Request(cur, cs[1], pyClose("")))
	if j := e.t22Late(cur, "Dave"); j.Player != nil {
		t.Fatalf("player after the close: %+v", j.Player)
	}
}
