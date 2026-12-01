// Package ai is the OpenAI-compatible gateway of Aedes ([03]): the provider registry, the
// universal HTTP client and, in later files, the SSE relay, the models cache, BYOK and the
// capabilities (chat, translate, transcribe, summarize).
//
// This file holds the shared types ([03] 3.2), the Registry (an atomic, immutable snapshot of
// the server providers, rebuilt only when the ai: section of the configuration changed) and
// the Gateway facade over it. client.go is the only file that reads an API key.
package ai

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// Capability names a thing the gateway does ([03] 2.3).
type Capability string

// The capability vocabulary.
const (
	CapChat       Capability = "chat"
	CapTranslate  Capability = "translate"
	CapTranscribe Capability = "transcribe"
	CapSummarize  Capability = "summarize"
	CapModels     Capability = "models"
)

// capabilityOrder is the order capabilities are listed in ProviderInfo.
var capabilityOrder = []Capability{CapChat, CapTranslate, CapSummarize, CapTranscribe, CapModels}

// ProviderInfo is the ONLY provider representation that may leave the server. It has no field
// for a key, a base URL or a header, and TestProviderInfoShape keeps it that way.
type ProviderInfo struct {
	ID           string       `json:"id"`
	Name         string       `json:"name"`
	DefaultModel string       `json:"default_model"`
	Models       []string     `json:"models"`
	HasServerKey bool         `json:"has_server_key"`
	Capabilities []Capability `json:"capabilities"`
}

func (i ProviderInfo) clone() ProviderInfo {
	i.Models = slices.Clone(i.Models)
	if i.Models == nil {
		i.Models = []string{}
	}
	i.Capabilities = slices.Clone(i.Capabilities)
	if i.Capabilities == nil {
		i.Capabilities = []Capability{}
	}
	return i
}

// Message is one chat message. Role "system" is produced by prompts.go only.
type Message struct {
	Role    string `json:"role"`
	Content string `json:"content"`
}

// GenParams are the generation parameters the upstream body is built from (never from
// client JSON).
type GenParams struct {
	Model            string
	Temperature      *float64
	TopP             *float64
	MaxTokens        int
	Stop             []string
	Seed             *int64
	PresencePenalty  *float64
	FrequencyPenalty *float64
	ReasoningEffort  string
}

// RequestMeta identifies a request for logs, metrics and limits. It is never sent upstream,
// except RequestID (X-Request-Id), which carries no user data.
type RequestMeta struct {
	Capability Capability
	RoomID     string
	PeerID     string
	RequestID  string
}

// ChatRequest is a fully assembled chat request.
type ChatRequest struct {
	Messages []Message
	Params   GenParams
	Stream   bool
	Meta     RequestMeta
}

// Usage is the token accounting an upstream reports.
type Usage struct{ PromptTokens, CompletionTokens, TotalTokens int }

// Model is one entry of an upstream /models listing.
type Model struct {
	ID      string `json:"id"`
	OwnedBy string `json:"owned_by,omitempty"`
}

// TranscribeRequest is one audio segment to transcribe.
type TranscribeRequest struct {
	Audio    io.Reader // bounded by the client's MaxUploadBytes
	Size     int64     // declared size, already checked by the caller
	MIMEType string    // audio/webm | audio/ogg | audio/mp4 | audio/wav | audio/mpeg
	Language string    // ISO-639-1 or ""
	Model    string
	Meta     RequestMeta
}

// TranscriptSegment is one segment of a verbose_json transcription (for the hallucination filter).
type TranscriptSegment struct {
	Start, End   float64
	Text         string
	AvgLogprob   float64
	NoSpeechProb float64
}

// Transcript is the parsed answer of a transcription.
type Transcript struct {
	Text     string
	Language string
	Duration float64
	Segments []TranscriptSegment
	Filtered bool // true when the hallucination filter dropped the text
}

// Provider is one upstream, as the capabilities see it. Chat returns the raw upstream stream
// for req.Stream: the SSE parser (sse.go) turns it into deltas.
type Provider interface {
	Info() ProviderInfo
	Has(c Capability) bool
	Chat(ctx context.Context, req ChatRequest) (*ChatResponse, error)
	Models(ctx context.Context) ([]Model, error)
	Transcribe(ctx context.Context, req TranscribeRequest) (Transcript, error)
}

