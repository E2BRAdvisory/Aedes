package api

import (
	"net/http"
	"time"
)

// StatsResponse is schema StatsResponse of [04]. It carries counters only: no
// room id, no peer data.
type StatsResponse struct {
	Success    bool   `json:"success"`
	Timestamp  string `json:"timestamp"`
	TotalRooms int    `json:"totalRooms"`
	TotalPeers int    `json:"totalPeers"`
}

// stats serves getStats. A room whose hub is busy is still counted, with the member
// count the directory fills in for it (zero when the directory has none); the call does not fail. Breakout members are peers of the
// server and are counted, the breakout hubs are not rooms.
func (l *legacyAPI) stats(w http.ResponseWriter, r *http.Request) {
	all, ok := l.snapshot(w, r)
	if !ok {
		return
	}
	peers := 0
	for _, s := range all {
		if s.Members > 0 {
			peers += s.Members
		}
	}
	writeJSON(w, r, StatsResponse{
		Success: true, Timestamp: l.now().Format(time.RFC3339),
		TotalRooms: len(occupied(all)), TotalPeers: peers,
	})
}
