package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"reflect"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
)

// maxSecretFileBytes bounds what a *_FILE indirection may read.
const maxSecretFileBytes = 64 << 10

// envPrefix is the prefix of every Aedes environment override.
const envPrefix = "AEDES_"

// Environment variables with the AEDES_ prefix that are not configuration keys.
// AEDES_E2E_* belongs to the test harness. AEDES_AI_* are real keys: the scalar ones are
// ordinary leaves, the per-provider ones (AEDES_AI_PROVIDERS_<ID>_<FIELD>) and the
// default-headers map are resolved by env_ai.go.
var (
	nonKeyEnv = map[string]bool{
		"AEDES_CONFIG":              true,
		"AEDES_COMPAT_MIROTALK_ENV": true,
		"AEDES_DEV":                 true,
		"AEDES_SPEC_DIR":            true,
	}
	nonKeyEnvPrefixes = []string{"AEDES_E2E_"}
)

var (
	secretType   = reflect.TypeOf(Secret(""))
	durationType = reflect.TypeOf(Duration(0))
	envValueType = reflect.TypeOf((*envValue)(nil)).Elem()
)

// leaf is one configuration key addressable from the environment.
type leaf struct {
	Path   string       // dotted YAML path, e.g. "server.public_url"
	Env    string       // AEDES_SERVER_PUBLIC_URL; for Map leaves a prefix ending in "_"
	Index  []int        // reflect index path from Config
	Type   reflect.Type // field type
	Secret bool         // accepts <Env>_FILE and is never echoed
	Map    bool         // open key/value section: Env is a prefix, the rest of the name is the key
}

var allLeaves = sync.OnceValue(func() []leaf {
	var out []leaf
	walkLeaves(reflect.TypeOf(Config{}), "", nil, &out)
	return out
})

// leafByPath returns the leaf for a dotted path.
func leafByPath(path string) (leaf, bool) {
	for _, l := range allLeaves() {
		if l.Path == path {
			return l, true
		}
	}
	return leaf{}, false
}

func yamlName(f reflect.StructField) string {
	name, _, _ := strings.Cut(f.Tag.Get("yaml"), ",")
	if name == "-" {
		return ""
	}
	return name
}

// isInlineField reports whether f is an embedded struct whose keys belong to the parent mapping
// (`yaml:",inline"`).
func isInlineField(f reflect.StructField) bool {
	_, opts, _ := strings.Cut(f.Tag.Get("yaml"), ",")
	return f.Anonymous && f.Type.Kind() == reflect.Struct && slices.Contains(strings.Split(opts, ","), "inline")
}

// envElsewhere lists the open sections whose environment overrides env_ai.go resolves with
// their own rules (header names are canonicalised, not lower-cased).
var envElsewhere = map[string]bool{"ai.byok.default_headers": true}

func walkLeaves(t reflect.Type, path string, index []int, out *[]leaf) {
	for i := range t.NumField() {
		f := t.Field(i)
		if f.IsExported() && isInlineField(f) {
			walkLeaves(f.Type, path, append(append([]int(nil), index...), i), out)
			continue
		}
		name := yamlName(f)
		if !f.IsExported() || name == "" {
			continue
		}
		p := name
		if path != "" {
			p = path + "." + name
		}
		if envElsewhere[p] {
			continue
		}
		idx := append(append([]int(nil), index...), i)
		envName := envPrefix + strings.ToUpper(strings.ReplaceAll(p, ".", "_"))
		ft := f.Type
		l := leaf{Path: p, Env: envName, Index: idx, Type: ft, Secret: ft == secretType}
		switch {
		case reflect.PointerTo(ft).Implements(envValueType):
			*out = append(*out, l)
		case ft.Kind() == reflect.Struct:
			walkLeaves(ft, p, idx, out)
		case isScalarKind(ft.Kind()):
			*out = append(*out, l)
		case ft.Kind() == reflect.Pointer && isScalarKind(ft.Elem().Kind()):
			*out = append(*out, l) // optional scalar: nil means "not set"
		case ft.Kind() == reflect.Slice && (ft.Elem().Kind() == reflect.String || ft.Elem().Kind() == reflect.Int):
			*out = append(*out, l)
		case ft.Kind() == reflect.Map && ft.Key().Kind() == reflect.String &&
			(ft.Elem().Kind() == reflect.String || ft.Elem().Kind() == reflect.Bool):
			l.Map = true
			l.Env += "_"
			*out = append(*out, l)
		}
		// Anything else (slices of structs such as access.rules, maps of maps such as
		// themes.presets) is YAML-only.
	}
}

