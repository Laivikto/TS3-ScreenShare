# TS3 ScreenShare

[Linux candidate · installation and setup](app-linux/README.linux.md)

English · [简体中文](README.zh.md) · [Download for Windows](../../releases/latest)

**Share a desktop or application window in a TeamSpeak 3 channel.** Windows x64 · TS3 Plugin API 26 · v1.2.5

**No public relay is included.** Start Sharing uses direct WebRTC and may reveal network addresses to peers. For server relay, one trusted operator hosts the service for everyone.

## Set up your own relay

1. Both sharer and viewers open Network Settings (网络设置), enter the same trusted HTTPS page under 自建服务器转发 and click 保存转发地址. Example only — https://relay.example.com/ts-share/
2. The address starts empty. No automatic relay requests are sent until configured. End the session before clearing the address. Clearing this per-user setting does not remove site cookies.
3. Operators need a host that can run custom services, DNS, a valid TLS certificate, HTTPS web hosting, authentication, a room API, a LiveKit SFU and WSS signaling. Allow HTTPS/WSS and the WebRTC media ports configured for your deployment. TS3 voice hosting or a LiveKit URL alone is insufficient.
4. Use only a trusted provider who may process your video. Upgrade older clients with fixed relay addresses.

## Download and install

Download and run `TS3-ScreenShare.exe` from [Assets on the latest release](../../releases/latest). You need Windows 10 or 11 x64, the 64-bit TeamSpeak 3.6.x client (plugin API 26), and Microsoft Edge WebView2 Runtime. The release also includes a `.ts3_plugin` package, a Windows ZIP, and SHA-256 checksums. See the [installation guide](docs/INSTALL.md).

## How video travels

The plugin discovers sharers in the channel and handles viewing requests and approvals. A WebView2 page uses `getDisplayMedia()` to capture the screen or window you pick in the system dialog. WebRTC encodes and sends the video track, and viewers play it in an HTML `<video>` element. TeamSpeak continues to carry the voice chat.

### Server relay · One outgoing stream

```mermaid
flowchart LR
  A[Screen or window] --> B[WebView2 capture]
  B -->|One WebRTC video track| C[LiveKit SFU]
  C --> D[Viewer 1]
  C --> E[Viewer 2]
  C --> F[Viewer 3]
  C --> G[Viewer 4]
```

The [relay page](relay-web/page.js) publishes one video track with simulcast disabled. The SFU forwards one copy to each viewer. At 650 kbps per stream, four viewers use about 0.65 Mbps of video upload from the sharer and 2.6 Mbps of video download traffic from the server, before protocol overhead and retransmissions.

| Relay setting | Value |
| --- | --- |
| Capture limit | 1280 × 720 at 15 fps |
| Video encoding target cap | 650 kbps. Quality varies with content and network conditions. |
| Room capacity | One sharer and up to four viewers, enforced by the backend |
| Audio | Video only. Voice stays in TeamSpeak. |

### Direct sharing · One connection per viewer

```mermaid
flowchart LR
  A[Sharer] -->|Direct WebRTC| B[Viewer 1]
  A -->|Direct WebRTC| C[Viewer 2]
  A -. Channel approval and negotiation .-> T[TS3 plugin messages]
  T -. SDP and ICE .-> B
  T -. SDP and ICE .-> C
```

The [direct sharing page](app/wwwroot/app.js) creates one RTCPeerConnection per viewer, with optional system audio. The sharer needs more upload bandwidth as viewers join. Direct mode uses STUN without a TURN fallback. Peers may learn your public IP address during connection checks. If direct sharing fails, select Server Relay manually.

## How to use it

1. Install and enable the same plugin release on both sides, then join the same TS3 channel. The client needs Microsoft Edge WebView2 Runtime.
2. As the sharer, choose **Server Relay**, sign in with a site administrator account, and pick a screen or window. For direct mode, select **Start Sharing**.
3. As a viewer, request access from the list of sharers. When there is one relay sharer, the client requests access automatically by default and opens the viewer after approval. Direct mode requires a connection check first.
4. Press Esc to exit the expanded view. The sharer can stop the share from the controls.

> [!WARNING]
> **Browser invitation links grant viewing access.** Anyone with a valid link can join without requesting approval in the channel. Leaving the TS3 channel leaves a standalone browser viewer open. Keep invitation links, tokens, and screenshots containing them private. The SFU processes video without media end-to-end encryption. See the [privacy notes](docs/PRIVACY.md).

## Source and deployment

This repository includes the Windows plugin, companion app, installer, and relay web page. The site login backend, room API implementation, LiveKit deployment, and credentials are separate services. The static page requires those services to relay video.

| Component | Purpose |
| --- | --- |
| [plugin](plugin/) | Native TS3 plugin, channel messages, and local process communication |
| [app](app/) | .NET 8 companion app, WebView2 interface, and direct connection logic |
| [RelayWindow.cs](app/RelayWindow.cs) | Loads the relay page, checks its origin and invitation URL, and shares invitation information with the plugin |
| [relay-web](relay-web/) | Publishes the screen track, subscribes to video, and controls the viewer |
| [scripts](scripts/) | Sets up tools, builds, tests, and packages the client |

Host relay-web and the LiveKit browser SDK (livekit.umd.min.js) under /ts-share/ on the same origin. Implement these POST endpoints and keep signing credentials on the backend.

- `/ts-share/api/create` checks sharer permissions and returns the LiveKit URL, publishing token, and invitation identifier (`url`, `token`, `invite`).
- `/ts-share/api/join` accepts `invite`, validates it and the room capacity, and returns the LiveKit URL and viewer token.
- `/ts-share/api/stop` accepts the session information from room creation, verifies permission, and closes the room.

## Build locally

On Windows x64, prepare Git, the .NET 8 SDK, MinGW-w64, CMake, and Ninja. Run the following in PowerShell from the repository root. Setup attempts to fetch the TS3 Plugin SDK and reports any missing dependencies.

```powershell
.\scripts\setup.ps1
.\scripts\build.ps1
.\scripts\package.ps1
.\scripts\test.ps1
```

Packages are written to `dist/v1.2.5/`. Run `TS3-ScreenShare.exe` to install, or download a prebuilt package from GitHub Releases. Older documentation describing direct-only behavior refers to earlier versions.

## Linux roadmap

A native Linux x86_64 client is planned. It requires porting the TeamSpeak plugin and local process communication, replacing WinForms and WebView2, and verifying screen capture on X11 and Wayland. See the [roadmap](docs/ROADMAP.md).

## License

The source code uses the [MIT license](LICENSE). See the [third-party license list](licenses/THIRD_PARTY_LICENSES.md).
