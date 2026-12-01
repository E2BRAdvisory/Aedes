package main

import (
	"context"
	"fmt"
	"log/slog"
	"reflect"
	"sync"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/ai"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/signaling"
)

// ai.go wires the AI gateway into the process (P3-T12): the provider registry, the one rate limiter that every
// transport shares, the services of the in-room features (chat, translate, transcribe), the runner of the
// broadcast "@ai" that the hubs call (room.AIRunner), the backend of translate.request / transcribe.request
// (signaling.AIBackend) and the push of ai.policy after a reload.
//
// The REST endpoints of the gateway (POST /api/v1/ai/..., P3-T11) are mounted by registerAI (ai_rest.go) on the
// same pieces: a.ai holds the registry, the limiter, the BYOK front and the services. What is NOT here is the
// router of /ws (P2-T26), which registers the AI handlers with
//
//	signaling.RegisterAIHandlers(router, a.ai.backend, signaling.AIHandlerOptions{Context: rctx, Logger: logger})
//
// closing the returned value before it closes the HubDispatcher.

var _ signaling.AIBackend = (*ai.RoomBackend)(nil)

// providerProbeBudget bounds the start-up probe of one provider.
const providerProbeBudget = 10 * time.Second

// aiStack is what newApp builds of the AI gateway. It is never nil once newApp has returned, whether AI is enabled
// or not: a disabled gateway answers ai.disabled / translate.disabled and shows an empty policy.
type aiStack struct {
	registry   *ai.Registry
	limiter    *ai.RateLimiter
	gateway    *ai.Gateway
	chat       *ai.ChatService
	translate  *ai.TranslateService
	transcribe *ai.TranscribeService
	// transcribeREST is the transcription of the REST endpoint: the same gateway, but WITHOUT the limiter. The
	// handler spends the per-peer bucket itself before it reads the audio (so that a refusal costs no memory), and a
	// limited service would charge the request twice. transcribe, with the limiter, is the one of the WebSocket path;
	// the two share the slots of in-flight transcriptions (ai.WithTranscribeSlotsOf).
	transcribeREST *ai.TranscribeService
	// summarize is the meeting summary (REST only: the room runner does not run it yet).
	summarize *ai.SummarizeService
	// byok parses the BYOK headers of the REST routes and builds the client of a custom endpoint; the
	// services share it, so that a custom endpoint works on every capability.
	byok *ai.BYOK
	// runner is the room.AIRunner of the hubs; backend the signaling.AIBackend of the router.
	runner  *ai.RoomRunner
	backend *ai.RoomBackend
	// metrics receives the five metrics of a request ([03] 3.11, P3-T14) from the REST handlers, the runner and the
	// backend: the registry of the process (*observability.Metrics satisfies ai.Metrics as it is). Nil when the app
	// has none. The four counters around the requests (ai.EventMetrics) go to the registry, to BYOK and to the clients
	// they build.
	metrics ai.Metrics
}

// startAI builds the gateway. The registry follows the configuration (hot reload when ai.hot_reload is on); its
// closers run after the room manager is closed (the closers run in reverse order and startRooms comes later), so
// the hubs have cancelled their runs by the time the runner is closed.
func (a *app) startAI(rctx context.Context, live *config.Live, logger *slog.Logger) error {
	cfg := func() *config.AIConfig { return &live.Config().AI }
	// The counters around the requests (upstream failures, SSRF refusals, models cache lookups). An interface holding
	// a nil pointer is not nil: decide here.
	var events ai.EventMetrics
	if a.metrics != nil {
		events = a.metrics
	}
	reg := ai.NewRegistry(ai.WithLogger(logger), ai.WithRegistryMetrics(events))
	if err := reg.Watch(rctx, live); err != nil {
		reg.Close()
		return fmt.Errorf("ai: providers: %w", err)
	}
	s := &aiStack{registry: reg, gateway: ai.NewGateway(reg), limiter: ai.NewRateLimiter(ai.RateSettingsFromConfig(cfg()))}
	var filtered []ai.TranscribeOption
	if a.metrics != nil { // an interface holding a nil pointer is not nil: decide here
		s.metrics = a.metrics
		a.metrics.SetProviders(providerIDs(&live.Config().AI))
		a.metrics.ObserveAIRateStats(func() (buckets, budgets, streams int) {
			st := s.limiter.Stats()
			return st.Buckets, st.Budgets, st.Streams
		})
		filtered = append(filtered, ai.WithFilteredHook(a.metrics.AIFilteredHook()))
	}
	// The configuration is read at every request (a reload applies at once); the clients of a custom endpoint
	// are built per request and the transport only keeps idle connections, closed by the closer below.
	s.byok = ai.NewBYOK(func() config.BYOKConfig { return live.Config().AI.BYOK }, ai.WithBYOKLogger(logger), ai.WithBYOKMetrics(events))
	var err error
	if s.chat, err = ai.NewChatService(ai.ChatServiceConfig{Registry: reg, Limiter: s.limiter, BYOK: s.byok, Config: cfg, Logger: logger}); err != nil {
		reg.Close()
		return fmt.Errorf("ai: chat: %w", err)
	}
	if s.translate, err = ai.NewTranslateService(ai.TranslateServiceConfig{Registry: reg, Limiter: s.limiter, BYOK: s.byok, Config: cfg, Logger: logger}); err != nil {
		reg.Close()
		return fmt.Errorf("ai: translate: %w", err)
	}
	if s.summarize, err = ai.NewSummarizeService(ai.SummarizeServiceConfig{Registry: reg, Limiter: s.limiter, BYOK: s.byok, Config: cfg, Logger: logger}); err != nil {
		reg.Close()
		return fmt.Errorf("ai: summarize: %w", err)
	}
	s.transcribe = ai.NewTranscribeService(s.gateway, func() config.TranscribeCapability { return live.Config().AI.Capabilities.Transcribe },
		append([]ai.TranscribeOption{ai.WithTranscribeLimiter(s.limiter)}, filtered...)...)
	// the slots are shared: the two paths together never exceed the one cap of transcriptions towards the upstream
	s.transcribeREST = ai.NewTranscribeService(s.gateway, func() config.TranscribeCapability { return live.Config().AI.Capabilities.Transcribe },
		append([]ai.TranscribeOption{ai.WithTranscribeSlotsOf(s.transcribe)}, filtered...)...)
	if s.runner, err = ai.NewRoomRunner(ai.RoomRunnerConfig{Chat: s.chat, Config: cfg, Logger: logger, Metrics: s.metrics}); err != nil {
		reg.Close()
		return fmt.Errorf("ai: room runner: %w", err)
	}
	s.backend = ai.NewRoomBackend(s.translate, s.transcribe, ai.WithBackendMetrics(s.metrics, logger))
	a.ai = s
	a.closers = append(a.closers, s.runner.Close, reg.Close, s.byok.Close)
	a.probeProviders(rctx, logger)
	return nil
}

