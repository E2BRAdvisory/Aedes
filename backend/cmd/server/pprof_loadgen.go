//go:build loadgen

package main

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"net/http/pprof" // #nosec G108 -- loopback only, built with the loadgen tag only; handlers are mounted on a private mux
	"strings"
	"sync"
	"time"
)

// pprofAddrEnv names the loopback address of the profiling listener of a loadgen build. Unset or
// empty: no listener.
const pprofAddrEnv = "LOADGEN_PPROF_ADDR"

// startLoadgenPprof serves net/http/pprof on a loopback address, for the load scenarios of
// cmd/loadgen (P6-T07: goroutine, heap and CPU profiles at t0, t+15 min and the end). It exists only
// in a binary built with -tags loadgen; the production binary has no such listener. A non-loopback
// address is refused: profiles expose memory contents. The goroutine belongs to ctx and to the
// returned closer, which waits for it (never nil).
func startLoadgenPprof(ctx context.Context, getenv func(string) string, logger *slog.Logger) func() {
	noop := func() {}
	addr := strings.TrimSpace(getenv(pprofAddrEnv))
	if addr == "" {
		return noop
	}
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		logger.Warn("pprof listener refused: bad address", slog.String("env", pprofAddrEnv))
		return noop
	}
	if ip := net.ParseIP(host); ip == nil || !ip.IsLoopback() {
		logger.Warn("pprof listener refused: the address must be a loopback IP", slog.String("env", pprofAddrEnv))
		return noop
	}
	ln, err := (&net.ListenConfig{}).Listen(ctx, "tcp", addr)
	if err != nil {
		logger.Warn("pprof listener not started", slog.String("env", pprofAddrEnv), slog.Any("err", err))
		return noop
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/debug/pprof/", pprof.Index)
	mux.HandleFunc("/debug/pprof/cmdline", pprof.Cmdline)
	mux.HandleFunc("/debug/pprof/profile", pprof.Profile)
	mux.HandleFunc("/debug/pprof/symbol", pprof.Symbol)
	mux.HandleFunc("/debug/pprof/trace", pprof.Trace)
	// A CPU profile of 30 s needs a write timeout above it.
	srv := &http.Server{Handler: mux, ReadHeaderTimeout: 5 * time.Second, WriteTimeout: 2 * time.Minute}
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			logger.Warn("pprof listener stopped", slog.Any("err", err))
		}
	}()
	logger.Info("pprof listener started (loadgen build)", slog.String("addr", ln.Addr().String()))
	var once sync.Once
	stop := func() {
		once.Do(func() {
			sctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
			defer cancel()
			_ = srv.Shutdown(sctx)
			_ = srv.Close()
			wg.Wait()
		})
	}
	go func() { // ends with the server context; the closer is idempotent
		<-ctx.Done()
		stop()
	}()
	return stop
}
