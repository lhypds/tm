#!/bin/bash
# Start the web UI (and taskmgrd, see start.sh) when the OS starts: registers start.sh to run at
# login, as a LaunchAgent on macOS, a systemd user service on Linux, or an @reboot crontab line
# where there is no systemd. Install again after moving this folder or changing the node version.
#   ./start_with_os.sh             choose install or uninstall with the up and down arrow keys
#   ./start_with_os.sh --install   register, without asking
#   ./start_with_os.sh --remove    take it away again, without asking (uninstall.sh does this)
set -e

ROOT="$(cd "$(dirname "$0")" && pwd)"
LABEL="com.taskmgr.start"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
UNIT="taskmgr.service"
UNIT_FILE="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/$UNIT"
CRON_MARK="# taskmgr start_with_os"
LOG="$ROOT/logs/start_with_os.log"

# pm2 comes from `pnpm add -g pm2`; a shell opened before `pnpm setup` does not have its folder on PATH
if ! command -v pm2 >/dev/null 2>&1 && [ -x "${PNPM_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/pnpm}/pm2" ]; then
  export PATH="${PNPM_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/pnpm}:$PATH"
fi

# Text as XML character data (the paths written into the plist).
xml_escape() {
  printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'
}

has_systemd() {
  command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1
}

# The crontab without this folder's @reboot line.
crontab_without_ours() {
  crontab -l 2>/dev/null | awk -v a="$ROOT/start.sh" -v b="$CRON_MARK" '!(index($0, a) && index($0, b))'
}

has_cron_line() {
  command -v crontab >/dev/null 2>&1 && crontab -l 2>/dev/null | grep -F "$ROOT/start.sh" | grep -qF "$CRON_MARK"
}

# Is this folder's start.sh registered, on any of the three ways.
is_installed() {
  { [ -f "$PLIST" ] && grep -qF "$(xml_escape "$ROOT/start.sh")" "$PLIST"; } ||
    { [ -f "$UNIT_FILE" ] && grep -qF "$ROOT/start.sh" "$UNIT_FILE"; } ||
    has_cron_line
}

# Ask "install" or "uninstall": up / down (or k / j) move, enter chooses, q or esc cancels.
# Starts on the one that changes something. Sets ACTION.
choose_action() {
  local sel=0 key rest
  if is_installed; then
    sel=1
    echo "taskmgr starts with the OS now."
  else
    echo "taskmgr does not start with the OS now."
  fi
  echo "Up / down to move, enter to choose, q to cancel:"
  while :; do
    if [ "$sel" -eq 0 ]; then
      printf '\033[36m> Install: start taskmgr with the OS\033[0m\n  Uninstall: do not start taskmgr with the OS\n'
    else
      printf '  Install: start taskmgr with the OS\n\033[36m> Uninstall: do not start taskmgr with the OS\033[0m\n'
    fi
    IFS= read -rsn1 key || { ACTION=cancel; return; }
    case "$key" in
      $'\033')
        # An arrow key is esc [ A / B; esc alone has nothing after it.
        rest=""
        IFS= read -rsn2 -t 1 rest || true
        case "$rest" in
          '[A'|'OA') sel=0 ;;
          '[B'|'OB') sel=1 ;;
          '') ACTION=cancel; return ;;
        esac
        ;;
      k) sel=0 ;;
      j) sel=1 ;;
      q) ACTION=cancel; return ;;
      '')
        if [ "$sel" -eq 0 ]; then ACTION=install; else ACTION=remove; fi
        return
        ;;
    esac
    printf '\033[2A'
  done
}

# Take away whatever an earlier run registered, on any of the three ways, and only when it
# starts this folder's start.sh (another copy of taskmgr keeps its own).
remove() {
  local found=0

  if [ -f "$PLIST" ]; then
    if grep -qF "$(xml_escape "$ROOT/start.sh")" "$PLIST"; then
      launchctl bootout "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || true
      rm -f "$PLIST"
      echo "Removed $PLIST"
      found=1
    else
      echo "$PLIST starts another folder's taskmgr: left alone"
    fi
  fi

  if [ -f "$UNIT_FILE" ]; then
    if grep -qF "$ROOT/start.sh" "$UNIT_FILE"; then
      if has_systemd; then
        systemctl --user disable "$UNIT" >/dev/null 2>&1 || true
      fi
      rm -f "$UNIT_FILE"
      if has_systemd; then
        systemctl --user daemon-reload >/dev/null 2>&1 || true
      fi
      echo "Removed $UNIT_FILE"
      found=1
    else
      echo "$UNIT_FILE starts another folder's taskmgr: left alone"
    fi
  fi

  if has_cron_line; then
    crontab_without_ours | crontab -
    echo "Removed the @reboot line from the crontab"
    found=1
  fi

  [ "$found" -eq 1 ] || echo "taskmgr was not set to start with the OS"
}

