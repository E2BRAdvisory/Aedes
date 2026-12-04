# Release checklist

Run this for every version tag, in order, on the commit that will be tagged. There is no CI: **every test and verification
is run by hand**, on that commit. Pushing the tag then starts `.github/workflows/release.yml`, which only builds and publishes
(item 8). A tag is pushed only when every item is ticked and the record at the end is filled in. A waiver is allowed where an item says so, and only with a link to an issue.

Conventions: commands are run from the repository root; `<tag>` is the version being released (`1.9.0`, no prefix) and
`<prev>` the previous one (`git describe --tags --abbrev=0 <tag>^` finds it). **Where** says what the item needs:
*local* a developer machine with Go, Node 24 with Corepack, Docker and the GitHub CLI (`gh`); *VM* a clean machine and real
devices, which cannot be simulated. A command that fails, or a box that cannot be ticked, blocks the release.

Tags are plain `MAJOR.MINOR.PATCH` (a suffix such as `1.9.0-rc.1` makes a pre-release: no `latest` image tag, no "Latest"
mark on the release). Do not create the tag until the last box is ticked; a failed item is fixed on `main` and the whole list
starts again on the new commit.

## 1. The manual gates pass on the commit to tag

Where: local. This list is what the former CI pipeline and the nightly jobs ran; nothing runs them for you any more.

```sh
git fetch origin main
git rev-parse origin/main                                                    # the commit to tag
git switch --detach origin/main && git status --short                        # clean tree, prints nothing
```

### Go gates

```sh
gofmt -l backend                                                             # prints nothing
go -C backend build ./...
go -C backend vet ./...
go -C backend test -race ./...
go -C backend test -race -tags 'ngrok sentry' ./...
go -C backend list -deps ./cmd/server | grep -c -E 'ngrok|sentry'            # prints 0: the default binary links neither
GOTOOLCHAIN=go1.26.11 go -C backend run github.com/golangci/golangci-lint/v2/cmd/golangci-lint@v2.1.6 run ./...
GOTOOLCHAIN=go1.26.11 go -C backend run github.com/golangci/golangci-lint/v2/cmd/golangci-lint@v2.1.6 run --build-tags ngrok,sentry ./...
go -C backend test -race -count=1 -run 'Test(Redaction|SSRF)' ./internal/ai/...  # the AI gateway gate of 03 section 7.4, alone
scripts/release/check-security-gates.sh                                    # the same families in every package, with -v: each must print --- PASS, never --- SKIP
go -C docs/examples/webhook-receiver vet ./... && go -C docs/examples/webhook-receiver test -race ./...
```

The Go tests run both with an empty embedded bundle (a fresh checkout) and with a built one (after `yarn build`, below); both
must pass. A flaky test is fixed or removed in a reviewed change before the tag, never retried until it passes. Fuzzing, 60 s
for each target (the targets are discovered from the test files; raise `FUZZTIME` for the packages the release touched, e.g. 10m):

```sh
FUZZTIME=60s
grep -rEH --include='*_test.go' '^func Fuzz[A-Za-z0-9_]*\(' backend \
  | sed -E 's#^backend/(.*)/[^/]+_test\.go:func (Fuzz[A-Za-z0-9_]*)\(.*#\1 \2#' | sort -u \
  | while read -r pkg name; do go -C backend test -run '^$' -fuzz "^${name}\$" -fuzztime=$FUZZTIME "./$pkg" </dev/null || exit 1; done
```

### Frontend gates

Corepack picks the Yarn version from the `package.json` found upwards from the CURRENT DIRECTORY (it ignores `yarn --cwd`), so check
that it selects the pinned Yarn 4 before running anything; with Yarn 1 the install below would use the wrong lockfile format:

