package main

import (
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/ai/aitest"
	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/room/roomtest"
)

// P2-T26, giro 1 della review.

// R1: the second signal (and the hard exit) end the process at once, however far the hubs are. The hub of the test waits
// for its flush interval on the fake clock, which nobody advances, inside a budget of 36 s: a run() that waited for the hubs
// (the closers sat on stopOnce / shutdownOnce) would not return before the test gives up. Mutation: the realtimeStarted check
// left out of either closer.
func TestShutdownForcedExitDoesNotWaitForTheHubs(t *testing.T) {
	force := make(chan struct{})
	e := t26Start(t, hooks{Force: force}, t26Timeout("60s"))
	a := e.connect("alice")
	a.mustJoin("alpha", e.joinPayload("Alice"))
	e.cancel()
	a.wait("session.shutdown")
	hub, _ := e.rooms.Get("alpha")
	roomtest.Sync(t, hub) // the hub is inside its flush
	close(force)          // the second signal
	select {
	case code := <-e.done:
		e.done <- code // the cleanup of startServer waits for it too
		if code != exitError {
			t.Fatalf("exit code %d, want %d", code, exitError)
		}
	case <-time.After(t26Wait):
		t.Fatal("run() did not return on the second signal: the closers wait for the shutdown of the hubs")
	}
	e.clk.Advance(time.Second) // lets the hub finish
}

// R2: with log.hash_room_ids the slug of a room is in no log line (the hub logs under room_id, which the redaction
// hashes). Mutation: the key of the hub logger back to "room".
func TestMainWiringRoomSlugIsHashedInLogs(t *testing.T) {
	e := t26Start(t, hooks{}, t26HashRooms)
	const slug = "secret-slug-room"
	host, guest := e.connect("host"), e.connect("guest")
	host.mustJoin(slug, e.joinPayload("Host"))
	jg := guest.mustJoin(slug, e.joinPayload("Guest"))
	id := host.send("moderation.mute", slug, jg.Self.PeerID, map[string]any{})
	for {
		if env := host.next(); env.AckOf == id {
			break
		}
	}
	var line string
	for deadline := time.Now().Add(t26Wait); line == ""; {
		for _, l := range strings.Split(e.log.String(), "\n") {
			if strings.Contains(l, "msg=moderation") {
				line = l
			}
		}
		if line == "" && time.Now().After(deadline) {
			t.Fatal("the hub logged no moderation line")
		}
		if line == "" {
			<-time.After(2 * time.Millisecond)
		}
	}
	if !strings.Contains(line, "room_id=") {
		t.Fatalf("the hub line carries no room_id: %s", line)
	}
	if strings.Contains(e.log.String(), slug) {
		t.Fatalf("the slug of the room is in the log:\n%s", e.log.String())
	}
}

// R3: access_policy of room.created is one value of the enum of [04].
func TestAccessPolicyNameIsOneValueOfTheEnum(t *testing.T) {
	for _, tc := range []struct {
		modes []auth.AccessMode
		want  string
	}{
		{[]auth.AccessMode{auth.ModeOpen}, "open"},
		{[]auth.AccessMode{auth.ModePassword}, "password"},
		{[]auth.AccessMode{auth.ModePassword, auth.ModeJWT}, "password"},
		{[]auth.AccessMode{auth.ModeJWT, auth.ModeOIDC}, "jwt"},
		{[]auth.AccessMode{auth.ModeOIDC}, "oidc"},
		{[]auth.AccessMode{auth.ModeOpen, auth.ModeJWT}, "open"},
		{nil, ""},
	} {
		if got := accessPolicyName(auth.NewModeSet(tc.modes...)); got != tc.want {
			t.Errorf("%v -> %q, want %q", tc.modes, got, tc.want)
		}
	}
}

