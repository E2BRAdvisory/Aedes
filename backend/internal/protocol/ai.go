package protocol

import (
	"mime"
	"slices"
	"strings"
)

// AI payloads (02 section 5.17, R11). Broadcast "@ai" goes over the WebSocket
// (ai.request, ai.chunk, ai.done, ai.error); private "@ai" and BYOK keys exist
// only on the REST SSE path and never in these messages. The system prompt is
// server-side: nothing here lets a client inject a "system" message.

// AI limits.
const (
	AIPromptMaxLen           = 8000     // code points
	AIExcerptLineMaxLen      = 2000     // code points per excerpt line
	AIExcerptLinesMaxDefault = 20       // ai.capabilities.chat.max_excerpt_messages default
	AIExcerptMaxBytes        = 16 << 10 // total UTF-8 bytes of the excerpt text
	AIProviderIDMaxLen       = 64
	AIModelMaxLen            = 128
	AITokensMax              = 8192
	AITemperatureMax         = 2

	TranslateCharsMaxDefault = 1000 // features.translation.maxChars default
	// TranscribeAudioMaxChars bounds the base64 audio field: 1 MiB of base64 is
	// 768 KiB of audio, the per-type envelope limit of transcribe.request.
	TranscribeAudioMaxChars = 1 << 20
	TranscribeDurationMaxMs = 30000
)

// TranslateLangCodePattern is the shape of a catalogue language code
// (translate.request targetLanguage, transcribe.request language): a 2-3 letter
// primary subtag and up to three further alphanumeric subtags of 2-8 characters
// ("en", "pt-BR", "zh-Hant-TW"), at most BCP47TagMaxLen bytes. 02 section 4.2
// names the codes of features.translation.languages "BCP 47-ish catalogue
// code[s]", a closed configured set whose membership the hub checks, so the shape
// is a pre-filter and is deliberately narrower than BCP47TagPattern.
//
// Two grammars exist because the specification names two concepts: a BCP-47 tag
// of the speaker's language (caption.request_start language, SpeechBody.lang,
// DCSpeech.lang, session.hello locale: IsBCP47Tag, on the relay and on the
// DataChannel alike) and a catalogue code (this one). Every catalogue code is a
// BCP-47 tag; the reverse does not hold.
const TranslateLangCodePattern = `^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,3}$`

// IsTranslateLangCode reports whether s matches TranslateLangCodePattern.
func IsTranslateLangCode(s string) bool {
	if len(s) < 2 || len(s) > BCP47TagMaxLen {
		return false
	}
	for i, part := range strings.Split(s, "-") {
		switch {
		case i == 0:
			if len(part) < 2 || len(part) > 3 || !allBytes(part, func(c byte) bool { return isAlnum(c) && !isDigit(c) }) {
				return false
			}
		case i > 3 || len(part) < 2 || len(part) > 8 || !allBytes(part, isAlnum):
			return false
		}
	}
	return true
}

// TranscribeMimeTypes is the closed set of accepted audio base types (03
// section 5.3). Read-only. A request may carry media-type parameters, as
// MediaRecorder.mimeType does ("audio/webm;codecs=opus"); the base type is
// what is checked and forwarded.
var TranscribeMimeTypes = []string{"audio/webm", "audio/ogg", "audio/mp4", "audio/mpeg", "audio/wav", "audio/x-wav"}

// TranscribeMimeMaxLen bounds the mimeType field before it is parsed.
const TranscribeMimeMaxLen = 128

// AICapability selects how the prompt is used.
type AICapability string

// AI capabilities.
const (
	AICapabilityChat      AICapability = "chat" // default
	AICapabilitySummarize AICapability = "summarize"
)

// AIFinishReason is why a stream ended.
type AIFinishReason string

// Finish reasons.
const (
	AIFinishStop          AIFinishReason = "stop"
	AIFinishLength        AIFinishReason = "length"
	AIFinishContentFilter AIFinishReason = "content_filter"
)

// AIParams are optional sampling parameters.
type AIParams struct {
	Temperature *float64 `json:"temperature,omitempty"` // 0..2
	MaxTokens   *int     `json:"maxTokens,omitempty"`   // 1..8192 (capped by the provider config)
}

