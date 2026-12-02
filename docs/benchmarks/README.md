# Benchmarks and load results

Results of the load tooling (`backend/cmd/loadgen`, see its README) and of the Go benchmarks. One file per run, named
`<date>-<scenario>-<load>[-note].md`; a run's `report.md` is copied here as it is.

## Status

| Scenario | Load | Status |
|---|---|---|
| SLO | 500 rooms x 6 sessions (3000), 10 min steady, server `GOMAXPROCS=4` | **run 2026-12-02, pass**: [`2026-12-02-slo-500x6.md`](2026-12-02-slo-500x6.md) |
| Soak | 1000 rooms x 6 sessions (6000), 30 min steady (D-05, reported) | **run 2026-12-02, pass** (verdicts informational, `-no-fail`): [`2026-12-02-soak-1000x6.md`](2026-12-02-soak-1000x6.md) |
| Churn | 100 rooms x 6 sessions (600), 3 min steady, a storm every 20 s | **run 2026-12-02, pass** (relay latency informational): [`2026-12-02-churn-100x6.md`](2026-12-02-churn-100x6.md) |

## Full runs (2026-12-02)

Server and load generator on the same machine (Apple M4, 10 cores, macOS 27, darwin/arm64, Go 1.26.11), loopback, `ulimit -n 65536`,
server started with `GOMAXPROCS=4` and the load configuration `backend/cmd/loadgen/loadgen.yaml` (pprof on 127.0.0.1:6060), generator
with `-require-measured` and the server's Prometheus metrics. **`GOMAXPROCS=4` limits the Go scheduler of the server; it is not a
cgroup quota of 4 vCPUs, and the generator ran on the remaining cores.** Treat the figures as evidence for the SLO on a comparable
machine, not as a certification on a 4 vCPU VM.

| Measure | SLO 500 x 6 | Churn 100 x 6 | Soak 1000 x 6 |
|---|---|---|---|
| Sessions / rooms | 3000 / 500 | 600 / 100 | 6000 / 1000 |
| Ramp / steady | 20 s / 10 min | 4 s / 3 min | 40 s / 30 min |
| Relay p50 / p90 / p99 (steady) | 0.37 / 0.82 / **1.94 ms** | 5.81 / 42.96 / 63.59 ms (informational) | 0.27 / 0.49 / **2.36 ms** |
| Relay max | 200.07 ms | 102.98 ms | 545.35 ms |
| Relays measured (steady) | 901,010 | 113,463 | 5,400,720 |
| Ack round trip p50 / p99 | 0.29 / 1.79 ms | 0.42 / 5.37 ms | 0.20 / 2.87 ms |
| `room.join` p50 / p99 | 0.32 / 0.70 ms | 15.49 / 61.15 ms | 0.21 / 0.73 ms |
| `session.resume` p50 / p99 | - | 15.49 / 56.53 ms (675 resumes) | - |
| `server.busy`, rate limited, lost, unexpected closes | 0 / 0 / 0 / 0 | 0 / 0 / 0 / 0 | 0 / 0 / 0 / 0 |
| Sessions joined at start of steady state | 3000 of 3000 | 600 of 600 | 6000 of 6000 |
| Server RSS baseline -> peak | 23 -> 674 MiB | 23 -> 200 MiB | 22 -> 1288 MiB |
| Server goroutines peak | 9,537 | 2,336 | 19,034 |
| Goroutines baseline -> after teardown (tolerance 8) | 22 -> 24 | 22 -> 26 | 22 -> 27 |
| Expected error codes seen | none | `peer.not_found` 606, `auth.forbidden` 28 | none |
| Verdict | pass | pass | pass (informational) |

Reading the figures:

- **SLO.** Relay p99 1.94 ms against the 50 ms target, no `server.busy`, peak RSS 674 MiB (about 0.22 MiB per session) against the
  2 GiB limit; every session joined; the server returned to its goroutine baseline within the tolerance after the teardown.