// R3/R4: RoomInfo resolves the policy of the room from the configuration (the room.created webhook). Mutation: the policy
// left out of RoomInfo.
func TestRoomInfoCarriesTheAccessPolicyOfTheRoom(t *testing.T) {
	pol, err := auth.NewAccessPolicy(config.AccessConfig{
		Default: config.AccessDefault{Mode: []string{"jwt", "oidc"}},
		Rules:   []config.AccessRule{{Match: "public-*", Mode: []string{"open"}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	s := &memberSource{policy: func() *auth.AccessPolicy { return pol }}
	for id, want := range map[string]string{"board": "jwt", "public-1": "open"} {
		d, ok := s.RoomInfo(room.RoomID(id))
		if !ok || d.AccessPolicy != want {
			t.Errorf("RoomInfo(%s) = %+v, want access_policy %q", id, d, want)
		}
	}
}

// R4: the budgets of the shutdown. The hubs and the handler get 6/10 of server.shutdown_timeout, the HTTP drain what is left of
// 9/10, and the flush of the hubs is shortened when the budget is short. Mutation: hubDrainBudget = total.
func TestShutdownBudgets(t *testing.T) {
	s := time.Second
	for _, tc := range []struct{ total, hubs time.Duration }{{10 * s, 6 * s}, {3 * s, 1800 * time.Millisecond}, {0, 0}} {
		if got := hubDrainBudget(tc.total); got != tc.hubs {
			t.Errorf("hubDrainBudget(%v) = %v, want %v", tc.total, got, tc.hubs)
		}
	}
	for _, tc := range []struct{ total, elapsed, want time.Duration }{{10 * s, 6 * s, 3 * s}, {10 * s, 0, 9 * s}, {10 * s, 12 * s, 0}} {
		if got := httpDrainLeft(tc.total, tc.elapsed); got != tc.want {
			t.Errorf("httpDrainLeft(%v, %v) = %v, want %v", tc.total, tc.elapsed, got, tc.want)
		}
	}
	// R6: the flush of [02] 4.8 is 1 s, shortened to what the hubs' budget leaves less the margin, never under the minimum
	for _, tc := range []struct{ total, want time.Duration }{
		{10 * s, s}, {config.ShutdownTimeoutFullFlush, s}, {1 * s, 100 * time.Millisecond}, {100 * time.Millisecond, shutdownMinFlush}, {0, shutdownMinFlush},
	} {
		if got := shutdownFlushFor(tc.total); got != tc.want {
			t.Errorf("shutdownFlushFor(%v) = %v, want %v", tc.total, got, tc.want)
		}
		if tc.total > 0 && shutdownFlushFor(tc.total) > hubDrainBudget(tc.total) {
			t.Errorf("the flush for %v is longer than the budget of the hubs", tc.total)
		}
	}
}

// R6: with a short server.shutdown_timeout the rooms still close their peers through the flush instead of being abandoned:
// the flush of the hub follows the budget (newRoomConfig). Mutation: ShutdownFlush left at its default.
func TestShutdownShortTimeoutFlushFitsTheBudget(t *testing.T) {
	cfg := config.Default()
	cfg.Server.ShutdownTimeout = config.Duration(time.Second)
	if got, budget := newRoomConfig(cfg).ShutdownFlush, hubDrainBudget(time.Second); got >= budget {
		t.Fatalf("ShutdownFlush %v does not fit the budget %v", got, budget)
	}
}

// R4: the HTTP drain is given what the hubs left of the 9/10 mark: the clock of the shutdown says 5 s have passed, so of a
// 10 s timeout the drain gets 4 s. Mutation: the drain budget without the elapsed time.
func TestShutdownHTTPDrainBudgetSubtractsTheElapsedTime(t *testing.T) {
	var calls atomic.Int32
	t0 := time.Unix(1_800_000_000, 0)
	now := func() time.Time {
		if calls.Add(1) == 1 {
			return t0 // the start of the shutdown
		}
		return t0.Add(5 * time.Second)
	}
	e := t26Start(t, hooks{Now: now}, t26Timeout("10s"))
	e.cancel()
	code := <-e.done
	e.done <- code
	if code != 0 {
		t.Fatalf("exit %d:\n%s", code, e.log.String())
	}
	if want := `msg="http drain" budget=4s`; !strings.Contains(e.log.String(), want) {
		t.Fatalf("no %q in the log:\n%s", want, e.log.String())
	}
}

// R4: the limits of the live configuration reach the payload validation of /ws: a translate.request over
// ai.capabilities.translate.max_chars is refused as an invalid payload, one within it passes the validation and goes on to the backend.
// Mutations: validateOptions returning the zero value, the router built without Validate.
func TestMainWiringWSValidateOptionsFollowTheConfiguration(t *testing.T) {
	srv := aitest.New(t)
	ai := strings.Replace(t12AI(srv.URL, false, ""), "      enabled: true\n      provider: fake\n", "      enabled: true\n      provider: fake\n      max_chars: 5\n", 1)
	e := t26Start(t, hooks{}, ai)
	a := e.connect("alice")
	a.mustJoin("alpha", e.joinPayload("Alice"))
	ask := func(text string) protocol.Envelope {
		id := a.send("translate.request", "alpha", "", map[string]string{"text": text, "targetLanguage": "it"})
		for {
			if env := a.next(); env.AckOf == id {
				return env
			}
		}
	}
	if env := ask("0123456789"); !strings.Contains(string(env.Payload), string(protocol.CodeProtocolInvalidPayload)) {
		t.Fatalf("a text over max_chars: %s", env.Payload)
	}
	if env := ask("abc"); strings.Contains(string(env.Payload), string(protocol.CodeProtocolInvalidPayload)) {
		t.Fatalf("a text within max_chars was refused by the validation: %s", env.Payload) // it reaches the backend (whatever the fake answers)
	}
	c := config.Default()
	c.AI.Capabilities.Translate.MaxChars, c.AI.Capabilities.Chat.MaxExcerptMessages = 5, 7
	if o := validateOptions(c); o.TranslateCharsMax != 5 || o.AIExcerptLinesMax != 7 || o.FileBytesMax != protocol.FileBytesMaxDefault {
		t.Fatalf("validateOptions = %+v", o)
	}
}

// R4: the shutdown closes the AI handlers before the HTTP drain: the upstream request of a translation in flight is abandoned
// while the shutdown window is held open after the signaling stopped. Mutation: stopRealtime without aiHandlers.Close().
func TestShutdownClosesTheAIHandlersBeforeTheHTTPDrain(t *testing.T) {
	srv := aitest.New(t)
	srv.Script(aitest.Chat, aitest.Hang())
	reached, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	e := t26Start(t, hooks{AfterRealtime: func() { close(reached); <-release }}, t12AI(srv.URL, false, ""), t26Timeout("60s"))
	t.Cleanup(func() { once.Do(func() { close(release) }) }) // before the cleanup that waits for the server
	a := e.connect("alice")
	a.mustJoin("alpha", e.joinPayload("Alice"))
	a.send("translate.request", "alpha", "", map[string]string{"text": "hello", "targetLanguage": "it"})
	for deadline := time.Now().Add(t26Wait); srv.InFlight() == 0; <-time.After(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("the translation never reached the provider")
		}
	}
	e.cancel()
	go func() { // answers the close handshake of the hub: a client that does not read holds the handler for its own 5 s
		for {
			if _, err := a.read(); err != nil {
				return
			}
		}
	}()
	e.advanceWithin(time.Second, 5*time.Second, reached) // the hub flush (1 s) runs on the fake clock; the 30 s ack timeout of the translation must not
	if !srv.WaitCancelled(1, t26Wait) {
		t.Fatal("the translation in flight was not abandoned by the shutdown of the signaling")
	}
	once.Do(func() { close(release) })
}
