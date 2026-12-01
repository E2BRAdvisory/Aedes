package room_test

import (
	"fmt"
	"net/netip"
	"sync/atomic"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/room/roomtest"
)

// Benchmarks of the hub (P2-T28): what one command costs, with the allocations of each.
//
//	go test -run '^$' -bench 'Benchmark(Hub|JoinLeave|Relay)' -benchmem ./internal/room/...
//
// The connections count the frames and keep nothing, so that the memory of the run is the hub's, not the recorder's.

// invNullConn is a PeerConn that accepts every frame and counts it.
type invNullConn struct {
	id     room.ConnID
	frames atomic.Int64
}

func (c *invNullConn) ID() room.ConnID { return c.id }
func (c *invNullConn) Send(room.OutboundFrame) bool {
	c.frames.Add(1)
	return true
}
func (c *invNullConn) Close(protocol.CloseCode, string) {}
func (c *invNullConn) RemoteIP() netip.Addr             { return netip.Addr{} }

// invBenchClient is one session of a benchmark.
type invBenchClient struct {
	conn *invNullConn
	sid  room.SessionID
	pid  room.PeerID
	join protocol.RoomJoin
}

func invBenchClients(n int) []*invBenchClient {
	out := make([]*invBenchClient, n)
	for i := range out {
		uuid := fmt.Sprintf("11111111-2222-4333-8444-%012d", i+1)
		out[i] = &invBenchClient{
			conn: &invNullConn{id: room.ConnID(fmt.Sprintf("conn-%d", i+1))},
			sid:  room.SessionID(jtUUID("01890000", int64(1000+i))),
			pid:  room.PeerID(jtUUID("01891111", int64(i+1))),
			join: protocol.RoomJoin{
				DisplayName: fmt.Sprintf("Peer %d", i+1), ClientUUID: uuid,
				Media:  protocol.PeerMedia{HasAudio: true, HasVideo: true, Audio: true},
				Client: protocol.PeerClient{OS: "macOS 15.1", Browser: "Chrome 131", Device: protocol.DeviceDesktop},
			},
		}
	}
	return out
}

func (c *invBenchClient) joinCmd(id string) (room.JoinCmd, chan room.Reply[room.JoinResult]) {
	ch := room.NewReply[room.JoinResult]()
	return room.JoinCmd{
		JoinID: id, Session: room.SessionRef{ID: c.sid, PeerID: c.pid, Conn: c.conn, ClientUUID: c.join.ClientUUID},
		Join: c.join, Reply: ch,
	}, ch
}

// invBenchRoom is a hub with n members that joined through the real pipeline.
func invBenchRoom(b *testing.B, n int) (room.RoomHub, []*invBenchClient) {
	b.Helper()
	h := roomtest.NewHarness(b, room.Config{})
	hub, _, err := h.Manager.GetOrCreate(bg(), "bench", true, room.CreateOptions{
		Limits: room.RoomLimits{MaxParticipants: 0},
		Policy: auth.RoomPolicy{Room: "bench", Modes: auth.NewModeSet(auth.ModeOpen), RuleIndex: -1},
	})
	if err != nil {
		b.Fatal(err)
	}
	cs := invBenchClients(n)
	for i, c := range cs {
		cmd, ch := c.joinCmd(jtUUID("01892222", int64(i+1)))
		if err := hub.Submit(bg(), cmd); err != nil {
			b.Fatal(err)
		}
		if rep, err := room.Await(bg(), hub, ch); err != nil || rep.Err != nil || rep.Value.Type != "room.joined" {
			b.Fatalf("join %d: %v %+v %s", i, err, rep.Err, rep.Value.Type)
		}
	}
	return hub, cs
}

