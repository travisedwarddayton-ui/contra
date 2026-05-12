#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# launch-browser-cdp.sh — start the user's local Chromium-based browser
# with the CDP debug port open so Contra can attach to it for agentic-login
# flows.
#
# Why
# ---
# Contra's default agentic-login spawns a fresh Chromium inside the
# Browserless container, which has no Google session — so every Holded /
# Toast "Sign in with Google" makes the user re-enter their credentials.
# With BROWSER_SOURCE=local-cdp, Contra instead attaches to *this*
# browser (your real profile, your real Google session), making provider
# SSO one-click.
#
# Supported browsers (any Chromium-based browser implements CDP):
#   - Brave (default — Travis's daily driver)
#   - Google Chrome
#   - Microsoft Edge
#   - Arc
#   - Chromium itself
# Override with BROWSER_BIN + CDP_PROFILE_DIR env vars if your install
# lives somewhere non-standard.
#
# Safari / Firefox are NOT supported — they expose different debugging
# protocols (WebKit Remote Inspector / Mozilla RDP), not CDP.
# ---------------------------------------------------------------------------

set -euo pipefail

PORT="${CDP_PORT:-9222}"

# Default: Brave. Override via env to use a different Chromium-based browser.
DEFAULT_BIN="/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"
DEFAULT_PROFILE="$HOME/Library/Application Support/BraveSoftware/Brave-Browser"
BROWSER_BIN="${BROWSER_BIN:-$DEFAULT_BIN}"
PROFILE_DIR="${CDP_PROFILE_DIR:-$DEFAULT_PROFILE}"
BROWSER_NAME="$(basename "$BROWSER_BIN")"

if [[ ! -x "$BROWSER_BIN" ]]; then
  echo "✖ Browser binary not found at: $BROWSER_BIN" >&2
  echo "  Set BROWSER_BIN to your browser's executable, e.g.:" >&2
  echo "    BROWSER_BIN=\"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome\" $0" >&2
  echo "    BROWSER_BIN=\"/Applications/Arc.app/Contents/MacOS/Arc\" $0" >&2
  exit 1
fi

if pgrep -f "$BROWSER_BIN" >/dev/null 2>&1; then
  if ! curl -sf "http://127.0.0.1:${PORT}/json/version" >/dev/null 2>&1; then
    echo "✖ ${BROWSER_NAME} is already running WITHOUT the debug port." >&2
    echo "  Chromium browsers only honour --remote-debugging-port at launch," >&2
    echo "  so we need to quit and relaunch:" >&2
    echo >&2
    echo "    osascript -e 'tell application \"${BROWSER_NAME}\" to quit'" >&2
    echo "    $0" >&2
    echo >&2
    echo "  Or use a dedicated profile so your main browser can stay open:" >&2
    echo "    CDP_PROFILE_DIR=\"\$HOME/.contra-browser\" $0" >&2
    exit 2
  fi
  echo "✓ ${BROWSER_NAME} is already running with debug port ${PORT}."
  exit 0
fi

echo "Launching ${BROWSER_NAME} with CDP debug port ${PORT}…"
echo "  profile: $PROFILE_DIR"
"$BROWSER_BIN" \
  --remote-debugging-port="$PORT" \
  --user-data-dir="$PROFILE_DIR" \
  >/dev/null 2>&1 &

# Wait up to 5s for the port to come up before reporting success — gives
# a clean failure mode if the browser refuses (e.g. another instance is
# holding the profile lock).
for _ in $(seq 1 50); do
  if curl -sf "http://127.0.0.1:${PORT}/json/version" >/dev/null 2>&1; then
    echo "✓ ${BROWSER_NAME} is ready on http://127.0.0.1:${PORT}"
    echo "  Contra (BROWSER_SOURCE=local-cdp) will now attach here."
    exit 0
  fi
  sleep 0.1
done

echo "✖ ${BROWSER_NAME} did not expose the debug port within 5s." >&2
echo "  Most likely cause: another browser instance is holding the profile" >&2
echo "  lock. Quit all browser windows and retry." >&2
exit 3