// PublicConfig is the part of the gateway state that may leave the server
// (GET /api/v1/ai/providers; `features` and `byok` are added by the API layer).
type PublicConfig struct {
	Enabled bool `json:"enabled"`
	// DefaultProvider is nil (JSON null) when there is none: the chat capability may be off.
	DefaultProvider *string        `json:"default_provider"`
	Providers       []ProviderInfo `json:"providers"`
}

// ---------------------------------------------------------------------------------------------
// Provider

// openAIProvider is a server provider: a Client plus what the registry precomputed.
type openAIProvider struct {
	info   ProviderInfo
	caps   map[Capability]bool
	client *Client
	// models is the static allowlist; empty means discovery through GET /models.
	models   []string
	anyModel bool
	// mc is the discovery cache (models.go); closed with the client.
	mc *modelCache
}

func (p *openAIProvider) Info() ProviderInfo { return p.info.clone() }

func (p *openAIProvider) Has(c Capability) bool { return p.caps[c] }

func (p *openAIProvider) need(c Capability) error {
	if !p.caps[c] {
		return protocol.NewError(protocol.CodeAICapabilityDisabled, "", "capability not offered by the provider")
	}
	return nil
}

func (p *openAIProvider) Chat(ctx context.Context, req ChatRequest) (*ChatResponse, error) {
	if c := req.Meta.Capability; c != "" {
		if err := p.need(c); err != nil {
			return nil, err
		}
	}
	return p.client.Chat(ctx, req)
}

func (p *openAIProvider) Models(ctx context.Context) ([]Model, error) {
	if err := p.need(CapModels); err != nil {
		return nil, err
	}
	l, err := p.ModelList(ctx)
	return l.Models, err
}

func (p *openAIProvider) Transcribe(ctx context.Context, req TranscribeRequest) (Transcript, error) {
	if err := p.need(CapTranscribe); err != nil {
		return Transcript{}, err
	}
	return p.client.Transcribe(ctx, req)
}

// ---------------------------------------------------------------------------------------------
// Registry

// snapshot is the immutable state behind the registry pointer. Nothing in it is shared with
// the configuration it was built from.
type snapshot struct {
	enabled   bool
	defaultID string
	providers map[string]*openAIProvider
	public    []ProviderInfo
	// per capability: whether it is on, the provider and the model it names (both may be empty)
	capOn       map[Capability]bool
	capProvider map[Capability]string
	capModel    map[Capability]string
	maxStream   time.Duration
	built       bool // false only for the empty snapshot of a new registry
}

func (s *snapshot) caches() []*modelCache {
	out := make([]*modelCache, 0, len(s.providers))
	for _, p := range s.providers {
		out = append(out, p.mc)
	}
	return out
}

func (s *snapshot) clients() []*Client {
	out := make([]*Client, 0, len(s.providers))
	for _, p := range s.providers {
		out = append(out, p.client)
	}
	return out
}

// RegistryOption configures NewRegistry.
type RegistryOption func(*Registry)

// WithLogger sets the logger (it must be the redacting one); the default discards.
func WithLogger(l *slog.Logger) RegistryOption { return func(r *Registry) { r.log = l } }

// WithRetryClock injects the clock and the jitter source of the provider clients (tests).
func WithRetryClock(c RetryClock, jitter func() float64) RegistryOption {
	return func(r *Registry) { r.clock, r.jitter = c, jitter }
}

// WithModelsClock injects the clock of the /models caches (tests).
func WithModelsClock(now func() time.Time) RegistryOption {
	return func(r *Registry) { r.modelsNow = now }
}

// WithRegistryMetrics counts the upstream failures of the provider clients and the lookups of the models caches
// (aedes_ai_upstream_errors_total, aedes_ai_models_cache_total); nil counts nothing.
func WithRegistryMetrics(m EventMetrics) RegistryOption { return func(r *Registry) { r.events = m } }

// WithRetireDelay overrides the delay after which the clients of a replaced snapshot are
// closed (default 2 x max_stream_seconds of the old configuration).
func WithRetireDelay(d time.Duration) RegistryOption { return func(r *Registry) { r.retireDelay = d } }

