package protocol

// TEMPORARY STUBS owned by P2-T02. DELETE THIS FILE when P2-T03 is merged.
//
// RoomJoined (02 section 5.3.2) embeds six snapshot types that belong to the
// payload files of P2-T03 (poll.go, breakout.go, wb.go, annotate.go, player.go,
// ai.go). P2-T03 runs in parallel, so these empty placeholders only let this
// package compile and RoomJoined carry the right field names. They have no fields
// and no Validate method; RoomJoined.Validate does not look inside them, so
// nothing else in this package has to change when the real definitions replace
// them (the RoomJoined test builds its sample from the zero values of these types).

// PollView is the per-recipient view of a poll (02 section 5.15).
type PollView struct{}

// BreakoutState is the per-recipient breakout state (02 section 5.16).
type BreakoutState struct{}

// WbMeta is the whiteboard metadata of room.joined (02 section 5.10).
type WbMeta struct{}

// AnnotationsState is the screen-annotation state of room.joined (02 section 5.11).
type AnnotationsState struct{}

// PlayerState is the shared player state (02 section 5.13).
type PlayerState struct{}

// AIPolicy is the AI capability policy pushed to the room (02 section 5.17).
type AIPolicy struct{}
