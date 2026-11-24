package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"testing/fstest"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/ai/aitest"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/room/roomtest"
)

// P3-T12 wiring: newApp builds the AI gateway, the hubs get the runner and the policy, the stream of a
// broadcast request reaches the members, and a reload pushes ai.policy. The joins are real (room.JoinCmd on the
// process's own manager), the connections fake and the provider the fake of aitest. Names carry the t12 prefix.

const t12KeyCanary = "sk-t12-CANARY-4f3a9c1d7e2b"

// t12AI is the ai: section of a server whose only provider is the fake at url.
func t12AI(url string, broadcast bool, extra string) string {
	return t12AIWith(url, broadcast, "", extra)
}

// t12AIWith is t12AI with a rate_limits block (lines of the ai: section, "" for the defaults).
func t12AIWith(url string, broadcast bool, limits, extra string) string {
	return fmt.Sprintf("ai:\n  enabled: true\n  default_provider: fake\n  hot_reload: true\n%s"+
		"  capabilities:\n    chat:\n      enabled: true\n      allow_broadcast: %t\n    summarize:\n      enabled: false\n    translate:\n      enabled: true\n      provider: fake\n"+
		"  providers:\n    - id: fake\n      name: Fake Model\n      base_url: %s\n      api_key: %s\n      default_model: m1\n      models: [m1, m2]\n"+
		"      capabilities: [chat, translate, models]\n%s", limits, broadcast, url, t12KeyCanary, extra)
}

var t12Seq atomic.Int64

// t12Ask sends ai.request as member and returns the ack.
func t12Ask(t *testing.T, m room.RoomManager, roomID string, mem *t27Member, req protocol.AIRequest) (string, room.Reply[room.MemberResult]) {
	t.Helper()
	id := t27UUID("01893333", 5000+t12Seq.Add(1))
	hub, ok := m.Get(room.RoomID(roomID))
	if !ok {
		t.Fatal("room missing")
	}
	ch := room.NewReply[room.MemberResult]()
	cmd := room.AIRequestCmd{MemberCmd: room.MemberCmd{Session: mem.sid, ID: id, Request: true, Reply: ch}, Req: req}
	if err := hub.Submit(context.Background(), cmd); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	rep, err := room.Await(ctx, hub, ch)
	if err != nil {
		t.Fatal(err)
	}
	return id, rep
}

// t12Frames waits until the connection holds a frame of the type and returns every frame it has then.
func t12Frames(t *testing.T, c *roomtest.FakeConn, typ protocol.MessageType) []protocol.Envelope {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		var out []protocol.Envelope
		found := false
		for _, f := range c.Frames() {
			var env protocol.Envelope
			if err := json.Unmarshal(f.Bytes, &env); err != nil {
				t.Fatal(err)
			}
			out = append(out, env)
			found = found || env.Type == typ
		}
		if found {
			return out
		}
		if time.Now().After(deadline) {
			t.Fatalf("no %s frame; got %d frames", typ, len(out))
		}
		time.Sleep(2 * time.Millisecond)
	}
}

