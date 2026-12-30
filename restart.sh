#!/bin/bash
set -e

ROOT="$(cd "$(dirname "$0")" && pwd)"

echo "Restarting..."

# A restart asked from the server runs under the pm2 daemon. One that outlived a logout on macOS
# hands down XPC_FLAGS=0x2, with which name lookups fail (ENOTFOUND: no git pull) and file watching
# too (EMFILE): not kept here, so neither the pull below nor the new pm2 daemon gets it.
unset XPC_FLAGS

cd "$ROOT"
echo "Pulling latest code..."
git pull --ff-only

# Installs dependencies and rebuilds the web UI
"$ROOT/setup.sh"

"$ROOT/stop.sh"

# The pm2 daemon itself is restarted too (`pm2 update`: it saves its apps, stops, starts again and
# brings them back, the other projects' as well): an old one gives its environment to every app it
# starts (see XPC_FLAGS above), whatever is done to the apps alone.
if ! command -v pm2 >/dev/null 2>&1 && [ -x "${PNPM_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/pnpm}/pm2" ]; then
  export PATH="${PNPM_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/pnpm}:$PATH"
fi
echo "Restarting the pm2 daemon..."
pm2 update || echo "pm2 update failed; going on with the daemon as it is" >&2

"$ROOT/start.sh"   # the sync daemon too, when SYNC_SERVER is set in .env