- **Soak.** Over 30 minutes at 6000 sessions the relay p99 over the whole steady state is 2.36 ms. Per 10 s window it has a median of 1.5 ms and a p90 of 7.4 ms (180 windows); 14 windows exceed 10 ms and 5 exceed 50 ms (at about 250 s, 530 s, 810 s, 820 s and 1460 s, worst window p99 271 ms, worst single relay 545 ms). These are isolated spikes, not a drift; their cause was not investigated (shared host, so Go GC and other load on the machine are both possible, neither verified).
  RSS grew while the rooms filled (804 MiB at 10 s, 1,266 MiB at 10 min) and then stayed flat: 1,266 to 1,268 MiB between the
  10th and the 30th minute; server goroutines constant at about 19,025 (about 3.2 per session). No sign of a leak in this run. The
  soak was run with `-no-fail`, so its verdicts are informational; every value is nevertheless inside the SLO thresholds.
- **Churn.** A storm every 20 s hits 25 % of the sessions: half leave and join again with a new session, half drop the connection and
  resume. 1271 joins and 675 resumes in 3 minutes, no `server.busy`, no lost session. While a storm is being absorbed the relay
  latency rises (p50 13 to 28 ms and p99 52 to 77 ms in the 10 s windows that contain a storm, p99 63.59 ms over the whole steady state,
  above the 50 ms target, which the churn scenario reports as informational). Peak RSS 200 MiB.
- Not covered: a real 4 vCPU quota, a generator on a separate host, network latency, TLS, media (the server does not carry media).

## Reduced validation runs (2026-12-02)

Server and generator on the same machine (Apple M4, 10 cores, macOS), no CPU limit: these runs prove the tool and the setup, they are
not evidence for the 4 vCPU SLO.

- [`2026-12-02-slo-50x6-validation.md`](2026-12-02-slo-50x6-validation.md): 50 rooms x 6 sessions, 2 min steady. Relay p99 5.4 ms, no
  `server.busy`, peak RSS 98 MiB, goroutines of the server back to the baseline 12 s after the teardown.
- [`2026-12-02-churn-30x6-validation.md`](2026-12-02-churn-30x6-validation.md): 30 rooms x 6 sessions, 90 s steady, a storm every 15 s over 25 %
  of the sessions (132 resumes, 138 rejoins). No `server.busy`, no lost session, goroutines back to the baseline.

## Hub benchmarks

`go -C backend test -run '^$' -bench . -benchmem ./internal/room/... ./internal/signaling/...` (Apple M4, `-benchtime=1s`; `internal/signaling`
has no benchmarks):

```
BenchmarkHubBroadcast/fanout/peers=2-10  	 8420889	       129.4 ns/op	      88 B/op	       3 allocs/op
BenchmarkHubBroadcast/command/peers=2-10 	  617730	      1709 ns/op	     930 B/op	      14 allocs/op
BenchmarkHubBroadcast/fanout/peers=8-10  	 3890311	       360.6 ns/op	     184 B/op	       3 allocs/op
BenchmarkHubBroadcast/command/peers=8-10 	  497414	      2356 ns/op	    1026 B/op	      14 allocs/op
BenchmarkHubBroadcast/fanout/peers=64-10 	  323830	      3531 ns/op	    1208 B/op	       3 allocs/op
BenchmarkHubBroadcast/command/peers=64-10         	  179340	      7882 ns/op	    2052 B/op	      14 allocs/op
BenchmarkJoinLeave-10                             	   24195	     43750 ns/op	   28995 B/op	     115 allocs/op
BenchmarkRelay-10                                 	  479901	      3047 ns/op	     986 B/op	      10 allocs/op
BenchmarkWhiteboardSnapshotCompose/32x512KiB-10   	     621	   1966782 ns/op	8535.20 MB/s	17060859 B/op	     347 allocs/op
BenchmarkWhiteboardSnapshotCompose/5000x3KiB-10   	     711	   2310721 ns/op	6831.81 MB/s	15847149 B/op	     185 allocs/op
```
