package logging

import (
	"context"
	"log/slog"
	"time"
)

// Standard attribute keys ([01] 6.2). Use these constants (or the constructors
// below) so that dashboards and the redaction handler agree on the names.
const (
	KeyRequestID  = "request_id"  // HTTP, from middleware/requestid.go
	KeyConnID     = "conn_id"     // WS, uuidv7 per connection
	KeyRoomID     = "room_id"     // WS, hub, REST; hashed with log.hash_room_ids
	KeyPeerID     = "peer_id"     // WS, hub; never peer names unless log.level=debug
	KeyType       = "type"        // WS envelope type
	KeyMsgID      = "msg_id"      // WS envelope id
	KeyRemoteIP   = "remote_ip"   // HTTP/WS; anonymised with log.anonymize_ip
	KeyErrCode    = "err_code"    // protocol.ErrorCode
	KeyDurationMS = "duration_ms" // HTTP, hub command (debug)
	KeyProvider   = "provider"    // AI
	KeyModel      = "model"       // AI
	KeyCapability = "capability"  // AI
)

// ctxKey is the private context key type; one key per standard attribute that
// is fixed for the lifetime of a request or connection.
type ctxKey int

const (
	ctxRequestID ctxKey = iota
	ctxConnID
	ctxRoomID
	ctxPeerID
	ctxRemoteIP
	ctxKeyCount
)

// ctxAttrOrder lists the context-carried attributes in output order.
var ctxAttrOrder = [ctxKeyCount]string{
	ctxRequestID: KeyRequestID,
	ctxConnID:    KeyConnID,
	ctxRoomID:    KeyRoomID,
	ctxPeerID:    KeyPeerID,
	ctxRemoteIP:  KeyRemoteIP,
}

func withValue(ctx context.Context, k ctxKey, v string) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	return context.WithValue(ctx, k, v)
}

func value(ctx context.Context, k ctxKey) string {
	if ctx == nil {
		return ""
	}
	v, _ := ctx.Value(k).(string)
	return v
}

// WithRequestID returns ctx carrying the HTTP request id (the accessor lives
// here, not in httpserver, because api may not import httpserver: D-09).
func WithRequestID(ctx context.Context, id string) context.Context {
	return withValue(ctx, ctxRequestID, id)
}

// RequestID returns the request id stored by WithRequestID, or "".
func RequestID(ctx context.Context) string { return value(ctx, ctxRequestID) }

// WithConnID returns ctx carrying the WebSocket connection id.
func WithConnID(ctx context.Context, id string) context.Context {
	return withValue(ctx, ctxConnID, id)
}

// ConnID returns the connection id stored by WithConnID, or "".
func ConnID(ctx context.Context) string { return value(ctx, ctxConnID) }

// WithRoomID returns ctx carrying the (raw) room id; hashing, when enabled,
// is applied by the handler.
func WithRoomID(ctx context.Context, id string) context.Context {
	return withValue(ctx, ctxRoomID, id)
}

// RoomID returns the room id stored by WithRoomID, or "".
func RoomID(ctx context.Context) string { return value(ctx, ctxRoomID) }

// WithPeerID returns ctx carrying the peer id.
func WithPeerID(ctx context.Context, id string) context.Context {
	return withValue(ctx, ctxPeerID, id)
}

// PeerID returns the peer id stored by WithPeerID, or "".
func PeerID(ctx context.Context) string { return value(ctx, ctxPeerID) }

// WithRemoteIP returns ctx carrying the client address (as resolved by the
// real-ip middleware); anonymisation, when enabled, is applied by the handler.
func WithRemoteIP(ctx context.Context, ip string) context.Context {
	return withValue(ctx, ctxRemoteIP, ip)
}

// RemoteIP returns the address stored by WithRemoteIP, or "".
func RemoteIP(ctx context.Context) string { return value(ctx, ctxRemoteIP) }

// Attrs returns the standard attributes carried by ctx, in a fixed order,
// omitting the ones that are not set.
func Attrs(ctx context.Context) []slog.Attr {
	var out []slog.Attr
	for k := ctxKey(0); k < ctxKeyCount; k++ {
		if v := value(ctx, k); v != "" {
			out = append(out, slog.String(ctxAttrOrder[k], v))
		}
	}
	return out
}

// FromContext returns l enriched with the standard attributes carried by ctx
// (request_id, conn_id, room_id, peer_id, remote_ip). With no attribute set it
// returns l itself. A nil l means slog.Default(). The attributes pass through
// l's handler, so a logger from New still redacts, hashes and anonymises them.
func FromContext(ctx context.Context, l *slog.Logger) *slog.Logger {
	if l == nil {
		l = slog.Default()
	}
	attrs := Attrs(ctx)
	if len(attrs) == 0 {
		return l
	}
	args := make([]any, len(attrs))
	for i, a := range attrs {
		args[i] = a
	}
	return l.With(args...)
}

// MsgType is the envelope type attribute of a WS message.
func MsgType(t string) slog.Attr { return slog.String(KeyType, t) }

// MsgID is the envelope id attribute of a WS message.
func MsgID(id string) slog.Attr { return slog.String(KeyMsgID, id) }

// ErrCode is the stable error code attribute (any string-based type, e.g.
// protocol.ErrorCode; logging cannot import protocol).
func ErrCode[T ~string](code T) slog.Attr { return slog.String(KeyErrCode, string(code)) }

// DurationMS is the duration attribute, in fractional milliseconds.
func DurationMS(d time.Duration) slog.Attr {
	return slog.Float64(KeyDurationMS, float64(d)/float64(time.Millisecond))
}

// Provider, Model and Capability are the AI attributes; callers must never
// put prompts or keys in a log line.
func Provider(id string) slog.Attr { return slog.String(KeyProvider, id) }

// Model is the AI model attribute.
func Model(id string) slog.Attr { return slog.String(KeyModel, id) }

// Capability is the AI capability attribute (chat, translate, transcribe, ...).
func Capability(c string) slog.Attr { return slog.String(KeyCapability, c) }
