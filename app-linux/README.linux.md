# TS3 ScreenShare for Linux (V1.2.5)

[中文说明](README.linux.zh.md) · [Changelog](../CHANGELOG.md) · [Privacy](../docs/PRIVACY.md) · [Self-hosted relay contract](../docs/RELAY_SELF_HOSTING.md)

TS3 ScreenShare adds screen sharing to TeamSpeak 3. This directory is the Linux companion: a native TS3 plugin (`libTS3ScreenShare_linux64.so`, API 26), an Electron application reusing `app/wwwroot`, and a Debian package for x86_64.

> [!IMPORTANT]
> V1.2.5 is a Linux pre-release candidate. It ships **no public relay** and **no LiveKit backend**. Direct P2P works without a relay; server relay requires an administrator to deploy a compatible HTTPS site and LiveKit. Linux captures video only; system sound is not captured or sent.

## Install

```bash
sudo apt install ./ts3-screenshare_1.2.5-1_amd64.deb
ts3-screenshare-install-plugin   # run as the desktop user who runs TS3, never with sudo
```

The package installs the application in `/opt/TS3ScreenShare`, commands in `/usr/bin`, and desktop entries in `/usr/share/applications`. It installs **no** per-user plugin automatically. Re-running the installation command upgrades or repairs the current user's plugin. Existing plugin files are backed up under `~/.ts3client/TS3ScreenShare-backups/plugin-YYYYMMDD-HHMMSS-pid`; the five newest valid backups are kept. Other files in the backup directory are never rotated. If an operation fails, changed files are checked and rolled back. If rollback cannot be verified, the last usable backup is retained and its path is shown.

Start TeamSpeak 3 first, enable **TS3 ScreenShare** under Plugins, then launch **TS3 ScreenShare** from the desktop menu or the plugin menu. The plugin can start the companion with `--pipe`; a manually started companion discovers the newest private socket under `/tmp/ts3ss-<uid>/`. Do not run the application as root. If root is required only for a test, append `--no-sandbox`; the plugin adds that option only when its effective UID is 0.

## Sharing

### Direct P2P

Choose **Start Sharing → Select screen or window → Start Sharing**. The sharer selects a source in the bundled picker, previews it, and explicitly starts capture. The notification/source picker lists screens and windows; source thumbnails are released when the picker closes. On the viewer's PC, choose the shared member, run **Test Connection**, then **Request to Watch**. The sharer must allow the request (up to four viewers; there is one sharer). Video uses WebRTC DTLS-SRTP over TS3 plugin messages (TSS1). Public STUN is used for candidate discovery and no TURN is used. Direct P2P can expose peer IP addresses to each other and may fail behind restrictive NAT/firewalls. No relay fallback is attempted after a P2P failure.

### Optional self-hosted server relay

Server relay is **off by default**. Open **Network Settings (网络设置) → Self-hosted relay (optional)**, enter a trusted HTTPS site root or `/ts-share/` address (default port or a valid TLS port), and save. A bare host is normalized to `https://host/ts-share/`. HTTP, FTP, credentials, query strings, fragments, other paths, IPv4/IPv6 literals, malformed labels and numeric top-level domains are rejected. The example `https://relay.example.com/ts-share/` is only a format placeholder and is not contacted by default. A successful save is atomic; an invalid address or write failure keeps the old value in the UI and on disk, and the value is restored after restart.

With no saved address, relay buttons point to Network Settings and the companion does not open a relay page, pre-connect, request viewing, or follow an invitation automatically. The companion sets Chromium 'disable-background-networking' and its relay code does not access a site until the user uses sharing/viewing. Residual TLS connections from Electron's network service were still observed with an empty configuration in a small VM sample, so this candidate does not claim zero machine-wide outbound traffic; enforce a firewall/network namespace if strict isolation is required. Clearing the address immediately disables relay and closes the relay window. Changing or clearing the address invalidates the old portal's permission handlers, listeners and login cache (cookies/storage/cache for that normalized origin only). The portal window is denied while sharing, watching, or a request is pending. Finish or cancel those activities before editing the address. The saved address is kept in a settings file separate from the Windows relay URL file; no old fixed server is migrated as a default. Quality and other personal settings are preserved.

