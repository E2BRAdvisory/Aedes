package main

import (
	"context"
	"log/slog"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/api"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// rooms.go wires the room package into the process (P2-T27): the RoomManager, built once in
// newApp, and the adapter that exposes it to the REST handlers as an api.RoomDirectory.
// The WebSocket side (/ws, the dispatcher, the shutdown order) belongs to P2-T26.

// roomsCloseBudget bounds the closer that stops the manager when nothing stopped it before
// (a start-up failure, a test). The graceful shutdown of the hubs, with its own budget and
// before the HTTP drain, is P2-T26's; the manager's Shutdown is idempotent, so that this
// closer is then a no-op.
const roomsCloseBudget = 3 * time.Second

// newRoomDeps is the one place where room.Deps is assembled. Every task that gives the hubs a
// new collaborator adds its field here:
//
//   - Turn: P2-T26 (the ICEIssuer adapter over *turn.Issuer: turn.Issuer.Issue takes a plain
//     string peer id, so it does not satisfy room.TurnIssuer as it is). Until then room.joined
//     carries an empty ICE server list; the REST credentials (GET /api/v1/turn/credentials)
//     are not affected.
//   - AI, AIPolicy: the AIRunner adapter over internal/ai and the policy it derives from the live configuration
//     (P3-T12, ai.go: a.ai is built before the manager).
func newRoomDeps(a *app, logger *slog.Logger, tokens room.TokenService) room.Deps {
	d := room.Deps{
		Sink:    a.events,         // the fan-out: webhook, notify (and metrics) consume the real events
		Metrics: a.metrics.Room(), // aedes_hub_panics_total, aedes_event_sink_dropped_total{sink="room"}, ...
		Logger:  logger,
		Tokens:  tokens, // the apiToken of every room.joined
	}
	if a.ai != nil { // a nil *RoomRunner inside the interface would not be nil
		d.AI, d.AIPolicy = a.ai.runner, a.ai.runner.Policy
	}
	return d
}

// newRoomConfig is the room.Config of the process. It is room.DefaultConfig for now: the
// mapping of config.RoomConfig (idle_ttl, reaper_interval, max_active_rooms, hub_queue and
// the flags AllowDuplicateNames, HideClientInfo, NoFirstJoinerPresenter, LobbyDefault) is
// P2-T26's. The zero value of each flag is the default of the specification.
func newRoomConfig() room.Config { return room.DefaultConfig() }

// startRooms builds the RoomManager under rctx and registers its closer.
func (a *app) startRooms(rctx context.Context, logger *slog.Logger, tokens room.TokenService) {
	a.rooms = room.NewManager(rctx, newRoomDeps(a, logger, tokens), newRoomConfig())
	a.closers = append(a.closers, func() {
		ctx, cancel := context.WithTimeout(context.WithoutCancel(rctx), roomsCloseBudget)
		defer cancel()
		if err := a.rooms.Shutdown(ctx, "The server is shutting down."); err != nil {
			logger.Warn("room manager did not stop within its budget", slog.String("error", err.Error()))
		}
	})
}

// roomDirectory adapts the manager to api.RoomDirectory. It hands out copies only (the
// summaries of room.RoomManager.Snapshot are values, the membership answers are booleans)
// and never submits a command from IsActive/IsMember: both read the hub's atomic member
// snapshot, so a busy hub cannot slow a REST call down.
type roomDirectory struct{ m room.RoomManager }

var _ api.RoomDirectory = roomDirectory{}

// Snapshot lists every hub. The manager asks all of them at once and waits at most
// room.Config.SnapshotTimeout (250 ms) for the answers, bounded also by ctx: a hub that does
// not answer in time (or whose queue is full) is listed with Busy set instead of blocking.
//
// A busy entry carries no counters from the hub (it did not answer), but the member count is
// public state of the same lock-free snapshot IsActive reads, so it is filled in from there:
// otherwise the totals would undercount exactly the busiest rooms.
func (d roomDirectory) Snapshot(ctx context.Context) ([]room.RoomSummary, error) {
	out, err := d.m.Snapshot(ctx)
	for i := range out { // the manager returns a fresh slice of values: ours to edit
		if out[i].Busy {
			out[i].Members = d.m.MemberCount(out[i].ID)
		}
	}
	return out, err
}

// IsActive reports whether the room exists and has at least one member (a session in resume
// grace is a member). A cancelled ctx is "no".
func (d roomDirectory) IsActive(ctx context.Context, id string) bool {
	return ctx.Err() == nil && d.m.MemberCount(room.RoomID(id)) > 0
}

// IsMember reports whether sessionID is a current member of roomID.
func (d roomDirectory) IsMember(roomID, sessionID string) bool {
	return d.m.IsMember(room.RoomID(roomID), room.SessionID(sessionID))
}