// BenchmarkHubBroadcast is one frame to every member of a room, from inside the hub (the cost of the fan-out itself), and one
// chat.room_emoji through a command (the whole path of a request that broadcasts).
func BenchmarkHubBroadcast(b *testing.B) {
	for _, n := range []int{2, 8, 64} {
		b.Run(fmt.Sprintf("fanout/peers=%d", n), func(b *testing.B) {
			hub, _ := invBenchRoom(b, n)
			frame := room.OutboundFrame{Bytes: []byte(`{"type":"bench"}`)}
			b.ReportAllocs()
			b.ResetTimer()
			cmd, reply := room.ExecCmd(func(a room.HubAccess) {
				for range b.N {
					a.Broadcast(frame)
				}
			})
			if err := hub.Submit(bg(), cmd); err != nil {
				b.Fatal(err)
			}
			if _, err := room.Await(bg(), hub, reply); err != nil {
				b.Fatal(err)
			}
		})
		b.Run(fmt.Sprintf("command/peers=%d", n), func(b *testing.B) {
			hub, cs := invBenchRoom(b, n)
			b.ReportAllocs()
			b.ResetTimer()
			for i := range b.N {
				ch := room.NewReply[room.MemberResult]()
				base := room.MemberCmd{Session: cs[0].sid, ID: jtUUID("01893333", int64(i+1)), Reply: ch}
				if err := hub.Submit(bg(), room.RoomEmojiCmd{MemberCmd: base, Emoji: protocol.ChatRoomEmoji{Emoji: "🎉"}}); err != nil {
					b.Fatal(err)
				}
				if rep, err := room.Await(bg(), hub, ch); err != nil || rep.Err != nil {
					b.Fatalf("emoji: %v %+v", err, rep.Err)
				}
			}
		})
	}
}

// BenchmarkJoinLeave is one join (the pipeline of 02 section 5.3.1 and the room.joined snapshot) followed by the leave of the same
// session, in a room that already has 7 members.
func BenchmarkJoinLeave(b *testing.B) {
	hub, _ := invBenchRoom(b, 7)
	c := invBenchClients(8)[7]
	b.ReportAllocs()
	b.ResetTimer()
	for i := range b.N {
		cmd, ch := c.joinCmd(jtUUID("01892222", int64(1000+i)))
		if err := hub.Submit(bg(), cmd); err != nil {
			b.Fatal(err)
		}
		if rep, err := room.Await(bg(), hub, ch); err != nil || rep.Err != nil || rep.Value.Type != "room.joined" {
			b.Fatalf("join: %v %+v %s", err, rep.Err, rep.Value.Type)
		}
		leave := room.NewReply[struct{}]()
		if err := hub.Submit(bg(), room.LeaveCmd{Session: c.sid, Reason: protocol.LeaveLeft, Reply: leave}); err != nil {
			b.Fatal(err)
		}
		if rep, err := room.Await(bg(), hub, leave); err != nil || rep.Err != nil {
			b.Fatalf("leave: %v %+v", err, rep.Err)
		}
	}
}

// BenchmarkRelay is one webrtc.ice from a member to another (the hot path of the signaling of a mesh), answered when the hub is done.
func BenchmarkRelay(b *testing.B) {
	hub, cs := invBenchRoom(b, 8)
	ice := &protocol.WebRTCIce{Gen: 1, Candidate: "candidate:842163049 1 udp 1677729535 203.0.113.7 46154 typ srflx"}
	b.ReportAllocs()
	b.ResetTimer()
	for i := range b.N {
		ch := room.NewReply[room.MemberResult]()
		base := room.MemberCmd{Session: cs[0].sid, ID: jtUUID("01893333", int64(i+1)), Reply: ch}
		if err := hub.Submit(bg(), room.RelayCmd{MemberCmd: base, Type: "webrtc.ice", Target: cs[1].pid, Payload: ice}); err != nil {
			b.Fatal(err)
		}
		if rep, err := room.Await(bg(), hub, ch); err != nil || rep.Err != nil {
			b.Fatalf("relay: %v %+v", err, rep.Err)
		}
	}
}
