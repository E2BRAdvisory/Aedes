package room_test

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/room/roomtest"
)

// Tests of the broadcast AI of a room (P3-T12): ai.request, ai.cancel, the events of the runner, the thread of
// the room and the policy push. The runner is a test double; the hub is driven with member commands, as the
// dispatcher of signaling does. Helpers carry the ai prefix.

const (
	aiPromptCanary = "AI-CANARY-prompt-quarterly-numbers"
	aiAnswerCanary = "AI-CANARY-answer-secret-forecast"
	aiLineCanary   = "AI-CANARY-excerpt-line"
)

// aiRunnerFake is a room.AIRunner: it records the requests and lets the test play the events.
type aiRunnerFake struct {
	mu      sync.Mutex
	reqs    []room.AIRunRequest
	emits   []func(room.AIEvent)
	ctxs    []context.Context
	cancels int
	err     error
	nilStop bool
}

func (f *aiRunnerFake) Start(ctx context.Context, req room.AIRunRequest, emit func(room.AIEvent)) (func(), error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.err != nil {
		return nil, f.err
	}
	f.reqs = append(f.reqs, req)
	f.emits = append(f.emits, emit)
	f.ctxs = append(f.ctxs, ctx)
	if f.nilStop {
		return nil, nil
	}
	return func() {
		f.mu.Lock()
		f.cancels++
		f.mu.Unlock()
	}, nil
}

func (f *aiRunnerFake) Requests() []room.AIRunRequest {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]room.AIRunRequest(nil), f.reqs...)
}

func (f *aiRunnerFake) Cancels() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.cancels
}

// Emit plays an event of the run number n (0 based) from the goroutine of the test.
func (f *aiRunnerFake) Emit(n int, ev room.AIEvent) {
	f.mu.Lock()
	e := f.emits[n]
	f.mu.Unlock()
	e(ev)
}

func (f *aiRunnerFake) Ctx(n int) context.Context {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.ctxs[n]
}

func aiPolicyOK() protocol.AIPolicy {
	return protocol.AIPolicy{
		Enabled: true, BroadcastAllowed: true, PrivateAllowed: true,
		BroadcastProviders: []protocol.AIPolicyProvider{
			{ID: "local", Name: "Local LLM", DefaultModel: "m1", Models: []string{"m1", "m2"}},
			{ID: "disco", Name: "Discovery", DefaultModel: "d1", Models: []string{}},
		},
	}
}

// aiEnv is a room with a fake runner and a policy the test can change.
type aiEnv struct {
	t    *testing.T
	e    *jtEnv
	hub  room.RoomHub
	run  *aiRunnerFake
	pol  atomic.Pointer[protocol.AIPolicy]
	logs *rlBuf
	cs   []*jtClient
}

