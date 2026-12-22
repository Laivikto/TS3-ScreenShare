# TS3 ScreenShare Linux 版

[English](README.linux.md) · 简体中文

**在 TeamSpeak 3 频道里共享桌面或应用窗口。** Debian 12 x86_64 · TS3 插件 API 26 · v1.2.4

Linux 版沿用与 Windows 版相同的原生 TS3 插件、网页界面和直连/中转两种传输方式。直连模式通过 TS3 插件消息交换信令，不需要独立信令服务器。

## 与 Windows 版的差异

| 组件 | Windows | Linux |
| --- | --- | --- |
| 插件 | `TS3ScreenShare_win64.dll`，Named Pipe 通信 | `libTS3ScreenShare_linux64.so`，Unix 域套接字 `/tmp/ts3ss-<uid>/s-<ts3pid>.sock`，每个 TS3 实例独立 |
| 辅助程序 | .NET 8 WinForms + WebView2 | Electron，复用同一份 `app/wwwroot` 前端 |
| 系统声音 | 支持（WebView2 采集） | 本版本暂不支持。界面隐藏音频选项，仅共享画面，语音仍由 TeamSpeak 承载 |
| 采集后端 | WebView2 | X11，或经 `xdg-desktop-portal` 与 PipeWire 的 Wayland |
| 权限 | Windows 系统权限模型 | 默认拒绝摄像头、麦克风与页面读取剪贴板；仅允许用户在自有界面发起屏幕/窗口采集 |
| 安装方式 | 安装程序与维护工具 | `.deb` 包加插件安装/升级/修复/卸载脚本与桌面入口 |

## 安装、升级与修复

获取 `ts3-screenshare_1.2.4-1_amd64.deb` 后，在终端进入其所在目录安装；依赖的 GTK、NSS 等运行库会自动补齐：

```bash
sudo apt install ./ts3-screenshare_1.2.4-1_amd64.deb
```

Wayland 桌面需要可用的桌面门户和 PipeWire（KDE Plasma 与 GNOME 通常已预装）：

```bash
sudo apt install xdg-desktop-portal xdg-desktop-portal-kde pipewire wireplumber
# 或：sudo apt install xdg-desktop-portal-gtk
```

把插件装进要共享屏幕的那个用户的 TS3 客户端。用该普通用户执行，不要加 `sudo`；也可以在应用菜单点击 **安装 TS3 ScreenShare 插件**：

```bash
ts3-screenshare-install-plugin
```

脚本行为：

- 拒绝以 root 运行；当前用户的 TeamSpeak 3 正在运行时拒绝替换。请先从 `Connections → Quit` 完全退出。
- 首次安装只安装文件，不显示备份路径。已有插件时先备份到 `~/.ts3client/TS3ScreenShare-backups/plugin-<日期>-<时间>-<pid>/`，只保留最近 5 份由本脚本创建的合规备份目录，不删除同目录中的其他文件。
- 插件与图标（`cast.png`、`live.png`）先写入同目录临时文件、校验并原子替换；复制或替换任一环节失败都会恢复旧的插件与图标，并删除本次新建的备份。
- 根据已有文件与内容自动判断为**已安装/升级/修复**：已有不同版本时显示升级；文件与系统包一致时显示修复安装成功；仅缺图标或仅缺插件时补齐后显示修复成功。
- 安装位置：`~/.ts3client/plugins/libTS3ScreenShare_linux64.so`，图标位于 `~/.ts3client/plugins/TS3ScreenShare_linux64/`（可用 `TS3_PLUGINS_DIR` 覆盖插件目录）。

**升级**：先安装新版 `.deb`，完全退出 TS3，再执行 `ts3-screenshare-install-plugin`（或桌面入口）。**修复本地软件包/辅助程序**可执行：

```bash
sudo apt install --reinstall ./ts3-screenshare_1.2.4-1_amd64.deb
```

需要时再运行一次 `ts3-screenshare-install-plugin` 补齐用户插件。重装不删除个人配置、日志、缓存和备份。也可在 TS3 的 `Plugins → TS3 ScreenShare → 插件管理 · 修复安装` 查看引导并重新安装当前用户的插件。

从应用菜单的 **TS3 ScreenShare** 或在终端启动辅助程序：

```bash
/opt/TS3ScreenShare/screenshare
```

## 使用方法

1. 启动辅助程序。TeamSpeak 3 正在运行且插件已加载时，它会自动连接插件套接字。
2. 在 TeamSpeak 3 里连接服务器并进入频道，辅助程序会显示连接信息和频道成员。
3. 共享者在辅助程序中点 **开始共享**，在应用自带的深色选择器中选择屏幕或窗口（Wayland 下由桌面门户弹出选择框），再在预览对话框里点 **开始共享**。
4. 观看者在共享者一行点 **测试连接**，直连测试通过后点 **申请观看**。共享者须在 60 秒内允许，随后视频会在观看窗口打开。
5. 转发默认关闭。启动 TS3 前将 TS3SS_RELAY_HOST 设置为管理员提供的可信 HTTPS 主机名，不含协议和路径。

