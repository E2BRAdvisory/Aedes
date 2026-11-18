// Package observability owns the Prometheus registry of the process. It is the ONLY
// package allowed to import github.com/prometheus/* (depguard): domain packages emit
// through their own ports (room.Metrics, hooks of the rate limiter and of ai) and
// cmd/server connects them to the adapters defined here.
//
// Cardinality rules, enforced by construction and by TestMetricsLabelsAllowed:
// no label ever carries a room id, peer id, IP address, user name, raw URL path, API key
// name or model name. Values are either members of a closed set (outcomes, scopes,
// capabilities, the configured providers) or pass through a bounded guard that maps
// anything unexpected, or beyond a fixed number of distinct values, to "other".
//
// Wiring (P1-T21), with m := observability.New():
//
//	room manager:        room.Options{Metrics: m.Room()}
//	HTTP rate limiter:   middleware.NewRateLimiter(middleware.WithRateRejectHook(m.RateRejectHook("http")))
//	transcription:       ai.WithFilteredHook(m.AIFilteredHook())
//	AI rate table sizes: m.ObserveAIRateStats(func() (b, u, s int) { st := rl.Stats(); return st.Buckets, st.Budgets, st.Streams })
//	providers:           m.SetProviders(ids) at start and on every reload
//	HTTP:                m.HTTPMiddleware() right inside RequestID (outside the router)
//	/metrics:            api.RegisterMetrics(rt, m.Handler(cfg.Token)) when enabled and Listen == "",
//	                     or go m.Serve(ctx, cfg.Listen, cfg.Token, logger, ipAllow) on a separate listener
package observability

import (
	"regexp"
	"runtime"
	"strings"
	"sync/atomic"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/collectors"

	"github.com/E2BRAdvisory/aedes/backend/internal/buildinfo"
)

// Metrics is the registry plus every metric of [01] 6.2. All methods are safe for
// concurrent use and never block.
type Metrics struct {
	reg *prometheus.Registry

	roomsActive     *prometheus.GaugeVec
	peers           prometheus.Gauge
	sessionsInGrace prometheus.Gauge
	lobbyWaiting    prometheus.Gauge
	wsConns         prometheus.Gauge
	wsMessages      *prometheus.CounterVec
	wsDropped       *prometheus.CounterVec
	wsCloses        *prometheus.CounterVec
	hubQueue        prometheus.Histogram
	hubCommand      *prometheus.HistogramVec
	hubPanics       prometheus.Counter
	hubRebuilds     prometheus.Counter
	joins           *prometheus.CounterVec
	resumes         *prometheus.CounterVec
	turnIssued      prometheus.Counter
	httpRequests    *prometheus.CounterVec
	httpSeconds     *prometheus.HistogramVec
	authFailures    *prometheus.CounterVec
	rateRejections  *prometheus.CounterVec
	webhookDeliv    *prometheus.CounterVec
	webhookQueue    prometheus.Gauge
	sinkDropped     *prometheus.CounterVec
	aiRequests      *prometheus.CounterVec
	aiDuration      *prometheus.HistogramVec
	aiTTFT          *prometheus.HistogramVec
	aiTokens        *prometheus.CounterVec
	aiStreams       *prometheus.GaugeVec
	aiUpstreamErrs  *prometheus.CounterVec
	aiSSRF          *prometheus.CounterVec
	aiModelsCache   *prometheus.CounterVec
	aiReload        *prometheus.CounterVec
	aiFiltered      *prometheus.CounterVec
	buildInfo       *prometheus.GaugeVec

	aiRate atomic.Pointer[func() (buckets, budgets, streams int)]

	kinds, dirs, wsReasons, scopes, sinks, capabilities                                             *closedSet
	joinOutcomes, resumeOutcomes, aiOutcomes                                                        *closedSet
	webhookOutcomes, authModes                                                                      *closedSet
	providers                                                                                       *closedSet
	routes, commands, classes, events                                                               *boundedSet
	authReasons, joinDenied                                                                         *boundedSet
	ssrfReasons, msgTypeSet, transports, tokenKinds, errClasses, cacheResults, reloadResults, rules *closedSet
}

var (
	typeShape = regexp.MustCompile(`^[a-z]{1,12}(\.[a-z0-9_]{1,32}){1,3}$`)
	denyShape = regexp.MustCompile(`^denied_[a-z0-9_]{1,40}$`)
)

