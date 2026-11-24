package room

import "time"

// Test-only access to the broadcast AI of the hub (P3-T12). Everything here runs on the hub goroutine
// through ExecCmd, like the production handlers.

// AIRunning is the id of the run in flight ("" when none).
func (a HubAccess) AIRunning() string {
	if st := a.h.st.ai; st != nil && st.run != nil {
		return st.run.id
	}
	return ""
}

// AIThread is a copy of the shared thread.
func (a HubAccess) AIThread() []AIThreadEntry {
	if st := a.h.st.ai; st != nil {
		return st.snapshot()
	}
	return nil
}

// SetAISubmit sets the Submit budget of the emitters of the runs started from now on.
func (a HubAccess) SetAISubmit(d time.Duration) { a.h.aiSt().submit = d }

// AICatchUp brings the member id up to date with the run in flight.
func (a HubAccess) AICatchUp(id PeerID) { a.h.aiCatchUp(a.h.st.peers[id]) }

// AITimerKind is the timer kind of the watchdog of a run.
const AITimerKind = timerAIRun

// AIWatchdog is the longest a run may go without an end.
const AIWatchdog = aiRunWatchdog

// AIEmitter is an emit function over the hub of h, with its own Submit budget and a counter of the attempts the
// terminal events needed: the bridge of AIRunner events, for the tests of contention.
type AIEmitter struct {
	e *aiEmitter
}

// NewAIEmitter builds the emitter of the run id on hub (which must come from NewManager).
func NewAIEmitter(rh RoomHub, id string, submit time.Duration) *AIEmitter {
	return &AIEmitter{e: newAIEmitter(rh.(*hub), id, submit)}
}

// Emit delivers one event.
func (m *AIEmitter) Emit(ev AIEvent) { m.e.emit(ev) }

// Attempts is the number of Submit calls a terminal event has made so far.
func (m *AIEmitter) Attempts() int64 { return m.e.attempts.Load() }

// AISetConn replaces the connection of a member (a test double that drops what a slow connection would).
func (a HubAccess) AISetConn(id PeerID, c PeerConn) {
	if p := a.h.st.peers[id]; p != nil {
		p.conn = c
		a.h.publishMembers()
	}
}
