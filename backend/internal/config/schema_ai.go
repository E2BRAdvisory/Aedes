package config

import (
	"encoding/json"
	"fmt"
	"log/slog"
	"maps"
	"net/url"
	"slices"
	"sort"
	"strings"
	"time"
)

// The AI gateway section ([03] section 2.2 and 2.6). It lives in its own file so that it can
// grow without touching schema.go. The reference block, the loading rules (precedence, the
// AEDES_AI_* overrides, the legacy MiroTalk variables) and the validation rules V1-V14 are
// in [03] section 2; the code is in env_ai.go, legacy_ai.go, normalize_ai.go and validate_ai.go.
//
// A *Config that Load returns is immutable: consumers share it (the hot-reload snapshot) and
// must not modify it, or anything reachable from it.

// Capability names ([03] section 2.3).
const (
	AICapChat       = "chat"
	AICapTranslate  = "translate"
	AICapSummarize  = "summarize"
	AICapTranscribe = "transcribe"
	AICapModels     = "models"
)

// BYOKProviderID is the provider id reserved for per-request (BYOK) endpoints: no configured
// provider may use it ([03] V1).
const BYOKProviderID = "custom"

// Chat room-context modes (ai.capabilities.chat.room_context).
const (
	AIRoomContextNone              = "none"
	AIRoomContextThread            = "ai_thread"
	AIRoomContextThreadAndExcerpts = "ai_thread_and_excerpts"
)

// Values of ai.expose_upstream_errors.
const (
	AIExposeNone     = "none"
	AIExposeBYOKOnly = "byok_only"
	AIExposeAll      = "all"
)

var (
	// aiCapabilities is the capability vocabulary.
	aiCapabilities = []string{AICapChat, AICapTranslate, AICapSummarize, AICapTranscribe, AICapModels}
	// aiDefaultProviderCaps applies when a provider omits `capabilities`, so that the example
	// of Context/Analisi.md works as written ([03] section 2.2).
	aiDefaultProviderCaps = []string{AICapChat, AICapSummarize, AICapModels}
	// translateLanguages is the built-in catalogue of [03] section 5.2 (35 codes).
	translateLanguages = []string{
		"ar", "bn", "zh", "zh-TW", "hr", "cs", "da", "nl", "en", "fi", "fr", "de", "el", "he", "hi", "hu", "id", "it",
		"ja", "ko", "no", "fa", "pl", "pt", "ro", "ru", "sr", "sk", "sl", "es", "sv", "th", "tr", "uk", "vi",
	}
)

// TranslateLanguageCodes returns the built-in translation catalogue ([03] section 5.2).
// ai.capabilities.translate.languages may only restrict it (V12).
func TranslateLanguageCodes() []string { return slices.Clone(translateLanguages) }

// AIConfig is the AI gateway section.
type AIConfig struct {
	// Enabled is the master switch: false hides every AI feature.
	Enabled bool `yaml:"enabled"`
	// DefaultProvider is the id of the provider used when a capability names none (V3).
	DefaultProvider string `yaml:"default_provider"`
	// AllowUserCustomProviders is the Analisi.md alias of BYOK.Enabled (V7). After Load it is
	// non-nil and equal to BYOK.Enabled.
	AllowUserCustomProviders *bool `yaml:"allow_user_custom_providers"`
	// RequestTimeoutSeconds is the time-to-first-byte budget towards the upstream.
	RequestTimeoutSeconds int `yaml:"request_timeout_seconds"`
	// MaxStreamSeconds caps one streamed response.
	MaxStreamSeconds int `yaml:"max_stream_seconds"`
	// StreamIdleTimeoutSeconds is the longest gap between two upstream SSE events.
	StreamIdleTimeoutSeconds int `yaml:"stream_idle_timeout_seconds"`
	// MaxContextMessages caps the user/assistant messages forwarded upstream.
	MaxContextMessages int `yaml:"max_context_messages"`
	// MaxMessageChars caps one message after normalization.
	MaxMessageChars int `yaml:"max_message_chars"`
	// MaxMeetingInstructionsChars caps the participant's meeting instructions (prompt tier 3).
	MaxMeetingInstructionsChars int `yaml:"max_meeting_instructions_chars"`
	// LogContent logs prompts and outputs. Forced to false unless AEDES_DEV=1 (V13).
	LogContent bool `yaml:"log_content"`
	// ExposeUpstreamErrors is none, byok_only or all.
	ExposeUpstreamErrors string `yaml:"expose_upstream_errors"`
	// HotReload tells the server wiring to reload the ai block on SIGHUP (see Live).
	HotReload bool `yaml:"hot_reload"`
	// HotReloadPollSeconds adds mtime polling to SIGHUP; 0 is SIGHUP only.
	HotReloadPollSeconds int `yaml:"hot_reload_poll_seconds"`

	BYOK         BYOKConfig       `yaml:"byok"`
	RateLimits   AIRateLimits     `yaml:"rate_limits"`
	Capabilities AICapabilities   `yaml:"capabilities"`
	Providers    []ProviderConfig `yaml:"providers"`
}

