package config

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"strconv"
	"strings"
	"time"

	"go.yaml.in/yaml/v3"
)

// redacted is what every textual rendering of a Secret produces.
const redacted = "[redacted]"

// Secret is a configuration value that must never reach a log line, a JSON
// document or an error message. All the fmt/slog/json/yaml renderings return
// "[redacted]"; the real value is available only through Reveal.
type Secret string

// String implements fmt.Stringer; it covers %s, %v, %q and %x.
func (Secret) String() string { return redacted }

// GoString implements fmt.GoStringer (%#v).
func (Secret) GoString() string { return `config.Secret("` + redacted + `")` }

// MarshalJSON implements json.Marshaler.
func (Secret) MarshalJSON() ([]byte, error) { return []byte(`"` + redacted + `"`), nil }

// MarshalYAML implements yaml.Marshaler.
func (Secret) MarshalYAML() (any, error) { return redacted, nil }

// LogValue implements slog.LogValuer.
func (Secret) LogValue() slog.Value { return slog.StringValue(redacted) }

// Reveal returns the secret in clear. Call it only where the value is consumed
// (HMAC key, bearer token, SMTP login) and never pass the result to a logger.
func (s Secret) Reveal() string { return string(s) }

// IsSet reports whether the secret is non-empty.
func (s Secret) IsSet() bool { return s != "" }

// Equal compares the secret with candidate in constant time, without revealing the
// length of either (both sides are hashed first). An unset secret equals nothing,
// not even the empty string, so a missing configuration can never authenticate.
func (s Secret) Equal(candidate string) bool {
	if s == "" {
		return false
	}
	a, b := sha256.Sum256([]byte(s)), sha256.Sum256([]byte(candidate))
	return subtle.ConstantTimeCompare(a[:], b[:]) == 1
}

// Duration is a time.Duration that decodes from "12h"-style strings (plus a "d"
// suffix for days) and from plain integers, which are seconds.
type Duration time.Duration

// Std returns the value as a time.Duration.
func (d Duration) Std() time.Duration { return time.Duration(d) }

// String implements fmt.Stringer.
func (d Duration) String() string { return time.Duration(d).String() }

// MarshalJSON implements json.Marshaler.
func (d Duration) MarshalJSON() ([]byte, error) { return json.Marshal(d.String()) }

// MarshalYAML implements yaml.Marshaler.
func (d Duration) MarshalYAML() (any, error) { return d.String(), nil }

// UnmarshalYAML implements yaml.Unmarshaler.
func (d *Duration) UnmarshalYAML(n *yaml.Node) error {
	if n.Kind != yaml.ScalarNode {
		return fmt.Errorf("line %d: duration must be a scalar", n.Line)
	}
	v, err := ParseDuration(n.Value)
	if err != nil {
		return fmt.Errorf("line %d: %w", n.Line, err)
	}
	*d = Duration(v)
	return nil
}

// ParseDuration accepts Go durations ("90s", "12h"), a day suffix ("7d") and
// plain integers, which are seconds.
func ParseDuration(s string) (time.Duration, error) {
	s = strings.TrimSpace(s)
	if s == "" {
		return 0, errors.New("empty duration")
	}
	if n, err := strconv.ParseInt(s, 10, 64); err == nil {
		if n > math.MaxInt64/int64(time.Second) || n < math.MinInt64/int64(time.Second) {
			return 0, errors.New("duration out of range")
		}
		return time.Duration(n) * time.Second, nil
	}
	if num, ok := strings.CutSuffix(s, "d"); ok {
		days, err := strconv.ParseFloat(num, 64)
		if err != nil || math.IsNaN(days) || math.IsInf(days, 0) || math.Abs(days) > 365*100 {
			return 0, errors.New("invalid duration")
		}
		return time.Duration(days * float64(24*time.Hour)), nil
	}
	d, err := time.ParseDuration(s)
	if err != nil {
		return 0, errors.New("invalid duration (use \"90s\", \"12h\", \"7d\" or integer seconds)")
	}
	return d, nil
}

// ParseBool accepts true|false|1|0|yes|no, case-insensitive.
func ParseBool(s string) (bool, error) {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "true", "1", "yes":
		return true, nil
	case "false", "0", "no":
		return false, nil
	}
	return false, errors.New("invalid boolean (use true, false, 1, 0, yes or no)")
}

// StringMap is an open key/value section (brand texts, widget options, theme tokens).
type StringMap map[string]string

// envValue is implemented (on the pointer) by types that know how to parse
// themselves from a single environment string.
type envValue interface {
	setFromEnv(raw string) error
}

// HostUser is one host account. Password is plain text or a bcrypt hash
// ("$2a$", "$2b$", "$2y$"); the auth package decides how to verify it.
type HostUser struct {
	Username     string   `yaml:"username" json:"username"`
	Password     Secret   `yaml:"password" json:"password"`
	DisplayName  string   `yaml:"display_name" json:"display_name"`
	AllowedRooms []string `yaml:"allowed_rooms" json:"allowed_rooms"`
}

