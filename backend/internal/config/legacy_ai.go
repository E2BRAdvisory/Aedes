package config

import (
	"errors"
	"fmt"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
)

// Application of the MiroTalk AI variables (CHATGPT_*, CHAT_TRANSLATION_*, WHISPER_*) per
// [03] section 2.7. The rules of the legacy loader hold: a variable applies only when the
// YAML does not set the key it maps to, and the whole mapping is skipped when the YAML
// defines ai.providers; every variable present yields exactly one report (WARN when
// applied, INFO when not) that names the Aedes key and never the value.

// Providers synthesised from the legacy variables.
const (
	legacyChatProviderID        = "legacy-chatgpt"
	legacyTranslationProviderID = "legacy-translation"
	legacyWhisperProviderID     = "legacy-whisper"

	legacyOpenAIBase = "https://api.openai.com/v1"
	// legacyChatModel is used when CHATGPT_MODEL is unset: a provider needs a default model (V5)
	// and [03] 2.7 names none.
	legacyChatModel    = "gpt-4o-mini"
	legacyWhisperModel = "whisper-1"
	// legacyKeyPlaceholder is the CHATGPT_APIKEY value of MiroTalk's .env template.
	legacyKeyPlaceholder = "youropenaiapikey"
	// maxLegacyAudioBytes is the 25 MiB clamp of WHISPER_MAX_AUDIO_BYTES.
	maxLegacyAudioBytes = 26214400
)

// legacyAIKeys are the CHATGPT_*, CHAT_TRANSLATION_* and WHISPER_* variables, in the order
// of [03] section 2.7. secret marks the ones that accept NAME_FILE and are never echoed.
var legacyAIKeys = []struct {
	key    string
	secret bool
}{
	{"CHATGPT_ENABLED", false}, {"CHATGPT_BASE_PATH", false}, {"CHATGPT_APIKEY", true}, {"CHATGPT_MODEL", false},
	{"CHATGPT_MAX_TOKENS", false}, {"CHATGPT_TEMPERATURE", false}, {"CHATGPT_REASONING_EFFORT", false},
	{"CHAT_TRANSLATION_ENABLED", false}, {"CHAT_TRANSLATION_BASE_PATH", false}, {"CHAT_TRANSLATION_APIKEY", true},
	{"CHAT_TRANSLATION_MODEL", false}, {"CHAT_TRANSLATION_REASONING_EFFORT", false}, {"CHAT_TRANSLATION_MAX_CHARS", false},
	{"CHAT_TRANSLATION_MAX_TOKENS", false}, {"CHAT_TRANSLATION_RATE_LIMIT", false},
	{"WHISPER_ENABLED", false}, {"WHISPER_BASE_PATH", false}, {"WHISPER_API_KEY", true}, {"WHISPER_MODEL", false},
	{"WHISPER_LANGUAGE", false}, {"WHISPER_SEGMENT_SECONDS", false}, {"WHISPER_MAX_AUDIO_BYTES", false},
}

// legacyAI is the working set of one applyLegacyAI call.
type legacyAI struct {
	s       *state
	vals    map[string]string // variables present, secrets read through NAME_FILE
	applied map[string][]string
	ignored map[string][]string // targets the YAML sets
	notes   map[string]string   // why a variable was not applied
	failed  map[string]bool     // reported as an error already
}

// applyLegacyAI implements the AI rows of the legacy mapping.
func (s *state) applyLegacyAI() {
	l := &legacyAI{
		s: s, vals: map[string]string{}, applied: map[string][]string{},
		ignored: map[string][]string{}, notes: map[string]string{}, failed: map[string]bool{},
	}
	for _, k := range legacyAIKeys {
		v, ok, err := s.lookup(k.key, k.secret)
		switch {
		case err != nil:
			s.errorf(k.key, "%v", err)
		case ok:
			l.vals[k.key] = v
		}
	}
	if len(l.vals) == 0 {
		return
	}
	if s.explicit["ai.providers"] {
		for _, k := range legacyAIKeys {
			if _, ok := l.vals[k.key]; ok {
				s.info(k.key, "legacy MiroTalk env ignored: ai.providers is set in the configuration file")
			}
		}
		return
	}

	chatOn := l.enabled("CHATGPT_ENABLED")
	trOn := l.enabled("CHAT_TRANSLATION_ENABLED")
	whOn := l.enabled("WHISPER_ENABLED")

	a := &s.cfg.AI
	if chatOn || trOn || whOn {
		l.put("CHATGPT_ENABLED", chatOn, "ai.enabled", func() { a.Enabled = true })
		l.put("CHAT_TRANSLATION_ENABLED", trOn, "ai.enabled", func() { a.Enabled = true })
		l.put("WHISPER_ENABLED", whOn, "ai.enabled", func() { a.Enabled = true })
	}

	chat := l.chatgpt(chatOn) // index of legacy-chatgpt in a.Providers, -1 when chat is off
	l.translation(trOn, chat)
	l.whisper(whOn)

	l.warnProvidersWithoutKey()
	for _, k := range legacyAIKeys {
		l.report(k.key)
	}
}

