package main

import (
	"context"
	"fmt"
	"log/slog"
	"net/netip"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/ai"
	"github.com/E2BRAdvisory/aedes/backend/internal/api"
	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/signaling"
	"github.com/E2BRAdvisory/aedes/backend/internal/turn"
)

// ws.go mounts the WebSocket signaling (P2-T26): GET /ws with its connect-ticket handshake, the message router,
// the dispatcher that turns the messages into hub commands, and the off-hub AI handlers.
//
// The pieces and who owns whom (the shutdown order of shutdown.go follows it):
//
//	handler     the upgrade handler and the owner of every connection goroutine (Options.Rooms = the dispatcher)
//	router      stages 3-10 of the validation pipeline of 02 2.8; its stage 10 is the dispatcher
//	dispatcher  room.join/room.leave and every member message -> room commands over a.rooms; also the RoomPort the
//	            handler tells about the life of a session (ConnectionLost / ConnectionResumed / SessionEnded)
//	aiHandlers  the workers of translate.request / transcribe.request, bound to the process, not to a connection
type wsStack struct {
	handler    *signaling.Handler
	dispatcher *signaling.HubDispatcher
	router     *signaling.MessageRouter
	aiHandlers *signaling.AIHandlers
}

// mountWS builds the stack and registers GET /ws on the public group of the router (the rate class `ws_upgrade` and the
// draining check are the handler's own). It needs a.rooms, a.ai, a.ice and a.access.
func (a *app) mountWS(rctx context.Context, live *config.Live, logger *slog.Logger, rt *api.Router, tickets *signaling.TicketRegistry, upgradeLimit api.Middleware) error {
	cfg := live.Config()
	disp, err := signaling.NewHubDispatcher(rctx, signaling.HubDispatcherOptions{
		Rooms:  a.rooms,
		Policy: func() *auth.AccessPolicy { return a.access }, // access.* is read at start-up (not hot-reloadable)
		Limits: func() room.RoomLimits { return roomLimits(live.Config()) },
		Clock:  a.clock, Logger: logger,
	})
	if err != nil {
		return fmt.Errorf("signaling: dispatcher: %w", err)
	}
	router, err := signaling.NewMessageRouter(signaling.MessageRouterOptions{
		Dispatcher: disp, Clock: a.clock, Logger: logger,
		Validate: func() protocol.ValidateOptions { return validateOptions(live.Config()) },
		ICE:      signalingICE{a.ice},
	})
	if err != nil {
		disp.Close()
		return fmt.Errorf("signaling: router: %w", err)
	}
	aiHandlers, err := signaling.RegisterAIHandlers(router, a.ai.backend, signaling.AIHandlerOptions{Context: rctx, Logger: logger})
	if err != nil {
		disp.Close()
		return fmt.Errorf("signaling: ai handlers: %w", err)
	}
	opts := signaling.Options{
		Signaling: cfg.Signaling, PublicURL: cfg.Server.PublicURL, EmbedOrigins: cfg.HTTP.Embed.Origins,
		Tickets: tickets, Welcome: &welcomeSource{live: live, ice: a.ice, policy: a.ai.runner.Policy},
		Rooms: disp, Router: router,
		ClientIP: clientIP, Draining: a.draining.Load, RateLimit: upgradeLimit,
		WSLimits: cfg.RateLimit.WS,
		Clock:    a.clock, Logger: logger,
		OnTicketAccepted: func(ip netip.Addr) { //nolint:contextcheck // the lookup runs under the resolver's own lifetime, not a request's
			if a.geo != nil {
				a.geo.Prefetch(ip) // warms the cache for the peer_geo of the join webhook; never blocks
			}
		},
	}
	h, err := signaling.NewHandler(rctx, opts)
	if err != nil {
		aiHandlers.Close()
		disp.Close()
		return fmt.Errorf("signaling: handler: %w", err)
	}
	rt.Public.Handle(signaling.Path, h)
	a.ws = &wsStack{handler: h, dispatcher: disp, router: router, aiHandlers: aiHandlers}
	return nil
}

// validateOptions are the limits of the live configuration for payload validation (02 2.8 stage 7). features.fileTransfer.maxBytes
// has no configuration key: the file-size limit is the default of the specification (protocol.FileBytesMaxDefault).
func validateOptions(cfg *config.Config) protocol.ValidateOptions {
	return protocol.ValidateOptions{
		FileBytesMax:      protocol.FileBytesMaxDefault,
		AIExcerptLinesMax: cfg.AI.Capabilities.Chat.MaxExcerptMessages,
		TranslateCharsMax: cfg.AI.Capabilities.Translate.MaxChars,
	}
}

// signalingICE adapts *turn.Issuer to signaling.ICEIssuer (session.ice_refresh) and to the ICE method of
// signaling.WelcomeSource: the whole ICEConfig of the peer, fresh ephemeral credentials included.
type signalingICE struct{ i *turn.Issuer }

