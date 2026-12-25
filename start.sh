#!/usr/bin/env bash
# FlowC 一键启动：构建后端（如尚未编译）和前端（如尚未构建），然后由 C 后端同时托管网页与 API。
set -euo pipefail
cd "$(dirname "$0")"
PORT="${1:-8080}"
if [ ! -x ./flowc ]; then
  echo "[FlowC] building backend ..."
  make flowc
fi
if [ ! -f frontend/dist/index.html ]; then
  echo "[FlowC] building frontend ..."
  (cd frontend && npm install && npm run build)
fi
echo "[FlowC] open http://127.0.0.1:${PORT} in your browser"
exec ./flowc "${PORT}"