// Registry holds the server providers. Reads (Get, Default, Resolve, Public) are lock-free;
// Reload and Close serialise on a mutex. Start the Watch goroutine only through Watch, and
// stop everything with Close.
type Registry struct {
	log         *slog.Logger
	clock       RetryClock
	jitter      func() float64
	retireDelay time.Duration
	modelsNow   func() time.Time // clock of the models caches; nil = time.Now
	events      EventMetrics     // nil counts nothing

	snap atomic.Pointer[snapshot]

	mu      sync.Mutex // serialises Reload/Close; guards retired and closed
	retired map[*retiree]struct{}
	closed  bool
	pending bool // the last rebuild failed: the running snapshot may be older than the configuration

	wg     sync.WaitGroup
	ctx    context.Context
	cancel context.CancelFunc
}

// retiree is the set of clients of a replaced snapshot, closed after a grace period so that
// in-flight streams finish on the provider they started on.
type retiree struct {
	clients []*Client
	caches  []*modelCache
	timer   *time.Timer
}

// NewRegistry returns an empty registry (no providers, AI off) until the first Reload.
func NewRegistry(opts ...RegistryOption) *Registry {
	r := &Registry{retired: map[*retiree]struct{}{}}
	for _, o := range opts {
		o(r)
	}
	if r.log == nil {
		r.log = slog.New(slog.DiscardHandler)
	}
	r.ctx, r.cancel = context.WithCancel(context.Background())
	r.snap.Store(&snapshot{providers: map[string]*openAIProvider{}, public: []ProviderInfo{}})
	return r
}

// Get returns the server provider with the given id.
func (r *Registry) Get(id string) (Provider, bool) {
	p, ok := r.snap.Load().providers[id]
	if !ok {
		return nil, false
	}
	return p, true
}

// Default returns the default provider, or nil when there is none (AI off, or a chat-less
// configuration without ai.default_provider). Check for nil.
func (r *Registry) Default() Provider {
	s := r.snap.Load()
	if p, ok := s.providers[s.defaultID]; ok {
		return p
	}
	return nil
}

// Enabled reports the master switch of the current snapshot.
func (r *Registry) Enabled() bool { return r.snap.Load().enabled }

// Public returns the descriptions of the providers that may leave the server, in
// configuration order. The slice is a copy.
func (r *Registry) Public() []ProviderInfo {
	s := r.snap.Load()
	out := make([]ProviderInfo, len(s.public))
	for i, p := range s.public {
		out[i] = p.clone()
	}
	return out
}

// PublicConfig returns Public plus the master switch and the default provider id.
func (r *Registry) PublicConfig() PublicConfig {
	s := r.snap.Load()
	pc := PublicConfig{Enabled: s.enabled, Providers: r.Public()}
	if _, ok := s.providers[s.defaultID]; ok {
		id := s.defaultID
		pc.DefaultProvider = &id
	}
	return pc
}

// ProviderIDFor is the id of the provider that a request for capability c naming providerID (or none) would use,
// without any I/O: "" when it would be refused (AI off, capability off, a provider that is not configured or does
// not offer c). It is for labels (metrics, logs): the answer is always a configured id, never the caller's text.
func (r *Registry) ProviderIDFor(c Capability, providerID string) string {
	s := r.snap.Load()
	if !s.enabled {
		return ""
	}
	if providerID == "" {
		providerID = s.capProvider[c]
	}
	if p, ok := s.providers[providerID]; ok && p.caps[c] {
		return providerID
	}
	return ""
}

