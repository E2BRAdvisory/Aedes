package config

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"os"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"go.yaml.in/yaml/v3"
)

const (
	// maxConfigBytes bounds the configuration file.
	maxConfigBytes = 1 << 20
	// defaultConfigPath is tried when neither --config nor AEDES_CONFIG is given.
	defaultConfigPath = "./config.yaml"
)

// Level is the severity of a Warning.
type Level int

// Warning levels.
const (
	LevelInfo Level = iota
	LevelWarn
)

// Warning is a non-fatal observation made while loading: a deprecated key, a
// legacy environment variable that was mapped, an ignored one. It never
// contains a secret value.
type Warning struct {
	Level Level
	// Key is the configuration path or environment variable concerned.
	Key string
	Msg string
}

// String implements fmt.Stringer.
func (w Warning) String() string {
	if w.Key == "" {
		return w.Msg
	}
	return w.Key + ": " + w.Msg
}

// FieldError is one validation or parsing problem, tied to a configuration path
// (or environment variable). It never contains a secret value.
type FieldError struct {
	Path string
	Msg  string
	// Code is the stable machine-readable code of the rule that failed ([03] section 2.5,
	// e.g. "ai.provider.id_invalid"); empty for problems that have none.
	Code string
}

// Error implements error.
func (e *FieldError) Error() string {
	msg := e.Msg
	if e.Code != "" {
		msg = e.Code + ": " + msg
	}
	if e.Path == "" {
		return msg
	}
	return e.Path + ": " + msg
}

// Error is the error returned by Load: every problem found, not only the first.
type Error struct {
	Errs []error
}

// Error implements error; one problem per line.
func (e *Error) Error() string {
	lines := make([]string, 0, len(e.Errs))
	for _, err := range e.Errs {
		lines = append(lines, err.Error())
	}
	return fmt.Sprintf("invalid configuration (%d errors):\n  %s", len(e.Errs), strings.Join(lines, "\n  "))
}

// Unwrap exposes the individual problems to errors.Is and errors.As.
func (e *Error) Unwrap() []error { return e.Errs }

// Flags are the command-line overrides (step 6 of the precedence); empty means not given.
type Flags struct {
	Listen   string // --listen
	LogLevel string // --log-level
}

// LogWarnings writes the warnings to l at their own level.
func LogWarnings(ctx context.Context, l *slog.Logger, ws []Warning) {
	for _, w := range ws {
		lvl := slog.LevelInfo
		if w.Level == LevelWarn {
			lvl = slog.LevelWarn
		}
		l.Log(ctx, lvl, w.Msg, slog.String("key", w.Key))
	}
}

// state is the working set of one Load call.
type state struct {
	cfg        *Config
	env        map[string]string
	referenced map[string]bool // variables named by ${VAR} in the YAML: known, not typos
	linePath   map[int]string  // YAML line -> config path, to name the key in decoder errors
	explicit   map[string]bool // config paths set so far: by the YAML file, then the environment and flags
	warns      []Warning
	errs       []error
}

func (s *state) warn(key, msg string) { s.warns = append(s.warns, Warning{LevelWarn, key, msg}) }
func (s *state) info(key, msg string) { s.warns = append(s.warns, Warning{LevelInfo, key, msg}) }
func (s *state) errorf(path, format string, args ...any) {
	s.errs = append(s.errs, &FieldError{Path: path, Msg: fmt.Sprintf(format, args...)})
}
func (s *state) errorc(path, code, format string, args ...any) {
	s.errs = append(s.errs, &FieldError{Path: path, Code: code, Msg: fmt.Sprintf(format, args...)})
}

// Load resolves the configuration. Precedence, later wins:
// defaults, YAML file, ${VAR} interpolation of YAML strings, legacy MiroTalk
// environment variables (unless AEDES_COMPAT_MIROTALK_ENV=false, and only for keys the
// YAML does not set), AEDES_<SECTION>_<KEY> variables, then validation.
//
// path is the YAML file; when empty, AEDES_CONFIG is used, then ./config.yaml if it
// exists (otherwise defaults plus environment). env is a list of "KEY=value" entries
// (os.Environ()); the process environment is never read implicitly.
//
// On failure the returned error is an *Error listing every problem, the
// *Config is nil and the warnings collected so far are still returned.
func Load(path string, env []string) (*Config, []Warning, error) {
	return LoadWithFlags(path, env, Flags{})
}

