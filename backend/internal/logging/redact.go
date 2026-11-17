package logging

import (
	"bytes"
	"context"
	"encoding"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"reflect"
	"strings"
	"time"
)

// RedactOptions configures the privacy transforms of a RedactHandler. Secret
// redaction is not optional.
type RedactOptions struct {
	// AnonymizeIP truncates remote_ip-style values (remote_ip, remoteIp,
	// remote_addr, client_ip, ip, ...) to /24 (v4) or /48 (v6), wherever they
	// appear: attributes, group members, map entries and struct fields.
	AnonymizeIP bool
	// HashRoomIDs replaces room_id / roomId with a hash of the id.
	HashRoomIDs bool
	// RoomHashKey, when non-empty, makes that hash an HMAC-SHA256 under the key
	// (HashRoomIDWithKey) instead of the plain SHA-256 (HashRoomID): the process
	// key of [03] 3 (room_hash), which makes ids correlatable but not guessable.
	RoomHashKey SecretKey
}

const (
	// maxDepth bounds the recursion into values of unknown shape.
	maxDepth = 8
	// maxNodes is the budget of values visited per record, so that a graph with
	// shared (not only cyclic) references cannot expand exponentially.
	maxNodes = 1000

	unprintable = "[unprintable]"
	cycleMarker = "[cycle]"
	cutMarker   = "[truncated]"
)

// RedactHandler wraps any slog.Handler and guarantees that what reaches it is
// free of secrets. For every record, and for every attribute given to With:
//
//   - attributes whose key is sensitive (IsSensitiveKey) have their whole value
//     replaced by "[redacted]", and so does everything below a group
//     (slog.Group or WithGroup) with such a name; a bool, number or duration
//     under a key of the scalar allowlist (keys.go) is the one exception;
//   - slog.LogValuer values are resolved first, then treated like plain ones;
//   - strings (message included) go through ScrubString;
//   - error values become their scrubbed message;
//   - maps, slices, arrays, structs and pointers are rebuilt with the same
//     rules applied to keys and leaves (config.Secret and every LogValuer found
//     inside are resolved too), within a budget of 1000 values and a depth of 8,
//     with cycles cut at "[cycle]";
//   - a panic in an Error, String, LogValue, MarshalJSON or MarshalText method
//     of a logged value becomes "[unprintable]" and never reaches the caller;
//   - with RedactOptions, IP values are anonymised and room ids hashed, in
//     attributes and inside nested values alike.
//
// A RedactHandler is immutable and safe for concurrent use whenever the
// wrapped handler is.
type RedactHandler struct {
	next      slog.Handler
	opts      RedactOptions
	sensitive bool // inside a WithGroup whose name is sensitive
}

var _ slog.Handler = (*RedactHandler)(nil)

// NewRedactHandler wraps next.
func NewRedactHandler(next slog.Handler, opts RedactOptions) *RedactHandler {
	opts.RoomHashKey = append(SecretKey(nil), opts.RoomHashKey...)
	return &RedactHandler{next: next, opts: opts}
}

// Enabled implements slog.Handler.
func (h *RedactHandler) Enabled(ctx context.Context, l slog.Level) bool {
	return h.next.Enabled(ctx, l)
}

// Handle implements slog.Handler. It hands the wrapped handler a copy of the
// record: the caller's record is never modified.
func (h *RedactHandler) Handle(ctx context.Context, r slog.Record) error {
	nr := slog.NewRecord(r.Time, r.Level, ScrubString(r.Message), r.PC)
	w := walk{h: h, budget: maxNodes}
	r.Attrs(func(a slog.Attr) bool {
		nr.AddAttrs(h.attr(a, h.sensitive, &w))
		return true
	})
	return h.next.Handle(ctx, nr)
}

// WithAttrs implements slog.Handler; the attributes are redacted now, once.
func (h *RedactHandler) WithAttrs(attrs []slog.Attr) slog.Handler {
	if len(attrs) == 0 {
		return h
	}
	w := walk{h: h, budget: maxNodes}
	out := make([]slog.Attr, len(attrs))
	for i, a := range attrs {
		out[i] = h.attr(a, h.sensitive, &w)
	}
	return &RedactHandler{next: h.next.WithAttrs(out), opts: h.opts, sensitive: h.sensitive}
}

// WithGroup implements slog.Handler.
func (h *RedactHandler) WithGroup(name string) slog.Handler {
	if name == "" {
		return h
	}
	return &RedactHandler{
		next:      h.next.WithGroup(name),
		opts:      h.opts,
		sensitive: h.sensitive || IsSensitiveKey(name),
	}
}

