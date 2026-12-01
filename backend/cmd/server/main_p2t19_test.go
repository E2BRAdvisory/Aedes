package main

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// room.breakout.* of the configuration reaches the hubs (newRoomConfig) and the welcome: with the rooms off, breakout.open is refused
// (server.unavailable) and the welcome says so; with max_rooms 2, a third room is refused as an invalid payload.
// Mutation: newRoomConfig leaves BreakoutDisabled / BreakoutMaxRooms at the defaults.
func TestMainWiringBreakoutConfigReachesTheHubs(t *testing.T) {
	open := func(e *t26Env, feature bool, rooms ...string) string {
		a := e.connect("alice")
		if a.welcome.Features.Breakout != feature {
			t.Fatalf("welcome features.breakout = %v", a.welcome.Features.Breakout)
		}
		a.mustJoin("alpha", e.joinPayload("Alice"))
		id := a.send("breakout.open", "alpha", "", protocol.BreakoutOpen{Rooms: rooms, AllowReturn: true})
		for {
			env := a.next()
			if env.AckOf == id {
				return string(env.Payload)
			}
		}
	}
	off := t26Start(t, hooks{}, "room:\n  breakout: {enabled: false, max_rooms: 5, max_minutes: 60}\n")
	if got := open(off, false, "A"); !strings.Contains(got, string(protocol.CodeServerUnavailable)) {
		t.Fatalf("breakout.open with the rooms off: %s", got)
	}
	two := t26Start(t, hooks{}, "room:\n  breakout: {enabled: true, max_rooms: 2, max_minutes: 60}\n")
	if got := open(two, true, "A", "B", "C"); !strings.Contains(got, string(protocol.CodeProtocolInvalidPayload)) {
		t.Fatalf("breakout.open above max_rooms: %s", got)
	}
	if got := open(t26Start(t, hooks{}, "room:\n  breakout: {enabled: true, max_rooms: 2, max_minutes: 60}\n"), true, "A", "B"); strings.Contains(got, "error") {
		t.Fatalf("breakout.open within max_rooms: %s", got)
	}
}

// P2-T19 wiring: a breakout session is open when the server stops. The sub-rooms are rooms of the manager, so the shutdown reaches
// their members too (session.shutdown, 4010) and no hub is left behind. Names carry the t19 prefix.
func TestShutdownEndToEndWithABreakoutSessionOpen(t *testing.T) {
	e := t26Start(t, hooks{})
	a, b, c := e.connect("alice"), e.connect("bob"), e.connect("carol")
	a.mustJoin("alpha", e.joinPayload("Alice"))
	bp := e.joinPayload("Bob")
	b.mustJoin("alpha", bp)
	cp := e.joinPayload("Carol")
	c.mustJoin("alpha", cp)

	a.send("breakout.open", "alpha", "", protocol.BreakoutOpen{
		Rooms: []string{"A", "B"}, AllowReturn: true,
		Assignments: map[string]int{b.peerID(): 0, c.peerID(): 1},
	})
	a.wait("ack")
	var rooms []string
	for _, m := range []struct {
		cl *t26Client
		p  *protocol.RoomJoin
	}{{b, &bp}, {c, &cp}} {
		var mv protocol.BreakoutMoveOrder
		m.cl.decode(m.cl.wait("breakout.move"), &mv)
		m.p.BreakoutTicket = mv.Ticket
		m.cl.mustJoin(mv.RoomID, *m.p) // the move of the member from the main room to its sub-room, over /ws
		rooms = append(rooms, mv.RoomID)
	}
	sum, err := e.rooms.Snapshot(context.Background())
	if err != nil || len(sum) != 3 {
		t.Fatalf("hubs before the shutdown: %d, %v (want the main room and two sub-rooms)", len(sum), err)
	}
	if !e.rooms.IsMember(room.RoomID(rooms[0]), room.SessionID(b.welcome.SessionID)) || e.rooms.IsMember("alpha", room.SessionID(b.welcome.SessionID)) {
		t.Fatalf("bob is not a member of its sub-room")
	}

	e.cancel() // SIGTERM
	clients := []*t26Client{a, b, c}
	for _, cl := range clients {
		var sd protocol.SessionShutdown
		cl.decode(cl.wait("session.shutdown"), &sd)
		if sd.Reason != protocol.ShutdownRestart {
			t.Fatalf("%s: %+v", cl.name, sd)
		}
	}
	codes := make(chan int, len(clients))
	for _, cl := range clients {
		go func() { codes <- cl.closeCode() }()
	}
	allClosed := make(chan struct{})
	go func() {
		for range clients {
			if code := <-codes; code != int(protocol.CloseServerShutdown) {
				t.Errorf("close code %d, want 4010", code)
			}
		}
		close(allClosed)
	}()
	e.advanceUntil(time.Second, allClosed)
	code := <-e.done
	e.done <- code // the cleanup of startServer waits for it too
	if code != 0 {
		t.Fatalf("exit code %d:\n%s", code, e.log.String())
	}
	if sum, err := e.rooms.Snapshot(context.Background()); err != nil || len(sum) != 0 {
		t.Fatalf("hubs after the shutdown: %+v, %v", sum, err)
	}
}