func newAIEnv(t *testing.T, cfg room.Config, names ...string) *aiEnv {
	t.Helper()
	a := &aiEnv{t: t, run: &aiRunnerFake{}, logs: &rlBuf{}}
	p := aiPolicyOK()
	a.pol.Store(&p)
	a.e = newJT(t, cfg, func(_ *jtEnv, d *room.Deps) {
		d.AI = a.run
		d.AIPolicy = func() protocol.AIPolicy { return *a.pol.Load() }
		d.Logger = slog.New(slog.NewTextHandler(a.logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
	})
	a.hub = a.e.hub("room-a")
	if len(names) == 0 {
		names = []string{"Alice", "Bob"}
	}
	a.cs = a.e.rlRoom(a.hub, names...)
	return a
}

// newAIEnvPresenter is a room of a host, a guest, a presenter and another guest, in that order.
func newAIEnvPresenter(t *testing.T) *aiEnv {
	t.Helper()
	a := &aiEnv{t: t, run: &aiRunnerFake{}, logs: &rlBuf{}}
	p := aiPolicyOK()
	a.pol.Store(&p)
	a.e = newJT(t, room.Config{}, func(_ *jtEnv, d *room.Deps) {
		d.AI = a.run
		d.AIPolicy = func() protocol.AIPolicy { return *a.pol.Load() }
	})
	a.hub = a.e.hub("room-a")
	host, guest, pres, other := a.e.client("Host"), a.e.client("Guest"), a.e.client("Presenter"), a.e.client("Other")
	pres.ident = jtPresenterIdentity("presenter-sub")
	for _, c := range []*jtClient{host, guest, pres, other} {
		a.e.mustJoin(a.hub, c)
	}
	a.cs = []*jtClient{host, guest, pres, other}
	return a
}

func (a *aiEnv) setPolicy(mut func(*protocol.AIPolicy)) {
	p := aiPolicyOK()
	mut(&p)
	a.pol.Store(&p)
}

// ask sends ai.request as c.
func (a *aiEnv) ask(c *jtClient, req protocol.AIRequest) rlOut {
	a.t.Helper()
	o := a.e.rlSubmit(a.hub, c, func(b room.MemberCmd) room.Command { return room.AIRequestCmd{MemberCmd: b, Req: req} })
	roomtest.Sync(a.t, a.hub) // the header follows the ack inside the same command
	return o
}

// cancel sends ai.cancel as c.
func (a *aiEnv) cancel(c *jtClient, id string) rlOut {
	a.t.Helper()
	return a.e.rlSubmit(a.hub, c, func(b room.MemberCmd) room.Command { return room.AICancelCmd{MemberCmd: b, RequestID: id} })
}

// emit plays an event of run n and waits until the hub has processed it.
func (a *aiEnv) emit(n int, ev room.AIEvent) {
	a.t.Helper()
	a.run.Emit(n, ev)
	roomtest.Sync(a.t, a.hub)
}

func (a *aiEnv) running() string {
	a.t.Helper()
	var id string
	run(a.t, a.hub, func(h room.HubAccess) { id = h.AIRunning() })
	return id
}

func (a *aiEnv) thread() []room.AIThreadEntry {
	a.t.Helper()
	var th []room.AIThreadEntry
	run(a.t, a.hub, func(h room.HubAccess) { th = h.AIThread() })
	return th
}

// aiFrame is one received frame of a type, with the droppable flag it was queued with.
type aiFrame struct {
	Env       protocol.Envelope
	Droppable bool
}

func aiFramesOf(t testing.TB, c *jtClient, from int, typ protocol.MessageType) []aiFrame {
	t.Helper()
	var out []aiFrame
	for i, f := range c.conn.Frames() {
		if i < from {
			continue
		}
		if env := jtEnvelope(t, f.Bytes); env.Type == typ {
			out = append(out, aiFrame{Env: env, Droppable: f.Droppable})
		}
	}
	return out
}

func aiChunks(t testing.TB, c *jtClient, from int) []protocol.AIChunk {
	t.Helper()
	var out []protocol.AIChunk
	for _, f := range aiFramesOf(t, c, from, "ai.chunk") {
		out = append(out, jtDecode[protocol.AIChunk](t, f.Env.Payload))
	}
	return out
}

func aiTypesSince(t testing.TB, c *jtClient, from int) []string {
	t.Helper()
	return jtTypes(t, c.conn)[from:]
}

func aiAck(t testing.TB, o rlOut) protocol.Ack {
	t.Helper()
	if o.Err != nil || o.Res.Type != "ack" {
		t.Fatalf("not acked: err=%+v res=%+v", o.Err, o.Res.Type)
	}
	return jtDecode[protocol.Ack](t, jtEnvelope(t, o.Res.Frame).Payload)
}

func aiCode(t testing.TB, o rlOut) protocol.ErrorCode {
	t.Helper()
	if o.Err == nil {
		t.Fatalf("accepted: %+v", o.Res.Type)
	}
	return o.Err.Code
}

// aiMark is the number of frames of each of the clients, as a map for the tests that look at several.
type aiMark map[*jtClient]int

func aiMarks(cs ...*jtClient) aiMark {
	m := aiMark{}
	for _, c := range cs {
		m[c] = len(c.conn.Frames())
	}
	return m
}

// ---- ai.request ----

func TestAIBroadcastAckThenHeaderThenChunksThenDone(t *testing.T) {
	a := newAIEnv(t, room.Config{})
	alice, bob := a.cs[0], a.cs[1]
	m := aiMarks(alice, bob)

	o := a.ask(alice, protocol.AIRequest{Prompt: aiPromptCanary, ProviderID: "local", Model: "m2"})
	ack := aiAck(t, o)
	if !ack.OK {
		t.Fatalf("ack = %+v", ack)
	}
	res := jtDecode[protocol.AIRequestResult](t, ack.Result)
	if res.RequestID != o.ID || res.ProviderID != "local" || res.Model != "m2" {
		t.Fatalf("result = %+v (envelope id %s)", res, o.ID)
	}
	reqs := a.run.Requests()
	if len(reqs) != 1 {
		t.Fatalf("runner started %d times", len(reqs))
	}
	rq := reqs[0]
	if rq.RequestID != o.ID || rq.RoomID != "room-a" || rq.RequestedBy != alice.pid || rq.RequesterName != "Alice" ||
		rq.ProviderID != "local" || rq.Model != "m2" || rq.Prompt != aiPromptCanary || len(rq.Context) != 0 || len(rq.Excerpt) != 0 {
		t.Fatalf("run request = %#v", rq)
	}
	if !rq.IP.IsValid() {
		t.Error("the address of the requester did not reach the runner (per-IP bucket)")
	}
	if a.running() != o.ID {
		t.Fatal("the run is not in flight")
	}

	// The requester sees its ack BEFORE the first chunk; everybody gets the header with the question.
	if got := aiTypesSince(t, alice, m[alice]); len(got) != 2 || got[0] != "ack" || got[1] != "ai.chunk" {
		t.Fatalf("alice frames = %v, want ack then ai.chunk", got)
	}
	for _, c := range []*jtClient{alice, bob} {
		hdr := aiChunks(t, c, m[c])
		if len(hdr) != 1 {
			t.Fatalf("%s: %d chunks", c.join.DisplayName, len(hdr))
		}
		h := hdr[0]
		if h.RequestID != o.ID || h.Seq != 0 || h.Delta != "" || h.RequestedBy != string(alice.pid) ||
			h.RequesterName != "Alice" || h.ProviderName != "Local LLM" || h.Model != "m2" || h.Prompt != aiPromptCanary {
			t.Fatalf("%s header = %+v", c.join.DisplayName, h)
		}
		if f := aiFramesOf(t, c, m[c], "ai.chunk"); f[0].Droppable {
			t.Fatalf("%s: the seq 0 chunk must never be droppable", c.join.DisplayName)
		}
	}

	// The chunks: contiguous seq, droppable for the others and not for the requester.
	m = aiMarks(alice, bob)
	for _, d := range []string{"Hel", "lo ", "world"} {
		a.emit(0, room.AIEvent{RequestID: o.ID, Delta: d})
	}
	for _, tc := range []struct {
		cl        *jtClient
		droppable bool
	}{{alice, false}, {bob, true}} {
		ch := aiChunks(t, tc.cl, m[tc.cl])
		if len(ch) != 3 {
			t.Fatalf("%s: %d chunks", tc.cl.join.DisplayName, len(ch))
		}
		for i, x := range ch {
			if x.Seq != i+1 || x.RequestID != o.ID || x.RequestedBy != string(alice.pid) || x.Prompt != "" || x.RequesterName != "" {
				t.Fatalf("%s chunk %d = %+v", tc.cl.join.DisplayName, i, x)
			}
		}
		for _, f := range aiFramesOf(t, tc.cl, m[tc.cl], "ai.chunk") {
			if f.Droppable != tc.droppable {
				t.Fatalf("%s: droppable = %v, want %v", tc.cl.join.DisplayName, f.Droppable, tc.droppable)
			}
		}
	}

	// The end: the whole text, never droppable, to everyone; the exchange joins the thread.
	m = aiMarks(alice, bob)
	usage := &protocol.AIUsage{PromptTokens: 7, CompletionTokens: 3}
	a.emit(0, room.AIEvent{RequestID: o.ID, Done: true, Text: "Hello world", FinishReason: protocol.AIFinishStop, Usage: usage})
	for _, c := range []*jtClient{alice, bob} {
		fr := aiFramesOf(t, c, m[c], "ai.done")
		if len(fr) != 1 || fr[0].Droppable {
			t.Fatalf("%s: done frames = %+v", c.join.DisplayName, fr)
		}
		d := jtDecode[protocol.AIDone](t, fr[0].Env.Payload)
		if d.RequestID != o.ID || d.Text != "Hello world" || d.FinishReason != protocol.AIFinishStop || d.RequestedBy != string(alice.pid) ||
			d.Usage == nil || *d.Usage != *usage {
			t.Fatalf("%s done = %+v", c.join.DisplayName, d)
		}
	}
	if a.running() != "" {
		t.Fatal("the run is still in flight after done")
	}
	if a.run.Cancels() != 1 {
		t.Fatalf("runner cancel called %d times, want once (release after the end)", a.run.Cancels())
	}
	// a second question is accepted now
	if o2 := a.ask(bob, protocol.AIRequest{Prompt: "next"}); o2.Err != nil {
		t.Fatalf("second request: %+v", o2.Err)
	}
}

func TestAIBroadcastDefaultsFromThePolicy(t *testing.T) {
	a := newAIEnv(t, room.Config{})
	o := a.ask(a.cs[0], protocol.AIRequest{Prompt: "hi"})
	res := jtDecode[protocol.AIRequestResult](t, aiAck(t, o).Result)
	if res.ProviderID != "local" || res.Model != "m1" {
		t.Fatalf("defaults = %+v, want the first provider and its default model", res)
	}
	rq := a.run.Requests()[0]
	if rq.ProviderID != "local" || rq.Model != "m1" {
		t.Fatalf("the runner got provider %q model %q: the hub resolves both, the runner never guesses", rq.ProviderID, rq.Model)
	}
}

func TestAIBroadcastRefusals(t *testing.T) {
	long := func(n int) string { return strings.Repeat("x", n) }
	line := func(peer string, n int) protocol.AIExcerptLine {
		return protocol.AIExcerptLine{PeerID: peer, Text: long(n), At: 1}
	}
	tooMany := make([]protocol.AIExcerptLine, protocol.AIExcerptLinesMaxDefault+1)
	for i := range tooMany {
		tooMany[i] = line("01891111-0000-7000-8000-000000000001", 1)
	}
	cases := []struct {
		name  string
		setup func(*aiEnv)
		req   protocol.AIRequest
		code  protocol.ErrorCode
		field string
	}{
		{"AI off", func(a *aiEnv) { a.setPolicy(func(p *protocol.AIPolicy) { p.Enabled = false }) }, protocol.AIRequest{Prompt: "q"}, protocol.CodeAIDisabled, ""},
		{"broadcast not allowed", func(a *aiEnv) { a.setPolicy(func(p *protocol.AIPolicy) { p.BroadcastAllowed = false }) }, protocol.AIRequest{Prompt: "q"}, protocol.CodeAICapabilityDisabled, ""},
		{"no provider", func(a *aiEnv) { a.setPolicy(func(p *protocol.AIPolicy) { p.BroadcastProviders = nil }) }, protocol.AIRequest{Prompt: "q"}, protocol.CodeAIProviderUnknown, "/payload/providerId"},
		{"unknown provider", nil, protocol.AIRequest{Prompt: "q", ProviderID: "nope"}, protocol.CodeAIProviderUnknown, "/payload/providerId"},
		{"model outside the list", nil, protocol.AIRequest{Prompt: "q", ProviderID: "local", Model: "m3"}, protocol.CodeAIModelNotAllowed, "/payload/model"},
		{"model of a discovery provider", nil, protocol.AIRequest{Prompt: "q", ProviderID: "disco", Model: "anything"}, protocol.CodeAIModelNotAllowed, "/payload/model"},
		{"summarize over the socket", nil, protocol.AIRequest{Prompt: "q", Capability: protocol.AICapabilitySummarize}, protocol.CodeAICapabilityDisabled, "/payload/capability"},
		{"requestId differs from the envelope", nil, protocol.AIRequest{Prompt: "q", RequestID: "01893333-0000-7000-8000-00000000ffff"}, protocol.CodeProtocolInvalidPayload, "/payload/requestId"},
		{"too many excerpt lines", nil, protocol.AIRequest{Prompt: "q", Excerpt: tooMany}, protocol.CodeProtocolInvalidPayload, "/payload/excerpt"},
		{"excerpt too large", nil, protocol.AIRequest{Prompt: "q", Excerpt: []protocol.AIExcerptLine{line("x", 9000), line("x", 9000)}}, protocol.CodeProtocolInvalidPayload, "/payload/excerpt"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			a := newAIEnv(t, room.Config{})
			if tc.setup != nil {
				tc.setup(a)
			}
			m := rlMark(a.cs...)
			o := a.ask(a.cs[0], tc.req)
			if got := aiCode(t, o); got != tc.code || o.Err.Field != tc.field {
				t.Fatalf("error = %+v, want %s %q", o.Err, tc.code, tc.field)
			}
			if n := len(a.run.Requests()); n != 0 {
				t.Fatalf("the runner was started %d times for a refused request", n)
			}
			if a.running() != "" {
				t.Fatal("a refused request left a run in flight")
			}
			rlQuiet(t, a.cs, m) // nothing is broadcast
		})
	}
}

func TestAIBroadcastNoRunnerIsUnavailable(t *testing.T) {
	e := newJT(t, room.Config{}, func(_ *jtEnv, d *room.Deps) {
		d.AIPolicy = func() protocol.AIPolicy { return aiPolicyOK() }
	})
	hub := e.hub("room-a")
	cs := e.rlRoom(hub, "Alice")
	o := e.rlSubmit(hub, cs[0], func(b room.MemberCmd) room.Command {
		return room.AIRequestCmd{MemberCmd: b, Req: protocol.AIRequest{Prompt: "q"}}
	})
	if o.Err == nil || o.Err.Code != protocol.CodeServerUnavailable {
		t.Fatalf("err = %+v", o.Err)
	}
}

func TestAIBroadcastStartErrorsAreTheAck(t *testing.T) {
	t.Run("coded error keeps its code and retry hint", func(t *testing.T) {
		a := newAIEnv(t, room.Config{})
		a.run.err = &protocol.CodedError{Code: protocol.CodeRateLimited, Message: "AI request rate exceeded", RetryAfterMs: 4200}
		m := rlMark(a.cs...)
		o := a.ask(a.cs[0], protocol.AIRequest{Prompt: "q"})
		if o.Err == nil || o.Err.Code != protocol.CodeRateLimited || o.Err.RetryAfterMs != 4200 {
			t.Fatalf("err = %+v", o.Err)
		}
		if a.running() != "" {
			t.Fatal("a refused start left a run in flight")
		}
		rlQuiet(t, a.cs, m)
	})
	t.Run("an uncoded error is internal and its text never leaves", func(t *testing.T) {
		a := newAIEnv(t, room.Config{})
		a.run.err = errors.New("dial tcp 10.1.2.3:11434: connect: refused sk-LEAK")
		o := a.ask(a.cs[0], protocol.AIRequest{Prompt: "q"})
		if o.Err == nil || o.Err.Code != protocol.CodeInternal || strings.Contains(o.Err.Message, "10.1.2.3") || strings.Contains(o.Err.Message, "LEAK") {
			t.Fatalf("err = %+v", o.Err)
		}
		if strings.Contains(a.logs.String(), "LEAK") || strings.Contains(a.logs.String(), "10.1.2.3") {
			t.Fatalf("the text of the error was logged: %s", a.logs.String())
		}
	})
}

func TestAIBroadcastOneRunPerRoom(t *testing.T) {
	a := newAIEnv(t, room.Config{})
	first := a.ask(a.cs[0], protocol.AIRequest{Prompt: "one"})
	if first.Err != nil {
		t.Fatal(first.Err)
	}
	if got := aiCode(t, a.ask(a.cs[1], protocol.AIRequest{Prompt: "two"})); got != protocol.CodeAIQuotaExceeded {
		t.Fatalf("second concurrent request: %s", got)
	}
	if n := len(a.run.Requests()); n != 1 {
		t.Fatalf("runner started %d times", n)
	}
	a.emit(0, room.AIEvent{RequestID: first.ID, Done: true, Text: "x"})
	if o := a.ask(a.cs[1], protocol.AIRequest{Prompt: "two"}); o.Err != nil {
		t.Fatalf("after the end: %+v", o.Err)
	}
}

func TestAIBroadcastNotAMemberIsNotJoined(t *testing.T) {
	a := newAIEnv(t, room.Config{})
	ghost := a.e.client("Ghost") // never joined
	o := a.ask(ghost, protocol.AIRequest{Prompt: "q"})
	if got := aiCode(t, o); got != protocol.CodeRoomNotJoined {
		t.Fatalf("code = %s", got)
	}
	if len(a.run.Requests()) != 0 {
		t.Fatal("a non-member started a run")
	}
}

func TestAIBroadcastExcerptNamesAreResolvedByTheHub(t *testing.T) {
	a := newAIEnv(t, room.Config{}, "Alice", "Bob", "Carol")
	alice, bob, carol := a.cs[0], a.cs[1], a.cs[2]
	if err := a.e.leave(a.hub, carol, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	stranger := "01899999-0000-7000-8000-000000000009"
	o := a.ask(alice, protocol.AIRequest{
		Prompt: "summarise",
		Excerpt: []protocol.AIExcerptLine{
			{PeerID: string(bob.pid), Text: "from bob", At: 1_700_000_000_000},
			{PeerID: string(carol.pid), Text: "from a peer that left", At: 1_700_000_001_000},
			{PeerID: stranger, Text: "from nobody known", At: 1_700_000_002_000},
			{PeerID: string(alice.pid), Text: "from the requester", At: 1_700_000_003_000},
		},
	})
	if o.Err != nil {
		t.Fatalf("err = %+v", o.Err)
	}
	ex := a.run.Requests()[0].Excerpt
	want := []room.AIExcerptEntry{
		{Name: "Bob", At: time.UnixMilli(1_700_000_000_000).UTC(), Text: "from bob"},
		{Name: room.FormerParticipant, At: time.UnixMilli(1_700_000_001_000).UTC(), Text: "from a peer that left"},
		{Name: room.FormerParticipant, At: time.UnixMilli(1_700_000_002_000).UTC(), Text: "from nobody known"},
		{Name: "Alice", At: time.UnixMilli(1_700_000_003_000).UTC(), Text: "from the requester"},
	}
	if len(ex) != len(want) {
		t.Fatalf("excerpt = %+v", ex)
	}
	for i := range want {
		if ex[i] != want[i] {
			t.Fatalf("line %d = %+v, want %+v", i, ex[i], want[i])
		}
	}
}

func TestAIBroadcastAnExcerptAtTheLimitsIsAccepted(t *testing.T) {
	a := newAIEnv(t, room.Config{})
	lines := make([]protocol.AIExcerptLine, protocol.AIExcerptLinesMaxDefault)
	for i := range lines {
		lines[i] = protocol.AIExcerptLine{PeerID: string(a.cs[1].pid), Text: strings.Repeat("y", 800), At: int64(i)} // 20 x 800 = 16000 < 16 KiB
	}
	if o := a.ask(a.cs[0], protocol.AIRequest{Prompt: "q", Excerpt: lines}); o.Err != nil {
		t.Fatalf("err = %+v", o.Err)
	}
	if n := len(a.run.Requests()[0].Excerpt); n != 20 {
		t.Fatalf("excerpt lines = %d", n)
	}
}

func TestAIBroadcastParamsAreCopied(t *testing.T) {
	a := newAIEnv(t, room.Config{})
	temp, max := 0.4, 300
	req := protocol.AIRequest{Prompt: "q", Params: &protocol.AIParams{Temperature: &temp, MaxTokens: &max}}
	if o := a.ask(a.cs[0], req); o.Err != nil {
		t.Fatal(o.Err)
	}
	rq := a.run.Requests()[0]
	if rq.Temperature == nil || *rq.Temperature != 0.4 || rq.MaxTokens != 300 {
		t.Fatalf("params = %v %d", rq.Temperature, rq.MaxTokens)
	}
	if rq.Temperature == &temp {
		t.Fatal("the runner holds a pointer into the command")
	}
}

func TestAIBroadcastRequesterLeavingDoesNotCancelTheRun(t *testing.T) {
	a := newAIEnv(t, room.Config{}, "Alice", "Bob", "Carol")
	alice, bob, carol := a.cs[0], a.cs[1], a.cs[2]
	o := a.ask(bob, protocol.AIRequest{Prompt: "q"})
	if o.Err != nil {
		t.Fatal(o.Err)
	}
	if err := a.e.leave(a.hub, bob, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	if a.run.Cancels() != 0 || a.running() != o.ID {
		t.Fatalf("the requester leaving stopped the run: cancels=%d running=%q", a.run.Cancels(), a.running())
	}
	m := aiMarks(alice, carol)
	a.emit(0, room.AIEvent{RequestID: o.ID, Delta: "still here"})
	a.emit(0, room.AIEvent{RequestID: o.ID, Done: true, Text: "still here"})
	for _, c := range []*jtClient{alice, carol} {
		if got := aiTypesSince(t, c, m[c]); len(got) != 2 || got[0] != "ai.chunk" || got[1] != "ai.done" {
			t.Fatalf("%s frames = %v", c.join.DisplayName, got)
		}
		d := jtDecode[protocol.AIDone](t, aiFramesOf(t, c, m[c], "ai.done")[0].Env.Payload)
		if d.RequestedBy != string(bob.pid) {
			t.Fatalf("requestedBy = %q", d.RequestedBy)
		}
	}
	// The requester is gone, so for everybody left the chunk is an intermediate one: droppable.
	if fr := aiFramesOf(t, alice, m[alice], "ai.chunk"); len(fr) != 1 || !fr[0].Droppable {
		t.Fatalf("alice chunk frames = %+v", fr)
	}
}

func TestAIBroadcastLateEventsAreDropped(t *testing.T) {
	a := newAIEnv(t, room.Config{})
	alice, bob := a.cs[0], a.cs[1]
	o := a.ask(alice, protocol.AIRequest{Prompt: "q"})
	a.emit(0, room.AIEvent{RequestID: o.ID, Done: true, Text: "done"})
	// a second run is in flight; the events of the first one, which ended, are stale
	other := a.ask(bob, protocol.AIRequest{Prompt: "second"})
	m := rlMark(alice, bob)
	a.emit(0, room.AIEvent{RequestID: o.ID, Delta: "late"})
	a.emit(0, room.AIEvent{RequestID: o.ID, Done: true, Text: "late done"})
	a.emit(0, room.AIEvent{RequestID: o.ID, Err: &protocol.ErrorBody{Code: protocol.CodeAIUpstreamTimeout}})
	rlQuiet(t, []*jtClient{alice, bob}, m)
	if a.running() != other.ID {
		t.Fatal("a late event of an old run ended the new one")
	}
	if got := len(a.thread()); got != 2 {
		t.Fatalf("thread entries = %d: a late done must not add a turn", got)
	}
}

func TestAIBroadcastSeqIsMonotonicAndContiguous(t *testing.T) {
	a := newAIEnv(t, room.Config{})
	alice, bob := a.cs[0], a.cs[1]
	o := a.ask(alice, protocol.AIRequest{Prompt: "q"})
	const n = 60
	for i := range n {
		a.run.Emit(0, room.AIEvent{RequestID: o.ID, Delta: fmt.Sprintf("%d,", i)})
	}
	roomtest.Sync(t, a.hub)
	for _, c := range []*jtClient{alice, bob} {
		ch := aiChunks(t, c, 0)
		if len(ch) != n+1 {
			t.Fatalf("%s: %d chunks", c.join.DisplayName, len(ch))
		}
		for i, x := range ch {
			if x.Seq != i {
				t.Fatalf("%s: chunk %d has seq %d", c.join.DisplayName, i, x.Seq)
			}
		}
	}
}

func TestAIBroadcastEmptyChunksBurnNoSeq(t *testing.T) {
	a := newAIEnv(t, room.Config{})
	o := a.ask(a.cs[0], protocol.AIRequest{Prompt: "q"})
	a.emit(0, room.AIEvent{RequestID: o.ID, Delta: ""})
	a.emit(0, room.AIEvent{RequestID: o.ID, Delta: "x"})
	ch := aiChunks(t, a.cs[1], 0)
	if len(ch) != 2 || ch[1].Seq != 1 {
		t.Fatalf("chunks = %+v", ch)
	}
}

// aiSlowConn drops the droppable frames while slow is set, as the real connection does under pressure.
type aiSlowConn struct {
	*roomtest.FakeConn
	slow atomic.Bool
}

func (c *aiSlowConn) Send(f room.OutboundFrame) bool {
	if c.slow.Load() && f.Droppable {
		return true // accepted and discarded: the queue made room by dropping it
	}
	return c.FakeConn.Send(f)
}

// A peer that is slow loses intermediate chunks (the connection drops the droppable ones) but is not closed, and
// converges on ai.done.
func TestAIBroadcastSlowPeerConvergesOnDone(t *testing.T) {
	a := newAIEnv(t, room.Config{})
	alice, bob := a.cs[0], a.cs[1]
	slow := &aiSlowConn{FakeConn: bob.conn}
	run(t, a.hub, func(h room.HubAccess) { h.AISetConn(bob.pid, slow) })
	o := a.ask(alice, protocol.AIRequest{Prompt: "q"})
	slow.slow.Store(true)
	for _, d := range []string{"a", "b", "c", "d"} {
		a.emit(0, room.AIEvent{RequestID: o.ID, Delta: d})
	}
	a.emit(0, room.AIEvent{RequestID: o.ID, Done: true, Text: "abcd"})
	if got := len(aiChunks(t, bob, 0)); got != 1 { // only the header (never droppable) got through
		t.Fatalf("slow peer received %d chunks, want just the header", got)
	}
	fr := aiFramesOf(t, bob, 0, "ai.done")
	if len(fr) != 1 || jtDecode[protocol.AIDone](t, fr[0].Env.Payload).Text != "abcd" {
		t.Fatalf("slow peer did not converge: %+v", fr)
	}
	if len(bob.conn.Closes()) != 0 {
		t.Fatalf("a connection that only lost droppable frames was closed: %+v", bob.conn.Closes())
	}
	if got := len(aiChunks(t, alice, 0)); got != 5 {
		t.Fatalf("the requester got %d chunks, want 5 (never dropped)", got)
	}
}

func TestAIBroadcastErrorEndsTheRunForEveryone(t *testing.T) {
	cases := []struct {
		name     string
		in       protocol.ErrorBody
		wantCode protocol.ErrorCode
	}{
		{"an ai code passes", protocol.ErrorBody{Code: protocol.CodeAIUpstreamTimeout, Message: "The AI provider did not answer in time."}, protocol.CodeAIUpstreamTimeout},
		{"a foreign code is reported as unavailable", protocol.ErrorBody{Code: protocol.CodeRateLimited, Message: "10.0.0.1 sk-SECRET"}, protocol.CodeAIUpstreamUnavailable},
		{"internal too", protocol.ErrorBody{Code: protocol.CodeInternal, Message: "panic: sk-SECRET"}, protocol.CodeAIUpstreamUnavailable},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			a := newAIEnv(t, room.Config{})
			alice, bob := a.cs[0], a.cs[1]
			o := a.ask(alice, protocol.AIRequest{Prompt: "q"})
			m := aiMarks(alice, bob)
			e := tc.in
			a.emit(0, room.AIEvent{RequestID: o.ID, Err: &e})
			for _, c := range []*jtClient{alice, bob} {
				fr := aiFramesOf(t, c, m[c], "ai.error")
				if len(fr) != 1 || fr[0].Droppable {
					t.Fatalf("%s: error frames = %+v", c.join.DisplayName, fr)
				}
				x := jtDecode[protocol.AIError](t, fr[0].Env.Payload)
				if x.RequestID != o.ID || x.Code != tc.wantCode || x.RequestedBy != string(alice.pid) ||
					strings.Contains(x.Message, "SECRET") || strings.Contains(x.Message, "10.0.0.1") {
					t.Fatalf("%s: error = %+v", c.join.DisplayName, x)
				}
			}
			if a.running() != "" || a.run.Cancels() != 1 || len(a.thread()) != 0 {
				t.Fatalf("after the error: running=%q cancels=%d thread=%d", a.running(), a.run.Cancels(), len(a.thread()))
			}
		})
	}
}

func TestAIBroadcastDoneFinishReasonAndSizeAreSane(t *testing.T) {
	a := newAIEnv(t, room.Config{})
	o := a.ask(a.cs[0], protocol.AIRequest{Prompt: "q"})
	huge := strings.Repeat("<", protocol.OutboundEnvelopeMaxBytes/2) // escapes to 6 bytes each: far over a frame
	a.emit(0, room.AIEvent{RequestID: o.ID, Done: true, Text: huge, FinishReason: "bogus"})
	for _, f := range a.cs[1].conn.Frames() {
		if len(f.Bytes) > protocol.OutboundEnvelopeMaxBytes {
			t.Fatalf("a frame of %d bytes was queued", len(f.Bytes))
		}
	}
	fr := aiFramesOf(t, a.cs[1], 0, "ai.done")
	if len(fr) != 1 {
		t.Fatalf("done frames = %d", len(fr))
	}
	d := jtDecode[protocol.AIDone](t, fr[0].Env.Payload)
	if d.FinishReason != protocol.AIFinishLength || d.Text == "" || len(d.Text) >= len(huge) {
		t.Fatalf("done = reason %q text %d bytes", d.FinishReason, len(d.Text))
	}
	o2 := a.ask(a.cs[1], protocol.AIRequest{Prompt: "q2"})
	a.emit(1, room.AIEvent{RequestID: o2.ID, Done: true, Text: "ok", FinishReason: "bogus"})
	d2 := jtDecode[protocol.AIDone](t, aiFramesOf(t, a.cs[0], 0, "ai.done")[1].Env.Payload)
	if d2.FinishReason != protocol.AIFinishStop {
		t.Fatalf("unknown finish reason became %q, want stop", d2.FinishReason)
	}
}

func aiRunRequestOf(req protocol.AIRequest) room.AIRunRequest {
	return room.AIRunRequest{Prompt: req.Prompt, Excerpt: []room.AIExcerptEntry{{Text: aiLineCanary}}, Context: []room.AIThreadEntry{{Content: aiAnswerCanary}}}
}

// The prompt, the excerpt and the answer are user content: no log line and no rendering of a command carries them.
func TestAIBroadcastContentNeverReachesTheLogs(t *testing.T) {
	a := newAIEnv(t, room.Config{})
	alice, bob := a.cs[0], a.cs[1]
	req := protocol.AIRequest{Prompt: aiPromptCanary, Excerpt: []protocol.AIExcerptLine{{PeerID: string(bob.pid), Text: aiLineCanary, At: 1}}}
	o := a.ask(alice, req)
	a.emit(0, room.AIEvent{RequestID: o.ID, Delta: aiAnswerCanary})
	a.emit(0, room.AIEvent{RequestID: o.ID, Done: true, Text: aiAnswerCanary})
	// a drop path and a failing path log too: a stale chunk, an error
	a.emit(0, room.AIEvent{RequestID: o.ID, Delta: aiAnswerCanary})
	o2 := a.ask(alice, protocol.AIRequest{Prompt: aiPromptCanary})
	a.emit(1, room.AIEvent{RequestID: o2.ID, Err: &protocol.ErrorBody{Code: protocol.CodeAIUpstreamTimeout, Message: aiAnswerCanary}})
	a.run.err = errors.New(aiAnswerCanary)
	a.ask(alice, protocol.AIRequest{Prompt: aiPromptCanary})
	for _, s := range []string{
		a.logs.String(),
		fmt.Sprintf("%v|%+v|%#v|%s", room.AIRequestCmd{Req: req}, room.AIRequestCmd{Req: req}, room.AIRequestCmd{Req: req}, room.AIRequestCmd{Req: req}),
		fmt.Sprintf("%v|%+v|%#v", room.AIChunkCmd{Delta: aiAnswerCanary}, room.AIChunkCmd{Delta: aiAnswerCanary}, room.AIChunkCmd{Delta: aiAnswerCanary}),
		fmt.Sprintf("%v|%+v|%#v", room.AIDoneCmd{Text: aiAnswerCanary}, room.AIDoneCmd{Text: aiAnswerCanary}, room.AIDoneCmd{Text: aiAnswerCanary}),
		fmt.Sprintf("%v|%+v|%#v", room.AIErrorCmd{Err: protocol.ErrorBody{Message: aiAnswerCanary}}, room.AIErrorCmd{Err: protocol.ErrorBody{Message: aiAnswerCanary}}, room.AIErrorCmd{Err: protocol.ErrorBody{Message: aiAnswerCanary}}),
		fmt.Sprintf("%v|%+v|%#v", aiRunRequestOf(req), aiRunRequestOf(req), aiRunRequestOf(req)),
	} {
		if strings.Contains(s, "CANARY") {
			t.Fatalf("content leaked: %s", s)
		}
	}
	var sb strings.Builder
	lg := slog.New(slog.NewJSONHandler(&sb, nil))
	lg.Info("x", "cmd", room.AIRequestCmd{Req: req}, "chunk", room.AIChunkCmd{Delta: aiAnswerCanary}, "done", room.AIDoneCmd{Text: aiAnswerCanary},
		"err", room.AIErrorCmd{Err: protocol.ErrorBody{Message: aiAnswerCanary}}, "run", aiRunRequestOf(req))
	if strings.Contains(sb.String(), "CANARY") {
		t.Fatalf("content leaked through slog: %s", sb.String())
	}
}

// ---- ai.cancel ----

func TestAICancelByTheRequesterAndByPresenterLevel(t *testing.T) {
	cases := []struct {
		name  string
		who   int // index in the room: 0 host, 1 guest (the requester), 2 presenter, 3 another guest
		allow bool
	}{
		{"the requester", 1, true},
		{"the host", 0, true},
		{"a presenter", 2, true},
		{"another guest", 3, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			a := newAIEnvPresenter(t)
			requester := a.cs[1]
			o := a.ask(requester, protocol.AIRequest{Prompt: "q"})
			if o.Err != nil {
				t.Fatal(o.Err)
			}
			m := aiMarks(a.cs...)
			c := a.cs[tc.who]
			res := a.cancel(c, o.ID)
			if !tc.allow {
				if aiCode(t, res) != protocol.CodeAuthForbidden {
					t.Fatalf("err = %+v", res.Err)
				}
				if a.running() != o.ID || a.run.Cancels() != 0 {
					t.Fatal("a guest that is not the requester stopped the run")
				}
				for _, cl := range a.cs {
					if got := aiTypesSince(t, cl, m[cl]); len(got) != 0 {
						t.Fatalf("%s got %v after a refused cancel", cl.join.DisplayName, got)
					}
				}
				return
			}
			if ack := aiAck(t, res); !ack.OK || string(ack.Result) != "{}" {
				t.Fatalf("ack = %+v result %s", ack, ack.Result)
			}
			// every member (the requester too) got ai.error{ai.cancelled}, BEFORE the ack of the canceller
			for _, cl := range a.cs {
				fr := aiFramesOf(t, cl, m[cl], "ai.error")
				if len(fr) != 1 {
					t.Fatalf("%s: error frames = %d", cl.join.DisplayName, len(fr))
				}
				x := jtDecode[protocol.AIError](t, fr[0].Env.Payload)
				if x.Code != protocol.CodeAICancelled || x.RequestID != o.ID || x.RequestedBy != string(requester.pid) {
					t.Fatalf("%s: %+v", cl.join.DisplayName, x)
				}
			}
			if got := aiTypesSince(t, c, m[c]); len(got) != 2 || got[0] != "ai.error" || got[1] != "ack" {
				t.Fatalf("canceller frames = %v, want the push first and the ack after", got)
			}
			if a.running() != "" || a.run.Cancels() != 1 {
				t.Fatalf("running=%q cancels=%d", a.running(), a.run.Cancels())
			}
			// late events of the cancelled run are dropped, the thread did not move
			mm := rlMark(a.cs...)
			a.emit(0, room.AIEvent{RequestID: o.ID, Delta: "late"})
			a.emit(0, room.AIEvent{RequestID: o.ID, Done: true, Text: "late"})
			rlQuiet(t, a.cs, mm)
			if len(a.thread()) != 0 {
				t.Fatal("a cancelled run left a turn in the thread")
			}
		})
	}
}

