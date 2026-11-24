package signaling

import (
	"context"
	"reflect"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// Tests of the poll.* requests over the generic member path (dispatch_polls.go), P2-T18. Helpers carry the t18 prefix.

// t18Pace moves the fake clock between two poll requests of a connection: the poll bucket is 10/s with a burst
// of 3, and the hub pushes a vote to everybody at once only when the poll has been quiet for 100 ms.
func t18Pace(x *t13) { x.clk.Advance(200 * time.Millisecond) }

func t18PollView(t *testing.T, env protocol.Envelope) protocol.PollUpdate {
	t.Helper()
	u := jtDecode[protocol.PollUpdate](t, env.Payload)
	if err := u.Poll.Validate(protocol.NewValidator()); err != nil {
		t.Fatalf("poll view: %v", err)
	}
	return u
}

func TestPollsOverWebSocketEachRecipientGetsItsOwnView(t *testing.T) {
	x := newT13(t)
	cs := x.room("room-a", "Alice", "Bob")
	a, b := cs[0], cs[1]

	id := a.send("poll.create", "room-a", "", protocol.PollCreate{Question: "Lunch?", Options: []string{"Pizza", "pizza", "Sushi"}})
	push := a.recv() // 02 section 3.6 rule 6: the update reaches the sender before its ack
	if push.Type != "poll.update" {
		t.Fatalf("first frame = %s, want poll.update before the ack", push.Type)
	}
	mine := t18PollView(t, push)
	ack := a.recvAck(id)
	res := jtDecode[protocol.PollCreateResult](t, ack.Result)
	if !ack.OK || res.PollID == "" || mine.Poll.ID != res.PollID || !mine.Poll.IsMine || mine.CreatedBy != a.w.PeerID || len(mine.Poll.Options) != 2 {
		t.Fatalf("ack = %+v, mine = %+v", ack, mine)
	}
	pid := res.PollID
	theirs := t18PollView(t, b.recvType("poll.update"))
	if theirs.Poll.ID != res.PollID || theirs.Poll.IsMine || theirs.CreatedBy != a.w.PeerID {
		t.Fatalf("bob's view = %+v", theirs)
	}

	t18Pace(x)
	vid := b.send("poll.vote", "room-a", "", protocol.PollVote{PollID: res.PollID, Option: 1})
	bv := t18PollView(t, b.recv())
	b.recvAckOK(vid)
	av := t18PollView(t, a.recvType("poll.update"))
	if bv.Poll.MyVote != 1 || av.Poll.MyVote != -1 || av.Poll.TotalVotes != 1 || bv.Poll.IsMine || !av.Poll.IsMine {
		t.Fatalf("bob = %+v, alice = %+v", bv.Poll, av.Poll)
	}

	t18Pace(x)
	lid := b.send("poll.list", "room-a", "", map[string]any{})
	lack := b.recvAck(lid)
	if list := jtDecode[protocol.PollList](t, lack.Result); !lack.OK || len(list.Polls) != 1 || list.Polls[0].MyVote != 1 {
		t.Fatalf("poll.list = %s", lack.Result)
	}

	// refusals are acks with a code of the registry, and only the sender hears them
	t18Pace(x)
	b.wantFailure(b.send("poll.vote", "room-a", "", protocol.PollVote{PollID: "01893333-0000-7000-8000-00000000dead", Option: 0}), protocol.CodePollNotFound)
	t18Pace(x)
	b.wantFailure(b.send("poll.vote", "room-a", "", protocol.PollVote{PollID: res.PollID, Option: 5}), protocol.CodePollInvalidOption)
	t18Pace(x)
	b.wantFailure(b.send("poll.close", "room-a", "", protocol.PollRef{PollID: pid}), protocol.CodeAuthForbidden)
	a.requireQuiet()

	t18Pace(x)
	cid := a.send("poll.close", "room-a", "", protocol.PollRef{PollID: pid})
	closed := t18PollView(t, a.recv())
	a.recvAckOK(cid)
	if closed.Poll.Open || closed.ClosedBy != a.w.PeerID || closed.Poll.TotalVotes != 1 {
		t.Fatalf("close = %+v", closed)
	}
	if got := t18PollView(t, b.recvType("poll.update")); got.Poll.Open || got.Poll.MyVote != 1 {
		t.Fatalf("bob after the close = %+v", got)
	}
	t18Pace(x)
	b.wantFailure(b.send("poll.vote", "room-a", "", protocol.PollVote{PollID: res.PollID, Option: 0}), protocol.CodePollClosed)

	t18Pace(x)
	did := a.send("poll.delete", "room-a", "", protocol.PollRef{PollID: pid})
	del := jtDecode[protocol.PollDeleted](t, a.recvType("poll.deleted").Payload)
	a.recvAckOK(did)
	if got := jtDecode[protocol.PollDeleted](t, b.recvType("poll.deleted").Payload); del.PollID != res.PollID || got != del || del.DeletedBy != a.w.PeerID {
		t.Fatalf("deleted = %+v / %+v", del, got)
	}
}

// A request that is repeated after a resume (the ack was lost) gets the cached answer: the poll is created once.
func TestPollsOverWebSocketRetryAfterResumeCreatesOnePoll(t *testing.T) {
	x := newT13(t)
	cs := x.room("room-a", "Alice", "Bob")
	a, b := cs[0], cs[1]
	id, frame := a.frame("poll.create", "room-a", "", protocol.PollCreate{Question: "Once?", Options: []string{"yes", "no"}})
	a.write(frame)
	a.recvType("poll.update")
	first := a.recv()
	if first.AckOf != id || !t09Ack(t, first).OK {
		t.Fatalf("ack = %+v", first)
	}
	b.recvType("poll.update")

	x.drop(a)
	a2 := x.resume(a.w.ResumeToken)
	a2.write(frame) // the client never saw the ack
	again := a2.recv()
	if again.AckOf != id || again.Type != "ack" || string(again.Payload) != string(first.Payload) {
		t.Fatalf("the retry got %s %s, want the cached %s", again.Type, again.Payload, first.Payload)
	}
	a2.requireQuiet()
	b.requireQuiet() // not executed twice: no second poll.update

	t18Pace(x)
	lid := b.send("poll.list", "room-a", "", map[string]any{})
	if list := jtDecode[protocol.PollList](t, b.recvAck(lid).Result); len(list.Polls) != 1 {
		t.Fatalf("polls = %d, want 1", len(list.Polls))
	}
}

// ---- unit: a fake hub shows which command each message becomes ----

func (u *t13Unit) t18Taken(t *testing.T) room.Command {
	t.Helper()
	select {
	case c := <-u.hub.cmds:
		return c
	case <-time.After(5 * time.Second):
		t.Fatal("the hub got no command")
		return nil
	}
}

func TestPollsEachTypeBecomesItsHubCommand(t *testing.T) {
	const pid = "01893333-0000-7000-8000-000000000042"
	opts := []string{"a", "b", "c"}
	cases := []struct {
		typ     protocol.MessageType
		payload protocol.Payload
		want    func(base room.MemberCmd) room.Command
	}{
		{"poll.create", &protocol.PollCreate{Question: "q", Options: opts, Anonymous: true}, func(b room.MemberCmd) room.Command {
			return room.PollCreateCmd{MemberCmd: b, Question: "q", Options: []string{"a", "b", "c"}, Anonymous: true}
		}},
		{"poll.vote", &protocol.PollVote{PollID: pid, Option: 2}, func(b room.MemberCmd) room.Command {
			return room.PollVoteCmd{MemberCmd: b, PollID: pid, Option: 2}
		}},
		{"poll.vote", &protocol.PollVote{PollID: pid, Option: -1}, func(b room.MemberCmd) room.Command {
			return room.PollVoteCmd{MemberCmd: b, PollID: pid, Option: -1}
		}},
		{"poll.close", &protocol.PollRef{PollID: pid}, func(b room.MemberCmd) room.Command { return room.PollCloseCmd{MemberCmd: b, PollID: pid} }},
		{"poll.delete", &protocol.PollRef{PollID: pid}, func(b room.MemberCmd) room.Command { return room.PollDeleteCmd{MemberCmd: b, PollID: pid} }},
		{"poll.list", &protocol.PollListRequest{}, func(b room.MemberCmd) room.Command { return room.PollListCmd{MemberCmd: b} }},
	}
	for _, tc := range cases {
		t.Run(string(tc.typ), func(t *testing.T) {
			u := newT13Unit(t)
			in, reply := u.msg(t, u.sess, tc.typ, "req-1", "room-a", "", tc.payload)
			if err := u.d.Dispatch(context.Background(), in, reply); err != nil {
				t.Fatal(err)
			}
			got := u.t18Taken(t)
			// the base is the session, the id and the request flag; Remember and Reply are bound to the request
			var base room.MemberCmd
			switch c := got.(type) {
			case room.PollCreateCmd:
				base = c.MemberCmd
			case room.PollVoteCmd:
				base = c.MemberCmd
			case room.PollCloseCmd:
				base = c.MemberCmd
			case room.PollDeleteCmd:
				base = c.MemberCmd
			case room.PollListCmd:
				base = c.MemberCmd
			default:
				t.Fatalf("the hub got %T", got)
			}
			if base.Session != room.SessionID(u.sess.ID()) || base.ID != "req-1" || !base.Request || base.Reply == nil || base.Remember == nil {
				t.Fatalf("base = %+v", base)
			}
			want := tc.want(base)
			if reflect.TypeOf(got) != reflect.TypeOf(want) {
				t.Fatalf("command = %T, want %T", got, want)
			}
			// the fields of the command after its base (the channels of the base cannot be compared)
			fields := func(c room.Command) []any {
				v := reflect.ValueOf(c)
				out := make([]any, 0, v.NumField())
				for i := 1; i < v.NumField(); i++ {
					out = append(out, v.Field(i).Interface())
				}
				return out
			}
			if !reflect.DeepEqual(fields(got), fields(want)) {
				t.Fatalf("command = %+v, want %+v", fields(got), fields(want))
			}
		})
	}
}

// The command shares nothing with the payload the router decoded.
func TestPollsCreateCommandCopiesTheOptions(t *testing.T) {
	u := newT13Unit(t)
	p := &protocol.PollCreate{Question: "q", Options: []string{"a", "b"}}
	in, reply := u.msg(t, u.sess, "poll.create", "req-1", "room-a", "", p)
	if err := u.d.Dispatch(context.Background(), in, reply); err != nil {
		t.Fatal(err)
	}
	p.Options[0] = "changed"
	c, ok := u.t18Taken(t).(room.PollCreateCmd)
	if !ok || c.Options[0] != "a" {
		t.Fatalf("command = %+v", c)
	}
}

// A type with a payload that does not belong to it is an internal error, never a hub command.
func TestPollsMismatchedPayloadIsInternal(t *testing.T) {
	u := newT13Unit(t)
	in, reply := u.msg(t, u.sess, "poll.close", "req-1", "room-a", "", &protocol.PollVote{PollID: "x"})
	err := u.d.Dispatch(context.Background(), in, reply)
	if protocol.CodeOf(err) != protocol.CodeInternal {
		t.Fatalf("err = %v", err)
	}
	in, reply = u.msg(t, u.sess, "poll.vote", "req-2", "room-a", "", &protocol.PollRef{PollID: "x"})
	if err := u.d.Dispatch(context.Background(), in, reply); protocol.CodeOf(err) != protocol.CodeInternal {
		t.Fatalf("err = %v", err)
	}
	select {
	case c := <-u.hub.cmds:
		t.Fatalf("the hub got %T", c)
	default:
	}
}

// A session that is not in a room (or in another one) is refused before any hub is asked.
func TestPollsRequireMembershipOfTheNamedRoom(t *testing.T) {
	u := newT13Unit(t)
	in, reply := u.msg(t, u.sess, "poll.list", "req-1", "room-b", "", &protocol.PollListRequest{})
	if err := u.d.Dispatch(context.Background(), in, reply); protocol.CodeOf(err) != protocol.CodeRoomMismatch {
		t.Fatalf("err = %v", err)
	}
	u.sess.SetMembership(nil)
	in, reply = u.msg(t, u.sess, "poll.list", "req-2", "room-a", "", &protocol.PollListRequest{})
	if err := u.d.Dispatch(context.Background(), in, reply); protocol.CodeOf(err) != protocol.CodeRoomNotJoined {
		t.Fatalf("err = %v", err)
	}
	select {
	case c := <-u.hub.cmds:
		t.Fatalf("the hub got %T", c)
	default:
	}
}