// New builds an empty registry (never the process-global default one) with the Go
// runtime and process collectors, aedes_build_info and every aedes_* metric.
func New() *Metrics {
	m := &Metrics{reg: prometheus.NewRegistry()}
	m.kinds = newClosedSet("main", "breakout")
	m.dirs = newClosedSet("in", "out")
	m.wsReasons = newClosedSet("droppable_full", "rate_limited", "invalid")
	m.scopes = newClosedSet("http", "ws")
	m.sinks = newClosedSet("room", "webhook", "notify", "metrics")
	m.capabilities = newClosedSet("chat", "translate", "transcribe", "summarize", "models")
	m.joinOutcomes = newClosedSet("joined", "lobby")
	m.resumeOutcomes = newClosedSet("ok", "unknown", "expired", "denied", "error")
	m.aiOutcomes = newClosedSet("ok", "client_cancelled", "rate_limited", "rejected", "upstream_error", "timeout")
	m.transports = newClosedSet("rest", "ws")
	m.tokenKinds = newClosedSet("prompt", "completion")
	m.errClasses = newClosedSet("4xx", "5xx", "net", "timeout", "ssrf", "redirect", "too_large")
	m.cacheResults = newClosedSet("hit", "miss", "stale", "error")
	m.reloadResults = newClosedSet("ok", "error")
	m.msgTypeSet = newClosedSet()
	m.joinDenied = newBoundedSet(32, nil)
	m.ssrfReasons = newClosedSet(SSRFReasons...)
	m.webhookOutcomes = newClosedSet("ok", "retry", "failed", "dropped")
	m.authModes = newClosedSet("open", "password", "jwt", "oidc", "api_key", "host", "service_token")
	m.providers = newClosedSet()
	m.routes = newBoundedSet(128, nil)
	m.routes.ok = routeOK
	m.commands = newBoundedSet(64, nil)
	m.classes = newBoundedSet(32, nil)
	m.events = newBoundedSet(16, nil)
	m.authReasons = newBoundedSet(32, nil)
	m.rules = newClosedSet("phrase", "segments", "empty")

	ns := func(name string) string { return "aedes_" + name }
	cv := func(name, help string, labels ...string) *prometheus.CounterVec {
		return prometheus.NewCounterVec(prometheus.CounterOpts{Name: ns(name), Help: help}, labels)
	}
	gauge := func(name, help string) prometheus.Gauge {
		return prometheus.NewGauge(prometheus.GaugeOpts{Name: ns(name), Help: help})
	}
	m.roomsActive = prometheus.NewGaugeVec(prometheus.GaugeOpts{Name: ns("rooms_active"), Help: "Active rooms by kind."}, []string{"kind"})
	m.peers = gauge("peers_connected", "Connected peers.")
	m.sessionsInGrace = gauge("sessions_in_grace", "Sessions waiting for session.resume.")
	m.lobbyWaiting = gauge("lobby_waiting", "Peers waiting in a lobby.")
	m.wsConns = gauge("ws_connections", "Open WebSocket connections.")
	m.wsMessages = cv("ws_messages_total", "Signaling messages by type and direction.", "type", "dir")
	m.wsDropped = cv("ws_dropped_total", "Signaling messages dropped.", "reason")
	m.wsCloses = cv("ws_closes_total", "WebSocket closes by close code.", "code")
	m.hubQueue = prometheus.NewHistogram(prometheus.HistogramOpts{Name: ns("hub_queue_depth"), Help: "Hub command queue depth at submit.", Buckets: prometheus.ExponentialBuckets(1, 2, 11)})
	m.hubCommand = prometheus.NewHistogramVec(prometheus.HistogramOpts{Name: ns("hub_command_seconds"), Help: "Hub command handling time.", Buckets: prometheus.ExponentialBuckets(0.0001, 4, 9)}, []string{"command"})
	m.hubPanics = prometheus.NewCounter(prometheus.CounterOpts{Name: ns("hub_panics_total"), Help: "Recovered panics inside hub command handlers."})
	m.hubRebuilds = prometheus.NewCounter(prometheus.CounterOpts{Name: ns("hub_rebuilds_total"), Help: "Hubs rebuilt after repeated panics."})
	m.joins = cv("joins_total", "Join attempts by outcome.", "outcome")
	m.resumes = cv("resume_total", "session.resume attempts by outcome.", "outcome")
	m.turnIssued = prometheus.NewCounter(prometheus.CounterOpts{Name: ns("turn_credentials_issued_total"), Help: "Ephemeral TURN credentials issued."})
	m.httpRequests = cv("http_requests_total", "HTTP requests by route pattern and status code.", "route", "code")
	m.httpSeconds = prometheus.NewHistogramVec(prometheus.HistogramOpts{Name: ns("http_request_seconds"), Help: "HTTP request duration by route pattern and status code.", Buckets: prometheus.DefBuckets}, []string{"route", "code"})
	m.authFailures = cv("auth_failures_total", "Authentication failures.", "mode", "reason")
	m.rateRejections = cv("ratelimit_rejections_total", "Requests rejected by a rate limiter.", "scope", "class")
	m.webhookDeliv = cv("webhook_deliveries_total", "Webhook deliveries.", "event", "outcome")
	m.webhookQueue = gauge("webhook_queue_depth", "Webhook deliveries waiting.")
	m.sinkDropped = cv("event_sink_dropped_total", "Events dropped by an event sink.", "sink")
	m.aiRequests = cv("ai_requests_total", "AI gateway requests.", "capability", "provider", "transport", "outcome")
	m.aiDuration = prometheus.NewHistogramVec(prometheus.HistogramOpts{Name: ns("ai_request_duration_seconds"), Help: "AI request duration.", Buckets: []float64{.1, .5, 1, 2, 5, 10, 30, 60, 120, 300}}, []string{"capability", "provider"})
	m.aiTTFT = prometheus.NewHistogramVec(prometheus.HistogramOpts{Name: ns("ai_time_to_first_token_seconds"), Help: "AI time to first token.", Buckets: []float64{.1, .25, .5, 1, 2, 4, 8, 15, 30}}, []string{"capability", "provider"})
	m.aiTokens = cv("ai_tokens_total", "AI tokens accounted.", "provider", "kind")
	m.aiStreams = prometheus.NewGaugeVec(prometheus.GaugeOpts{Name: ns("ai_active_streams"), Help: "AI streams in progress."}, []string{"transport"})
	m.aiUpstreamErrs = cv("ai_upstream_errors_total", "AI upstream errors by class.", "provider", "class")
	m.aiSSRF = cv("ai_ssrf_blocked_total", "Outbound AI requests blocked by SSRF protection.", "reason")
	m.aiModelsCache = cv("ai_models_cache_total", "AI models cache lookups.", "result")
	m.aiReload = cv("ai_config_reload_total", "AI configuration reloads.", "result")
	m.aiFiltered = cv("ai_transcriptions_filtered_total", "Transcriptions dropped by the hallucination filter.", "rule")
	m.buildInfo = prometheus.NewGaugeVec(prometheus.GaugeOpts{Name: ns("build_info"), Help: "Build metadata; the value is always 1."}, []string{"version", "commit", "go"})

	for _, c := range []prometheus.Collector{
		collectors.NewGoCollector(), collectors.NewProcessCollector(collectors.ProcessCollectorOpts{}),
		m.roomsActive, m.peers, m.sessionsInGrace, m.lobbyWaiting, m.wsConns, m.wsMessages, m.wsDropped, m.wsCloses,
		m.hubQueue, m.hubCommand, m.hubPanics, m.hubRebuilds, m.joins, m.resumes, m.turnIssued, m.httpRequests, m.httpSeconds,
		m.authFailures, m.rateRejections, m.webhookDeliv, m.webhookQueue, m.sinkDropped, m.aiRequests, m.aiDuration, m.aiTTFT, m.aiTokens, m.aiStreams, m.aiUpstreamErrs, m.aiSSRF, m.aiModelsCache, m.aiReload,
		m.aiFiltered, m.buildInfo,
		prometheus.NewGaugeFunc(prometheus.GaugeOpts{Name: ns("ai_ratelimit_buckets"), Help: "Live AI rate-limit token buckets."}, m.aiGauge(0)),
		prometheus.NewGaugeFunc(prometheus.GaugeOpts{Name: ns("ai_ratelimit_budgets"), Help: "Rooms with an AI output budget record."}, m.aiGauge(1)),
		prometheus.NewGaugeFunc(prometheus.GaugeOpts{Name: ns("ai_ratelimit_streams"), Help: "AI stream semaphore keys in use."}, m.aiGauge(2)),
	} {
		m.reg.MustRegister(c)
	}

	m.initZeroSeries()
	m.buildInfo.WithLabelValues(buildinfo.Version, buildinfo.Commit, runtime.Version()).Set(1)
	// Zero-valued series for the closed sets, so dashboards see them before the first event.
	for _, k := range []string{"main", "breakout"} {
		m.roomsActive.WithLabelValues(k).Set(0)
	}
	for _, r := range []string{"droppable_full", "rate_limited", "invalid"} {
		m.wsDropped.WithLabelValues(r)
	}
	for _, o := range []string{"joined", "lobby"} {
		m.joins.WithLabelValues(o)
	}
	return m
}

