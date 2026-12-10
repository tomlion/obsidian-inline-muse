# Inline Muse Bridge (Mobile / Tailscale)

Zero-dependency local HTTP/SSE bridge so **Obsidian Mobile (iOS / Android)** can use your host machine's logged-in **Google Antigravity (`agy`)** and **Claude (`claude`)** subscriptions over a private **Tailscale HTTPS** tailnet—with streaming output, Vault Research (`read`), Direct Edit (`write`), and cache-preserving session resume.

## Quick Setup (macOS)

1. Install the LaunchAgent (creates `~/.config/inline-muse-bridge/config.json` with a random Bearer token, mode `0600`, and starts the bridge on `127.0.0.1:8787`):

```bash
bash bridge/install-launchd.sh /path/to/your/obsidian/vault 8787
```

2. Expose it privately on your Tailscale network with automatic HTTPS:

```bash
tailscale serve --bg --https=8787 http://127.0.0.1:8787
```

3. In Obsidian → **Settings → Inline Muse → Remote Bridge**:
   - **Routing Mode**: `Auto (Mobile → Bridge, Desktop → Local CLI)`
   - **Bridge HTTPS URL**: `https://<your-machine>.<your-tailnet>.ts.net:8787`
   - **Bridge Bearer Token**: copy `token` from `~/.config/inline-muse-bridge/config.json`
   - Click **⚡ Test Bridge** to verify connectivity and vault mapping.

Once synced with your vault's `data.json`, Desktop continues calling local `agy`/`claude` directly, while Mobile automatically routes through your Tailscale Bridge with zero manual switching.

## macOS External Drive Note

If your Obsidian vault lives on an external SSD (under `/Volumes/...`), macOS TCC blocks `launchd` background services from reading removable volumes by default. Grant **Full Disk Access** (or **Files & Folders → Removable Volumes**) to your Node binary (e.g. `/opt/homebrew/bin/node`) in **System Settings → Privacy & Security**, then restart the agent:

```bash
launchctl kickstart -k "gui/$(id -u)/com.inline-muse.bridge"
```

