# TS3 ScreenShare Linux 版

[English](README.linux.md) · 简体中文

**在 TeamSpeak 3 频道里共享桌面或应用窗口。** Debian 12 x86_64 · TS3 插件 API 26 · v1.2.3

Linux 版沿用与 Windows 版相同的原生 TS3 插件、网页界面和直连/中转两种传输方式。直连模式通过 TS3 插件消息交换信令，不需要独立信令服务器。

## 与 Windows 版的差异

| 组件 | Windows | Linux |
| --- | --- | --- |
| 插件 | `TS3ScreenShare_win64.dll`，Named Pipe 通信 | `libTS3ScreenShare_linux64.so`，Unix 域套接字 `/tmp/ts3ss-<uid>/s-<ts3pid>.sock`，支持多个 TS3 实例 |
| 辅助程序 | .NET 8 WinForms + WebView2 | Electron，复用同一份 `app/wwwroot` 前端 |
| 系统声音 | 支持（WebView2 采集） | 本版本暂不支持。界面隐藏音频选项，仅共享画面，语音仍由 TeamSpeak 承载 |
| 采集后端 | WebView2 | X11，或经 `xdg-desktop-portal` 与 PipeWire 的 Wayland |
| 安装方式 | 安装程序与维护工具 | `.deb` 包加插件安装/卸载命令 |

## 安装

构建或获取 `ts3-screenshare_1.2.3-1_amd64.deb` 后安装，依赖的 GTK、NSS 等运行库会自动补齐。

```bash
sudo apt install ./ts3-screenshare_1.2.3-1_amd64.deb
```

Wayland 桌面需要可用的桌面门户和 PipeWire（KDE Plasma 与 GNOME 通常已预装）：

```bash
sudo apt install xdg-desktop-portal xdg-desktop-portal-kde pipewire wireplumber
# 或：sudo apt install xdg-desktop-portal-gtk
```

把插件装进要共享屏幕的那个用户的 TS3 客户端。用该普通用户执行，不要加 `sudo`：

```bash
ts3-screenshare-install-plugin
```

脚本会拒绝以 root 运行，也会拒绝在同一用户正在运行 TeamSpeak 3 时替换文件。已有插件会备份到 `~/.ts3client/TS3ScreenShare-backups/<时间戳>/`（保留最近 5 份）；新文件先写入临时文件并校验，再原子替换 `~/.ts3client/plugins/libTS3ScreenShare_linux64.so`；插件图标安装到 `~/.ts3client/plugins/TS3ScreenShare_linux64/`。任一环节失败会自动恢复旧文件。重复执行即可升级或修复安装。应用菜单中同时提供图形入口「安装 TS3 ScreenShare 插件」。

从应用菜单的 **TS3 ScreenShare** 或在终端启动辅助程序：

```bash
/opt/TS3ScreenShare/screenshare
```

## 使用方法

1. 启动辅助程序。TeamSpeak 3 正在运行且插件已加载时，它会自动连接插件套接字。
2. 在 TeamSpeak 3 里连接服务器并进入频道，辅助程序会显示连接信息和频道成员。
3. 共享者在辅助程序中点 **开始共享**，选择屏幕或窗口（Wayland 下由桌面门户弹出选择框），再在预览对话框里点 **开始共享**。
4. 观看者在共享者一行点 **测试连接**，直连测试通过后点 **申请观看**。共享者须在 60 秒内允许，随后视频会在观看窗口打开。
5. 使用服务器转发时，在辅助程序中点 **服务器转发**。中转窗口加载 `https://laivikto.online/ts-share/`，每个房间支持 1 位主播和最多 4 位观看者。

> [!WARNING]
> **直连模式使用 STUN，没有 TURN 回退。** 连接测试期间对方可能获知你的公网 IP，部分网络无法直连。中转房间的浏览器邀请链接可直接观看，无需频道内审批；请勿外泄链接、令牌和包含它们的截图。SFU 处理视频时没有媒体端到端加密。详见[隐私说明](../docs/PRIVACY.md)。

## 卸载与维护

```bash
# 移除 TS3 插件与图标（以 TS3 所在用户执行；配置、日志与
# ~/.ts3client/TS3ScreenShare-backups 会保留）
ts3-screenshare-uninstall-plugin

# 卸载 deb 包
sudo apt remove ts3-screenshare

# 可选：移除配置、日志与缓存
rm -rf ~/.config/TS3ScreenShare ~/.cache/TS3ScreenShare ~/.config/ts3-screenshare
```

## 数据与配置位置

| 内容 | 路径 |
| --- | --- |
| 配置 | `~/.config/TS3ScreenShare/config.json`（`TS3SS_DATA_DIR` 可覆盖目录） |
| 日志 | `~/.config/TS3ScreenShare/logs/helper.log`（超过 2 MB 轮转为 `helper.log.1`） |
| 本地缓存 | `~/.cache/TS3ScreenShare`（`TS3SS_LOCAL_DATA_DIR` 可覆盖目录） |
| Electron 缓存 | `~/.config/ts3-screenshare` |
| 插件套接字 | `/tmp/ts3ss-<uid>/s-<ts3pid>.sock` |

套接字由插件创建。当插件需要向辅助程序发送命令（TS3 插件菜单项、快捷键或收到共享邀请）且辅助程序未连接时，插件会自动启动 `/opt/TS3ScreenShare/screenshare --pipe <socket> --background`。日常请从应用菜单启动；手动启动的辅助程序也会自动发现最新的套接字。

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
   npm install --no-audit --no-fund    # 下载 Electron 需要访问 github.com
   ./build-deb.sh                      # 产物：dist/ts3-screenshare_1.2.3-1_amd64.deb
   ```

3. 不打包，直接以开发模式运行：

   ```bash
   npm run prepare-web
   npm start        # 以 root 运行时使用 npm run start:root（附加 --no-sandbox）
   ```

## 故障排查

- **安装或升级被拒绝**：请先完全退出 TeamSpeak 3，不能在插件被加载时替换共享库；脚本也拒绝以 root 运行，因为插件要装进 TS3 用户自己的主目录。
- **插件没有连上**：确认 TeamSpeak 3 已在 设置 → 插件 中加载插件，并且插件与辅助程序以同一用户运行（套接字目录取决于 uid）。
- **Wayland 下无法选择屏幕**：确认 `xdg-desktop-portal` 与对应桌面实现（KDE/GNOME）正在运行；首次采集时桌面会弹出确认框。
- **提示 SUID sandbox 错误**：`.deb` 已为 `chrome-sandbox` 设置 setuid。若手动复制了文件，执行 `sudo chown root:root chrome-sandbox && sudo chmod 4755 chrome-sandbox`。
- **以 root 运行辅助程序**：需手动加 `--no-sandbox`（`/opt/TS3ScreenShare/screenshare --no-sandbox`）；以 root 运行时插件自动拉起辅助程序也会附带该参数。仅建议调试时使用，日常请用普通用户运行。

## 已知限制

- 本版本不支持采集系统声音，仅共享画面，语音仍由 TeamSpeak 承载。
- Linux 与 Windows 客户端使用同一套 TS3 信令协议，但本次发布的本地测试环境未实测跨系统互通。
- 中转邀请链接（`#watch=...`）由中转网页处理，频道审批需要中转服务器配合校验；Linux 打包不会改变服务器行为。

## 许可

项目代码采用 [MIT 许可](../LICENSE)。第三方组件见[许可清单](../licenses/THIRD_PARTY_LICENSES.md)。