// ICE implements signaling.ICEIssuer.
func (s signalingICE) ICE(peerID string, now time.Time) protocol.ICEConfig {
	cfg, _ := s.i.Config(peerID, now, 0)
	return cfg
}

// welcomeSource implements signaling.WelcomeSource: what session.welcome announces, from the live configuration
// (every method is pure CPU and reads one snapshot).
type welcomeSource struct {
	live   *config.Live
	ice    *turn.Issuer
	policy func() protocol.AIPolicy
}

var _ signaling.WelcomeSource = (*welcomeSource)(nil)

// ICE implements signaling.WelcomeSource.
func (w *welcomeSource) ICE(peerID string, now time.Time) protocol.ICEConfig {
	return signalingICE{w.ice}.ICE(peerID, now)
}

// Limits implements signaling.WelcomeSource: the defaults of 02 4.2 with the caps the hubs apply from room.max_participants, room.polls.*, room.whiteboard.max_object_bytes and room.breakout.max_rooms.
func (w *welcomeSource) Limits() protocol.Limits {
	cfg := w.live.Config()
	l := protocol.DefaultLimits()
	l.MaxParticipants = cfg.Room.MaxParticipants
	// the quotas the hubs apply (0 or above the protocol: the protocol maximum, which DefaultLimits already holds)
	if n := cfg.Room.Polls.Max; n > 0 && n < l.PollMaxPerRoom {
		l.PollMaxPerRoom = n
	}
	if n := cfg.Room.Polls.OptionsMax; n > 0 && n < l.PollMaxOptions {
		l.PollMaxOptions = n
	}
	if n := cfg.Room.Whiteboard.MaxObjectBytes; n > 0 && n < l.MaxWbObjectBytes {
		l.MaxWbObjectBytes = n
	}
	if n := cfg.Room.Breakout.MaxRooms; n > 0 && n < l.BreakoutMaxRooms { // what the hubs apply (room.breakout.max_rooms)
		l.BreakoutMaxRooms = n
	}
	return l
}

// Features implements signaling.WelcomeSource: the feature flags of the server ([02] 4.2). The room tools that need
// no third party (lobby, polls, whiteboard, annotations, editor, files, player, recording, geo) are on whenever their
// quota is; the AI-backed ones follow the gateway policy; the GIF search needs its key.
func (w *welcomeSource) Features() protocol.Features {
	cfg := w.live.Config()
	pol := w.policy()
	aic := cfg.AI
	f := protocol.Features{
		Lobby: true, Breakout: cfg.Room.Breakout.Enabled, Polls: true,
		Whiteboard: true, Annotate: true, Editor: true,
		FileTransfer: protocol.FileFeature{Enabled: true, MaxBytes: protocol.FileBytesMaxDefault},
		Captions: protocol.CaptionFeature{
			WebSpeech: true,
			Whisper:   protocol.WhisperFeature{Enabled: pol.Enabled && aic.Capabilities.Transcribe.Enabled, SegmentSeconds: aic.Capabilities.Transcribe.SegmentSeconds},
		},
		Translation: protocol.TranslationFeature{
			Enabled:   pol.Enabled && aic.Capabilities.Translate.Enabled,
			MaxChars:  translateMaxChars(cfg),
			Languages: translationLanguages(aic.Capabilities.Translate.Languages),
		},
		AI:            protocol.AIFeature{Enabled: pol.Enabled, Broadcast: pol.BroadcastAllowed, BYOK: pol.BYOKAllowed},
		GifSearch:     cfg.GIF.Enabled && cfg.GIF.KlipyKey.IsSet(),
		Geo:           true,
		Player:        true,
		Recording:     true,
		Ban:           cfg.Room.BanEnabled,
		E2EERelay:     true,
		Survey:        linkFeature(cfg.Survey),
		Redirect:      linkFeature(cfg.Redirect),
		HostProtected: cfg.Access.HostProtected,
		UserAuth:      cfg.Access.UserAuth,
	}
	return f
}

func translateMaxChars(cfg *config.Config) int {
	if n := cfg.AI.Capabilities.Translate.MaxChars; n > 0 {
		return n
	}
	return protocol.TranslateCharsMaxDefault
}

// translationLanguages is the catalogue the server offers, as the wire type (never nil).
func translationLanguages(restrict []string) []protocol.TranslationLang {
	all := ai.TranslateLanguages(restrict)
	out := make([]protocol.TranslationLang, len(all))
	for i, l := range all {
		out[i] = protocol.TranslationLang{Code: l.Code, Name: l.Name}
	}
	return out
}

func linkFeature(l config.LinkConfig) protocol.LinkFeature {
	if !l.Enabled || l.URL == "" {
		return protocol.LinkFeature{}
	}
	return protocol.LinkFeature{Active: true, URL: l.URL}
}