// enabled parses an *_ENABLED variable; a bad value is an error and counts as off.
func (l *legacyAI) enabled(key string) bool {
	v, ok := l.vals[key]
	if !ok {
		return false
	}
	b, err := ParseBool(v)
	if err != nil {
		l.fail(key, err)
		return false
	}
	return b
}

func (l *legacyAI) fail(key string, err error) {
	l.failed[key] = true
	l.s.errorf(key, "%v", err)
}

// put records that key maps to target and runs set, unless the YAML sets target (then the
// variable is reported as ignored) or cond is false (then nothing is recorded).
func (l *legacyAI) put(key string, cond bool, target string, set func()) {
	if _, present := l.vals[key]; !present || !cond {
		return
	}
	if l.s.explicit[target] {
		l.ignored[key] = append(l.ignored[key], target)
		return
	}
	set()
	l.applied[key] = append(l.applied[key], target)
}

// note records why key had no effect, unless it already did something.
func (l *legacyAI) note(key, why string) {
	if _, present := l.vals[key]; present && len(l.applied[key]) == 0 && len(l.ignored[key]) == 0 {
		l.notes[key] = why
	}
}

// report emits the one line of key.
func (l *legacyAI) report(key string) {
	if _, present := l.vals[key]; !present || l.failed[key] {
		return
	}
	switch {
	case len(l.applied[key]) > 0:
		l.s.legacyMapped(key, strings.Join(l.applied[key], ", "))
	case len(l.ignored[key]) > 0:
		l.s.info(key, fmt.Sprintf("legacy MiroTalk env ignored: %s is set in the configuration file", strings.Join(l.ignored[key], ", ")))
	case l.notes[key] != "":
		l.s.info(key, "legacy MiroTalk env not applied: "+l.notes[key])
	default:
		l.s.info(key, "legacy MiroTalk env has no effect with the other settings")
	}
}

// intVar parses an integer variable of at least min; a bad value is an error.
func (l *legacyAI) intVar(key string, min int64) (int64, bool) {
	v, ok := l.vals[key]
	if !ok {
		return 0, false
	}
	n, err := strconv.ParseInt(strings.TrimSpace(v), 10, 64)
	if err != nil || n < min {
		l.fail(key, errors.New("must be a positive integer"))
		return 0, false
	}
	return n, true
}

// intTarget parses key and, unless the YAML sets target, stores it through set.
func (l *legacyAI) intTarget(key, target string, set func(int64)) {
	if _, present := l.vals[key]; !present {
		return
	}
	if l.s.explicit[target] {
		l.ignored[key] = append(l.ignored[key], target)
		return
	}
	if n, ok := l.intVar(key, 1); ok {
		set(n)
		l.applied[key] = append(l.applied[key], target)
	}
}

// isLegacyPlaceholder reports MiroTalk's template key value.
func isLegacyPlaceholder(v string) bool {
	return strings.EqualFold(strings.TrimSpace(v), legacyKeyPlaceholder)
}

// cleanKey returns the key to use: MiroTalk's template value counts as unset (with a WARN).
func (l *legacyAI) cleanKey(key string) string {
	v := l.vals[key]
	if isLegacyPlaceholder(v) {
		l.s.warn(key, "legacy MiroTalk env holds the template placeholder and is treated as empty; set the real key")
		return ""
	}
	return v
}

