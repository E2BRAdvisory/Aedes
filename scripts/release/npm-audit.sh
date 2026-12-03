#!/usr/bin/env bash
# Audit of the frontend dependencies, with the reviewed exceptions of scripts/release/audit-exceptions.txt.
#
#   scripts/release/npm-audit.sh        needs Node 24 with Corepack (Yarn 4) and `yarn install` already done in frontend/
#
# Two passes, both --recursive (the transitive closure is what ships; without it Yarn audits the direct dependencies only):
#   1. production dependencies (what reaches the browser): moderate and above;
#   2. every dependency, build tooling included: high and above (tooling never ships, so moderate advisories there are reported by
#      the first command but do not block).
# `--no-deprecations`: "deprecated" notices are not vulnerabilities. A false positive is recorded in audit-exceptions.txt (advisory
# id, package, expiry date, reason) and passed as `--ignore <id>`: the audit itself is never disabled, an entry stops working on its
# expiry date so that it gets reviewed, and the expiry may be at most 180 days away (a real calendar date: 2099-12-31 and 2027-99-99
# are both refused). A malformed, expired or reasonless entry fails the script before the audit runs.
set -euo pipefail

here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
root=$(CDPATH='' cd -- "$here/../.." && pwd)
exceptions="$here/audit-exceptions.txt"

ignore=()
today="$(date -u +%F)"
# GNU date on Linux; the BSD forms are for a macOS laptop
horizon="$(date -u -d '+180 days' +%F 2>/dev/null || date -u -v+180d +%F)"
valid_date() { [ "$(date -u -d "$1" +%F 2>/dev/null || date -u -j -f %Y-%m-%d "$1" +%F 2>/dev/null)" = "$1" ]; }

bad=0
lineno=0
while IFS= read -r line || [ -n "$line" ]; do
  lineno=$((lineno + 1))
  if [[ "$line" =~ ^[[:space:]]*(#|$) ]]; then continue; fi
  body="${line%%#*}"
  reason="${line#*#}"
  where="audit-exceptions.txt:${lineno}"
  if [ "$body" = "$line" ] || [ -z "${reason//[[:space:]]/}" ]; then
    echo "npm-audit: $where: entry without the mandatory comment (# reason, owner, date)" >&2; bad=1; continue
  fi
  read -r id pkg expiry extra <<< "$body"
  if ! [[ "$id" =~ ^[0-9]+$ ]] || [ -z "${pkg:-}" ] || ! [[ "${expiry:-}" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || [ -n "${extra:-}" ]; then
    echo "npm-audit: $where: expected <advisory id> <package> <expiry YYYY-MM-DD>  # reason, owner, date" >&2; bad=1; continue
  fi
  if ! valid_date "$expiry"; then
    echo "npm-audit: $where: $expiry is not a calendar date (YYYY-MM-DD)" >&2; bad=1; continue
  fi
  if [[ "$expiry" > "$horizon" ]]; then
    echo "npm-audit: $where: expiry $expiry is more than 180 days away (latest $horizon): an exception is reviewed at least twice a year" >&2; bad=1; continue
  fi
  if [[ "$expiry" < "$today" ]]; then
    echo "npm-audit: $where: exception for $pkg (advisory $id) expired on $expiry: review it, then renew or remove it" >&2; bad=1; continue
  fi
  echo "npm-audit: advisory $id ($pkg) ignored until $expiry"
  ignore+=(--ignore "$id")
done < "$exceptions"
if [ "$bad" -ne 0 ]; then exit 1; fi

# Corepack picks the Yarn version from the package.json found upwards from the CURRENT DIRECTORY (it ignores `yarn --cwd`).
cd "$root/frontend"
yarn npm audit --recursive --environment production --severity moderate --no-deprecations ${ignore[@]+"${ignore[@]}"}
yarn npm audit --recursive --environment all --severity high --no-deprecations ${ignore[@]+"${ignore[@]}"}
