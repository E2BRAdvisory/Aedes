// Command server is the Aedes control-plane binary. This is the Phase 1 stub:
// it only reports the build version; wiring arrives with later tasks.
package main

import (
	"fmt"
	"io"
	"os"

	"github.com/e22bradvisory/aedes/backend/internal/buildinfo"
)

func main() {
	if err := run(os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, "aedes:", err)
		os.Exit(1)
	}
}

// run writes the version line to w. It is separate from main so it can be tested.
func run(w io.Writer) error {
	if _, err := fmt.Fprintln(w, buildinfo.String()); err != nil {
		return fmt.Errorf("print version: %w", err)
	}
	return nil
}
