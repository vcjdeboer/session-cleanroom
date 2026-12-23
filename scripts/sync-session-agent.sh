#!/usr/bin/env bash
# Copy session-agent's transcript parser, unchanged, so a cleanroom step record means exactly what a
# session-agent step record means. Usage: scripts/sync-session-agent.sh <session-agent checkout> [commit]
set -euo pipefail
SRC="${1:?session-agent checkout}" REV="${2:-HEAD}"
DEST="$(cd "$(dirname "$0")/.." && pwd)/extensions/models/_lib/session_agent"
for f in transcript step subagents web hash schemas env anonymise; do
  git -C "$SRC" show "$REV:extensions/models/_lib/$f.ts" >"$DEST/$f.ts"
done
git -C "$SRC" rev-parse "$REV" >"$DEST/SOURCE_COMMIT"
