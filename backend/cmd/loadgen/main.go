//go:build loadgen

// Command loadgen is the load and soak generator of P6-T07 ([02] 11.6). It opens many WebSocket sessions against a
// running Aedes server (rooms x peers), mints their connect tickets, joins them and keeps them busy with synthetic
// traffic at nominal rates: SDP offers and answers and ICE candidates relayed between peers, whiteboard upserts,
// chat relays and polls. It measures the relay latency end to end (a timestamp travels inside the relayed payload),
// the ack round trip and the error counts, captures pprof profiles of the server at t0, mid-run and the end, and
// checks that the goroutine count of the server returns to its baseline after the teardown.
//
// It is built only with the loadgen tag: go -C backend run -tags loadgen ./cmd/loadgen -h. It never touches media.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

const (
	sloP99      = 50 * time.Millisecond
	sloRSSBytes = 2 << 30
)

// config is the command line.
type config struct {
	scenario        string
	target          string
	rooms, peers    int
	duration        time.Duration
	ramp            float64 // sessions started per second
	origin          string
	sdpEvery        time.Duration
	wbEvery         time.Duration
	chatEvery       time.Duration
	pollEvery       time.Duration
	pollLife        time.Duration
	sdpBytes        int
	iceBurst        int
	noInitialOffers bool
	churnEvery      time.Duration
	churnFraction   float64
	pprofURL        string
	metricsURL      string
	outDir          string
	report          time.Duration
	settle          time.Duration
	tolerance       int
	cpuSeconds      int
	noFail          bool
	requireMeasured bool
	verbose         bool
	prefix          string
}

// scenarioDefaults are the values of -rooms, -peers, -duration and the churn knobs per scenario ([05] P6-T07).
var scenarioDefaults = map[string]struct {
	rooms, peers int
	duration     time.Duration
	churnEvery   time.Duration
}{
	"slo":   {500, 6, 10 * time.Minute, 0},
	"soak":  {1000, 6, 30 * time.Minute, 0}, // D-05: reported, not a gate
	"churn": {100, 6, 3 * time.Minute, 20 * time.Second},
}