The shared viewer link contains the configured origin and an invitation key supplied by the backend. Invitations are bound to the configured site and exact `#watch=<32 URL-safe characters>` form; the plugin does not broadcast a server URL, login cookie or token. A TS3 approval is not a substitute for backend authorization: a browser link holder can join directly if the server accepts the invitation. Use short-lived, revocable invitations and do not post them in logs or issue reports. The desktop app's UI approval is not a security boundary over an already valid web invitation. See the [self-hosting contract](../docs/RELAY_SELF_HOSTING.md); a plain TS3 voice server, an IP address, or a standalone LiveKit WSS endpoint is not sufficient.

Relayed screen video is visible to the relay/LiveKit operator and is **not** end-to-end encrypted or anonymous. Plain channel members do not need a server password; the host authenticates to their own portal. Linux has no system-audio capture option. The portal page and LiveKit browser SDK are not bundled into a relay service.

## Permissions, privacy and isolation

- The local UI is loaded from the registered secure `app://ts3ss/` scheme. Only its top-level main frame can change local settings. TS3 plugin data is untrusted input.
- Renderer windows use Electron sandbox + context isolation, no Node integration, and a narrow contextBridge. Remote portal windows get a minimal preload; Node, DevTools shortcuts, popups and webviews are denied.
- Camera/microphone `media` requests and clipboard reads are denied. `display-capture` is allowed only for the trusted local capture page/main frame; the display request handler returns a user-selected source with video and audio disabled. Remote portals cannot request capture. Clipboard sanitized writes are restricted to trusted local pages; TLS verification is never disabled.
- The relay window is bound to one normalized origin/session. Its session partition is a SHA-256-derived name. Cross-origin redirects/navigation, non-main capture and remote node access are denied. The sharer may use the portal and same-origin sign-in pages; a viewer is limited to the exact invite URL. A redirect to another site or another invitation is rejected.
- Relay logs redact URLs, invite/token parameters, JWTs and password-like JSON fields. Diagnostics never intentionally record passwords or cookies.

Detailed data flows are in [the privacy note](../docs/PRIVACY.md). This is a local settings change, not a proxy or network firewall: direct P2P still contacts configured/public STUN as needed, and a saved relay is contacted only when you use server relay or its login page.

## Background lifecycle and maintenance

The companion uses a single-instance lock and a per-TS3 PID lock. An auto-launched companion stops bounded socket discovery (30 seconds) and retries stale sockets with exponential backoff capped at 3 seconds instead of resetting its deadline every 500 ms. A plugin-launched companion exits when its TS3 process exits or the plugin disconnects and cannot reconnect. The plugin releases capture/WebRTC resources on stop; closing the picker releases thumbnails. Idle discovery timers are stopped and restarted only on focus. Normal quit closes relay/picker windows and releases the helper lock. Root-owned test instances cannot share a private socket directory with other users.

Plugin repair/uninstall from the main UI runs in a **detached maintenance helper**, not in a blocking spawn on the Electron thread. It asks you to fully quit TS3 (Connections → Quit, not just close the window), provides **Recheck** without killing TS3, and runs the per-user CLI script with `--gui`. The helper does not force-quit TS3 and can survive the companion exiting. The confirmation copy explains that repair/replace waits for TS3 to exit. Uninstallation is not automatic: first uninstall the plugin, then optionally remove the system package.

```bash
ts3-screenshare-install-plugin --gui   # GUI info; terminal confirms as the ordinary user
ts3-screenshare-uninstall-plugin --gui
ts3-screenshare-uninstall-plugin --yes # explicit non-interactive confirmation
sudo apt remove ts3-screenshare
```