// AIExcerptLine is one line of client-attached context (untrusted).
type AIExcerptLine struct {
	PeerID string `json:"peerId"` // author's peerId; the hub resolves the display name, never the client
	Text   string `json:"text"`   // up to 2000 code points
	At     int64  `json:"at"`     // unix ms
}

// AIRequest asks for a broadcast AI answer (C to S, request).
type AIRequest struct {
	RequestID  string          `json:"requestId,omitempty"`  // optional; when present it MUST equal the envelope id (checked by the router)
	Prompt     string          `json:"prompt"`               // 1..8000 code points
	Capability AICapability    `json:"capability,omitempty"` // chat (default) | summarize (excerpt = captions)
	ProviderID string          `json:"providerId,omitempty"` // up to 64; default = the policy default broadcast provider
	Model      string          `json:"model,omitempty"`      // up to 128; must be allowed for that provider
	Excerpt    []AIExcerptLine `json:"excerpt,omitempty"`    // up to 20 lines (configurable), 16 KiB; untrusted
	Params     *AIParams       `json:"params,omitempty"`
}

// Validate checks the request with the default excerpt line limit.
func (r *AIRequest) Validate(v *Validator) error {
	return r.ValidateMax(v, AIExcerptLinesMaxDefault)
}

// ValidateMax checks the request; maxExcerptLines is
// ai.capabilities.chat.max_excerpt_messages. The prompt is normalised
// (multi-line, 1..8000 code points); providerId and model are printable ASCII
// without spaces within their length limits; the excerpt has at most
// maxExcerptLines lines (counted before any line is looked at), each a peerId, a
// normalised text of at most 2000 code points and a timestamp, and at most
// 16 KiB of text in total; temperature is 0..2 and maxTokens 1..8192. Excess is
// protocol.invalid_payload.
func (r *AIRequest) ValidateMax(v *Validator, maxExcerptLines int) error {
	if r.RequestID != "" {
		if err := v.UUIDv7("requestId", r.RequestID); err != nil {
			return err
		}
	}
	var err error
	if r.Prompt, err = v.Text("prompt", r.Prompt, TextOpts{Min: 1, Max: AIPromptMaxLen, Multiline: true}); err != nil {
		return err
	}
	if r.Capability != "" && r.Capability != AICapabilityChat && r.Capability != AICapabilitySummarize {
		return v.Fail("capability", "value not allowed")
	}
	if err := validToken(v, "providerId", r.ProviderID, AIProviderIDMaxLen); err != nil {
		return err
	}
	if err := validToken(v, "model", r.Model, AIModelMaxLen); err != nil {
		return err
	}
	if err := v.Count("excerpt", len(r.Excerpt), 0, maxExcerptLines); err != nil {
		return err
	}
	total := 0
	for i := range r.Excerpt {
		l := &r.Excerpt[i]
		lv := v.At("excerpt").AtIndex(i)
		if err := lv.UUIDv7("peerId", l.PeerID); err != nil {
			return err
		}
		if l.Text, err = lv.Text("text", l.Text, TextOpts{Max: AIExcerptLineMaxLen, Multiline: true}); err != nil {
			return err
		}
		if err := lv.Int("at", l.At, 0, maxSafeInteger); err != nil {
			return err
		}
		if total += len(l.Text); total > AIExcerptMaxBytes {
			return v.Fail("excerpt", "excerpt too large")
		}
	}
	if p := r.Params; p != nil {
		pv := v.At("params")
		if p.Temperature != nil {
			if err := pv.Float("temperature", *p.Temperature, 0, AITemperatureMax); err != nil {
				return err
			}
		}
		if p.MaxTokens != nil {
			if err := pv.Int("maxTokens", int64(*p.MaxTokens), 1, AITokensMax); err != nil {
				return err
			}
		}
	}
	return nil
}

// validToken checks an optional identifier-like string: at most limit bytes of printable ASCII without spaces.
func validToken(v *Validator, name, s string, limit int) error {
	if s != "" && (len(s) > limit || !printableASCII(s)) {
		return v.Fail(name, "invalid identifier")
	}
	return nil
}