func TestAICancelOfAnIdThatIsNotInFlightIsANoOp(t *testing.T) {
	a := newAIEnv(t, room.Config{})
	alice, bob := a.cs[0], a.cs[1]
	o := a.ask(alice, protocol.AIRequest{Prompt: "q"})
	if ack := aiAck(t, a.cancel(bob, "01893333-0000-7000-8000-0000000000aa")); !ack.OK {
		t.Fatalf("ack = %+v", ack)
	}
	if a.running() != o.ID || a.run.Cancels() != 0 {
		t.Fatal("a cancel of another id touched the run in flight")
	}
	a.emit(0, room.AIEvent{RequestID: o.ID, Done: true, Text: "ok"})
	// the same id again after the end: nothing to cancel, nothing broadcast
	m := rlMark(alice, bob)
	if ack := aiAck(t, a.cancel(bob, o.ID)); !ack.OK {
		t.Fatalf("ack = %+v", ack)
	}
	if got := aiTypesSince(t, alice, m[0]); len(got) != 0 {
		t.Fatalf("alice frames = %v", got)
	}
	if a.run.Cancels() != 1 { // the one release after the end
		t.Fatalf("cancels = %d", a.run.Cancels())
	}
}

func TestAICancelByANonMemberIsNotJoined(t *testing.T) {
	a := newAIEnv(t, room.Config{})
	o := a.ask(a.cs[0], protocol.AIRequest{Prompt: "q"})
	ghost := a.e.client("Ghost")
	if got := aiCode(t, a.cancel(ghost, o.ID)); got != protocol.CodeRoomNotJoined {
		t.Fatalf("code = %s", got)
	}
	if a.running() != o.ID {
		t.Fatal("a non-member stopped the run")
	}
}