// Resolve picks the provider and the model for a capability. providerID and model may be
// empty: the capability's own provider (else ai.default_provider) and model (else the
// provider's default) apply. The errors are *protocol.CodedError values: ai.disabled,
// ai.capability_disabled, ai.provider_unknown, ai.model_not_allowed.
//
// A model is checked against the provider's static allowlist (or allow_any_model). A
// provider without a static list uses discovery; the check against the discovered models is
// the models cache's (P3-T04), so here any name passes for it.
//
// Deprecated: Resolve does not check the models discovered upstream, so a provider without
// a static list accepts any name through it. Use ResolveContext for chat, translate,
// summarize and transcribe; Resolve is only for CapModels (see TestResolveOnlyForModels).
func (r *Registry) Resolve(c Capability, providerID, model string) (Provider, string, error) {
	s := r.snap.Load()
	if !s.enabled {
		return nil, "", protocol.NewError(protocol.CodeAIDisabled, "", "AI is disabled")
	}
	if on, known := s.capOn[c]; !known || !on {
		return nil, "", protocol.NewError(protocol.CodeAICapabilityDisabled, "", "capability disabled")
	}
	if providerID == "" {
		providerID = s.capProvider[c]
	}
	p, ok := s.providers[providerID]
	if !ok || !p.caps[c] {
		return nil, "", protocol.NewError(protocol.CodeAIProviderUnknown, "provider", "unknown provider")
	}
	if model == "" {
		model = s.capModel[c]
	}
	if model == "" {
		model = p.info.DefaultModel
	}
	if len(p.models) > 0 && !p.anyModel && model != p.info.DefaultModel && !slices.Contains(p.models, model) {
		return nil, "", protocol.NewError(protocol.CodeAIModelNotAllowed, "model", "model not allowed")
	}
	return p, model, nil
}

// ResolveContext is Resolve plus the allowlist check against the discovered models for a
// provider without a static list (see openAIProvider.modelAllowed). Callers with a context
// (Gateway) use this one.
func (r *Registry) ResolveContext(ctx context.Context, c Capability, providerID, model string) (Provider, string, error) {
	p, m, err := r.Resolve(c, providerID, model) //aedes:allow-resolve checked right below
	if err != nil {
		return nil, "", err
	}
	if c == CapModels {
		return p, m, nil
	}
	if op, ok := p.(*openAIProvider); ok {
		if err := op.modelAllowed(ctx, m); err != nil {
			return nil, "", err
		}
	}
	return p, m, nil
}

// Reload validates cfg, builds a new snapshot and swaps it in. cfg is read, never retained:
// every provider is deep-copied. On error the previous snapshot stays.
func (r *Registry) Reload(cfg config.AIConfig) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed {
		return errors.New("ai: registry closed")
	}
	next, err := r.build(&cfg)
	if err != nil {
		r.pending = true // the next Apply must retry even if its snapshot says ai: did not change
		return err
	}
	r.pending = false
	prev := r.snap.Swap(next)
	r.retire(prev)
	return nil
}

// Apply rebuilds the registry from a configuration snapshot, only when Snapshot.AIChanged
// says the ai: section differs (the first snapshot always does). It reports whether it rebuilt.
func (r *Registry) Apply(s *config.Snapshot) (bool, error) {
	if s == nil || s.Config == nil {
		return false, errors.New("ai: no configuration snapshot")
	}
	r.mu.Lock()
	pending := r.pending
	r.mu.Unlock()
	if !s.AIChanged && !pending && r.snap.Load().built {
		return false, nil
	}
	if err := r.Reload(s.Config.AI); err != nil {
		return false, err
	}
	return true, nil
}

// Watch applies the current snapshot of live and then every reload, from a goroutine that ends
// when ctx is done or the registry is closed (Close waits for it). A failed rebuild keeps the
// previous snapshot and is logged without detail beyond its code. It returns the error of the
// initial application.
func (r *Registry) Watch(ctx context.Context, live *config.Live) error {
	ch, unsub := live.Subscribe() // before Current, so that no reload is missed in between
	if _, err := r.Apply(live.Current()); err != nil {
		unsub()
		return err
	}
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		unsub()
		return errors.New("ai: registry closed")
	}
	r.wg.Add(1)
	r.mu.Unlock()
	go func() {
		defer r.wg.Done()
		defer unsub()
		for {
			select {
			case <-ctx.Done():
				return
			case <-r.ctx.Done():
				return
			case s, ok := <-ch:
				if !ok {
					return
				}
				if _, err := r.Apply(s); err != nil {
					r.log.LogAttrs(ctx, slog.LevelError, "ai registry reload failed; keeping the previous providers",
						slog.Uint64("generation", s.Generation))
				}
			}
		}
	}()
	return nil
}

