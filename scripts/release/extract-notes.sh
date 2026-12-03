#!/bin/sh
# Prints the release notes of one version: the body of its section of CHANGELOG.md, without the heading line.
#
#   scripts/release/extract-notes.sh <version> [changelog]     e.g. scripts/release/extract-notes.sh 1.19.0
#
# The section is the one headed `## [<version>] - YYYY-MM-DD` (Keep a Changelog) and ends at the next `## ` heading (headings
# inside a fenced code block do not count). Exit status: 0 notes printed; 2 bad arguments or a heading without a release date;
# 3 no section for that version; 4 the section is empty. It is the first step of .github/workflows/release.yml, so a tag without
# a dated changelog section never gets as far as building anything. POSIX sh and awk: it runs on a laptop as well as on the runner.
set -eu

version=${1:?usage: extract-notes.sh <version> [changelog]}
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
changelog=${2:-$here/../../CHANGELOG.md}

case "$version" in
  *[!0-9A-Za-z.+-]* | '' | .* | *.)
    echo "extract-notes: \"$version\" is not a version (MAJOR.MINOR.PATCH, optionally with a pre-release suffix)" >&2
    exit 2
    ;;
esac
[ -r "$changelog" ] || { echo "extract-notes: cannot read $changelog" >&2; exit 2; }

notes=$(awk -v v="$version" '
  BEGIN { prefix = "## [" v "] - "; state = 0; fence = 0; n = 0; status = 0 }
  {
    sub(/\r$/, "")
    if (state == 0) {
      if (index($0, prefix) == 1) {
        date = substr($0, length(prefix) + 1)
        if (date !~ /^[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]$/) {
          print "extract-notes: the heading of " v " has no release date: " $0 > "/dev/stderr"
          status = 2
          exit
        }
        state = 1
      }
      next
    }
    if ($0 ~ /^```/) fence = !fence
    if (!fence && $0 ~ /^## /) exit
    lines[++n] = $0
  }
  END {
    if (status != 0) exit status
    if (state == 0) exit 3
    first = 1
    while (first <= n && lines[first] ~ /^[ \t]*$/) first++
    last = n
    while (last >= first && lines[last] ~ /^[ \t]*$/) last--
    for (i = first; i <= last; i++) print lines[i]
  }
' "$changelog") || {
  status=$?
  if [ "$status" -eq 3 ]; then
    echo "extract-notes: $changelog has no section \"## [$version] - YYYY-MM-DD\"" >&2
  fi
  exit "$status"
}

if [ -z "$notes" ]; then
  echo "extract-notes: the section of $version in $changelog is empty" >&2
  exit 4
fi
printf '%s\n' "$notes"