func isScalarKind(k reflect.Kind) bool {
	switch k {
	case reflect.String, reflect.Bool, reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64,
		reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64, reflect.Float32, reflect.Float64:
		return true
	}
	return false
}

// fieldOf returns the addressable field of cfg that leaf l designates.
func fieldOf(cfg *Config, l leaf) reflect.Value {
	return reflect.ValueOf(cfg).Elem().FieldByIndex(l.Index)
}

// setValue parses raw into v according to v's type. Error messages never contain raw.
func setValue(v reflect.Value, raw string) error {
	if v.Kind() == reflect.Pointer {
		nv := reflect.New(v.Type().Elem())
		if err := setValue(nv.Elem(), raw); err != nil {
			return err
		}
		v.Set(nv)
		return nil
	}
	if v.CanAddr() {
		if ev, ok := v.Addr().Interface().(envValue); ok {
			return ev.setFromEnv(raw)
		}
	}
	if v.Type() == durationType {
		d, err := ParseDuration(raw)
		if err != nil {
			return err
		}
		v.SetInt(int64(d))
		return nil
	}
	switch v.Kind() {
	case reflect.String:
		v.SetString(raw)
	case reflect.Bool:
		b, err := ParseBool(raw)
		if err != nil {
			return err
		}
		v.SetBool(b)
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		n, err := strconv.ParseInt(strings.TrimSpace(raw), 10, 64)
		if err != nil || v.OverflowInt(n) {
			return errors.New("invalid integer")
		}
		v.SetInt(n)
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		n, err := strconv.ParseUint(strings.TrimSpace(raw), 10, 64)
		if err != nil || v.OverflowUint(n) {
			return errors.New("invalid unsigned integer")
		}
		v.SetUint(n)
	case reflect.Float32, reflect.Float64:
		f, err := strconv.ParseFloat(strings.TrimSpace(raw), 64)
		if err != nil || v.OverflowFloat(f) {
			return errors.New("invalid number")
		}
		v.SetFloat(f)
	case reflect.Slice:
		list, err := splitList(raw)
		if err != nil {
			return err
		}
		if v.Type().Elem().Kind() == reflect.Int {
			ints := make([]int, 0, len(list))
			for _, e := range list {
				n, perr := strconv.Atoi(e)
				if perr != nil {
					return errors.New("invalid integer list")
				}
				ints = append(ints, n)
			}
			v.Set(reflect.ValueOf(ints))
			return nil
		}
		v.Set(reflect.ValueOf(list))
	default:
		return fmt.Errorf("unsupported type %s", v.Type())
	}
	return nil
}

// splitList parses a comma-separated list or a JSON array of strings.
func splitList(raw string) ([]string, error) {
	raw = strings.TrimSpace(raw)
	list := []string{}
	if strings.HasPrefix(raw, "[") {
		if err := json.Unmarshal([]byte(raw), &list); err != nil {
			return nil, errors.New("invalid JSON list")
		}
		return list, nil
	}
	for _, part := range strings.Split(raw, ",") {
		if part = strings.TrimSpace(part); part != "" {
			list = append(list, part)
		}
	}
	return list, nil
}

// setMapEntry sets key in the map leaf l (creating the map when nil).
func setMapEntry(cfg *Config, l leaf, key, raw string) error {
	m := fieldOf(cfg, l)
	if m.IsNil() {
		m.Set(reflect.MakeMap(m.Type()))
	}
	elem := reflect.New(m.Type().Elem()).Elem()
	if err := setValue(elem, raw); err != nil {
		return err
	}
	m.SetMapIndex(reflect.ValueOf(key), elem)
	return nil
}

