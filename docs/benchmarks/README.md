# Benchmarks and load results

Results of the load tooling (`backend/cmd/loadgen`, see its README) and of the Go benchmarks. One file per run, named
`<date>-<scenario>-<load>[-note].md`; a run's `report.md` is copied here as it is.

## Status

| Scenario | Load | Status |
|---|---|---|
| SLO | 500 rooms x 6 sessions, 10 min, 4 vCPU | **to be run** (QA, P6-T07 hand-over); the figures below are reduced runs on a development machine |
| Soak | 1000 rooms x 6 sessions, 30 min (D-05, reported) | **to be run** (QA) |
| Churn | join/leave/resume storms | reduced validation run below |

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
