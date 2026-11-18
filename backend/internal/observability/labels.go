package observability

import (
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
)

// OtherLabel replaces every label value that is not part of the allowed set.
const OtherLabel = "other"

// closedSet maps a value to itself when it belongs to a fixed set, else to OtherLabel.
// The set can be swapped (provider ids after a configuration reload).
type closedSet struct {
	v atomic.Pointer[map[string]struct{}]
}

func newClosedSet(values ...string) *closedSet {
	c := &closedSet{}
	c.Set(values)
	return c
}

// Set replaces the members.
func (c *closedSet) Set(values []string) {
	m := make(map[string]struct{}, len(values))
	for _, s := range values {
		m[s] = struct{}{}
	}
	c.v.Store(&m)
}

// Value returns s when it is a member and OtherLabel otherwise.
func (c *closedSet) Value(s string) string {
	if _, ok := (*c.v.Load())[s]; ok {
		return s
	}
	return OtherLabel
}

// boundedSet admits at most max distinct values that match a conservative shape
// ([a-z0-9_.-], short) and maps everything else to OtherLabel. It is the guard for
// label values that come from code (route patterns, message types, class names) and
// not from users, so that a bug can never create unbounded series.
type boundedSet struct {
	mu   sync.Mutex
	ok   func(string) bool
	max  int
	seen map[string]struct{}
}

var defaultShape = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_]{0,31}$`)

func newBoundedSet(max int, re *regexp.Regexp) *boundedSet {
	if re == nil {
		re = defaultShape
	}
	return &boundedSet{ok: re.MatchString, max: max, seen: map[string]struct{}{}}
}

// Value returns s if it is admitted.
func (b *boundedSet) Value(s string) string {
	if !b.ok(s) {
		return OtherLabel
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if _, ok := b.seen[s]; ok {
		return s
	}
	if len(b.seen) >= b.max {
		return OtherLabel
	}
	b.seen[s] = struct{}{}
	return s
}

// statusLabel renders an HTTP status; anything outside 100..599 becomes "0".
func statusLabel(code int) string {
	if code < 100 || code > 599 {
		return "0"
	}
	return strconv.Itoa(code)
}

// wsCloseLabel renders a WebSocket close code (1000..4999), else OtherLabel.
func wsCloseLabel(code int) string {
	if code < 1000 || code > 4999 {
		return OtherLabel
	}
	return strconv.Itoa(code)
}

// routeOK accepts a chi route PATTERN: every segment is a parameter ({name}), a wildcard (*)
// or a short literal that starts with a letter. A raw path with an id (uuid, number) fails.
func routeOK(s string) bool {
	if s == "/" || s == unmatchedRoute {
		return true
	}
	if len(s) > 96 || !strings.HasPrefix(s, "/") {
		return false
	}
	for _, seg := range strings.Split(s[1:], "/") {
		switch {
		case seg == "*", seg == "":
		case strings.HasPrefix(seg, "{") && strings.HasSuffix(seg, "}") && len(seg) <= 34:
		case routeLiteral.MatchString(seg):
		default:
			return false
		}
	}
	return true
}

var routeLiteral = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_.\-]{0,31}$`)
