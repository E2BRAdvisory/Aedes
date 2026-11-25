package room

import "time"

// Test-only access to the time limit state of a hub (P2-T17). It runs on the hub goroutine, through ExecCmd.

// TimeLimitInfo is a copy of the time limit state of a hub.
type TimeLimitInfo struct {
	Active, Reached, Closed, Pending, Seeded bool
	Duration                                 time.Duration
	EndsAt, DisconnectAt                     time.Time
}

// TimeLimit copies the state of the limit.
func (a HubAccess) TimeLimit() TimeLimitInfo {
	st := a.h.st.timeLimit
	info := TimeLimitInfo{Seeded: a.h.st.lastGood.timeLimit != nil}
	if st == nil {
		return info
	}
	info.Pending = st.pending != nil
	if l := st.limit; l != nil {
		info.Active, info.Reached, info.Closed, info.Duration, info.EndsAt, info.DisconnectAt = true, l.reached, l.closed, l.duration, l.endsAt, l.disconnectAt
	}
	return info
}

// TimeLimitReachedNow is the question step 6 asks (it runs the expiry when the deadline passed).
func (a HubAccess) TimeLimitReachedNow() bool { return a.h.timeLimitReached() }

// TimeLimitFire runs the handler of the time limit timer as if the timer had fired.
func (a HubAccess) TimeLimitFire() { a.h.timeLimitFired() }

// IsFresh is the question of the join pipeline: would a join now create the room.
func (a HubAccess) IsFresh() bool { return a.h.isFresh() }
