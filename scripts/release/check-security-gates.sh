#!/usr/bin/env bash
# The redaction and SSRF gates of the AI gateway (03 section 7.4) in every package, and proof that none was skipped.
#
#   scripts/release/check-security-gates.sh        from anywhere; needs Go
#
# Runs `go test -race -count=1 -v -run '^Test(Redaction|SSRF)' ./...` and then requires `--- PASS` for EVERY function of the two families
# that is defined in a test file without a build constraint (those run by default), and no `--- SKIP` for any test of the families: a
# rename, a t.Skip or a build constraint that hides one fails here instead of passing silently. Exit status 0 when all pass.
set -euo pipefail

here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
root=$(CDPATH='' cd -- "$here/../.." && pwd)
log="$(mktemp)"
trap 'rm -f "$log"' EXIT

names=""
files="$(grep -rlE --include='*_test.go' '^func Test(Redaction|SSRF)' "$root/backend" || true)"
for f in $files; do
  if grep -q '^//go:build' "$f"; then continue; fi
  names="$names $(grep -oE '^func Test(Redaction|SSRF)[A-Za-z0-9_]*' "$f" | sed 's/^func //')"
done
if [ -z "${names// /}" ]; then
  echo "check-security-gates: no Test(Redaction|SSRF) function without build constraints: the gate is empty" >&2
  exit 1
fi

go -C "$root/backend" test -race -count=1 -v -run '^Test(Redaction|SSRF)' ./... 2>&1 | tee "$log"

bad=0
for n in $names; do
  if ! grep -qE "^--- PASS: ${n} \(" "$log"; then
    echo "check-security-gates: ${n} did not pass (missing, skipped or renamed)" >&2
    bad=1
  fi
done
if grep -qE '^[[:space:]]*--- SKIP: Test(Redaction|SSRF)' "$log"; then
  echo "check-security-gates: a Test(Redaction|SSRF) test was skipped:" >&2
  grep -E '^[[:space:]]*--- SKIP: Test(Redaction|SSRF)' "$log" >&2
  bad=1
fi
if [ "$bad" -ne 0 ]; then exit 1; fi
echo "check-security-gates: $(echo $names | wc -w | tr -d ' ') tests of the two families passed, none skipped"