> [!WARNING]
> **直连模式使用 STUN，没有 TURN 回退。** 连接测试期间对方可能获知你的公网 IP，界面不展示该地址，部分网络无法直连。中转房间的浏览器邀请链接可直接观看，无需频道内审批；请勿外泄链接、令牌和包含它们的截图。SFU 处理视频时没有媒体端到端加密。详见[隐私说明](../docs/PRIVACY.md)。

## 权限、隐私与后台行为

- 摄像头与麦克风默认拒绝：页面请求的 `getUserMedia`（音频、视频或两者）都被拒绝。屏幕采集使用 `getDisplayMedia`，只接受当前应用主窗口的主帧发起、仅视频且不含音频的请求；观看页与其他窗口不能调用采集。
- 仅自有的主界面、中转壳和中转门户窗口可请求自动播放、全屏、受控的剪贴板写入等权限；页面读取剪贴板（含远程中转页）默认拒绝。邀请密钥不会写入日志，诊断内容脱敏；保留 `contextIsolation`、渲染进程沙箱与默认 HTTPS 证书校验，不向页面暴露 Node.js。
- 只有用户选择来源并再次点击 **开始共享** 才建立采集；取消或关闭选择器会释放缩略图与采集请求。停止观看、停止共享或关闭窗口会释放对应 PeerConnection、音视频轨道、编码/解码资源与定时器。
- 同一用户只保留一个手动辅助程序实例；再次启动会唤起已有窗口。插件按 TS3 PID 使用独立的 socket 与 `/tmp/ts3ss-<uid>/helper-<ts3pid>.lock`，退出或异常时清理自己的锁与套接字。
- 手动启动未发现 socket 时仅在窗口启动后的 30 秒内自动发现（0.5、1、2、3 秒退避）；超过窗口停止轮询，重新聚焦窗口时才会再试一轮。陈旧 socket 导致连接失败时沿用同一截止时间与指数退避，不会无限重连。后台日志记录停止原因。
- 由 TS3 插件菜单/热键/收到共享邀请自动拉起的辅助程序（`--pipe … --ts3pid … --background`）每 2 秒检查对应 TS3 进程；TS3 退出后自动关闭辅助程序并释放锁。插件通道中断后先等待 1.5 秒重连，重连失败或 3 秒超时退出；维护（修复/卸载）流程进行中时保留窗口以完成引导。手动启动的辅助程序在插件暂时断开后按上述 30 秒窗口重新发现。
- 资源实测与未测项见仓库外交付的 V1.2.4 测试报告；不同硬件、桌面与显卡下的占用会不同。

## 卸载与维护

可在 TS3 的 `Plugins → TS3 ScreenShare → 插件管理 · 卸载插件` 查看图形引导，或使用应用菜单 **卸载 TS3 ScreenShare 插件**，也可在终端执行以下顺序：

1. 保存工作并完全退出 TeamSpeak 3（`Connections → Quit`，不是只关闭窗口）。辅助程序不会强制结束 TS3。
2. 在终端运行下面的命令并输入 `y` 确认；图形入口会弹出确认框。取消（退出码 3）不改动任何文件。脚本会再次检测 TS3 是否仍在运行，并拒绝 root。

   ```bash
   ts3-screenshare-uninstall-plugin
   ```

   它只删除本插件的 `libTS3ScreenShare_linux64.so`、`cast.png`、`live.png`，且仅当图标目录为空时才移除该目录；不会递归删除目录。配置、日志、缓存、备份与其他 TS3 插件全部保留。已确认的自动化场景才使用 `--yes`。
3. 可选：移除辅助程序、系统插件副本与桌面入口。此步不会删除个人配置、日志、缓存或备份：

   ```bash
   sudo apt remove ts3-screenshare
   ```
4. 可选：确认不再需要后手动清除个人数据：

   ```bash
   rm -rf ~/.config/TS3ScreenShare ~/.cache/TS3ScreenShare ~/.config/ts3-screenshare ~/.ts3client/TS3ScreenShare-backups
   ```

只卸载插件并保留配置后，可随时重新安装本地 `.deb` 并运行 `ts3-screenshare-install-plugin` 恢复。修复安装不会删除配置、日志与备份。

## 数据与配置位置

