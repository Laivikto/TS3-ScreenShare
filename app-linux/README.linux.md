# TS3 ScreenShare for Linux

English · [简体中文](README.linux.zh.md)

**Share a desktop or application window in a TeamSpeak 3 channel on Linux.** Debian 12 x86_64 · TS3 Plugin API 26 · v1.2.4

The Linux client ships the same native TS3 plugin, web interface, and direct/relay video model as the Windows client. Signaling uses TS3 plugin messages; no separate signaling server is required for direct sharing.

## Differences from the Windows client

| Component | Windows | Linux |
| --- | --- | --- |
| Plugin | `TS3ScreenShare_win64.dll` over Named Pipe | `libTS3ScreenShare_linux64.so` over Unix domain socket `/tmp/ts3ss-<uid>/s-<ts3pid>.sock`, one per TS3 instance |
| Companion app | .NET 8 WinForms + WebView2 | Electron, reusing the same `app/wwwroot` frontend |
| System audio | Supported (WebView2 capture) | Not supported in this release. Audio options are hidden; video only, and voice stays in TeamSpeak. |
| Capture backend | WebView2 | X11, or Wayland through `xdg-desktop-portal` and PipeWire |
| Permissions | Windows permission model | Camera, microphone, and page clipboard reads denied by default; screen/window capture only from the app's own UI |
| Packaging | Installer and maintenance tool | `.deb` plus plugin install/upgrade/repair/uninstall scripts and desktop entries |

## Install, upgrade, and repair

Obtain `ts3-screenshare_1.2.4-1_amd64.deb`, change to its directory, and install it. The package pulls in the GTK, NSS, and other runtime dependencies it needs:

```bash
sudo apt install ./ts3-screenshare_1.2.4-1_amd64.deb
```

On Wayland desktops, make sure a desktop portal and PipeWire are available (usually preinstalled on KDE Plasma and GNOME):

```bash
sudo apt install xdg-desktop-portal xdg-desktop-portal-kde pipewire wireplumber
# or: sudo apt install xdg-desktop-portal-gtk
```

Install the plugin into the TS3 client of the user who will share. Run the command as that normal user, not with `sudo`; the application menu also provides **Install TS3 ScreenShare Plugin**:

```bash
ts3-screenshare-install-plugin
```

What the script does:

- Refuses to run as root and refuses to replace files while TeamSpeak 3 is running as the same user. Quit completely through `Connections → Quit` first.
- A first install only writes files and does not show a backup path. When a copy exists, it is backed up to `~/.ts3client/TS3ScreenShare-backups/plugin-<date>-<time>-<pid>/`. Only the five newest backup directories matching this script's own naming pattern are rotated; other files in that folder are never removed.
- The plugin and its icons (`cast.png`, `live.png`) are first written to temporary files in the destination directory, verified, and atomically replaced. If copying or replacing any item fails, the previous plugin and icons are restored and the backup created by this run is removed.
- Existing files and contents determine the result: a different installed version reports an upgrade; identical content reports a repair; a missing plugin or icon is restored and reported as repaired.
- Installed location: `~/.ts3client/plugins/libTS3ScreenShare_linux64.so`; icons live in `~/.ts3client/plugins/TS3ScreenShare_linux64/` (`TS3_PLUGINS_DIR` overrides the plugin directory).

**Upgrade:** install the newer `.deb`, quit TS3 completely, then run `ts3-screenshare-install-plugin` (or the desktop entry). **Repair the local package/companion app** with:

```bash
sudo apt install --reinstall ./ts3-screenshare_1.2.4-1_amd64.deb
```

Run `ts3-screenshare-install-plugin` again if the per-user plugin needs restoring. Reinstalling never deletes settings, logs, caches, or backups. `Plugins → TS3 ScreenShare → 插件管理 · 修复安装` (Repair installation) in TS3 also shows guidance and can reinstall the per-user plugin.

Start the companion app from the application menu (**TS3 ScreenShare**) or from a terminal:

```bash
/opt/TS3ScreenShare/screenshare
```

## How to use it

1. Start the companion app. It connects to the TS3 plugin socket automatically while TeamSpeak 3 is running with the plugin loaded.
2. Connect to a server and join a channel in TeamSpeak 3. The app shows the connection and channel members.
3. As the sharer, select **Start Sharing**, pick a screen or window in the app's dark source picker (on Wayland the desktop portal shows its own picker), then select **Start Sharing** in the preview dialog.
4. As a viewer, select **Test Connection** on the sharer's row. After the direct connection test passes, select **Request Watch**. The sharer must approve within 60 seconds; the video then opens in the viewer window.
5. Set TS3SS_RELAY_HOST to your own trusted HTTPS hostname before launching TeamSpeak. The relay is disabled by default.

