package room_test

import (
	"bytes"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/room/roomtest"
)

// Tests of the polls (P2-T18). Helpers carry the pl prefix.

const plWindow = 100 * time.Millisecond // the throttle of the live updates

// plSetup joins the named clients (the first one is the host) to room-a, with room for a crowd.
func plSetup(t *testing.T, cfg room.Config, names ...string) (*jtEnv, room.RoomHub, []*jtClient) {
	t.Helper()
	e := newJT(t, cfg)
	e.limits.MaxParticipants = 100
	hub := e.hub("room-a")
	return e, hub, e.rlRoom(hub, names...)
}

func (e *jtEnv) plCreate(hub room.RoomHub, c *jtClient, question string, options []string, anonymous bool) rlOut {
	e.t.Helper()
	return e.rlSubmit(hub, c, func(b room.MemberCmd) room.Command {
		return room.PollCreateCmd{MemberCmd: b, Question: question, Options: options, Anonymous: anonymous}
	})
}

func (e *jtEnv) plVote(hub room.RoomHub, c *jtClient, pollID string, option int) rlOut {
	e.t.Helper()
	return e.rlSubmit(hub, c, func(b room.MemberCmd) room.Command {
		return room.PollVoteCmd{MemberCmd: b, PollID: pollID, Option: option}
	})
}

func (e *jtEnv) plClose(hub room.RoomHub, c *jtClient, pollID string) rlOut {
	e.t.Helper()
	return e.rlSubmit(hub, c, func(b room.MemberCmd) room.Command { return room.PollCloseCmd{MemberCmd: b, PollID: pollID} })
}

func (e *jtEnv) plDelete(hub room.RoomHub, c *jtClient, pollID string) rlOut {
	e.t.Helper()
	return e.rlSubmit(hub, c, func(b room.MemberCmd) room.Command { return room.PollDeleteCmd{MemberCmd: b, PollID: pollID} })
}

// plAck requires a success ack of the request and returns it.
func plAck(t testing.TB, o rlOut) protocol.Ack {
	t.Helper()
	if o.Err != nil || o.Res.Type != "ack" {
		t.Fatalf("answer = %+v %+v, want an ack", o.Res.Type, o.Err)
	}
	env := jtEnvelope(t, o.Res.Frame)
	if env.AckOf != o.ID {
		t.Fatalf("ackOf = %q, want %q", env.AckOf, o.ID)
	}
	ack := jtDecode[protocol.Ack](t, env.Payload)
	if !ack.OK {
		t.Fatalf("ack = %+v", ack)
	}
	return ack
}

// plWant requires the refusal with code.
func plWant(t testing.TB, o rlOut, code protocol.ErrorCode) {
	t.Helper()
	if o.Err == nil || o.Err.Code != code {
		t.Fatalf("answer = type %q err %+v, want %s", o.Res.Type, o.Err, code)
	}
}

// plCreated creates a poll and returns its id.
func (e *jtEnv) plCreated(hub room.RoomHub, c *jtClient, question string, options []string, anonymous bool) string {
	e.t.Helper()
	ack := plAck(e.t, e.plCreate(hub, c, question, options, anonymous))
	return jtDecode[protocol.PollCreateResult](e.t, ack.Result).PollID
}

// plList asks for the polls as c sees them (poll.list).
func (e *jtEnv) plList(hub room.RoomHub, c *jtClient) []protocol.PollView {
	e.t.Helper()
	o := e.rlSubmit(hub, c, func(b room.MemberCmd) room.Command { return room.PollListCmd{MemberCmd: b} })
	list := jtDecode[protocol.PollList](e.t, plAck(e.t, o).Result)
	if list.Polls == nil {
		e.t.Fatal("poll.list answered null")
	}
	for i := range list.Polls {
		plCheckView(e.t, list.Polls[i])
	}
	return list.Polls
}

// plCheckView requires a well-formed view: it passes Validate and CheckInvariants of the protocol.
func plCheckView(t testing.TB, v protocol.PollView) {
	t.Helper()
	if err := v.Validate(protocol.NewValidator()); err != nil {
		t.Fatalf("poll view does not validate: %v", err)
	}
	if err := v.CheckInvariants(protocol.NewValidator()); err != nil {
		t.Fatalf("poll view breaks an invariant: %v", err)
	}
}

// plUpdates decodes the poll.update frames c received after the first since frames.
func plUpdates(t testing.TB, c *jtClient, since int) []protocol.PollUpdate {
	t.Helper()
	var out []protocol.PollUpdate
	for _, env := range rlSince(t, c, since) {
		if env.Type == "poll.update" {
			u := jtDecode[protocol.PollUpdate](t, env.Payload)
			plCheckView(t, u.Poll)
			out = append(out, u)
		}
	}
	return out
}

func plCounts(v protocol.PollView) []int {
	out := make([]int, len(v.Options))
	for i, o := range v.Options {
		out[i] = o.Votes
	}
	return out
}

// plSettle moves the fake clock past the throttle window and waits for the hub to handle what that fired.
func plSettle(t testing.TB, e *jtEnv, hub room.RoomHub) {
	t.Helper()
	e.h.Clock.Advance(plWindow)
	roomtest.Sync(t, hub)
}

func plNames(n int) []string {
	out := make([]string, n)
	for i := range out {
		out[i] = fmt.Sprintf("Option %d", i+1)
	}
	return out
}

// plReload is the same person coming back with a new session: same browser (client uuid) and name.
func (e *jtEnv) plReload(c *jtClient) *jtClient {
	n := e.client(c.join.DisplayName)
	n.uuid, n.join.ClientUUID = c.uuid, c.uuid
	return n
}

func plHas(v []protocol.PollView, id string) bool {
	for _, p := range v {
		if p.ID == id {
			return true
		}
	}
	return false
}

func plOpen(v []protocol.PollView, id string) bool {
	for _, p := range v {
		if p.ID == id {
			return p.Open
		}
	}
	return false
}

// ---- create ----