// The role is the one of the hub's table: when the requester has left, only presenter level can cancel.
func TestAICancelAfterTheRequesterLeftNeedsPresenterLevel(t *testing.T) {
	a := newAIEnvPresenter(t)
	host, req, other := a.cs[0], a.cs[1], a.cs[3]
	o := a.ask(req, protocol.AIRequest{Prompt: "q"})
	if err := a.e.leave(a.hub, req, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	if got := aiCode(t, a.cancel(other, o.ID)); got != protocol.CodeAuthForbidden {
		t.Fatalf("a guest cancelling the run of someone who left: %s", got)
	}
	if ack := aiAck(t, a.cancel(host, o.ID)); !ack.OK {
		t.Fatalf("the host cannot cancel: %+v", ack)
	}
}

// ---- the thread ----

func TestAIThreadGrowsOnlyAfterDone(t *testing.T) {
	a := newAIEnv(t, room.Config{})
	alice, bob := a.cs[0], a.cs[1]

	o1 := a.ask(alice, protocol.AIRequest{Prompt: "first question"})
	if len(a.run.Requests()[0].Context) != 0 {
		t.Fatal("the first request has a context")
	}
	if n := len(a.thread()); n != 0 { // while the first run is in flight nothing is in the thread
		t.Fatalf("thread during the run = %d", n)
	}
	a.emit(0, room.AIEvent{RequestID: o1.ID, Done: true, Text: "first answer"})
	th := a.thread()
	if len(th) != 2 || th[0] != (room.AIThreadEntry{Role: "user", Name: "Alice", Content: "first question"}) ||
		th[1] != (room.AIThreadEntry{Role: "assistant", Name: "Local LLM", Content: "first answer"}) {
		t.Fatalf("thread = %+v", th)
	}

	// an error leaves nothing
	o2 := a.ask(bob, protocol.AIRequest{Prompt: "second question"})
	if ctx := a.run.Requests()[1].Context; len(ctx) != 2 || ctx[0].Content != "first question" {
		t.Fatalf("second request context = %+v", ctx)
	}
	a.emit(1, room.AIEvent{RequestID: o2.ID, Err: &protocol.ErrorBody{Code: protocol.CodeAIUpstreamTimeout}})
	if n := len(a.thread()); n != 2 {
		t.Fatalf("a failed run changed the thread: %d", n)
	}
	// a cancelled run leaves nothing either
	o3 := a.ask(bob, protocol.AIRequest{Prompt: "third question"})
	a.cancel(bob, o3.ID)
	if n := len(a.thread()); n != 2 {
		t.Fatalf("a cancelled run changed the thread: %d", n)
	}
	// the next request sees the first exchange only
	o4 := a.ask(alice, protocol.AIRequest{Prompt: "fourth question"})
	if ctx := a.run.Requests()[3].Context; len(ctx) != 2 {
		t.Fatalf("fourth context = %+v", ctx)
	}
	a.emit(3, room.AIEvent{RequestID: o4.ID, Done: true, Text: "fourth answer"})
	if n := len(a.thread()); n != 4 {
		t.Fatalf("thread = %d entries", n)
	}
}

func TestAIThreadIsBounded(t *testing.T) {
	a := newAIEnv(t, room.Config{})
	alice := a.cs[0]
	big := strings.Repeat("é", 10000) // 20000 bytes
	for i := range room.AIThreadTurns + 5 {
		o := a.ask(alice, protocol.AIRequest{Prompt: fmt.Sprintf("q%d %s", i, big)})
		if o.Err != nil {
			t.Fatal(o.Err)
		}
		a.emit(i, room.AIEvent{RequestID: o.ID, Done: true, Text: fmt.Sprintf("a%d %s", i, big)})
	}
	th := a.thread()
	if len(th) != 2*room.AIThreadTurns {
		t.Fatalf("thread = %d entries, want %d", len(th), 2*room.AIThreadTurns)
	}
	if !strings.HasPrefix(th[0].Content, "q5 ") || !strings.HasPrefix(th[len(th)-1].Content, "a24 ") {
		t.Fatalf("the oldest turns were not the ones dropped: first=%.6q last=%.6q", th[0].Content, th[len(th)-1].Content)
	}
	for i, e := range th {
		if len(e.Content) > 8<<10 {
			t.Fatalf("entry %d has %d bytes", i, len(e.Content))
		}
		if !strings.HasSuffix(e.Content, "é") || !utf8.ValidString(e.Content) {
			t.Fatalf("entry %d was cut in the middle of a character", i)
		}
	}
	// the runner got a copy bounded the same way
	last := a.run.Requests()[room.AIThreadTurns+4].Context
	if len(last) != 2*room.AIThreadTurns {
		t.Fatalf("context of the last request = %d", len(last))
	}
}

func TestAIThreadSnapshotIsACopy(t *testing.T) {
	a := newAIEnv(t, room.Config{})
	o := a.ask(a.cs[0], protocol.AIRequest{Prompt: "q"})
	a.emit(0, room.AIEvent{RequestID: o.ID, Done: true, Text: "answer"})
	o2 := a.ask(a.cs[1], protocol.AIRequest{Prompt: "q2"})
	ctx := a.run.Requests()[1].Context
	ctx[0].Content, ctx[1].Content = "TAMPERED", "TAMPERED"
	a.emit(1, room.AIEvent{RequestID: o2.ID, Done: true, Text: "answer 2"})
	if th := a.thread(); th[0].Content != "q" || th[1].Content != "answer" {
		t.Fatalf("the runner changed the state of the room: %+v", th[:2])
	}
}

// A member that comes in during a run (resume, join) is brought up to date with the header and the text so far.
func TestAIThreadCatchUpOfAMemberMidStream(t *testing.T) {
	a := newAIEnv(t, room.Config{}, "Alice", "Bob", "Carol")
	alice, bob, carol := a.cs[0], a.cs[1], a.cs[2]
	catch := func(p *jtClient) { run(t, a.hub, func(h room.HubAccess) { h.AICatchUp(p.pid) }) }

	m := rlMark(bob)[0]
	catch(bob) // nothing in flight
	if got := aiTypesSince(t, bob, m); len(got) != 0 {
		t.Fatalf("catch-up without a run sent %v", got)
	}
	o := a.ask(alice, protocol.AIRequest{Prompt: aiPromptCanary})
	a.emit(0, room.AIEvent{RequestID: o.ID, Delta: "Hello "})
	a.emit(0, room.AIEvent{RequestID: o.ID, Delta: "there"})

	m = rlMark(carol)[0]
	catch(carol)
	ch := aiChunks(t, carol, m)
	if len(ch) != 1 {
		t.Fatalf("catch-up chunks = %+v", ch)
	}
	c := ch[0]
	if c.Seq != 0 || c.Delta != "Hello there" || c.RequestID != o.ID || c.RequestedBy != string(alice.pid) ||
		c.RequesterName != "Alice" || c.ProviderName != "Local LLM" || c.Model != "m1" || c.Prompt != aiPromptCanary {
		t.Fatalf("catch-up = %+v", c)
	}
	if aiFramesOf(t, carol, m, "ai.chunk")[0].Droppable {
		t.Fatal("the catch-up must not be droppable")
	}
	// a member in its grace is not served
	run(t, a.hub, func(h room.HubAccess) { h.SetConnection(bob.pid, protocol.ConnReconnecting) })
	m = rlMark(bob)[0]
	catch(bob)
	if got := aiTypesSince(t, bob, m); len(got) != 0 {
		t.Fatalf("a member in grace was served: %v", got)
	}
	// and the live chunks skip it too: its resume brings the snapshot
	a.emit(0, room.AIEvent{RequestID: o.ID, Delta: "!"})
	if got := aiTypesSince(t, bob, m); len(got) != 0 {
		t.Fatalf("a droppable chunk went to a member in grace: %v", got)
	}
	// done is delivered to it as to every member (the grace buffer of P2-T14 hooks into relayTo)
	a.emit(0, room.AIEvent{RequestID: o.ID, Done: true, Text: "Hello there!"})
	if got := aiTypesSince(t, bob, m); len(got) != 1 || got[0] != "ai.done" {
		t.Fatalf("bob frames = %v", got)
	}
}

func TestAIThreadCatchUpDropsTheTextBeyondTheSnapshot(t *testing.T) {
	a := newAIEnv(t, room.Config{}, "Alice", "Bob")
	alice, bob := a.cs[0], a.cs[1]
	o := a.ask(alice, protocol.AIRequest{Prompt: "q"})
	for range 3 {
		a.emit(0, room.AIEvent{RequestID: o.ID, Delta: strings.Repeat("z", 60<<10)})
	}
	m := rlMark(bob)[0]
	run(t, a.hub, func(h room.HubAccess) { h.AICatchUp(bob.pid) })
	ch := aiChunks(t, bob, m)
	if len(ch) != 1 || ch[0].Delta != "" || ch[0].Prompt != "q" {
		t.Fatalf("catch-up of a long answer = %+v", ch)
	}
}

// ---- the end of the room ----

func TestAIBroadcastRoomShutdownCancelsTheRun(t *testing.T) {
	a := newAIEnv(t, room.Config{})
	o := a.ask(a.cs[0], protocol.AIRequest{Prompt: "q"})
	if o.Err != nil {
		t.Fatal(o.Err)
	}
	m := rlMark(a.cs...)
	if err := a.hub.Submit(bg(), room.ShutdownCmd{}); err != nil {
		t.Fatal(err)
	}
	roomtest.Sync(t, a.hub)
	a.e.h.Clock.Advance(time.Second)
	waitDone(t, a.hub)
	if a.run.Cancels() != 1 {
		t.Fatalf("the run was not cancelled when the room closed: cancels=%d", a.run.Cancels())
	}
	if a.run.Ctx(0).Err() == nil {
		t.Fatal("the context of the run did not end with the room")
	}
	// a late event of the runner after the end does nothing and does not block
	done := make(chan struct{})
	go func() { a.run.Emit(0, room.AIEvent{RequestID: o.ID, Done: true, Text: "late"}); close(done) }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("emit blocked after the room ended")
	}
	for i, c := range a.cs {
		if got := aiFramesOf(t, c, m[i], "ai.done"); len(got) != 0 {
			t.Fatalf("%s got ai.done after the room closed", c.join.DisplayName)
		}
	}
}

