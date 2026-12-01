package main

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/signaling"
	"github.com/E2BRAdvisory/aedes/backend/internal/turn"
)

// P2-T26, giro 2 della review: the wiring points that the mutations of the first round left alive.

// session.ice_refresh is answered by the router with the credentials of the peer that asks (MessageRouterOptions.ICE).
// Mutation: ICE left out of NewMessageRouter in mountWS (the message gets no answer from the router).
func TestMainWiringWSIceRefreshCarriesTheCredentialsOfThePeer(t *testing.T) {
	e := t26Start(t, hooks{})
	a := e.connect("alice")
	a.mustJoin("alpha", e.joinPayload("Alice"))
	id := a.send("session.ice_refresh", "", "", map[string]any{})
	for {
		env := a.next()
		if env.AckOf != id {
			continue
		}
		var ack struct {
			OK     bool               `json:"ok"`
			Result protocol.ICEConfig `json:"result"`
		}
		a.decode(env, &ack)
		cfg := ack.Result
		if !ack.OK || len(cfg.Servers) != 1 || !strings.HasSuffix(cfg.Servers[0].Username, ":"+a.peerID()) || cfg.ExpiresAt == 0 {
			t.Fatalf("session.ice_refresh answered %s %s", env.Type, env.Payload)
		}
		return
	}
}

// The limits that session.welcome announces are the ones the hubs apply: room.polls.* and room.whiteboard.max_object_bytes
// lower the protocol quotas, a larger value does not raise them. Mutations: either branch of Limits left out.
func TestWelcomeLimitsFollowTheQuotaKeys(t *testing.T) {
	limits := func(body string) protocol.Limits {
		p := filepath.Join(t.TempDir(), "c.yaml")
		if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		live, _, err := config.NewLive(p, []string{"AEDES_AUTH_SECRET=" + randomSecret(t)}, config.Flags{})
		if err != nil {
			t.Fatal(err)
		}
		w := &welcomeSource{live: live, ice: turn.NewIssuer(func() config.TURNConfig { return config.TURNConfig{} }), policy: func() protocol.AIPolicy { return protocol.AIPolicy{} }}
		return w.Limits()
	}
	def := protocol.DefaultLimits()
	l := limits("room:\n  polls: {max: 3, options_max: 4}\n  whiteboard: {max_object_bytes: 2048}\n")
	if l.PollMaxPerRoom != 3 || l.PollMaxOptions != 4 || l.MaxWbObjectBytes != 2048 {
		t.Fatalf("limits under the quotas: %+v", l)
	}
	l = limits("room:\n  polls: {max: 1000}\n  whiteboard: {max_object_bytes: 1073741824, max_bytes: 2147483647}\n")
	if l.PollMaxPerRoom != def.PollMaxPerRoom || l.PollMaxOptions != def.PollMaxOptions || l.MaxWbObjectBytes != def.MaxWbObjectBytes {
		t.Fatalf("limits above the quotas must stay at the protocol maximum: %+v, want %+v", l, def)
	}
}

// The room share of server.shutdown_timeout is 6/10: a hub that never finishes (its flush waits on the fake clock, which
// nobody advances) is abandoned and logged by then and the HTTP drain still gets what is left of the 9/10 mark. Mutation:
// stopRealtime called with the whole timeout (the drain gets nothing, the hard exit comes first).
func TestShutdownAbandonsAHubThatNeverFinishesInsideItsShare(t *testing.T) {
	e := t26Start(t, hooks{}) // shutdown_timeout 3 s: the rooms get 1.8 s
	a := e.connect("alice")
	a.mustJoin("alpha", e.joinPayload("Alice"))
	e.cancel()
	code := <-e.done
	e.done <- code
	logs := e.log.String()
	if !strings.Contains(logs, "hub abandoned") {
		t.Fatalf("the hub that never finished was not reported:\n%s", logs)
	}
	m := regexp.MustCompile(`msg="http drain" budget=(\S+)`).FindStringSubmatch(logs)
	if m == nil {
		t.Fatalf("no http drain line:\n%s", logs)
	}
	d, err := time.ParseDuration(m[1])
	if err != nil || d < 300*time.Millisecond || d > 1200*time.Millisecond {
		t.Fatalf("the HTTP drain budget is %q, want what is left of 9/10 of 3 s after the 1.8 s of the rooms", m[1])
	}
	if strings.Contains(logs, "shutdown deadline reached") {
		t.Fatalf("the hard exit came before the sequence ended:\n%s", logs)
	}
}

// stopRealtime leaves nothing running: the manager refuses new rooms, the dispatcher refuses every message and the
// handler no longer takes sessions. Mutation: dispatcher.Close() (or the handler shutdown) left out of stopRealtime.
func TestStopRealtimeStopsTheManagerTheHandlerAndTheDispatcher(t *testing.T) {
	e := t26Start(t, hooks{})
	e.app.stopRealtime(context.Background(), 2*time.Second, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if _, _, err := e.rooms.GetOrCreate(context.Background(), "late", true, room.CreateOptions{}); !errors.Is(err, room.ErrServerDraining) {
		t.Fatalf("GetOrCreate after the shutdown: %v", err)
	}
	in := signaling.Inbound{Env: protocol.Envelope{Type: "room.leave"}}
	if err := e.app.ws.dispatcher.Dispatch(context.Background(), in, nil); !errors.Is(err, room.ErrServerDraining) {
		t.Fatalf("Dispatch after the shutdown: %v", err)
	}
	if _, ref, err := e.dialRaw(e.ticket()); err == nil || ref == nil || ref.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("an upgrade after the shutdown of the handler: %+v, %v", ref, err)
	}
}
