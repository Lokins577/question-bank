#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
ROOT_DIR="$(cd -- "$SCRIPT_DIR/../.." && pwd -P)"
cd -- "$ROOT_DIR"

export BQ_BIND="${BQ_BIND:-127.0.0.1}"
export BQ_PORT="${BQ_PORT:-8787}"
export BQ_DATA_DIR="${BQ_DATA_DIR:-$ROOT_DIR/server/data}"
export BQ_CORS_ORIGIN=""
export BQ_CORS_ORIGINS=""
export BQ_REQUIRE_WORKER_KEY=1
export PYTHONDONTWRITEBYTECODE=1

: "${BQ_WORKER_KEY:?请设置 BQ_WORKER_KEY}"

exec python3 "$SCRIPT_DIR/serve.py"
