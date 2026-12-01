package ai

import (
	"errors"
	"fmt"
	"net/http"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// P3-T14: small corrections of the reserves of P3-T11.

// ai.capability_disabled is a 503 everywhere: the registry of the REST errors and [04] ServiceUnavailable say so, and
// MapChatError used to say 403.
func TestChatMapErrorCapabilityDisabledIsServiceUnavailable(t *testing.T) {
	err := protocol.NewError(protocol.CodeAICapabilityDisabled, "", "capability disabled")
	for name, m := range map[string]ChatErrorMapping{"chat": MapChatError(err), "translate": MapTranslateError(err), "summarize": MapSummarizeError(err).ChatErrorMapping} {
		if m.HTTPStatus != http.StatusServiceUnavailable || m.Code != protocol.CodeAICapabilityDisabled {
			t.Errorf("%s: %d %s, want 503 ai.capability_disabled", name, m.HTTPStatus, m.Code)
		}
	}
	if m := MapChatError(protocol.NewError(protocol.CodeAIDisabled, "", "off")); m.HTTPStatus != http.StatusServiceUnavailable {
		t.Errorf("ai.disabled: %d", m.HTTPStatus)
	}
}

// A downstream write that failed (the client of a relay is gone or too slow) is the client's doing, not an internal
// error: it is a cancellation, in the answer, in the log and in the metrics.
func TestAIMapErrorDownstreamWriteIsACancellation(t *testing.T) {
	err := fmt.Errorf("%w: %w", errRelayWrite, errors.New("broken pipe"))
	if m := MapError(err); m.Code != protocol.CodeAICancelled || m.HTTPStatus != 0 {
		t.Fatalf("MapError = %+v, want ai.cancelled and nothing to write", m)
	}
	if got := OutcomeOfCode(MapError(err).Code); got != OutcomeClientCanceled {
		t.Fatalf("outcome = %s", got)
	}
}
