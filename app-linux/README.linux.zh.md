# TS3 ScreenShare Linux 版（V1.2.5 候选）

[English](README.linux.md) · [更新记录](../CHANGELOG.md) · [隐私说明](../docs/PRIVACY.md) · [自建转发接口约定](../docs/RELAY_SELF_HOSTING.md)

本项目为 TeamSpeak 3 增加屏幕共享。本目录包含 Linux 辅助程序：原生 TS3 插件（`libTS3ScreenShare_linux64.so`，API 26）、复用 `app/wwwroot` 的 Electron 应用，以及 x86_64 Debian 安装包。

> [!IMPORTANT]
> V1.2.5 是 Linux 预发布候选。**不提供公共转发服务器，也不内置 LiveKit 后端**。直连 P2P 不需要转发服务器；服务器转发需要管理员自行部署兼容的 HTTPS 站点及 LiveKit。Linux 首版仅共享画面，不采集或发送系统声音。

## 安装与启动

```bash
sudo apt install ./ts3-screenshare_1.2.5-1_amd64.deb
ts3-screenshare-install-plugin   # 用运行 TS3 的普通桌面用户执行，不要加 sudo
```

软件包把程序安装到 `/opt/TS3ScreenShare`，命令安装到 `/usr/bin`，桌面入口安装到 `/usr/share/applications`；不会自动改任何用户的插件目录。再次执行安装命令可升级或修复当前用户插件。升级前把原有插件和图标保存到 `~/.ts3client/TS3ScreenShare-backups/plugin-YYYYMMDD-HHMMSS-pid`，仅保留最新五份符合此命名的备份，不删除无关文件。失败后逐文件核对并回滚；若回滚无法验证，会保留最后有效备份并显示恢复路径。脚本另行拒绝 root、拒绝在 TS3 运行时替换，并限制备份轮转为 POSIX sh 兼容实现。

先启动 TeamSpeak 3，在 Plugins 中启用 TS3 ScreenShare，再从应用菜单或插件菜单打开。插件需要发命令时可自动拉起辅助程序（`--pipe`）；手动启动时发现 `/tmp/ts3ss-<uid>/` 下最新的私有 Socket。无需 root；仅测试时以 root 运行须手动追加 `--no-sandbox`，插件只在 UID 为 0 时附加此参数。

## 使用屏幕共享

### 直连 P2P

共享者点击“开始共享”→ “选择屏幕或窗口”，在内置选择器中选定来源、查看预览后点击“开始共享”；关闭选择器会释放缩略图，不选定并确认不会采集。观看者在同频道成员中找到共享者，先“测试连接”，再“申请观看”；共享者点击“允许观看”后接收画面。1 名共享者最多供 4 名观看者观看，第 5 名由容量规则拒绝。视频采用 TS3 插件消息（TSS1）交换发现、授权、SDP/ICE，WebRTC 媒体使用 DTLS-SRTP；用公共 STUN 发现候选，不使用 TURN。对端可能获知彼此的局域网/公网地址，NAT 受限时可能失败。直连测试/申请是独立手动入口；失败时不会自动改用服务器转发。

### 自建服务器转发（可选）

默认关闭，不需要任何作者提供的服务器。进入“网络设置 → 自建服务器转发 · 可选”，填写可信 HTTPS 站点根地址或 `/ts-share/` 地址，点击“保存转发地址”。主机名支持标准 HTTPS 端口或合法自定义 TLS 端口；`https://relay.example.com` 会规范化为 `https://relay.example.com/ts-share/`。拒绝 HTTP/FTP、URL 内置账号密码、查询串、片段、其他路径、IPv4/IPv6 字面量、异常端口、混淆标签、数字顶级域等。`https://relay.example.com/ts-share/` 只是格式占位符，不会默认访问。

未配置时点击服务器转发或申请观看会进入网络设置；未配置不会打开转发页、预连接、自动申请或自动跟随邀请。应用层只在用户实际使用转发时访问已保存站点，并附加了 Chromium `disable-background-networking` 开关。但本候选在小样本实测中发现 Electron 网络服务仍可能建立与转发无关的 TLS 连接，故不能声明整机零出站；严格隔离需管理员使用防火墙/网络命名空间。保存采用同目录临时文件 fsync + rename 的原子写入，失败保留旧值并报错；无效输入不改旧值。重启后恢复已保存值。清除立即关闭转发窗口并写回空值。

