package config

import (
	"fmt"
	"net"
	"net/textproto"
	"regexp"
	"slices"
	"sort"
	"strings"
)

// Validation rules V1-V14 of the AI section ([03] section 2.5). Error and warning messages
// name the key and the rule, never a value: a key, URL or header value may be a secret.
// V13 (log_content) needs the environment and lives in normalize_ai.go.

// Error codes of [03] section 2.5.
const (
	codeAIIDInvalid       = "ai.provider.id_invalid"
	codeAIIDDuplicate     = "ai.provider.id_duplicate"
	codeAIIDReserved      = "ai.provider.id_reserved"
	codeAIBaseURLInvalid  = "ai.provider.base_url_invalid"
	codeAIDefaultProvider = "ai.default_provider_unknown"
	codeAICapProvider     = "ai.capability.provider_mismatch"
	codeAIDefaultModel    = "ai.provider.default_model_invalid"
	codeAIKeyConflict     = "ai.provider.key_conflict"
	codeAIBYOKConflict    = "ai.byok.conflict"
	codeAIBYOKPattern     = "ai.byok.pattern_invalid"
	codeAIRange           = "ai.range"
	codeAIEnum            = "ai.enum"
	codeAIHeader          = "ai.provider.header_forbidden"
	codeAILanguage        = "ai.translate.language_unknown"
)

var (
	aiProviderIDRe     = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,62}$`)
	aiReasoningEfforts = []string{"", "none", "minimal", "low", "medium", "high", "xhigh", "max"}
	aiTokenParams      = []string{"", "max_tokens", "max_completion_tokens"}
	aiExposeModes      = []string{AIExposeNone, AIExposeBYOKOnly, AIExposeAll}
	aiRoomContexts     = []string{AIRoomContextNone, AIRoomContextThread, AIRoomContextThreadAndExcerpts}
	aiResponseFormats  = []string{"json", "text", "srt", "verbose_json", "vtt"}
	aiHostLabelRe      = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]*[a-z0-9])?$`)

	// aiForbiddenHeaders (lower-case) may not be set through extra_headers/default_headers:
	// hop-by-hop headers, the ones the HTTP client owns, and Authorization (use api_key).
	aiForbiddenHeaders = []string{
		"connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection",
		"te", "trailer", "transfer-encoding", "upgrade", "host", "content-length", "authorization",
	}
)

func (v *validator) errc(p, code, format string, args ...any) {
	v.errs = append(v.errs, &FieldError{Path: p, Code: code, Msg: fmt.Sprintf(format, args...)})
}

func (v *validator) aiRange(p string, n, lo, hi int) {
	if n < lo || n > hi {
		v.errc(p, codeAIRange, "must be between %d and %d (got %d)", lo, hi, n)
	}
}

func (v *validator) aiEnum(p, val string, allowed []string) {
	if !slices.Contains(allowed, val) {
		quoted := make([]string, 0, len(allowed))
		for _, a := range allowed {
			quoted = append(quoted, fmt.Sprintf("%q", a))
		}
		v.errc(p, codeAIEnum, "must be one of %s", strings.Join(quoted, ", "))
	}
}

func (v *validator) ai(c *Config) {
	a := &c.AI

	v.aiRange("ai.request_timeout_seconds", a.RequestTimeoutSeconds, 1, 600)
	v.aiRange("ai.stream_idle_timeout_seconds", a.StreamIdleTimeoutSeconds, 1, 600)
	v.aiRange("ai.max_stream_seconds", a.MaxStreamSeconds, 1, 86400)
	if a.MaxStreamSeconds < a.RequestTimeoutSeconds {
		v.errc("ai.max_stream_seconds", codeAIRange, "must be at least request_timeout_seconds (%d)", a.RequestTimeoutSeconds)
	}
	v.aiRange("ai.max_context_messages", a.MaxContextMessages, 0, 100)
	v.aiRange("ai.max_message_chars", a.MaxMessageChars, 1, 1_000_000)
	v.aiRange("ai.max_meeting_instructions_chars", a.MaxMeetingInstructionsChars, 0, 100_000)
	v.aiRange("ai.hot_reload_poll_seconds", a.HotReloadPollSeconds, 0, 86400)
	v.aiEnum("ai.expose_upstream_errors", a.ExposeUpstreamErrors, aiExposeModes)

	v.aiBYOK(a)
	v.aiRateLimits(a)
	v.aiCapabilities(a)
	v.aiProviders(a)
	if a.Enabled {
		v.aiReferences(a)
	}
}

