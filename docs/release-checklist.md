# Release checklist

Run this for every version tag, in order, on the commit that will be tagged. A tag is published only when every item is
ticked and the record at the end is filled in. A waiver is allowed where an item says so, and only with a link to an issue.

Conventions: commands are run from the repository root; `<tag>` is the version being released (`1.9.0`, no prefix) and
`<prev>` the previous one (`git describe --tags --abbrev=0 <tag>^` finds it). **Where** says what the item needs:
*local* a developer machine with Go, Node 24 with Corepack, Docker and the GitHub CLI (`gh`); *CI* the GitHub checks;
*VM* a clean machine and real devices, which cannot be simulated.

Tags are plain `MAJOR.MINOR.PATCH`. Do not create the tag until the last box is ticked; a failed item is fixed on `main`
and the whole list starts again on the new commit.

## 1. `main` is green; the last three nights are green

Where: CI, plus an optional local run.

```sh
git fetch origin main
git rev-parse origin/main                                                    # the commit to tag
gh run list --workflow ci.yml --branch main --limit 1 --json conclusion,headSha
gh run list --workflow nightly.yml --limit 3 --json conclusion,createdAt,event
```

- [ ] The `ci` run for exactly that commit has `conclusion: success`. The branch protection requires the single check
      `ci-gate`; a skipped (guarded) job is acceptable only if its guard is still false on purpose, so open the run and
      read the skipped jobs.
- [ ] The three most recent `nightly` runs (long fuzz, heavy end-to-end, load and soak, benchmarks, ZAP baseline) are all
      `success`. A red night is a blocker even when `main` is green: find out whether the release commit caused it.
- [ ] `.github/workflows/quarantine.txt` and `.github/workflows/audit-exceptions.txt` hold no entry that has expired or
      lacks its reason.

To reproduce the required checks locally (all must pass):

```sh
gofmt -l backend                                                             # prints nothing
go -C backend build ./...
go -C backend vet ./...
go -C backend test -race ./...
go -C backend test -race -tags 'ngrok sentry' ./...
go -C backend list -deps ./cmd/server | grep -c -E 'ngrok|sentry'            # prints 0: the default binary links neither
GOTOOLCHAIN=go1.26.11 go -C backend run github.com/golangci/golangci-lint/v2/cmd/golangci-lint@v2.1.6 run ./...
GOTOOLCHAIN=go1.26.11 go -C backend run github.com/golangci/golangci-lint/v2/cmd/golangci-lint@v2.1.6 run --build-tags ngrok,sentry ./...
go -C docs/examples/webhook-receiver vet ./... && go -C docs/examples/webhook-receiver test -race ./...
yarn --cwd frontend install --immutable
yarn --cwd frontend typecheck && yarn --cwd frontend lint && yarn --cwd frontend test && yarn --cwd frontend build
node frontend/scripts/bundle-secret-scan.mjs frontend/dist                   # no secret, no #clavis in the bundle
yarn dlx markdown-link-check -c .markdown-link-check.json README.md CHANGELOG.md docs/*.md   # external links may fail on a
                                                                             # machine whose Node rejects a certificate: see the config
go -C backend test -race -count=1 ./...                                      # again, now WITH the built bundle embedded
yarn --cwd frontend playwright test                                          # end-to-end, Chromium with fake media
```

The Go tests run both with an empty embedded bundle (a fresh checkout) and with a built one (after `yarn build`); both must
pass.

## 2. Generated files and spec copies do not drift

Where: local (the specification folder is kept by the maintainers outside this repository, so this item cannot run in CI).

```sh
go -C backend generate ./internal/protocol/...
git diff --exit-code                                                         # the TypeScript contract is unchanged

export AEDES_SPEC_DIR=<folder with the maintainers' architecture documents>
AEDES_SPEC_DIR=$AEDES_SPEC_DIR go -C backend generate ./internal/api/...      # refreshes the embedded OpenAPI copy
git diff --exit-code backend/internal/api/openapi.yaml
go -C backend test -race -count=1 -v -run 'TestDocRegistry' ./internal/protocol/... | grep -E '^(--- |ok|FAIL)'
AEDES_SPEC_DIR=$AEDES_SPEC_DIR go -C backend test -race ./...
```

- [ ] `go generate` leaves no diff, in the TypeScript contract and in `backend/internal/api/openapi.yaml`.
- [ ] The documentation test of the signaling protocol (`TestDocRegistryListsExactlyTheTypesOfSection51` and its siblings)
      shows `--- PASS`, **not** `--- SKIP`: without `AEDES_SPEC_DIR` these tests skip themselves and a skipped test proves
      nothing. The same holds for the other spec-driven tests of the last command.
