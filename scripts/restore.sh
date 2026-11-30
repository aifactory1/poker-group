#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo "Usage: $0 <backup-file>" >&2
  exit 1
}

[[ $# -eq 1 ]] || usage

BACKUP="$1"
if command -v readlink >/dev/null 2>&1; then
  BACKUP="$(readlink -f "$BACKUP" 2>/dev/null || python3 -c 'import os,sys; print(os.path.abspath(sys.argv[1]))' "$BACKUP")"
fi
if [[ ! -f "$BACKUP" ]]; then
  echo "Backup not found: $BACKUP" >&2
  exit 1
fi

header="$(head -c 15 "$BACKUP" 2>/dev/null || true)"
if [[ "$header" != "SQLite format 3" ]]; then
  echo "That file does not look like a SQLite backup." >&2
  exit 1
fi

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DB="$ROOT/data/poker-group.db"
if [[ -f "$ROOT/.env" ]]; then
  val="$(grep -E '^SQLITE_PATH=' "$ROOT/.env" | tail -n 1 | cut -d= -f2- | tr -d '\"' | tr -d "'" || true)"
  if [[ -n "${val:-}" ]]; then
    case "$val" in
      /*) DB="$val" ;;
      *) DB="$ROOT/$val" ;;
    esac
  fi
fi

SERVICE="${SERVICE:-poker-group}"
STAMP="$(TZ=America/Phoenix date +%Y-%m-%d-%H%M%S)"
ASIDE="$(dirname "$DB")/poker-group.db.before-restore-$STAMP"

echo "Stopping $SERVICE..."
sudo systemctl stop "$SERVICE"
if [[ -f "$DB" ]]; then
  cp -p "$DB" "$ASIDE"
  echo "Current database saved as $ASIDE"
fi
mkdir -p "$(dirname "$DB")"
cp -p "$BACKUP" "$DB"
echo "Restored $BACKUP to $DB"
echo "Starting $SERVICE..."
sudo systemctl start "$SERVICE"
echo "Restore complete."