// aiBYOK checks V7, V8, V14 and the BYOK numbers and headers.
func (v *validator) aiBYOK(a *AIConfig) {
	b := &a.BYOK
	// V7: the two spellings of the switch may not disagree.
	if a.AllowUserCustomProviders != nil && b.Enabled != nil && *a.AllowUserCustomProviders != *b.Enabled {
		v.errc("ai.allow_user_custom_providers", codeAIBYOKConflict,
			"disagrees with ai.byok.enabled; it is an alias of it, set only one")
	}
	v.aiRange("ai.byok.max_key_length", b.MaxKeyLength, 1, 4096)
	for i, port := range b.AllowedPorts {
		v.aiRange(fmt.Sprintf("ai.byok.allowed_ports[%d]", i), port, 1, 65535)
	}
	// V8
	for i, pat := range b.AllowedBaseURLPatterns {
		if why := checkBYOKPattern(pat, b.AllowHTTP); why != "" {
			v.errc(fmt.Sprintf("ai.byok.allowed_base_url_patterns[%d]", i), codeAIBYOKPattern, "%s", why)
		}
	}
	// V11 also covers the operator headers added to BYOK requests.
	names := make([]string, 0, len(b.DefaultHeaders))
	for n := range b.DefaultHeaders {
		names = append(names, n)
	}
	v.aiHeaders("ai.byok.default_headers", names, func(n string) string { return b.DefaultHeaders[n] })
	for _, n := range names {
		if looksLikeCredentialHeader(n) && !slices.Contains(aiForbiddenHeaders, strings.ToLower(n)) {
			v.warnf(joinPath("ai.byok.default_headers", n), "the name looks like a credential: default_headers go to every custom endpoint a user names (their values are redacted in dumps and logs, but a credential for one upstream belongs in that provider's extra_headers)")
		}
	}
	// V14
	if b.AllowHTTP {
		v.warnf("ai.byok.allow_http", "BYOK over plain http sends users' API keys in clear text")
	}
	if !b.DenyPrivate() {
		v.warnf("ai.byok.deny_private_networks", "BYOK endpoints may reach private networks (loopback, RFC 1918, link-local, cloud metadata): SSRF exposure")
	}
}

// checkBYOKPattern validates scheme://host[:port][/path] where "*" is a whole host label and
// "**" is the last path segment. It returns "" when the pattern is valid.
func checkBYOKPattern(pat string, allowHTTP bool) string {
	const shape = "must look like scheme://host[:port][/path]"
	scheme, rest, ok := strings.Cut(pat, "://")
	if !ok || rest == "" {
		return shape
	}
	switch strings.ToLower(scheme) {
	case "https":
	case "http":
		if !allowHTTP {
			return "scheme http needs ai.byok.allow_http"
		}
	default:
		return "scheme must be https (or http with ai.byok.allow_http)"
	}
	hostport, path, _ := strings.Cut(rest, "/")
	if strings.ContainsAny(pat, "?#@ \t\r\n") {
		return "must not contain userinfo, a query, a fragment or spaces"
	}
	host := hostport
	if strings.Contains(hostport, ":") {
		h, port, err := net.SplitHostPort(hostport)
		if err != nil {
			return shape
		}
		host = h
		if n, perr := parsePort(port); perr != nil || n < 1 || n > 65535 {
			return "invalid port"
		}
	}
	if host == "" {
		return shape
	}
	allWild := true
	for _, label := range strings.Split(strings.ToLower(host), ".") {
		switch {
		case label == "**":
			return "** is only valid at the end of the path"
		case label == "*":
		case aiHostLabelRe.MatchString(label):
			allWild = false
		default:
			return "invalid host (a wildcard * must be a whole DNS label)"
		}
	}
	if allWild {
		return "the host needs at least one fixed label"
	}
	if len(path) > 512 {
		return "path is longer than 512 characters"
	}
	if path != "" {
		segs := strings.Split(path, "/")
		for i, seg := range segs {
			if strings.Contains(seg, "*") && (seg != "**" || i != len(segs)-1) {
				return "only ** as the last path segment is a path wildcard"
			}
		}
	}
	return ""
}

