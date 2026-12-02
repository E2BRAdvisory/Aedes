//go:build !loadgen

package main

import (
	"context"
	"log/slog"
)

// startLoadgenPprof is the production build: there is no profiling listener (see pprof_loadgen.go).
func startLoadgenPprof(context.Context, func(string) string, *slog.Logger) func() { return func() {} }