修改/清除地址会失效旧站点的权限处理器、监听、捕获绑定及该规范化 origin 的 Cookie/本地存储/缓存，不影响其他站点。正在投屏、观看、共享发现或等待审批时禁止改址，需先结束/取消。Windows↔Linux 设置协议发送 `relay_config {url,saved,error}`，前端改址前通过 `relay_activity` 通知主机。Linux 自建地址独立保存在设置文件；Windows 使用自己的 relay-url 文件；两端都忽略/不迁移旧的固定服务器默认值。画质、自定义参数、界面语言等个人设置保留。

邀请只表达“已配置站点 + #watch=32 位[A-Za-z0-9_-] 标识”；插件不广播转发网址、Cookie、登录令牌或密码。观看窗口只能访问配置站点的 exact 邀请、不得被重定向到其他站点/其他邀请；共享者可访问配置的转发页及同源登录页。**#watch 本身是后端的持有即可用的能力，应用内批准不是链接强授权**：请由后端签发短期、可撤销、限席位邀请。转发/页面/后端/LiveKit 需管理员准备，详见[接口约定](../docs/RELAY_SELF_HOSTING.md)；只有 TS3 语音机、一个 IP 或一个裸 LiveKit WSS 地址不够。普通成员不需要服务器密码；共享者在其站点完成自己的登录。中继运营方可见视频流，转发非端到端加密也非匿名。Linux 不提供系统音频选项。

## 权限、安全与隔离

- 界面从安全注册的 `app://ts3ss/` 加载；仅本地主窗口主帧可修改设置，插件/远程数据均当作不可信输入。
- 保持沙箱、contextIsolation、无 Node 集成；只通过窄 contextBridge/IPC 通信。远程窗口使用最小 preload，拒绝新窗口/WebView/远程 Node/DevTools 等。
- 摄像头/麦克风 `media` 请求、媒体权限检查及剪贴板读取一律拒绝；`display-capture` 仅受控本地主帧可请求，处理器由用户亲自选源且 video=true、audio=false。权限检查独立判断受控 WebContents；自动播放仅受控本地 UI 可请求。剪贴板净化写入仅本地可信页，保留 TLS 校验。
- 每个规范化 origin 用 SHA-256 派生的独立持久 session 分区；导航/重定向、子帧、权限、IPC、捕获/preload 绑定当前站点和角色。共享者仅配置页及同源登录路径，观看者只 exact watch。跨站跳转/改邀请被阻止，改址撤销旧站权限并清缓存。
- 日志对转发 URL、邀请/token 参数、JWT、密码类 JSON 脱敏。普通诊断值来自真实媒体统计，不打印 SDP/凭据。具体数据流见[隐私说明](../docs/PRIVACY.md)。

## 后台生命周期与维护

同一用户仅一个辅助程序；同一 TS3 PID 使用独占实例锁。未运行 TS3 时自动发现最多持续 30 秒，陈旧 Socket 连接失败按剩余窗口指数退避（上限 3 秒），不会每次失败重置截止时间。插件拉起的辅助程序监视 TS3/cmd 和重连，TS3退出或重连失败后退出并释放锁与定时器；窗口空闲停止轮询，重新聚焦才再试。正常退出关闭 picker/转发窗口并释放锁。停止共享/观看应释放对应捕获/解码和连接对象；本次候选20次循环及长期对象计数另行说明。

主窗口修复安装/卸载插件由**独立普通用户维护进程**处理（Electron 以 `ELECTRON_RUN_AS_NODE` 启动 detached helper），不在 Electron 主线程跑阻塞确认或长任务。维护进程独立显示确认，提示先完全退出 TS3（Connections → Quit，不是只关窗口），可选“重新检测”，不会强制杀 TS3，也不依赖 TS3/Electron 持续存活。修复/卸载系统包由用户确认后执行，不静默重装或自动 `sudo apt remove`。不要以 root 启动维护。