func (m *Metrics) aiGauge(i int) func() float64 {
	return func() float64 {
		f := m.aiRate.Load()
		if f == nil {
			return 0
		}
		b, u, s := (*f)()
		return float64([]int{b, u, s}[i])
	}
}

// Registry is the private registry (tests, extra collectors of cmd/server).
func (m *Metrics) Registry() *prometheus.Registry { return m.reg }

// SetProviders declares the configured AI provider ids (the only admitted values of
// the `provider` label); call it at start and after every configuration reload.
func (m *Metrics) SetProviders(ids []string) { m.providers.Set(ids) }

// ObserveAIRateStats connects the sizes of the AI rate-limit tables (ai.RateLimiter.Stats).
// f is called on every scrape and must be quick and non-blocking.
func (m *Metrics) ObserveAIRateStats(f func() (buckets, budgets, streams int)) { m.aiRate.Store(&f) }

// SetRoomsActive sets the number of active rooms of a kind (main, breakout).
func (m *Metrics) SetRoomsActive(kind string, n int) {
	m.roomsActive.WithLabelValues(m.kinds.Value(kind)).Set(float64(n))
}

// SetPeersConnected, SetSessionsInGrace, SetLobbyWaiting and SetWebhookQueueDepth set the plain gauges.
func (m *Metrics) SetPeersConnected(n int)    { m.peers.Set(float64(n)) }
func (m *Metrics) SetSessionsInGrace(n int)   { m.sessionsInGrace.Set(float64(n)) }
func (m *Metrics) SetLobbyWaiting(n int)      { m.lobbyWaiting.Set(float64(n)) }
func (m *Metrics) SetWebhookQueueDepth(n int) { m.webhookQueue.Set(float64(n)) }

