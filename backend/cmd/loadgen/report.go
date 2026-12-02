//go:build loadgen

package main

import (
	"fmt"
	"sort"
	"strings"
	"time"
)

// Report is the result of a run: report.json holds it whole, report.md is the same in prose.
type Report struct {
	Scenario       string    `json:"scenario"`
	StartedAt      time.Time `json:"started_at"`
	EndedAt        time.Time `json:"ended_at"`
	Target         string    `json:"target"`
	ServerVersion  string    `json:"server_version,omitempty"`
	Rooms          int       `json:"rooms"`
	PeersPerRoom   int       `json:"peers_per_room"`
	Sessions       int       `json:"sessions"`
	DurationSteady string    `json:"steady_duration"`
	RampSeconds    float64   `json:"ramp_seconds"`
	JoinedAtSteady int64     `json:"joined_at_steady_state"`
	Host           Host      `json:"loadgen_host"`
	Args           []string  `json:"args"`

	Relay       LatencySummary   `json:"relay_latency_whole_run"`
	RelaySteady LatencySummary   `json:"relay_latency_steady_state"`
	AckRTT      LatencySummary   `json:"ack_round_trip"`
	JoinLatency LatencySummary   `json:"join_latency"`
	ResumeLat   LatencySummary   `json:"resume_latency"`
	Intervals   []Interval       `json:"intervals"`
	Counts      map[string]int64 `json:"counts"`
	Sent        map[string]int64 `json:"sent_by_type"`
	Received    map[string]int64 `json:"received_by_type"`
	ErrorCodes  map[string]int64 `json:"error_codes"`
	Process     ProcessReport    `json:"server_process"`
	Goroutines  GoroutineReport  `json:"server_goroutines"`
	Profiles    []string         `json:"profiles"`
	Checks      []Check          `json:"checks"`
	Pass        bool             `json:"pass"`
}

// Host describes the machine of the load generator (not the server) without naming it.
type Host struct {
	OS   string `json:"os"`
	Arch string `json:"arch"`
	CPUs int    `json:"cpus"`
	Go   string `json:"go"`
}

// Interval is one slice of the latency series.
type Interval struct {
	T          float64        `json:"t_seconds"`
	Relay      LatencySummary `json:"relay"`
	ServerBusy int64          `json:"server_busy"`
	RSSBytes   int64          `json:"rss_bytes,omitempty"`
	Goroutines int            `json:"goroutines,omitempty"`
}

// ProcessReport is the memory of the server process, when /metrics is reachable.
type ProcessReport struct {
	BaselineRSS int64 `json:"baseline_rss_bytes,omitempty"`
	PeakRSS     int64 `json:"peak_rss_bytes,omitempty"`
	PeakGor     int   `json:"peak_goroutines,omitempty"`
}

func (p *ProcessReport) updatePeak(s Process) {
	if s.RSSBytes > p.PeakRSS {
		p.PeakRSS = s.RSSBytes
	}
	if s.Goroutines > p.PeakGor {
		p.PeakGor = s.Goroutines
	}
}

// GoroutineReport is the goroutine count of the server before the run and after the teardown (-1: not measured).
type GoroutineReport struct {
	Baseline      int     `json:"baseline"`
	After         int     `json:"after_teardown"`
	Tolerance     int     `json:"tolerance"`
	Settled       bool    `json:"returned_to_baseline"`
	WaitedSeconds float64 `json:"waited_seconds"`
}

// Check is one verdict. Pass is nil when the check could not be made (reported, never silently passed).
type Check struct {
	Name string `json:"name"`
	Pass *bool  `json:"pass"`
	// Info marks a check that is reported but never fails the run (the churn latency, the soak scenario: D-05).
	Info   bool   `json:"informational,omitempty"`
	Detail string `json:"detail"`
}

func check(name string, pass bool, detail string) Check {
	return Check{Name: name, Pass: &pass, Detail: detail}
}

func unmeasured(name, detail string) Check { return Check{Name: name, Detail: detail} }

