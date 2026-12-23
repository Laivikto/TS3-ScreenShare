# TS3 ScreenShare

[Linux 候选版安装与配置](app-linux/README.linux.zh.md)

[English](README.md) · 简体中文 · [下载 Windows 安装包](../../releases/latest)

**在 TeamSpeak 3 频道里共享桌面或应用窗口。** Windows x64 · TS3 插件 API 26 · V1.2.5

**项目不提供公共视频转发服务。** 选择「开始共享」可尝试 P2P 直连，双方会获知对方的网络地址。需要服务器转发时，由频道管理员自行部署，其他成员无需租服务器。

## 配置自建转发

1. 向管理员索取可信的 HTTPS 页面地址。共享者和观看者均在「网络设置 → 自建服务器转发」填入同一个地址，例如 `https://relay.example.com/ts-share/`，点击「保存转发地址」。示例域名不可直接使用。
2. 默认地址为空。未配置时不会自动申请观看转发画面，也不会访问项目作者的服务器。清除地址前请结束转发。地址保存在当前用户的本地配置目录，清除地址不会清除站点登录缓存。
3. 管理员需要可运行自定义程序的主机、域名与有效 TLS 证书、HTTPS 网页和登录服务、房间 API、LiveKit SFU 及 WSS 信令。按部署配置开放 HTTPS/WSS 和 WebRTC 媒体端口，确保参与者可以连通。仅有 TS3 语音服或一个 LiveKit 地址无法完成部署。
4. 只信任自己或管理员控制的站点。服务方可以接触视频。旧版用户请升级，旧客户端中的固定地址已停用支持。

## 下载和安装

从 [最新版本的 Assets](../../releases/latest) 下载并运行 `TS3-ScreenShare.exe`。需要 Windows 10 或 11 x64、64 位 TeamSpeak 3.6.x（插件 API 26）和 Microsoft Edge WebView2 Runtime。发布页也提供 `.ts3_plugin`、Windows ZIP 和 SHA-256 校验值。详见[安装说明](docs/INSTALL.md)。

## 画面是怎么传过去的？

插件负责在频道里找到共享者、处理申请和授权。真正的视频由 **WebView2 内的网页**调用 `getDisplayMedia()` 采集。你在系统选择器里选定共享内容，WebRTC 编码并传输连续的视频轨道，观看端解码后用 HTML `<video>` 播放。TS3 语音服务继续处理语音，不承载视频帧。

### 服务器转发 · 主播上传一路

```mermaid
flowchart LR
  A[屏幕或窗口] --> B[WebView2 采集]
  B -->|一路 WebRTC 视频| C[LiveKit SFU]
  C --> D[观众 1]
  C --> E[观众 2]
  C --> F[观众 3]
  C --> G[观众 4]
```

[转发页面](relay-web/page.js) 只发布一条视频轨道，关闭多层编码（simulcast）。每多一名观众，由 SFU 多转发一份。按每路 650 kbps 估算，四人同时看时，主播视频上行约 0.65 Mbps，服务器视频下行合计约 2.6 Mbps，未计协议开销和重传。

| 当前转发设置 | 数值 |
| --- | --- |
| 采集上限 | 1280 × 720，15 帧/秒 |
| 视频编码目标上限 | 650 kbps，实际画质随内容和网络变化 |
| 房间设计容量 | 1 名共享者、最多 4 名观众，人数限制由后端执行 |
| 声音 | 只发画面，语音继续走 TS3 |

### 直接共享 · 每位观众一条连接

```mermaid
flowchart LR
  A[共享者] -->|WebRTC 直连| B[观众 1]
  A -->|WebRTC 直连| C[观众 2]
  A -. 同频道授权和连接协商 .-> T[TS3 插件消息]
  T -. SDP 和 ICE .-> B
  T -. SDP 和 ICE .-> C
```

[直连页面](app/wwwroot/app.js) 为各观众分别建立 RTCPeerConnection，可选共享系统音频。观众越多，共享者需要的上行带宽越大。直连使用 STUN 探测，没有 TURN 兜底。测试连接时对端可能获知你的公网 IP。直连失败时可手动选择服务器转发。

## 怎么使用

1. 双方安装同版插件，启用插件并进入同一 TS3 频道。客户端需要 Microsoft Edge WebView2 Runtime。
2. **共享者**选择「服务器转发」，用网站管理员账号登录并选择共享内容。使用直连时点「开始共享」。
3. **观看者**在共享成员列表中申请观看。频道只有一位转发主播时，默认自动申请，主播同意后打开观看窗口。直连需要先测试连接。
4. 按 Esc 退出铺满模式。共享者点击停止共享结束投屏。

> [!WARNING]
> **浏览器邀请链接相当于观看凭证。** 持有有效链接的人可以绕过频道申请流程直接加入。退出 TS3 频道不会关闭独立浏览器里的观看页面。请勿公开邀请链接、令牌或包含这些内容的截图。服务器模式由 SFU 处理视频，未启用媒体端到端加密。详见[隐私说明](docs/PRIVACY.md)。

## 源码与部署范围

本仓库包含 Windows 插件、辅助程序、安装器和转发网页。**不包含网站登录后端、房间 API 实现、LiveKit 服务部署或密钥。** 单独运行静态页面无法启动转发服务。

| 入口 | 作用 |
| --- | --- |
| [plugin](plugin/) | TS3 原生插件、频道消息与本地进程通信 |
| [app](app/) | .NET 8 辅助程序、WebView2 界面和直连逻辑 |
| [RelayWindow.cs](app/RelayWindow.cs) | 加载投屏页面，校验来源和邀请地址，向插件同步邀请信息 |
| [relay-web](relay-web/) | 发布屏幕轨道、订阅视频、控制观看窗口 |
| [scripts](scripts/) | 环境准备、构建、测试和打包 |

将 relay-web 文件及 LiveKit 浏览器 SDK（livekit.umd.min.js）部署到同源 /ts-share/，并自行实现以下 POST 接口。LiveKit 签名密钥只保留在后端。

- `/ts-share/api/create` 校验主播权限，返回连接地址、发布令牌和邀请标识（url、token、invite）。
- `/ts-share/api/join` 接收 invite，验证邀请及人数，返回 url 和观看令牌。
- `/ts-share/api/stop` 接收创建时的会话信息，验证权限后结束房间。

## 本地构建

在 Windows x64 下准备 Git、.NET 8 SDK、MinGW-w64、CMake 和 Ninja。从项目根目录运行 PowerShell。环境准备脚本会尝试获取 TS3 Plugin SDK，缺失依赖按提示补齐。

```powershell
.\scripts\setup.ps1
.\scripts\build.ps1
.\scripts\package.ps1
.\scripts\test.ps1
```

打包输出在 `dist/v1.2.5/`，安装入口为 `TS3-ScreenShare.exe`。预编译安装包可在 GitHub Releases 下载。历史文档中的「仅直连」说明适用于旧版直连功能。

## Linux 计划

计划推出原生 Linux x86_64 客户端。需要移植 TeamSpeak 插件和进程通信，替换 WinForms 与 WebView2，并验证 X11 与 Wayland 的屏幕捕获。详见[路线图](docs/ROADMAP.md)。

## 许可

项目代码采用 [MIT](LICENSE)。第三方组件见[许可清单](licenses/THIRD_PARTY_LICENSES.md)。