// BYOKConfig governs the bring-your-own-key endpoints ("Custom endpoint" tab).
type BYOKConfig struct {
	// Enabled lets users supply base_url + key per request. After Load it is non-nil.
	Enabled *bool `yaml:"enabled"`
	// AllowedBaseURLPatterns restricts BYOK endpoints; empty means any public endpoint (V8).
	AllowedBaseURLPatterns []string `yaml:"allowed_base_url_patterns"`
	// DenyPrivateNetworks rejects loopback/private/link-local/metadata addresses after DNS
	// resolution. Default true; nil means true.
	DenyPrivateNetworks *bool `yaml:"deny_private_networks"`
	// AllowHTTP allows plain-http BYOK endpoints (the key would travel in clear).
	AllowHTTP bool `yaml:"allow_http"`
	// AllowedPorts are the permitted BYOK ports; 80 is added when AllowHTTP is true.
	AllowedPorts []int `yaml:"allowed_ports"`
	// MaxKeyLength bounds the BYOK key.
	MaxKeyLength int `yaml:"max_key_length"`
	// DefaultHeaders are operator-defined headers added to every BYOK upstream request. Their values may carry a
	// credential (a gateway token): every rendering, logging and encoding path shows the names only (HeaderValues).
	DefaultHeaders HeaderValues `yaml:"default_headers"`
	// ModelsProbe lets /test and the custom-models endpoint call GET {base_url}/models.
	// Default true; nil means true.
	ModelsProbe *bool `yaml:"models_probe"`
}

// IsEnabled reports whether BYOK is on (false when unset).
func (b BYOKConfig) IsEnabled() bool { return b.Enabled != nil && *b.Enabled }

// DenyPrivate reports whether private networks are refused (true when unset).
func (b BYOKConfig) DenyPrivate() bool { return b.DenyPrivateNetworks == nil || *b.DenyPrivateNetworks }

// ProbeModels reports whether /models may be probed on a BYOK endpoint (true when unset).
func (b BYOKConfig) ProbeModels() bool { return b.ModelsProbe == nil || *b.ModelsProbe }

// Bucket is a token bucket: Rate events per minute, Burst the bucket size.
type Bucket struct {
	Rate                   float64 `yaml:"rate"`
	Burst                  int     `yaml:"burst"`
	ConcurrentStreams      int     `yaml:"concurrent_streams,omitempty"`
	MaxOutputTokensPerHour int     `yaml:"max_output_tokens_per_hour,omitempty"`
}

// AIRateLimits are the AI gateway limits ([03] section 3.10).
type AIRateLimits struct {
	PerPeer Bucket `yaml:"per_peer"`
	PerRoom Bucket `yaml:"per_room"`
	PerIP   Bucket `yaml:"per_ip"`
	Test    Bucket `yaml:"test"`
}

// AICapabilities groups the per-capability settings.
type AICapabilities struct {
	Chat       ChatCapability       `yaml:"chat"`
	Translate  TranslateCapability  `yaml:"translate"`
	Transcribe TranscribeCapability `yaml:"transcribe"`
	Summarize  SummarizeCapability  `yaml:"summarize"`
}

// CapabilityBase is the part every capability shares.
type CapabilityBase struct {
	Enabled bool `yaml:"enabled"`
	// Provider is a provider id; empty means ai.default_provider.
	Provider string `yaml:"provider"`
	// Model is empty for the provider's default model.
	Model string `yaml:"model"`
}

