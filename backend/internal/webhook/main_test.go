package webhook

import (
	"testing"

	"go.uber.org/goleak"
)

// Every dispatcher goroutine must be gone when the package's tests end.
func TestMain(m *testing.M) { goleak.VerifyTestMain(m) }
