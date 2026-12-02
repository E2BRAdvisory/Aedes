# loadgen: churn

- Started: 2026-12-02T09:42:22Z
- Target: http://127.0.0.1:3000 (server aedes dev (unknown))
- Load: 30 rooms x 6 sessions = 180, ramp 1 s, steady 1m30s
- Load generator host: darwin/arm64, 10 CPUs, go1.26.11
- Arguments: `-scenario churn -rooms 30 -peers 6 -duration 90s -churn-every 15s -report 30s -metrics http://127.0.0.1:9100/metrics -settle 60s -v`

## Verdicts

| Check | Result | Detail |
|---|---|---|
| relay p99 < 50 ms | pass | steady state: p99 48.33 ms over 19557 relays |
| no server.busy | pass | 0 seen |
| server RSS < 2 GiB | pass | peak 83 MiB |
| every session joined | pass | 180 of 180 at the start of the steady state |
| goroutines back to baseline | pass | baseline 22, after teardown 23 (tolerance 8, waited 10 s) |

Overall: pass

## Latency

| Measure | n | p50 ms | p90 ms | p99 ms | max ms |
|---|---|---|---|---|---|
| relay, steady state | 19557 | 1.59 | 18.85 | 48.33 | 83.39 |
| relay, whole run | 24964 | 1.08 | 16.76 | 46.47 | 83.39 |
| ack round trip | 7140 | 0.51 | 1.31 | 7.96 | 31.12 |
| room.join | 318 | 0.67 | 12.74 | 39.72 | 59.07 |
| session.resume | 132 | 8.27 | 26.83 | 44.68 | 62.12 |

## Counts

- ack_timeouts: 0
- connect_failures: 0
- dropped_replies: 0
- joins: 318
- mint_retries: 0
- rate_limited: 0
- resumes: 132
- server_busy: 0
- sessions_started: 180
- storm_hits: 270
- unexpected_closes: 0

Error codes seen:

- auth.forbidden: 8
- peer.not_found: 142

Server process: RSS baseline 22 MiB, peak 83 MiB, peak goroutines 631

Profiles (read with go tool pprof -top <file>): end-cpu.pb.gz, end-goroutine.pb.gz, end-heap.pb.gz, mid-cpu.pb.gz, mid-goroutine.pb.gz, mid-heap.pb.gz, t0-cpu.pb.gz, t0-goroutine.pb.gz, t0-heap.pb.gz
