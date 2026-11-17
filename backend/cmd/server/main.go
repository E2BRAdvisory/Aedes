// Command server is the Aedes control-plane binary. At this stage it only loads and
// validates the configuration and reports the build version; the server wiring
// (listeners, hub, graceful shutdown) arrives with P1-T21.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"os"

	"github.com/E2BRAdvisory/aedes/backend/internal/buildinfo"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

func main() {
	os.Exit(run(os.Args[1:], os.Environ(), os.Stdout, os.Stderr))
}

// run is separate from main so it can be tested. It returns the process exit code:
// 0 on success, 1 for an invalid configuration or runtime failure, 2 for bad flags.
func run(args, env []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("aedes", flag.ContinueOnError)
	fs.SetOutput(stderr)
	cfgPath := fs.String("config", "", "path to the YAML configuration file (default $AEDES_CONFIG, then ./config.yaml)")
	listen := fs.String("listen", "", "listen address, overrides server.listen")
	logLevel := fs.String("log-level", "", "log level (debug, info, warn, error), overrides log.level")
	version := fs.Bool("version", false, "print the version and exit")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return 0
		}
		return 2
	}

	if *version {
		return printVersion(stdout, stderr)
	}

	_, warnings, err := config.LoadWithFlags(*cfgPath, env, config.Flags{Listen: *listen, LogLevel: *logLevel})
	logger := slog.New(slog.NewTextHandler(stderr, &slog.HandlerOptions{Level: slog.LevelInfo}))
	config.LogWarnings(context.Background(), logger, warnings)
	if err != nil {
		var cerr *config.Error
		if errors.As(err, &cerr) {
			_, _ = fmt.Fprintln(stderr, "aedes: "+cerr.Error())
		} else {
			_, _ = fmt.Fprintln(stderr, "aedes:", err)
		}
		return 1
	}
	return printVersion(stdout, stderr)
}

func printVersion(stdout, stderr io.Writer) int {
	if _, err := fmt.Fprintln(stdout, buildinfo.String()); err != nil {
		_, _ = fmt.Fprintln(stderr, "aedes: print version:", err)
		return 1
	}
	return 0
}