// ChatCapability configures `@ai` in chat and /api/v1/ai/chat/completions.
type ChatCapability struct {
	CapabilityBase `yaml:",inline"`
	// AllowBroadcast lets "@ai" answers be shared with the whole room.
	AllowBroadcast bool `yaml:"allow_broadcast"`
	// RoomContext is none, ai_thread or ai_thread_and_excerpts.
	RoomContext string `yaml:"room_context"`
	// MaxExcerptMessages is the number of chat excerpt lines a client may attach (max 20,
	// total 16 KiB fixed: [05] R11).
	MaxExcerptMessages int `yaml:"max_excerpt_messages"`
}

// TranslateCapability configures chat translation.
type TranslateCapability struct {
	CapabilityBase  `yaml:",inline"`
	MaxChars        int    `yaml:"max_chars"`
	MaxTokens       int    `yaml:"max_tokens"`
	ReasoningEffort string `yaml:"reasoning_effort"`
	RatePerMinute   int    `yaml:"rate_per_minute"`
	// Languages restricts the catalogue (V12); empty means all of TranslateLanguageCodes.
	Languages []string `yaml:"languages"`
}

// HallucinationFilter drops the stock phrases speech models invent on silence.
type HallucinationFilter struct {
	Enabled               bool     `yaml:"enabled"`
	Phrases               []string `yaml:"phrases"`
	NoSpeechProbThreshold float64  `yaml:"no_speech_prob_threshold"`
	AvgLogprobThreshold   float64  `yaml:"avg_logprob_threshold"`
}

// TranscribeCapability configures speech-to-text.
type TranscribeCapability struct {
	CapabilityBase      `yaml:",inline"`
	Language            string              `yaml:"language"`
	SegmentSeconds      int                 `yaml:"segment_seconds"`
	MaxAudioBytes       int64               `yaml:"max_audio_bytes"`
	TimeoutSeconds      int                 `yaml:"timeout_seconds"`
	RatePerMinute       int                 `yaml:"rate_per_minute"`
	ResponseFormat      string              `yaml:"response_format"`
	HallucinationFilter HallucinationFilter `yaml:"hallucination_filter"`
}

// SummarizeCapability configures the meeting summarizer.
type SummarizeCapability struct {
	CapabilityBase   `yaml:",inline"`
	MaxInputChars    int  `yaml:"max_input_chars"`
	MaxChunks        int  `yaml:"max_chunks"`
	MaxTokens        int  `yaml:"max_tokens"`
	PresenterOnly    bool `yaml:"presenter_only"`
	RatePer10Minutes int  `yaml:"rate_per_10_minutes"`
}

// ProviderTLS holds the per-provider TLS options.
type ProviderTLS struct {
	CAFile             string `yaml:"ca_file"`
	InsecureSkipVerify bool   `yaml:"insecure_skip_verify"`
}

// ProviderConfig is one server-side OpenAI-compatible provider. Server providers are
// operator-authored and trusted: the SSRF guard does not apply to them ([03] section 3.3).
type ProviderConfig struct {
	// ID matches ^[a-z0-9][a-z0-9-]{0,62}$, is unique and never "custom" (V1).
	ID   string `yaml:"id"`
	Name string `yaml:"name"`
	// BaseURL is absolute http(s) without userinfo or fragment; Load trims a trailing "/" (V2).
	BaseURL string `yaml:"base_url"`
	// APIKey is the upstream key. When api_key_file is used Load reads the file into APIKey,
	// so consumers only ever look here.
	APIKey Secret `yaml:"api_key"`
	// APIKeyFile is a path (Docker/Kubernetes secret); exclusive with api_key (V6).
	APIKeyFile string `yaml:"api_key_file"`
	// DefaultModel is required (V5).
	DefaultModel string `yaml:"default_model"`
	// Models is a static allowlist; empty means discovery through GET /models.
	Models []string `yaml:"models"`
	// AllowAnyModel lets requests name models outside Models/discovery.
	AllowAnyModel bool   `yaml:"allow_any_model"`
	SystemPrompt  string `yaml:"system_prompt"`
	// ExtraHeaders are sent upstream; the values are secrets (redacted), the names are checked (V11).
	ExtraHeaders map[string]Secret `yaml:"extra_headers"`
	// Timeout overrides ai.request_timeout_seconds; zero inherits it.
	Timeout Duration `yaml:"timeout"`
	// MaxTokens is both the cap and the default.
	MaxTokens int `yaml:"max_tokens"`
	// Temperature and TopP are sent only when set.
	Temperature *float64 `yaml:"temperature"`
	TopP        *float64 `yaml:"top_p"`
	// ReasoningEffort is sent only when non-empty.
	ReasoningEffort string `yaml:"reasoning_effort"`
	// TokenParam is max_tokens or max_completion_tokens.
	TokenParam   string      `yaml:"token_param"`
	Capabilities []string    `yaml:"capabilities"`
	TLS          ProviderTLS `yaml:"tls"`
}