// finish fills the report from the counters and decides the verdicts. The SLO of [02] 11.6 is p99 relay latency
// under 50 ms, no server.busy and memory under 2 GiB; the soak scenario only reports them (D-05), and the check on
// the 4 vCPU of the SLO is the operator's: the report states the cores of the load generator's host, not the server's.
func (g *gen) finish(rep *Report) {
	st := g.st
	if v, ok := g.version.Load().(string); ok {
		rep.ServerVersion = v
	}
	rep.Relay, rep.RelaySteady = st.relay.summary(), st.steady.summary()
	rep.AckRTT, rep.JoinLatency, rep.ResumeLat = st.ack.summary(), st.joinLat.summary(), st.resumeLat.summary()
	c := &st.c
	rep.Counts = map[string]int64{
		"sessions_started": c.sessionsStarted.Load(), "joins": c.joined.Load(), "resumes": c.resumed.Load(),
		"connect_failures": c.connectFailed.Load(), "unexpected_closes": c.unexpectedClose.Load(),
		"mint_retries": c.mintRetried.Load(), "ack_timeouts": c.ackTimeouts.Load(), "server_busy": c.serverBusy.Load(),
		"rate_limited": c.rateLimited.Load(), "dropped_replies": c.droppedReplies.Load(), "storm_hits": st.stormHits.Load(),
	}
	rep.Sent, rep.Received, rep.ErrorCodes = snapshotMap(&c.sent), snapshotMap(&c.recv), snapshotMap(&c.errs)

	steadyP99 := time.Duration(rep.RelaySteady.P99ms * float64(time.Millisecond))
	if rep.RelaySteady.Count == 0 {
		rep.Checks = append(rep.Checks, check("relay p99 < 50 ms", false, "no relay was measured"))
	} else {
		rep.Checks = append(rep.Checks, check("relay p99 < 50 ms", steadyP99 < sloP99,
			fmt.Sprintf("steady state: p99 %.2f ms over %d relays", rep.RelaySteady.P99ms, rep.RelaySteady.Count)))
	}
	rep.Checks = append(rep.Checks, check("no server.busy", c.serverBusy.Load() == 0, fmt.Sprintf("%d seen", c.serverBusy.Load())))
	if rep.Process.PeakRSS > 0 {
		rep.Checks = append(rep.Checks, check("server RSS < 2 GiB", rep.Process.PeakRSS < sloRSSBytes,
			fmt.Sprintf("peak %d MiB", rep.Process.PeakRSS>>20)))
	} else {
		rep.Checks = append(rep.Checks, unmeasured("server RSS < 2 GiB", "not measured: pass -metrics with the Prometheus URL of the server"))
	}
	allIn := rep.JoinedAtSteady >= int64(rep.Sessions)
	rep.Checks = append(rep.Checks, check("every session joined", allIn, fmt.Sprintf("%d of %d at the start of the steady state", rep.JoinedAtSteady, rep.Sessions)))
	if rep.Goroutines.Baseline >= 0 && rep.Goroutines.After >= 0 {
		rep.Checks = append(rep.Checks, check("goroutines back to baseline", rep.Goroutines.Settled,
			fmt.Sprintf("baseline %d, after teardown %d (tolerance %d, waited %.0f s)", rep.Goroutines.Baseline, rep.Goroutines.After, rep.Goroutines.Tolerance, rep.Goroutines.WaitedSeconds)))
	} else {
		rep.Checks = append(rep.Checks, unmeasured("goroutines back to baseline", "not measured: the server needs -tags loadgen and LOADGEN_PPROF_ADDR, and loadgen -pprof"))
	}
	if g.cfg.scenario != "churn" {
		rep.Checks = append(rep.Checks, check("no unexpected close", c.unexpectedClose.Load() == 0, fmt.Sprintf("%d", c.unexpectedClose.Load())))
	}
	rep.Checks = append(rep.Checks, g.unexpectedCodesCheck(rep.ErrorCodes))
	for i := range rep.Checks {
		// The soak is reported, not a gate (D-05); under churn the latency is a measurement, not an SLO.
		if g.cfg.scenario == "soak" || (g.cfg.scenario == "churn" && rep.Checks[i].Name == "relay p99 < 50 ms") {
			rep.Checks[i].Info = true
		}
	}
	if g.cfg.requireMeasured {
		// An official run must have measured everything: a missing pprof or metrics endpoint is a failure.
		for i := range rep.Checks {
			if rep.Checks[i].Pass == nil {
				f := false
				rep.Checks[i].Pass, rep.Checks[i].Info = &f, false
				rep.Checks[i].Detail += " (required by -require-measured)"
			}
		}
	}
	rep.Pass = true
	for _, ck := range rep.Checks {
		if ck.Pass != nil && !*ck.Pass && !ck.Info {
			rep.Pass = false
		}
	}
}