func (h *RedactHandler) hashRoom(id string) string {
	if len(h.opts.RoomHashKey) > 0 {
		return HashRoomIDWithKey(h.opts.RoomHashKey, id)
	}
	return HashRoomID(id)
}

func (h *RedactHandler) anonymize(text string) string {
	if ip, ok := AnonymizeIP(text); ok {
		return ip
	}
	return InvalidIP
}

// keySensitive reports whether key must have its value redacted. mapKey is true
// for the keys of maps, where the exact keys t and ct (connect-ticket query
// parameters of url.Values and request forms) count too.
func keySensitive(key string, mapKey bool) bool {
	return IsSensitiveKey(key) || (mapKey && isTicketMapKey(key))
}

// attr returns the redacted form of a. sensitive is true below a sensitive group.
func (h *RedactHandler) attr(a slog.Attr, sensitive bool, w *walk) slog.Attr {
	if a.Key == "" && a.Value.Equal(slog.Value{}) {
		return a // slog ignores the zero Attr; keep it that way
	}
	v := resolve(a.Value)
	if v.Kind() == slog.KindGroup {
		if a.Key != "" && keySensitive(a.Key, false) {
			return slog.String(a.Key, Redacted)
		}
		members := v.Group()
		out := make([]slog.Attr, 0, len(members))
		for _, m := range members {
			out = append(out, h.attr(m, sensitive, w))
		}
		return slog.Attr{Key: a.Key, Value: slog.GroupValue(out...)}
	}
	if sensitive || (keySensitive(a.Key, false) && (!keyAllowsScalar(a.Key) || !scalarValue(v))) {
		return slog.String(a.Key, Redacted)
	}
	switch {
	case h.opts.AnonymizeIP && isIPKey(a.Key):
		return slog.String(a.Key, h.anonymize(valueText(v)))
	case h.opts.HashRoomIDs && isRoomKey(a.Key):
		return slog.String(a.Key, h.hashRoom(valueText(v)))
	}
	return slog.Attr{Key: a.Key, Value: w.value(v)}
}

// resolve is slog.Value.Resolve with one difference: when a LogValue method
// panics, slog substitutes an error carrying the panic site and a stack trace;
// that is an internal detail with no place in a log line, so it becomes
// "[unprintable]".
func resolve(v slog.Value) slog.Value {
	v = v.Resolve()
	if v.Kind() == slog.KindAny {
		if x := v.Any(); !isNilPointer(x) {
			if err, ok := x.(error); ok && strings.HasPrefix(callError(err), "LogValue panicked") {
				return slog.StringValue(unprintable)
			}
		}
	}
	return v
}

// scalarValue reports whether v is a bool, number or duration: a value that
// carries no free text.
func scalarValue(v slog.Value) bool {
	switch v.Kind() {
	case slog.KindBool, slog.KindInt64, slog.KindUint64, slog.KindFloat64, slog.KindDuration:
		return true
	case slog.KindAny:
		return scalarAny(v.Any())
	}
	return false
}

func scalarAny(x any) bool {
	if x == nil {
		return false
	}
	return scalarKind(reflect.ValueOf(x))
}

func scalarKind(rv reflect.Value) bool {
	for rv.Kind() == reflect.Interface && !rv.IsNil() {
		rv = rv.Elem()
	}
	switch rv.Kind() {
	case reflect.Bool, reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64,
		reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64,
		reflect.Float32, reflect.Float64:
		return true
	}
	return false
}

// valueText renders a non-group value for the IP and room-id transforms.
func valueText(v slog.Value) string {
	if v.Kind() == slog.KindAny {
		return textOf(v.Any())
	}
	return v.String()
}

func textOf(x any) string {
	switch t := x.(type) {
	case nil:
		return ""
	case string:
		return t
	case fmt.Stringer:
		if isNilPointer(x) {
			return ""
		}
		return callString(t)
	}
	return fmt.Sprint(x)
}

func isNilPointer(x any) bool {
	if x == nil {
		return false
	}
	rv := reflect.ValueOf(x)
	return rv.Kind() == reflect.Pointer && rv.IsNil()
}

// Calls into methods of logged values, each guarded: slog itself survives such
// panics ("!PANIC"), so the wrapper must not be the one that lets them through.

func callError(err error) (s string) {
	defer func() {
		if recover() != nil {
			s = unprintable
		}
	}()
	return err.Error()
}

func callString(st fmt.Stringer) (s string) {
	defer func() {
		if recover() != nil {
			s = unprintable
		}
	}()
	return st.String()
}

func callMarshalJSON(m json.Marshaler) (b []byte, ok bool) {
	defer func() {
		if recover() != nil {
			b, ok = nil, false
		}
	}()
	b, err := m.MarshalJSON()
	return b, err == nil
}

