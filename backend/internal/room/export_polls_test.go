package room

// Test-only access to the polls state of a hub (P2-T18). It runs on the hub goroutine, through ExecCmd.

// PollCount is the number of polls of the room.
func (a HubAccess) PollCount() int {
	if a.h.st.polls == nil {
		return 0
	}
	return len(a.h.st.polls.list)
}

// PollEncodes is the number of poll.update frames the hub has encoded so far.
func (a HubAccess) PollEncodes() int {
	if a.h.st.polls == nil {
		return 0
	}
	return a.h.st.polls.encodes
}

// PollPins is the number of voter keys the hub holds.
func (a HubAccess) PollPins() int {
	if a.h.st.polls == nil {
		return 0
	}
	return len(a.h.st.polls.pins)
}

// PollPending is the number of polls with a vote that was not pushed to everybody yet.
func (a HubAccess) PollPending() int {
	n := 0
	if a.h.st.polls != nil {
		for _, pd := range a.h.st.polls.list {
			if pd.pending {
				n++
			}
		}
	}
	return n
}

// PollSeedCount is the number of polls in the rebuild seed.
func (a HubAccess) PollSeedCount() int {
	if s := a.h.st.lastGood.polls; s != nil {
		return len(s.polls)
	}
	return 0
}

// SetPollBounds lowers the bounds of the polls (0 keeps the value): voters per poll, bytes of the views of a snapshot, bytes of one frame.
func (a HubAccess) SetPollBounds(votersMax, viewsBudget, frameMax int) {
	ps := a.h.pollsState()
	if votersMax > 0 {
		ps.votersMax = votersMax
	}
	if viewsBudget > 0 {
		ps.viewsBudget = viewsBudget
	}
	if frameMax > 0 {
		ps.frameMax = frameMax
	}
}
