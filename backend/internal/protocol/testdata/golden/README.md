# Golden fixtures of the `aedes.v1` signaling protocol

One directory per direction and message type: `c2s/<type>/` (client to server) and `s2c/<type>/`
(server to client, including the copy of a relayed message). Every `<case>.json` is a **full
envelope** (`id`, `type`, `roomId`, ...), exactly the bytes a peer puts on the WebSocket.

| Case name | Meaning | Sidecar |
|---|---|---|
| `valid-min` | smallest valid message of the type | `<case>.canonical.json` |
| `valid-max`, `valid-max-<variant>` | every limit of the type at its exact value (`-sealed`: a `#clavis` body at its byte limit) | `<case>.canonical.json` |
| `valid-unknown-member` | valid, with a member the schema does not know; it is dropped on re-encode | `<case>.canonical.json` |
| `valid-envelope-limit` | (`webrtc.ice`; the annotation shapes too, in memory only) the frame is exactly the budget of the type | `<case>.canonical.json` |
| `invalid-*` | rejected: one rule of the type at limit + 1 or a shape error (`invalid-payload-not-object`, `invalid-member-wrong-type`) | `<case>.expect.json` |
| `invalid-envelope-limit-plus-1` | (same types) the frame is one byte over the budget (`protocol.too_large`) | `<case>.expect.json` |

* Only fixtures of at most 64 KiB are committed (`TestGoldenNoCommittedFileIsLarge`). The larger
  cases (the `valid-max*` and `invalid-*` of `wb.object.upsert`, `annotate.shape.*`,
  `transcribe.request` and `wb.snapshot`, and the `*-envelope-limit` ones of the annotation shapes: 34
  cases, about 9 MB) exist only in memory: `golden_cases_test.go` builds them and the Go tests verify
  them exactly like the files (round trip, exact sizes, rejections, `TypeLimitsOf` budgets). Nothing
  in this directory is missing for the frontend's sake: the frontend reads the files, and the rules
  those cases exercise are the same ones its small cases exercise.
* `large.sha256` freezes those in-memory cases: one line per case, `<direction>/<type>/<case> <sha256
  of the frame> <sha256 of the canonical form, or of the compact {"code","field"} of a rejected
  case>`, sorted, rewritten by `TestGoldenRegenerate`. `TestGoldenLargeCasesMatchTheFrozenHashes` fails
  on a differing hash and on a missing or extra line, so that a large case cannot change together with
  the decoder unnoticed. The frontend has no file for them and builds its own cases at the limits from
  `S2C_SPECS` and `C2S_SPECS` (`maxBytes`, `maxDepth`, `maxTokens` per type in `protocol.gen.ts`).
* A fixture of 1 KiB or more is stored already in canonical form, so it has no `.canonical.json`:
  the file is its own canonical form. Smaller ones are indented and have the sidecar.
* `<case>.canonical.json`: the envelope after decode and re-encode, keys sorted at every level,
  compact, no HTML escaping, no trailing newline. Decoding it again and re-encoding gives the same bytes.
* `<case>.expect.json`: `{"code": "<ErrorCode>", "field": "/payload/..."}`, the registry code and the
  JSON pointer that the Go decoder reports.
* Small frames are stored indented; frames of 1 KiB or more, and the envelope-limit ones, are compact
  (their size is part of the case).

## Who reads them

* Go: `internal/protocol/golden_test.go` (`TestGolden*`) decodes every file with the code of the package.
  The files are the contract; `golden_cases_test.go` and `golden_s2c_test.go` only say how to produce them.
* Frontend (P4-T05, Vitest): read this directory in place, with a relative path from the test file
  (`../../../../backend/internal/protocol/testdata/golden` from `frontend/src/core/signaling/`).
  There is no copy under `frontend/`, so nothing can drift: a change here is a change there.
  The case name tells the expectation (`valid-*` accepted, `invalid-*` rejected with the code of the
  sidecar); `.canonical.json` is what a validator that normalises (NFC, trimmed text, dropped unknown
  members) must produce for the payload.

## Regenerating

After a deliberate change of a payload, a limit or the table of cases:

```sh
AEDES_UPDATE_GOLDEN=1 go -C backend test -run TestGoldenRegenerate ./internal/protocol
```

then review `git diff` of this directory. `TestGoldenTreeMatchesTheTable` fails on any difference
between the files and the table (and on stray files), `TestGoldenCoversEveryRegistryType` fails when a
type of the registry has no fixtures. The fixtures hold no secrets (`TestGoldenFixturesHoldNoSecrets`):
tokens and keys are placeholders.