func parseFlags(args []string, errOut io.Writer) (*config, error) {
	var c config
	fs := flag.NewFlagSet("loadgen", flag.ContinueOnError)
	fs.SetOutput(errOut)
	fs.StringVar(&c.scenario, "scenario", "slo", "slo (500x6, 10m), soak (1000x6, 30m) or churn (join/leave/resume storms over a steady load)")
	fs.StringVar(&c.target, "target", "http://127.0.0.1:3000", "base URL of the server")
	fs.IntVar(&c.rooms, "rooms", 0, "rooms (default per scenario)")
	fs.IntVar(&c.peers, "peers", 0, "sessions per room (default per scenario; the room cap is room.max_participants)")
	fs.DurationVar(&c.duration, "duration", 0, "steady-state time after every session has joined (default per scenario)")
	fs.Float64Var(&c.ramp, "ramp", 150, "sessions started per second during the ramp")
	fs.StringVar(&c.origin, "origin", "", "Origin header of the WebSocket upgrade (empty: none, which needs signaling.allow_missing_origin)")
	fs.DurationVar(&c.sdpEvery, "sdp-every", 20*time.Second, "per session: a renegotiation offer plus ICE burst to a random peer (0: off)")
	fs.DurationVar(&c.wbEvery, "wb-every", 3*time.Second, "per session: a whiteboard upsert (0: off)")
	fs.DurationVar(&c.chatEvery, "chat-every", 15*time.Second, "per session: a chat.relay broadcast (0: off)")
	fs.DurationVar(&c.pollEvery, "poll-every", 45*time.Second, "per room: the first session creates a poll, everyone votes, the poll is deleted (0: off)")
	fs.DurationVar(&c.pollLife, "poll-life", 10*time.Second, "how long a poll lives before its creator deletes it")
	fs.IntVar(&c.sdpBytes, "sdp-bytes", 4096, "size of a synthetic SDP")
	fs.IntVar(&c.iceBurst, "ice-burst", 4, "ICE candidates sent after each offer and answer")
	fs.BoolVar(&c.noInitialOffers, "no-initial-offers", false, "do not offer to the peers already present at join")
	fs.DurationVar(&c.churnEvery, "churn-every", 0, "interval of the join/leave/resume storms (default: 20s for churn, off otherwise)")
	fs.Float64Var(&c.churnFraction, "churn-fraction", 0.25, "share of the sessions hit by each storm: half leave and rejoin, half drop and resume")
	fs.StringVar(&c.pprofURL, "pprof", "http://127.0.0.1:6060", "pprof base URL of the server (a -tags loadgen build with LOADGEN_PPROF_ADDR); empty: no profiles, no goroutine check")
	fs.StringVar(&c.metricsURL, "metrics", "", "Prometheus URL of the server (RSS and goroutines; the Bearer token comes from LOADGEN_METRICS_TOKEN); empty: RSS is not measured")
	fs.StringVar(&c.outDir, "out", "", "output directory (default ./loadgen-<scenario>-<timestamp>)")
	fs.DurationVar(&c.report, "report", 10*time.Second, "interval of the progress line and of the latency series")
	fs.DurationVar(&c.settle, "settle", 2*time.Minute, "how long to wait for the server goroutines to return to the baseline after the teardown")
	fs.IntVar(&c.tolerance, "goroutine-tolerance", 8, "goroutines above the baseline that still count as returned")
	fs.IntVar(&c.cpuSeconds, "cpu-seconds", 30, "length of each CPU profile (shortened on short runs)")
	fs.BoolVar(&c.noFail, "no-fail", false, "exit 0 even when an SLO check fails (soak runs are reported, not gated)")
	fs.BoolVar(&c.requireMeasured, "require-measured", false, "fail when a check could not be measured (no -pprof or -metrics); recommended for the official slo and soak runs")
	fs.BoolVar(&c.verbose, "v", false, "log connection failures")
	fs.StringVar(&c.prefix, "room-prefix", "lg", "prefix of the room ids (a random suffix is added)")
	if err := fs.Parse(args); err != nil {
		return nil, fmt.Errorf("flags: %w", err)
	}
	d, ok := scenarioDefaults[c.scenario]
	if !ok {
		return nil, fmt.Errorf("unknown scenario %q (slo, soak, churn)", c.scenario)
	}
	if c.rooms == 0 {
		c.rooms = d.rooms
	}
	if c.peers == 0 {
		c.peers = d.peers
	}
	if c.duration == 0 {
		c.duration = d.duration
	}
	if c.churnEvery == 0 {
		c.churnEvery = d.churnEvery
	}
	u, err := url.Parse(c.target)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return nil, fmt.Errorf("-target must be an http(s) URL")
	}
	c.target = u.Scheme + "://" + u.Host
	switch {
	case c.rooms < 1 || c.peers < 1 || c.duration <= 0:
		return nil, errors.New("-rooms, -peers and -duration must be positive")
	case c.ramp <= 0:
		return nil, errors.New("-ramp must be positive")
	case c.churnFraction < 0 || c.churnFraction > 1:
		return nil, errors.New("-churn-fraction must be between 0 and 1")
	case c.pollEvery > 0 && c.pollLife <= 0:
		return nil, errors.New("-poll-life must be positive")
	}
	if c.outDir == "" {
		c.outDir = "loadgen-" + c.scenario + "-" + time.Now().UTC().Format("20060102-150405")
	}
	return &c, nil
}

// stats is everything measured.
type stats struct {
	c         counters
	relay     hist // the whole run
	steady    hist // after every session has joined
	ack       hist
	joinLat   hist
	resumeLat hist
	stormHits atomic.Int64
	inSteady  atomic.Bool
	cur       atomic.Pointer[hist] // the interval being measured
}

func (s *stats) recordRelay(d time.Duration) {
	s.relay.add(d)
	if s.inSteady.Load() {
		s.steady.add(d)
	}
	if h := s.cur.Load(); h != nil {
		h.add(d)
	}
}

// gen is the load generator of one run.
type gen struct {
	cfg    *config
	st     *stats
	http   *http.Client
	obs    *obsClient
	log    *slog.Logger
	target string
	wsURL  string

	ready   atomic.Int64
	version atomic.Value // string
}

func (g *gen) readyOne() { g.ready.Add(1) }

func (g *gen) noteServer(v string) {
	if v != "" {
		g.version.Store(v)
	}
}

func main() {
	os.Exit(run(os.Args[1:], os.Stdout, os.Stderr))
}

