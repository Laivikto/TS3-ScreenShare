# 隐私与安全说明

## V1.2.2 服务器转发

选择服务器转发后，插件只打开用户自行配置的 HTTPS 投屏站点，默认未配置。请向可信的频道管理员索取地址。屏幕视频上传至 LiveKit 服务转发，未启用媒体端到端加密。网页不采集共享音频。邀请链接相当于观看凭证，持有者可在浏览器中直接加入，无需经过 TS3 频道审批。请勿公开链接或把它放进问题报告。

## 以下为旧版直连模式说明（V1.1.4）

## 数据与网络
- **信令**：仅通过 TS3 插件消息（`TSS1` 定向分片）交换发现、授权、SDP/ICE 候选、连接状态与恢复控制；不使用独立信令服务器。TS3 服务器可见这些信令元数据，但看不到视频媒体内容。
- **媒体**：WebRTC P2P，DTLS-SRTP 端到端加密；不使用 TURN/中继。视频帧不经过 TS3 服务器或任何本项目服务。
- **STUN**：使用公开免费 STUN 节点（Cloudflare、Google、小米 miwifi、哔哩哔哩、Nextcloud、Hot-Chilli、BlackBerry、QQ、wide.net.cn 等）以及用户自定义 STUN；STUN 探测会让这些节点看到本机公网地址（STUN 协议本身所需）。不使用 TURN，不需要任何账号或凭据。
- **WebView2**：保持默认 mDNS 隐藏本地 IP 与默认 IP handling 策略，不关闭安全机制、不修改系统网卡/路由/防火墙。
- **不包含**：广告、遥测、隐藏上传、开机自启、常驻服务、注册表快捷方式。

## 本地数据
- 配置：`%APPDATA%\TS3ScreenShare\config.json`，仅保存白名单字段（画质、自定义画质、共享音频、自定义 STUN、连接等待时间、最大观看人数、自动接受、语言、主题）。不保存 TS3 密码、TURN 凭据或独立信令地址。
- 迁移：旧版配置中的 TURN 地址/用户名/密码、独立信令字段在加载后立即移除并保存清理结果。
- 日志：`%APPDATA%\TS3ScreenShare\logs`（按宿主实现），辅助程序与插件记录必要状态，页面日志经脱敏函数过滤。
- WebView2 用户数据：`%LOCALAPPDATA%\TS3ScreenShare\Cache\WebView2`（V1.1.4 起；V1.1.3 的 `%LOCALAPPDATA%\TS3ScreenShare\WebView2` 及旧 `%APPDATA%\TS3ScreenShare\WebView2` 不再使用，选择删除个人设置时清理）。
- 安装/更新临时文件、日志与旧版本备份：`%LOCALAPPDATA%\TS3ScreenShare\Temp`、`Logs\install-YYYYMMDD.log`、`Backups\pre-<版本>-<时间>`；备份不会自动删除，可由用户手动清理。
- 独立维护程序：`%LOCALAPPDATA%\TS3ScreenShare\Maintenance\TS3-ScreenShare.exe`（安装/更新时部署；不创建快捷方式、不自启、不常驻；卸载时按正常流程清理）。
- 卸载注册信息：`HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\TS3ScreenShare`（仅当前用户，包含显示名、版本、图标、安装位置、卸载/修改命令、估计大小、安装日期；卸载成功后删除）。
- 安装清单：`%LOCALAPPDATA%\TS3ScreenShare\installed.json`（记录插件根目录、版本、安装时间、维护程序路径、文件数量；卸载时删除）。
- 安装维护程序仅以普通用户权限（`asInvoker`）写入当前用户插件目录、上述用户目录与 HKCU 卸载项；不写 TS3 其它插件、不写系统目录、不写 HKLM、不修改安全软件/系统安全策略。若 EXE 位于 Low 完整性标签目录，程序只提示复制到普通目录运行，不绕过完整性机制。
- 本地安装日志可能包含真实用户路径；错误对话框“复制诊断报告”会自动脱敏后才进入剪贴板。

## 诊断报告与日志脱敏
诊断报告（网络设置/网络诊断 → 复制诊断报告）不写入：
- 完整公网/局域网 IP 地址；
- SDP 全文、ICE 候选地址、ICE ufrag/pwd/fingerprint；
- TURN/信令凭据、Token、SID/UID/reqId/peer；
- TS3 服务器名、频道名、成员昵称；
- Windows 用户名（如 `C:\Users\<name>` 会被替换）。
报告包含：版本、平台组件版本、插件通道状态、信令/Trickle 模式、STUN 域名与可用状态、候选数量统计、ICE 状态/路径类型/RTT/帧率/丢包、恢复历史、最终原因 code 与脱敏事件。`net-core.js` 的 `redactSensitive` 对日志事件统一过滤；插件日志不打印 SDP/凭据原文。

## 权限与授权
- 屏幕采集由本机用户主动选择源并点击“开始共享”后才启动；远程消息不能启动本机采集或摄像头/麦克风（本程序不申请摄像头/麦克风权限，默认拒绝无关权限）。
- 观看授权由共享者确认（或自动接受设置）；按客户端 UID 记住已授权用于重连，不重复弹窗；被移除的客户端被阻止重新进入。
- 插件只信任 TS3 SDK 回调提供的身份与频道信息，并验证同服务器/同频道/会话对端；信令只定向发送给已批准会话。
- 本地 Named Pipe 仅当前用户与 SYSTEM 可访问。

## 第三方
第三方组件与许可见 `licenses/THIRD_PARTY_LICENSES.md`。V1.1.2 起不再包含独立信令服务器或 Node 运行时依赖；V1.1.4 不包含 TURN 或中继服务。
