// Command tsgen writes the TypeScript contract of the signaling protocol,
// frontend/src/core/signaling/protocol.gen.ts, from the Go package internal/protocol.
//
// tygo (used as a library, version pinned in go.mod) converts the structs, aliases and constants;
// tsgen adds what tygo cannot derive: the unions of literals of the named string types, the message
// registry of the package (types per direction, payload and result maps, the policy table of the client
// to server types), the tables kept in Go variables and the union of the DataChannel messages. The output
// is deterministic: two runs give the same bytes.
//
// It is run by go generate from internal/protocol (generate.go) and needs no environment variable.
package main

import (
	"flag"
	"fmt"
	"os"
	"path/filepath"
)

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(args []string) error {
	fs := flag.NewFlagSet("tsgen", flag.ContinueOnError)
	config := fs.String("config", "tygo.yaml", "tygo configuration, relative to the working directory")
	pkg := fs.String("pkg", ".", "directory of the Go package, relative to the working directory")
	out := fs.String("out", "", "file to write (required)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *out == "" {
		return fmt.Errorf("tsgen: -out is required")
	}
	text, err := generate(options{configPath: *config, pkgDir: *pkg})
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(*out), 0o750); err != nil {
		return fmt.Errorf("tsgen: %w", err)
	}
	if err := os.WriteFile(*out, []byte(text), 0o600); err != nil {
		return fmt.Errorf("tsgen: %w", err)
	}
	return nil
}
