#!/usr/bin/env bash
# Runs every test: the pure arithmetic under bun, each plugin's engine-harness tests under
# `claude plugin test` (they run in Claude Code's own plugin host).
set -euo pipefail
cd "$(dirname "$0")"
bun test fold/tests/*.spec.ts
for p in fold fold-trigger fold-band; do
  ls "$p"/tests/*.test.ts* >/dev/null 2>&1 && claude plugin test "$p"
done
