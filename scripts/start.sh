#!/usr/bin/env bash
# SubFlow startup script — handles LD_PRELOAD for NeMo/Parakeet compatibility.
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VENV="${PROJECT_DIR}/venv"

# NeMo needs a newer libstdc++ than system default
LIBSTDCXX="$(find /home/frank/miniforge3/pkgs -name 'libstdc++.so.6' -path '*/libstdcxx-1*/lib/*' | sort -V | tail -1)"
if [ -n "$LIBSTDCXX" ]; then
    export LD_PRELOAD="$LIBSTDCXX"
fi

cd "$PROJECT_DIR"
exec "${VENV}/bin/uvicorn" server.main:app --host 0.0.0.0 --port 8000