```sh
corepack enable
expected=$(jq -r .packageManager frontend/package.json | sed -E 's/^yarn@//; s/\+.*$//')
actual=$(cd frontend && yarn --version); echo "yarn $actual (packageManager: $expected)"
test "$actual" = "$expected"                                                 # a failure here: corepack install -g yarn@$expected
yarn --cwd frontend install --immutable
yarn --cwd frontend typecheck && yarn --cwd frontend lint && yarn --cwd frontend test && yarn --cwd frontend build
node frontend/scripts/i18n-extract.mjs --check --all-languages --max-todo 0  # 27 languages: keys, plurals, variables, no TODO
node frontend/scripts/bundle-secret-scan.mjs frontend/dist \
  --keys-from-config backend/internal/config/testdata/full.yaml --keys-from-config backend/internal/config/testdata/dev.yaml \
  --keys-from-config backend/internal/config/testdata/legacy.env --keys-from-config frontend/tests/e2e/config.e2e.yaml
                                                                             # no secret, no #clavis misuse in the bundle
yarn dlx markdown-link-check -c .markdown-link-check.json README.md CHANGELOG.md docs/*.md   # external links may fail on a
                                                                             # machine whose Node rejects a certificate: see the config
go -C backend test -race -count=1 ./...                                      # again, now WITH the built bundle embedded
```

### End-to-end

In the reference container (Playwright image, Chromium with fake media) together with a coturn on its own network.
`CI=1` makes the ICE specs fail, not skip, when there is no relay; `AEDES_E2E_HEAVY=1` adds the CPU-bound mesh specs (6 peers,
and the ninth participant refused). Build the Linux binary after `yarn build`, so that it embeds the bundle:

```sh
CGO_ENABLED=0 GOOS=linux GOARCH=$(go env GOARCH) go -C backend build -o "$PWD/aedes-linux" ./cmd/server
CI=1 AEDES_E2E_HEAVY=1 frontend/tests/e2e/run-in-docker.sh "$PWD/aedes-linux"   # the whole tests/e2e; removes its network and coturn on exit
rm aedes-linux
yarn --cwd frontend playwright test                                          # optional, on the host: Chromium with fake media
```

### Performance

What the nightly jobs tracked: the hub benchmarks and the SLO load scenario; results are kept in
`docs/benchmarks/`, and a measure that was not taken is a failure (`-require-measured`). The 30-minute soak with 1 000 rooms is
reported, not gating; run it when the release touches the hub, the relay or the reaper.

```sh
go -C backend test -run '^$' -bench 'Benchmark(Hub|JoinLeave|Relay)' -benchmem ./internal/room/...
LOADGEN_PPROF_ADDR=127.0.0.1:6060 go -C backend run -tags loadgen ./cmd/server --config ./cmd/loadgen/loadgen.yaml &   # then:
go -C backend run -tags loadgen ./cmd/loadgen -scenario slo -rooms 500 -peers 6 -duration 10m -target http://127.0.0.1:3000 -require-measured
kill %1                                                                      # stop the server (soak: -scenario soak -rooms 1000 -duration 30m)
```

- [ ] Every command above succeeded on the commit to tag, with the output of each kept for the release record.
- [ ] The bundle secret scan reports nothing: no configured key, provider key, private key, JWT or `AEDES_*_SECRET` value, and no
      `#clavis` misuse, in the built bundle.
- [ ] The Go tests passed both without and with the built bundle, and the end-to-end suite passed in the container (heavy specs
      included).
- [ ] The benchmarks and the SLO scenario show no regression against the last file in `docs/benchmarks/`; a new result file is
      added when the release changes the hub.
- [ ] `scripts/release/audit-exceptions.txt` and `scripts/release/license-exceptions.txt` hold no entry that has expired or
      lacks its reason (item 5 runs both through their scripts, which refuse a bad entry).

## 2. Generated files and spec copies do not drift

Where: local (the specification folder is kept by the maintainers outside this repository, so only the maintainers can run it).