> [!WARNING]
> **Direct sharing uses STUN without a TURN fallback.** Peers may learn each other's public IP address during connection checks; the UI does not display it and some networks cannot connect directly. The relay room gives browser invitation links direct viewing access without channel approval; keep links, tokens, and screenshots containing them private. The SFU processes video without media end-to-end encryption. See the [privacy notes](../docs/PRIVACY.md).

## Permissions, privacy, and background behavior

- Camera and microphone access is denied by default: page `getUserMedia` requests (audio, video, or both) are rejected. Screen capture uses `getDisplayMedia` and only accepts video-only, audio-free requests from the main frame of the app's own main window; viewer pages and other windows cannot capture.
- Only the app's own main UI, relay shell, and relay portal windows may request autoplay, fullscreen, or controlled clipboard writes. Clipboard reads, including on remote relay pages, are denied by default. Invitation keys are not logged and diagnostics are redacted. `contextIsolation`, the renderer sandbox, and normal HTTPS certificate verification remain enabled; Node.js is not exposed to pages.
- Capture starts only after the user selects a source and confirms **Start Sharing** again. Cancelling or closing the picker releases its thumbnails and capture request. Stopping viewing/sharing or closing a window releases the corresponding PeerConnection, audio/video tracks, encoder/decoder resources, and timers.
- A single manually started companion instance is kept per user; launching again focuses the existing window. The plugin uses a per-TS3-PID socket and `/tmp/ts3ss-<uid>/helper-<ts3pid>.lock`; each process clears its own lock and socket on exit or failure.
- A manually started app with no socket polls for only 30 seconds after startup (backoff 0.5, 1, 2, then 3 seconds). It then stops polling until the window is focused again. Connection failures caused by a stale socket share the same deadline and exponential backoff, so they cannot retry forever. The log records why discovery stopped.
- A companion app launched by a TS3 plugin menu/hotkey/incoming-share event (`--pipe … --ts3pid … --background`) checks its TS3 process every 2 seconds. It closes and releases its lock when TS3 exits. After a plugin-channel disconnect it waits 1.5 seconds to reconnect, then exits if reconnecting fails or times out after 3 seconds. During repair/uninstall guidance it stays open to finish the flow. A manually started app rediscovers a temporarily disconnected plugin within the 30-second window above.
- Resource measurements and untested items are recorded in the separate V1.2.4 test report delivered outside the repository; usage varies with hardware, desktop, and GPU.

## Uninstall and maintenance

For GUI guidance use `Plugins → TS3 ScreenShare → 插件管理 · 卸载插件` (Uninstall plugin) in TS3, or the application-menu entry **Uninstall TS3 ScreenShare Plugin**; the terminal sequence is:

1. Save your work and quit TeamSpeak 3 completely (`Connections → Quit`, not just closing the window). The companion app never force-kills TS3.
2. Run the command below and confirm with `y`; the GUI entry shows a confirmation dialog. Cancelling (exit code 3) changes nothing. The script rechecks that TS3 is not running and refuses root.

   ```bash
   ts3-screenshare-uninstall-plugin
   ```

   It removes only this plugin's `libTS3ScreenShare_linux64.so`, `cast.png`, and `live.png`, and removes the icon directory only when it is empty; it never recursively deletes directories. Settings, logs, caches, backups, and other TS3 plugins are preserved. Use `--yes` only for automation where removal is already confirmed.
3. Optional: remove the companion app, system plugin copy, and desktop entries. This does not delete personal settings, logs, caches, or backups:

   ```bash
   sudo apt remove ts3-screenshare
   ```
4. Optional: after confirming you no longer need personal data, delete it manually:

   ```bash
   rm -rf ~/.config/TS3ScreenShare ~/.cache/TS3ScreenShare ~/.config/ts3-screenshare ~/.ts3client/TS3ScreenShare-backups
   ```

If you removed only the plugin, you can reinstall the local `.deb` and run `ts3-screenshare-install-plugin` at any time. Repair never deletes settings, logs, or backups.

## Data and configuration locations

