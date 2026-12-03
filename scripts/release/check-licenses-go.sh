#!/usr/bin/env bash
# Permissive licenses only, Go build graph (RK-10). No third-party tool.
#
#   scripts/release/check-licenses-go.sh        from anywhere; needs Go and network access to the module proxy (go mod download)
#
# Every non-main module of the build graph is checked on ALL its license files (LICENSE*, LICENCE*, COPYING*, UNLICENSE*): each
# must be recognised as MIT, Apache-2.0, BSD, ISC or Unlicense and none may contain a denied marker (Commons Clause, BSL, GNU/GPL/
# LGPL/AGPL, MPL, SSPL, "Good, not Evil", Elastic, EPL, CDDL). A module that fails needs a reviewed entry, with a reason, in
# scripts/release/license-exceptions.txt. Exit status 0 when every module passes or is an excepted one, 1 otherwise.
set -euo pipefail

here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
root=$(CDPATH='' cd -- "$here/../.." && pwd)
exceptions="$here/license-exceptions.txt"

denied=('Commons Clause' 'Business Source License' 'GNU' 'Mozilla Public License' 'Server Side Public License' 'Good, not Evil' 'Elastic License' 'Eclipse Public License' 'Common Development and Distribution License')

classify() { # classify <license file> -> id | DENIED(<marker>) | UNKNOWN; the text is whitespace-normalised (licenses wrap lines)
  local text m
  text="$(tr -s ' \t\r\n' ' ' < "$1")"
  for m in "${denied[@]}"; do
    if grep -qiw -- "$m" <<< "$text"; then echo "DENIED($m)"; return; fi
  done
  if grep -qE 'Apache License,? Version 2\.0' <<< "$text"; then echo Apache-2.0
  elif grep -q 'Permission is hereby granted, free of charge' <<< "$text"; then echo MIT
  elif grep -q 'Redistribution and use in source and binary forms' <<< "$text"; then echo BSD
  elif grep -qE 'Permission to use, copy, modify, (and/or |and )?distribute this software for any purpose with or without fee' <<< "$text"; then echo ISC
  elif grep -q 'free and unencumbered software released into the public domain' <<< "$text"; then echo Unlicense
  else echo UNKNOWN; fi
}

excepted() { # excepted <module@version>: a reviewed exception with license and reason (3+ fields); the version is matched exactly
  awk -v m="$1" '$1 == m && NF >= 3 { found = 1 } END { exit !found }' "$exceptions"
}

go -C "$root/backend" mod download
mods="$(mktemp)"
trap 'rm -f "$mods"' EXIT
go -C "$root/backend" list -deps -f '{{if .Module}}{{if not .Module.Main}}{{.Module.Path}}@{{.Module.Version}} {{.Module.Dir}}{{end}}{{end}}' ./... | sort -u > "$mods"

bad=0
count=0
while read -r mod dir; do
  [ -z "$mod" ] && continue
  count=$((count + 1))
  files="$(find "$dir" -maxdepth 1 -type f \( -iname 'LICENSE*' -o -iname 'LICENCE*' -o -iname 'COPYING*' -o -iname 'UNLICENSE*' \) | sort)"
  verdict=OK
  detail=""
  if [ -z "$files" ]; then
    verdict=FAIL
    detail="no license file"
  else
    while IFS= read -r file; do
      id="$(classify "$file")"
      detail="${detail} $(basename "$file")=${id}"
      case "$id" in UNKNOWN | DENIED*) verdict=FAIL ;; esac
    done <<< "$files"
  fi
  if [ "$verdict" = FAIL ] && excepted "$mod"; then verdict=EXCEPTION; fi
  echo "${verdict}  ${mod} [${detail# }]"
  if [ "$verdict" = FAIL ]; then bad=1; fi
done < "$mods"

if [ "$count" -eq 0 ]; then
  echo "check-licenses-go: the build graph lists no third-party module: the listing is broken" >&2
  exit 1
fi
if [ "$bad" -ne 0 ]; then
  echo "check-licenses-go: a dependency has no acceptable license on every license file: review it (RK-10) and record it in scripts/release/license-exceptions.txt" >&2
  exit 1
fi
echo "check-licenses-go: $count modules, all permissive or excepted"