// LoadWithFlags is Load with the command-line overrides applied before validation.
func LoadWithFlags(path string, env []string, flags Flags) (*Config, []Warning, error) {
	s := &state{
		cfg:        Default(),
		env:        parseEnv(env),
		explicit:   make(map[string]bool),
		linePath:   make(map[int]string),
		referenced: make(map[string]bool),
	}

	explicitPath := path != ""
	if path == "" {
		if p := s.env["AEDES_CONFIG"]; p != "" {
			path, explicitPath = p, true
		} else {
			path = defaultConfigPath
		}
	}
	if !s.loadFile(path, explicitPath) {
		return nil, s.warns, &Error{Errs: s.errs} // unreadable or unparseable: nothing to merge
	}

	compat := true
	if v := s.env["AEDES_COMPAT_MIROTALK_ENV"]; v != "" {
		b, err := ParseBool(v)
		if err != nil {
			s.errorf("AEDES_COMPAT_MIROTALK_ENV", "%v", err)
		}
		compat = b || err != nil
	}
	if compat {
		s.applyLegacy()
	}
	s.applyEnv()
	s.applyFlags(flags)
	s.normalize()
	s.normalizeAI()

	// Validate the state reached so far even when an earlier step failed: every problem
	// is reported in one pass ([01] 6.3). A key that failed to load keeps its default, so
	// validation cannot invent errors for it.
	errs, warns := validate(s.cfg)
	s.errs = append(s.errs, errs...)
	s.warns = append(s.warns, warns...)
	s.resolveAIKeyFiles()
	if len(s.errs) > 0 {
		return nil, s.warns, &Error{Errs: s.errs}
	}
	return s.cfg, s.warns, nil
}

func parseEnv(env []string) map[string]string {
	m := make(map[string]string, len(env))
	for _, kv := range env {
		if k, v, ok := strings.Cut(kv, "="); ok && k != "" {
			m[k] = v
		}
	}
	return m
}

func (s *state) applyFlags(f Flags) {
	if f.Listen != "" {
		s.cfg.Server.Listen = f.Listen
		s.explicit["server.listen"] = true
	}
	if f.LogLevel != "" {
		s.cfg.Log.Level = f.LogLevel
		s.explicit["log.level"] = true
	}
}

// loadFile reads, checks, interpolates and decodes the YAML file into s.cfg.
// It reports false only when the file cannot be read or parsed at all; key, type
// and interpolation problems are recorded in s.errs and loading goes on.
func (s *state) loadFile(path string, mustExist bool) bool {
	data, err := readConfigFile(path)
	if err != nil {
		if !mustExist && errors.Is(err, fs.ErrNotExist) {
			s.info("", "no configuration file found, using defaults and environment")
			return true
		}
		s.errorf("", "read config file: %v", err)
		return false
	}
	var doc yaml.Node
	dec := yaml.NewDecoder(bytes.NewReader(data))
	if err := dec.Decode(&doc); err != nil && !errors.Is(err, io.EOF) {
		s.errorf("", "parse %s: %v", path, err)
		return false
	}
	var extra yaml.Node
	if err := dec.Decode(&extra); err == nil {
		s.errorf("", "parse %s: more than one YAML document", path)
		return false
	}
	if doc.Kind == 0 || len(doc.Content) == 0 {
		return true // empty file
	}
	root := doc.Content[0]
	if root.Kind == yaml.ScalarNode && root.Tag == "!!null" {
		return true
	}
	if root.Kind != yaml.MappingNode {
		s.errorf("", "parse %s: the top level must be a mapping", path)
		return false
	}

	s.renameAliases(root)
	checkKeys(root, reflect.TypeOf(Config{}), "", s)
	s.interpolate(root, "")
	// The decoder ignores unknown keys (already reported), so it can run on a document
	// that failed the key check and report the type errors as well.
	if err := root.Decode(s.cfg); err != nil {
		var te *yaml.TypeError
		if errors.As(err, &te) {
			for _, m := range te.Errors {
				s.errorf("", "%s: %s", path, s.withKeyPath(m))
			}
		} else {
			s.errorf("", "%s: %s", path, s.withKeyPath(err.Error()))
		}
	}
	return true
}

func readConfigFile(path string) ([]byte, error) {
	f, err := os.Open(path) // #nosec G304 -- the config path is operator-provided by design (--config)
	if err != nil {
		return nil, fmt.Errorf("open: %w", err)
	}
	defer func() { _ = f.Close() }()
	data, err := io.ReadAll(io.LimitReader(f, maxConfigBytes+1))
	if err != nil {
		return nil, fmt.Errorf("read: %w", err)
	}
	if len(data) > maxConfigBytes {
		return nil, fmt.Errorf("file larger than %d bytes", maxConfigBytes)
	}
	return data, nil
}