// aiHeaders implements V11 for a header map: valid and allowed names, no CR/LF/NUL in values.
func (v *validator) aiHeaders(p string, names []string, value func(string) string) {
	sort.Strings(names)
	seen := make(map[string]string, len(names))
	for _, n := range names {
		hp := joinPath(p, n)
		canon := strings.ToLower(n)
		switch {
		case !validHeaderName(n):
			v.errc(hp, codeAIHeader, "not a valid HTTP header name")
			continue
		case slices.Contains(aiForbiddenHeaders, canon):
			if canon == "authorization" {
				v.errc(hp, codeAIHeader, "Authorization is set from api_key, not from headers")
			} else {
				v.errc(hp, codeAIHeader, "this header is managed by the HTTP client and cannot be set")
			}
		}
		if other, dup := seen[canon]; dup {
			v.errc(hp, codeAIHeader, "duplicates the header %q (names are case-insensitive)", other)
		} else {
			seen[canon] = textproto.CanonicalMIMEHeaderKey(n)
		}
		if strings.ContainsAny(value(n), "\r\n\x00") {
			v.errc(hp, codeAIHeader, "the value contains CR, LF or NUL")
		}
	}
}

// looksLikeCredentialHeader reports a header name that suggests it carries a secret.
func looksLikeCredentialHeader(n string) bool {
	l := strings.ToLower(n)
	for _, w := range []string{"authorization", "api-key", "apikey", "cookie", "token", "secret", "password"} {
		if strings.Contains(l, w) {
			return true
		}
	}
	return false
}

// validHeaderName reports whether n is an RFC 9110 token.
func validHeaderName(n string) bool {
	if n == "" {
		return false
	}
	for i := range len(n) {
		c := n[i]
		if c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.IndexByte("!#$%&'*+-.^_`|~", c) >= 0 {
			continue
		}
		return false
	}
	return true
}

func (v *validator) aiBucket(p string, b Bucket) {
	if b.Rate <= 0 || b.Rate > 1_000_000 {
		v.errc(p+".rate", codeAIRange, "must be greater than 0 and at most 1000000 events per minute")
	}
	v.aiRange(p+".burst", b.Burst, 1, 1_000_000)
	v.aiRange(p+".concurrent_streams", b.ConcurrentStreams, 0, 1000)
	v.aiRange(p+".max_output_tokens_per_hour", b.MaxOutputTokensPerHour, 0, 1_000_000_000)
}

func (v *validator) aiRateLimits(a *AIConfig) {
	r := &a.RateLimits
	v.aiBucket("ai.rate_limits.per_peer", r.PerPeer)
	v.aiBucket("ai.rate_limits.per_room", r.PerRoom)
	v.aiBucket("ai.rate_limits.per_ip", r.PerIP)
	v.aiBucket("ai.rate_limits.test", r.Test)
}