install_macos() {
  mkdir -p "$(dirname "$PLIST")" "$ROOT/logs"
  # launchd starts jobs with a bare PATH: give start.sh the one of this shell, where node and pm2 are.
  # AbandonProcessGroup: start.sh exits once pm2 runs, and launchd must not kill pm2 with it.
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$(xml_escape "$ROOT/start.sh")</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$(xml_escape "$ROOT")</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>$(xml_escape "$PATH")</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>AbandonProcessGroup</key>
  <true/>
  <key>StandardOutPath</key>
  <string>$(xml_escape "$LOG")</string>
  <key>StandardErrorPath</key>
  <string>$(xml_escape "$LOG")</string>
</dict>
</plist>
EOF
  plutil -lint "$PLIST" >/dev/null
  echo "Wrote $PLIST"
  echo "taskmgr starts at your next login (nothing was started now: ./start.sh does that)."
  echo "  its output goes to $LOG"
}

install_systemd() {
  mkdir -p "$(dirname "$UNIT_FILE")"
  # oneshot + RemainAfterExit: start.sh exits once pm2 runs, and systemd must not kill pm2 with it.
  cat > "$UNIT_FILE" <<EOF
[Unit]
Description=taskmgr web UI and sync daemon (start.sh)
After=network.target

[Service]
Type=oneshot
RemainAfterExit=yes
KillMode=process
WorkingDirectory=$ROOT
Environment="PATH=$PATH"
ExecStart="$ROOT/start.sh"

[Install]
WantedBy=default.target
EOF
  systemctl --user daemon-reload
  systemctl --user enable "$UNIT" >/dev/null
  echo "Wrote $UNIT_FILE and enabled it"
  echo "taskmgr starts at your next login (nothing was started now: ./start.sh does that)."
  echo "  to start it at boot, before anyone logs in:  sudo loginctl enable-linger $(id -un)"
  echo "  its output:  journalctl --user -u $UNIT"
}

install_cron() {
  if ! command -v crontab >/dev/null 2>&1; then
    echo "Neither systemd (user services) nor crontab is available: cannot start with the OS here." >&2
    exit 1
  fi
  mkdir -p "$ROOT/logs"
  {
    crontab_without_ours
    echo "@reboot PATH=\"$PATH\" \"$ROOT/start.sh\" >> \"$LOG\" 2>&1 $CRON_MARK"
  } | crontab -
  echo "Added an @reboot line to the crontab (crontab -l shows it)"
  echo "taskmgr starts at the next boot (nothing was started now: ./start.sh does that)."
  echo "  its output goes to $LOG"
}

case "${1:-}" in
  --install|-i) ACTION=install ;;
  --remove|-r) ACTION=remove ;;
  '')
    if [ ! -t 0 ] || [ ! -t 1 ]; then
      echo "Not a terminal, cannot ask. Usage: $0 [--install | --remove]" >&2
      exit 1
    fi
    choose_action
    ;;
  *)
    echo "Usage: $0 [--install | --remove]" >&2
    exit 1
    ;;
esac

case "$ACTION" in
  cancel)
    echo "Cancelled, nothing changed."
    exit 0
    ;;
  remove)
    remove
    exit 0
    ;;
esac

cd "$ROOT"
if [ ! -d node_modules ] || [ ! -f dist/index.html ]; then
  echo "taskmgr is not set up yet — run ./setup.sh first" >&2
  exit 1
fi
if ! command -v node >/dev/null 2>&1 || ! command -v pm2 >/dev/null 2>&1; then
  echo "node and pm2 must be on PATH (it is saved for the start at login) — run ./setup.sh first" >&2
  exit 1
fi

case "$(uname -s)" in
  Darwin) install_macos ;;
  Linux)
    if has_systemd; then install_systemd; else install_cron; fi
    ;;
  *)
    echo "Unsupported OS: $(uname -s). On Windows run start_with_windows_os.bat." >&2
    exit 1
    ;;
esac
