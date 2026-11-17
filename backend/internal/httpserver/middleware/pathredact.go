package middleware

import (
	"strings"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// LogOption adjusts what AccessLog and Recover write.
type LogOption func(*logOptions)

type logOptions struct{ redact func(string) string }

// WithPathRedactor sets the function applied to the request path before it is
// logged. Use RoomPathRedactor when log.hash_room_ids is on.
func WithPathRedactor(f func(path string) string) LogOption {
	return func(o *logOptions) { o.redact = f }
}

func newLogOptions(opts []LogOption) logOptions {
	var o logOptions
	for _, f := range opts {
		f(&o)
	}
	return o
}

// RoomPathRedactor returns the path redactor for log.hash_room_ids: it replaces
// the room slug of the page routes /{roomId} and /join/{roomId} (and the
// Mattermost /mattermost/join/{roomToken}) with hash(slug). Paths whose first
// segment is reserved (protocol.IsReservedRoomID: /api, /assets, /ws, /healthz,
// robots.txt, ...) and "/" stay readable. The REST routes of [04] carry room ids
// in the query or body, never in the path, so nothing else needs hiding.
// Anything after the slug ("/slug/extra") is kept. hash is typically
// logging.HashRoomID or a closure over logging.HashRoomIDWithKey.
func RoomPathRedactor(hash func(string) string) func(string) string {
	return func(path string) string {
		if len(path) < 2 || path[0] != '/' {
			return path
		}
		segs := strings.Split(path[1:], "/")
		// Logical segments: empty ones ("//slug", "/join//slug") are skipped when
		// choosing, so repeated slashes cannot keep a slug in the clear.
		var at []int
		for i, sg := range segs {
			if sg != "" {
				at = append(at, i)
			}
		}
		if len(at) == 0 {
			return path
		}
		l := func(i int) string { return segs[at[i]] }
		idx := -1
		switch {
		case !protocol.IsReservedRoomID(l(0)):
			idx = at[0]
		case len(at) >= 2 && strings.EqualFold(l(0), "join"):
			idx = at[1]
		case len(at) >= 3 && strings.EqualFold(l(0), "mattermost") && strings.EqualFold(l(1), "join"):
			idx = at[2]
		}
		if idx < 0 {
			return path
		}
		segs[idx] = hash(segs[idx])
		return "/" + strings.Join(segs, "/")
	}
}