func run(args []string, stdout, stderr io.Writer) int {
	cfg, err := parseFlags(args, stderr)
	if err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return 0
		}
		_, _ = fmt.Fprintln(stderr, "loadgen:", err)
		return 2
	}
	level := slog.LevelInfo
	if cfg.verbose {
		level = slog.LevelDebug
	}
	log := slog.New(slog.NewTextHandler(stderr, &slog.HandlerOptions{Level: level}))

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	sessions := cfg.rooms * cfg.peers
	if lim := raiseFileLimit(); lim > 0 && lim < filesNeeded(sessions) {
		log.Error("the open-file limit is too low for this many sessions: raise it (ulimit -n)", slog.Uint64("limit", lim), slog.Uint64("needed", filesNeeded(sessions)))
		return 2
	}
	if err := os.MkdirAll(cfg.outDir, 0o750); err != nil {
		log.Error("output directory", slog.Any("err", err))
		return 2
	}

	wsURL := cfg.target + "/ws"
	tr := &http.Transport{
		MaxIdleConns: 8192, MaxIdleConnsPerHost: 8192, IdleConnTimeout: 90 * time.Second,
		MaxConnsPerHost: 0, TLSHandshakeTimeout: 10 * time.Second,
	}
	g := &gen{
		cfg: cfg, st: &stats{}, http: &http.Client{Transport: tr}, log: log,
		obs: newObsClient(cfg.pprofURL, cfg.metricsURL), target: cfg.target, wsURL: wsURL,
	}
	g.st.cur.Store(&hist{})
	rep, err := g.execute(ctx, stdout)
	if err != nil {
		log.Error("run failed", slog.Any("err", err))
		return 1
	}
	if err := writeReport(cfg.outDir, rep); err != nil {
		log.Error("report", slog.Any("err", err))
		return 1
	}
	_, _ = fmt.Fprint(stdout, rep.markdown())
	if !rep.Pass && !cfg.noFail {
		return 1
	}
	return 0
}

// execute runs the whole scenario: baseline, ramp, steady state with captures and storms, teardown, settle.
func (g *gen) execute(ctx context.Context, stdout io.Writer) (*Report, error) {
	cfg := g.cfg
	rep := &Report{
		Scenario: cfg.scenario, StartedAt: time.Now().UTC(), Target: cfg.target, Rooms: cfg.rooms, PeersPerRoom: cfg.peers,
		Sessions: cfg.rooms * cfg.peers, DurationSteady: cfg.duration.String(), Host: hostInfo(), Args: publicArgs(os.Args[1:]),
	}

	// Baseline of the server before a single session exists.
	rep.Goroutines.Baseline = -1
	if cfg.pprofURL != "" {
		n, err := g.obs.goroutines(ctx)
		if err != nil {
			g.log.Warn("pprof is not reachable: no profiles and no goroutine check", slog.Any("err", err))
		} else {
			rep.Goroutines.Baseline = n
		}
	}
	if cfg.metricsURL != "" {
		if p, err := g.obs.process(ctx); err != nil {
			g.log.Warn("metrics are not reachable: RSS is not measured", slog.Any("err", err))
		} else {
			rep.Process.BaselineRSS = p.RSSBytes
		}
	}

	// Sessions exist up front; the ramp only starts them.
	runCtx, cancelRun := context.WithCancel(ctx)
	defer cancelRun()
	prefix := fmt.Sprintf("%s%04x", cfg.prefix, randInt(0x10000))
	all := make([]*session, 0, rep.Sessions)
	for r := 0; r < cfg.rooms; r++ {
		room := fmt.Sprintf("%s-%04d", prefix, r)
		for p := 0; p < cfg.peers; p++ {
			all = append(all, newSession(g, room, p))
		}
	}
	var wg sync.WaitGroup
	rampStart := time.Now()
	g.log.Info("ramp", slog.Int("sessions", len(all)), slog.Float64("per_second", cfg.ramp))
	go func() {
		tick := time.NewTicker(time.Duration(float64(time.Second) / cfg.ramp))
		defer tick.Stop()
		for _, s := range all {
			select {
			case <-runCtx.Done():
				return
			case <-tick.C:
			}
			wg.Add(1)
			go s.run(runCtx, &wg)
		}
	}()

	// Wait for the sessions to be in their rooms. A session that cannot join keeps retrying; the steady state
	// starts when all are in, or when the wait ran out (the missing ones are in the failure counts).
	rampBudget := time.Duration(float64(len(all))/cfg.ramp*float64(time.Second)) + 90*time.Second
	if !g.waitReady(runCtx, int64(len(all)), rampBudget) {
		if ctx.Err() != nil {
			cancelRun()
			wg.Wait()
			return nil, errors.New("interrupted during the ramp")
		}
		g.log.Warn("not every session joined within the ramp budget", slog.Int64("joined", g.ready.Load()), slog.Int("sessions", len(all)))
	}
	rep.RampSeconds = time.Since(rampStart).Seconds()
	rep.JoinedAtSteady = g.ready.Load()
	t0 := time.Now()
	g.st.inSteady.Store(true)
	g.log.Info("steady state", slog.Duration("hold", cfg.duration), slog.Int64("joined", rep.JoinedAtSteady))

	var bg sync.WaitGroup
	bgCtx, cancelBG := context.WithCancel(runCtx)
	defer cancelBG()
	bg.Add(1)
	go func() { defer bg.Done(); g.reporter(bgCtx, rep, t0, stdout) }()
	if cfg.churnEvery > 0 && cfg.churnFraction > 0 {
		bg.Add(1)
		go func() { defer bg.Done(); g.storms(bgCtx, all) }()
	}
	var capWG sync.WaitGroup
	if rep.Goroutines.Baseline >= 0 {
		g.schedule(runCtx, &capWG, rep, t0)
	}

	select {
	case <-time.After(cfg.duration):
	case <-ctx.Done():
		g.log.Warn("interrupted: tearing down")
	}
	capWG.Wait()
	cancelBG()
	bg.Wait()
	g.st.inSteady.Store(false)
	if p, err := g.obs.process(ctx); err == nil {
		rep.Process.updatePeak(p)
	}

	// Teardown: every session leaves and closes with a normal closure.
	g.log.Info("teardown", slog.Int("sessions", len(all)))
	cancelRun()
	if !waitTimeout(&wg, 3*time.Minute) {
		g.log.Warn("some sessions did not stop within 3m")
	}
	if tr, ok := g.http.Transport.(*http.Transport); ok {
		tr.CloseIdleConnections()
	}
	rep.EndedAt = time.Now().UTC()

	if rep.Goroutines.Baseline >= 0 {
		g.settleGoroutines(ctx, rep)
	}
	g.finish(rep)
	return rep, nil
}