```sh
go -C backend generate ./internal/protocol/...
git diff --exit-code                                                         # the TypeScript contract is unchanged
git ls-files --others --exclude-standard                                     # prints nothing: generate left no new file

export AEDES_SPEC_DIR=<folder with the maintainers' architecture documents>
AEDES_SPEC_DIR=$AEDES_SPEC_DIR go -C backend generate ./internal/api/...      # refreshes the embedded OpenAPI copy
git diff --exit-code backend/internal/api/openapi.yaml
go -C backend test -race -count=1 -v -run 'TestDocRegistry' ./internal/protocol/... | grep -E '^(--- |ok|FAIL)'
AEDES_SPEC_DIR=$AEDES_SPEC_DIR go -C backend test -race ./...
```

- [ ] `go generate` leaves no diff and no new file, in the TypeScript contract and in `backend/internal/api/openapi.yaml`.
- [ ] The documentation test of the signaling protocol (`TestDocRegistryListsExactlyTheTypesOfSection51` and its siblings)
      shows `--- PASS`, **not** `--- SKIP`: without `AEDES_SPEC_DIR` these tests skip themselves and a skipped test proves
      nothing. The same holds for the other spec-driven tests of the last command.
- [ ] `npx --yes @redocly/cli@latest lint backend/internal/api/openapi.yaml` reports no error.

## 3. The feature scope is complete for this release

Where: local review.

The maintainers' implementation plan lists each feature, its tier (P0, P1 or P2) and the tasks that deliver it. For this release:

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
VERSION=<tag>; COMMIT=$(git rev-parse --short=7 HEAD)
docker build -f docker/Dockerfile -t aedes:$VERSION \
  --build-arg VERSION=$VERSION --build-arg COMMIT=$COMMIT --build-arg CREATED=$(git log -1 --format=%cI) .
docker run --rm aedes:$VERSION --version                                     # aedes <tag> (<commit>)
docker save aedes:$VERSION | gzip -c | wc -c                                 # compressed size: under 40 MB (41943040)
docker compose -f docker/docker-compose.yml config -q
docker compose -f docker/docker-compose.yml -f docker/docker-compose.desktop.yml config -q
# the Helm chart that release.yml packages (backend/helm_chart_test.go, part of item 1, needs helm on the PATH)
helm lint --strict deploy/helm
helm template aedes deploy/helm -n aedes -f <(printf 'ingress: {enabled: true}\ncoturn: {enabled: true}\nissuer: {create: true, email: ops@example.org}\n') \
  > "$TMPDIR/aedes-chart.yaml"
(cd "$TMPDIR" && GOTOOLCHAIN=go1.26.11 go run github.com/yannh/kubeconform/cmd/kubeconform@v0.8.0 -strict -summary -skip Issuer aedes-chart.yaml)
helm package deploy/helm --version $VERSION --app-version $VERSION -d "$TMPDIR" && tar -tzf "$TMPDIR/aedes-$VERSION.tgz"   # no .DS_Store
# what release.yml will build, without pushing: both architectures (the stages cross-compile, no emulation is needed)
docker buildx build -f docker/Dockerfile --platform linux/amd64,linux/arm64 \
  --build-arg VERSION=$VERSION --build-arg COMMIT=$COMMIT --build-arg CREATED=$(git log -1 --format=%cI) .
