// Package specsync copies docs/architecture/04-REST-API-AND-INTEGRATIONS.yaml
// into the api package (D-07). It reads the spec folder from AEDES_SPEC_DIR
// and exits 0 without touching anything when the variable is unset or the
// folder or file is missing (D-08), so `go generate ./...` stays green on a
// checkout without the local specs.
package specsync

import (
	"fmt"
	"os"
	"path/filepath"
)

// SpecFile is the name of the source document inside AEDES_SPEC_DIR.
const SpecFile = "04-REST-API-AND-INTEGRATIONS.yaml"

// Sync copies the spec to out. It returns a message saying what it did.
func Sync(specDir, out string) (string, error) {
	if specDir == "" {
		return "AEDES_SPEC_DIR is not set, skipped (the committed copy is kept)", nil
	}
	src := filepath.Join(specDir, SpecFile)
	b, err := os.ReadFile(src) // #nosec G304 G703 -- developer tool, path from the operator's own environment
	if err != nil {
		if os.IsNotExist(err) {
			return "spec not found in AEDES_SPEC_DIR, skipped", nil
		}
		return "", fmt.Errorf("read spec: %w", err)
	}
	if err := os.WriteFile(out, b, 0o600); err != nil {
		return "", fmt.Errorf("write %s: %w", out, err)
	}
	return fmt.Sprintf("copied %d bytes to %s", len(b), out), nil
}
