package config

// AIConfig is the AI gateway section ([03] section 2). It is a shell: P3-T01 replaces
// this file with the full provider/capability/BYOK schema and extends validate.go
// and the AEDES_AI_* environment rules ([03] section 2.4) without touching schema.go.
type AIConfig struct {
	// Enabled switches the whole gateway on. Off by default.
	Enabled bool `yaml:"enabled"`
}
