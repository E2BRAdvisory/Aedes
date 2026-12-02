# loadgen: slo

- Started: 2026-12-02T09:38:35Z
- Target: http://127.0.0.1:3000 (server aedes dev (unknown))
- Load: 50 rooms x 6 sessions = 300, ramp 2 s, steady 2m0s
- Load generator host: darwin/arm64, 10 CPUs, go1.26.11
- Arguments: `-rooms 50 -peers 6 -duration 120s -report 20s -metrics http://127.0.0.1:9100/metrics -settle 60s`

## Verdicts

| Check | Result | Detail |
|---|---|---|
| relay p99 < 50 ms | pass | steady state: p99 5.37 ms over 18160 relays |
| no server.busy | pass | 0 seen |
| server RSS < 2 GiB | pass | peak 98 MiB |
| every session joined | pass | 300 of 300 at the start of the steady state |
| goroutines back to baseline | pass | baseline 24, after teardown 22 (tolerance 8, waited 12 s) |
| no unexpected close | pass | 0 |

Overall: pass

## Latency

| Measure | n | p50 ms | p90 ms | p99 ms | max ms |
|---|---|---|---|---|---|
| relay, steady state | 18160 | 0.37 | 1.08 | 5.37 | 20.28 |
| relay, whole run | 25810 | 0.44 | 1.47 | 7.96 | 22.15 |
| ack round trip | 15682 | 0.44 | 0.96 | 4.97 | 20.80 |
| room.join | 300 | 0.49 | 1.42 | 6.54 | 8.45 |
| session.resume | 0 | 0.00 | 0.00 | 0.00 | 0.00 |

## Counts

- ack_timeouts: 0
- connect_failures: 0
- dropped_replies: 0
- joins: 300
- mint_retries: 0
- rate_limited: 0
- resumes: 0
- server_busy: 0
- sessions_started: 300
- storm_hits: 0
- unexpected_closes: 0

Server process: RSS baseline 34 MiB, peak 98 MiB, peak goroutines 984

Profiles (read with go tool pprof -top <file>): end-cpu.pb.gz, end-goroutine.pb.gz, end-heap.pb.gz, mid-cpu.pb.gz, mid-goroutine.pb.gz, mid-heap.pb.gz, t0-cpu.pb.gz, t0-goroutine.pb.gz, t0-heap.pb.gz