| Content | Path |
| --- | --- |
| Settings | `~/.config/TS3ScreenShare/config.json` (`TS3SS_DATA_DIR` overrides the directory) |
| Logs | `~/.config/TS3ScreenShare/logs/helper.log` (rotates to `helper.log.1` at 2 MB); plugin logs are under `TS3ScreenShare/logs/` in the TS3 config directory |
| Local cache | `~/.cache/TS3ScreenShare` (`TS3SS_LOCAL_DATA_DIR` overrides the directory) |
| Electron cache | `~/.config/ts3-screenshare` |
| Plugin socket and runtime lock | `/tmp/ts3ss-<uid>/s-<ts3pid>.sock`, `helper-<ts3pid>.lock` (cleared on exit) |
| Old plugin backups | `~/.ts3client/TS3ScreenShare-backups/plugin-<date>-<time>-<pid>/` (up to five) |

The plugin creates the socket. When it needs to send a command (a TS3 plugin menu action, hotkey, or incoming share) and the app is not connected, it starts `/opt/TS3ScreenShare/screenshare --pipe <socket> --ts3pid <pid> --background` automatically. Launch the app from the menu for normal use.

## Build locally

Build dependencies on Debian 12:

```bash
sudo apt install build-essential cmake ninja-build pkg-config nodejs npm
```

The repository needs the official TS3 Plugin SDK headers under `third_party/ts3sdk/include` (ignored by Git):

```bash
git clone https://github.com/teamspeak/ts3client-pluginsdk third_party/ts3sdk
```

1. Build the plugin:

   ```bash
   cmake -S . -B build -G Ninja -DCMAKE_BUILD_TYPE=Release
   cmake --build build --parallel
   # Output: build/bin/libTS3ScreenShare_linux64.so
   ```

2. Install Electron dependencies and build the package:

   ```bash
   cd app-linux
   npm ci --no-audit --no-fund            # needs access to github.com to download Electron
   ./build-deb.sh                          # output: dist/ts3-screenshare_1.2.4-1_amd64.deb and .sha256
   ```

3. Run in development mode without packaging:

   ```bash
   npm run prepare-web
   npm start        # as root, use npm run start:root (adds --no-sandbox)
   ```

The plugin and Linux companion configuration derive their version from `project(... VERSION)` in the repository-root `CMakeLists.txt`; `package.json` declares `1.2.4` as well. The TS3 plugin message protocol version is independent of the application version.

## Troubleshooting

- **Install or upgrade refused:** close TeamSpeak 3 completely first; the plugin shared library must not be replaced while it is loaded. The installer also refuses to run as root, because plugins live in the TS3 user's home directory.
- **The plugin is not connected:** check that TeamSpeak 3 loaded the plugin under Settings → Plugins, and that the plugin and companion app run as the same user (the socket directory depends on the uid). If a manually started app does not connect, check whether `helper.log` records that the 30-second discovery window ended; focus the window again or reopen from the plugin menu.
- **Cannot pick a screen on Wayland:** check that `xdg-desktop-portal` and the desktop implementation (KDE/GNOME) are running. The desktop shows a confirmation dialog on first capture.
- **Permission denied or no sources:** rejecting camera/microphone and page clipboard reads is intentional. Screen capture can only be initiated by **Start Sharing** in the main UI.
- **SUID sandbox error:** the `.deb` sets the setuid bit on `chrome-sandbox`. If files were copied manually, run `sudo chown root:root chrome-sandbox && sudo chmod 4755 chrome-sandbox`.
- **Running the companion app as root:** add `--no-sandbox` manually (`/opt/TS3ScreenShare/screenshare --no-sandbox`). The plugin adds this flag when it starts the app as root. Use root only for testing; run the app as a normal user normally.

## Known limitations

- System audio capture is not supported in this release (video only; voice stays in TeamSpeak).
- Linux and Windows clients use the same TS3 signaling protocol and the code accepts both platforms' plugin file names, but this V1.2.4 verification only ran on Debian 12 with an X11 virtual display and one TS3 server. Live Windows↔Linux two-way sharing and capture on a real Wayland desktop were not verified here.
- Relay invitation links (`#watch=...`) are handled by the relay web page and require the relay server to enforce channel approval; Linux packaging does not change server behavior. One host plus four viewers, live server relay, and four simultaneous viewers were not verified in this local environment; items requiring server cooperation are listed separately.
- Relay failure only shows an error and does not fall back to direct P2P. Camera and microphone remain disabled in the Linux companion app.

## License

The source code uses the [MIT license](../LICENSE). See the [third-party license list](../licenses/THIRD_PARTY_LICENSES.md).