func waitTimeout(wg *sync.WaitGroup, d time.Duration) bool {
	done := make(chan struct{})
	go func() { wg.Wait(); close(done) }()
	select {
	case <-done:
		return true
	case <-time.After(d):
		return false
	}
}

func (g *gen) waitReady(ctx context.Context, want int64, budget time.Duration) bool {
	deadline := time.NewTimer(budget)
	defer deadline.Stop()
	tick := time.NewTicker(250 * time.Millisecond)
	defer tick.Stop()
	for g.ready.Load() < want {
		select {
		case <-ctx.Done():
			return false
		case <-deadline.C:
			return false
		case <-tick.C:
		}
	}
	return true
}

// storms hits a share of the sessions every churnEvery: half leave the room and join again with a new session, half
// drop the TCP connection and resume within the grace.
func (g *gen) storms(ctx context.Context, all []*session) {
	tick := time.NewTicker(g.cfg.churnEvery)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
		n := int(float64(len(all)) * g.cfg.churnFraction)
		perm := randPerm(len(all))
		for i := 0; i < n; i++ {
			a := actLeave
			if i%2 == 1 {
				a = actDrop
			}
			select {
			case all[perm[i]].actions <- a:
				g.st.stormHits.Add(1)
			default: // still busy with the previous storm
			}
		}
		g.log.Info("storm", slog.Int("sessions", n))
	}
}

// reporter prints a progress line and records the interval series.
func (g *gen) reporter(ctx context.Context, rep *Report, t0 time.Time, stdout io.Writer) {
	tick := time.NewTicker(g.cfg.report)
	defer tick.Stop()
	var prevBusy int64
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
		old := g.st.cur.Swap(&hist{})
		busy := g.st.c.serverBusy.Load()
		iv := Interval{T: time.Since(t0).Round(time.Second).Seconds(), Relay: old.summary(), ServerBusy: busy - prevBusy}
		prevBusy = busy
		if p, err := g.obs.process(ctx); err == nil {
			iv.RSSBytes, iv.Goroutines = p.RSSBytes, p.Goroutines
			rep.Process.updatePeak(p)
		}
		rep.Intervals = append(rep.Intervals, iv)
		_, _ = fmt.Fprintf(stdout, "t=%4.0fs relay n=%d p50=%.2fms p99=%.2fms max=%.2fms | busy=%d rate_limited=%d lost=%d joined=%d resumed=%d | rss=%dMiB srv_goroutines=%d\n",
			iv.T, iv.Relay.Count, iv.Relay.P50ms, iv.Relay.P99ms, iv.Relay.MaxMs, busy, g.st.c.rateLimited.Load(),
			g.st.c.unexpectedClose.Load(), g.st.c.joined.Load(), g.st.c.resumed.Load(), iv.RSSBytes>>20, iv.Goroutines)
	}
}

