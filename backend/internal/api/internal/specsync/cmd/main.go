// Command specsync is the go:generate entry point of internal/api (D-07, D-08).
package main

import (
	"flag"
	"fmt"
	"os"

	"github.com/E2BRAdvisory/aedes/backend/internal/api/internal/specsync"
)

func main() {
	out := flag.String("out", "openapi.yaml", "destination file")
	flag.Parse()
	msg, err := specsync.Sync(os.Getenv("AEDES_SPEC_DIR"), *out)
	if err != nil {
		fmt.Fprintln(os.Stderr, "specsync:", err)
		os.Exit(1)
	}
	fmt.Fprintln(os.Stderr, "specsync:", msg)
}