// lookup returns the value of an environment variable, honouring the NAME_FILE
// indirection when secret is true. Empty values count as unset.
func (s *state) lookup(name string, secret bool) (string, bool, error) {
	v, vok := s.env[name]
	vok = vok && v != ""
	if secret {
		if fp, fok := s.env[name+"_FILE"]; fok && fp != "" {
			if vok {
				return "", false, fmt.Errorf("%s and %s_FILE are both set", name, name)
			}
			data, err := readSecretFile(fp)
			if err != nil {
				return "", false, fmt.Errorf("%s_FILE: %w", name, err)
			}
			return data, data != "", nil
		}
	}
	return v, vok, nil
}

// readSecretFile reads a secret from a file (Docker/Kubernetes secrets) and
// trims surrounding whitespace, including the trailing newline.
func readSecretFile(path string) (string, error) {
	f, err := os.Open(path) // #nosec G304 -- the path is operator-provided by design (*_FILE indirection)
	if err != nil {
		return "", secretFileError(err)
	}
	defer func() { _ = f.Close() }()
	data, err := io.ReadAll(io.LimitReader(f, maxSecretFileBytes+1))
	if err != nil {
		return "", secretFileError(err)
	}
	if len(data) > maxSecretFileBytes {
		return "", fmt.Errorf("secret file larger than %d bytes", maxSecretFileBytes)
	}
	return strings.TrimSpace(string(data)), nil
}

// secretFileError classifies a failure without wrapping it: the OS error carries the path,
// and a secret pasted into a *_FILE setting by mistake must never reach an error, a log line
// or the reload status. The caller names the configuration key.
func secretFileError(err error) error {
	if errors.Is(err, fs.ErrNotExist) {
		return errors.New("secret file not found")
	}
	return errors.New("secret file not readable")
}

// applyEnv applies the AEDES_<SECTION>_<KEY> overrides (step 5 of the precedence).
func (s *state) applyEnv() {
	known := make(map[string]bool)
	var maps []leaf
	for _, l := range allLeaves() {
		if l.Map {
			maps = append(maps, l)
			continue
		}
		known[l.Env] = true
		if l.Secret {
			known[l.Env+"_FILE"] = true
		}
		val, ok, err := s.lookup(l.Env, l.Secret)
		if err != nil {
			s.errorf(l.Env, "%v", err)
			continue
		}
		if !ok {
			continue
		}
		if err := setValue(fieldOf(s.cfg, l), val); err != nil {
			s.errorf(l.Env, "%v", err)
			continue
		}
		s.explicit[l.Path] = true
		if l.Secret {
			s.info(l.Path, "secret set from environment (value not logged)")
		}
	}

	// Open key/value sections: the longest matching prefix claims the variable.
	sort.Slice(maps, func(i, j int) bool { return len(maps[i].Env) > len(maps[j].Env) })
	names := make([]string, 0, len(s.env))
	for k := range s.env {
		names = append(names, k)
	}
	sort.Strings(names)
	for _, name := range names {
		if !strings.HasPrefix(name, envPrefix) || known[name] {
			continue
		}
		for _, l := range maps {
			rest, ok := strings.CutPrefix(name, l.Env)
			if !ok || rest == "" {
				continue
			}
			known[name] = true
			if s.env[name] == "" {
				break
			}
			key := strings.ToLower(rest)
			if err := setMapEntry(s.cfg, l, key, s.env[name]); err != nil {
				s.errorf(name, "%v", err)
			} else {
				s.explicit[l.Path+"."+key] = true
			}
			break
		}
	}

	s.applyEnvAI(known)

	for _, name := range names {
		if !strings.HasPrefix(name, envPrefix) || known[name] || nonKeyEnv[name] || s.referenced[name] {
			continue
		}
		if hasAnyPrefix(name, nonKeyEnvPrefixes) {
			continue
		}
		s.warn(name, "unknown environment variable, ignored (check the name against the configuration schema)")
	}
}

func hasAnyPrefix(s string, prefixes []string) bool {
	for _, p := range prefixes {
		if strings.HasPrefix(s, p) {
			return true
		}
	}
	return false
}
