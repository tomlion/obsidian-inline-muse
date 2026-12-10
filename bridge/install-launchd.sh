#!/usr/bin/env bash
set -euo pipefail

# Generic installer for Inline Muse Bridge (macOS launchd).
# Usage: ./install-launchd.sh [/path/to/your/obsidian/vault] [port]

VAULT_DIR="${1:-}"
PORT="${2:-8787}"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
INSTALL_DIR="${HOME}/.local/share/inline-muse-bridge"
SERVER_PATH="${INSTALL_DIR}/server.mjs"
NODE_BIN="$(command -v node)"
CONFIG_DIR="${HOME}/.config/inline-muse-bridge"
CONFIG_FILE="${CONFIG_DIR}/config.json"
LOG_DIR="${HOME}/Library/Logs/inline-muse-bridge"
PLIST_PATH="${HOME}/Library/LaunchAgents/com.inline-muse.bridge.plist"

mkdir -p "${INSTALL_DIR}" "${CONFIG_DIR}" "${LOG_DIR}" "${HOME}/Library/LaunchAgents"
cp "${SCRIPT_DIR}/server.mjs" "${SERVER_PATH}"
chmod 755 "${SERVER_PATH}"

if [[ ! -f "${CONFIG_FILE}" ]]; then
  TOKEN="$(openssl rand -hex 32)"
  VAULT_NAME=""
  if [[ -n "${VAULT_DIR}" ]]; then
    VAULT_NAME="$(basename "${VAULT_DIR}")"
  fi
  node -e '
    const fs = require("fs");
    const [cfgPath, port, token, vaultName, vaultDir] = process.argv.slice(1);
    const vaults = vaultName && vaultDir ? { [vaultName]: vaultDir } : {};
    const cfg = { host: "127.0.0.1", port: Number(port), token, defaultVault: vaultDir || "", vaults };
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  ' "${CONFIG_FILE}" "${PORT}" "${TOKEN}" "${VAULT_NAME}" "${VAULT_DIR}"
  chmod 600 "${CONFIG_FILE}"
  echo "Created ${CONFIG_FILE} (mode 0600)."
else
  echo "Using existing ${CONFIG_FILE}."
fi

cat > "${PLIST_PATH}" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.inline-muse.bridge</string>
  <key>ProgramArguments</key>
  <array>
    <string>${NODE_BIN}</string>
    <string>${SERVER_PATH}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>INLINE_MUSE_BRIDGE_CONFIG</key>
    <string>${CONFIG_FILE}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${LOG_DIR}/stdout.log</string>
  <key>StandardErrorPath</key>
  <string>${LOG_DIR}/stderr.log</string>
</dict>
</plist>
EOF

launchctl bootout "gui/$(id -u)" "${PLIST_PATH}" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "${PLIST_PATH}"
launchctl kickstart -k "gui/$(id -u)/com.inline-muse.bridge"

echo "LaunchAgent installed and started on http://127.0.0.1:${PORT}."
echo "Next: expose privately to your Tailscale network with:"
echo "  tailscale serve --bg --https=${PORT} http://127.0.0.1:${PORT}"