// WSConnOpened and WSConnClosed maintain aedes_ws_connections.
func (m *Metrics) WSConnOpened() { m.wsConns.Inc() }
func (m *Metrics) WSConnClosed() { m.wsConns.Dec() }

// WSMessage counts a signaling message; typ is the envelope type, dir "in" or "out".
func (m *Metrics) WSMessage(typ, dir string) {
	m.wsMessages.WithLabelValues(m.msgTypeSet.Value(typ), m.dirs.Value(dir)).Inc()
}

// WSDropped counts a dropped message (droppable_full, rate_limited, invalid).
func (m *Metrics) WSDropped(reason string) {
	m.wsDropped.WithLabelValues(m.wsReasons.Value(reason)).Inc()
}

// WSClosed counts a connection close by WebSocket close code.
func (m *Metrics) WSClosed(code int) { m.wsCloses.WithLabelValues(wsCloseLabel(code)).Inc() }

// HubQueueDepth observes the depth of a hub queue.
func (m *Metrics) HubQueueDepth(n int) { m.hubQueue.Observe(float64(n)) }

// HubCommand observes the handling time of a hub command (the command type name).
func (m *Metrics) HubCommand(command string, d time.Duration) {
	m.hubCommand.WithLabelValues(m.commands.Value(command)).Observe(d.Seconds())
}

// Join counts a join outcome: joined, lobby or denied_<reason>.
func (m *Metrics) Join(outcome string) {
	if o := m.joinOutcomes.Value(outcome); o != OtherLabel {
		m.joins.WithLabelValues(o).Inc()
		return
	}
	if denyShape.MatchString(outcome) && strings.HasPrefix(outcome, "denied_") {
		m.joins.WithLabelValues(m.joinDenied.Value(outcome)).Inc()
		return
	}
	m.joins.WithLabelValues(OtherLabel).Inc()
}

// Resume counts a session.resume outcome.
func (m *Metrics) Resume(outcome string) {
	m.resumes.WithLabelValues(m.resumeOutcomes.Value(outcome)).Inc()
}

