package room

// Test-only access to the state of the relay domains of P2-T22 (captions, files, player, geo). It runs on the hub
// goroutine, through ExecCmd.

// FileRecords is the number of file routing records the hub holds.
func (a HubAccess) FileRecords() int {
	if a.h.st.files == nil {
		return 0
	}
	return len(a.h.st.files.list)
}

// SetFileBounds lowers the bounds of the file records (0 keeps the value): in the room, per sender.
func (a HubAccess) SetFileBounds(roomMax, senderMax int) {
	fs := a.h.filesOf()
	if roomMax > 0 {
		fs.roomMax = roomMax
	}
	if senderMax > 0 {
		fs.senderMax = senderMax
	}
}

// GeoPending is the number of pending geolocation requests.
func (a HubAccess) GeoPending() int {
	if a.h.st.geo == nil {
		return 0
	}
	return len(a.h.st.geo.list)
}

// SetGeoBounds lowers the bounds of the pending geolocation requests (0 keeps the value).
func (a HubAccess) SetGeoBounds(roomMax, requesterMax int) {
	gs := a.h.geoStateOf()
	if roomMax > 0 {
		gs.roomMax = roomMax
	}
	if requesterMax > 0 {
		gs.requesterMax = requesterMax
	}
}

// GeoTimerArmed reports whether the expiry timer of the geolocation requests is armed.
func (a HubAccess) GeoTimerArmed() bool { return a.h.st.timerH[timerGeoExpiry] != nil }

// RelaySeedState reports whether the rebuild seed carries captions and a player.
func (a HubAccess) RelaySeedState() (captions, player bool) {
	return a.h.st.lastGood.captions != nil, a.h.st.lastGood.player != nil
}

// GeoTTL is the lifetime of a pending request.
const GeoTTL = geoRequestTTL

// FileTTL is the lifetime of a file routing record.
const FileTTL = fileTransferTTL

// HubTimers is the number of logical timers the hub has armed (the shared clock also drives the reaper).
func (a HubAccess) HubTimers() int { return len(a.h.st.timerH) }

// GeoLive reports whether the request is live at the time of the clock now, whatever the timer has done yet.
func (a HubAccess) GeoLive(id string, requester, target PeerID) bool {
	gs := a.h.st.geo
	return gs != nil && gs.match(a.h.clock.Now(), id, requester, target) >= 0
}