func TestPollsCreateSendsEachMemberItsOwnViewBeforeTheAck(t *testing.T) {
	e, hub, cs := plSetup(t, room.Config{}, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	m := rlMark(a, b, c)
	o := e.plCreate(hub, b, "Where to eat?", []string{"Pizza", "Sushi", "Tacos"}, false)
	id := jtDecode[protocol.PollCreateResult](t, plAck(t, o).Result).PollID

	for i, cl := range cs {
		ups := plUpdates(t, cl, m[i])
		if len(ups) != 1 {
			t.Fatalf("%s got %d poll.update frames, want 1", cl.join.DisplayName, len(ups))
		}
		u := ups[0]
		if u.CreatedBy != string(b.pid) || u.ClosedBy != "" {
			t.Fatalf("%s: createdBy=%q closedBy=%q", cl.join.DisplayName, u.CreatedBy, u.ClosedBy)
		}
		v := u.Poll
		if v.ID != id || v.Question != "Where to eat?" || !v.Open || v.Anonymous || v.CreatorName != "Bob" ||
			v.IsMine != (cl == b) || v.MyVote != -1 || v.TotalVotes != 0 || v.CreatedAt != roomtest.Epoch.UnixMilli() ||
			!reflect.DeepEqual(plCounts(v), []int{0, 0, 0}) || v.Options[1].Text != "Sushi" {
			t.Fatalf("%s sees %+v", cl.join.DisplayName, v)
		}
	}
	// the sender sees the push before its ack (02 section 3.6 rule 6)
	if got := jtTypes(t, b.conn)[m[1]:]; !reflect.DeepEqual(got, []string{"poll.update", "ack"}) {
		t.Fatalf("bob's frames = %v, want the push before the ack", got)
	}
	if got := jtTypes(t, a.conn)[m[0]:]; !reflect.DeepEqual(got, []string{"poll.update"}) {
		t.Fatalf("alice's frames = %v", got)
	}
}

func TestPollsCreateValidation(t *testing.T) {
	long := strings.Repeat("q", protocol.PollQuestionMaxLen+1)
	longOpt := []string{strings.Repeat("o", protocol.PollOptionMaxLen+1), "b"}
	rawOver := append(make([]string, protocol.PollRawOptionsMax), "late one", "late two") // the first 20 are empty, the rest is not inspected
	cases := []struct {
		name     string
		question string
		options  []string
		want     protocol.ErrorCode // "" = accepted
		texts    []string           // the options of the created poll
	}{
		{"empty question", "", []string{"a", "b"}, protocol.CodePollQuestionRequired, nil},
		{"one option", "q", []string{"a"}, protocol.CodePollInvalidOptions, nil},
		{"no option", "q", nil, protocol.CodePollInvalidOptions, nil},
		{"empty options are dropped", "q", []string{"a", "", "   "}, protocol.CodePollInvalidOptions, nil},
		{"duplicates ignore case", "q", []string{"Yes", "yes", "YES"}, protocol.CodePollInvalidOptions, nil},
		{"eleven options", "q", plNames(11), protocol.CodePollInvalidOptions, nil},
		{"only the first twenty raw options count", "q", rawOver, protocol.CodePollInvalidOptions, nil},
		{"ten options", "q", plNames(10), "", plNames(10)},
		{"duplicates keep the first spelling", "q", []string{"Yes", "yes", "No", "NO"}, "", []string{"Yes", "No"}},
		{"empty options between valid ones", "q", []string{"a", "", "b"}, "", []string{"a", "b"}},
		{"question too long", long, []string{"a", "b"}, protocol.CodeOf((&protocol.PollCreate{Question: long, Options: []string{"a", "b"}}).Validate(protocol.NewValidator())), nil},
		{"option too long", "q", longOpt, protocol.CodeOf((&protocol.PollCreate{Question: "q", Options: longOpt}).Validate(protocol.NewValidator())), nil},
		{"markup is text", "Is 1<2 && 3>2?", []string{"<b>x</b>", "y & z"}, "", []string{"<b>x</b>", "y & z"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			e, hub, cs := plSetup(t, room.Config{}, "Alice", "Bob")
			m := rlMark(cs...)
			o := e.plCreate(hub, cs[1], tc.question, tc.options, false)
			if tc.want != "" {
				if tc.want == protocol.CodeInternal {
					t.Fatal("the expected code of a limit must come from the registry")
				}
				plWant(t, o, tc.want)
				rlQuiet(t, cs, m)
				if n := len(e.plList(hub, cs[0])); n != 0 {
					t.Fatalf("a refused poll left %d polls", n)
				}
				return
			}
			plAck(t, o)
			v := e.plList(hub, cs[0])[0]
			var got []string
			for _, op := range v.Options {
				got = append(got, op.Text)
			}
			if !reflect.DeepEqual(got, tc.texts) {
				t.Fatalf("options = %q, want %q", got, tc.texts)
			}
			if strings.Contains(tc.question, "<") {
				fr := rlSince(t, cs[0], m[0])
				if raw := string(fr[0].Payload); !strings.Contains(raw, "1<2 && 3>2") || strings.Contains(raw, "\x5cu003c") {
					t.Fatalf("the frame escapes the markup: %s", raw)
				}
				if v.Question != tc.question {
					t.Fatalf("question = %q", v.Question)
				}
			}
		})
	}
}

func TestPollsRoomHoldsAtMostTwentyPolls(t *testing.T) {
	e, hub, cs := plSetup(t, room.Config{}, "Alice", "Bob")
	ids := make([]string, 0, protocol.PollsPerRoomMax)
	for i := range protocol.PollsPerRoomMax {
		ids = append(ids, e.plCreated(hub, cs[1], fmt.Sprintf("Question %d", i), []string{"a", "b"}, false))
	}
	m := rlMark(cs...)
	plWant(t, e.plCreate(hub, cs[1], "one too many", []string{"a", "b"}, false), protocol.CodePollLimitReached)
	rlQuiet(t, cs, m)
	if got := len(e.plList(hub, cs[0])); got != protocol.PollsPerRoomMax {
		t.Fatalf("polls = %d", got)
	}
	plAck(t, e.plDelete(hub, cs[1], ids[3]))
	plAck(t, e.plCreate(hub, cs[1], "now there is room", []string{"a", "b"}, false))
	if got := len(e.plList(hub, cs[0])); got != protocol.PollsPerRoomMax {
		t.Fatalf("polls after a delete and a create = %d", got)
	}
}

// ---- vote ----

func TestPollsVoteTalliesChangesAndRetracts(t *testing.T) {
	e, hub, cs := plSetup(t, room.Config{}, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	id := e.plCreated(hub, a, "Pick", []string{"x", "y", "z"}, false)
	steps := []struct {
		who     *jtClient
		option  int
		changed bool
		counts  []int
		voters  [][]string
	}{
		{b, 1, true, []int{0, 1, 0}, [][]string{nil, {"Bob"}, nil}},
		{c, 1, true, []int{0, 2, 0}, [][]string{nil, {"Bob", "Carol"}, nil}},
		{b, 0, true, []int{1, 1, 0}, [][]string{{"Bob"}, {"Carol"}, nil}},  // a new option replaces the vote
		{b, 0, false, []int{1, 1, 0}, [][]string{{"Bob"}, {"Carol"}, nil}}, // the same vote again changes nothing
		{c, -1, true, []int{1, 0, 0}, [][]string{{"Bob"}, nil, nil}},       // retract
		{c, -1, false, []int{1, 0, 0}, [][]string{{"Bob"}, nil, nil}},      // retracting nothing is fine
		{a, 2, true, []int{1, 0, 1}, [][]string{{"Bob"}, nil, {"Alice"}}},
	}
	mine := map[*jtClient]int{a: -1, b: -1, c: -1}
	for i, st := range steps {
		plSettle(t, e, hub) // each step starts outside the throttle window: every change is pushed to all
		m := rlMark(cs...)
		plAck(t, e.plVote(hub, st.who, id, st.option))
		mine[st.who] = st.option
		for j, cl := range cs {
			wantUpdates := 0
			if st.changed || cl == st.who { // nothing changed: only the voter gets its own view back
				wantUpdates = 1
			}
			if got := len(plUpdates(t, cl, m[j])); got != wantUpdates {
				t.Fatalf("step %d: %s got %d updates, want %d", i, cl.join.DisplayName, got, wantUpdates)
			}
			v := e.plList(hub, cl)[0]
			if !reflect.DeepEqual(plCounts(v), st.counts) || v.TotalVotes != st.counts[0]+st.counts[1]+st.counts[2] || v.MyVote != mine[cl] || v.IsMine != (cl == a) {
				t.Fatalf("step %d, %s sees %+v", i, cl.join.DisplayName, v)
			}
			for k, want := range st.voters {
				if !reflect.DeepEqual(v.Options[k].Voters, want) {
					t.Fatalf("step %d: voters of option %d = %q, want %q", i, k, v.Options[k].Voters, want)
				}
			}
		}
	}
}

func TestPollsAnonymousPollNamesNoVoters(t *testing.T) {
	e, hub, cs := plSetup(t, room.Config{}, "Alice", "Bob")
	id := e.plCreated(hub, cs[0], "Secret?", []string{"yes", "no"}, true)
	plAck(t, e.plVote(hub, cs[1], id, 0))
	plAck(t, e.plVote(hub, cs[0], id, 1))
	plSettle(t, e, hub)
	for _, cl := range cs {
		v := e.plList(hub, cl)[0]
		if !v.Anonymous || v.TotalVotes != 2 || !reflect.DeepEqual(plCounts(v), []int{1, 1}) {
			t.Fatalf("%s sees %+v", cl.join.DisplayName, v)
		}
		for _, o := range v.Options {
			if len(o.Voters) != 0 {
				t.Fatalf("an anonymous poll names its voters: %+v", o)
			}
		}
		if cl.join.DisplayName == "Bob" && v.MyVote != 0 { // a voter still sees its own vote
			t.Fatalf("bob's own vote = %d", v.MyVote)
		}
	}
	for _, cl := range cs {
		for _, env := range jtFrames(t, cl.conn) {
			if (env.Type == "poll.update" || env.Type == "ack") && bytes.Contains(env.Payload, []byte("\"voters\"")) {
				t.Fatalf("a frame of an anonymous poll has voters: %s", env.Payload)
			}
		}
	}
}

func TestPollsVoteErrors(t *testing.T) {
	e, hub, cs := plSetup(t, room.Config{}, "Alice", "Bob")
	id := e.plCreated(hub, cs[0], "q", []string{"a", "b"}, false)
	closed := e.plCreated(hub, cs[0], "closed", []string{"a", "b"}, false)
	plAck(t, e.plVote(hub, cs[1], closed, 0))
	plAck(t, e.plClose(hub, cs[0], closed))
	ghost := e.client("Ghost") // never joined

	cases := []struct {
		name   string
		who    *jtClient
		poll   string
		option int
		want   protocol.ErrorCode
	}{
		{"unknown poll", cs[1], "01893333-0000-7000-8000-00000000dead", 0, protocol.CodePollNotFound},
		{"closed poll", cs[1], closed, 1, protocol.CodePollClosed},
		{"retract on a closed poll", cs[1], closed, -1, protocol.CodePollClosed},
		{"option past the end", cs[1], id, 2, protocol.CodePollInvalidOption},
		{"option far past the end", cs[1], id, 9, protocol.CodePollInvalidOption},
		{"option below the retract value", cs[1], id, -2, protocol.CodePollInvalidOption},
		{"not a member", ghost, id, 0, protocol.CodeRoomNotJoined},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			m := rlMark(cs...)
			plWant(t, e.plVote(hub, tc.who, tc.poll, tc.option), tc.want)
			rlQuiet(t, cs, m)
		})
	}
	v := e.plList(hub, cs[1])
	if v[0].TotalVotes != 0 || v[1].TotalVotes != 1 || v[1].MyVote != 0 {
		t.Fatalf("the refused votes changed something: %+v", v)
	}
}