```bash
ts3-screenshare-install-plugin --gui
ts3-screenshare-uninstall-plugin --gui
ts3-screenshare-uninstall-plugin --yes # 显式非交互确认
sudo apt remove ts3-screenshare
```

`--gui` 必须由 kdialog 或 zenity 给出可判定的确认；二者均缺时用 xmessage/stderr 提示安装工具，绝不把关闭 xmessage 当作同意。取消确认（GUI/终端）返回 3，不改文件。非交互卸载须显式 `--yes`。脚本只删自身插件及插件图标空目录，保留配置、日志、缓存、其他插件和有效备份。`apt remove` 可清理系统程序但默认保留用户数据。

## 文件位置与恢复

- 配置：`~/.config/TS3ScreenShare/config.json`，支持 `TS3SS_DATA_DIR`。配置模式 v2：默认 `relayUrl:""`、`shareAudio:false`、`autoAccept:false`、`maxViewers:3`（范围1..4）、`stunServers:[]`、`locale:"zh-CN"`。白名单只接受画质/自定义参数/共享音频/自定义STUN/连接等待/观看上限/自动接受/语言/主题。旧 TURN/信号字段和旧默认 STUN 不继承；旧版固定转发地址不迁移，清空并持久化；画质/自定义/语言等保留。`save_relay` 不可经通用配置写入绕过校验。
- 日志：`~/.config/TS3ScreenShare/logs/`（helper.log/maintenance.log；helper 超2MB轮转成 .log.1；插件日志在插件旁）。
- 缓存：`~/.cache/TS3ScreenShare`（`TS3SS_LOCAL_DATA_DIR`）；Electron 配置/缓存位于 `~/.config/ts3-screenshare`；站点 session 独立存储。清配置可退出后删除配置 JSON；需要清登录状态可在界面清除/更换地址只清该站点，或手动删整个 Electron 用户数据（会重置应用窗口设置）。
- 插件：`~/.ts3client/plugins/libTS3ScreenShare_linux64.so` 与 `~/.ts3client/plugins/TS3ScreenShare_linux64/{cast,live}.png`。
- 备份：`~/.ts3client/TS3ScreenShare-backups/`。回滚失败时显示的手动恢复备份不要提前删。

## 构建与验证

目标 Debian 12 x86_64。需 `build-essential cmake ninja-build pkg-config git nodejs npm`、Electron 所需图形/音频库与 `third_party/ts3sdk`（官方插件 SDK API 26，经典 32 位 tss1 ABI），按 `package-lock.json` 安装 Electron 38.8.6。

```bash
cmake -S . -B build -G Ninja -DCMAKE_BUILD_TYPE=Release
cmake --build build --parallel
cd app-linux && npm ci --no-audit --no-fund
node scripts/prepare-web.js
node ../tests/unit/linux_relay_v125.cjs
bash build-deb.sh
```

`build-deb.sh` 从根 CMake 读取版本并核对 package.json，组装已编译插件、Electron、辅助命令及桌面入口，校验包内复制的文件与源码一致，生成 `dist/ts3-screenshare_1.2.5-1_amd64.deb` 与 SHA256。`dist/` 与 `*.deb` 不入库。单纯 Node 单测覆盖 URL 验证/规范化、导航/权限规则、session 分区名、迁移、原子失败等；实际平台验收以交付的《实际测试报告》为准，不把单元测试当 GUI/跨平台实测。

## 已知限制（候选版）

- Linux 不采集系统声音，画质设置的音频卡隐藏，协议报告 `audioSupported:false`。
- 本候选实际验证范围需见报告：Wayland 截图门户、Windows↔Linux 实时投屏、真实自有 LiveKit 转发、4 观看者及第5拒绝、连续20次切换/长时间泄漏等，如报告标“未测试”即尚未完成。
- 转发后端、页面、LiveKit、邀请授权由运营者自备；`#watch=` 后端授权语义、失败不静默回退直连、消息过滤/开发者工具限制等边界不冒充强安全保证。
- 不改 Windows 辅助程序源码，不动 Windows V1.2.2 正式发布资产；与 Windows 的协议只做源码静态核对或兼容设计，不声称已跨系统实测。