| 内容 | 路径 |
| --- | --- |
| 配置 | `~/.config/TS3ScreenShare/config.json`（`TS3SS_DATA_DIR` 可覆盖目录） |
| 日志 | `~/.config/TS3ScreenShare/logs/helper.log`（超过 2 MB 轮转为 `helper.log.1`）；插件日志位于 TS3 配置目录的 `TS3ScreenShare/logs/` |
| 本地缓存 | `~/.cache/TS3ScreenShare`（`TS3SS_LOCAL_DATA_DIR` 可覆盖目录） |
| Electron 缓存 | `~/.config/ts3-screenshare` |
| 插件套接字与运行锁 | `/tmp/ts3ss-<uid>/s-<ts3pid>.sock`、`helper-<ts3pid>.lock`（退出时清理） |
| 插件旧版本备份 | `~/.ts3client/TS3ScreenShare-backups/plugin-<日期>-<时间>-<pid>/`（最多 5 份） |

插件在需要发送命令（TS3 插件菜单项、快捷键或收到共享邀请）且辅助程序未连接时，自动启动 `/opt/TS3ScreenShare/screenshare --pipe <socket> --ts3pid <pid> --background`。日常请从应用菜单启动。

## 本地构建

Debian 12 上的构建依赖：

```bash
sudo apt install build-essential cmake ninja-build pkg-config nodejs npm
```

仓库需要在 `third_party/ts3sdk/include` 下放置官方 TS3 插件 SDK 头文件（已被 Git 忽略）：

```bash
git clone https://github.com/teamspeak/ts3client-pluginsdk third_party/ts3sdk
```

1. 编译插件：

   ```bash
   cmake -S . -B build -G Ninja -DCMAKE_BUILD_TYPE=Release
   cmake --build build --parallel
   # 产物：build/bin/libTS3ScreenShare_linux64.so
   ```

2. 安装 Electron 依赖并打包：

   ```bash
   cd app-linux
   npm ci --no-audit --no-fund            # 下载 Electron 需要访问 github.com
   ./build-deb.sh                          # 产物：dist/ts3-screenshare_1.2.4-1_amd64.deb 与 .sha256
   ```

3. 不打包，直接以开发模式运行：

   ```bash
   npm run prepare-web
   npm start        # 以 root 运行时使用 npm run start:root（附加 --no-sandbox）
   ```

版本号由仓库根目录 `CMakeLists.txt` 的 `project(... VERSION)` 生成给插件与 Linux 辅助程序配置；`package.json` 同步声明 `1.2.4`。TS3 插件消息协议版本独立于应用版本号。

## 故障排查

- **安装或升级被拒绝**：请先完全退出 TeamSpeak 3，不能在插件被加载时替换共享库；脚本也拒绝以 root 运行，因为插件要装进 TS3 用户自己的主目录。
- **插件没有连上**：确认 TeamSpeak 3 已在 设置 → 插件 中加载插件，并且插件与辅助程序以同一用户运行（套接字目录取决于 uid）。手动启动时若不连接，查看 `helper.log` 是否记录了 30 秒后发现窗口结束；可点击窗口重新聚焦或从插件菜单重新打开。
- **Wayland 下无法选择屏幕**：确认 `xdg-desktop-portal` 与对应桌面实现（KDE/GNOME）正在运行；首次采集时桌面会弹出确认框。
- **权限被拒绝或选择器无来源**：摄像头/麦克风与页面读取剪贴板被拒绝是设计行为；屏幕采集只允许从主界面的 **开始共享** 发起。
- **提示 SUID sandbox 错误**：`.deb` 已为 `chrome-sandbox` 设置 setuid。若手动复制了文件，执行 `sudo chown root:root chrome-sandbox && sudo chmod 4755 chrome-sandbox`。
- **以 root 运行辅助程序**：需手动加 `--no-sandbox`（`/opt/TS3ScreenShare/screenshare --no-sandbox`）；以 root 运行时插件自动拉起辅助程序也会附带该参数。仅建议调试时使用，日常请用普通用户运行。

## 已知限制

- 本版本不支持采集系统声音，仅共享画面，语音仍由 TeamSpeak 承载。
- Linux 与 Windows 客户端使用同一套 TS3 信令协议；代码层已兼容两端的插件文件名，但本次 V1.2.4 的实机环境仍只有 Debian 12 X11 虚拟显示与单个 TS3 服务器，未完成 Windows↔Linux 实机双向投屏与真实 Wayland 桌面采集验证。
- 中转邀请链接（`#watch=...`）由中转网页处理，频道审批需要中转服务器配合校验；Linux 打包不会改变服务器行为。中转房间 1 主播 + 4 观看者、真实服务器转发与 4 人同时观看未在本地测试环境验证，需要服务端配合的项另行列出。
- 转发失败只提示错误，不自动回落直连；Linux 摄像头/麦克风在辅助程序中始终禁用。

## 许可

项目代码采用 [MIT 许可](../LICENSE)。第三方组件见[许可清单](../licenses/THIRD_PARTY_LICENSES.md)。
