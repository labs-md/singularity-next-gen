#!/usr/bin/env bash
set -euo pipefail
if [[ ${1:-} != --check ]]; then exec timeout 600 bash "$0" --check; fi
cd "$(dirname "$0")/.."
umask 077
scratch=$(mktemp -d)
pid=
stop() {
  if [[ -n $pid ]]; then
    kill -TERM "$pid"
    wait "$pid"
    pid=
  fi
}
cleanup() {
  if [[ -n $pid ]]; then kill -TERM "$pid" 2>/dev/null || true; wait "$pid" || true; fi
  rm -rf "$scratch"
}
trap cleanup EXIT
trap 'exit 1' INT TERM
export SNG_INSTALL="$scratch/app" SNG_SPACE="$scratch/data/space.db" SNG_PORT=0
export SNG_DATA_DIR="$scratch/data" SNG_BIND=127.0.0.1
export SNG_ACTOR='{"kind":"person","id":"owner"}'
unset SNG_PRINCIPAL
service="$SNG_INSTALL/service.js"
start() {
  bun "$service" serve > "$scratch/service.log" &
  pid=$!
  for ((i=0; i<500; i++)); do
    if grep -q '^Listening on ' "$scratch/service.log"; then return; fi
    kill -0 "$pid"
    sleep 0.02
  done
  echo "Service did not start" >&2
  return 1
}
(cd deploy && bun install --frozen-lockfile && bun run typecheck && bun alchemy.run.ts)
unset SNG_PORT SNG_BIND SNG_DATA_DIR
set -a
source "$SNG_INSTALL/service.env"
set +a
[[ -d $SNG_DATA_DIR && $SNG_PORT == 0 && $SNG_BIND == 127.0.0.1 ]]
[[ -s $SNG_INSTALL/singularity.service ]]
bun "$service" init "$scratch/data"
start
bun "$service" bootstrap "$scratch/data" owner
bun packages/interface/cli.ts --json credential.issue '{"id":"issue","intent":null,"expects":{},"input":{"id":"session","identity":"owner"}}' > "$scratch/session"
bun scripts/deploy-proof.ts "$scratch" backup
stop
rm "$SNG_SPACE"
bun "$service" restore "$scratch/data" "$scratch/copy"
start
bun scripts/deploy-proof.ts "$scratch" restored
stop
echo "deploy-check: authenticated reads, subscription, live backup, restore and verifyLog passed"