// AIRequestResult is the ack result of ai.request, sent before the first chunk (S to C).
type AIRequestResult struct {
	RequestID  string `json:"requestId"`
	ProviderID string `json:"providerId"`
	Model      string `json:"model"`
}

// AICancel cancels an in-flight broadcast request (C to S, request).
type AICancel struct {
	RequestID string `json:"requestId"`
}

// Validate checks that requestId is a UUIDv7.
func (c *AICancel) Validate(v *Validator) error { return v.UUIDv7("requestId", c.RequestID) }

// AIChunk is one piece of a streamed answer (S to all, including the requester).
// Seq starts at 0 and is contiguous; the seq 0 chunk also carries the question header.
type AIChunk struct {
	RequestID   string `json:"requestId"`
	Seq         int    `json:"seq"`
	Delta       string `json:"delta"`
	RequestedBy string `json:"requestedBy"`
	// Present only on the first chunk (Seq == 0):
	RequesterName string `json:"requesterName,omitempty"` // display name resolved by the hub
	ProviderName  string `json:"providerName,omitempty"`  // AIPolicyProvider.Name
	Model         string `json:"model,omitempty"`
	Prompt        string `json:"prompt,omitempty"` // the prompt as accepted (normalised)
}

// AIUsage is the token accounting of an answer.
type AIUsage struct {
	PromptTokens     int `json:"promptTokens"`
	CompletionTokens int `json:"completionTokens"`
}

// AIDone ends a stream and carries the full text (S to all, including the requester).
type AIDone struct {
	RequestID    string         `json:"requestId"`
	FinishReason AIFinishReason `json:"finishReason"`
	Text         string         `json:"text"`
	Usage        *AIUsage       `json:"usage,omitempty"`
	RequestedBy  string         `json:"requestedBy"`
}

// AIError ends a stream with an error (S to all, including the requester).
type AIError struct {
	RequestID   string    `json:"requestId"`
	Code        ErrorCode `json:"code"`
	Message     string    `json:"message"`
	RequestedBy string    `json:"requestedBy"`
}

// AIPolicyProvider is a provider usable for broadcast. It never carries a key.
type AIPolicyProvider struct {
	ID           string   `json:"id"`
	Name         string   `json:"name"`
	DefaultModel string   `json:"defaultModel"`
	Models       []string `json:"models"`
}

// AIPolicy is the room AI policy (S to C, in room.joined and as a push).
type AIPolicy struct {
	Enabled            bool               `json:"enabled"`
	BroadcastAllowed   bool               `json:"broadcastAllowed"`
	BroadcastProviders []AIPolicyProvider `json:"broadcastProviders"` // server-configured only, no keys
	PrivateAllowed     bool               `json:"privateAllowed"`     // REST SSE path available
	BYOKAllowed        bool               `json:"byokAllowed"`        // REST only
}

// TranslateRequest translates a text (C to S, request).
type TranslateRequest struct {
	Text           string `json:"text"`
	TargetLanguage string `json:"targetLanguage"` // a code of features.translation.languages
}

// Validate checks the request with TranslateCharsMaxDefault.
func (r *TranslateRequest) Validate(v *Validator) error {
	return r.ValidateMax(v, TranslateCharsMaxDefault)
}

// ValidateMax checks the request; maxChars is features.translation.maxChars.
// The text is normalised (multi-line); empty is translate.empty, longer than
// maxChars is rejected. targetLanguage must match TranslateLangCodePattern;
// membership in the configured catalogue is the hub's check
// (translate.unsupported_language).
func (r *TranslateRequest) ValidateMax(v *Validator, maxChars int) error {
	text, err := v.Text("text", r.Text, TextOpts{Max: maxChars, Multiline: true})
	if err != nil {
		return err
	}
	if text == "" {
		return NewError(CodeTranslateEmpty, v.pointer("text"), "text is required")
	}
	r.Text = text
	if !IsTranslateLangCode(r.TargetLanguage) {
		return v.Fail("targetLanguage", "invalid language code")
	}
	return nil
}

