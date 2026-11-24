package api

import (
	"context"

	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// RoomDirectory is the read-only view of the rooms that REST handlers need.
// It is a port: the real implementation, over room.RoomManager, is roomDirectory in
// cmd/server (P2-T27); tests use a fake. Implementations must not block on a busy hub
// beyond ctx, and must hand out copies, never state owned by a hub.
type RoomDirectory interface {
	// Snapshot lists the rooms with their counters (room.RoomSummary.Busy marks
	// a hub that did not answer in time).
	Snapshot(ctx context.Context) ([]room.RoomSummary, error)
	// IsActive reports whether the room exists and has at least one member.
	IsActive(ctx context.Context, id string) bool
	// IsMember reports whether sessionID is currently a member of roomID
	// (live membership, used by the apiToken bearer of RoomSession).
	IsMember(roomID, sessionID string) bool
}
