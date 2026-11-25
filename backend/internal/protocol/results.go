package protocol

// Ack results (02 section 3.2, "the result shape is given per type in section 5").
// A request that succeeds answers ack{ok:true, result?}; the result structs below
// are the shapes that section 5 writes inline ("-> {changed}", "-> {delivered}")
// without a Go type. The other results are declared with their request:
// RoomPasswordCheckResult, ModerationResult, WbSnapshotGetResult, WbVersionResult,
// PollCreateResult, BreakoutOpenResult, AIRequestResult, TranslateResult,
// TranscribeResult, plus ICEConfig, APITokenGrant, PollList and BreakoutState, which
// are also pushed. The registry (registry.go) names the result of every request in
// Spec.Result, and the generated TypeScript maps each request type to it.

// LobbyChangedResult is the ack result of lobby.accept and lobby.reject (S to C). A target that is not waiting
// in the lobby is not a result but the error room.not_in_lobby. For lobby.reject it is always true. For
// lobby.accept it tells whether the waiter is a member now: false when the re-run of the join steps refused it
// (it was told by room.denied or lobby.rejected and has left the lobby all the same). The text of 02
// section 5.4 leaves the case of false open; this is the reading of the implementation (P2-T16).
type LobbyChangedResult struct {
	Changed bool `json:"changed"`
}

// LobbyCountResult is the ack result of lobby.accept_all and lobby.reject_all (S to C): how many
// waiting sessions were admitted or rejected (02 section 5.4).
type LobbyCountResult struct {
	Count int `json:"count"`
}

// ChatRelayResult is the ack result of chat.relay (S to C): how many members the relay was
// delivered to (02 section 5.8).
type ChatRelayResult struct {
	Delivered int `json:"delivered"`
}

// FileMetaResult is the ack result of file.meta (S to C): how many members the metadata was
// delivered to (02 section 5.12).
type FileMetaResult struct {
	Delivered int `json:"delivered"`
}

// BreakoutMoveResult is the ack result of breakout.move (S to C): false when the target was
// already in the requested room and nothing happened (02 section 5.16, "result.moved=false").
type BreakoutMoveResult struct {
	Moved bool `json:"moved"`
}

// BreakoutBroadcastResult is the ack result of breakout.broadcast (S to C): how many members
// received the message (02 section 5.16).
type BreakoutBroadcastResult struct {
	Delivered int `json:"delivered"`
}

// BreakoutHelpResult is the ack result of breakout.help (S to C). The specification writes
// "{pending}" without a type; it is read as a boolean, true while the request is waiting for a
// presenter (02 section 5.16).
type BreakoutHelpResult struct {
	Pending bool `json:"pending"`
}