// TranslateResult is the ack result of translate.request (S to C).
type TranslateResult struct {
	Text           string `json:"text"`
	TargetLanguage string `json:"targetLanguage"`
}

// TranscribeRequest transcribes a short audio segment (C to S, request).
type TranscribeRequest struct {
	Audio      string `json:"audio"` // standard base64 of the segment
	MimeType   string `json:"mimeType"`
	Language   string `json:"language,omitempty"`
	DurationMs int    `json:"durationMs"`
}

// Validate checks that audio is non-empty standard base64 of at most 1 MiB of
// characters (checked without decoding or allocating), mimeType is one of
// TranscribeMimeTypes once its parameters are parsed off (mime.ParseMediaType;
// MimeType is replaced by the base type; both failures are
// transcribe.bad_audio), language, when
// present, matches TranslateLangCodePattern, and durationMs is 0..30000.
func (r *TranscribeRequest) Validate(v *Validator) error {
	if len(r.Audio) > TranscribeAudioMaxChars {
		return NewError(CodeProtocolTooLarge, v.pointer("audio"), "audio too large")
	}
	if !validBase64Std(r.Audio) {
		return NewError(CodeTranscribeBadAudio, v.pointer("audio"), "audio must be standard base64")
	}
	if len(r.MimeType) > TranscribeMimeMaxLen {
		return NewError(CodeTranscribeBadAudio, v.pointer("mimeType"), "audio type not supported")
	}
	base, _, err := mime.ParseMediaType(r.MimeType)
	if err != nil || !slices.Contains(TranscribeMimeTypes, base) {
		return NewError(CodeTranscribeBadAudio, v.pointer("mimeType"), "audio type not supported")
	}
	r.MimeType = base
	if r.Language != "" && !IsTranslateLangCode(r.Language) {
		return v.Fail("language", "invalid language code")
	}
	return v.Int("durationMs", int64(r.DurationMs), 0, TranscribeDurationMaxMs)
}

// TranscribeResult is the ack result of transcribe.request (S to C).
type TranscribeResult struct {
	Text     string `json:"text"`
	Language string `json:"language"`
}

// Validate checks what 02 section 5.17 writes down: the provider list and the
// model list of every provider are arrays (a nil slice would encode as null).
// The provider names are operator configuration (a LiteLLM alias may hold a
// space, a model name comes from the upstream /models), so Validate does not
// restrict them; see CheckInvariants.
func (p *AIPolicy) Validate(v *Validator) error {
	if err := validateRequiredList(v, "broadcastProviders", p.BroadcastProviders == nil); err != nil {
		return err
	}
	for i := range p.BroadcastProviders {
		if err := validateRequiredList(v.At("broadcastProviders").AtIndex(i), "models", p.BroadcastProviders[i].Models == nil); err != nil {
			return err
		}
	}
	return nil
}

// CheckInvariants adds the derived rules: a provider has an id of at most
// AIProviderIDMaxLen bytes of printable ASCII (the limit that ai.request applies to
// providerId, which must be able to name it), and a default model and models of
// at most AIModelMaxLen bytes. Model names may contain spaces, so only the length
// and the absence of control characters are checked for them.
func (p *AIPolicy) CheckInvariants(v *Validator) error {
	for i := range p.BroadcastProviders {
		pr, pv := &p.BroadcastProviders[i], v.At("broadcastProviders").AtIndex(i)
		if pr.ID == "" {
			return pv.Fail("id", "id required")
		}
		if err := validToken(pv, "id", pr.ID, AIProviderIDMaxLen); err != nil {
			return err
		}
		if err := validateModelName(pv, "defaultModel", pr.DefaultModel); err != nil {
			return err
		}
		for j, m := range pr.Models {
			if err := validateModelName(pv.At("models").AtIndex(j), "", m); err != nil {
				return err
			}
		}
	}
	return nil
}

// validateModelName bounds a model name by AIModelMaxLen bytes and refuses control characters.
func validateModelName(v *Validator, name, s string) error {
	if len(s) > AIModelMaxLen || hasControl(s) {
		return v.Fail(name, "invalid model name")
	}
	return nil
}