func TestAIBroadcastRebuildTellsTheMembersAndCancelsTheRun(t *testing.T) {
	a := newAIEnv(t, room.Config{})
	alice, bob := a.cs[0], a.cs[1]
	o := a.ask(alice, protocol.AIRequest{Prompt: "q"})
	m := aiMarks(alice, bob)
	for range 5 {
		panicOnce(t, a.hub)
	}
	waitDone(t, a.hub)
	if a.run.Cancels() != 1 {
		t.Fatalf("cancels = %d", a.run.Cancels())
	}
	for _, c := range []*jtClient{alice, bob} {
		fr := aiFramesOf(t, c, m[c], "ai.error")
		if len(fr) != 1 {
			t.Fatalf("%s: error frames = %d", c.join.DisplayName, len(fr))
		}
		if x := jtDecode[protocol.AIError](t, fr[0].Env.Payload); x.Code != protocol.CodeAICancelled || x.RequestID != o.ID {
			t.Fatalf("%s: %+v", c.join.DisplayName, x)
		}
	}
	// the successor knows nothing of the run: a late event is dropped and a new run is possible
	succ := mustGet(t, a.e.h, "room-a")
	roomtest.Sync(t, succ)
	m = aiMarks(alice, bob)
	a.run.Emit(0, room.AIEvent{RequestID: o.ID, Done: true, Text: "late"})
	roomtest.Sync(t, succ)
	for _, c := range []*jtClient{alice, bob} {
		if got := aiFramesOf(t, c, m[c], "ai.done"); len(got) != 0 {
			t.Fatalf("%s got a done of a run the rebuild ended", c.join.DisplayName)
		}
	}
	a.hub = succ
	if o2 := a.ask(bob, protocol.AIRequest{Prompt: "again"}); o2.Err != nil {
		t.Fatalf("after the rebuild: %+v", o2.Err)
	}
}

