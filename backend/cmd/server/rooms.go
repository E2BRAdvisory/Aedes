package main

import (
	"context"
	"log/slog"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/api"
	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/turn"
)

// rooms.go wires the room package into the process: the RoomManager, built once in newApp (P2-T27), the mapping of
// the configuration onto it (newRoomConfig) and of its collaborators (newRoomDeps, P2-T26), and the adapter that
// exposes it to the REST handlers as an api.RoomDirectory. The WebSocket side is ws.go, the shutdown order
// shutdown.go.

// roomsCloseBudget bounds the closer that stops the manager when nothing stopped it before (a start-up failure,
// a test). The graceful shutdown, with its own budget and before the HTTP drain, is stopRealtime (shutdown.go);
// the manager's Shutdown is idempotent, so that this closer is then a no-op.
const roomsCloseBudget = 3 * time.Second

// roomPasswordCost is the bcrypt cost of the room lock ([02] 5.3.4: cost 10, in a worker pool of its own so that a
// burst of host logins cannot starve the joins and the other way round).
const roomPasswordCost = 10

// newRoomDeps is the one place where room.Deps is assembled. Every task that gives the hubs a
// new collaborator adds its field here. A collaborator that is not built stays a nil interface (never a typed nil):
// the room then refuses what needs it (fail closed), which is what the tests of this file pin.
//
//   - Turn: the adapter over *turn.Issuer (roomICE): room.joined.ice carries the servers and the transport
//     policy (turn.force_relay) with credentials of the peer id.
//   - Passwords, Attempts: the bcrypt pool of the room lock and the limiter of password guesses (keyed
//     by address and room): without them a locked room refuses every join and a room cannot be locked.
//   - AI, AIPolicy: the AIRunner adapter over internal/ai and the policy it derives from the live configuration
//     (P3-T12, ai.go: a.ai is built before the manager).
func newRoomDeps(a *app, logger *slog.Logger, tokens room.TokenService) room.Deps {
	d := room.Deps{
		Clock:   a.clock,          // nil: the real clock
		Sink:    a.events,         // the fan-out: webhook, notify (and metrics) consume the real events
		Metrics: a.metrics.Room(), // aedes_hub_panics_total, aedes_event_sink_dropped_total{sink="room"}, ...
		Logger:  logger,
		Tokens:  tokens, // the apiToken of every room.joined
	}
	if a.ai != nil { // a nil *RoomRunner inside the interface would not be nil
		d.AI, d.AIPolicy = a.ai.runner, a.ai.runner.Policy
	}
	if a.ice != nil {
		d.Turn = roomICE{a.ice}
	}
	if a.roomPool != nil {
		d.Passwords = a.roomPool
	}
	if a.roomAttempts != nil {
		d.Attempts = a.roomAttempts
	}
	return d
}

// roomICE adapts *turn.Issuer to room.TurnIssuer and room.ICEIssuer: turn.Issuer takes a plain string peer id (depguard
// keeps turn from importing room), and the whole ICEConfig, transport policy included, reaches room.joined through
// ICE (room.ICEIssuer), so that turn.force_relay is honoured.
type roomICE struct{ i *turn.Issuer }

var (
	_ room.TurnIssuer = roomICE{}
	_ room.ICEIssuer  = roomICE{}
)

// Issue implements room.TurnIssuer.
func (r roomICE) Issue(peer room.PeerID, now time.Time) ([]protocol.ICEServer, time.Time) {
	return r.i.Issue(string(peer), now)
}

// ICE implements room.ICEIssuer.
func (r roomICE) ICE(peer room.PeerID, now time.Time) protocol.ICEConfig {
	cfg, _ := r.i.Config(string(peer), now, 0)
	return cfg
}

