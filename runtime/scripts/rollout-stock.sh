#!/usr/bin/env bash
set -euo pipefail

# Run in the candidate's dev shell with the pre-floor beep-boop and runtime/dist under one directory.
# bash runtime/scripts/rollout-stock.sh /path/to/stock
root=$(cd "$(dirname "$0")/../.." && pwd)
if [[ ${1-} == --json ]]; then
  if [[ ! -f $HOME/stock ]]; then exec "$root/target/debug/beep-boop" "$@"; fi
  stock=$(<"$HOME/stock")
  args=("$@")
  for ((i=0; i<$#; i++)); do
    if [[ ${args[i]} == --runtime ]]; then args[i+1]="$stock/coordinator-runtime.js"; fi
    if [[ ${args[i]} == backup && ${args[i+1]} == restore ]]; then
      exec "$stock/beep-boop" --runtime "$stock/coordinator-runtime.js" "${args[@]:i}"
    fi
  done
  exec "$stock/beep-boop" "${args[@]}"
fi

source_dir=$(cd "${1:?provide a stock build directory}" && pwd)
cd "$root/runtime"
export AGENT_TEST_BINARY="$PWD/scripts/rollout-stock.sh" LC_ALL=C PATH="$PWD/node_modules/.bin:$PATH"
AGENT_ROLLOUT_STOCK=$(mktemp -d)
export AGENT_ROLLOUT_STOCK
trap 'rm -rf "$AGENT_ROLLOUT_STOCK"' EXIT
ln -s "$source_dir/beep-boop" "$AGENT_ROLLOUT_STOCK/"
ln -s "$source_dir/runtime/dist/test/fixtures/coordinator-runtime.js" "$AGENT_ROLLOUT_STOCK/"
ln -s "$source_dir/runtime/dist/src/"{failover,backup-database.js} "$AGENT_ROLLOUT_STOCK/"
timeout -k 10 300 node --test dist/test/failover-rollout-e2e.test.js
