package backend_test

import (
	"context"
	"os/exec"
	"strings"
	"testing"
	"time"
)

// P6-T11: the default build must not contain the optional ngrok and Sentry modules; the tagged
// build must (so that the check is not vacuous).
func TestP6T11DefaultBuildExcludesOptionalModules(t *testing.T) {
	deps := func(tags string) string {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
		defer cancel()
		args := []string{"list", "-deps"}
		if tags != "" {
			args = append(args, "-tags", tags)
		}
		args = append(args, "./cmd/server")
		out, err := exec.CommandContext(ctx, "go", args...).CombinedOutput() // #nosec G204 -- fixed arguments
		if err != nil {
			t.Fatalf("go list: %v\n%s", err, out)
		}
		return string(out)
	}
	def := deps("")
	for _, m := range []string{"ngrok", "getsentry"} {
		if strings.Contains(def, m) {
			t.Errorf("the default build links %s", m)
		}
	}
	tagged := deps("ngrok sentry")
	for _, m := range []string{"golang.ngrok.com/ngrok/v2", "github.com/getsentry/sentry-go"} {
		if !strings.Contains(tagged, m) {
			t.Errorf("-tags 'ngrok sentry' does not link %s", m)
		}
	}
}