// TURNCredentialsIssued counts an issued credential.
func (m *Metrics) TURNCredentialsIssued() { m.turnIssued.Inc() }

// AuthFailure counts an authentication failure by mode and a short reason code.
func (m *Metrics) AuthFailure(mode, reason string) {
	m.authFailures.WithLabelValues(m.authModes.Value(mode), m.authReasons.Value(reason)).Inc()
}

// RateRejected counts a rate-limit rejection of scope http or ws and a class name.
func (m *Metrics) RateRejected(scope, class string) {
	m.rateRejections.WithLabelValues(m.scopes.Value(scope), m.classes.Value(class)).Inc()
}

// WebhookDelivery counts a delivery (outcome ok, retry, failed, dropped).
func (m *Metrics) WebhookDelivery(event, outcome string) {
	m.webhookDeliv.WithLabelValues(m.events.Value(event), m.webhookOutcomes.Value(outcome)).Inc()
}

// EventSinkDropped counts an event dropped by a sink (room, webhook, notify, metrics).
func (m *Metrics) EventSinkDropped(sink string) {
	m.sinkDropped.WithLabelValues(m.sinks.Value(sink)).Inc()
}

// AIFilteredHook is the callback for ai.WithFilteredHook.
func (m *Metrics) AIFilteredHook() func(rule string) {
	return func(rule string) { m.aiFiltered.WithLabelValues(m.rules.Value(rule)).Inc() }
}

// RateRejectHook is the callback for middleware.WithRateRejectHook (scope "http") or the
// WebSocket limiter (scope "ws").
func (m *Metrics) RateRejectHook(scope string) func(class string) {
	return func(class string) { m.RateRejected(scope, class) }
}

// HTTPObserve records one finished request. route is a router PATTERN ("/join/{roomId}"),
// never a raw path; anything that does not look like a pattern becomes "other".
func (m *Metrics) HTTPObserve(route string, status int, d time.Duration) {
	r := m.routes.Value(route)
	c := statusLabel(status)
	m.httpRequests.WithLabelValues(r, c).Inc()
	m.httpSeconds.WithLabelValues(r, c).Observe(d.Seconds())
}

// roomAdapter implements room.Metrics structurally (room is not imported here).
type roomAdapter struct{ m *Metrics }

// Room returns the adapter for room.Metrics (HubPanic, EventDropped, HubRebuilt, SendDropped).
func (m *Metrics) Room() RoomMetrics { return roomAdapter{m} }

// RoomMetrics is the method set of room.Metrics; cmd/server passes Room() as a room.Metrics.
type RoomMetrics interface {
	HubPanic()
	EventDropped()
	HubRebuilt()
	SendDropped()
}

func (a roomAdapter) HubPanic()     { a.m.hubPanics.Inc() }
func (a roomAdapter) HubRebuilt()   { a.m.hubRebuilds.Inc() }
func (a roomAdapter) EventDropped() { a.m.sinkDropped.WithLabelValues("room").Inc() }
func (a roomAdapter) SendDropped()  { a.m.wsDropped.WithLabelValues("droppable_full").Inc() }

// ByokProvider is the provider label of BYOK requests (always admitted).
const ByokProvider = "byok"

func (m *Metrics) provider(id string) string {
	if id == ByokProvider {
		return id
	}
	return m.providers.Value(id)
}

// AIRequest counts an AI request ([03] 3.11). provider is a configured id or "byok";
// transport rest|ws; outcome ok, client_cancelled, rate_limited, rejected, upstream_error, timeout.
func (m *Metrics) AIRequest(capability, provider, transport, outcome string) {
	m.aiRequests.WithLabelValues(m.capabilities.Value(capability), m.provider(provider), m.transports.Value(transport), m.aiOutcomes.Value(outcome)).Inc()
}

// AIRequestDuration observes the total duration of an AI request.
func (m *Metrics) AIRequestDuration(capability, provider string, d time.Duration) {
	m.aiDuration.WithLabelValues(m.capabilities.Value(capability), m.provider(provider)).Observe(d.Seconds())
}

// AITTFT observes the time to first token.
func (m *Metrics) AITTFT(capability, provider string, d time.Duration) {
	m.aiTTFT.WithLabelValues(m.capabilities.Value(capability), m.provider(provider)).Observe(d.Seconds())
}