func (v *validator) aiCapabilities(a *AIConfig) {
	caps := &a.Capabilities

	ch := &caps.Chat
	v.aiEnum("ai.capabilities.chat.room_context", ch.RoomContext, aiRoomContexts)
	v.aiRange("ai.capabilities.chat.max_excerpt_messages", ch.MaxExcerptMessages, 0, 20)

	tr := &caps.Translate
	v.aiRange("ai.capabilities.translate.max_chars", tr.MaxChars, 1, 10000)
	v.aiRange("ai.capabilities.translate.max_tokens", tr.MaxTokens, 1, maxAIProviderTokens)
	v.aiEnum("ai.capabilities.translate.reasoning_effort", tr.ReasoningEffort, aiReasoningEfforts)
	v.aiRange("ai.capabilities.translate.rate_per_minute", tr.RatePerMinute, 1, 100000)
	for i, code := range tr.Languages { // V12
		if !slices.Contains(translateLanguages, code) {
			v.errc(fmt.Sprintf("ai.capabilities.translate.languages[%d]", i), codeAILanguage, "not in the built-in catalogue of %d languages", len(translateLanguages))
		}
	}

	ts := &caps.Transcribe
	v.aiRange("ai.capabilities.transcribe.segment_seconds", ts.SegmentSeconds, 1, 30)
	if ts.MaxAudioBytes < 1 || ts.MaxAudioBytes > 26214400 {
		v.errc("ai.capabilities.transcribe.max_audio_bytes", codeAIRange, "must be between 1 and 26214400 (25 MiB)")
	}
	v.aiRange("ai.capabilities.transcribe.timeout_seconds", ts.TimeoutSeconds, 1, 600)
	v.aiRange("ai.capabilities.transcribe.rate_per_minute", ts.RatePerMinute, 1, 100000)
	v.aiEnum("ai.capabilities.transcribe.response_format", ts.ResponseFormat, aiResponseFormats)
	if ts.Language != "" && !langPattern.MatchString(ts.Language) {
		v.errc("ai.capabilities.transcribe.language", codeAIEnum, "must be an ISO-639 language code such as \"en\" or empty")
	}
	hf := &ts.HallucinationFilter
	if hf.NoSpeechProbThreshold < 0 || hf.NoSpeechProbThreshold > 1 {
		v.errc("ai.capabilities.transcribe.hallucination_filter.no_speech_prob_threshold", codeAIRange, "must be between 0 and 1")
	}
	if hf.AvgLogprobThreshold > 0 || hf.AvgLogprobThreshold < -10 {
		v.errc("ai.capabilities.transcribe.hallucination_filter.avg_logprob_threshold", codeAIRange, "must be between -10 and 0")
	}
	if hf.Enabled && ts.ResponseFormat != "verbose_json" && slices.Contains(aiResponseFormats, ts.ResponseFormat) {
		v.warnf("ai.capabilities.transcribe.response_format", "the hallucination filter needs verbose_json (segment metadata); it is bypassed with this format")
	}

	sm := &caps.Summarize
	v.aiRange("ai.capabilities.summarize.max_input_chars", sm.MaxInputChars, 1, 10_000_000)
	v.aiRange("ai.capabilities.summarize.max_chunks", sm.MaxChunks, 1, 16)
	v.aiRange("ai.capabilities.summarize.max_tokens", sm.MaxTokens, 1, maxAIProviderTokens)
	v.aiRange("ai.capabilities.summarize.rate_per_10_minutes", sm.RatePer10Minutes, 1, 100000)
}

// reservedAIProviderIDs are the ids no configured provider may take: "custom" names BYOK endpoints in the API and
// "byok" and "other" are the metric labels of a per-request endpoint and of an unconfigured id (ai.ProviderBYOK,
// ai.ProviderOther): a configured provider with one of them would be indistinguishable from those in the series.
var reservedAIProviderIDs = []string{BYOKProviderID, "byok", "other"}

// maxAIProviderTokens is the upper bound of every max_tokens ([03] V9).
const maxAIProviderTokens = 131072

