package config

import (
	"fmt"
	"slices"
	"strings"
)

// defaultProviderMaxTokens is the cap-and-default max_tokens of a provider that sets none
// (the value of the reference block in [03] section 2.2).
const defaultProviderMaxTokens = 1000

// normalizeAI applies the post-merge rewrites of the AI section, before validation: it
// fills the per-provider defaults, trims base URLs, resolves the V7 alias and applies V13.
// It never reads a secret.
func (s *state) normalizeAI() {
	a := &s.cfg.AI

	for i := range a.Providers {
		p := &a.Providers[i]
		p.BaseURL = trimBaseURL(p.BaseURL)
		if p.Name == "" {
			p.Name = p.ID
		}
		if p.TokenParam == "" {
			p.TokenParam = "max_tokens"
		}
		if p.MaxTokens == 0 {
			p.MaxTokens = defaultProviderMaxTokens
		}
		if len(p.Capabilities) == 0 {
			p.Capabilities = slices.Clone(aiDefaultProviderCaps)
		}
	}

	// Lists and maps are never nil after Load: an empty list reads the same whether the file
	// wrote "[]" or left the key out, and encodes as [] / {} rather than null.
	a.BYOK.AllowedBaseURLPatterns = nonNil(a.BYOK.AllowedBaseURLPatterns)
	if a.BYOK.DefaultHeaders == nil {
		a.BYOK.DefaultHeaders = map[string]string{}
	}
	a.Capabilities.Translate.Languages = nonNil(a.Capabilities.Translate.Languages)
	a.Capabilities.Transcribe.HallucinationFilter.Phrases = nonNil(a.Capabilities.Transcribe.HallucinationFilter.Phrases)
	for i := range a.Providers {
		a.Providers[i].Models = nonNil(a.Providers[i].Models)
		if a.Providers[i].ExtraHeaders == nil {
			a.Providers[i].ExtraHeaders = map[string]Secret{}
		}
	}

	// V7: one spelling set -> the other inherits it; both unset -> BYOK off. A disagreement is
	// left for validation to report.
	switch {
	case a.BYOK.Enabled == nil && a.AllowUserCustomProviders != nil:
		a.BYOK.Enabled = boolPtr(*a.AllowUserCustomProviders)
	case a.BYOK.Enabled != nil && a.AllowUserCustomProviders == nil:
		a.AllowUserCustomProviders = boolPtr(*a.BYOK.Enabled)
	case a.BYOK.Enabled == nil && a.AllowUserCustomProviders == nil:
		a.BYOK.Enabled, a.AllowUserCustomProviders = boolPtr(false), boolPtr(false)
	}
	if a.BYOK.DenyPrivateNetworks == nil {
		a.BYOK.DenyPrivateNetworks = boolPtr(true)
	}
	if a.BYOK.ModelsProbe == nil {
		a.BYOK.ModelsProbe = boolPtr(true)
	}
	if a.BYOK.AllowHTTP && !slices.Contains(a.BYOK.AllowedPorts, 80) {
		a.BYOK.AllowedPorts = append(slices.Clone(a.BYOK.AllowedPorts), 80) // [03] 2.2: added automatically
	}

	// V13: prompts and outputs are logged only in a development run.
	if a.LogContent && !s.devMode() {
		a.LogContent = false
		s.warn("ai.log_content", "forced to false: logging prompts and answers needs AEDES_DEV=1")
	}
}

// devMode reports AEDES_DEV=1 (or any true value).
func (s *state) devMode() bool {
	b, err := ParseBool(s.env["AEDES_DEV"])
	return err == nil && b
}

func boolPtr(b bool) *bool { return &b }

func nonNil(l []string) []string {
	if l == nil {
		return []string{}
	}
	return l
}

// trimBaseURL drops the trailing "/" of the path and keeps the query (Azure's api-version).
func trimBaseURL(raw string) string {
	base, query, hasQuery := strings.Cut(raw, "?")
	base = strings.TrimRight(base, "/")
	if hasQuery {
		return base + "?" + query
	}
	return base
}

// resolveAIKeyFiles reads api_key_file into api_key (Docker/Kubernetes secrets), so that the
// consumers only look at APIKey. It runs after validation, which has already rejected a
// provider that sets both. Errors name the key and the file path, never the content.
func (s *state) resolveAIKeyFiles() {
	for i := range s.cfg.AI.Providers {
		p := &s.cfg.AI.Providers[i]
		if p.APIKeyFile == "" || p.APIKey.IsSet() {
			continue
		}
		path := fmt.Sprintf("ai.providers[%d].api_key_file", i)
		val, err := readSecretFile(p.APIKeyFile)
		switch {
		case err != nil:
			s.errorf(path, "%v", err)
		case val == "":
			s.warn(path, "the file is empty: the provider is called without a key")
		case isPlaceholder(val):
			s.errorf(path, "the file holds a placeholder or default value; put the real key in it")
		default:
			p.APIKey = Secret(val)
		}
	}
}