- [ ] `npx --yes @redocly/cli@latest lint backend/internal/api/openapi.yaml` reports no error.

## 3. The parity matrix is complete for this release

Where: local review.

The maintainers' implementation plan has a parity matrix (its Appendix A): each feature of the reference product, its tier
(P0, P1 or P2) and the tasks that deliver it. For this release:

- [ ] Every row of the tiers the release claims (the release notes say which) maps to a task that is merged on `main`
      **and the feature is reachable in the built binary (no pending wiring)**: list the merged work since `<prev>` with
      `git log --oneline <prev>..origin/main`, match it against the rows, and for each row check in the binary built in item
      4 (a route that answers, a message that is handled, a setting that has an effect), not only in a unit test. A feature
      that exists in a package but is not connected to `cmd/server` does not count as delivered.
- [ ] A row that is deliberately deferred is named in the release notes, with the tier it moves to. Nothing is dropped
      silently.
- [ ] The security checklist (`docs/security-checklist.md`) has no row marked `pending` for a task of this release; it is
      enforced by `go -C backend test -race -run 'TestSecurityChecklist' .`.

## 4. The image built from the tag runs on a clean machine, with two real devices

Where: local for the build, VM and devices for the smoke test. This item cannot be replaced by a local run.

Build from the tag, not from a working tree:

```sh
git switch --detach <tag-candidate-commit>      # the commit to be tagged (or a clean checkout already at it); no tag yet
VERSION=<tag>; COMMIT=$(git rev-parse --short HEAD)
docker build -f docker/Dockerfile -t aedes:$VERSION \
  --build-arg VERSION=$VERSION --build-arg COMMIT=$COMMIT --build-arg CREATED=$(git log -1 --format=%cI) .
docker run --rm aedes:$VERSION --version                                     # aedes <tag> (<commit>)
docker save aedes:$VERSION | gzip -c | wc -c                                 # compressed size: under 40 MB (41943040)
docker compose -f docker/docker-compose.yml config -q
docker compose -f docker/docker-compose.yml -f docker/docker-compose.desktop.yml config -q
```

- [ ] `--version` prints the tag and the commit; the image is under the size limit.
- [ ] Both compose files validate.
- [ ] TURN against a real coturn (needs Docker, can run locally): start the stack (on Docker Desktop with
      `-f docker/docker-compose.desktop.yml`, otherwise 3478 is not reachable from the host), then
      `AEDES_TEST_TURN_ADDR=127.0.0.1:3478 AEDES_TEST_TURN_SECRET=<TURN_SECRET of the stack> go -C backend test -race -count=1 -tags integration -run TestCoturnAllocation ./internal/turn/...`
      passes.

Smoke test on a **clean VM** with a public address (no earlier Aedes state, no cached images), following
`docs/self-hosting.md` literally, as a new user would. Use the image just built (`AEDES_VERSION=<tag>` in `docker/.env`
and `up -d` without `--build`).

- [ ] The quick start works as written: `docker/.env` from the example, `docker compose ... up -d`, `/readyz` answers 200,
      both containers `healthy`.
- [ ] TLS: a reverse proxy (Caddy or nginx from the guide) with `AEDES_SERVER_PUBLIC_URL` and
      `AEDES_SERVER_TRUSTED_PROXIES` set; the site opens over `https://`, camera and microphone are offered, the room
      connects (the log shows the real client address, not the proxy).
- [ ] Firewall: only 443/tcp, 3478/udp+tcp and the relay range are open, as in the guide.
- [ ] **Two real devices, one of them behind NAT** (a phone on mobile data is enough) join the same room and see and hear
      each other.
- [ ] The relayed path was seen: with `turn.force_relay: true` (or a network that forces it), the connection indicator of a
      tile shows the relay (ocher) and audio and video flow; with the flag off again, the direct path (green) is used.
- [ ] A screen share and a chat message with a file go through between the devices.
- [ ] Restart drill: with the two devices in a call, `docker compose -f docker/docker-compose.yml restart aedes`.
      Write down exactly what each device showed and how long it took to be back in the room. This is what the upgrade note
      in item 7 promises: if the behaviour differs, fix `docs/self-hosting.md` (section "Upgrades and restarts") **before**
      the tag.
