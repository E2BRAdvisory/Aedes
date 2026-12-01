package room_test

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/room/roomtest"
)

// The budget of room.joined (cucitura S6), as a permanent test of the whole wave: the worst room that the limits of the
// protocol allow, seen by a joiner and by a resuming host, never makes a join or a resume fail and never sends a
// frame over protocol.OutboundEnvelopeMaxBytes. The numbers are logged, not asserted: the cap is the contract.

// jbAvatar is the largest avatar the protocol accepts (a valid PNG data URL).
func jbAvatar(t *testing.T) string {
	t.Helper()
	const prefix = "data:image/png;base64,"
	n := (protocol.AvatarDataURLMaxLen - len(prefix)) / 4 * 3
	png := append([]byte("\x89PNG\r\n\x1a\n"), make([]byte, n-8)...)
	s := prefix + base64.StdEncoding.EncodeToString(png)
	if len(s) > protocol.AvatarDataURLMaxLen {
		t.Fatalf("avatar of %d bytes", len(s))
	}
	return s
}

// jbName is a name of 64 code points that escape to six bytes each ("<").
func jbName(i int) string { return strings.Repeat("<", 58) + fmt.Sprintf("%06d", i) }

func jbWorst(t *testing.T, members int) {
	e := newJT(t, room.Config{TimeLimit: time.Hour})
	e.limits.MaxParticipants = 500
	hub := e.hub("room-a")
	av := jbAvatar(t)
	var cs []*jtClient
	for i := range members {
		c := e.client(jbName(i))
		c.join.DisplayName = jbName(i)
		c.join.Avatar = av
		e.mustJoin(hub, c)
		cs = append(cs, c)
	}
	host := cs[0]
	// 20 polls with a question and ten options of the maximum size, 64 distinct voters each
	var polls []string
	for i := range protocol.PollsPerRoomMax {
		opts := make([]string, protocol.PollOptionsMax)
		for k := range opts {
			opts[k] = strings.Repeat("<", 116) + fmt.Sprintf("%04d", k)
		}
		polls = append(polls, e.plCreated(hub, host, strings.Repeat("<", 296)+fmt.Sprintf("%04d", i), opts, false))
	}
	voters := 0
	for _, c := range cs {
		if voters == 64 {
			break
		}
		for _, id := range polls {
			if o := e.plVote(hub, c, id, voters%10); o.Err != nil {
				t.Fatalf("vote: %+v", o.Err)
			}
		}
		voters++
	}
	for voters < 64 { // the other voters join, vote and leave
		c := e.client(jbName(1000 + voters))
		c.join.DisplayName = jbName(1000 + voters)
		e.mustJoin(hub, c)
		for _, id := range polls {
			if o := e.plVote(hub, c, id, voters%10); o.Err != nil {
				t.Fatalf("vote: %+v", o.Err)
			}
		}
		e.leave(hub, c, protocol.LeaveLeft)
		voters++
	}
	// the annotations at their byte budget, on the screen of the host
	anShare(e, hub, host, true)
	drawer := cs[1]
	stored := 0
	for n := 0; ; n++ {
		if o := e.anShapeCreate(hub, drawer, host, fmt.Sprintf("big-%d", n), string(anSealed(40<<10))); o.Err != nil {
			break
		}
		stored++
	}
	for n := 0; ; n++ {
		if o := e.anShapeCreate(hub, drawer, host, fmt.Sprintf("s-%d", n), string(anSealed(64))); o.Err != nil {
			break
		}
		stored++
	}
	// the recording notice, the shared player and the captions at their maximum
	if o := e.rlSubmit(hub, host, func(b room.MemberCmd) room.Command {
		return room.RecordingNoticeCmd{MemberCmd: b, Notice: protocol.RecordingNotice{Active: true, Text: strings.Repeat("<", protocol.RecordingTextMaxLen)}}
	}); o.Err != nil {
		t.Fatalf("recording notice: %+v", o.Err)
	}
	url := "https://www.youtube.com/watch?v=abc"
	url += strings.Repeat("&a=1", (2048-len(url))/4)
	if o := e.rlSubmit(hub, host, func(b room.MemberCmd) room.Command {
		return room.PlayerOpenCmd{MemberCmd: b, Open: protocol.PlayerOpen{URL: url}}
	}); o.Err != nil {
		t.Fatalf("player: %+v", o.Err)
	}
	if o := e.rlSubmit(hub, host, func(b room.MemberCmd) room.Command {
		return room.CaptionStartCmd{MemberCmd: b, Request: protocol.CaptionRequestStart{Language: "en-US", Engine: protocol.CaptionEngineWebSpeech}}
	}); o.Err != nil {
		t.Fatalf("captions: %+v", o.Err)
	}
	// a breakout session at its limits (P2-T19, R5 of the review): 20 rooms with names of 40 code points that escape to six bytes
	// each, a main room whose members all appear in the manager view of the host (the family is capped by max_participants: a
	// member that is in a sub-room is listed there instead, in a shorter entry than its PeerInfo)
	rooms := make([]string, protocol.BreakoutRoomsMax)
	for i := range rooms {
		rooms[i] = strings.Repeat("<", protocol.BreakoutRoomNameMaxLen-4) + fmt.Sprintf("%04d", i)
	}
	if o := e.rlSubmit(hub, host, func(b room.MemberCmd) room.Command {
		return room.BreakoutOpenCmd{MemberCmd: b, Rooms: rooms, DurationMin: 60, AllowReturn: true}
	}); o.Err != nil {
		t.Fatalf("breakout.open: %+v", o.Err)
	}
	// the lobby at its limit: 64 waiters with avatars and names that escape
	if o := e.rlSubmit(hub, host, func(b room.MemberCmd) room.Command { return room.LobbySetCmd{MemberCmd: b, Enabled: true} }); o.Err != nil {
		t.Fatalf("lobby: %+v", o.Err)
	}
	for i := range 64 {
		w := e.client(jbName(2000 + i))
		w.join.DisplayName = jbName(2000 + i)
		w.join.Avatar = av
		if out := e.join(hub, w); out.Err != nil || out.Res.Type != "lobby.waiting" {
			t.Fatalf("waiter %d: %s", i, out)
		}
	}
	limit := protocol.OutboundEnvelopeMaxBytes
	// the weight of the manager lists of the breakout view, as the host is sent them (a breakout.state request)
	viewListsBytes := 0
	if o := e.rlSubmit(hub, host, func(b room.MemberCmd) room.Command { return room.BreakoutStateCmd{MemberCmd: b} }); o.Err != nil {
		t.Fatalf("breakout.state: %+v", o.Err)
	} else if st := boResult[protocol.BreakoutState](t, o); len(st.Rooms) != protocol.BreakoutRoomsMax || len(st.MainMembers) < members {
		t.Fatalf("the manager view of the session lacks its lists: %d rooms, %d members", len(st.Rooms), len(st.MainMembers))
	} else {
		raw, err := json.Marshal(struct {
			M []protocol.BreakoutMember   `json:"mainMembers"`
			R []protocol.BreakoutRoomView `json:"rooms"`
		}{st.MainMembers, st.Rooms})
		if err != nil {
			t.Fatal(err)
		}
		viewListsBytes = len(raw)
	}
	var held room.AnnStats
	run(t, hub, func(h room.HubAccess) { held = h.AnnStats() })
	check := func(view string, frame []byte) {
		t.Helper()
		if len(frame) > limit {
			t.Fatalf("%s: room.joined is %d bytes, over the %d byte cap", view, len(frame), limit)
		}
		if bytes.Contains(frame, []byte(`"shapes":null`)) || bytes.Contains(frame, []byte(`"texts":null`)) || bytes.Contains(frame, []byte(`"peers":null`)) {
			t.Fatalf("%s: a list of the snapshot is null", view)
		}
		j := jtDecodeJoined(t, frame)
		// What the frame would be at the last stage of encodeJoined (no avatars, no annotations): the distance of a real
		// failure of the join. The 512 byte slack stands for the envelope.
		bare := j
		bare.Peers = append([]protocol.PeerInfo(nil), j.Peers...)
		for i := range bare.Peers {
			bare.Peers[i].Avatar = ""
		}
		bare.Lobby = append([]protocol.LobbyEntry(nil), j.Lobby...)
		for i := range bare.Lobby {
			bare.Lobby[i].Avatar = ""
		}
		bare.Annotations = protocol.AnnotationsState{Disabled: j.Annotations.Disabled, Shapes: []protocol.StoredShape{}, Texts: []protocol.StoredText{}}
		raw, err := json.Marshal(bare)
		if err != nil {
			t.Fatal(err)
		}
		margin := limit - (len(raw) + 512)
		if members == 64 && margin < 128<<10 {
			t.Fatalf("%s: the frame without avatars and annotations leaves %d bytes under the cap, want at least 128 KiB: the fallbacks have no room left", view, margin)
		}
		if members == 8 {
			// The realistic room needs at most the first fallback (the avatars of the others and of the lobby, which 64 waiters
			// make large): all the annotations are in the snapshot. This is the sentinel that turns red when somebody adds
			// weight to buildJoined: the frame of the host is within 50 KB of the cap at that stage.
			if len(j.Annotations.Shapes) != held.Shapes || len(j.Annotations.Texts) != held.Texts || held.Shapes+held.Texts == 0 {
				t.Fatalf("%s: the snapshot has %d shapes and %d texts, the hub holds %d and %d: a fallback dropped the annotations",
					view, len(j.Annotations.Shapes), len(j.Annotations.Texts), held.Shapes, held.Texts)
			}
		}
		// The lists of the manager view are the last thing the snapshot gives up before the annotations (encodeJoined): the bare frame
		// above may have lost them, so what they weigh is counted here. They belong to the margin of the host.
		if members == 64 && margin-viewListsBytes < 128<<10 {
			t.Fatalf("%s: with the %d bytes of the lists of the breakout view the frame leaves %d bytes under the cap, want at least 128 KiB", view, viewListsBytes, margin-viewListsBytes)
		}
		t.Logf("margin without avatars and annotations: %d bytes (%d of them are the manager lists of the breakout view, kept=%v)", margin, viewListsBytes, j.Breakout != nil && len(j.Breakout.MainMembers) > 0)
		t.Logf("%d members, %s: %d bytes (cap %d), peers=%d lobby=%d polls=%d annotations shapes=%d texts=%d (stored %d), own avatar kept=%v",
			members, view, len(frame), limit, len(j.Peers), len(j.Lobby), len(j.Polls), len(j.Annotations.Shapes), len(j.Annotations.Texts), stored, j.Self.Avatar != "")
	}
	// the resume of the host: the whole room, the lobby in its view
	e.grLose(hub, host)
	nb := roomtest.NewFakeConn("conn-host2")
	if rep := e.grResume(hub, host, nb); rep.Err != nil {
		t.Fatalf("the resume of the host failed: %+v", rep.Err)
	}
	check("resume of the host", nb.Frames()[0].Bytes)
	// a normal join of a verified guest (no wait: the view without the lobby)
	g := e.client("late")
	g.ident = jtVerifiedIdentity("oidc|late", "Late", false)
	out := e.join(hub, g)
	if out.Err != nil || out.Res.Type != "room.joined" {
		t.Fatalf("join: %s", out)
	}
	check("join of a guest", out.Res.Frame)
}

func TestRoomJoinedWorstCaseStaysUnderTheOutboundLimit(t *testing.T) {
	if testing.Short() {
		t.Skip("builds the worst-case room twice (about 20 s under -race): the stress runs (-count=N) use -short, the plain run does not")
	}
	for _, n := range []int{8, 64} {
		t.Run(fmt.Sprintf("%d members", n), func(t *testing.T) {
			t.Parallel() // two rooms of their own: the wall time is the longer one
			jbWorst(t, n)
		})
	}
}