func t12Decode[T any](t *testing.T, raw json.RawMessage) T {
	t.Helper()
	var v T
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func t12Of(envs []protocol.Envelope, typ protocol.MessageType) []protocol.Envelope {
	var out []protocol.Envelope
	for _, e := range envs {
		if e.Type == typ {
			out = append(out, e)
		}
	}
	return out
}

// startT12 runs the real server with the AI section and returns the manager and the app.
func startT12(t *testing.T, aiYAML string, h hooks) (*testServer, room.RoomManager, *app) {
	t.Helper()
	var (
		m room.RoomManager
		a *app
	)
	h.OnRooms = func(rm room.RoomManager) { m = rm }
	h.OnApp = func(x *app) { a = x }
	ts := startServer(t, aiYAML, h)
	if m == nil || a == nil {
		t.Fatal("hooks were not called")
	}
	return ts, m, a
}

// A broadcast request on the real server: the ack, the header, the streamed chunks and the end for every member, from
// the provider through the runner and the hub. The key of the provider and its address reach nobody.
func TestMainWiringAIBroadcast(t *testing.T) {
	srv := aitest.New(t)
	srv.Script(aitest.Chat, aitest.Stream("Hello ", "from ", "the model"))
	ts, m, a := startT12(t, t12AI(srv.URL, true, ""), hooks{})
	if a.ai == nil || a.ai.runner == nil || a.ai.backend == nil {
		t.Fatal("newApp built no AI gateway")
	}
	alice, bob := t27Join(t, m, "ai-room", nil), t27Join(t, m, "ai-room", nil)
	ac, bc := alice.conn.(*roomtest.FakeConn), bob.conn.(*roomtest.FakeConn)

	// room.joined carries the policy derived from the configuration: the provider's id, name and models, never its key or address
	joined := t12Decode[protocol.RoomJoined](t, t12Of(t12Frames(t, ac, "room.joined"), "room.joined")[0].Payload)
	pol := joined.AIPolicy
	if !pol.Enabled || !pol.BroadcastAllowed || len(pol.BroadcastProviders) != 1 || pol.BroadcastProviders[0].ID != "fake" ||
		pol.BroadcastProviders[0].Name != "Fake Model" || pol.BroadcastProviders[0].DefaultModel != "m1" || len(pol.BroadcastProviders[0].Models) != 2 {
		t.Fatalf("room.joined policy = %+v", pol)
	}

	id, rep := t12Ask(t, m, "ai-room", alice, protocol.AIRequest{Prompt: "What can you do?"})
	if rep.Err != nil || rep.Value.Type != "ack" {
		t.Fatalf("ai.request: %+v %+v", rep.Err, rep.Value.Type)
	}
	frames := t12Frames(t, bc, "ai.done")
	done := t12Decode[protocol.AIDone](t, t12Of(frames, "ai.done")[0].Payload)
	if done.RequestID != id || done.Text != "Hello from the model" || done.RequestedBy != string(alice.pid) {
		t.Fatalf("done = %+v", done)
	}
	var seqs []int
	text := ""
	for _, f := range t12Of(frames, "ai.chunk") {
		c := t12Decode[protocol.AIChunk](t, f.Payload)
		seqs = append(seqs, c.Seq)
		text += c.Delta
		if c.Seq == 0 && (c.ProviderName != "Fake Model" || c.Model != "m1" || c.Prompt != "What can you do?" || c.RequesterName == "") {
			t.Fatalf("header = %+v", c)
		}
	}
	if len(seqs) < 2 || seqs[0] != 0 || text != done.Text {
		t.Fatalf("seqs=%v text=%q", seqs, text)
	}
	for i, s := range seqs {
		if s != i {
			t.Fatalf("seqs = %v: not contiguous", seqs)
		}
	}
	// the same stream reached the requester, and the provider saw exactly one question, with its key
	t12Frames(t, ac, "ai.done")
	reqs := srv.Requests(aitest.Chat)
	if len(reqs) != 1 || reqs[0].JSON()["model"] != "m1" || reqs[0].Header.Get("Authorization") != "Bearer "+t12KeyCanary {
		t.Fatalf("upstream requests = %+v", reqs)
	}
	for _, c := range []*roomtest.FakeConn{ac, bc} {
		for _, f := range c.Frames() {
			if s := string(f.Bytes); strings.Contains(s, t12KeyCanary) || strings.Contains(s, srv.URL) || strings.Contains(s, "127.0.0.1") {
				t.Fatalf("a frame leaks the provider's key or address: %s", s)
			}
		}
	}
	if strings.Contains(ts.log.String(), t12KeyCanary) || strings.Contains(ts.log.String(), "What can you do?") || strings.Contains(ts.log.String(), "Hello from the model") {
		t.Fatalf("the log carries a key or content:\n%s", ts.log.String())
	}
}

// With AI off (the default) the policy is empty and a broadcast request is refused: the gateway is inert, not absent.
func TestMainWiringAIDisabledByDefault(t *testing.T) {
	_, m, a := startT12(t, "", hooks{})
	if a.ai == nil {
		t.Fatal("no AI stack when AI is off")
	}
	alice := t27Join(t, m, "ai-room", nil)
	joined := t12Decode[protocol.RoomJoined](t, t12Of(t12Frames(t, alice.conn.(*roomtest.FakeConn), "room.joined"), "room.joined")[0].Payload)
	if joined.AIPolicy.Enabled || joined.AIPolicy.BroadcastAllowed || len(joined.AIPolicy.BroadcastProviders) != 0 {
		t.Fatalf("policy = %+v", joined.AIPolicy)
	}
	if _, rep := t12Ask(t, m, "ai-room", alice, protocol.AIRequest{Prompt: "q"}); rep.Err == nil || rep.Err.Code != protocol.CodeAIDisabled {
		t.Fatalf("ai.request with AI off: %+v", rep.Err)
	}
}

// The backend of the router reaches the provider through the same limiter and registry.
func TestMainWiringAIBackend(t *testing.T) {
	srv := aitest.New(t)
	_, _, a := startT12(t, t12AI(srv.URL, true, ""), hooks{})
	res, err := a.ai.backend.Translate(context.Background(), "ai-room", "peer-1", protocol.TranslateRequest{Text: "hello", TargetLanguage: "it"})
	if err != nil || res.TargetLanguage != "it" || res.Text == "" {
		t.Fatalf("translate = %+v %v", res, err)
	}
	if n := srv.Count(aitest.Chat); n != 1 {
		t.Fatalf("upstream chat calls = %d", n)
	}
	if _, err := a.ai.backend.Transcribe(context.Background(), "ai-room", "peer-1", protocol.TranscribeRequest{Audio: "AAAA", MimeType: "audio/webm", DurationMs: 100}); err == nil {
		t.Fatal("transcription is off in this configuration and must say so")
	}
}

// A provider that does not answer is reported once at start-up; the server starts and lists it all the same.
func TestMainWiringAIProbeWarnsAboutAnAbsentProvider(t *testing.T) {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	dead := "http://" + l.Addr().String() + "/v1"
	_ = l.Close()
	live := aitest.New(t)
	ts, _, a := startT12(t, t12AI(dead, true, "")+"    - id: alive\n      base_url: "+live.URL+"\n      default_model: z\n      capabilities: [chat, models]\n", hooks{})
	deadline := time.Now().Add(15 * time.Second)
	for !strings.Contains(ts.log.String(), "AI provider does not answer") {
		if time.Now().After(deadline) {
			t.Fatalf("no warning about the absent provider:\n%s", ts.log.String())
		}
		time.Sleep(10 * time.Millisecond)
	}
	logs := ts.log.String()
	var warns []string
	for _, l := range strings.Split(logs, "\n") {
		if strings.Contains(l, "AI provider does not answer") {
			warns = append(warns, l)
		}
	}
	if len(warns) != 1 || !strings.Contains(warns[0], "provider=fake") || !strings.Contains(warns[0], "level=WARN") || strings.Contains(logs, t12KeyCanary) {
		t.Fatalf("warnings = %v\n%s", warns, logs)
	}
	if got := len(a.ai.registry.Public()); got != 2 {
		t.Fatalf("providers listed = %d", got)
	}
	if n := live.Count(aitest.Models); n != 1 {
		t.Fatalf("the live provider was probed %d times", n)
	}
	// and a disabled gateway contacts nobody
	off := aitest.New(t)
	startT12(t, "ai:\n  enabled: false\n  providers:\n    - id: fake\n      base_url: "+off.URL+"\n      default_model: m\n", hooks{})
	time.Sleep(50 * time.Millisecond)
	if n := off.Count(aitest.Models); n != 0 {
		t.Fatalf("a disabled gateway probed a provider %d times", n)
	}
}

// Shutting the server down while a broadcast answer is streaming ends the run: the upstream request is
// abandoned and no goroutine is left (TestMain checks).
func TestMainWiringAIShutdownCancelsTheStream(t *testing.T) {
	srv := aitest.New(t)
	srv.Script(aitest.Chat, aitest.Hang())
	ts, m, _ := startT12(t, t12AI(srv.URL, true, ""), hooks{})
	alice := t27Join(t, m, "ai-room", nil)
	if _, rep := t12Ask(t, m, "ai-room", alice, protocol.AIRequest{Prompt: "q"}); rep.Err != nil {
		t.Fatalf("ai.request: %+v", rep.Err)
	}
	for deadline := time.Now().Add(5 * time.Second); srv.InFlight() == 0; time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("the upstream request never started")
		}
	}
	ts.cancel() // the cleanup of startServer waits for run to return
	if !srv.WaitCancelled(1, 10*time.Second) {
		t.Fatal("the provider was not abandoned")
	}
}

