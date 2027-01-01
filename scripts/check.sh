#!/usr/bin/env bash
# Builds the server and runs every test that needs nothing but this repository.
#
#   scripts/check.sh           what the pre-push hook runs
#   scripts/check.sh --asan    the same traffic against a build that reports memory errors
#   scripts/check.sh --tsan    the same for threads that use memory at the same time
set -uo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.blood/bin:$PATH"
packages="cli engine gql login rpc schema script server tape"
logs="$(mktemp -d)"
trap 'kill $(jobs -p) 2>/dev/null; rm -rf "$logs"' EXIT
failed=0

begin() { local name="$1"; shift; ( "$@" >"$logs/$name" 2>&1 ) & pids+=("$!"); names+=("$name"); }
finish() {
  for i in "${!pids[@]}"; do
    if wait "${pids[$i]}"; then echo "ok    ${names[$i]}  ($SECONDS s)"; else echo "FAIL  ${names[$i]}"; tail -n 40 "$logs/${names[$i]}" | cut -c1-400; failed=1; fi
  done
  pids=(); names=()
}
pids=(); names=()

# `blood test` also refuses the command line tool inside BloodJS, which gets no permissions, and then
# ends with an error. So the last line counts: nothing failed, and nothing of ours was refused.
unit() {
  blood test $packages >"$logs/unit.all" 2>&1
  grep -v '^refused bloodjs\.' "$logs/unit.all"
  grep -q 'failed=0 ' <(tail -n 1 "$logs/unit.all") && ! grep '^refused ' "$logs/unit.all" | grep -qv '^refused bloodjs\.'
}

mode="${1:---release}"
server="$PWD/blood-tailcall"
if [ "$mode" != "--release" ]; then server="$logs/server"; fi

if [ "$mode" = "--release" ]; then ( unit >"$logs/unit" 2>&1 ) & unit_pid=$!; fi
if ! blood build cli.main "$mode" -o "$server" >"$logs/build" 2>&1; then echo "FAIL  build"; tail -n 40 "$logs/build" | cut -c1-400; exit 1; fi
echo "ok    build  ($SECONDS s)"

# Reports go to files, because the tests do not read what the server writes there.
export ASAN_OPTIONS="log_path=$logs/report" TSAN_OPTIONS="log_path=$logs/report"
if [ "$mode" != "--release" ]; then export SLOW=5; fi

begin leak python3 tests/leak.py "$server"
begin hostile python3 tests/hostile.py "$server"
begin secure bun tests/secure.ts "$server"
begin tracing bun tests/tracing.ts "$server"
finish
# This one keeps every core busy, so it runs without the others.
begin sharing bun tests/sharing.ts "$server"
if [ "$mode" = "--release" ]; then pids+=("$unit_pid"); names+=("unit"); fi
finish
for report in "$logs"/report.*; do
  if [ -e "$report" ]; then echo "FAIL  memory or threads"; head -n 60 "$report" | cut -c1-300; failed=1; fi
done
exit $failed