// expectedCodes are the error codes a scenario may legitimately produce: under churn a relay can target a peer that just
// left and a poll can be deleted by a session that is no longer its owner. Everywhere else any error code is a finding.
func expectedCodes(scenario string) map[string]bool {
	if scenario == "churn" {
		return map[string]bool{"peer.not_found": true, "auth.forbidden": true}
	}
	return nil
}

func (g *gen) unexpectedCodesCheck(codes map[string]int64) Check {
	ok := expectedCodes(g.cfg.scenario)
	var bad []string
	for _, k := range sortedKeys(codes) {
		if !ok[k] {
			bad = append(bad, fmt.Sprintf("%s x%d", k, codes[k]))
		}
	}
	if len(bad) > 0 {
		return check("no unexpected error codes", false, strings.Join(bad, ", "))
	}
	return check("no unexpected error codes", true, "none")
}

func (r *Report) markdown() string {
	var b strings.Builder
	fmt.Fprintf(&b, "# loadgen: %s\n\n", r.Scenario)
	fmt.Fprintf(&b, "- Started: %s\n- Target: %s (server %s)\n- Load: %d rooms x %d sessions = %d, ramp %.0f s, steady %s\n- Load generator host: %s/%s, %d CPUs, %s\n- Arguments: `%s`\n\n",
		r.StartedAt.Format(time.RFC3339), r.Target, orDash(r.ServerVersion), r.Rooms, r.PeersPerRoom, r.Sessions, r.RampSeconds,
		r.DurationSteady, r.Host.OS, r.Host.Arch, r.Host.CPUs, r.Host.Go, strings.Join(r.Args, " "))
	b.WriteString("## Verdicts\n\n| Check | Result | Detail |\n|---|---|---|\n")
	for _, ck := range r.Checks {
		res := "not measured"
		if ck.Pass != nil {
			res = map[bool]string{true: "pass", false: "FAIL"}[*ck.Pass]
			if ck.Info {
				res = map[bool]string{true: "pass (informational)", false: "below target (informational)"}[*ck.Pass]
			}
		}
		fmt.Fprintf(&b, "| %s | %s | %s |\n", ck.Name, res, ck.Detail)
	}
	fmt.Fprintf(&b, "\nOverall: %s\n\n", map[bool]string{true: "pass", false: "FAIL"}[r.Pass])
	b.WriteString("## Latency\n\n| Measure | n | p50 ms | p90 ms | p99 ms | max ms |\n|---|---|---|---|---|---|\n")
	for _, row := range []struct {
		n string
		s LatencySummary
	}{{"relay, steady state", r.RelaySteady}, {"relay, whole run", r.Relay}, {"ack round trip", r.AckRTT}, {"room.join", r.JoinLatency}, {"session.resume", r.ResumeLat}} {
		fmt.Fprintf(&b, "| %s | %d | %.2f | %.2f | %.2f | %.2f |\n", row.n, row.s.Count, row.s.P50ms, row.s.P90ms, row.s.P99ms, row.s.MaxMs)
	}
	b.WriteString("\nThe relay latency is one-way: it includes the sender's outbound queue and needs the generator and the server on the same machine or on synchronised clocks.\n")
	b.WriteString("\n## Counts\n\n")
	for _, k := range sortedKeys(r.Counts) {
		fmt.Fprintf(&b, "- %s: %d\n", k, r.Counts[k])
	}
	if len(r.ErrorCodes) > 0 {
		b.WriteString("\nError codes seen:\n\n")
		for _, k := range sortedKeys(r.ErrorCodes) {
			fmt.Fprintf(&b, "- %s: %d\n", k, r.ErrorCodes[k])
		}
	}
	if r.Process.PeakRSS > 0 {
		fmt.Fprintf(&b, "\nServer process: RSS baseline %d MiB, peak %d MiB, peak goroutines %d\n", r.Process.BaselineRSS>>20, r.Process.PeakRSS>>20, r.Process.PeakGor)
	}
	if len(r.Profiles) > 0 {
		sort.Strings(r.Profiles)
		b.WriteString("\nProfiles (read with go tool pprof -top <file>): " + strings.Join(r.Profiles, ", ") + "\n")
	}
	return b.String()
}

func orDash(s string) string {
	if s == "" {
		return "-"
	}
	return s
}