// HasCapability reports whether the provider declares c. An empty list means the default set.
func (p *ProviderConfig) HasCapability(c string) bool {
	if len(p.Capabilities) == 0 {
		return slices.Contains(aiDefaultProviderCaps, c)
	}
	return slices.Contains(p.Capabilities, c)
}

// Provider returns a deep copy of the configured provider with the given id. The copy shares
// nothing with the (shared, read-only) snapshot: modifying it, its slices or its maps never
// changes the configuration other goroutines read.
func (a *AIConfig) Provider(id string) (ProviderConfig, bool) {
	for i := range a.Providers {
		if a.Providers[i].ID == id {
			return a.Providers[i].Clone(), true
		}
	}
	return ProviderConfig{}, false
}

// Clone returns a deep copy: Models, Capabilities, ExtraHeaders and the optional numbers are
// not shared with the receiver.
func (p ProviderConfig) Clone() ProviderConfig {
	c := p
	c.Models = slices.Clone(p.Models)
	c.Capabilities = slices.Clone(p.Capabilities)
	c.ExtraHeaders = maps.Clone(p.ExtraHeaders)
	if p.Temperature != nil {
		t := *p.Temperature
		c.Temperature = &t
	}
	if p.TopP != nil {
		t := *p.TopP
		c.TopP = &t
	}
	return c
}

// RedactedBaseURL is the base URL as it may appear in logs: scheme, host and path only. The
// userinfo, the query (some gateways take the key there) and the fragment are dropped. It
// returns "" when the URL does not parse, and never echoes the input.
func (p *ProviderConfig) RedactedBaseURL() string {
	u, err := url.Parse(p.BaseURL)
	if err != nil || u.Host == "" {
		return ""
	}
	return (&url.URL{Scheme: u.Scheme, Host: u.Host, Path: u.Path}).String()
}

// providerView has the fields of ProviderConfig and none of its methods, so that the
// redacting renderings below can format it without recursing.
type providerView ProviderConfig

func (p ProviderConfig) redactedView() providerView {
	v := providerView(p)
	v.BaseURL = p.RedactedBaseURL()
	return v
}

// String implements fmt.Stringer (%v, %+v): the query of base_url is dropped and Secret
// fields redact themselves.
func (p ProviderConfig) String() string { return fmt.Sprintf("%+v", p.redactedView()) }

// GoString implements fmt.GoStringer (%#v).
func (p ProviderConfig) GoString() string { return fmt.Sprintf("%#v", p.redactedView()) }

// MarshalJSON implements json.Marshaler without the query of base_url.
func (p ProviderConfig) MarshalJSON() ([]byte, error) {
	b, err := json.Marshal(p.redactedView())
	if err != nil {
		return nil, fmt.Errorf("marshal provider: %w", err)
	}
	return b, nil
}

// MarshalYAML implements yaml.Marshaler without the query of base_url.
func (p ProviderConfig) MarshalYAML() (any, error) { return p.redactedView(), nil }

// CapabilityProviderID returns the provider id serving capability c: the capability's own
// `provider`, or ai.default_provider when that is empty. It returns "" for an unknown capability.
func (a *AIConfig) CapabilityProviderID(c string) string {
	var id string
	switch c {
	case AICapChat:
		id = a.Capabilities.Chat.Provider
	case AICapTranslate:
		id = a.Capabilities.Translate.Provider
	case AICapSummarize:
		id = a.Capabilities.Summarize.Provider
	case AICapTranscribe:
		id = a.Capabilities.Transcribe.Provider
	case AICapModels:
		// no dedicated setting: models are listed per provider
	default:
		return ""
	}
	if id == "" {
		return a.DefaultProvider
	}
	return id
}

// ProviderTimeout is the time-to-first-byte budget for p: its own timeout, else the global one.
func (a *AIConfig) ProviderTimeout(p ProviderConfig) time.Duration {
	if p.Timeout > 0 {
		return p.Timeout.Std()
	}
	return time.Duration(a.RequestTimeoutSeconds) * time.Second
}