// checkKeys walks the YAML tree against the schema: it reports every unknown
// key with its full path and records which paths the file sets.
func checkKeys(n *yaml.Node, t reflect.Type, path string, s *state) {
	if n.Kind == yaml.AliasNode && n.Alias != nil {
		n = n.Alias
	}
	switch t.Kind() { //nolint:exhaustive // only containers matter
	case reflect.Struct:
		if n.Kind != yaml.MappingNode {
			return // type errors are reported by the decoder
		}
		fields := make(map[string]reflect.Type, t.NumField())
		collectFields(t, fields)
		for i := 0; i+1 < len(n.Content); i += 2 {
			k, v := n.Content[i], n.Content[i+1]
			if isMergeKey(k) {
				s.mergeKeyError(path, k)
				continue
			}
			p := joinPath(path, k.Value)
			ft, ok := fields[k.Value]
			if !ok {
				s.errorf(p, "unknown key (line %d)", k.Line)
				continue
			}
			s.explicit[p] = true
			s.linePath[k.Line] = p
			if v.Kind == yaml.ScalarNode {
				s.linePath[v.Line] = p
			}
			checkKeys(v, ft, p, s)
		}
	case reflect.Slice:
		if n.Kind == yaml.SequenceNode && t.Elem().Kind() == reflect.Struct {
			for i, item := range n.Content {
				checkKeys(item, t.Elem(), fmt.Sprintf("%s[%d]", path, i), s)
			}
		}
	case reflect.Map:
		if n.Kind == yaml.MappingNode {
			for i := 0; i+1 < len(n.Content); i += 2 {
				if isMergeKey(n.Content[i]) {
					s.mergeKeyError(path, n.Content[i])
					continue
				}
				p := joinPath(path, n.Content[i].Value)
				s.explicit[p] = true
				s.linePath[n.Content[i].Line] = p
				// Nested open sections (themes.presets.<name>) are checked too.
				checkKeys(n.Content[i+1], t.Elem(), p, s)
			}
		}
	}
}

// collectFields maps the YAML key of every field of t to its type, flattening inline structs.
func collectFields(t reflect.Type, into map[string]reflect.Type) {
	for i := range t.NumField() {
		f := t.Field(i)
		switch {
		case !f.IsExported():
		case isInlineField(f):
			collectFields(f.Type, into)
		case yamlName(f) != "":
			into[yamlName(f)] = f.Type
		}
	}
}

// quotedValue matches the `value` part the YAML decoder puts in its type errors
// ("cannot unmarshal !!str `abc` into int"): the value may be a secret that landed in the wrong field.
var quotedValue = regexp.MustCompile("`[^`]*`")

// isMergeKey reports whether k is the YAML merge key "<<", which would pull in keys the
// schema check cannot see.
func isMergeKey(k *yaml.Node) bool { return k.Kind == yaml.ScalarNode && k.ShortTag() == "!!merge" }

func (s *state) mergeKeyError(path string, k *yaml.Node) {
	s.errorf(joinPath(path, "<<"), "YAML merge keys are not supported (line %d): write the keys out explicitly", k.Line)
}

// withKeyPath turns a decoder message "line N: text" into "key.path: text (line N)"
// and drops any quoted value from it.
func (s *state) withKeyPath(msg string) string {
	msg = quotedValue.ReplaceAllString(msg, "value")
	rest, ok := strings.CutPrefix(msg, "line ")
	if !ok {
		return msg
	}
	num, text, ok := strings.Cut(rest, ": ")
	if !ok {
		return msg
	}
	line, err := strconv.Atoi(num)
	if err != nil {
		return msg
	}
	if p, found := s.linePath[line]; found {
		return fmt.Sprintf("%s: %s (line %d)", p, text, line)
	}
	return msg
}

func joinPath(path, key string) string {
	if path == "" {
		return key
	}
	return path + "." + key
}

// yamlAliases maps documented alternative key paths to the canonical ones.
var yamlAliases = []struct{ from, to string }{
	{"auth.host_protected", "access.host_protected"}, // [01] 6.3 lists it under auth, [05] Appendix B under access
	{"auth.user_auth", "access.user_auth"},
	{"room.presenter_reelection", "room.host_reelection"},
}

// renameAliases rewrites alias keys to their canonical path, with a WARN. When
// both are present the canonical one wins and the alias is dropped. The destination
// section is checked before anything is moved, so an alias value can never be lost:
// a null section (`access:`) becomes an empty mapping, any other non-mapping is an error.
func (s *state) renameAliases(root *yaml.Node) {
	for _, a := range yamlAliases {
		fromSec, fromKey, _ := strings.Cut(a.from, ".")
		toSec, toKey, _ := strings.Cut(a.to, ".")
		src := mappingValue(root, fromSec)
		if src == nil || src.Kind != yaml.MappingNode {
			continue
		}
		idx := mappingKeyIndex(src, fromKey)
		if idx < 0 {
			continue
		}

		dst := mappingValue(root, toSec)
		switch {
		case dst == nil:
			dst = &yaml.Node{Kind: yaml.MappingNode, Tag: "!!map"}
			root.Content = append(root.Content, &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: toSec}, dst)
		case dst.Kind == yaml.ScalarNode && dst.ShortTag() == "!!null":
			*dst = yaml.Node{Kind: yaml.MappingNode, Tag: "!!map", Line: dst.Line, Column: dst.Column}
		case dst.Kind != yaml.MappingNode:
			s.errorf(a.from, "deprecated alias of %s, but %s is not a mapping", a.to, toSec)
			continue
		}

		val := src.Content[idx+1]
		src.Content = slices.Delete(src.Content, idx, idx+2)
		if mappingKeyIndex(dst, toKey) >= 0 {
			s.warn(a.from, fmt.Sprintf("deprecated alias ignored because %s is also set", a.to))
			continue
		}
		dst.Content = append(dst.Content, &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: toKey}, val)
		s.warn(a.from, fmt.Sprintf("deprecated key, use %s", a.to))
	}
}