// AITokens adds n tokens of kind prompt|completion (non-positive n is ignored).
func (m *Metrics) AITokens(provider, kind string, n int) {
	if n > 0 {
		m.aiTokens.WithLabelValues(m.provider(provider), m.tokenKinds.Value(kind)).Add(float64(n))
	}
}

// AIActiveStreams adds delta (+1/-1) to the streams in progress of a transport.
func (m *Metrics) AIActiveStreams(transport string, delta int) {
	m.aiStreams.WithLabelValues(m.transports.Value(transport)).Add(float64(delta))
}

// AIUpstreamError counts an upstream failure (class 4xx, 5xx, net, timeout, ssrf, redirect, too_large).
func (m *Metrics) AIUpstreamError(provider, class string) {
	m.aiUpstreamErrs.WithLabelValues(m.provider(provider), m.errClasses.Value(class)).Inc()
}

// AISSRFBlocked counts an SSRF rejection by a short reason code.
func (m *Metrics) AISSRFBlocked(reason string) {
	m.aiSSRF.WithLabelValues(m.ssrfReasons.Value(reason)).Inc()
}

// AIModelsCache counts a models cache lookup (hit, miss, stale, error).
func (m *Metrics) AIModelsCache(result string) {
	m.aiModelsCache.WithLabelValues(m.cacheResults.Value(result)).Inc()
}

// AIConfigReload counts an AI configuration reload (ok, error).
func (m *Metrics) AIConfigReload(result string) {
	m.aiReload.WithLabelValues(m.reloadResults.Value(result)).Inc()
}

// SetMessageTypes declares the closed set of envelope types admitted as the `type` label
// (cmd/server passes the protocol registry types; observability does not import protocol).
// Call it ONCE at start-up: a second call resets the series of aedes_ws_messages_total first,
// so no stale type survives. Values that do not look like an envelope type are discarded.
// Any other `type` is counted as "other". Zero series are created for every type and direction.
func (m *Metrics) SetMessageTypes(types []string) {
	valid := make([]string, 0, len(types))
	for _, t := range types {
		if typeShape.MatchString(t) {
			valid = append(valid, t)
		}
	}
	m.wsMessages.Reset()
	m.msgTypeSet.Set(valid)
	for _, d := range []string{"in", "out"} {
		m.wsMessages.WithLabelValues(OtherLabel, d)
	}
	for _, t := range valid {
		for _, d := range []string{"in", "out"} {
			m.wsMessages.WithLabelValues(t, d)
		}
	}
}

// initZeroSeries creates the series of every closed set that does not multiply with an open label.
func (m *Metrics) initZeroSeries() {
	for _, o := range []string{"ok", "unknown", "expired", "denied", "error"} {
		m.resumes.WithLabelValues(o)
	}
	for _, s := range []string{"room", "webhook", "notify", "metrics"} {
		m.sinkDropped.WithLabelValues(s)
	}
	for _, t := range []string{"rest", "ws"} {
		m.aiStreams.WithLabelValues(t).Set(0)
	}
	for _, r := range []string{"hit", "miss", "stale", "error"} {
		m.aiModelsCache.WithLabelValues(r)
	}
	for _, r := range []string{"ok", "error"} {
		m.aiReload.WithLabelValues(r)
	}
	for _, r := range []string{"phrase", "segments", "empty"} {
		m.aiFiltered.WithLabelValues(r)
	}
	for _, r := range SSRFReasons {
		m.aiSSRF.WithLabelValues(r)
	}
	for _, c := range []string{"chat", "translate", "transcribe", "summarize", "models"} {
		for _, t := range []string{"rest", "ws"} {
			for _, o := range []string{"ok", "client_cancelled", "rate_limited", "rejected", "upstream_error", "timeout"} {
				m.aiRequests.WithLabelValues(c, ByokProvider, t, o)
			}
		}
	}
	for _, k := range []string{"prompt", "completion"} {
		m.aiTokens.WithLabelValues(ByokProvider, k)
	}
}

// SSRFReasons are the admitted values of aedes_ai_ssrf_blocked_total{reason}: a copy of the
// ai.Reject* constants (observability does not import ai; a root-level test keeps them equal),
// plus OtherLabel for anything else.
var SSRFReasons = []string{"scheme", "userinfo", "port", "pattern", "ip_literal", "private_address", "dns", "malformed", "too_long", "network", OtherLabel}
