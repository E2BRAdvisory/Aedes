package api

// Shared pieces of the legacy REST API v1 ([04] tag "meetings"): getStats,
// createToken, listMeetings, createMeeting, createJoinUrl and listActiveRooms.
// The handlers live in v1_stats.go, v1_token.go, v1_meetings.go, v1_join.go
// and v1_activerooms.go; RegisterLegacyV1 mounts all of them.

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// LegacySettings is the slice of the configuration the legacy routes read on
// every request, so that a reload takes effect at once.
type LegacySettings struct {
	// PublicURL is server.public_url. Every URL the API builds starts from it;
	// the Host header of the request is never used.
	PublicURL string
	// ShowActiveRooms is api.show_active_rooms.
	ShowActiveRooms bool
	// ActiveRoomsAuth is api.active_rooms_auth: "public" or "required".
	ActiveRoomsAuth string
}

// LegacySettingsFrom extracts the settings from a configuration.
func LegacySettingsFrom(c *config.Config) LegacySettings {
	if c == nil {
		return LegacySettings{}
	}
	return LegacySettings{PublicURL: c.Server.PublicURL, ShowActiveRooms: c.API.ShowActiveRooms, ActiveRoomsAuth: c.API.ActiveRoomsAuth}
}

// LegacyDeps are the collaborators of the legacy routes.
type LegacyDeps struct {
	// Directory is the read-only room view. Nil behaves as an empty directory.
	Directory RoomDirectory
	// Settings returns the current settings. Required.
	Settings func() LegacySettings
	// JWT issues the peer tokens of POST /token and POST /join. Nil makes both
	// answer 403 api.endpoint_disabled.
	JWT *auth.PeerJWT
	// Hosts verifies the credentials of POST /token when host users are
	// configured. Nil or empty: the API key is the only authentication and the
	// token may be issued for any username and any room.
	Hosts *auth.HostUsers
	// Pool runs the bcrypt comparisons off the request goroutine. Nil falls
	// back to a synchronous check (tests, tools).
	Pool auth.BcryptPool
	// SessionAuth tells whether the request carries a valid host session; it
	// is consulted only when api.active_rooms_auth is "required". Nil: only an
	// API key opens the page.
	SessionAuth func(*http.Request) bool
	// Limiter and ClientIP bound the password guesses of the host-user check
	// ("charge first": Attempt, then verify, then Reset or Refund). With host
	// users configured, a request that carries credentials is refused when
	// either is nil or the address is unknown (fail closed). Without host
	// users they are not used.
	Limiter  *auth.AttemptLimiter
	ClientIP func(*http.Request) (netip.Addr, bool)
	// Logger receives the failures; nil means slog.Default.
	Logger *slog.Logger
	// Now is the clock; nil means time.Now.
	Now func() time.Time
}

type legacyAPI struct {
	LegacyDeps
	log   *slog.Logger
	guard *Guard
}

func (l *legacyAPI) now() time.Time {
	if l.Now != nil {
		return l.Now().UTC()
	}
	return time.Now().UTC()
}

// RegisterLegacyV1 mounts the six legacy routes. Five go through
// Router.Protect; activeRooms is public on purpose ([04]) and authorises
// itself according to api.active_rooms_auth.
//
// Two consequences of the contract in [04] the operator and the wiring must
// know:
//   - with no host user configured the API key is the only authentication of
//     POST /token and POST /join: whoever holds a key can mint tokens, presenter
//     ones included, for any room;
//   - the peer token of POST /join travels in the `token` query parameter of the
//     returned URL: the wiring (access log, proxies) must redact it.
func RegisterLegacyV1(rt *Router, d LegacyDeps) {
	if d.Settings == nil {
		panic("api: RegisterLegacyV1 requires Settings")
	}
	l := &legacyAPI{LegacyDeps: d, log: d.Logger, guard: rt.guard}
	if l.log == nil {
		l.log = slog.Default()
	}
	rt.Protect("stats").Get("/api/v1/stats", l.stats)
	rt.Protect("token").Post("/api/v1/token", l.token)
	rt.Protect("meetings").Get("/api/v1/meetings", l.meetings)
	rt.Protect("meeting").Post("/api/v1/meeting", l.meeting)
	rt.Protect("join").Post("/api/v1/join", l.join)
	rt.Legacy.Get("/api/v1/activeRooms", l.activeRooms)
}

// writeJSON answers 200 with v. Responses are never cached: they hold tokens
// or the live state of the rooms.
func writeJSON(w http.ResponseWriter, r *http.Request, v any) {
	raw, err := json.Marshal(v)
	if err != nil {
		WriteError(w, r, protocol.CodeInternal, "", nil)
		return
	}
	h := w.Header()
	h.Set("Content-Type", "application/json; charset=utf-8")
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(append(raw, '\n')) // a failed write means the client is gone
}

// snapshot reads every hub through the directory; false means the answer was
// already written.
func (l *legacyAPI) snapshot(w http.ResponseWriter, r *http.Request) ([]room.RoomSummary, bool) {
	if l.Directory == nil {
		return nil, true
	}
	all, err := l.Directory.Snapshot(r.Context())
	if err != nil {
		logging.FromContext(r.Context(), l.log).WarnContext(r.Context(), "room snapshot failed", slog.String("err", err.Error()))
		WriteError(w, r, protocol.CodeServerBusy, "The room directory is not available, retry shortly.", nil)
		return nil, false
	}
	return all, true
}

// occupied keeps the main rooms that have members (or whose hub did not
// answer). Breakout sub-hubs belong to their main room and are never listed.
func occupied(all []room.RoomSummary) []room.RoomSummary {
	out := make([]room.RoomSummary, 0, len(all))
	for _, s := range all {
		if s.Breakout || (s.Members <= 0 && !s.Busy) {
			continue
		}
		out = append(out, s)
	}
	return out
}

// baseURL is server.public_url without a trailing slash.
func (l *legacyAPI) baseURL(w http.ResponseWriter, r *http.Request) (string, bool) {
	u := strings.TrimRight(l.Settings().PublicURL, "/")
	if u == "" {
		logging.FromContext(r.Context(), l.log).ErrorContext(r.Context(), "server.public_url is not configured, cannot build URLs")
		WriteError(w, r, protocol.CodeInternal, "", nil)
		return "", false
	}
	return u, true
}

// newRoomID is a random UUIDv4 (crypto/rand): a valid main room id.
func newRoomID() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	h := hex.EncodeToString(b[:])
	return h[0:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:], nil
}

// page reads limit and offset; a malformed value is a 400.
func page(w http.ResponseWriter, r *http.Request, defLimit, maxLimit int) (limit, offset int, ok bool) {
	limit = defLimit
	q := r.URL.Query()
	for _, p := range []struct {
		name string
		dst  *int
		min  int
		max  int
	}{{"limit", &limit, 1, maxLimit}, {"offset", &offset, 0, 1 << 30}} {
		v := q.Get(p.name)
		if v == "" {
			continue
		}
		n, err := strconv.Atoi(v)
		if err != nil || n < p.min || n > p.max {
			WriteError(w, r, protocol.CodeAPIBadRequest, "Invalid "+p.name+".", map[string]any{"field": p.name})
			return 0, 0, false
		}
		*p.dst = n
	}
	return limit, offset, true
}

func window(n, limit, offset int) (lo, hi int) {
	lo = min(offset, n)
	return lo, min(lo+limit, n)
}
