package api

import (
	"net/http"
	"slices"
	"strconv"
	"strings"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

const (
	activeRoomsDefaultLimit = 100
	activeRoomsMaxLimit     = 500
)

// ActiveRoom is schema ActiveRoom of [04].
type ActiveRoom struct {
	ID    string `json:"id"`
	Peers int    `json:"peers"`
	Join  string `json:"join"`
}

// ActiveRoomsResponse is schema ActiveRoomsResponse of [04].
type ActiveRoomsResponse struct {
	ActiveRooms []ActiveRoom `json:"activeRooms"`
}

// activeRooms serves listActiveRooms. It is registered without RequireKey on
// purpose ([04]: public by default) and authorises itself: with
// api.active_rooms_auth=required it wants an API key or a host session, and it
// does so BEFORE revealing whether the page is enabled. Breakout rooms and idle
// rooms are never listed; the page is paginated (limit, offset) and sorted by
// peer count, then id. A hub that is busy is listed with the member count the directory gives it (0 when unknown).
func (l *legacyAPI) activeRooms(w http.ResponseWriter, r *http.Request) {
	st := l.Settings()
	if st.ActiveRoomsAuth == "required" {
		_, key := APIKeyName(r.Context())
		if !key && (l.SessionAuth == nil || !l.SessionAuth(r)) {
			w.Header().Set("WWW-Authenticate", "Bearer")
			WriteError(w, r, protocol.CodeAuthUnauthorized, "Authentication is required.", nil)
			return
		}
	}
	if !st.ShowActiveRooms || l.guard.Disabled("activeRooms") {
		WriteError(w, r, protocol.CodeAPIEndpointDisabled, endpointDisabledMessage, nil)
		return
	}
	limit, offset, ok := page(w, r, activeRoomsDefaultLimit, activeRoomsMaxLimit)
	if !ok {
		return
	}
	base, ok := l.baseURL(w, r)
	if !ok {
		return
	}
	all, ok := l.snapshot(w, r)
	if !ok {
		return
	}
	rooms := occupied(all)
	slices.SortFunc(rooms, func(a, b room.RoomSummary) int {
		if a.Members != b.Members {
			return b.Members - a.Members
		}
		return strings.Compare(string(a.ID), string(b.ID))
	})
	lo, hi := window(len(rooms), limit, offset)
	w.Header().Set("X-Total-Count", strconv.Itoa(len(rooms)))
	out := make([]ActiveRoom, 0, hi-lo)
	for _, s := range rooms[lo:hi] {
		out = append(out, ActiveRoom{ID: string(s.ID), Peers: s.Members, Join: base + "/join/" + string(s.ID)})
	}
	writeJSON(w, r, ActiveRoomsResponse{ActiveRooms: out})
}