// A reload of the ai section pushes ai.policy to the members of every room when the policy changed (and only then),
// the limiter takes the new limits, and a request is judged by the new policy.
func TestMainWiringAIReloadPushesThePolicy(t *testing.T) {
	srv := aitest.New(t)
	var (
		m    room.RoomManager
		path string
	)
	reload := make(chan os.Signal, 1)
	logs := &syncBuffer{}
	secret, token := randomSecret(t), randomSecret(t)
	write := func(broadcast bool, limits string) {
		cfg := testConfig("127.0.0.1:0", secret, token, t12AIWith(srv.URL, broadcast, limits, ""))
		if err := os.WriteFile(path, []byte(cfg), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	path = writeConfig(t, testConfig("127.0.0.1:0", secret, token, t12AI(srv.URL, true, "")))
	ready := make(chan net.Addr, 1)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan int, 1)
	go func() {
		done <- run(ctx, []string{"--config", path}, nil, io.Discard, logs, hooks{
			PasswordCost: testBcryptCost, Reload: reload, Ready: func(a net.Addr) { ready <- a }, WebFS: fstest.MapFS{},
			OnRooms: func(rm room.RoomManager) { m = rm },
		})
	}()
	t.Cleanup(func() { cancel(); <-done })
	<-ready
	// hup reloads and waits until the server has adopted the file of that generation
	generation := 1
	hup := func() {
		t.Helper()
		generation++
		reload <- syscall.SIGHUP
		want := fmt.Sprintf("generation=%d", generation)
		for deadline := time.Now().Add(10 * time.Second); !strings.Contains(logs.String(), want); time.Sleep(5 * time.Millisecond) {
			if time.Now().After(deadline) {
				t.Fatalf("the reload was not adopted (%s):\n%s", want, logs.String())
			}
		}
	}

	alice := t27Join(t, m, "ai-room", nil)
	ac := alice.conn.(*roomtest.FakeConn)
	t12Frames(t, ac, "room.joined")
	policies := func(wantN int) []protocol.AIPolicy {
		t.Helper()
		var out []protocol.AIPolicy
		deadline := time.Now().Add(10 * time.Second)
		for {
			out = nil
			for _, e := range t12Of(t12Frames(t, ac, "room.joined"), "ai.policy") {
				out = append(out, t12Decode[protocol.AIPolicy](t, e.Payload))
			}
			if len(out) >= wantN || time.Now().After(deadline) {
				return out
			}
			time.Sleep(2 * time.Millisecond)
		}
	}
	if got := policies(0); len(got) != 0 {
		t.Fatalf("a policy was pushed before any change: %d", len(got))
	}

	// 1. the new file turns the broadcast off
	write(false, "")
	hup()
	if got := policies(1); len(got) != 1 || !got[0].Enabled || got[0].BroadcastAllowed || len(got[0].BroadcastProviders) != 1 || got[0].BroadcastProviders[0].ID != "fake" {
		t.Fatalf("pushed policies = %+v", got)
	}
	if _, rep := t12Ask(t, m, "ai-room", alice, protocol.AIRequest{Prompt: "q"}); rep.Err == nil || rep.Err.Code != protocol.CodeAICapabilityDisabled {
		t.Fatalf("ai.request after the reload: %+v", rep.Err)
	}
	if n := srv.Count(aitest.Chat); n != 0 {
		t.Fatalf("a refused request reached the provider %d times", n)
	}

	// 2. the broadcast is back and the per-peer bucket holds one token: the limiter has the new limits, so the second
	// request in a row is rate limited (with the defaults, a burst of 3, it would pass)
	write(true, "  rate_limits:\n    per_peer: {rate: 6, burst: 1, concurrent_streams: 2}\n")
	hup()
	if got := policies(2); len(got) != 2 || !got[1].BroadcastAllowed {
		t.Fatalf("pushed policies = %+v", got)
	}
	if _, rep := t12Ask(t, m, "ai-room", alice, protocol.AIRequest{Prompt: "first"}); rep.Err != nil {
		t.Fatalf("first request: %+v", rep.Err)
	}
	t12Frames(t, ac, "ai.done") // the run is over: the room takes another
	_, rep := t12Ask(t, m, "ai-room", alice, protocol.AIRequest{Prompt: "second"})
	if rep.Err == nil || rep.Err.Code != protocol.CodeRateLimited || rep.Err.RetryAfterMs <= 0 {
		t.Fatalf("second request in a row: %+v, want rate.limited with a retry hint", rep.Err)
	}

	// 3. a reload that leaves the policy as it is pushes nothing; the next change is the third push, not the fourth
	write(true, "  rate_limits:\n    per_peer: {rate: 6, burst: 1, concurrent_streams: 2}\n    per_room: {rate: 60, burst: 10, concurrent_streams: 4, max_output_tokens_per_hour: 200000}\n")
	hup()
	write(false, "")
	hup()
	if got := policies(3); len(got) != 3 || got[2].BroadcastAllowed {
		t.Fatalf("pushed policies = %d %+v: an identical policy was pushed again", len(got), got)
	}
}