func callMarshalText(m encoding.TextMarshaler) (b []byte, ok bool) {
	defer func() {
		if recover() != nil {
			b, ok = nil, false
		}
	}()
	b, err := m.MarshalText()
	return b, err == nil
}

// walk is the state of one record's traversal of values of unknown shape.
type walk struct {
	h      *RedactHandler
	budget int
	path   [maxDepth + 2]visit
	n      int
}

// visit identifies a container on the current path, to cut cycles.
type visit struct {
	ptr uintptr
	typ reflect.Type
	len int
}

func (w *walk) enter(rv reflect.Value) bool {
	v := visit{ptr: rv.Pointer(), typ: rv.Type()}
	if rv.Kind() == reflect.Slice {
		v.len = rv.Len()
	}
	for i := 0; i < w.n; i++ {
		if w.path[i] == v {
			return false
		}
	}
	if w.n < len(w.path) {
		w.path[w.n] = v
		w.n++
	}
	return true
}

func (w *walk) leave() {
	if w.n > 0 {
		w.n--
	}
}

// value redacts a resolved, non-group slog.Value.
func (w *walk) value(v slog.Value) slog.Value {
	switch v.Kind() {
	case slog.KindString:
		return slog.StringValue(ScrubString(v.String()))
	case slog.KindAny:
		return anyToValue(w.sanitize(v.Any(), 0))
	default: // bool, ints, floats, duration, time: not carriers of free text
		return v
	}
}

// anyToValue converts a sanitized tree back to a slog.Value (strings stay
// strings so text and JSON handlers render them natively).
func anyToValue(x any) slog.Value {
	if s, ok := x.(string); ok {
		return slog.StringValue(s)
	}
	return slog.AnyValue(x)
}

// valueToAny converts an already redacted slog.Value to plain data.
func valueToAny(v slog.Value) any {
	if v.Kind() == slog.KindGroup {
		m := make(map[string]any, len(v.Group()))
		for _, a := range v.Group() {
			m[a.Key] = valueToAny(a.Value)
		}
		return m
	}
	return v.Any()
}

// sanitize returns a copy of x in which every string is scrubbed, every
// sensitive map key or struct field is redacted and every LogValuer, error,
// Stringer and Marshaler is flattened to plain data. It never panics.
func (w *walk) sanitize(x any, depth int) (out any) {
	defer func() {
		if recover() != nil {
			out = unprintable
		}
	}()
	if x == nil {
		return nil
	}
	if w.budget--; w.budget < 0 {
		return cutMarker
	}
	if depth > maxDepth {
		return "[max-depth]"
	}
	switch t := x.(type) {
	case string:
		return ScrubString(t)
	case bool, int, int8, int16, int32, int64, uint, uint8, uint16, uint32, uint64,
		float32, float64, time.Time, time.Duration, json.Number:
		return x
	case slog.Value:
		return valueToAny(w.h.attr(slog.Attr{Key: "v", Value: t}, false, w).Value)
	case slog.Attr:
		ra := w.h.attr(t, false, w)
		return map[string]any{ra.Key: valueToAny(ra.Value)}
	case []byte:
		return ScrubString(string(t))
	}

	rv := reflect.ValueOf(x)
	if k := rv.Kind(); (k == reflect.Pointer || k == reflect.Interface || k == reflect.Map || k == reflect.Slice || k == reflect.Func || k == reflect.Chan) && rv.IsNil() {
		return nil
	}

	// Types whose default rendering would expose credentials.
	switch t := x.(type) {
	case *url.Userinfo:
		return ScrubString(t.Username()) // never the password
	case *url.URL:
		return ScrubString(t.Redacted())
	case url.URL:
		return ScrubString(t.Redacted())
	case *http.Request:
		m := map[string]any{"method": ScrubString(t.Method), "host": ScrubString(t.Host)}
		if t.URL != nil {
			m["url"] = ScrubString(t.URL.Redacted())
		}
		return m
	}

	// Method-bearing types are flattened through the method that the handlers
	// themselves would use, so the output is what would have been logged.
	switch t := x.(type) {
	case slog.LogValuer:
		return valueToAny(w.h.attr(slog.Attr{Key: "v", Value: slog.AnyValue(t)}, false, w).Value)
	case error:
		return ScrubString(callError(t))
	case json.Marshaler:
		if b, ok := callMarshalJSON(t); ok {
			dec := json.NewDecoder(bytes.NewReader(b))
			dec.UseNumber()
			var generic any
			if dec.Decode(&generic) == nil {
				return w.sanitize(generic, depth+1)
			}
		}
		return ScrubString(fmt.Sprintf("%T", x))
	case encoding.TextMarshaler:
		if b, ok := callMarshalText(t); ok {
			return ScrubString(string(b))
		}
		return ScrubString(fmt.Sprintf("%T", x))
	case fmt.Stringer:
		return ScrubString(callString(t))
	}

	return w.sanitizeReflect(rv, depth)
}

