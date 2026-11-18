package backend_test

import (
	"slices"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/ai"
	"github.com/E2BRAdvisory/aedes/backend/internal/observability"
)

// TestT19SSRFReasonsMatchAI keeps the label values of aedes_ai_ssrf_blocked_total equal to the
// reasons of internal/ai/ssrf.go (observability cannot import ai).
func TestT19SSRFReasonsMatchAI(t *testing.T) {
	want := []string{
		ai.RejectScheme, ai.RejectUserinfo, ai.RejectPort, ai.RejectPattern, ai.RejectIPLiteral,
		ai.RejectPrivateAddress, ai.RejectDNS, ai.RejectMalformed, ai.RejectTooLong, ai.RejectNetwork,
		observability.OtherLabel,
	}
	got := slices.Clone(observability.SSRFReasons)
	slices.Sort(want)
	slices.Sort(got)
	if !slices.Equal(got, want) {
		t.Fatalf("observability.SSRFReasons = %v, ai.Reject* + other = %v", got, want)
	}
}