// ---- close and delete ----

func TestPollsCloseAndDeletePermissions(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	host := e.client("Host")
	e.mustJoin(hub, host)
	pat := e.client("Pat") // a presenter that is not the host
	pat.ident = jtPresenterIdentity("oidc:pat|1")
	e.mustJoin(hub, pat)
	bob, carol := e.client("Bob"), e.client("Carol")
	e.mustJoin(hub, bob)
	e.mustJoin(hub, carol)
	all := []*jtClient{host, pat, bob, carol}

	cases := []struct {
		name string
		who  *jtClient
		del  bool
		want protocol.ErrorCode // "" = allowed
	}{
		{"creator closes", bob, false, ""},
		{"creator deletes", bob, true, ""},
		{"host closes", host, false, ""},
		{"host deletes", host, true, ""},
		{"presenter closes", pat, false, ""},
		{"presenter deletes", pat, true, ""},
		{"another guest cannot close", carol, false, protocol.CodeAuthForbidden},
		{"another guest cannot delete", carol, true, protocol.CodeAuthForbidden},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			id := e.plCreated(hub, bob, "Mine "+tc.name, []string{"a", "b"}, false)
			m := rlMark(all...)
			var o rlOut
			if tc.del {
				o = e.plDelete(hub, tc.who, id)
			} else {
				o = e.plClose(hub, tc.who, id)
			}
			if tc.want != "" {
				plWant(t, o, tc.want)
				rlQuiet(t, all, m)
				if v := e.plList(hub, carol); !plHas(v, id) || !plOpen(v, id) {
					t.Fatal("a refused request changed the poll")
				}
				return
			}
			plAck(t, o)
			for i, cl := range all {
				if tc.del {
					fr := rlSince(t, cl, m[i])
					var got []protocol.PollDeleted
					for _, env := range fr {
						if env.Type == "poll.deleted" {
							got = append(got, jtDecode[protocol.PollDeleted](t, env.Payload))
						}
					}
					if len(got) != 1 || got[0].PollID != id || got[0].DeletedBy != string(tc.who.pid) {
						t.Fatalf("%s got %+v", cl.join.DisplayName, got)
					}
					if types := jtTypes(t, cl.conn)[m[i]:]; cl == tc.who && types[len(types)-1] != "ack" {
						t.Fatalf("the ack must come after the push: %v", types)
					}
					continue
				}
				ups := plUpdates(t, cl, m[i])
				if len(ups) != 1 || ups[0].ClosedBy != string(tc.who.pid) || ups[0].CreatedBy != "" || ups[0].Poll.Open || ups[0].Poll.ID != id {
					t.Fatalf("%s got %+v", cl.join.DisplayName, ups)
				}
			}
			if v := e.plList(hub, carol); tc.del == plHas(v, id) || (!tc.del && plOpen(v, id)) {
				t.Fatalf("list after %s = %+v", tc.name, v)
			}
		})
	}
}

func TestPollsCloseAndDeleteErrors(t *testing.T) {
	e, hub, cs := plSetup(t, room.Config{}, "Alice", "Bob")
	id := e.plCreated(hub, cs[1], "q", []string{"a", "b"}, false)
	plAck(t, e.plVote(hub, cs[0], id, 1))
	plAck(t, e.plClose(hub, cs[1], id))
	plWant(t, e.plClose(hub, cs[1], id), protocol.CodePollClosed)   // closing twice
	plWant(t, e.plClose(hub, cs[0], id), protocol.CodePollClosed)   // also for a presenter
	plWant(t, e.plVote(hub, cs[0], id, 0), protocol.CodePollClosed) // the tally is frozen
	plWant(t, e.plClose(hub, cs[1], "01893333-0000-7000-8000-00000000dead"), protocol.CodePollNotFound)
	plWant(t, e.plDelete(hub, cs[1], "01893333-0000-7000-8000-00000000dead"), protocol.CodePollNotFound)
	plWant(t, e.plDelete(hub, e.client("Ghost"), id), protocol.CodeRoomNotJoined)
	if v := e.plList(hub, cs[0])[0]; v.Open || v.TotalVotes != 1 || v.MyVote != 1 { // a closed poll keeps its votes
		t.Fatalf("closed poll = %+v", v)
	}
	plAck(t, e.plDelete(hub, cs[1], id)) // a closed poll can be deleted
	plWant(t, e.plVote(hub, cs[0], id, 0), protocol.CodePollNotFound)
	plWant(t, e.plDelete(hub, cs[1], id), protocol.CodePollNotFound)
}

// ---- list and join ----

func TestPollsListAndJoinSnapshotAgree(t *testing.T) {
	e, hub, cs := plSetup(t, room.Config{}, "Alice", "Bob")
	a, b := cs[0], cs[1]
	// a room without polls: an empty array, never null
	if got := e.plList(hub, a); len(got) != 0 {
		t.Fatalf("polls = %+v", got)
	}
	o := e.join(hub, e.client("Early"))
	if !bytes.Contains(o.Res.Frame, []byte("\"polls\":[]")) {
		t.Fatalf("room.joined of a room without polls: %s", o.Res.Frame)
	}
	id1 := e.plCreated(hub, b, "First", []string{"a", "b"}, false)
	id2 := e.plCreated(hub, a, "Second", []string{"c", "d", "e"}, true)
	plAck(t, e.plVote(hub, a, id1, 1))
	plAck(t, e.plVote(hub, b, id2, 2))
	plAck(t, e.plClose(hub, a, id1))

	late := e.client("Late")
	joined := e.mustJoin(hub, late)
	list := e.plList(hub, late)
	if len(joined.Polls) != 2 || !reflect.DeepEqual(joined.Polls, list) {
		t.Fatalf("room.joined.polls = %+v\npoll.list     = %+v", joined.Polls, list)
	}
	if joined.Polls[0].ID != id1 || joined.Polls[1].ID != id2 || joined.Polls[0].Open || !joined.Polls[1].Open {
		t.Fatalf("polls = %+v, want creation order", joined.Polls)
	}
	if joined.Polls[0].IsMine || joined.Polls[0].MyVote != -1 {
		t.Fatalf("a stranger sees isMine/myVote of somebody else: %+v", joined.Polls[0])
	}
	// the members each get their own
	la, lb := e.plList(hub, a), e.plList(hub, b)
	if la[0].IsMine || !la[1].IsMine || la[0].MyVote != 1 || la[1].MyVote != -1 {
		t.Fatalf("alice sees %+v", la)
	}
	if !lb[0].IsMine || lb[1].IsMine || lb[0].MyVote != -1 || lb[1].MyVote != 2 {
		t.Fatalf("bob sees %+v", lb)
	}
}