// newRoomConfig maps room.* of the configuration onto room.Config (read once at start: the room keys are not
// hot-reloadable). Every field of room.Config and every key of config.RoomConfig is accounted for:
//
//	room.Config                       <- config key
//	MaxActiveRooms                    <- room.max_active_rooms
//	IdleTTL, ReaperInterval           <- room.idle_ttl, room.reaper_interval
//	HubQueue                          <- room.hub_queue
//	AllowDuplicateNames               <- !room.unique_names
//	HideClientInfo                    <- !room.expose_client_info
//	NoFirstJoinerPresenter            <- !room.first_joiner_presenter
//	LobbyDefault                      <- room.lobby_default
//	NoHostReelection                  <- !room.host_reelection
//	BansMax, NoBan                    <- room.bans_max, !room.ban_enabled
//	AnnotationShapesMax/TextsMax      <- room.annotations.max_shapes / max_texts
//	TimeLimit, MaxDuration            <- room.time_limit, room.max_duration
//	SingleSessionPerIdentity          <- room.single_session_per_identity
//	PollsMax, PollOptionsMax          <- room.polls.max, room.polls.options_max (0: the protocol quota; larger: brought back to it)
//	WbObjectsMax, WbObjectBytesMax,   <- room.whiteboard.max_objects, max_object_bytes, max_bytes (same rule)
//	WbRoomBytesMax
//	ShutdownFlush                     <- 1 s of [02] 4.8, shortened when server.shutdown_timeout leaves the hubs less (shutdownFlushFor)
//	BreakoutDisabled, BreakoutMaxRooms, <- !room.breakout.enabled, room.breakout.max_rooms, room.breakout.max_minutes
//	BreakoutMaxMinutes                   (brought back to the protocol maximum of 20 rooms and 240 min when larger)
//	(RoomLimits.MaxParticipants       <- room.max_participants, through the dispatcher: roomLimits)
//
// No key: EventQueue, PanicLimit, PanicWindow, SnapshotTimeout, LobbyMaxWait and CaptionLanguages keep the defaults
// of the specification. No field reads: room.ban_by_ip and room.noise_suppression_default (config warns when they are
// set, validator.unsupported).
func newRoomConfig(cfg *config.Config) room.Config {
	r := &cfg.Room
	c := room.DefaultConfig()
	c.MaxActiveRooms = r.MaxActiveRooms
	c.IdleTTL, c.ReaperInterval = r.IdleTTL.Std(), r.ReaperInterval.Std()
	c.HubQueue = r.HubQueue
	c.AllowDuplicateNames = !r.UniqueNames
	c.HideClientInfo = !r.ExposeClientInfo
	c.NoFirstJoinerPresenter = !r.FirstJoinerPresenter
	c.LobbyDefault = r.LobbyDefault
	c.NoHostReelection = !r.HostReelection
	c.BansMax, c.NoBan = r.BansMax, !r.BanEnabled
	c.AnnotationShapesMax, c.AnnotationTextsMax = r.Annotations.MaxShapes, r.Annotations.MaxTexts
	c.TimeLimit, c.MaxDuration = r.TimeLimit.Std(), r.MaxDuration.Std()
	c.SingleSessionPerIdentity = r.SingleSessionPerIdentity
	c.BreakoutDisabled, c.BreakoutMaxRooms, c.BreakoutMaxMinutes = !r.Breakout.Enabled, r.Breakout.MaxRooms, r.Breakout.MaxMinutes
	c.PollsMax, c.PollOptionsMax = r.Polls.Max, r.Polls.OptionsMax
	c.WbObjectsMax, c.WbObjectBytesMax, c.WbRoomBytesMax = r.Whiteboard.MaxObjects, r.Whiteboard.MaxObjectBytes, r.Whiteboard.MaxBytes
	c.ShutdownFlush = shutdownFlushFor(cfg.Server.ShutdownTimeout.Std())
	return c
}

// roomLimits is the cap of a room created now (room.max_participants; <= config.MaxParticipantsCeiling, which the
// worst-case room.joined budget of the room package is sized for).
func roomLimits(cfg *config.Config) room.RoomLimits {
	return room.RoomLimits{MaxParticipants: cfg.Room.MaxParticipants}
}

// startRooms builds the RoomManager under rctx and registers its closer.
func (a *app) startRooms(rctx context.Context, logger *slog.Logger, cfg *config.Config, tokens room.TokenService) {
	a.rooms = room.NewManager(rctx, newRoomDeps(a, logger, tokens), newRoomConfig(cfg))
	a.closers = append(a.closers, func() {
		if a.realtimeStarted.Load() {
			return // stopRealtime shuts the manager down: waiting for it here would hold a forced exit
		}
		ctx, cancel := context.WithTimeout(context.WithoutCancel(rctx), roomsCloseBudget)
		defer cancel()
		if err := a.rooms.Shutdown(ctx, shutdownMessage); err != nil {
			logger.Warn("room manager did not stop within its budget", slog.String("error", err.Error()))
		}
	})
	// The consumers of the room events read the profile of a joining peer from the event itself (facts.go).
	src := &memberSource{held: a.facts, members: a.rooms.Member, policy: func() *auth.AccessPolicy { return a.access }}
	a.attachPeers(src, src)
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