// Close stops the Watch goroutine, closes every client (aborting requests in flight) and
// stops the retirement timers. It is idempotent.
func (r *Registry) Close() {
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return
	}
	r.closed = true
	r.cancel()
	var clients []*Client
	var caches []*modelCache
	for rt := range r.retired {
		rt.timer.Stop()
		clients = append(clients, rt.clients...)
		caches = append(caches, rt.caches...)
	}
	r.retired = map[*retiree]struct{}{}
	clients = append(clients, r.snap.Load().clients()...)
	caches = append(caches, r.snap.Load().caches()...)
	r.mu.Unlock()
	r.wg.Wait()
	for _, mc := range caches {
		mc.close()
	}
	for _, c := range clients {
		c.Close()
	}
}

// retire schedules the closing of the clients of a replaced snapshot. Callers hold r.mu.
func (r *Registry) retire(prev *snapshot) {
	cs := prev.clients()
	if len(cs) == 0 {
		return
	}
	d := r.retireDelay
	if d <= 0 {
		d = 2 * prev.maxStream
	}
	rt := &retiree{clients: cs, caches: prev.caches()}
	rt.timer = time.AfterFunc(d, func() {
		r.mu.Lock()
		delete(r.retired, rt)
		r.mu.Unlock()
		for _, c := range rt.clients {
			c.Close()
		}
		for _, mc := range rt.caches {
			mc.close()
		}
	})
	r.retired[rt] = struct{}{}
}

// build constructs a snapshot from cfg. It must not keep anything reachable from cfg.
func (r *Registry) build(cfg *config.AIConfig) (*snapshot, error) {
	s := &snapshot{
		enabled:     cfg.Enabled,
		providers:   map[string]*openAIProvider{},
		public:      []ProviderInfo{},
		capOn:       map[Capability]bool{},
		capProvider: map[Capability]string{},
		capModel:    map[Capability]string{},
		maxStream:   time.Duration(max(cfg.MaxStreamSeconds, 1)) * time.Second,
		built:       true,
	}
	if !cfg.Enabled {
		return s, nil
	}
	s.defaultID = cfg.DefaultProvider
	caps := cfg.Capabilities
	s.capOn[CapChat], s.capModel[CapChat] = caps.Chat.Enabled, caps.Chat.Model
	s.capOn[CapTranslate], s.capModel[CapTranslate] = caps.Translate.Enabled, caps.Translate.Model
	s.capOn[CapSummarize], s.capModel[CapSummarize] = caps.Summarize.Enabled, caps.Summarize.Model
	s.capOn[CapTranscribe], s.capModel[CapTranscribe] = caps.Transcribe.Enabled, caps.Transcribe.Model
	s.capOn[CapModels] = true
	for _, c := range capabilityOrder {
		s.capProvider[c] = cfg.CapabilityProviderID(string(c))
	}
	var built []*Client
	for i := range cfg.Providers {
		p := cfg.Providers[i].Clone()
		prov, err := r.newProvider(cfg, p)
		if err != nil {
			for _, c := range built {
				c.Close()
			}
			return nil, err
		}
		built = append(built, prov.client)
		s.providers[p.ID] = prov
		s.public = append(s.public, prov.info)
	}
	return s, nil
}

func (r *Registry) newProvider(cfg *config.AIConfig, p config.ProviderConfig) (*openAIProvider, error) {
	timeout := cfg.ProviderTimeout(p)
	cc := ClientConfigFromProvider(p, timeout)
	cc.Logger, cc.Clock, cc.Jitter, cc.Metrics = r.log, r.clock, r.jitter, r.events
	tlsCfg, err := providerTLS(p)
	if err != nil {
		return nil, fmt.Errorf("ai: provider %q: %w", p.ID, err)
	}
	cc.Transport = NewTransport(TransportOptions{ResponseHeaderTimeout: max(timeout, time.Second), TLSConfig: tlsCfg, EnvProxy: true})
	client, err := NewClient(cc)
	if err != nil {
		return nil, err
	}
	info := ProviderInfo{
		ID: p.ID, Name: p.Name, DefaultModel: p.DefaultModel,
		Models: slices.Clone(p.Models), HasServerKey: p.APIKey.IsSet(),
	}
	if info.Name == "" {
		info.Name = p.ID
	}
	caps := map[Capability]bool{}
	for _, c := range capabilityOrder {
		if p.HasCapability(string(c)) {
			caps[c] = true
			info.Capabilities = append(info.Capabilities, c)
		}
	}
	mc := newModelCache(client.Models, r.modelsNow, r.log, p.ID)
	mc.events = r.events
	return &openAIProvider{
		info: info.clone(), caps: caps, client: client, models: slices.Clone(p.Models), anyModel: p.AllowAnyModel,
		mc: mc,
	}, nil
}