- [ ] The webhook example works against this build: set `webhook.url` to the receiver of
      `docs/examples/webhook-receiver` (with `webhook.allow_private_networks: true` if it is local) and check that a join
      and a leave are logged by the receiver as `webhook event`.

## 5. Vulnerability scans are clean or waived

Where: local or CI.

```sh
GOTOOLCHAIN=go1.26.11 go -C backend run golang.org/x/vuln/cmd/govulncheck@v1.1.4 ./...
GOTOOLCHAIN=go1.26.11 go -C backend run golang.org/x/vuln/cmd/govulncheck@v1.1.4 -tags ngrok,sentry ./...
GOTOOLCHAIN=go1.26.11 go -C backend run github.com/securego/gosec/v2/cmd/gosec@v2.22.4 -quiet ./...
yarn --cwd frontend npm audit --recursive --environment production --severity moderate --no-deprecations
yarn --cwd frontend npm audit --recursive --environment all --severity high --no-deprecations
```

- [ ] `govulncheck` (both build variants) and `gosec` report nothing.
- [ ] `yarn npm audit` reports nothing in production at moderate or above, and nothing at all at high or above.
- [ ] Anything that remains is a waiver recorded in `.github/workflows/audit-exceptions.txt` (npm) or in the release notes
      (Go), each with a link to an issue that explains why it does not apply and when it will be revisited. No other
      exception counts.

## 6. Changelog, version and protocol version

Where: local.

- [ ] `CHANGELOG.md` has a section for `<tag>` that lists user-visible changes, changed or removed configuration keys (with
      the replacement), new environment variables, and any item deferred in step 3.
- [ ] The version is **stamped at build time** from the `VERSION` build argument (`-ldflags -X ...buildinfo.Version`); there
      is no version constant to edit in the code, and `backend/internal/buildinfo/buildinfo.go` keeps the `dev` default.
      The image of item 4 printed `<tag>` for `--version`, and so does a binary built the same way:
      `go -C backend build -ldflags "-X github.com/E2BRAdvisory/aedes/backend/internal/buildinfo.Version=<tag> -X github.com/E2BRAdvisory/aedes/backend/internal/buildinfo.Commit=$(git rev-parse --short HEAD)" -o bin/aedes ./cmd/server && backend/bin/aedes --version`
      (prints `aedes <tag> (<commit>)`; `backend/bin/` is ignored by git).
- [ ] Protocol version. Compare the signaling message types of the previous release with this one:

      ```sh
      for dir in c2s s2c; do
        diff <(git ls-tree -d --name-only <prev>:backend/internal/protocol/testdata/golden/$dir) \
             <(git ls-tree -d --name-only <tag-candidate-commit>:backend/internal/protocol/testdata/golden/$dir)
      done
      ```

      An added line is a new message type. If there is any (or a new optional field or open enum value), then
      `ProtocolMinor` in `backend/internal/protocol/session.go` must be higher than in `<prev>`
      (`git diff <prev> -- backend/internal/protocol/session.go`); a removed or renamed type, or a changed required field,
      is a **major** change (a new subprotocol) and does not ship as a minor release.
- [ ] After a change of `ProtocolMinor` the golden files and the contract are regenerated and committed (item 2 passes).

## 7. Upgrade note

Where: local review, with the observations of the restart drill from item 4.

State is in memory, so installing a release restarts the process and ends all rooms. The release notes of **every** tag
carry this paragraph (adjusted to what the drill showed):

> Aedes keeps room state in memory. Upgrading restarts the server: running meetings end, browsers reconnect and rejoin,
> and anything held only by the server (polls in progress, the lobby queue, runtime room locks, whiteboard snapshots) is
> lost. Plan the upgrade for a quiet moment. See "Upgrades and restarts" in `docs/self-hosting.md`.

- [ ] The paragraph is in the release notes, together with the configuration changes of item 6 and any manual step.
- [ ] `docs/self-hosting.md` ("Upgrades and restarts") agrees with what the restart drill showed.

## Release record

Paste this table into the release issue or pull request and fill it in. A line without evidence counts as not done.

| Item | Result | Evidence (link, command output, name) | Who | Date |
|---|---|---|---|---|
| 1. `main` green, nightlies green | | | | |
| 2. No generate or spec drift | | | | |
| 3. Parity matrix complete | | | | |
| 4. Image, clean-VM smoke, two devices, relay seen, restart drill | | | | |
| 5. Scans clean or waived (issue links) | | | | |
| 6. Changelog, version, protocol minor | | | | |
| 7. Upgrade note | | | | |

When every line is complete: create the tag on the verified commit and publish the release notes.
