#!/usr/bin/env bash
set -e
cd "$(dirname "$0")"

if [ ! -f .env ]; then
  cp .env.example .env
  echo "Copied .env.example to .env"
fi

if [ ! -f taskmgr.json ]; then
  echo '{}' > taskmgr.json
  echo "Created an empty taskmgr.json"
fi

if [ ! -f data/users.json ]; then
  cp data/users.example.json data/users.json
  echo "Copied data/users.example.json to data/users.json"
fi

# A pnpm shim can be on PATH without a working pnpm behind it (corepack/nvm after switching Node.js
# versions), so check that it really runs instead of only looking for the command.
pnpm_ok() { pnpm --version 2>/dev/null | grep -q '^[0-9]'; }

if ! pnpm_ok; then
  echo "Installing pnpm..."
  if ! command -v npm >/dev/null 2>&1; then
    echo "Node.js/npm is required to install pnpm: https://nodejs.org/" >&2
    exit 1
  fi
  export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
  if command -v corepack >/dev/null 2>&1; then
    corepack enable pnpm 2>/dev/null || true
    corepack prepare pnpm@stable --activate || true
  fi
  pnpm_ok || npm install -g pnpm || true
  if ! pnpm_ok; then
    echo "Could not install pnpm automatically. Install it manually: https://pnpm.io/installation" >&2
    exit 1
  fi
fi

echo "Installing dependencies..."
case "$PWD" in
  # Windows drives mounted in WSL reject pnpm's default rename-based import (EACCES)
  /mnt/[a-z]/*) pnpm install --package-import-method=copy --child-concurrency=1 ;;
  *) pnpm install ;;
esac

if ! command -v pm2 >/dev/null 2>&1; then
  echo "Installing pm2..."
  if [ -z "$PNPM_HOME" ]; then
    # pnpm needs a global bin dir on PATH; "pnpm setup" creates it and updates the shell profile
    pnpm setup
    export PNPM_HOME="${XDG_DATA_HOME:-$HOME/.local/share}/pnpm"
    export PATH="$PNPM_HOME:$PATH"
  fi
  pnpm add -g pm2
fi

echo "Building the web UI..."
pnpm run build

echo "Done. Edit taskmgr.json (works, repositories and their task folders), data/users.json (web UI login accounts) and .env (PORT), then run ./start.sh for the web UI or ./install.sh to install taskmgr as a global command."
