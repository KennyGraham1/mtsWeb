#!/usr/bin/env bash
# Convenience launcher for the MTS Solution Viewer.
# Builds the index if it is missing, then starts the dev server.
set -euo pipefail
cd "$(dirname "$0")"

HOST="${MTS_HOST:-0.0.0.0}"
PORT="${MTS_PORT:-8000}"
DB="${MTS_DB_PATH:-$PWD/data/mts.db}"

if [[ ! -f "$DB" ]]; then
  echo "No index at $DB — building it first (this can take a couple of minutes)…"
  python -m mtsweb.ingest
fi

echo "Serving MTS Viewer on http://$HOST:$PORT  (Ctrl-C to stop)"
exec uvicorn mtsweb.app:app --host "$HOST" --port "$PORT"