// isLocalEndpoint reports whether rawURL points at this host or a private network: loopback,
// localhost, private/link-local addresses and single-label names (container service names).
func isLocalEndpoint(rawURL string) bool {
	u, err := url.Parse(rawURL)
	if err != nil || u.Hostname() == "" {
		return false
	}
	h := strings.ToLower(u.Hostname())
	if h == "localhost" || !strings.Contains(h, ".") && !strings.Contains(h, ":") {
		return true
	}
	a, err := netip.ParseAddr(h)
	return err == nil && (a.IsLoopback() || a.IsPrivate() || a.IsLinkLocalUnicast())
}

// warnProvidersWithoutKey reports every synthesised provider that will call a non-local
// endpoint without credentials.
func (l *legacyAI) warnProvidersWithoutKey() {
	for _, p := range l.s.cfg.AI.Providers {
		if !p.APIKey.IsSet() && !isLocalEndpoint(p.BaseURL) {
			l.s.warn("ai.providers["+p.ID+"].api_key", "no API key is set for this legacy provider: its requests are sent without credentials")
		}
	}
}

func providerTarget(id, field string) []string { return []string{"ai.providers[" + id + "]." + field} }

// chatgpt maps the CHATGPT_* variables and returns the index of legacy-chatgpt (-1 when
// chat is off).
func (l *legacyAI) chatgpt(on bool) int {
	s, a := l.s, &l.s.cfg.AI
	_, present := l.vals["CHATGPT_ENABLED"]
	if !on {
		for _, k := range []string{"CHATGPT_BASE_PATH", "CHATGPT_APIKEY", "CHATGPT_MODEL", "CHATGPT_MAX_TOKENS", "CHATGPT_TEMPERATURE", "CHATGPT_REASONING_EFFORT"} {
			l.note(k, "CHATGPT_ENABLED is not true")
		}
		// Chat and summarize ride on the chat provider: without one they must not stay at
		// their defaults (on), or the deployment would not validate (V3).
		l.put("CHATGPT_ENABLED", present, "ai.capabilities.chat.enabled", func() { a.Capabilities.Chat.Enabled = false })
		if !s.explicit["ai.capabilities.chat.enabled"] {
			a.Capabilities.Chat.Enabled = false
		}
		if !s.explicit["ai.capabilities.summarize.enabled"] {
			a.Capabilities.Summarize.Enabled = false
		}
		if !present {
			s.info("ai.capabilities.chat.enabled", "legacy AI mapping: chat and summarize stay off because CHATGPT_ENABLED is not true")
		}
		return -1
	}

	id := legacyChatProviderID
	p := ProviderConfig{
		ID:           id,
		Name:         "ChatGPT (legacy environment)",
		BaseURL:      legacyOpenAIBase,
		DefaultModel: legacyChatModel,
		Capabilities: []string{AICapChat, AICapSummarize, AICapModels},
	}
	if v := l.vals["CHATGPT_BASE_PATH"]; v != "" {
		p.BaseURL = trimBaseURL(v)
		l.applied["CHATGPT_BASE_PATH"] = providerTarget(id, "base_url")
	}
	if _, ok := l.vals["CHATGPT_APIKEY"]; ok {
		p.APIKey = Secret(l.cleanKey("CHATGPT_APIKEY"))
		l.applied["CHATGPT_APIKEY"] = providerTarget(id, "api_key")
	}
	if v := l.vals["CHATGPT_MODEL"]; v != "" {
		p.DefaultModel = v
		l.applied["CHATGPT_MODEL"] = providerTarget(id, "default_model")
	} else {
		s.warn("ai.providers["+id+"].default_model", "CHATGPT_MODEL is not set, using "+legacyChatModel+"; set the model explicitly")
	}
	if n, ok := l.intVar("CHATGPT_MAX_TOKENS", 1); ok {
		p.MaxTokens = int(n)
		l.applied["CHATGPT_MAX_TOKENS"] = providerTarget(id, "max_tokens")
	}
	if v, ok := l.vals["CHATGPT_TEMPERATURE"]; ok {
		f, err := strconv.ParseFloat(strings.TrimSpace(v), 64)
		if err != nil {
			l.fail("CHATGPT_TEMPERATURE", errors.New("must be a number"))
		} else {
			p.Temperature = &f
			l.applied["CHATGPT_TEMPERATURE"] = providerTarget(id, "temperature")
		}
	}
	if v, ok := l.vals["CHATGPT_REASONING_EFFORT"]; ok {
		eff := strings.ToLower(strings.TrimSpace(v))
		p.ReasoningEffort = eff
		l.applied["CHATGPT_REASONING_EFFORT"] = providerTarget(id, "reasoning_effort")
		if eff != "" && eff != "none" {
			// Same rule as MiroTalk: a reasoning model takes max_completion_tokens and no temperature.
			p.TokenParam, p.Temperature = "max_completion_tokens", nil
			l.applied["CHATGPT_REASONING_EFFORT"] = append(l.applied["CHATGPT_REASONING_EFFORT"], "ai.providers["+id+"].token_param")
		}
	}
	a.Providers = append(a.Providers, p)

	l.put("CHATGPT_ENABLED", true, "ai.capabilities.chat.enabled", func() { a.Capabilities.Chat.Enabled = true })
	l.put("CHATGPT_ENABLED", true, "ai.default_provider", func() { a.DefaultProvider = id })
	return len(a.Providers) - 1
}