func TestAIBroadcastWatchdogEndsARunThatNeverEnds(t *testing.T) {
	a := newAIEnv(t, room.Config{})
	alice, bob := a.cs[0], a.cs[1]
	o := a.ask(alice, protocol.AIRequest{Prompt: "q"})
	m := aiMarks(alice, bob)
	a.e.h.Clock.Advance(room.AIWatchdog - time.Second)
	roomtest.Sync(t, a.hub)
	if a.running() != o.ID {
		t.Fatal("the watchdog fired early")
	}
	a.e.h.Clock.Advance(time.Second)
	roomtest.Sync(t, a.hub)
	if a.running() != "" || a.run.Cancels() != 1 {
		t.Fatalf("running=%q cancels=%d", a.running(), a.run.Cancels())
	}
	for _, c := range []*jtClient{alice, bob} {
		fr := aiFramesOf(t, c, m[c], "ai.error")
		if len(fr) != 1 || jtDecode[protocol.AIError](t, fr[0].Env.Payload).Code != protocol.CodeAIUpstreamTimeout {
			t.Fatalf("%s: %+v", c.join.DisplayName, fr)
		}
	}
	// a run that ends in time disarms it
	o2 := a.ask(alice, protocol.AIRequest{Prompt: "q2"})
	a.emit(1, room.AIEvent{RequestID: o2.ID, Done: true, Text: "ok"})
	mm := rlMark(alice, bob)
	a.e.h.Clock.Advance(room.AIWatchdog)
	roomtest.Sync(t, a.hub)
	rlQuiet(t, []*jtClient{alice, bob}, mm)
}