func (v *validator) aiProviders(a *AIConfig) {
	seen := make(map[string]bool, len(a.Providers))
	for i := range a.Providers {
		pc := &a.Providers[i]
		p := fmt.Sprintf("ai.providers[%d]", i)

		// V1
		switch {
		case slices.Contains(reservedAIProviderIDs, pc.ID):
			v.errc(p+".id", codeAIIDReserved, "%q is reserved (BYOK endpoints and metric labels)", pc.ID)
		case !aiProviderIDRe.MatchString(pc.ID):
			v.errc(p+".id", codeAIIDInvalid, "must match %s", aiProviderIDRe.String())
		case seen[pc.ID]:
			v.errc(p+".id", codeAIIDDuplicate, "provider id is used more than once")
		}
		seen[pc.ID] = true

		// V2: the URL is never echoed (it may carry a token in the query).
		if pc.BaseURL == "" {
			v.errc(p+".base_url", codeAIBaseURLInvalid, "is required")
		} else if err := checkURL(pc.BaseURL, "http", "https"); err != nil {
			v.errc(p+".base_url", codeAIBaseURLInvalid, "%v", err)
		}

		// V5
		switch {
		case pc.DefaultModel == "":
			v.errc(p+".default_model", codeAIDefaultModel, "is required")
		case len(pc.Models) > 0 && !pc.AllowAnyModel && !slices.Contains(pc.Models, pc.DefaultModel):
			v.errc(p+".default_model", codeAIDefaultModel, "must be one of models (or set allow_any_model)")
		}
		for j, m := range pc.Models {
			if strings.TrimSpace(m) == "" {
				v.errc(fmt.Sprintf("%s.models[%d]", p, j), codeAIDefaultModel, "must not be empty")
			}
		}

		// V6 (the unresolved ${VAR} warning is raised by the interpolation step)
		if pc.APIKey.IsSet() && pc.APIKeyFile != "" {
			v.errc(p+".api_key", codeAIKeyConflict, "api_key and api_key_file are mutually exclusive")
		}

		// V9, V10
		if t := pc.Temperature; t != nil && (*t < 0 || *t > 2) {
			v.errc(p+".temperature", codeAIRange, "must be between 0 and 2")
		}
		if t := pc.TopP; t != nil && (*t <= 0 || *t > 1) {
			v.errc(p+".top_p", codeAIRange, "must be greater than 0 and at most 1")
		}
		if pc.MaxTokens != 0 {
			v.aiRange(p+".max_tokens", pc.MaxTokens, 1, maxAIProviderTokens)
		}
		if pc.Timeout != 0 {
			if pc.Timeout < Duration(1e9) || pc.Timeout > Duration(600e9) {
				v.errc(p+".timeout", codeAIRange, "must be between 1s and 600s")
			}
		}
		v.aiEnum(p+".reasoning_effort", pc.ReasoningEffort, aiReasoningEfforts)
		v.aiEnum(p+".token_param", pc.TokenParam, aiTokenParams)
		for j, cp := range pc.Capabilities {
			if !slices.Contains(aiCapabilities, cp) {
				v.errc(fmt.Sprintf("%s.capabilities[%d]", p, j), codeAIEnum, "must be one of %s", strings.Join(aiCapabilities, ", "))
			}
		}

		// V11
		names := make([]string, 0, len(pc.ExtraHeaders))
		for n := range pc.ExtraHeaders {
			names = append(names, n)
		}
		v.aiHeaders(p+".extra_headers", names, func(n string) string { return pc.ExtraHeaders[n].Reveal() })

		if pc.TLS.InsecureSkipVerify {
			v.warnf(p+".tls.insecure_skip_verify", "TLS certificate verification is disabled for this provider (discouraged)")
		}
	}
}

// aiReferences checks V3 and V4: the provider references, only when the gateway is on.
func (v *validator) aiReferences(a *AIConfig) {
	chatOn := a.Capabilities.Chat.Enabled

	// V3. Deviation from a literal reading, kept deliberately: with chat switched off (a
	// transcription-only or translation-only deployment, which MiroTalk allowed) there is no
	// chat provider to name; V4 then requires every enabled capability to name its own.
	if dp := a.DefaultProvider; dp == "" {
		if chatOn {
			v.errc("ai.default_provider", codeAIDefaultProvider, "is required when ai.enabled is true")
		}
	} else if pc, ok := a.Provider(dp); !ok {
		v.errc("ai.default_provider", codeAIDefaultProvider, "references no configured provider")
	} else if chatOn && !pc.HasCapability(AICapChat) {
		v.errc("ai.default_provider", codeAIDefaultProvider, "the default provider does not declare the chat capability")
	}

	// V4
	for _, c := range []struct {
		name    string
		enabled bool
		pid     string
	}{
		{AICapChat, chatOn, a.Capabilities.Chat.Provider},
		{AICapTranslate, a.Capabilities.Translate.Enabled, a.Capabilities.Translate.Provider},
		{AICapSummarize, a.Capabilities.Summarize.Enabled, a.Capabilities.Summarize.Provider},
		{AICapTranscribe, a.Capabilities.Transcribe.Enabled, a.Capabilities.Transcribe.Provider},
	} {
		p := "ai.capabilities." + c.name + ".provider"
		switch {
		case c.pid != "":
			pc, ok := a.Provider(c.pid)
			if !ok {
				v.errc(p, codeAICapProvider, "references no configured provider")
			} else if !pc.HasCapability(c.name) {
				v.errc(p, codeAICapProvider, "the provider does not declare the %s capability", c.name)
			}
		case c.enabled && c.name != AICapChat: // chat is covered by V3
			pc, ok := a.Provider(a.DefaultProvider)
			switch {
			case !ok:
				v.errc(p, codeAICapProvider, "the %s capability is enabled but names no provider and ai.default_provider is not set; set %s or disable the capability", c.name, p)
			case !pc.HasCapability(c.name):
				v.errc(p, codeAICapProvider, "the default provider does not declare the %s capability; set %s or disable the capability", c.name, p)
			}
		}
	}
}