func (w *walk) sanitizeReflect(rv reflect.Value, depth int) any {
	switch rv.Kind() {
	case reflect.Pointer:
		if rv.IsNil() {
			return nil
		}
		if !w.enter(rv) {
			return cycleMarker
		}
		defer w.leave()
		return w.sanitizeElem(rv.Elem(), depth+1)
	case reflect.Interface:
		if rv.IsNil() {
			return nil
		}
		return w.sanitizeElem(rv.Elem(), depth+1)
	case reflect.String:
		return ScrubString(rv.String())
	case reflect.Bool:
		return rv.Bool()
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		return rv.Int()
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64, reflect.Uintptr:
		return rv.Uint()
	case reflect.Float32, reflect.Float64:
		return rv.Float()
	case reflect.Slice, reflect.Array:
		if rv.Kind() == reflect.Slice {
			if rv.IsNil() {
				return nil
			}
			if rv.Len() > 0 {
				if !w.enter(rv) {
					return cycleMarker
				}
				defer w.leave()
			}
		}
		if rv.Type().Elem().Kind() == reflect.Uint8 { // named []byte types
			b := make([]byte, rv.Len())
			reflect.Copy(reflect.ValueOf(b), rv)
			return ScrubString(string(b))
		}
		s := make([]any, 0, min(rv.Len(), maxNodes))
		for i := 0; i < rv.Len(); i++ {
			if w.budget <= 0 {
				s = append(s, cutMarker)
				break
			}
			s = append(s, w.sanitizeElem(rv.Index(i), depth+1))
		}
		return s
	case reflect.Map:
		if rv.IsNil() {
			return nil
		}
		if !w.enter(rv) {
			return cycleMarker
		}
		defer w.leave()
		m := make(map[string]any, min(rv.Len(), maxNodes))
		it := rv.MapRange()
		for it.Next() {
			if w.budget <= 0 {
				m["…"] = cutMarker
				break
			}
			rawKey := mapKeyString(it.Key())
			m[ScrubString(rawKey)] = w.member(rawKey, it.Value(), true, depth)
		}
		return m
	case reflect.Struct:
		return w.sanitizeStruct(rv, depth)
	default: // chan, func, complex, unsafe pointer: nothing worth printing
		return fmt.Sprintf("%T", rv.Interface())
	}
}

func (w *walk) sanitizeStruct(rv reflect.Value, depth int) any {
	t := rv.Type()
	m := make(map[string]any, t.NumField())
	for i := 0; i < t.NumField(); i++ {
		f := t.Field(i)
		if !f.IsExported() {
			continue
		}
		name := f.Name
		if tag, _, _ := strings.Cut(f.Tag.Get("json"), ","); tag == "-" {
			continue
		} else if tag != "" {
			name = tag
		}
		key := name
		if !IsSensitiveKey(name) && IsSensitiveKey(f.Name) {
			key = f.Name
		}
		if w.budget <= 0 {
			m["…"] = cutMarker
			break
		}
		m[name] = w.member(key, rv.Field(i), false, depth)
	}
	return m
}

// member sanitizes one map entry or struct field under its key: redacted when
// the key is sensitive (unless the value is an allowlisted scalar), anonymised
// or hashed when the key names an IP or a room id.
func (w *walk) member(key string, rv reflect.Value, mapKey bool, depth int) any {
	if keySensitive(key, mapKey) && (!keyAllowsScalar(key) || !scalarKind(rv)) {
		return Redacted
	}
	switch {
	case w.h.opts.AnonymizeIP && isIPKey(key):
		return w.h.anonymize(textOfValue(rv))
	case w.h.opts.HashRoomIDs && isRoomKey(key):
		return w.h.hashRoom(textOfValue(rv))
	}
	return w.sanitizeElem(rv, depth+1)
}

func textOfValue(rv reflect.Value) string {
	if rv.CanInterface() {
		return textOf(rv.Interface())
	}
	return fmt.Sprint(rv)
}

// sanitizeElem sanitizes a reflected element, going through its interface
// value (so that methods are honoured) when it is accessible.
func (w *walk) sanitizeElem(rv reflect.Value, depth int) any {
	if rv.CanInterface() {
		return w.sanitize(rv.Interface(), depth)
	}
	return w.sanitizeReflect(rv, depth)
}

func mapKeyString(k reflect.Value) string {
	if k.Kind() == reflect.String {
		return k.String()
	}
	if k.CanInterface() {
		return textOf(k.Interface())
	}
	return fmt.Sprint(k)
}