// A runner that returns no cancel function is tolerated.
func TestAIBroadcastNilCancelFromTheRunner(t *testing.T) {
	a := newAIEnv(t, room.Config{})
	a.run.nilStop = true
	o := a.ask(a.cs[0], protocol.AIRequest{Prompt: "q"})
	if o.Err != nil {
		t.Fatal(o.Err)
	}
	if ack := aiAck(t, a.cancel(a.cs[0], o.ID)); !ack.OK {
		t.Fatal("cancel failed")
	}
	if a.running() != "" {
		t.Fatal("still running")
	}
}

// ---- the bridge from the runner to the hub ----

// blockHub makes the hub busy with a command that waits for release and fills its one-place queue.
func blockHub(t *testing.T, hub room.RoomHub) (release func(), wait func()) {
	t.Helper()
	gate := make(chan struct{})
	block, blockReply := room.ExecCmd(func(room.HubAccess) { <-gate })
	if err := hub.Submit(bg(), block); err != nil {
		t.Fatal(err)
	}
	filler := room.NewReply[struct{}]()
	if err := hub.Submit(bg(), room.Sync{Reply: filler}); err != nil {
		t.Fatal(err)
	}
	return func() { close(gate) }, func() {
		if _, err := room.Await(bg(), hub, blockReply); err != nil {
			t.Fatal(err)
		}
		if _, err := room.Await(bg(), hub, filler); err != nil {
			t.Fatal(err)
		}
	}
}