// ---- the voter key ----

func TestPollsOneVotePerVoterKey(t *testing.T) {
	e := newJT(t, room.Config{AllowDuplicateNames: true})
	hub := e.hub("room-a")
	alice := e.client("Alice")
	e.mustJoin(hub, alice)
	bob := e.client("Bob")
	e.mustJoin(hub, bob)
	id := e.plCreated(hub, alice, "q", []string{"a", "b", "c"}, false)

	tab2 := e.plReload(bob) // a second tab of Bob: same browser, same name
	if joined := e.mustJoin(hub, tab2); len(joined.Polls) != 1 {
		t.Fatalf("polls at join = %+v", joined.Polls)
	}
	plAck(t, e.plVote(hub, bob, id, 1))
	if v := e.plList(hub, tab2)[0]; v.MyVote != 1 || v.TotalVotes != 1 { // the other tab sees the vote as its own
		t.Fatalf("second tab sees %+v", v)
	}
	plAck(t, e.plVote(hub, tab2, id, 2)) // ... and changes it
	if v := e.plList(hub, bob)[0]; v.MyVote != 2 || v.TotalVotes != 1 || !reflect.DeepEqual(plCounts(v), []int{0, 0, 1}) {
		t.Fatalf("one voter, two sessions: %+v", v)
	}
	plAck(t, e.plVote(hub, tab2, id, -1)) // retract from the other tab
	if v := e.plList(hub, bob)[0]; v.MyVote != -1 || v.TotalVotes != 0 {
		t.Fatalf("retract from the second tab: %+v", v)
	}

	// two people who share a browser (same client uuid, other name) are two voters
	mate := e.client("Housemate")
	mate.uuid, mate.join.ClientUUID = bob.uuid, bob.uuid
	e.mustJoin(hub, mate)
	plAck(t, e.plVote(hub, bob, id, 0))
	plAck(t, e.plVote(hub, mate, id, 0))
	if v := e.plList(hub, mate)[0]; v.TotalVotes != 2 || v.MyVote != 0 || !reflect.DeepEqual(v.Options[0].Voters, []string{"Bob", "Housemate"}) {
		t.Fatalf("two people on one browser: %+v", v)
	}
	// the same name on another browser is another voter, too
	twin := e.client("Bob")
	e.mustJoin(hub, twin)
	if v := e.plList(hub, twin)[0]; v.MyVote != -1 || v.TotalVotes != 2 {
		t.Fatalf("a namesake sees the vote of somebody else as its own: %+v", v)
	}
	plAck(t, e.plVote(hub, twin, id, 1))
	if v := e.plList(hub, twin)[0]; v.TotalVotes != 3 || v.MyVote != 1 {
		t.Fatalf("namesake: %+v", v)
	}
}

func TestPollsVoterKeySurvivesRenameAndReload(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	host := e.client("Host")
	e.mustJoin(hub, host)
	bob := e.client("Bob")
	e.mustJoin(hub, bob)
	id := e.plCreated(hub, bob, "q", []string{"a", "b"}, false)
	plAck(t, e.plVote(hub, bob, id, 0))

	// peer.rename does not change the key: the vote is replaced, the creator still manages the poll
	plAck(t, e.rlSubmit(hub, bob, func(b room.MemberCmd) room.Command { return room.RenameCmd{MemberCmd: b, DisplayName: "Robert"} }))
	plSettle(t, e, hub)
	plAck(t, e.plVote(hub, bob, id, 1))
	v := e.plList(hub, bob)[0]
	if v.TotalVotes != 1 || v.MyVote != 1 || !v.IsMine || !reflect.DeepEqual(v.Options[1].Voters, []string{"Robert"}) || v.CreatorName != "Bob" {
		t.Fatalf("after the rename: %+v", v)
	}

	// a reload keeps the key when it keeps the name it joined with; a stranger with that name is nobody
	if e.leave(hub, bob, protocol.LeaveLeft) != nil {
		t.Fatal("leave")
	}
	stranger := e.client("Bob")
	joined := e.mustJoin(hub, stranger)
	if p := joined.Polls[0]; p.IsMine || p.MyVote != -1 {
		t.Fatalf("a stranger sees %+v", p)
	}
	plWant(t, e.plClose(hub, stranger, id), protocol.CodeAuthForbidden)
	if e.leave(hub, stranger, protocol.LeaveLeft) != nil {
		t.Fatal("leave")
	}
	back := e.plReload(bob) // the same browser, and the name it joined with
	joined = e.mustJoin(hub, back)
	if p := joined.Polls[0]; !p.IsMine || p.MyVote != 1 {
		t.Fatalf("after a reload: %+v", p)
	}
	plAck(t, e.plClose(hub, back, id)) // still the creator, a guest: allowed by the key, not by the role
	if e.plList(hub, host)[0].Open {
		t.Fatal("not closed")
	}
	// the name that counts is the one at join: coming back as "Robert" is another voter
	if e.leave(hub, back, protocol.LeaveLeft) != nil {
		t.Fatal("leave")
	}
	robert := e.plReload(bob)
	robert.join.DisplayName = "Robert"
	if p := e.mustJoin(hub, robert).Polls[0]; p.IsMine || p.MyVote != -1 {
		t.Fatalf("joined under the new name: %+v", p)
	}
}

func TestPollsPinsFollowTheMembership(t *testing.T) {
	e, hub, cs := plSetup(t, room.Config{}, "Host")
	e.plCreated(hub, cs[0], "q", []string{"a", "b"}, false)
	for i := range 80 {
		c := e.client(fmt.Sprintf("Visitor %d", i))
		e.mustJoin(hub, c)
		if e.leave(hub, c, protocol.LeaveLeft) != nil {
			t.Fatal("leave")
		}
	}
	var pins int
	run(t, hub, func(a room.HubAccess) { pins = a.PollPins() })
	if pins > 20 {
		t.Fatalf("%d voter keys held for one member", pins)
	}
}