// providerTLS builds the TLS configuration of a provider; nil means the defaults.
func providerTLS(p config.ProviderConfig) (*tls.Config, error) {
	if p.TLS.CAFile == "" && !p.TLS.InsecureSkipVerify {
		return nil, nil
	}
	cfg := &tls.Config{MinVersion: tls.VersionTLS12}
	if p.TLS.CAFile != "" {
		pem, err := os.ReadFile(p.TLS.CAFile) // #nosec G304 -- path chosen by the operator in the configuration
		if err != nil {
			return nil, errors.New("tls.ca_file cannot be read") // no path, no OS error text
		}
		pool := x509.NewCertPool()
		if !pool.AppendCertsFromPEM(pem) {
			return nil, errors.New("tls.ca_file holds no certificate")
		}
		cfg.RootCAs = pool
	}
	cfg.InsecureSkipVerify = p.TLS.InsecureSkipVerify // #nosec G402 -- explicit operator opt-in (tls.insecure_skip_verify), warned about at load
	return cfg, nil
}

// ---------------------------------------------------------------------------------------------
// Gateway

// Gateway is the facade the API, the room runner and the signaling backend use. Here it
// resolves and forwards raw calls; the capability logic (prompts, SSE relay, models cache,
// BYOK, limits) is added by the tasks that follow.
type Gateway struct {
	reg *Registry
}

// NewGateway returns the facade over reg.
func NewGateway(reg *Registry) *Gateway { return &Gateway{reg: reg} }

// ProviderIDFor is Registry.ProviderIDFor: the configured provider a request would use, "" when none.
func (g *Gateway) ProviderIDFor(c Capability, providerID string) string {
	return g.reg.ProviderIDFor(c, providerID)
}

// Registry returns the registry behind the gateway.
func (g *Gateway) Registry() *Registry { return g.reg }

// Public returns what GET /api/v1/ai/providers says about the server providers.
func (g *Gateway) Public() PublicConfig { return g.reg.PublicConfig() }

// Chat resolves the provider and the model for capability c (chat, translate or summarize)
// and sends the request. It returns the raw response: a stream for req.Stream.
func (g *Gateway) Chat(ctx context.Context, c Capability, providerID string, req ChatRequest) (*ChatResponse, error) {
	switch c {
	case CapChat, CapTranslate, CapSummarize:
	default:
		return nil, fmt.Errorf("%w: capability", ErrInvalidRequest)
	}
	p, model, err := g.reg.ResolveContext(ctx, c, providerID, req.Params.Model)
	if err != nil {
		return nil, err
	}
	req.Params.Model = model
	req.Meta.Capability = c
	return p.Chat(ctx, req)
}

// Models lists the models of a server provider (static list or the cached discovery).
func (g *Gateway) Models(ctx context.Context, providerID string) ([]Model, error) {
	l, err := g.ModelList(ctx, providerID)
	return l.Models, err
}

// ModelList is Models with the source, fetch time and stale flag the REST answer carries.
func (g *Gateway) ModelList(ctx context.Context, providerID string) (ModelList, error) {
	p, _, err := g.reg.Resolve(CapModels, providerID, "")
	if err != nil {
		return ModelList{}, err
	}
	if op, ok := p.(*openAIProvider); ok {
		return op.ModelList(ctx)
	}
	ms, err := p.Models(ctx)
	return ModelList{Models: ms, Source: ModelsSourceUpstream}, err
}

// Transcribe resolves the transcription provider and model and sends the audio.
func (g *Gateway) Transcribe(ctx context.Context, providerID string, req TranscribeRequest) (Transcript, error) {
	p, model, err := g.reg.ResolveContext(ctx, CapTranscribe, providerID, req.Model)
	if err != nil {
		return Transcript{}, err
	}
	req.Model = model
	req.Meta.Capability = CapTranscribe
	return p.Transcribe(ctx, req)
}
