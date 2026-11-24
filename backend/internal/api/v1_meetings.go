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
	meetingsDefaultLimit = 500
	meetingsMaxLimit     = 1000
)

// MeetingPeer is schema MeetingPeer of [04]: public peer state, never a token,
// a password or an address. The RoomDirectory port hands out counters only
// (room.RoomSummary), so Peers stays empty until the port carries the public state of the
// members; peerCount is real (cmd/server roomDirectory, P2-T27).
type MeetingPeer struct {
	PeerID            string `json:"peer_id"`
	PeerName          string `json:"peer_name"`
	PeerAvatar        any    `json:"peer_avatar"`
	PeerPresenter     bool   `json:"peer_presenter"`
	PeerVideo         bool   `json:"peer_video"`
	PeerAudio         bool   `json:"peer_audio"`
	PeerVideoStatus   bool   `json:"peer_video_status"`
	PeerAudioStatus   bool   `json:"peer_audio_status"`
	PeerScreenStatus  bool   `json:"peer_screen_status"`
	PeerHandStatus    bool   `json:"peer_hand_status"`
	PeerRecStatus     bool   `json:"peer_rec_status"`
	PeerPrivacyStatus bool   `json:"peer_privacy_status"`
	OS                string `json:"os,omitempty"`
	Browser           string `json:"browser,omitempty"`
}

// Meeting is schema Meeting of [04]. Busy is an addition: the hub of the room
// did not answer in time, so its counters are unknown.
type Meeting struct {
	RoomID    string        `json:"roomId"`
	Locked    *bool         `json:"locked,omitempty"`
	PeerCount int           `json:"peerCount"`
	Peers     []MeetingPeer `json:"peers"`
	Busy      bool          `json:"busy,omitempty"`
}

// MeetingsResponse is schema MeetingsResponse of [04].
type MeetingsResponse struct {
	Meetings []Meeting `json:"meetings"`
}

// MeetingsLegacyMapResponse is schema MeetingsLegacyMapResponse of [04].
type MeetingsLegacyMapResponse struct {
	Meetings map[string]map[string]MeetingPeer `json:"meetings"`
}

// sortRooms orders by id so that pages are stable.
func sortRooms(rs []room.RoomSummary) {
	slices.SortFunc(rs, func(a, b room.RoomSummary) int { return strings.Compare(string(a.ID), string(b.ID)) })
}

// meetings serves listMeetings. The password and lock hash of a room are not
// reachable from here: RoomSummary does not carry them.
func (l *legacyAPI) meetings(w http.ResponseWriter, r *http.Request) {
	format := r.URL.Query().Get("format")
	if format != "" && format != "list" && format != "legacy-map" {
		WriteError(w, r, protocol.CodeAPIBadRequest, "format must be list or legacy-map.", map[string]any{"field": "format"})
		return
	}
	limit, offset, ok := page(w, r, meetingsDefaultLimit, meetingsMaxLimit)
	if !ok {
		return
	}
	all, ok := l.snapshot(w, r)
	if !ok {
		return
	}
	rooms := occupied(all)
	sortRooms(rooms)
	lo, hi := window(len(rooms), limit, offset)
	w.Header().Set("X-Total-Count", strconv.Itoa(len(rooms)))
	rooms = rooms[lo:hi]
	if format == "legacy-map" {
		m := make(map[string]map[string]MeetingPeer, len(rooms))
		for _, s := range rooms {
			m[string(s.ID)] = map[string]MeetingPeer{}
		}
		writeJSON(w, r, MeetingsLegacyMapResponse{Meetings: m})
		return
	}
	out := make([]Meeting, 0, len(rooms))
	for _, s := range rooms {
		out = append(out, Meeting{RoomID: string(s.ID), PeerCount: s.Members, Peers: []MeetingPeer{}, Busy: s.Busy})
	}
	writeJSON(w, r, MeetingsResponse{Meetings: out})
}

// MeetingResponse is schema MeetingResponse of [04].
type MeetingResponse struct {
	Meeting string `json:"meeting"`
}

// meeting serves createMeeting: a join URL for a fresh random room, built from
// server.public_url. The room exists once somebody joins.
func (l *legacyAPI) meeting(w http.ResponseWriter, r *http.Request) {
	base, ok := l.baseURL(w, r)
	if !ok {
		return
	}
	id, err := newRoomID()
	if err != nil || !protocol.IsMainRoomID(id) {
		WriteError(w, r, protocol.CodeInternal, "", nil)
		return
	}
	writeJSON(w, r, MeetingResponse{Meeting: base + "/join/" + id})
}