// translation maps the CHAT_TRANSLATION_* variables. chat is the index of legacy-chatgpt (-1
// when chat is off); the translation shares that provider unless base path or key differ.
func (l *legacyAI) translation(on bool, chat int) {
	a := &l.s.cfg.AI
	tr := &a.Capabilities.Translate
	l.put("CHAT_TRANSLATION_ENABLED", true, "ai.capabilities.translate.enabled", func() { tr.Enabled = on })

	if !on {
		l.note("CHAT_TRANSLATION_BASE_PATH", "CHAT_TRANSLATION_ENABLED is not true")
		l.note("CHAT_TRANSLATION_APIKEY", "CHAT_TRANSLATION_ENABLED is not true")
	} else {
		base, key := legacyOpenAIBase, ""
		usedChatBase, usedChatKey := false, false
		if chat >= 0 {
			base, key = a.Providers[chat].BaseURL, a.Providers[chat].APIKey.Reveal()
		} else { // chat is off: the CHATGPT_* endpoint and key are still what [03] 2.7 calls "the CHATGPT ones"
			if v := l.vals["CHATGPT_BASE_PATH"]; v != "" {
				base, usedChatBase = trimBaseURL(v), true
			}
			if v := l.vals["CHATGPT_APIKEY"]; v != "" && !isLegacyPlaceholder(v) {
				key, usedChatKey = v, true
			}
		}
		if v := l.vals["CHAT_TRANSLATION_BASE_PATH"]; v != "" {
			base = trimBaseURL(v)
		}
		if _, ok := l.vals["CHAT_TRANSLATION_APIKEY"]; ok {
			if v := l.cleanKey("CHAT_TRANSLATION_APIKEY"); v != "" {
				key = v
			}
		}
		if chat >= 0 && base == a.Providers[chat].BaseURL && sameLegacyKey(a.Providers[chat].APIKey, key) {
			a.Providers[chat].Capabilities = append(a.Providers[chat].Capabilities, AICapTranslate)
			for _, k := range []string{"CHAT_TRANSLATION_ENABLED", "CHAT_TRANSLATION_BASE_PATH", "CHAT_TRANSLATION_APIKEY"} {
				l.put(k, true, "ai.capabilities.translate.provider", func() { tr.Provider = legacyChatProviderID })
			}
		} else {
			id := legacyTranslationProviderID
			model := l.vals["CHAT_TRANSLATION_MODEL"]
			if model == "" {
				model = legacyChatModel
				if chat >= 0 {
					model = a.Providers[chat].DefaultModel
				} else if v := l.vals["CHATGPT_MODEL"]; v != "" {
					model = v
				} else {
					l.s.warn("ai.providers["+id+"].default_model", "neither CHAT_TRANSLATION_MODEL nor CHATGPT_MODEL is set, using "+legacyChatModel+"; set the model explicitly")
				}
			}
			a.Providers = append(a.Providers, ProviderConfig{
				ID: id, Name: "Chat translation (legacy environment)",
				BaseURL: base, APIKey: Secret(key), DefaultModel: model, Capabilities: []string{AICapTranslate},
			})
			l.put("CHAT_TRANSLATION_ENABLED", true, "ai.capabilities.translate.provider", func() { tr.Provider = id })
			if _, ok := l.vals["CHAT_TRANSLATION_BASE_PATH"]; ok {
				l.applied["CHAT_TRANSLATION_BASE_PATH"] = providerTarget(id, "base_url")
			}
			if _, ok := l.vals["CHAT_TRANSLATION_APIKEY"]; ok {
				l.applied["CHAT_TRANSLATION_APIKEY"] = providerTarget(id, "api_key")
			}
			if usedChatBase {
				l.applied["CHATGPT_BASE_PATH"] = providerTarget(id, "base_url")
			}
			if usedChatKey {
				l.applied["CHATGPT_APIKEY"] = providerTarget(id, "api_key")
			}
		}
	}

	l.put("CHAT_TRANSLATION_MODEL", true, "ai.capabilities.translate.model", func() { tr.Model = l.vals["CHAT_TRANSLATION_MODEL"] })
	l.put("CHAT_TRANSLATION_REASONING_EFFORT", true, "ai.capabilities.translate.reasoning_effort",
		func() {
			tr.ReasoningEffort = strings.ToLower(strings.TrimSpace(l.vals["CHAT_TRANSLATION_REASONING_EFFORT"]))
		})
	l.intTarget("CHAT_TRANSLATION_MAX_CHARS", "ai.capabilities.translate.max_chars", func(n int64) { tr.MaxChars = int(n) })
	l.intTarget("CHAT_TRANSLATION_MAX_TOKENS", "ai.capabilities.translate.max_tokens", func(n int64) { tr.MaxTokens = int(n) })
	l.intTarget("CHAT_TRANSLATION_RATE_LIMIT", "ai.capabilities.translate.rate_per_minute", func(n int64) { tr.RatePerMinute = int(n) })
}