func mappingKeyIndex(m *yaml.Node, key string) int {
	for i := 0; i+1 < len(m.Content); i += 2 {
		if m.Content[i].Value == key {
			return i
		}
	}
	return -1
}

func mappingValue(m *yaml.Node, key string) *yaml.Node {
	if i := mappingKeyIndex(m, key); i >= 0 {
		return m.Content[i+1]
	}
	return nil
}

// interpolate expands ${VAR}, ${VAR:-default} and the $${ escape in string
// scalars. It runs on the parsed tree, so a value containing '#' or ':' cannot
// break the document. A node that changes loses its tag/style so that the
// decoder resolves the expanded text as the target field's type.
func (s *state) interpolate(n *yaml.Node, path string) {
	switch n.Kind { //nolint:exhaustive // documents and aliases need nothing
	case yaml.MappingNode:
		for i := 0; i+1 < len(n.Content); i += 2 {
			s.interpolate(n.Content[i+1], joinPath(path, n.Content[i].Value))
		}
	case yaml.SequenceNode:
		for i, c := range n.Content {
			s.interpolate(c, fmt.Sprintf("%s[%d]", path, i))
		}
	case yaml.ScalarNode:
		if n.ShortTag() != "!!str" || !strings.Contains(n.Value, "$") {
			return
		}
		out, unset, err := expand(n.Value, func(name string) (string, bool) {
			s.referenced[name] = true
			v, ok := s.env[name]
			return v, ok
		})
		if err != nil {
			s.errorf(path, "%v", err)
			return
		}
		for _, name := range unset {
			s.warn(path, fmt.Sprintf("variable ${%s} is not set, using an empty string", name))
		}
		if out != n.Value {
			n.Value, n.Tag, n.Style = out, "", 0
		}
	}
}

// expand performs the ${VAR}/${VAR:-default}/$${ expansion. unset lists the
// variables that were empty or unset and had no default.
func expand(in string, lookup func(string) (string, bool)) (out string, unset []string, err error) {
	var b strings.Builder
	for i := 0; i < len(in); {
		c := in[i]
		if c != '$' {
			b.WriteByte(c)
			i++
			continue
		}
		if strings.HasPrefix(in[i:], "$${") {
			b.WriteString("${")
			i += 3
			continue
		}
		if !strings.HasPrefix(in[i:], "${") {
			b.WriteByte(c)
			i++
			continue
		}
		end := strings.IndexByte(in[i:], '}')
		if end < 0 {
			return "", nil, errors.New("unterminated ${ (use $${ for a literal)")
		}
		name, def, hasDef := strings.Cut(in[i+2:i+end], ":-")
		if !validVarName(name) {
			return "", nil, errors.New("invalid ${…} reference (use $${ for a literal)")
		}
		v, ok := lookup(name)
		switch {
		case ok && v != "":
			b.WriteString(v)
		case hasDef:
			b.WriteString(def)
		default:
			unset = append(unset, name)
		}
		i += end + 1
	}
	return b.String(), unset, nil
}

func validVarName(s string) bool {
	if s == "" {
		return false
	}
	for i := range len(s) {
		c := s[i]
		if c == '_' || c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || i > 0 && c >= '0' && c <= '9' {
			continue
		}
		return false
	}
	return true
}

// normalize applies the post-merge rewrites: the legacy single API key becomes
// api.keys[{name:"default"}].
func (s *state) normalize() {
	a := &s.cfg.API
	if a.KeySecret == "" {
		return
	}
	if len(a.Keys) > 0 {
		s.warn("api.key_secret", "api.key_secret and api.keys are both set; merging key_secret in as the key named \"default\"")
	} else {
		s.warn("api.key_secret", "deprecated key, normalised to api.keys[{name: default}]")
	}
	a.Keys = append(a.Keys, APIKey{Name: "default", Key: a.KeySecret})
	a.KeySecret = ""
}
