#!/usr/bin/env bash
# Registers the native messaging host so the extension can use the local
# Claude Code CLI (your Claude subscription). Run once; rerun after moving
# this folder or reinstalling claude.
set -euo pipefail

HOST_NAME="com.wasuperpowers.claude"
CHROME_EXT_ID="hnlpdholccngpjbpolhpgcpkljkpieam" # fixed by "key" in manifest.json
FIREFOX_EXT_ID="wa-superpowers@local"

DIR="$(cd "$(dirname "$0")" && pwd)"
PYTHON="$(command -v python3 || true)"
CLAUDE="$(command -v claude || true)"
[ -n "$PYTHON" ] || { echo "python3 not found" >&2; exit 1; }
[ -n "$CLAUDE" ] || { echo "claude CLI not found in PATH (install Claude Code and log in)" >&2; exit 1; }

# Browsers start the host with a minimal environment, so bake absolute paths.
WRAPPER="$DIR/run-host.sh"
cat > "$WRAPPER" <<EOF
#!/bin/sh
export CLAUDE_BIN="$CLAUDE"
export PATH="$(dirname "$CLAUDE"):\$PATH:/usr/local/bin:/opt/homebrew/bin"
exec "$PYTHON" "$DIR/host.py" "\$@"
EOF
chmod +x "$WRAPPER"

chrome_manifest() {
  cat <<EOF
{
  "name": "$HOST_NAME",
  "description": "Superpowers for WhatsApp - local Claude Code bridge",
  "path": "$WRAPPER",
  "type": "stdio",
  "allowed_origins": ["chrome-extension://$CHROME_EXT_ID/"]
}
EOF
}

firefox_manifest() {
  cat <<EOF
{
  "name": "$HOST_NAME",
  "description": "Superpowers for WhatsApp - local Claude Code bridge",
  "path": "$WRAPPER",
  "type": "stdio",
  "allowed_extensions": ["$FIREFOX_EXT_ID"]
}
EOF
}

if [ "$(uname)" = "Darwin" ]; then
  BASE="$HOME/Library/Application Support"
  CHROMIUM_DIRS=(
    "$BASE/Google/Chrome/NativeMessagingHosts"
    "$BASE/Google/Chrome Beta/NativeMessagingHosts"
    "$BASE/Chromium/NativeMessagingHosts"
    "$BASE/BraveSoftware/Brave-Browser/NativeMessagingHosts"
    "$BASE/Microsoft Edge/NativeMessagingHosts"
    "$BASE/Arc/User Data/NativeMessagingHosts"
  )
  FIREFOX_DIR="$BASE/Mozilla/NativeMessagingHosts"
else
  CHROMIUM_DIRS=(
    "$HOME/.config/google-chrome/NativeMessagingHosts"
    "$HOME/.config/chromium/NativeMessagingHosts"
    "$HOME/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts"
    "$HOME/.config/microsoft-edge/NativeMessagingHosts"
  )
  FIREFOX_DIR="$HOME/.mozilla/native-messaging-hosts"
fi

for d in "${CHROMIUM_DIRS[@]}"; do
  # Only browsers that are installed (their profile root exists).
  if [ -d "$(dirname "$d")" ]; then
    mkdir -p "$d"
    chrome_manifest > "$d/$HOST_NAME.json"
    echo "installed: $d/$HOST_NAME.json"
  fi
done

if [ -d "$(dirname "$FIREFOX_DIR")" ]; then
  mkdir -p "$FIREFOX_DIR"
  firefox_manifest > "$FIREFOX_DIR/$HOST_NAME.json"
  echo "installed: $FIREFOX_DIR/$HOST_NAME.json"
fi

echo "claude: $CLAUDE"
echo "Done. Reload the extension, then use 'Test local Claude host' in its options."