`--gui` requires kdialog or zenity for a real confirmation. If neither exists, the script prints a visible error to xmessage/stderr and does not treat closing xmessage as consent. Cancelling a GUI/terminal confirmation exits with status 3 and changes nothing. Scripts refuse root and refuse while the current user's TS3 is running. Uninstall removes only this plugin's files and an empty icon directory; personal config/logs/cache/backups and other plugins are retained. `apt remove` removes system files but also keeps personal data.

## Files and recovery

- Config: `~/.config/TS3ScreenShare/config.json` (override `TS3SS_DATA_DIR`). Keys are allowlisted. Schema v2 defaults relay empty, audio off, auto-accept off, max viewers 3 (valid range 1..4). Old fixed relay addresses, legacy TURN/signal keys and old STUN defaults are not carried forward; quality/custom presets/locale are preserved. Schema v1 configs are migrated with `relayUrl: ""`.
- Logs: `~/.config/TS3ScreenShare/logs/` (`helper.log`, `plugin.log` next to the plugin, `maintenance.log`). Helper log rotates above 2 MB to `.log.1`. Relay URLs/tokens/invite material are redacted from companion logs.
- Cache: `~/.cache/TS3ScreenShare` (`TS3SS_LOCAL_DATA_DIR`), Electron settings/cache under `~/.config/ts3-screenshare`. Website partitions live under the Electron session data; only the selected portal origin is cleared when its address changes.
- Plugin: `~/.ts3client/plugins/libTS3ScreenShare_linux64.so` and icons under `~/.ts3client/plugins/TS3ScreenShare_linux64/`.
- Backups: `~/.ts3client/TS3ScreenShare-backups/`.

To reset settings, quit the companion and delete `~/.config/TS3ScreenShare/config.json`; saved portal cookies/cache are under Electron's profile. `apt remove --purge` is not needed for normal removal. Never delete a backup shown in a failed-rollback message until the manual restore is verified.

## Build and tests

Debian 12 x86_64 build dependencies: `build-essential cmake ninja-build pkg-config git nodejs npm`, Electron dependencies listed in `build-deb.sh`, and the TS3 SDK under `third_party/ts3sdk`. Node/npm install uses `package-lock.json` (Electron 38.8.6 in the candidate). Official SDK API 26 is required (classic 32-bit `tss1_api.h` ABI).

```bash
cmake -S . -B build -G Ninja -DCMAKE_BUILD_TYPE=Release
cmake --build build --parallel
cd app-linux && npm ci --no-audit --no-fund
node scripts/prepare-web.js
node ../tests/unit/linux_relay_v125.cjs
bash build-deb.sh
```

`build-deb.sh` derives the package version from root CMake and checks it against `app-linux/package.json`, stages the built plugin/Electron assets, creates per-user plugin helper commands and desktop entries, and validates packaged copies against sources. It does not write `dist/` into Git. Unit checks cover URL normalization/validation, portal permissions, session partition keys, migration and atomic settings writes. See the delivered test report for which platform scenarios were actually exercised.

## Known limitations (V1.2.5 candidate)

- Linux captures no system audio; the audio card is hidden and the protocol reports `audioSupported: false`.
- The delivered test report is authoritative for this candidate. X11 capture and same-host two-client P2P were exercised on the V1.2.4 baseline; V1.2.5 revalidation scope is listed in the report. Wayland portal capture, Windows↔Linux live interop, four simultaneous viewers/fifth rejection, a real self-hosted LiveKit relay, and extended 20-cycle/long-duration leak tests remain unverified unless the report says otherwise.
- The relay backend, page, LiveKit server and invitation authorization are operator-supplied. `#watch=` possession is a bearer capability at the backend; the desktop companion cannot make it revocable or require an in-app approval. A failed relay shows an error and does not silently switch to direct P2P.
- Windows companion sources and the Windows V1.2.2 release are intentionally left untouched by this Linux candidate. Protocol compatibility with the Windows relay URL file is reviewed statically; cross-OS media signaling is not proven by Linux-only tests.