// defaultAI returns the built-in AI configuration. Every value cites [03] section 2.2;
// TestLoadDefaultsFollowSpec pins them. Where the reference block is silent the default is
// the conservative one: the gateway is off, BYOK is off, no provider is configured.
func defaultAI() AIConfig {
	deny, probe := true, true
	return AIConfig{
		RequestTimeoutSeconds:       60,
		MaxStreamSeconds:            300,
		StreamIdleTimeoutSeconds:    60,
		MaxContextMessages:          20,
		MaxMessageChars:             8000,
		MaxMeetingInstructionsChars: 2000,
		ExposeUpstreamErrors:        AIExposeBYOKOnly,
		BYOK: BYOKConfig{
			DenyPrivateNetworks: &deny,
			AllowedPorts:        []int{443},
			MaxKeyLength:        512,
			ModelsProbe:         &probe,
		},
		RateLimits: AIRateLimits{
			PerPeer: Bucket{Rate: 6, Burst: 3, ConcurrentStreams: 2},
			PerRoom: Bucket{Rate: 60, Burst: 10, ConcurrentStreams: 4, MaxOutputTokensPerHour: 200000},
			PerIP:   Bucket{Rate: 30, Burst: 10},
			Test:    Bucket{Rate: 5, Burst: 2},
		},
		Capabilities: AICapabilities{
			Chat: ChatCapability{
				CapabilityBase:     CapabilityBase{Enabled: true},
				AllowBroadcast:     true,
				RoomContext:        AIRoomContextThread,
				MaxExcerptMessages: 20, // [05] R11
			},
			Translate: TranslateCapability{MaxChars: 1000, MaxTokens: 1000, ReasoningEffort: "none", RatePerMinute: 20},
			Transcribe: TranscribeCapability{
				CapabilityBase: CapabilityBase{Model: "whisper-1"},
				SegmentSeconds: 3,
				MaxAudioBytes:  26214400,
				TimeoutSeconds: 30,
				RatePerMinute:  40,
				ResponseFormat: "verbose_json",
				HallucinationFilter: HallucinationFilter{
					Enabled:               true,
					NoSpeechProbThreshold: 0.6,
					AvgLogprobThreshold:   -0.4,
				},
			},
			Summarize: SummarizeCapability{
				CapabilityBase:   CapabilityBase{Enabled: true},
				MaxInputChars:    120000,
				MaxChunks:        4,
				MaxTokens:        2000,
				PresenterOnly:    true,
				RatePer10Minutes: 3,
			},
		},
	}
}

// HeaderValues are HTTP header values by name (ai.byok.default_headers). A value may be a credential, so, like
// Secret, the type redacts itself in every formatting path (%v, %+v, %#v, %s), in JSON and YAML and as a log value:
// the names stay (they tell an operator what is configured), the values never appear. Reading a value is an
// ordinary map access, and the type decodes from YAML as the plain map it is.
type HeaderValues map[string]string

func (h HeaderValues) names() []string {
	out := make([]string, 0, len(h))
	for n := range h {
		out = append(out, n)
	}
	sort.Strings(out)
	return out
}

func (h HeaderValues) redacted() map[string]string {
	if h == nil {
		return nil
	}
	out := make(map[string]string, len(h))
	for n := range h {
		out[n] = redacted
	}
	return out
}

// String implements fmt.Stringer (%v, %+v, %s).
func (h HeaderValues) String() string {
	parts := make([]string, 0, len(h))
	for _, n := range h.names() {
		parts = append(parts, n+":"+redacted)
	}
	return "map[" + strings.Join(parts, " ") + "]"
}

// GoString implements fmt.GoStringer (%#v).
func (h HeaderValues) GoString() string { return fmt.Sprintf("config.HeaderValues(%#v)", h.redacted()) }

// MarshalJSON implements json.Marshaler.
func (h HeaderValues) MarshalJSON() ([]byte, error) {
	b, err := json.Marshal(h.redacted())
	if err != nil {
		return nil, fmt.Errorf("marshal header values: %w", err)
	}
	return b, nil
}

// MarshalYAML implements yaml.Marshaler.
func (h HeaderValues) MarshalYAML() (any, error) { return h.redacted(), nil }

// LogValue implements slog.LogValuer.
func (h HeaderValues) LogValue() slog.Value { return slog.StringValue(h.String()) }