// HostUsers is the list of host accounts. In YAML it is either a list of maps
// or a single string in the compact form
// "user:pass[:displayName[:room1|room2]]" (users separated by "," or ";") or
// in the MiroTalk JSON form ([{"username":...,"password":...,"displayName":...,"allowedRooms":[...]}]).
type HostUsers []HostUser

// UnmarshalYAML implements yaml.Unmarshaler.
func (h *HostUsers) UnmarshalYAML(n *yaml.Node) error {
	if n.Kind == yaml.ScalarNode {
		users, err := ParseHostUsers(n.Value)
		if err != nil {
			return fmt.Errorf("line %d: %w", n.Line, err)
		}
		*h = users
		return nil
	}
	var list []HostUser
	if err := n.Decode(&list); err != nil {
		return fmt.Errorf("decode host users: %w", err)
	}
	*h = list
	return nil
}

func (h *HostUsers) setFromEnv(raw string) error {
	users, err := ParseHostUsers(raw)
	if err != nil {
		return err
	}
	*h = users
	return nil
}

// ParseHostUsers parses the compact and JSON forms. Error messages never
// include the input, which contains passwords.
func ParseHostUsers(s string) (HostUsers, error) {
	s = strings.TrimSpace(s)
	if s == "" {
		return nil, nil
	}
	if s[0] == '[' || s[0] == '{' {
		return parseHostUsersJSON(s)
	}
	var users HostUsers
	entries := strings.FieldsFunc(s, func(r rune) bool { return r == ',' || r == ';' || r == '\n' })
	for i, e := range entries {
		e = strings.TrimSpace(e)
		if e == "" {
			continue
		}
		parts := strings.SplitN(e, ":", 4)
		if len(parts) < 2 || parts[0] == "" || parts[1] == "" {
			return nil, fmt.Errorf("host users: entry %d is not in the form user:password[:name[:rooms]]", i+1)
		}
		u := HostUser{Username: parts[0], Password: Secret(parts[1])}
		if len(parts) > 2 {
			u.DisplayName = parts[2]
		}
		if len(parts) > 3 && parts[3] != "" {
			for _, r := range strings.Split(parts[3], "|") {
				if r = strings.TrimSpace(r); r != "" {
					u.AllowedRooms = append(u.AllowedRooms, r)
				}
			}
		}
		users = append(users, u)
	}
	return users, nil
}

func parseHostUsersJSON(s string) (HostUsers, error) {
	type jsonUser struct {
		Username         string   `json:"username"`
		Password         string   `json:"password"`
		DisplayName      string   `json:"displayName"`
		DisplayNameSnake string   `json:"display_name"`
		AllowedRooms     []string `json:"allowedRooms"`
		AllowedRoomsSnak []string `json:"allowed_rooms"`
	}
	var raw []jsonUser
	if s[0] == '{' {
		var one jsonUser
		if err := strictJSON(s, &one); err != nil {
			return nil, errors.New("host users: invalid JSON")
		}
		raw = []jsonUser{one}
	} else if err := strictJSON(s, &raw); err != nil {
		return nil, errors.New("host users: invalid JSON")
	}
	users := make(HostUsers, 0, len(raw))
	for _, r := range raw {
		u := HostUser{Username: r.Username, Password: Secret(r.Password), DisplayName: r.DisplayName, AllowedRooms: r.AllowedRooms}
		if u.DisplayName == "" {
			u.DisplayName = r.DisplayNameSnake
		}
		if len(u.AllowedRooms) == 0 {
			u.AllowedRooms = r.AllowedRoomsSnak
		}
		users = append(users, u)
	}
	return users, nil
}

func strictJSON(s string, v any) error {
	dec := json.NewDecoder(strings.NewReader(s))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		return fmt.Errorf("decode json: %w", err)
	}
	return nil
}

// APIKey is one named REST API key (the x-api-key header).
type APIKey struct {
	Name string `yaml:"name" json:"name"`
	Key  Secret `yaml:"key" json:"key"`
}

// APIKeys is the list of REST API keys. From the environment it is a
// comma-separated list of "name:key" pairs.
type APIKeys []APIKey

func (k *APIKeys) setFromEnv(raw string) error {
	var keys APIKeys
	for i, e := range strings.Split(raw, ",") {
		e = strings.TrimSpace(e)
		if e == "" {
			continue
		}
		name, key, ok := strings.Cut(e, ":")
		if !ok || name == "" || key == "" {
			return fmt.Errorf("api keys: entry %d is not in the form name:key", i+1)
		}
		keys = append(keys, APIKey{Name: name, Key: Secret(key)})
	}
	*k = keys
	return nil
}
