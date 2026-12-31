#!/usr/bin/env bash
# WARP_ROTATE_CMD entry point: rotate the single worker named by WIREPROXY_CONFIG.
# All logic lives in rotate-worker.ts; open-proxy runs this with the env it sets
# (WIREPROXY_CONFIG, WARP_WORKER_ID, WARP_PROXY_URL).
set -euo pipefail
HERE="$(cd -P "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
exec bun "$HERE/rotate-worker.ts" "$@"