// schedule starts the pprof captures: goroutine and heap at t0, mid-run (15 min, or half the run when shorter) and at
// the end, and a CPU profile around each (the last one ends with the run).
func (g *gen) schedule(ctx context.Context, wg *sync.WaitGroup, rep *Report, t0 time.Time) {
	dur := g.cfg.duration
	cpu := time.Duration(g.cfg.cpuSeconds) * time.Second
	if cpu > dur/6 {
		cpu = dur / 6
	}
	mid := min(15*time.Minute, dur/2)
	points := []struct {
		label string
		at    time.Duration // heap and goroutine
		cpuAt time.Duration // CPU profile start
	}{
		{"t0", 0, 0},
		{"mid", mid, mid},
		{"end", dur, max(dur-cpu, 0)},
	}
	var mu sync.Mutex
	note := func(f string) {
		mu.Lock()
		rep.Profiles = append(rep.Profiles, f)
		mu.Unlock()
	}
	grab := func(at time.Duration, path, name string, timeout time.Duration) {
		defer wg.Done()
		if !sleepCtx(ctx, time.Until(t0.Add(at))) {
			return
		}
		f, err := g.obs.save(context.WithoutCancel(ctx), path, g.cfg.outDir, name, timeout)
		if err != nil {
			g.log.Warn("profile", slog.String("name", name), slog.Any("err", err))
			return
		}
		note(filepath.Base(f))
	}
	for _, p := range points {
		wg.Add(2)
		go grab(p.at, "/debug/pprof/goroutine", p.label+"-goroutine.pb.gz", 60*time.Second)
		go grab(p.at, "/debug/pprof/heap?gc=1", p.label+"-heap.pb.gz", 60*time.Second)
		if cpu >= time.Second {
			wg.Add(1)
			go grab(p.cpuAt, fmt.Sprintf("/debug/pprof/profile?seconds=%d", int(cpu.Seconds())), p.label+"-cpu.pb.gz", cpu+60*time.Second)
		}
	}
}

// settleGoroutines waits for the server to shed the goroutines of the sessions and the rooms (the reaper closes the idle
// hubs) and records the outcome.
func (g *gen) settleGoroutines(parent context.Context, rep *Report) {
	ctx := context.WithoutCancel(parent) // an interrupted run still checks what it left behind
	deadline := time.Now().Add(g.cfg.settle)
	for {
		n, err := g.obs.goroutines(ctx)
		if err != nil {
			g.log.Warn("goroutine check", slog.Any("err", err))
			rep.Goroutines.After = -1
			return
		}
		rep.Goroutines.After = n
		if n <= rep.Goroutines.Baseline+g.cfg.tolerance || time.Now().After(deadline) {
			rep.Goroutines.Settled = n <= rep.Goroutines.Baseline+g.cfg.tolerance
			rep.Goroutines.Tolerance = g.cfg.tolerance
			rep.Goroutines.WaitedSeconds = g.cfg.settle.Seconds() - time.Until(deadline).Seconds()
			if !rep.Goroutines.Settled {
				// The leftover is the evidence: a goroutine dump to compare against the baseline.
				if f, err := g.obs.save(ctx, "/debug/pprof/goroutine?debug=1", g.cfg.outDir, "after-teardown-goroutines.txt", 30*time.Second); err == nil {
					rep.Profiles = append(rep.Profiles, filepath.Base(f))
				}
			}
			return
		}
		time.Sleep(2 * time.Second)
	}
}

// publicArgs drops -out, whose value is a path of the operator's machine: the report is meant to be published.
func publicArgs(args []string) []string {
	var out []string
	for i := 0; i < len(args); i++ {
		a := strings.TrimLeft(args[i], "-")
		switch {
		case a == "out":
			i++
		case strings.HasPrefix(a, "out="):
		default:
			out = append(out, args[i])
		}
	}
	return out
}

func hostInfo() Host {
	// The host name is deliberately not reported: the results are published.
	return Host{OS: runtime.GOOS, Arch: runtime.GOARCH, CPUs: runtime.NumCPU(), Go: runtime.Version()}
}

func writeReport(dir string, rep *Report) error {
	b, err := json.MarshalIndent(rep, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal report: %w", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "report.json"), append(b, '\n'), 0o600); err != nil {
		return fmt.Errorf("write report.json: %w", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "report.md"), []byte(rep.markdown()), 0o600); err != nil {
		return fmt.Errorf("write report.md: %w", err)
	}
	return nil
}

// filesNeeded is the number of descriptors the run wants: one socket per session and some slack.
func filesNeeded(sessions int) uint64 {
	if sessions < 0 {
		sessions = 0
	}
	return uint64(sessions) + 256 // #nosec G115 -- checked above
}