```

- [ ] `--version` prints the tag and the commit; the image is under the size limit; the two-architecture build succeeds.
- [ ] Both compose files validate.
- [ ] The Helm chart lints strictly, its rendering passes kubeconform, and the package holds only the chart files.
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

Where: local. The three subsections below are stable anchors: `docs/security-checklist.md` points at them by heading.

### Go vulnerability and static analysis

```sh
GOTOOLCHAIN=go1.26.11 go -C backend run golang.org/x/vuln/cmd/govulncheck@v1.1.4 ./...
GOTOOLCHAIN=go1.26.11 go -C backend run golang.org/x/vuln/cmd/govulncheck@v1.1.4 -tags ngrok,sentry ./...
GOTOOLCHAIN=go1.26.11 go -C backend run github.com/securego/gosec/v2/cmd/gosec@v2.22.4 -quiet ./...
```

- [ ] `govulncheck` (both build variants) and `gosec` report nothing.

### Dependency audit and licenses

```sh
scripts/release/npm-audit.sh                                                 # yarn npm audit, production at moderate and above, all at high
scripts/release/check-licenses-go.sh                                         # permissive licenses only, Go build graph (RK-10)
node scripts/release/check-licenses-npm.mjs                                  # permissive licenses only, production npm dependencies (RK-10)
```

- [ ] `npm-audit.sh` reports nothing in production at moderate or above, and nothing at all at high or above.
- [ ] Both license scripts end with "all permissive".

### ZAP baseline

The ZAP baseline is a passive scan of the running stack; the policy is `.zap/rules.tsv` (a rule set to FAIL fails the scan, the others
only report). Start the stack, scan it, read `zap-report.html`, and tear the stack down:

```sh
cp docker/.env.example docker/.env                                           # fill AEDES_AUTH_SECRET and TURN_SECRET (openssl rand -hex 32)
docker compose -f docker/docker-compose.yml up -d --build                    # on Docker Desktop add -f docker/docker-compose.desktop.yml
curl -sf http://127.0.0.1:3000/readyz
mkdir -p /tmp/zap && cp .zap/rules.tsv /tmp/zap/ && chmod 777 /tmp/zap
docker run --rm --network host -v /tmp/zap:/zap/wrk:rw ghcr.io/zaproxy/zaproxy:2.17.0 \
  zap-baseline.py -t http://127.0.0.1:3000 -c rules.tsv -I -r zap-report.html -J zap-report.json
docker compose -f docker/docker-compose.yml down -v
```

`--network host` is Linux only; on Docker Desktop replace the target with `http://host.docker.internal:3000` and drop the flag.

- [ ] The ZAP baseline has no FAIL, and every WARN is either the known `style-src` finding of `.zap/rules.tsv` or has an issue.

### Waivers

- [ ] Anything that remains is a waiver recorded in `scripts/release/audit-exceptions.txt` (npm), in
      `scripts/release/license-exceptions.txt` (licenses) or in the release notes (Go), each with a link to an issue that
      explains why it does not apply and when it will be revisited. No other exception counts.

## 6. Changelog, version and protocol version

Where: local.

- [ ] `CHANGELOG.md` has a section headed `## [<tag>] - YYYY-MM-DD` (the date of the release, not "Unreleased") that lists
      user-visible changes, changed or removed configuration keys (with the replacement), new environment variables, and any
      item deferred in step 3. **That section is the body of the GitHub Release**: `release.yml` fails before building anything
      when it is missing, so check it now with `scripts/release/extract-notes.sh <tag>` (prints the notes; a pre-release tag
      needs its own section, `## [1.9.0-rc.1] - date`).
- [ ] The version is **stamped at build time** from the `VERSION` build argument (`-ldflags -X ...buildinfo.Version`); there
      is no version constant to edit in the code, and `backend/internal/buildinfo/buildinfo.go` keeps the `dev` default.
      The image of item 4 printed `<tag>` for `--version`, and so does a binary built the same way:
      `go -C backend build -ldflags "-X github.com/E2BRAdvisory/aedes/backend/internal/buildinfo.Version=<tag> -X github.com/E2BRAdvisory/aedes/backend/internal/buildinfo.Commit=$(git rev-parse --short=7 HEAD)" -o bin/aedes ./cmd/server && backend/bin/aedes --version`
      (prints `aedes <tag> (<commit>)`; `backend/bin/` is ignored by git).
- [ ] `deploy/helm/Chart.yaml`: `version` and `appVersion` are `<tag>` (`TestHelmChartVersionFollowsTheChangelog` fails until they
      match the newest dated section). The workflow packages the chart with the tag anyway; the copy in the repository must
      install the same image for whoever installs from a checkout.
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

- [ ] The paragraph is in the release notes (the `CHANGELOG.md` section of the tag), together with the configuration changes of item 6 and any manual step.
- [ ] `docs/self-hosting.md` ("Upgrades and restarts") agrees with what the restart drill showed.

