# TS3 ScreenShare

English · [简体中文](README.zh.md) · [Download for Windows](https://github.com/Laivikto/TS3-ScreenShare/releases/latest)

Share your screen or an application window with people in your TeamSpeak 3 channel. The plugin uses TeamSpeak for discovery and viewing requests. WebRTC carries the video, while voice chat stays in TeamSpeak.

## Install on Windows

1. Download `TS3-ScreenShare.exe` from **Assets** on the [latest release](https://github.com/Laivikto/TS3-ScreenShare/releases/latest).
2. Run the installer and enable TS3 ScreenShare in TeamSpeak. The app requires Windows 10 or 11 x64, the 64-bit TeamSpeak 3.6.x client (plugin API 26), and Microsoft Edge WebView2 Runtime.
3. Have the other participants install the same release and join your channel.

The release also includes a `.ts3_plugin` package for the TeamSpeak package installer, a Windows ZIP, and SHA-256 checksums. See the [installation guide in Chinese](docs/INSTALL.md) for setup and troubleshooting.

## Share your screen

- **Direct sharing** opens a peer connection for each approved viewer. System audio is optional. This mode uses STUN and requires a working direct connection. During connection checks, peers may learn each other's public IP address.
- **Server relay** sends one video stream to a LiveKit SFU, which forwards it to up to four viewers. The current relay limits are 720p, 15 fps, and a 650 kbps target cap. Relay mode requires a configured relay service and a host account.

In the channel, request access from the sharing member. Press Esc to exit the expanded viewer. A browser invitation link grants access while valid, so share it only with intended viewers. The relay handles video without media end-to-end encryption. See the [privacy notes](docs/PRIVACY.md).

## Build from source

This repository contains the Windows plugin, the .NET 8 and WebView2 companion app, the installer, and the static relay page. Running the relay requires a separate login and room API and a LiveKit deployment. See the [build guide](docs/BUILD.md) and [Chinese README](README.zh.md) for component and API details.

```powershell
.\scripts\setup.ps1
.\scripts\build.ps1
.\scripts\test.ps1
.\scripts\package.ps1
```

Builds are written to `dist/v1.2.2/`. A native Linux client is planned. It will need a Linux TeamSpeak plugin build and a replacement for the Windows WebView2 and WinForms components.

[Changelog](CHANGELOG.md) · [MIT license](LICENSE) · [Third-party notices](licenses/THIRD_PARTY_LICENSES.md)