// A chunk the hub does not take in time is merged into the next one: nothing is lost, one chunk comes out.
func TestAIBroadcastEmitterMergesChunksUnderContention(t *testing.T) {
	a := newAIEnv(t, room.Config{HubQueue: 1})
	alice, bob := a.cs[0], a.cs[1]
	run(t, a.hub, func(h room.HubAccess) { h.SetAISubmit(5 * time.Millisecond) })
	o := a.ask(alice, protocol.AIRequest{Prompt: "q"})
	m := aiMarks(alice, bob)

	release, wait := blockHub(t, a.hub)
	a.run.Emit(0, room.AIEvent{RequestID: o.ID, Delta: "a"}) // times out: kept
	a.run.Emit(0, room.AIEvent{RequestID: o.ID, Delta: "b"}) // times out: merged
	release()
	wait()
	a.emit(0, room.AIEvent{RequestID: o.ID, Delta: "c"}) // takes the merged text with it
	for _, c := range []*jtClient{alice, bob} {
		ch := aiChunks(t, c, m[c])
		if len(ch) != 1 || ch[0].Delta != "abc" || ch[0].Seq != 1 {
			t.Fatalf("%s chunks = %+v, want one chunk %q with seq 1", c.join.DisplayName, ch, "abc")
		}
	}
}

// A terminal event is retried until the hub takes it.
func TestAIBroadcastEmitterRetriesTerminalEventsUntilAccepted(t *testing.T) {
	for _, tc := range []struct {
		name string
		ev   func(id string) room.AIEvent
		typ  protocol.MessageType
	}{
		{"done", func(id string) room.AIEvent { return room.AIEvent{RequestID: id, Done: true, Text: "final"} }, "ai.done"},
		{"error", func(id string) room.AIEvent {
			return room.AIEvent{RequestID: id, Err: &protocol.ErrorBody{Code: protocol.CodeAIUpstreamTimeout, Message: "x"}}
		}, "ai.error"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a := newAIEnv(t, room.Config{HubQueue: 1})
			bob := a.cs[1]
			o := a.ask(a.cs[0], protocol.AIRequest{Prompt: "q"})
			em := room.NewAIEmitter(a.hub, o.ID, 2*time.Millisecond)
			mb := rlMark(bob)[0]

			release, wait := blockHub(t, a.hub)
			returned := make(chan struct{})
			go func() { em.Emit(tc.ev(o.ID)); close(returned) }()
			for em.Attempts() < 4 { // it has been refused several times and is still trying
				select {
				case <-returned:
					t.Fatal("the terminal event was given up while the hub was busy")
				default:
				}
				time.Sleep(time.Millisecond)
			}
			release()
			select {
			case <-returned:
			case <-time.After(5 * time.Second):
				t.Fatal("the terminal event was not delivered once the hub was free")
			}
			wait()
			roomtest.Sync(t, a.hub)
			if fr := aiFramesOf(t, bob, mb, tc.typ); len(fr) != 1 {
				t.Fatalf("%s frames = %d", tc.typ, len(fr))
			}
		})
	}
}

// Events after the terminal one are ignored; a terminal event on a hub that ended returns and does not retry forever.
func TestAIBroadcastEmitterStopsAtTheEndOfTheHub(t *testing.T) {
	a := newAIEnv(t, room.Config{})
	o := a.ask(a.cs[0], protocol.AIRequest{Prompt: "q"})
	em := room.NewAIEmitter(a.hub, o.ID, 5*time.Millisecond)
	em.Emit(room.AIEvent{RequestID: o.ID, Done: true, Text: "one"})
	em.Emit(room.AIEvent{RequestID: o.ID, Done: true, Text: "two"})
	em.Emit(room.AIEvent{RequestID: o.ID, Delta: "three"})
	roomtest.Sync(t, a.hub)
	if n := len(aiFramesOf(t, a.cs[1], 0, "ai.done")); n != 1 {
		t.Fatalf("done frames = %d: the emitter sent events after the terminal one", n)
	}
	if err := a.hub.Submit(bg(), room.ShutdownCmd{}); err != nil {
		t.Fatal(err)
	}
	roomtest.Sync(t, a.hub)
	a.e.h.Clock.Advance(time.Second)
	waitDone(t, a.hub)
	em2 := room.NewAIEmitter(a.hub, "gone", time.Millisecond)
	finished := make(chan struct{})
	go func() {
		em2.Emit(room.AIEvent{RequestID: "gone", Delta: "x"})
		em2.Emit(room.AIEvent{RequestID: "gone", Done: true, Text: "x"})
		close(finished)
	}()
	select {
	case <-finished:
	case <-time.After(5 * time.Second):
		t.Fatal("the emitter kept retrying on a hub that ended")
	}
}

// ---- ai.policy ----

func TestAIPolicyIsPushedToEveryMember(t *testing.T) {
	a := newAIEnv(t, room.Config{})
	alice, bob := a.cs[0], a.cs[1]
	m := aiMarks(alice, bob)
	a.setPolicy(func(p *protocol.AIPolicy) {
		p.BroadcastAllowed = false
		p.BroadcastProviders = append(p.BroadcastProviders, protocol.AIPolicyProvider{ID: "third", Name: "Third", DefaultModel: "t"})
	})
	if skipped := room.PushAIPolicy(a.e.h.Manager); skipped != 0 {
		t.Fatalf("skipped = %d", skipped)
	}
	roomtest.Sync(t, a.hub)
	for _, c := range []*jtClient{alice, bob} {
		fr := aiFramesOf(t, c, m[c], "ai.policy")
		if len(fr) != 1 {
			t.Fatalf("%s: policy frames = %d", c.join.DisplayName, len(fr))
		}
		p := jtDecode[protocol.AIPolicy](t, fr[0].Env.Payload)
		if p.BroadcastAllowed || len(p.BroadcastProviders) != 3 || p.BroadcastProviders[2].Models == nil {
			t.Fatalf("%s: policy = %+v", c.join.DisplayName, p)
		}
		if err := p.Validate(protocol.NewValidator()); err != nil {
			t.Fatalf("the pushed policy does not validate: %v", err)
		}
	}
	// and the new policy applies at once to the next request
	if got := aiCode(t, a.ask(alice, protocol.AIRequest{Prompt: "q"})); got != protocol.CodeAICapabilityDisabled {
		t.Fatalf("code = %s", got)
	}
}

func TestAIPolicyPushLeavesTheRunInFlightAlone(t *testing.T) {
	a := newAIEnv(t, room.Config{})
	o := a.ask(a.cs[0], protocol.AIRequest{Prompt: "q"})
	a.setPolicy(func(p *protocol.AIPolicy) { p.Enabled = false })
	room.PushAIPolicy(a.e.h.Manager)
	roomtest.Sync(t, a.hub)
	if a.running() != o.ID {
		t.Fatal("a policy push ended the run")
	}
	a.emit(0, room.AIEvent{RequestID: o.ID, Done: true, Text: "ok"})
	if n := len(aiFramesOf(t, a.cs[1], 0, "ai.done")); n != 1 {
		t.Fatalf("done frames = %d", n)
	}
}
