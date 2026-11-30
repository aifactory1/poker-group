#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEST="${1:-${BACKUP_DIR:-$HOME/poker-group-backups}}"
mkdir -p "$DEST"
cd "$ROOT"
exec /usr/bin/env node "$ROOT/scripts/backup.js" "$DEST"