// sameLegacyKey compares in constant time; two unset keys are the same.
func sameLegacyKey(have Secret, candidate string) bool {
	if !have.IsSet() {
		return candidate == ""
	}
	return have.Equal(candidate)
}

// whisper maps the WHISPER_* variables.
func (l *legacyAI) whisper(on bool) {
	a := &l.s.cfg.AI
	ts := &a.Capabilities.Transcribe
	id := legacyWhisperProviderID
	l.put("WHISPER_ENABLED", true, "ai.capabilities.transcribe.enabled", func() { ts.Enabled = on })

	if on {
		p := ProviderConfig{
			ID: id, Name: "Whisper (legacy environment)", BaseURL: legacyOpenAIBase,
			DefaultModel: legacyWhisperModel, Capabilities: []string{AICapTranscribe},
		}
		if v := l.vals["WHISPER_BASE_PATH"]; v != "" {
			p.BaseURL = trimBaseURL(v)
			l.applied["WHISPER_BASE_PATH"] = providerTarget(id, "base_url")
		}
		if v := l.vals["WHISPER_API_KEY"]; v != "" { // an empty key is fine for a self-hosted server
			p.APIKey = Secret(v)
			l.applied["WHISPER_API_KEY"] = providerTarget(id, "api_key")
		}
		if v := l.vals["WHISPER_MODEL"]; v != "" {
			p.DefaultModel = v
		}
		a.Providers = append(a.Providers, p)
		l.put("WHISPER_ENABLED", true, "ai.capabilities.transcribe.provider", func() { ts.Provider = id })
	} else {
		l.note("WHISPER_BASE_PATH", "WHISPER_ENABLED is not true")
		l.note("WHISPER_API_KEY", "WHISPER_ENABLED is not true")
	}
	l.put("WHISPER_MODEL", true, "ai.capabilities.transcribe.model", func() { ts.Model = l.vals["WHISPER_MODEL"] })
	l.put("WHISPER_LANGUAGE", true, "ai.capabilities.transcribe.language", func() { ts.Language = strings.TrimSpace(l.vals["WHISPER_LANGUAGE"]) })
	l.intTarget("WHISPER_SEGMENT_SECONDS", "ai.capabilities.transcribe.segment_seconds", func(n int64) { ts.SegmentSeconds = int(n) })
	l.intTarget("WHISPER_MAX_AUDIO_BYTES", "ai.capabilities.transcribe.max_audio_bytes", func(n int64) {
		if n > maxLegacyAudioBytes {
			l.s.info("WHISPER_MAX_AUDIO_BYTES", "clamped to 25 MiB (26214400 bytes)")
			n = maxLegacyAudioBytes
		}
		ts.MaxAudioBytes = n
	})
}