// The key of a voter is never on the wire, in a log line or in the rendering of a command.
func TestPollsVoterKeyAndTextsStayOutOfFramesAndLogs(t *testing.T) {
	const canary = "CANARY-POLL-5d2e91"
	var logs rlBuf
	e := newJT(t, room.Config{}, func(_ *jtEnv, d *room.Deps) {
		d.Logger = slog.New(slog.NewTextHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
	})
	hub := e.hub("room-a")
	cs := e.rlRoom(hub, "Alice", "Bob")
	id := e.plCreated(hub, cs[1], canary, []string{canary + "-a", canary + "-b"}, false)
	plAck(t, e.plVote(hub, cs[0], id, 1))
	plSettle(t, e, hub)
	e.plList(hub, cs[0])
	plWant(t, e.plVote(hub, cs[0], id, 7), protocol.CodePollInvalidOption)
	plWant(t, e.plVote(hub, cs[0], "01893333-0000-7000-8000-00000000dead", 0), protocol.CodePollNotFound)
	plAck(t, e.plClose(hub, cs[1], id))
	plAck(t, e.plDelete(hub, cs[1], id))
	roomtest.Sync(t, hub)

	for _, cl := range cs {
		for _, f := range cl.conn.Frames() {
			if bytes.Contains(f.Bytes, []byte("clientUuid")) {
				t.Fatalf("a frame to %s carries a client uuid field: %s", cl.join.DisplayName, f.Bytes)
			}
			for _, other := range cs {
				if bytes.Contains(f.Bytes, []byte(other.uuid)) {
					t.Fatalf("a frame carries the client uuid of %s: %s", other.join.DisplayName, f.Bytes)
				}
			}
		}
	}
	out := logs.String()
	for _, secret := range []string{cs[0].uuid, cs[1].uuid, canary} {
		if strings.Contains(out, secret) {
			t.Fatalf("%q reached the log:\n%s", secret, out)
		}
	}
	if strings.Contains(out, "member_unanswered") {
		t.Fatalf("a poll handler left a request unanswered:\n%s", out)
	}
	for _, cmd := range []any{
		room.PollCreateCmd{Question: canary, Options: []string{canary}},
		&room.PollCreateCmd{Question: canary},
		room.PollVoteCmd{PollID: canary},
	} {
		for _, f := range []string{"%v", "%+v", "%#v", "%s"} {
			if s := fmt.Sprintf(f, cmd); strings.Contains(s, canary) {
				t.Fatalf("%s prints the text of a poll: %s", f, s)
			}
		}
	}
}

// ---- fan-out ----

// The cost of an update does not grow with the number of recipients: one frame is encoded per distinct
// (isMine, myVote) pair, whatever the number of members, and the recipients of a class share the same bytes.
func TestPollsFanOutEncodesOncePerView(t *testing.T) {
	e := newJT(t, room.Config{})
	e.limits.MaxParticipants = 100
	hub := e.hub("room-a")
	const n = 50
	cs := make([]*jtClient, n)
	for i := range cs {
		cs[i] = e.client(fmt.Sprintf("Peer %02d", i))
		e.mustJoin(hub, cs[i])
	}
	id := e.plCreated(hub, cs[0], "q", []string{"a", "b", "c"}, false)
	encodes := func() int {
		var v int
		run(t, hub, func(a room.HubAccess) { v = a.PollEncodes() })
		return v
	}
	if got := encodes(); got != 2 { // the creator's view and everybody else's
		t.Fatalf("create to %d members encoded %d frames, want 2", n, got)
	}
	for round := 1; round <= 6; round++ {
		plSettle(t, e, hub)
		before := encodes()
		m := rlMark(cs...)
		plAck(t, e.plVote(hub, cs[round], id, round%3))
		// the creator, the voters of a, b and c, the members that did not vote: at most options+2 distinct views
		if got := encodes() - before; got < 1 || got > 5 {
			t.Fatalf("round %d: an update to %d members encoded %d frames", round, n, got)
		}
		for i, cl := range cs {
			if len(rlSince(t, cl, m[i])) == 0 {
				t.Fatalf("round %d: %s got nothing", round, cl.join.DisplayName)
			}
		}
		// two members that did not vote get the very same frame
		if x, y := cs[20].conn.Frames()[m[20]:], cs[30].conn.Frames()[m[30]:]; len(x) != 1 || len(y) != 1 || !bytes.Equal(x[0].Bytes, y[0].Bytes) {
			t.Fatalf("round %d: two spectators got different frames", round)
		}
	}
}

// A client that does not read is closed and the hub goes on: the vote is answered and the others are told.
func TestPollsSlowConsumerIsClosedAndDoesNotStallTheHub(t *testing.T) {
	e, hub, cs := plSetup(t, room.Config{}, "Alice", "Bob", "Carol")
	id := e.plCreated(hub, cs[0], "q", []string{"a", "b"}, false)
	plSettle(t, e, hub)
	cs[2].conn.SetSendOK(false)
	m := rlMark(cs...)
	plAck(t, e.plVote(hub, cs[1], id, 0))
	if !hasClose(cs[2].conn, protocol.CloseSlowConsumer) || e.h.Metrics.SendsDropped.Load() < 1 {
		t.Fatalf("the slow client was not closed: %+v", cs[2].conn.Closes())
	}
	if ups := plUpdates(t, cs[0], m[0]); len(ups) != 1 || ups[0].Poll.TotalVotes != 1 {
		t.Fatalf("alice got %+v", ups)
	}
	roomtest.Sync(t, hub)
}

// ---- throttle ----

func TestPollsLiveUpdatesAreThrottled(t *testing.T) {
	e, hub, cs := plSetup(t, room.Config{}, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	timers := e.h.Clock.Pending()
	id := e.plCreated(hub, a, "q", []string{"x", "y"}, false)
	plSettle(t, e, hub)

	m := rlMark(cs...)
	plAck(t, e.plVote(hub, b, id, 0)) // the poll was quiet: pushed to everybody at once
	for i, cl := range cs {
		if ups := plUpdates(t, cl, m[i]); len(ups) != 1 || ups[0].Poll.TotalVotes != 1 {
			t.Fatalf("leading edge: %s got %+v", cl.join.DisplayName, ups)
		}
	}
	e.h.Clock.Advance(10 * time.Millisecond)
	m = rlMark(cs...)
	plAck(t, e.plVote(hub, c, id, 1)) // inside the window: the voter sees it, the others wait
	e.h.Clock.Advance(10 * time.Millisecond)
	plAck(t, e.plVote(hub, b, id, 1))
	if ups := plUpdates(t, c, m[2]); len(ups) != 1 || ups[0].Poll.MyVote != 1 || ups[0].Poll.TotalVotes != 2 {
		t.Fatalf("the voter must see its own result at once: %+v", ups)
	}
	if ups := plUpdates(t, b, m[1]); len(ups) != 1 || ups[0].Poll.MyVote != 1 || !reflect.DeepEqual(plCounts(ups[0].Poll), []int{0, 2}) {
		t.Fatalf("the second voter must see its own result at once: %+v", ups)
	}
	rlQuiet(t, []*jtClient{a}, []int{m[0]})
	var pending int
	run(t, hub, func(h room.HubAccess) { pending = h.PollPending() })
	if pending != 1 {
		t.Fatalf("pending polls = %d", pending)
	}
	e.h.Clock.Advance(79 * time.Millisecond) // 99 ms after the last push to everybody
	roomtest.Sync(t, hub)
	rlQuiet(t, []*jtClient{a}, []int{m[0]})

	e.h.Clock.Advance(time.Millisecond) // 100 ms: the end of the window pushes the final tally to everybody, once
	roomtest.Sync(t, hub)
	for i, cl := range cs {
		ups := plUpdates(t, cl, m[i])
		last := ups[len(ups)-1]
		if (cl == a && len(ups) != 1) || last.Poll.TotalVotes != 2 || !reflect.DeepEqual(plCounts(last.Poll), []int{0, 2}) {
			t.Fatalf("trailing edge: %s got %d updates, last %+v", cl.join.DisplayName, len(ups), last.Poll)
		}
	}
	run(t, hub, func(h room.HubAccess) { pending = h.PollPending() })
	if pending != 0 || e.h.Clock.Pending() != timers {
		t.Fatalf("after the flush: %d pending polls, %d timers (want %d)", pending, e.h.Clock.Pending(), timers)
	}

	// the next vote after a quiet window is a leading edge again
	plSettle(t, e, hub)
	m = rlMark(cs...)
	plAck(t, e.plVote(hub, a, id, 0))
	if ups := plUpdates(t, c, m[2]); len(ups) != 1 || ups[0].Poll.TotalVotes != 3 {
		t.Fatalf("leading edge after the window: %+v", ups)
	}
	if e.h.Metrics.Panics.Load() != 0 {
		t.Fatal("the hub panicked")
	}
}

// A close is pushed at once with the final tally and ends the window; a delete drops it: neither leaves a timer or a late push.
func TestPollsCloseAndDeleteEndThePendingWindow(t *testing.T) {
	for _, del := range []bool{false, true} {
		t.Run(fmt.Sprintf("delete=%v", del), func(t *testing.T) {
			e, hub, cs := plSetup(t, room.Config{}, "Alice", "Bob")
			timers := e.h.Clock.Pending()
			id := e.plCreated(hub, cs[0], "q", []string{"x", "y"}, false)
			plAck(t, e.plVote(hub, cs[1], id, 0)) // inside the window of the create: pending
			var pending int
			run(t, hub, func(h room.HubAccess) { pending = h.PollPending() })
			if pending != 1 || e.h.Clock.Pending() != timers+1 {
				t.Fatalf("pending=%d timers=%d (base %d)", pending, e.h.Clock.Pending(), timers)
			}
			m := rlMark(cs...)
			if del {
				plAck(t, e.plDelete(hub, cs[0], id))
			} else {
				plAck(t, e.plClose(hub, cs[0], id))
				if ups := plUpdates(t, cs[0], m[0]); len(ups) != 1 || ups[0].Poll.Open || ups[0].Poll.TotalVotes != 1 {
					t.Fatalf("close must carry the final tally: %+v", ups)
				}
			}
			after := rlMark(cs...)
			e.h.Clock.Advance(time.Second)
			roomtest.Sync(t, hub)
			rlQuiet(t, cs, after)
			if e.h.Clock.Pending() != timers || e.h.Metrics.Panics.Load() != 0 {
				t.Fatalf("timers = %d (want %d), panics = %d", e.h.Clock.Pending(), timers, e.h.Metrics.Panics.Load())
			}
		})
	}
}

// ---- concurrency ----

// 50 members vote at the same time, ten of them as a second session of a person who is already voting: whatever the
// order the hub processes them in, there is ONE vote per voter key (R5), the tallies agree for everybody and the
// last push of every client is the final state.
func TestPollsFiftyPeersVoteConcurrently(t *testing.T) {
	const n, twins, ops = 50, 10, 8
	e := newJT(t, room.Config{AllowDuplicateNames: true})
	e.limits.MaxParticipants = 100
	hub := e.hub("room-a")
	cs := make([]*jtClient, n)
	for i := range cs {
		cs[i] = e.client(fmt.Sprintf("Peer %02d", i))
		if i >= n-twins { // the last ten are second sessions of the first ten people
			src := cs[i-(n-twins)]
			cs[i].uuid, cs[i].join.ClientUUID, cs[i].join.DisplayName = src.uuid, src.uuid, src.join.DisplayName
		}
		e.mustJoin(hub, cs[i])
	}
	id := e.plCreated(hub, cs[0], "Who is in?", plNames(4), false)

	last := make([]int, n) // the option of the last request of each session
	errs := make(chan error, n)
	var wg sync.WaitGroup
	for i := range cs {
		wg.Add(1)
		go func() {
			defer wg.Done()
			rng := rand.New(rand.NewPCG(uint64(i), 18)) // #nosec G115 -- the index of a test goroutine, never negative
			for range ops {
				opt := rng.IntN(5) - 1 // -1 (retract) .. 3
				last[i] = opt
				ch := room.NewReply[room.MemberResult]()
				cmd := room.PollVoteCmd{MemberCmd: room.MemberCmd{Session: cs[i].sid, ID: jtUUID("01893333", e.seq.Add(1)), Request: true, Reply: ch}, PollID: id, Option: opt}
				if err := hub.Submit(bg(), cmd); err != nil {
					errs <- err
					return
				}
				rep, err := room.Await(bg(), hub, ch)
				if err != nil {
					errs <- fmt.Errorf("peer %d: %w", i, err)
					return
				}
				if rep.Err != nil {
					errs <- fmt.Errorf("peer %d: refused with %s", i, rep.Err.Code)
					return
				}
			}
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}
	plSettle(t, e, hub) // the end of the window: everybody gets the final tally

	person := func(i int) int { return i % (n - twins) } // the voter key of session i
	votes := map[int]int{}                               // person -> final option, -1 = none
	first := e.plList(hub, cs[0])[0]
	for i, cl := range cs {
		v := e.plList(hub, cl)[0]
		if !reflect.DeepEqual(v.Options, first.Options) || v.TotalVotes != first.TotalVotes {
			t.Fatalf("session %d sees another tally: %+v vs %+v", i, v, first)
		}
		if p, seen := votes[person(i)]; seen && p != v.MyVote {
			t.Fatalf("two sessions of one person disagree: %d vs %d", p, v.MyVote)
		}
		votes[person(i)] = v.MyVote
		switch {
		case i < n-twins && i >= twins: // a person with one session: its last request decides
			if v.MyVote != last[i] {
				t.Fatalf("session %d voted %d last, sees %d", i, last[i], v.MyVote)
			}
		case v.MyVote != last[person(i)] && v.MyVote != last[person(i)+n-twins]: // the last processed request of one of the two decides
			t.Fatalf("person %d: %d is neither of the last requests %d / %d", person(i), v.MyVote, last[person(i)], last[person(i)+n-twins])
		}
		ups := plUpdates(t, cl, 0)
		lastUp := ups[len(ups)-1].Poll
		if !reflect.DeepEqual(lastUp.Options, v.Options) || lastUp.MyVote != v.MyVote || lastUp.IsMine != v.IsMine {
			t.Fatalf("session %d: the last push is not the final state:\n%+v\n%+v", i, lastUp, v)
		}
	}
	want, perOption := 0, make([]int, 4)
	for _, opt := range votes {
		if opt >= 0 {
			want++
			perOption[opt]++
		}
	}
	if first.TotalVotes != want || !reflect.DeepEqual(plCounts(first), perOption) {
		t.Fatalf("tally %v (total %d), the distinct voters hold %v (total %d)", plCounts(first), first.TotalVotes, perOption, want)
	}
	for k, o := range first.Options {
		if len(o.Voters) != o.Votes {
			t.Fatalf("option %d: %d names for %d votes", k, len(o.Voters), o.Votes)
		}
	}
}

// Random sequences against a reference model: a map from person to option.
func TestPollsRandomVotesMatchAReferenceModel(t *testing.T) {
	for seed := range uint64(6) {
		t.Run(fmt.Sprintf("seed=%d", seed), func(t *testing.T) {
			e := newJT(t, room.Config{AllowDuplicateNames: true})
			hub := e.hub("room-a")
			const people, sessions = 4, 7 // sessions 4..6 are second sessions of people 0..2
			cs := make([]*jtClient, sessions)
			for i := range cs {
				cs[i] = e.client(fmt.Sprintf("Person %d", i%people))
				if i >= people {
					cs[i].uuid, cs[i].join.ClientUUID = cs[i-people].uuid, cs[i-people].uuid
				}
				e.mustJoin(hub, cs[i])
			}
			id := e.plCreated(hub, cs[0], "q", plNames(3), false)
			model := map[int]int{}
			rng := rand.New(rand.NewPCG(seed, 7))
			for step := range 120 {
				s := rng.IntN(sessions)
				opt := rng.IntN(5) - 1 // -1 retracts, 0..2 are options, 3 is out of range
				o := e.plVote(hub, cs[s], id, opt)
				switch {
				case opt >= 3:
					plWant(t, o, protocol.CodePollInvalidOption)
				case opt < 0:
					plAck(t, o)
					delete(model, s%people)
				default:
					plAck(t, o)
					model[s%people] = opt
				}
				q := rng.IntN(sessions)
				v := e.plList(hub, cs[q])[0]
				want := make([]int, 3)
				for _, o := range model {
					want[o]++
				}
				myWant := -1
				if o, ok := model[q%people]; ok {
					myWant = o
				}
				if !reflect.DeepEqual(plCounts(v), want) || v.MyVote != myWant || v.TotalVotes != len(model) {
					t.Fatalf("step %d: session %d sees %+v, the model says %v / my vote %d", step, q, v, want, myWant)
				}
			}
		})
	}
}

// ---- lifetime ----

func TestPollsOutliveAnEmptyRoomWhileTheHubLives(t *testing.T) {
	e, hub, cs := plSetup(t, room.Config{}, "Alice", "Bob")
	id := e.plCreated(hub, cs[1], "q", []string{"a", "b"}, false)
	plAck(t, e.plVote(hub, cs[0], id, 1))
	for _, cl := range cs {
		if e.leave(hub, cl, protocol.LeaveLeft) != nil {
			t.Fatal("leave")
		}
	}
	joined := e.mustJoin(hub, e.client("Carol"))
	if len(joined.Polls) != 1 || joined.Polls[0].ID != id || joined.Polls[0].TotalVotes != 1 || joined.Polls[0].IsMine {
		t.Fatalf("polls after the room was empty: %+v", joined.Polls)
	}
}

// The polls are part of the last consistent state of the hub: after a rebuild every member gets them in the fresh room.joined,
// each with its own view, and the voter keys still match (the creator still manages its poll, a vote is replaced, not added).
func TestPollsSurviveARebuildOfTheHub(t *testing.T) {
	e, old, cs := plSetup(t, room.Config{}, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	id := e.plCreated(old, b, "q", []string{"x", "y"}, false)
	plAck(t, e.plVote(old, c, id, 1))
	plAck(t, e.plVote(old, a, id, 0))
	var seeded int
	run(t, old, func(h room.HubAccess) { seeded = h.PollSeedCount() })
	if seeded != 1 {
		t.Fatalf("the rebuild seed holds %d polls", seeded)
	}
	m := rlMark(cs...)
	for range 5 {
		panicOnce(t, old)
	}
	waitDone(t, old)
	cur := mustGet(t, e.h, "room-a")
	roomtest.Sync(t, cur)
	if e.h.Metrics.Rebuilds.Load() != 1 {
		t.Fatalf("rebuilds = %d", e.h.Metrics.Rebuilds.Load())
	}
	want := map[*jtClient]struct {
		mine bool
		vote int
	}{a: {false, 0}, b: {true, -1}, c: {false, 1}}
	for i, cl := range cs {
		var joined *protocol.RoomJoined
		for _, f := range cl.conn.Frames()[m[i]:] {
			if jtEnvelope(t, f.Bytes).Type == "room.joined" {
				j := jtDecodeJoined(t, f.Bytes)
				joined = &j
			}
		}
		if joined == nil || len(joined.Polls) != 1 {
			t.Fatalf("%s: no polls after the rebuild: %v", cl.join.DisplayName, jtTypes(t, cl.conn)[m[i]:])
		}
		p := joined.Polls[0]
		if w := want[cl]; p.ID != id || p.IsMine != w.mine || p.MyVote != w.vote || p.TotalVotes != 2 || !reflect.DeepEqual(plCounts(p), []int{1, 1}) {
			t.Fatalf("%s sees %+v after the rebuild", cl.join.DisplayName, p)
		}
	}
	plAck(t, e.plVote(cur, c, id, 0)) // replaced, not added
	if v := e.plList(cur, c)[0]; v.TotalVotes != 2 || !reflect.DeepEqual(plCounts(v), []int{2, 0}) {
		t.Fatalf("after the rebuild: %+v", v)
	}
	plWant(t, e.plDelete(cur, c, id), protocol.CodeAuthForbidden)
	plAck(t, e.plClose(cur, b, id)) // the creator, a guest, still manages it
}

// A command built by something other than the router cannot break the limits, and every poll command is answered exactly once.
func TestPollsCommandsAreRevalidatedAndAlwaysAnswered(t *testing.T) {
	var logs rlBuf
	e := newJT(t, room.Config{}, func(_ *jtEnv, d *room.Deps) {
		d.Logger = slog.New(slog.NewTextHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
	})
	hub := e.hub("room-a")
	cs := e.rlRoom(hub, "Alice")
	if o := e.plCreate(hub, cs[0], strings.Repeat("q", 5000), []string{"a", "b"}, false); o.Err == nil {
		t.Fatalf("an oversized question was accepted: %+v", o)
	}
	plWant(t, e.plCreate(hub, cs[0], "q", plNames(40), false), protocol.CodePollInvalidOptions)
	plAck(t, e.plCreate(hub, cs[0], "q", []string{"a", "b"}, false))
	// an event is not a request: refused as internal, and not answered twice
	ev := e.rlEvent(hub, cs[0], func(b room.MemberCmd) room.Command { return room.PollListCmd{MemberCmd: b} })
	if ev.Err == nil || ev.Err.Code != protocol.CodeInternal {
		t.Fatalf("a poll.list sent as an event: %+v", ev)
	}
	roomtest.Sync(t, hub)
	if strings.Contains(logs.String(), "member_unanswered") {
		t.Fatalf("unanswered:\n%s", logs.String())
	}
}

// ---- bounds (review 1) ----

// A member that joins under a new name again and again and votes on every poll must not make the room unjoinable:
// the voters of a poll are bounded, and room.joined, poll.list and poll.update stay under the cap whatever the texts.
func TestPollsDistinctVotersAreBoundedAndTheRoomStaysJoinable(t *testing.T) {
	e := newJT(t, room.Config{})
	e.limits.MaxParticipants = 100
	hub := e.hub("room-a")
	host := e.client("Host")
	e.mustJoin(hub, host)
	ids := make([]string, 0, protocol.PollsPerRoomMax)
	for i := range protocol.PollsPerRoomMax { // the longest texts the protocol allows, all of them escaped by the encoder
		opts := make([]string, protocol.PollOptionsMax)
		for j := range opts {
			opts[j] = fmt.Sprintf("%02d%d", i, j) + strings.Repeat("<", protocol.PollOptionMaxLen-3)
		}
		ids = append(ids, e.plCreated(hub, host, fmt.Sprintf("%02d", i)+strings.Repeat("<", protocol.PollQuestionMaxLen-2), opts, false))
	}
	const cycles = 70 // more than the bound of 64
	refused := 0
	for n := range cycles {
		c := e.client(fmt.Sprintf("%03d", n) + strings.Repeat("<", protocol.DisplayNameMaxLen-3))
		o := e.join(hub, c)
		if o.Err != nil || o.Res.Type != "room.joined" {
			t.Fatalf("join %d refused: %+v", n, o)
		}
		if len(o.Res.Frame) > 3*protocol.OutboundEnvelopeMaxBytes/4 {
			t.Fatalf("join %d: room.joined has %d bytes, over the budget of the polls", n, len(o.Res.Frame))
		}
		for _, id := range ids {
			o := e.plVote(hub, c, id, 0)
			if n < 64 {
				plAck(t, o)
			} else {
				plWant(t, o, protocol.CodePollLimitReached)
				refused++
			}
		}
		if e.leave(hub, c, protocol.LeaveLeft) != nil {
			t.Fatal("leave")
		}
	}
	if refused != (cycles-64)*protocol.PollsPerRoomMax {
		t.Fatalf("refused = %d", refused)
	}
	// the host asks, and a normal user joins: both fit the cap, and nobody was closed as a slow consumer
	o := e.rlSubmit(hub, host, func(b room.MemberCmd) room.Command { return room.PollListCmd{MemberCmd: b} })
	if o.Err != nil || len(o.Res.Frame) > protocol.OutboundEnvelopeMaxBytes {
		t.Fatalf("poll.list: %+v %d bytes", o.Err, len(o.Res.Frame))
	}
	list := e.plList(hub, host)
	for i, p := range list {
		if p.TotalVotes != 64 {
			t.Fatalf("poll %d has %d votes, want the bound of 64", i, p.TotalVotes)
		}
	}
	late := e.client("Late")
	joined := e.join(hub, late)
	if joined.Err != nil || joined.Res.Type != "room.joined" || len(joined.Res.Frame) > 3*protocol.OutboundEnvelopeMaxBytes/4 {
		t.Fatalf("a normal user cannot join: %+v (%d bytes)", joined.Err, len(joined.Res.Frame))
	}
	t.Logf("worst case: room.joined = %d bytes, poll.list = %d bytes", len(joined.Res.Frame), len(o.Res.Frame))
	if len(host.conn.Closes()) != 0 || len(late.conn.Closes()) != 0 {
		t.Fatalf("a member was closed: %+v %+v", host.conn.Closes(), late.conn.Closes())
	}
	for _, f := range host.conn.Frames() {
		if len(f.Bytes) > protocol.OutboundEnvelopeMaxBytes {
			t.Fatalf("a frame of %d bytes was queued", len(f.Bytes))
		}
	}
}

// At the bound a new voter is refused with poll.limit_reached; whoever has voted can still change or retract, and a retract frees a place.
func TestPollsVoterBoundNewVoterRefusedExistingOneFree(t *testing.T) {
	e, hub, cs := plSetup(t, room.Config{}, "Alice", "Bob", "Carol", "Dave")
	a, b, c, d := cs[0], cs[1], cs[2], cs[3]
	id := e.plCreated(hub, a, "q", []string{"x", "y"}, false)
	run(t, hub, func(h room.HubAccess) { h.SetPollBounds(2, 0, 0) })
	plAck(t, e.plVote(hub, b, id, 0))
	plAck(t, e.plVote(hub, c, id, 1))
	m := rlMark(cs...)
	plWant(t, e.plVote(hub, d, id, 0), protocol.CodePollLimitReached)
	plWant(t, e.plVote(hub, a, id, 1), protocol.CodePollLimitReached)
	rlQuiet(t, cs, m)
	plAck(t, e.plVote(hub, d, id, -1)) // retracting a vote that does not exist is not a new voter
	plAck(t, e.plVote(hub, b, id, 1))  // change at the bound
	plAck(t, e.plVote(hub, c, id, -1)) // retract frees a place
	plAck(t, e.plVote(hub, d, id, 0))
	if v := e.plList(hub, a)[0]; v.TotalVotes != 2 || !reflect.DeepEqual(plCounts(v), []int{1, 1}) {
		t.Fatalf("poll = %+v", v)
	}
}

// If a view exceeds the budget anyway, the voter names are left out and nothing breaks: the join succeeds, and no frame over the cap is queued.
func TestPollsSafetyNetDropsVoterNamesNotTheJoin(t *testing.T) {
	e, hub, cs := plSetup(t, room.Config{}, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	id := e.plCreated(hub, a, "q", []string{"x", "y"}, false)
	plAck(t, e.plVote(hub, b, id, 0))
	plAck(t, e.plVote(hub, c, id, 1))
	plSettle(t, e, hub) // the flush of the votes made inside the window of the create
	plSettle(t, e, hub) // a quiet window: the next vote is pushed to everybody at once
	full := e.plList(hub, a)[0]
	if len(full.Options[0].Voters) != 1 {
		t.Fatalf("names missing before the bounds were lowered: %+v", full)
	}
	// the size of the update of a vote with its names, to put the cap just under it
	m := rlMark(cs...)
	plAck(t, e.plVote(hub, a, id, 0))
	sizeOf := func(cl *jtClient, since int) int {
		for _, f := range cl.conn.Frames()[since:] {
			if jtEnvelope(t, f.Bytes).Type == "poll.update" {
				return len(f.Bytes)
			}
		}
		t.Fatal("no update")
		return 0
	}
	withNames := sizeOf(b, m[1])
	plSettle(t, e, hub)
	run(t, hub, func(h room.HubAccess) { h.SetPollBounds(0, 420, withNames-1) }) // the estimate of the poll is 446 bytes with three names, 404 without
	if v := e.plList(hub, a)[0]; len(v.Options[0].Voters) != 0 || len(v.Options[1].Voters) != 0 || v.TotalVotes != 3 || !reflect.DeepEqual(plCounts(v), []int{2, 1}) {
		t.Fatalf("poll.list over the budget = %+v, want the counts without names", v)
	}
	joined := e.mustJoin(hub, e.client("Late"))
	if len(joined.Polls) != 1 || joined.Polls[0].TotalVotes != 3 || len(joined.Polls[0].Options[0].Voters) != 0 {
		t.Fatalf("room.joined over the budget = %+v", joined.Polls)
	}
	m = rlMark(cs...)
	plAck(t, e.plVote(hub, a, id, 1))
	for i, cl := range cs {
		for _, f := range cl.conn.Frames()[m[i]:] {
			if len(f.Bytes) >= withNames {
				t.Fatalf("%s: a frame of %d bytes was queued over the cap of %d", cl.join.DisplayName, len(f.Bytes), withNames-1)
			}
		}
	}
	if ups := plUpdates(t, b, m[1]); len(ups) != 1 || ups[0].Poll.TotalVotes != 3 || len(ups[0].Poll.Options[1].Voters) != 0 {
		t.Fatalf("update over the cap = %+v", ups)
	}
	// a frame that does not fit even without names is dropped, never queued
	run(t, hub, func(h room.HubAccess) { h.SetPollBounds(0, 0, 50) })
	plSettle(t, e, hub)
	m = rlMark(cs...)
	plAck(t, e.plVote(hub, a, id, 0))
	rlQuiet(t, cs[1:], m[1:])
}

// ---- rename, rebuild, throttle edges (review 1) ----

// The key pinned at join survives a rebuild even after a rename: the poll is still the member's, with its vote.
func TestPollsRenameThenRebuildKeepsTheVoterKey(t *testing.T) {
	e, old, cs := plSetup(t, room.Config{}, "Alice", "Bob")
	b := cs[1]
	id := e.plCreated(old, b, "q", []string{"x", "y"}, false)
	plAck(t, e.plVote(old, b, id, 1))
	plAck(t, e.rlSubmit(old, b, func(c room.MemberCmd) room.Command { return room.RenameCmd{MemberCmd: c, DisplayName: "Robert"} }))
	m := rlMark(cs...)
	for range 5 {
		panicOnce(t, old)
	}
	waitDone(t, old)
	cur := mustGet(t, e.h, "room-a")
	roomtest.Sync(t, cur)
	var joined *protocol.RoomJoined
	for _, f := range b.conn.Frames()[m[1]:] {
		if jtEnvelope(t, f.Bytes).Type == "room.joined" {
			j := jtDecodeJoined(t, f.Bytes)
			joined = &j
		}
	}
	if joined == nil || len(joined.Polls) != 1 || !joined.Polls[0].IsMine || joined.Polls[0].MyVote != 1 {
		t.Fatalf("after rename and rebuild: %+v", joined)
	}
	plAck(t, e.plVote(cur, b, id, 0)) // replaced, not added
	if v := e.plList(cur, b)[0]; v.TotalVotes != 1 || v.MyVote != 0 {
		t.Fatalf("after the rebuild: %+v", v)
	}
	plAck(t, e.plClose(cur, b, id))
}

// The flush starts a new window: a vote right after it is not pushed to everybody (never two fan-outs within 100 ms).
func TestPollsFlushStartsANewWindow(t *testing.T) {
	e, hub, cs := plSetup(t, room.Config{}, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	id := e.plCreated(hub, a, "q", []string{"x", "y"}, false)
	plSettle(t, e, hub)
	plAck(t, e.plVote(hub, b, id, 0)) // leading edge
	e.h.Clock.Advance(10 * time.Millisecond)
	plAck(t, e.plVote(hub, c, id, 1)) // pending
	e.h.Clock.Advance(90 * time.Millisecond)
	roomtest.Sync(t, hub) // the flush ran: a new window starts now
	m := rlMark(cs...)
	e.h.Clock.Advance(time.Millisecond)
	plAck(t, e.plVote(hub, a, id, 0))
	if got := plUpdates(t, a, m[0]); len(got) != 1 {
		t.Fatalf("the voter must see its own vote: %+v", got)
	}
	rlQuiet(t, []*jtClient{b, c}, []int{m[1], m[2]}) // inside the window of the flush: the others wait
	e.h.Clock.Advance(99 * time.Millisecond)
	roomtest.Sync(t, hub)
	for _, cl := range []*jtClient{b, c} {
		i := map[*jtClient]int{b: 1, c: 2}[cl]
		if ups := plUpdates(t, cl, m[i]); len(ups) != 1 || ups[0].Poll.TotalVotes != 3 {
			t.Fatalf("%s got %+v at the end of the window", cl.join.DisplayName, ups)
		}
	}
}

// The same session that leaves and joins again under another name is another voter: the key is pinned at every join.
func TestPollsRejoinOfTheSameSessionUnderAnotherNameIsAnotherVoter(t *testing.T) {
	e, hub, cs := plSetup(t, room.Config{}, "Alice", "Bob")
	bob := cs[1]
	id := e.plCreated(hub, bob, "q", []string{"x", "y"}, false)
	plAck(t, e.plVote(hub, bob, id, 1))
	if e.leave(hub, bob, protocol.LeaveLeft) != nil {
		t.Fatal("leave")
	}
	bob.join.DisplayName = "Bobby" // same session, same peer id, same browser, another name
	joined := e.mustJoin(hub, bob)
	if p := joined.Polls[0]; p.IsMine || p.MyVote != -1 || p.TotalVotes != 1 {
		t.Fatalf("joined under a new name: %+v", p)
	}
	plWant(t, e.plClose(hub, bob, id), protocol.CodeAuthForbidden)
	plAck(t, e.plVote(hub, bob, id, 0))
	if v := e.plList(hub, bob)[0]; v.TotalVotes != 2 {
		t.Fatalf("poll = %+v", v)
	}
}
