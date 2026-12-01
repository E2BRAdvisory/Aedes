package signaling

import (
	"testing"

	"go.uber.org/goleak"
)

// TestMain fails the package when a goroutine survives its tests (R9 of 01 section 3.10): the reader, the writer and the
// heartbeat of a connection, the handlers, the dispatcher and the hubs under them all end with the connection or the server.
func TestMain(m *testing.M) { goleak.VerifyTestMain(m) }
