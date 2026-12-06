#!/usr/bin/env bash
# Undo what start_with_os.sh, start.sh and install.sh put outside this folder: the start at login,
# the pm2 apps (web UI and taskmgrd) and the global commands (taskmgr, tm). Nothing in this folder
# is touched: .env, taskmgr.json, data/, logs/ and the tasks stay.
cd "$(dirname "$0")"
ROOT="$PWD"

# pm2 comes from `pnpm add -g pm2`; a shell opened before `pnpm setup` does not have its folder on PATH
if ! command -v pm2 >/dev/null 2>&1 && [ -x "${PNPM_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/pnpm}/pm2" ]; then
  export PATH="${PNPM_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/pnpm}:$PATH"
fi

# Mirror install.sh: unlink from the same bin dir that was linked into.
pnpm_bin_dir_args() {
  local dir
  dir="$(pnpm config get global-bin-dir 2>/dev/null || true)"
  if [ -z "$dir" ] || [ "$dir" = "undefined" ]; then
    dir="${PNPM_HOME:-}"
  fi
  [ -n "$dir" ] || return 0
  case ":$PATH:" in
    *":$dir:"*) ;;
    *":$dir/bin:"*) echo "--config.global-bin-dir=$dir/bin" ;;
  esac
}

echo "Uninstalling taskmgr..."
failed=0

# 1. The start at login (start_with_os.sh)
"$ROOT/start_with_os.sh" --remove || failed=1

# 2. The pm2 apps (start.sh): stopped and dropped from pm2's list, only when they run this folder.
if command -v pm2 >/dev/null 2>&1; then
  PM2_NAME=$(grep '^PM2_NAME=' "$ROOT/.env" 2>/dev/null | cut -d= -f2)
  PM2_NAME="${PM2_NAME:-taskmgr}"
  for name in "$PM2_NAME" taskmgrd; do
    if ! pm2 describe "$name" >/dev/null 2>&1; then
      echo "$name was not running under pm2"
    elif pm2 jlist 2>/dev/null | NAME="$name" ROOT="$ROOT" node -e '
        let s = "";
        process.stdin.on("data", (d) => (s += d)).on("end", () => {
          const apps = JSON.parse(s.slice(s.indexOf("[")));
          const ours = apps.some((a) => a.name === process.env.NAME && a.pm2_env.pm_cwd === process.env.ROOT);
          process.exit(ours ? 0 : 1);
        });' 2>/dev/null; then
      pm2 delete "$name" >/dev/null && echo "Removed $name from pm2" || failed=1
    else
      echo "pm2's $name runs from another folder: left alone"
    fi
  done
else
  echo "pm2 not found: no web UI or taskmgrd to remove"
fi

# 3. The global commands (install.sh)
if command -v pnpm >/dev/null 2>&1; then
  # Same as install.sh: a shell without PNPM_HOME still finds pnpm's default global bin dir.
  if [ -z "$PNPM_HOME" ] && [ -z "$(pnpm config get global-bin-dir 2>/dev/null | grep -v '^undefined$')" ]; then
    export PNPM_HOME="${XDG_DATA_HOME:-$HOME/.local/share}/pnpm"
    export PATH="$PNPM_HOME:$PATH"
  fi
  pnpm unlink $(pnpm_bin_dir_args) && echo "Removed the commands taskmgr, tm" || failed=1
else
  echo "pnpm not found: no global commands to remove"
fi

if [ "$failed" -ne 0 ]; then
  echo "Done, with errors above." >&2
  exit 1
fi
echo "Done."
echo "Left as they are: this folder (.env, taskmgr.json, data/, logs/, your tasks), pm2 and pnpm,"
echo "and tasks/ in the global gitignore (globally_ignore_tasks.sh). Delete the folder to finish."
