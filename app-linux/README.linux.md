# TS3 ScreenShare for Linux

English · [简体中文](README.linux.zh.md)

**Share a desktop or application window in a TeamSpeak 3 channel on Linux.** Debian 12 x86_64 · TS3 Plugin API 26 · v1.2.3

The Linux client ships the same native TS3 plugin, web interface, and direct/relay video model as the Windows client. Signaling uses TS3 plugin messages; no separate signaling server is required for direct sharing.

## Differences from the Windows client

| Component | Windows | Linux |
| --- | --- | --- |
| Plugin | `TS3ScreenShare_win64.dll` over Named Pipe | `libTS3ScreenShare_linux64.so` over Unix domain socket in `/tmp/ts3ss-<uid>/s-<ts3pid>.sock`; multiple TS3 instances supported |
| Companion app | .NET 8 WinForms + WebView2 | Electron, reusing the same `app/wwwroot` frontend |
| System audio | Supported (WebView2 capture) | Not supported in this release. The audio options are hidden; video only, and voice stays in TeamSpeak. |
| Capture backend | WebView2 | X11, or Wayland through `xdg-desktop-portal` and PipeWire |
| Packaging | Installer and maintenance tool | `.deb` package plus plugin install/uninstall commands |

## Download and install

Build or obtain `ts3-screenshare_1.2.3-1_amd64.deb`, then install it. The package pulls in the GTK, NSS, and other runtime dependencies it needs.

```bash
sudo apt install ./ts3-screenshare_1.2.3-1_amd64.deb
```

On Wayland desktops, make sure a desktop portal and PipeWire are available (usually preinstalled on KDE Plasma and GNOME):

```bash
sudo apt install xdg-desktop-portal xdg-desktop-portal-kde pipewire wireplumber
# or: sudo apt install xdg-desktop-portal-gtk
```

Install the plugin into the TS3 client of the user who will share. Run the command as that normal user, not with `sudo`:

```bash
ts3-screenshare-install-plugin
```

The script refuses to run as root and refuses to replace files while TeamSpeak 3 is running under the same user. It backs up an existing copy to `~/.ts3client/TS3ScreenShare-backups/<timestamp>/` (the five newest backups are kept), copies into a temporary file, verifies it, and atomically replaces `~/.ts3client/plugins/libTS3ScreenShare_linux64.so`. The plugin icons are installed to `~/.ts3client/plugins/TS3ScreenShare_linux64/`. If anything fails, the previous files are restored. Running the command again upgrades or repairs the installation and is safe to repeat. A graphical launcher (**Install TS3 ScreenShare Plugin**) is also added to the application menu.

Start the companion app from the application menu (**TS3 ScreenShare**) or from a terminal:

```bash
/opt/TS3ScreenShare/screenshare
```

## How to use it

1. Start the companion app. It connects to the TS3 plugin socket automatically while TeamSpeak 3 is running with the plugin loaded.
2. Connect to a server and join a channel in TeamSpeak 3. The app shows the connection and channel members.
3. As the sharer, select **Start Sharing**, pick a screen or window (on Wayland the desktop portal shows its own picker), then select **Start Sharing** in the preview dialog.
4. As a viewer, select **Test Connection** on the sharer's row. After the direct connection test passes, select **Request Watch**. The sharer must approve within 60 seconds; the video then opens in the viewer window.
5. For server relay, select **Server Relay** in the app. The relay window loads `https://laivikto.online/ts-share/` and supports one sharer plus up to four viewers per room.

> [!WARNING]
> **Direct sharing uses STUN without a TURN fallback.** Peers may learn each other's public IP address during connection checks, and some networks cannot connect directly. The relay room gives browser invitation links direct viewing access without channel approval; keep links, tokens, and screenshots containing them private. The SFU processes video without media end-to-end encryption. See the [privacy notes](../docs/PRIVACY.md).

## Uninstall and maintenance

```bash
# Remove the TS3 plugin and its icons (run as the TS3 user; configuration,
# logs and ~/.ts3client/TS3ScreenShare-backups are preserved)
ts3-screenshare-uninstall-plugin

# Remove the package
sudo apt remove ts3-screenshare

# Optional: remove settings, logs, and caches
rm -rf ~/.config/TS3ScreenShare ~/.cache/TS3ScreenShare ~/.config/ts3-screenshare
```

## Data and configuration locations

| Content | Path |
| --- | --- |
| Settings | `~/.config/TS3ScreenShare/config.json` (`TS3SS_DATA_DIR` overrides the directory) |
| Logs | `~/.config/TS3ScreenShare/logs/helper.log` (rotates to `helper.log.1` at 2 MB) |
| Local cache | `~/.cache/TS3ScreenShare` (`TS3SS_LOCAL_DATA_DIR` overrides the directory) |
| Electron cache | `~/.config/ts3-screenshare` |
| Plugin socket | `/tmp/ts3ss-<uid>/s-<ts3pid>.sock` |

The plugin creates the socket. When it needs to send a command to the companion app (a TS3 plugin menu action, hotkey, or incoming share) and the app is not connected, it starts `/opt/TS3ScreenShare/screenshare --pipe <socket> --background` automatically. Launch the app from the menu for normal use; a manually started app also discovers the newest socket.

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
   npm install --no-audit --no-fund    # needs access to github.com to download Electron
   ./build-deb.sh                      # output: dist/ts3-screenshare_1.2.3-1_amd64.deb
   ```

3. Run in development mode without packaging:

   ```bash
   npm run prepare-web
   npm start        # as root, use npm run start:root (adds --no-sandbox)
   ```

## Troubleshooting

- **Install or upgrade refused:** close TeamSpeak 3 completely first; the plugin shared library must not be replaced while it is loaded. The installer also refuses to run as root, because plugins live in the TS3 user's home directory.
- **The plugin is not connected:** check that TeamSpeak 3 loaded the plugin under Settings → Plugins, and that the plugin and companion app run as the same user (the socket directory depends on the uid).
- **Cannot pick a screen on Wayland:** check that `xdg-desktop-portal` and the desktop implementation (KDE/GNOME) are running. The desktop shows a confirmation dialog on first capture.
- **SUID sandbox error:** the `.deb` sets the setuid bit on `chrome-sandbox`. If files were copied manually, run `sudo chown root:root chrome-sandbox && sudo chmod 4755 chrome-sandbox`.
- **Running the companion app as root:** add `--no-sandbox` manually (`/opt/TS3ScreenShare/screenshare --no-sandbox`). The plugin adds this flag when it starts the app as root. Use root only for testing; run the app as a normal user normally.

## Known limitations

- System audio capture is not supported in this release (video only; voice stays in TeamSpeak).
- The Linux and Windows clients use the same TS3 signal protocol, but cross-OS sharing has not been verified in the local test environment for this release.
- Relay invitation links (`#watch=...`) are handled by the relay web page and require the relay server to enforce channel approval; Linux packaging does not change server behavior.

## License

The source code uses the [MIT license](../LICENSE). See the [third-party license list](../licenses/THIRD_PARTY_LICENSES.md).