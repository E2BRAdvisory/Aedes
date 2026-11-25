package room_test

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// Tests of the captions for everybody (P2-T22, captions.go).

func capStart(lang string) func(room.MemberCmd) room.Command {
	return func(b room.MemberCmd) room.Command {
		return room.CaptionStartCmd{MemberCmd: b, Request: protocol.CaptionRequestStart{Language: lang, Engine: protocol.CaptionEngineWebSpeech}}
	}
}

func capStop(b room.MemberCmd) room.Command { return room.CaptionStopCmd{MemberCmd: b} }

// Only a presenter-level member can request or stop captions: the role is read from the hub's table.
func TestCaptionsRequestAndStopArePresenterOnly(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.t22Room(hub, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	m := rlMark(a, b, c)

	t22Want(t, e.t22Request(hub, b, capStart("it-IT")), protocol.CodeAuthForbidden)
	t22Want(t, e.t22Request(hub, b, capStop), protocol.CodeAuthForbidden)
	rlQuiet(t, cs, m)
	if j := e.t22Late(hub, "Dave"); j.Captions != nil {
		t.Fatalf("a refused request left a state: %+v", j.Captions)
	}
	// a presenter of a verified identity may
	p := e.t22Join(hub, "Pia", true)
	t22OK(t, e.t22Request(hub, p, capStart("it-IT")))
}

// The request is stored, pushed to the OTHER members (the requester gets the ack only, after nothing), and replayed
// to a late joiner; the stop clears it and is pushed too.
func TestCaptionsRequestStoresStatePushesAndReplays(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.t22Room(hub, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	m := rlMark(a, b, c)

	o := e.t22Request(hub, a, capStart("it-IT"))
	t22OK(t, o)
	for i, cl := range []*jtClient{b, c} {
		env := t22One(t, cl, m[i+1], "caption.request_start")
		got := jtDecode[protocol.CaptionRequestStart](t, env.Payload)
		if env.SenderID != string(a.pid) || env.ID != o.ID || env.RoomID != "room-a" || env.TargetPeerID != "" ||
			got.Language != "it-IT" || got.Engine != protocol.CaptionEngineWebSpeech {
			t.Fatalf("%s copy = %+v %+v", cl.join.DisplayName, env, got)
		}
	}
	if got := rlSince(t, a, m[0]); len(got) != 1 || got[0].AckOf != o.ID {
		t.Fatalf("the requester got %v, want its ack only", jtTypes(t, a.conn)[m[0]:])
	}

	j := e.t22Late(hub, "Dave")
	if j.Captions == nil || !j.Captions.Active || j.Captions.Language != "it-IT" || j.Captions.Engine != protocol.CaptionEngineWebSpeech || j.Captions.RequestedBy != string(a.pid) {
		t.Fatalf("late joiner sees %+v", j.Captions)
	}

	m = rlMark(a, b, c)
	o = e.t22Request(hub, a, capStop)
	t22OK(t, o)
	for i, cl := range []*jtClient{b, c} {
		env := t22One(t, cl, m[i+1], "caption.stop")
		if env.SenderID != string(a.pid) || env.ID != o.ID || string(env.Payload) != "{}" {
			t.Fatalf("stop copy = %+v", env)
		}
	}
	if j := e.t22Late(hub, "Eve"); j.Captions != nil {
		t.Fatalf("a stopped state is still replayed: %+v", j.Captions)
	}
}

// A new request replaces the state; a stop with nothing requested is acknowledged and still delivered.
func TestCaptionsNewRequestReplacesTheState(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	a := e.t22Join(hub, "Alice", false)
	p := e.t22Join(hub, "Pia", true)
	b := e.t22Join(hub, "Bob", false)
	t22OK(t, e.t22Request(hub, a, capStart("it-IT")))
	t22OK(t, e.t22Request(hub, p, capStart("en-US")))
	if j := e.t22Late(hub, "Dave"); j.Captions == nil || j.Captions.Language != "en-US" || j.Captions.RequestedBy != string(p.pid) {
		t.Fatalf("state = %+v", j.Captions)
	}
	t22OK(t, e.t22Request(hub, p, capStop))
	m := rlMark(a, b)
	t22OK(t, e.t22Request(hub, a, capStop)) // nothing requested any more
	t22One(t, b, m[1], "caption.stop")
}

// The state is not tied to the requester: it stays when the requester leaves, and any presenter can stop it.
func TestCaptionsStateOutlivesTheRequester(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	a := e.t22Join(hub, "Alice", false)
	p := e.t22Join(hub, "Pia", true)
	t22OK(t, e.t22Request(hub, a, capStart("it-IT")))
	if err := e.leave(hub, a, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	if j := e.t22Late(hub, "Dave"); j.Captions == nil || j.Captions.RequestedBy != string(a.pid) {
		t.Fatalf("state = %+v", j.Captions)
	}
	t22OK(t, e.t22Request(hub, p, capStop))
}

// The catalogue of the languages is applied in the hub, tags compared case-insensitively.
func TestCaptionsLanguageCatalogue(t *testing.T) {
	e := newJT(t, room.Config{CaptionLanguages: []string{"en-US", "it-IT"}})
	hub := e.hub("room-a")
	cs := e.t22Room(hub, "Alice", "Bob")
	a, b := cs[0], cs[1]
	m := rlMark(b)
	for _, bad := range []string{"fr-FR", "it", "xx-YY"} {
		o := e.t22Request(hub, a, capStart(bad))
		t22Want(t, o, protocol.CodeProtocolInvalidPayload)
		if o.Err.Field != "/payload/language" {
			t.Fatalf("%s: field = %q", bad, o.Err.Field)
		}
	}
	rlQuiet(t, []*jtClient{b}, m)
	if j := e.t22Late(hub, "Dave"); j.Captions != nil {
		t.Fatalf("a refused language left a state: %+v", j.Captions)
	}
	t22OK(t, e.t22Request(hub, a, capStart("it-it")))
	if j := e.t22Late(hub, "Eve"); j.Captions == nil || j.Captions.Language != "it-it" {
		t.Fatalf("state = %+v", j.Captions)
	}
}

// caption.consent goes to the requester it names and to nobody else; the sender cannot name itself and the target
// must be a member.
func TestCaptionsConsentGoesToTheRequesterOnly(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.t22Room(hub, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	m := rlMark(a, b, c)
	consent := func(from, to *jtClient, ok bool) rlOut {
		return e.t22Event(hub, from, func(base room.MemberCmd) room.Command {
			return room.CaptionConsentCmd{MemberCmd: base, Target: to.pid, Consent: protocol.CaptionConsent{Accepted: ok}}
		})
	}
	o := consent(b, a, true)
	t22Done(t, o)
	env := t22One(t, a, m[0], "caption.consent")
	if env.SenderID != string(b.pid) || env.TargetPeerID != string(a.pid) || env.ID != o.ID || !jtDecode[protocol.CaptionConsent](t, env.Payload).Accepted {
		t.Fatalf("copy = %+v", env)
	}
	rlQuiet(t, []*jtClient{b, c}, []int{m[1], m[2]})
	t22Want(t, consent(b, b, true), protocol.CodePeerSelfTarget)
	if err := e.leave(hub, c, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	t22Want(t, consent(b, c, false), protocol.CodePeerNotFound)
}

// caption.relay reaches every other member, the sealed body byte for byte, and not the sender.
func TestCaptionsRelayBroadcastsTheBodyVerbatim(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.t22Room(hub, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	relay := func(body json.RawMessage) rlOut {
		return e.t22Event(hub, b, func(base room.MemberCmd) room.Command {
			return room.CaptionRelayCmd{MemberCmd: base, Relay: protocol.CaptionRelay{Body: body}}
		})
	}
	for name, body := range map[string]json.RawMessage{
		"sealed":    t22Sealed("c2VhbGVk"),
		"plaintext": json.RawMessage(`{"text":"a < b & c","final":true,"at":1700000000000}`),
	} {
		t.Run(name, func(t *testing.T) {
			m := rlMark(a, b, c)
			o := relay(body)
			t22Done(t, o)
			for i, cl := range []*jtClient{a, c} {
				env := t22One(t, cl, m[[]int{0, 2}[i]], "caption.relay")
				got := jtDecode[protocol.CaptionRelay](t, env.Payload)
				if env.SenderID != string(b.pid) || env.ID != o.ID || string(got.Body) != string(body) {
					t.Fatalf("%s copy = %+v body %s", cl.join.DisplayName, env, got.Body)
				}
			}
			rlQuiet(t, []*jtClient{b}, []int{m[1]})
		})
	}
}

// Captions are part of the last consistent state of the hub: a rebuild keeps them in the snapshot of every member.
func TestCaptionsSurviveARebuildOfTheHub(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.t22Room(hub, "Alice", "Bob")
	a := cs[0]
	t22OK(t, e.t22Request(hub, a, capStart("it-IT")))
	run(t, hub, func(h room.HubAccess) {
		if c, _ := h.RelaySeedState(); !c {
			t.Error("the rebuild seed carries no captions")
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
		if joined == nil || joined.Captions == nil || joined.Captions.Language != "it-IT" || joined.Captions.RequestedBy != string(a.pid) {
			t.Fatalf("%s: snapshot after the rebuild = %+v", cl.join.DisplayName, joined)
		}
	}
	t22OK(t, e.t22Request(cur, a, capStop))
}

// The text of a caption never reaches a log line.
func TestCaptionsRelayPayloadIsNotLogged(t *testing.T) {
	var logs rlBuf
	e := newJT(t, room.Config{}, t22Logs(&logs))
	hub := e.hub("room-a")
	cs := e.t22Room(hub, "Alice", "Bob")
	body := json.RawMessage(`{"text":"top secret words","final":true,"at":1}`)
	t22Done(t, e.t22Event(hub, cs[1], func(base room.MemberCmd) room.Command {
		return room.CaptionRelayCmd{MemberCmd: base, Relay: protocol.CaptionRelay{Body: body}}
	}))
	t22OK(t, e.t22Request(hub, cs[0], capStart("it-IT")))
	if strings.Contains(logs.String(), "secret words") {
		t.Fatalf("a caption was logged: %s", logs.String())
	}
}

func capNoStop(t *testing.T, c *jtClient, mark int) {
	t.Helper()
	for _, env := range rlSince(t, c, mark) {
		if env.Type == "caption.stop" {
			t.Fatalf("%s got a caption.stop although a presenter-level member remains", c.join.DisplayName)
		}
	}
}

// Captions that nobody is left to stop end: when a member leaves and no presenter-level member remains (after the
// host re-election), the state is cleared and the members left get a caption.stop made by the server.
func TestCaptionsEndWhenNoPresenterIsLeft(t *testing.T) {
	e := newJT(t, room.Config{NoHostReelection: true})
	hub := e.hub("room-a")
	cs := e.t22Room(hub, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	t22OK(t, e.t22Request(hub, a, capStart("it-IT")))

	// a guest leaves: the host is still there, nothing changes
	m := rlMark(b)
	if err := e.leave(hub, c, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	capNoStop(t, b, m[0])
	if j := e.t22Late(hub, "Dave"); j.Captions == nil {
		t.Fatal("the captions ended while the host was still there")
	}
	m = rlMark(b)
	if err := e.leave(hub, a, protocol.LeaveLeft); err != nil { // the host leaves; nobody is elected
		t.Fatal(err)
	}
	var stops []protocol.Envelope
	for _, env := range rlSince(t, b, m[0]) {
		if env.Type == "caption.stop" {
			stops = append(stops, env)
		}
	}
	// a relay needs a senderId (clients refuse one without): the member whose departure ended the captions, with an id of the server's own
	if len(stops) != 1 || stops[0].SenderID != string(a.pid) || stops[0].ID == "" || stops[0].RoomID != "room-a" ||
		stops[0].TargetPeerID != "" || stops[0].AckOf != "" || string(stops[0].Payload) != "{}" {
		t.Fatalf("Bob received %v, want one server-made caption.stop from the member that left: %+v", jtTypes(t, b.conn)[m[0]:], stops)
	}
	if j := e.t22Late(hub, "Eve"); j.Captions != nil {
		t.Fatalf("captions nobody can stop are still replayed: %+v", j.Captions)
	}
}

// A presenter-level member that remains keeps the captions, whether it was a presenter all along or was elected host
// after the requester left (the check runs after the election).
func TestCaptionsStayWhileAPresenterRemains(t *testing.T) {
	t.Run("presenter", func(t *testing.T) {
		e := newJT(t, room.Config{NoHostReelection: true})
		hub := e.hub("room-a")
		a := e.t22Join(hub, "Alice", false)
		p := e.t22Join(hub, "Pia", true)
		b := e.t22Join(hub, "Bob", false)
		t22OK(t, e.t22Request(hub, a, capStart("it-IT")))
		m := rlMark(p, b)
		if err := e.leave(hub, a, protocol.LeaveLeft); err != nil {
			t.Fatal(err)
		}
		capNoStop(t, p, m[0])
		capNoStop(t, b, m[1])
		if j := e.t22Late(hub, "Dave"); j.Captions == nil {
			t.Fatal("the captions ended while a presenter remained")
		}
		t22OK(t, e.t22Request(hub, p, capStop))
	})
	t.Run("elected", func(t *testing.T) {
		e := newJT(t, room.Config{})
		hub := e.hub("room-a")
		cs := e.t22Room(hub, "Alice", "Bob")
		t22OK(t, e.t22Request(hub, cs[0], capStart("it-IT")))
		m := rlMark(cs[1])
		if err := e.leave(hub, cs[0], protocol.LeaveLeft); err != nil { // Bob is elected host
			t.Fatal(err)
		}
		capNoStop(t, cs[1], m[0])
		t22OK(t, e.t22Request(hub, cs[1], capStop))
	})
}

// Nothing is pushed when no captions were requested, whoever leaves.
func TestCaptionsNoStopWhenNothingWasRequested(t *testing.T) {
	e := newJT(t, room.Config{NoHostReelection: true})
	hub := e.hub("room-a")
	cs := e.t22Room(hub, "Alice", "Bob")
	m := rlMark(cs[1])
	if err := e.leave(hub, cs[0], protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	capNoStop(t, cs[1], m[0])
}

// The stop is made from the member whose departure ended the captions, not from the requester: the requester may still be
// in the room (demoted), and the clients take the sender of a relay from senderId.
func TestCaptionsStopComesFromTheMemberThatLeft(t *testing.T) {
	e := newJT(t, room.Config{NoHostReelection: true})
	hub := e.hub("room-a")
	a := e.t22Join(hub, "Alice", false) // host
	p := e.t22Join(hub, "Pia", true)
	b := e.t22Join(hub, "Bob", false)
	t22OK(t, e.t22Request(hub, a, capStart("it-IT")))
	role := func(from, target *jtClient, r protocol.Role) {
		t22OK(t, e.t22Request(hub, from, func(base room.MemberCmd) room.Command {
			return room.RoleSetCmd{MemberCmd: base, Target: target.pid, Role: r}
		}))
	}
	role(a, p, protocol.RoleHost)  // Pia takes over, Alice is a presenter
	role(p, a, protocol.RoleGuest) // Alice, the requester, is a guest now
	m := rlMark(a, b)
	if err := e.leave(hub, p, protocol.LeaveLeft); err != nil { // the last presenter-level member
		t.Fatal(err)
	}
	for i, cl := range []*jtClient{a, b} {
		var stops []protocol.Envelope
		for _, env := range rlSince(t, cl, m[i]) {
			if env.Type == "caption.stop" {
				stops = append(stops, env)
			}
		}
		if len(stops) != 1 || stops[0].SenderID != string(p.pid) {
			t.Fatalf("%s: stops = %+v, want one from Pia (the member that left), not from the requester", cl.join.DisplayName, stops)
		}
	}
	if j := e.t22Late(hub, "Dave"); j.Captions != nil {
		t.Fatalf("captions after the stop: %+v", j.Captions)
	}
}
