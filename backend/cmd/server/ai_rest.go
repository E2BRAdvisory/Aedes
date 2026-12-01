package main

import (
	"log/slog"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/api"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// ai_rest.go mounts the REST endpoints of the AI gateway, /api/v1/ai/* (P3-T11), on the pieces of a.ai (ai.go) and
// the room session of the app. The gates, their order and the limits are api.RegisterAI's; what is wired here:
//
//   - the room session (a.roomSession): the Bearer apiToken of the peer, scope "ai", live membership;
//   - the services and the one rate limiter that the WebSocket path shares, and the BYOK front;
//   - the live membership, for the role and the names of the summary;
//   - the HTTP class of the read-only routes (providers, models): readLimit, a per-address class built from
//     ratelimit.http.api by newApp. The routes that cost an upstream call are limited by the AI limiter instead,
//     by capability, peer and room (ai.rate_limits, ai.capabilities.*.rate_*);
//   - the client address, from the real-IP middleware (a degraded address is not an address);
//   - the transcription without limiter (a.ai.transcribeREST): the handler spends the bucket before reading the audio;
//   - the body deadline of every route, set before any gate (the global one skips /api/v1/ai).
//
// a.ai and a.rooms must exist; it is called once, with the router.
func (a *app) registerAI(rt *api.Router, live *config.Live, logger *slog.Logger, readLimit api.Middleware, bodyDeadline time.Duration) {
	api.RegisterAI(rt, api.AIOptions{
		RoomSession: a.roomSession,
		Config:      func() *config.AIConfig { return &live.Config().AI },
		Gateway:     a.ai.gateway,
		Chat:        a.ai.chat,
		Translate:   a.ai.translate,
		Summarize:   a.ai.summarize,
		Transcribe:  a.ai.transcribeREST,
		BYOK:        a.ai.byok,
		Limiter:     a.ai.limiter,
		Metrics:     a.ai.metrics,
		Members:     memberLookup{m: a.rooms},
		RateLimit:   readLimit,
		ClientIP:    clientIP,
		Logger:      logger,
		// zero keeps the deadlines of the routes (15 s, 30 s, 60 s); tests shorten them through hooks.BodyReadTimeout
		BodyDeadline: bodyDeadline,
	})
}

// memberLookup adapts the manager to api.RoomMemberLookup: the immutable member snapshot the hub publishes after
// every membership or role change. It never enters a hub and hands out copies of values only.
type memberLookup struct{ m room.RoomManager }

var _ api.RoomMemberLookup = memberLookup{}

// LiveMember returns the member of the room with the name and role the hub has now.
func (l memberLookup) LiveMember(roomID, peerID string) (api.LiveMember, bool) {
	mi, ok := l.m.Member(room.RoomID(roomID), room.PeerID(peerID))
	if !ok {
		return api.LiveMember{}, false
	}
	return api.LiveMember{Session: string(mi.Session), Name: mi.Name, Role: mi.Role}, true
}