// probeProviders asks every provider that can list models whether it answers, once, in the background, and logs a
// WARN for each one that does not (a compose profile that is off, a wrong address): the provider stays listed and a
// request to it fails by itself, but the operator hears about it at start-up. Nothing is contacted when AI is
// disabled, and the probes never delay the start; the closer cancels them and waits for them.
func (a *app) probeProviders(rctx context.Context, logger *slog.Logger) {
	if !a.ai.registry.Enabled() {
		return
	}
	pctx, stop := context.WithCancel(rctx)
	var wg sync.WaitGroup
	for _, info := range a.ai.registry.Public() {
		if !hasCapability(info.Capabilities, ai.CapModels) {
			continue
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			ctx, cancel := context.WithTimeout(pctx, providerProbeBudget)
			defer cancel()
			if err := a.ai.registry.Probe(ctx, info.ID); err != nil && pctx.Err() == nil {
				logger.Warn("AI provider does not answer: it stays listed and requests to it will fail",
					slog.String("provider", info.ID), slog.String("code", string(ai.MapError(err).Code)))
			}
		}()
	}
	a.closers = append(a.closers, func() { stop(); wg.Wait() }) // a probe in flight does not hold the shutdown
}

func hasCapability(caps []ai.Capability, c ai.Capability) bool {
	for _, x := range caps {
		if x == c {
			return true
		}
	}
	return false
}

// watchAI follows the reloads of the configuration: the limiter takes the new limits and, when the policy that the
// rooms show has changed, every room is told to push the new ai.policy to its members (a room whose queue is full
// keeps the old one until its next join, and the number of those is logged). It runs for the life of rctx; the closer waits for it. a.rooms must exist.
func (a *app) watchAI(rctx context.Context, live *config.Live, logger *slog.Logger) {
	ch, unsub := live.Subscribe()
	last := a.ai.runner.Policy() // what the rooms show now: a reload that does not change it pushes nothing
	ctx, cancel := context.WithCancel(rctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		defer unsub()
		for {
			select {
			case <-ctx.Done():
				return
			case snap, ok := <-ch:
				if !ok {
					return
				}
				// A subscriber that falls behind sees only the latest snapshot, so AIChanged cannot be trusted
				// here: the steps are cheap and idempotent.
				a.ai.limiter.Reconfigure(ai.RateSettingsFromConfig(&snap.Config.AI))
				if a.metrics != nil { // the provider label admits only the configured ids, whatever a reload brings
					a.metrics.SetProviders(providerIDs(&snap.Config.AI))
				}
				cur := a.ai.runner.Policy()
				if reflect.DeepEqual(cur, last) {
					continue
				}
				last = cur
				if n := room.PushAIPolicy(a.rooms); n > 0 {
					logger.Warn("ai.policy not pushed to some rooms: their queue is full", slog.Int("rooms", n))
				}
			}
		}
	}()
	a.closers = append(a.closers, func() { cancel(); <-done })
}

// providerIDs lists the configured provider ids: the only values of the `provider` label of the AI metrics (besides
// "byok" and "other"), so a client can never make a series of its own.
func providerIDs(cfg *config.AIConfig) []string {
	ids := make([]string, 0, len(cfg.Providers))
	for i := range cfg.Providers {
		ids = append(ids, cfg.Providers[i].ID)
	}
	return ids
}
