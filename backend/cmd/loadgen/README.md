# loadgen

Load and soak generator for the Aedes signaling server (P6-T07, [02] 11.6). Test-only: every file carries the build tag
`loadgen`, so `go build ./...` and the production binary never contain it. It speaks the real protocol: it mints connect
tickets (`POST /api/v1/session/connect-token`), opens `/ws` with the `aedes.v1` subprotocol, says `session.hello`, joins a room and
keeps every session busy with synthetic traffic. It never touches media.

## What a session does

| Traffic | Nominal rate (flag) | Notes |
|---|---|---|
| `webrtc.offer` + `webrtc.ice` burst to a random peer | every 20 s (`-sdp-every`), plus one offer to each peer already present at join | the receiver answers (`webrtc.answer` + ICE burst) |
| `wb.object.upsert` | every 3 s (`-wb-every`) | 20 object ids per session, so a board stays small |
| `chat.relay` broadcast | every 15 s (`-chat-every`) | |
| `poll.create`, votes, `poll.delete` | every 45 s per room (`-poll-every`) | the first session of the room creates; everyone votes once |

The relay latency is measured end to end: the sender writes its clock into the relayed payload (the SDP, the ICE candidate, the
chat text) and the receiver subtracts it, so the figure includes the server's decode, the hub and the outbound queue. It is
one-way and needs the generator and the server to share a clock (the same host, or synchronised hosts). The ack round trip of
the requests (whiteboard, chat, poll) is reported separately.

## Scenarios

| `-scenario` | Default load | Purpose |
|---|---|---|
| `slo` | 500 rooms x 6 sessions, 10 min steady | SLO of [02] 11.6: p99 relay < 50 ms on 4 vCPU, no `server.busy`, server RSS < 2 GiB; the goroutine count of the server returns to its baseline after the teardown. Exit code 1 when a check fails. |
| `soak` | 1000 rooms x 6 sessions, 30 min steady | D-05: reported, not a gate (exit code 0 whatever the figures say). |
| `churn` | 100 rooms x 6 sessions, 3 min steady, a storm every 20 s | join/leave/resume storms: each storm hits 25 % of the sessions (`-churn-fraction`), half leave the room and join again with a new session, half drop the TCP connection and resume within the grace. Only `peer.not_found` and `auth.forbidden` are expected error codes (any other code, and any code in slo or soak, fails the "no unexpected error codes" check). Errors such as `peer.not_found` (a relay to a peer that just left) are expected here and are counted. The relay latency is informational; `server.busy` and the goroutine check still fail the run. |

`-duration` is the time held after every session has joined; the ramp (`-ramp`, 150 sessions/s) comes before it.

## Running it

1. The server needs the load configuration and a loadgen build (for pprof). The configuration lifts the per-IP connection cap and the
   connect-token and upgrade rate limits and allows a missing `Origin`: **only there**. Use it on a closed host.

   ```sh
   LOADGEN_PPROF_ADDR=127.0.0.1:6060 go -C backend run -tags loadgen ./cmd/server --config ./cmd/loadgen/loadgen.yaml
   ```

   `LOADGEN_PPROF_ADDR` (loopback only; ignored, with no listener, in a build without the tag) serves `/debug/pprof/`. The
   configuration also exposes Prometheus on `127.0.0.1:9100`, which gives the RSS.

2. The generator holds one socket per session: raise the open-file limit first (`ulimit -n 65536`; it raises the soft limit to the
   hard one by itself and refuses to start when the limit is still too low).

   ```sh
   go -C backend run -tags loadgen ./cmd/loadgen -rooms 500 -peers 6 -duration 10m \
     -target http://127.0.0.1:3000 -metrics http://127.0.0.1:9100/metrics -out /path/to/results
   go -C backend run -tags loadgen ./cmd/loadgen -scenario soak -metrics http://127.0.0.1:9100/metrics
   go -C backend run -tags loadgen ./cmd/loadgen -scenario churn -metrics http://127.0.0.1:9100/metrics
   ```

   `-h` lists every flag. A reduced run (for example `-rooms 50 -peers 6 -duration 2m`) is the quick check that the setup works.

3. Profiles of the server are saved in the output directory at t0, mid-run (15 min, or half of a shorter run) and at the end: goroutine,
   heap and a CPU profile (`-cpu-seconds`, 30 by default) each; read them with `go tool pprof -top <dir>/end-heap.pb.gz`. Live:
   `go tool pprof -top http://127.0.0.1:6060/debug/pprof/heap`.

4. The output directory holds `report.json` (everything, including the latency series per interval) and `report.md` (verdicts, latency,
   counts). Copy the `report.md` of a run worth keeping to `docs/benchmarks/` with the date and the scenario in the name.

## The goroutine check

Before the first session the generator reads the goroutine count of the server from pprof; after the teardown (every session leaves and
closes with 1000, then the idle connections are closed) it waits up to `-settle` (2 min) for the count to come back to the baseline within
`-goroutine-tolerance` (8). The load configuration closes idle rooms after 10 s so that the reaper has finished long before. When the
count does not come back, `after-teardown-goroutines.txt` holds the dump to compare against.

For the official slo and soak runs pass `-require-measured`: a check that could not be made then fails the run (exit code 1).

Without `-pprof` (or without a loadgen server) the check and the profiles are skipped and the report says so; a check that could not be
made is never reported as passed. The same goes for the RSS without `-metrics`.

## Reading the numbers honestly

- The SLO is stated for a 4 vCPU server. The report names the cores of the generator's host, not of the server's: when both run on the
  same machine, they compete for CPU and the figures are pessimistic for the server; pin the server (`taskset`, container limits) to
  4 cores for the official run.
- The ticket, `peerToken` and the resume token never reach a log: connection errors are printed with the ticket redacted.
- Rooms are named `lg<hex>-<n>`, with a random run suffix, so that a second run never meets the leftovers of the first.