## 8. Tag, publish and verify the release

Where: local, then GitHub. Only when items 1 to 7 are ticked.

```sh
git tag <tag> <commit>                    # the commit verified above, on origin/main; plain MAJOR.MINOR.PATCH, no prefix
git push origin <tag>                     # starts .github/workflows/release.yml
gh run watch --exit-status $(gh run list --workflow release.yml --limit 1 --json databaseId --jq '.[0].databaseId')
```

The workflow builds and publishes only; it does not test. In order: validates the tag (its commit must be reachable from
`origin/main`, so tag a commit of `main`, never of a side branch) and extracts the notes from `CHANGELOG.md`; builds the web
bundle once; builds the server for linux, darwin and windows on amd64 and arm64 with the bundle embedded; builds the image for
linux/amd64 and linux/arm64 from `docker/Dockerfile` and pushes it to `ghcr.io/<owner>/aedes:<tag>` (only after the binaries
built); packages `deploy/helm` with version and appVersion `<tag>` and pushes it to `oci://ghcr.io/<owner>/charts/aedes` (only
after the image); writes `SHA256SUMS` and creates the GitHub Release with the changelog section as its body; and, last, moves `latest`.
`latest` (image tag and the "Latest" mark of the release) goes only to the highest stable version that exists: a pre-release, or
an older tag republished by hand, never moves it. The commit stamped in the binaries and the image is `git rev-parse --short=7`.

```sh
gh release view <tag>                                                        # notes, six archives, the chart package and SHA256SUMS
mkdir -p /tmp/aedes-release && gh release download <tag> --dir /tmp/aedes-release
(cd /tmp/aedes-release && shasum -a 256 -c SHA256SUMS)                       # every archive matches
docker buildx imagetools inspect ghcr.io/<owner>/aedes:<tag>                 # linux/amd64 and linux/arm64
docker run --rm ghcr.io/<owner>/aedes:<tag> --version                        # aedes <tag> (<commit>)
helm show chart oci://ghcr.io/<owner>/charts/aedes --version <tag>           # version and appVersion: <tag>
```

- [ ] The run is green, the release lists six archives, `aedes-<tag>.tgz` (the chart) and `SHA256SUMS`, and the checksums verify.
- [ ] `helm show chart` from GHCR prints `<tag>` as version and appVersion.
- [ ] The image has both architectures, `--version` prints the tag and the commit, and `latest` (image and release mark) points at
      this tag only if it is the highest stable version.
- [ ] The packages `aedes` and `charts/aedes` on GHCR are public (first release of each only: package settings, visibility), so
      `docs/self-hosting.md` works without a login.

If a run fails: a transient failure is re-run (`gh run rerun <id>`, or `gh workflow run release.yml -f tag=<tag>`, which updates
the release in place). If it failed in `prepare` (missing changelog section) and nothing was published, delete the tag
(`git push origin :refs/tags/<tag>`, `git tag -d <tag>`), fix `main`, and start again from item 1. A tag whose release was
published is never moved: fix forward with the next patch version.

## Release record

Paste this table into the release issue or pull request and fill it in. A line without evidence counts as not done.

| Item | Result | Evidence (link, command output, name) | Who | Date |
|---|---|---|---|---|
| 1. Manual gates (Go, frontend, e2e, fuzz, performance) pass on the commit | | | | |
| 2. No generate or spec drift | | | | |
| 3. Feature scope complete | | | | |
| 4. Image, clean-VM smoke, two devices, relay seen, restart drill | | | | |
| 5. Scans clean or waived (issue links) | | | | |
| 6. Changelog, version, protocol minor | | | | |
| 7. Upgrade note | | | | |
| 8. Tag pushed, release run green, checksums and image verified | | | | |

When lines 1 to 7 are complete: push the tag (item 8). The GitHub Release and the image are created by the workflow, not by hand.
