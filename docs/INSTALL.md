## Windows V1.2.5 转发设置

项目不提供公共转发。共享者和观看者在网络设置中保存同一个可信 HTTPS 站点。管理员需要自建 HTTPS 转发页、登录和房间 API、LiveKit SFU、WSS 信令及 WebRTC 媒体端口。直连无需自建服务，但会向对方暴露网络地址。

## V1.2.2 服务器投屏

共享者和观看者安装同版插件，连接同一 TS3 频道。共享者点「服务器转发」登录并选择屏幕。频道只有一位转发主播时，默认自动申请，主播允许后自动打开观看窗口。在首页可关闭自动申请。多位主播时到共享成员列表选择。蓝色耳机屏幕表示启用插件，绿色电脑表示正在投屏。观看时点击「还原窗口」或按 Esc 退出铺满模式。

每个转发房间最多 1 位主播和 4 位观众。复制链接供浏览器直接观看时，持链接者可直接加入，请仅发给授权的人。插件离开频道会关闭观看窗口。直接用浏览器打开的链接独立于 TS3 频道。

# 使用说明（V1.2.1）

双方均须更新至 V1.2.1，并在同一个 TS3 频道。观看者先点「测试连接」，通过后点「申请观看」。共享者须在测试通过后的 60 秒内允许，才会发送画面和已启用的系统声音。拒绝、超时或离开频道会关闭连接，重建连接需重新申请。直连测试期间对方就可能从网络流量获知你的公网 IP，界面不展示该地址。部分网络无法直连。仅在服务商允许插件信令时使用。

## 系统要求
- Windows 10/11 x64。
- TeamSpeak 3 客户端 3.6.x（64 位，插件 API 26）。32 位 TS3 不支持，程序会明确提示，不会安装不兼容 DLL。
- Microsoft Edge WebView2 Runtime（用于共享界面/WebRTC；缺失时主界面会提示“缺少 Microsoft Edge WebView2 Runtime”并提供“获取 WebView2 Runtime（官方页面）”入口）。安装器本身不启动 WebView2。
- 普通用户权限即可，不需要管理员、不需要 UAC 提权、不修改系统权限/安全策略、不关闭安全软件。

## 唯一推荐文件
`TS3-ScreenShare.exe`（V1.2.1，安装维护程序 1.2.1.0，单文件）：
- 内嵌 TS3 原生插件 DLL、ScreenShare 辅助程序（自包含 .NET 8 + WebView2 组件/HTML/CSS/JS/默认配置模板）、安装文件清单与 SHA256 校验数据、第三方许可证。
- 可放在桌面、下载目录、C:/E: 普通目录、中文/空格路径；不依赖同级文件；不依赖当前工作目录；不需要手动解压/复制/改环境变量/运行 PowerShell/改注册表。
- 不写注册表服务/启动项/计划任务，不安装常驻服务；安装器关闭后不保留后台进程（维护程序副本仅在安装/更新/修复/卸载时由用户主动运行）。

## 目录约定
| 内容 | 路径 |
|---|---|
| TS3 插件目录（默认） | `%APPDATA%\TS3Client\plugins` |
| 插件 DLL | `%APPDATA%\TS3Client\plugins\TS3ScreenShare_win64.dll` |
| 辅助程序目录 | `%APPDATA%\TS3Client\plugins\TS3ScreenShare\` |
| 个人配置/日志 | `%APPDATA%\TS3ScreenShare\`（`config.json`、`logs\`） |
| 临时文件 | `%LOCALAPPDATA%\TS3ScreenShare\Temp\` |
| 缓存（WebView2 用户数据） | `%LOCALAPPDATA%\TS3ScreenShare\Cache\WebView2\` |
| 安装维护日志 | `%LOCALAPPDATA%\TS3ScreenShare\Logs\` |
| 版本备份 | `%LOCALAPPDATA%\TS3ScreenShare\Backups\pre-<版本>-<时间>\` |
| 独立维护程序 | `%LOCALAPPDATA%\TS3ScreenShare\Maintenance\TS3-ScreenShare.exe` |
| 安装清单 | `%LOCALAPPDATA%\TS3ScreenShare\installed.json` |
| 当前用户卸载入口 | `HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\TS3ScreenShare` |

不写死用户名/盘符；不默认写 `Program Files`、`Program Files (x86)`、`Windows`、`HKLM`。自动检测 TS3 默认/自定义安装目录、注册表、运行中的 64 位 TS3 进程、`TS3_CONFIG_DIR` 自定义配置目录、便携版可写 `plugins` 目录；支持在高级选项中“更改目录…”手动选择并记住（保存在 `%LOCALAPPDATA%\TS3ScreenShare\manager-target.txt`）。

## 首次安装
1. 双击 `TS3-ScreenShare.exe`。
2. 主界面显示三项状态：
   - TeamSpeak 3：已检测到 / 未检测到 / 32 位（不支持）
   - 屏幕共享插件：尚未安装 / 已安装 Vx / 可更新 / 需要修复 / 版本较新不降级
   - 安装环境：检测正常 / 缺少 WebView2 / 当前程序为低完整性级别 / 目录或文件操作受限 / 无法确认
3. 点击 **一键安装**。实际流程：检测 TS3 → 检测版本/已有安装/目标路径 → 真实文件操作能力检测 → 检查磁盘空间 → 检查 DLL/辅助程序占用 → 解压到 `Temp` → SHA256/版本/x64 PE/默认配置校验 → 旧版本备份（更新时）→ 在目标卷准备暂存目录 → 部署插件 DLL 与辅助程序 → 部署独立维护程序 → 写入当前用户卸载入口与安装清单 → 安装后完整性验证 → 清理临时目录 → 显示结果。
4. 安装成功后界面显示“已安装 V1.2.0”，主按钮变为 **启动 TS3**，并提供 **修复安装**、**卸载插件**。若安装时 TS3 正在运行，请重启 TS3 以加载插件。

### 状态与按钮
- 未安装：**一键安装**。
- 检测到旧版本（例如 V1.1.3）：**立即更新**，保留画质/自定义分辨率/帧率/码率/系统声音/网络/界面/自定义 STUN 等个人设置。
- 当前版本：**启动 TS3**、**修复安装**、**卸载插件**。
- 安装版本较新：提示当前版本较新，禁止静默降级，仅允许卸载/清理。
- 文件缺失或损坏、仅有残留入口：**一键修复**或卸载清理。

### 文件占用与等待（不强杀 TS3）
- 若检测到 TS3 正在加载插件 DLL、DLL/辅助程序被占用：显示“屏幕共享插件正在使用中，请退出 TeamSpeak 3，软件将在退出后自动完成卸载。”（安装/更新/修复时显示“TeamSpeak 3 正在运行，请正常退出 TS3，安装程序将自动继续。”），并提供 **【等待自动卸载/安装】【重新检测】【取消】**。
- 点击等待按钮后每 0.7 秒检测一次，TS3 完全退出且文件释放后自动继续；不会强制结束 TS3。
- 辅助程序残留时先请求正常窗口关闭；仍占用时提示关闭/等待，不强制结束进程。

### 0x80070005 / 访问被拒绝 / 界面显示可写却失败
- 已查明并修复的根因见 `权限问题分析报告.md`：
  1. 旧版 `FileInUse` 用只读打开检测，对已加载 DLL 会误报“未占用”；实际失败操作是对 `%APPDATA%\TS3Client\plugins\TS3ScreenShare_win64.dll` 的替换/删除（Win32 5 / 0x80070005）。V1.2.0 改为写打开探测（共享冲突 32）+ 进程模块交叉验证。
  2. 旧版“目录可写”只创建临时子目录，未验证真实文件创建/写入/重命名/替换/删除；V1.2.0 改为真实探针操作检测，不触碰真实插件 DLL。
  3. 若 EXE 放在带 **Low 完整性标签** 的目录/沙盒（例如某些受限工作区），Windows 会以 Low Integrity 运行，拒绝对普通用户 AppData 与 HKCU 注册表的写入。V1.2.0 会检测并明确提示把 `TS3-ScreenShare.exe` 复制到桌面或下载目录后再运行；不会通过提权/改系统策略绕过。发布打包时已将发布 EXE 设为正常 Medium 完整性标签。
- 若目标目录确实没有当前用户写入权限（外部安全策略/ACL/受控文件夹访问），程序会显示真实能力检测结果与日志，不会显示绿色“检测正常”；可点击“更改目录…”选择当前用户可写目录，或修复目录权限。不会要求管理员身份，不会关闭安全软件，不会修改系统安全策略。

## 安装后的维护
- 安装完成后维护程序位于 `%LOCALAPPDATA%\TS3ScreenShare\Maintenance\TS3-ScreenShare.exe`，独立于插件目录和下载的原始 EXE。
- 删除下载的原始 `TS3-ScreenShare.exe` 后：仍可通过 Windows 设置 → 应用 → 已安装的应用 → TS3 ScreenShare → 卸载，或运行维护程序副本，或从 TS3 插件菜单“插件管理 · 卸载插件”进行卸载/修复。
- Windows 已安装应用卸载信息（HKCU）包含：DisplayName（TS3 ScreenShare）、DisplayVersion（1.2.0）、DisplayIcon、Publisher、InstallLocation、UninstallString（引号包裹维护程序路径 + `--action uninstall`）、ModifyPath（`"…TS3-ScreenShare.exe" --modify`）、EstimatedSize、InstallDate。卸载成功后删除该注册表项。
- 即使插件 DLL 损坏/缺失、辅助程序无法启动或 TS3 已被卸载：维护程序仍可修复（用内置资源重新部署）或清理本插件所属文件与入口；不会删除整个 `TS3Client`/`plugins` 目录或其它插件。

## 卸载
1. 运行 `TS3-ScreenShare.exe`（或维护程序副本/Windows 已安装应用卸载），点击 **卸载插件**。
2. 默认：仅卸载插件，保留个人设置、日志与已有备份。
3. 可选：卸载插件并删除个人设置与日志（清理 `%APPDATA%\TS3ScreenShare` 配置/日志、旧 WebView2 缓存及 `%LOCALAPPDATA%\TS3ScreenShare` 的 Cache/Temp/旧缓存；始终保留 `Backups`、安装日志与其它用户文件/插件）。
4. 若 TS3 加载插件：按等待流程正常退出 TS3 后自动继续；不会强杀 TS3、不会删除加载中的 DLL。
5. 卸载按内置清单清理插件文件和维护程序，保留清单以外的文件及非空目录。卸载中断后，提交前恢复已暂存的文件，提交后继续清理。
6. 禁止删除整个 TS3Client/plugins 目录、其它插件、无关用户数据或历史版本备份。

## 高级选项与诊断
- 主界面默认简洁显示三项状态、主按钮与当前操作提示；不直接展示 DLL 名/路径/HRESULT/PID/ACL。
- 点击“高级选项”展开诊断：版本（软件/DLL/辅助程序/维护程序）、当前用户与是否提权、进程完整性级别（Low/Medium/High）、插件目录/TS3 路径与架构、WebView2 Runtime 版本、占用/只读状态、安装清单/卸载注册项/维护程序状态、真实操作能力检测明细（创建/写入/重命名/替换/删除/子目录/Temp/Backups/所有者等）、最近日志。
- 按钮：打开插件目录、更改目录…、自动检测、重新检测、恢复未完成操作、复制诊断报告、打开日志目录、返回。
- 错误时显示错误对话框，提供 **【重新尝试】【复制诊断报告】【打开日志目录】** 与关闭；中文错误说明覆盖 0x80070005/0x80070020/0x80070021/0x800700CE/0x80070002/0x80070003/0x80070070 等。
- 日志位于 `%LOCALAPPDATA%\TS3ScreenShare\Logs\install-YYYYMMDD.log`，记录版本、操作、时间、失败步骤、文件操作类型、源/目标路径、HRESULT、Win32、文件属性、占用状态、是否提权、回滚结果。复制诊断报告自动隐藏用户名、IP、域名、URL、密码/令牌等敏感信息。
- 界面支持 100%/125%/150%/175%/200% DPI 缩放（按系统 DPI 手动缩放布局；本机实际 150% 已验证，其他比例仅做布局缩放边界检查，见测试报告）；不使用 WebView2 渲染安装界面，保持轻量。

## 个人设置与更新保留
- V1.1.2/V1.1.3 → V1.2.0 更新保留 `%APPDATA%\TS3ScreenShare\config.json` 中画质/自定义画质、帧率/码率、共享音频、自定义 STUN、连接等待、最大观看人数、语言、主题等设置；旧 TURN/独立信令字段继续被白名单拒绝/清理。
- 旧 V1.1.3 的 WebView2 缓存目录 `%LOCALAPPDATA%\TS3ScreenShare\WebView2` 不再使用；V1.2.0 使用 `Cache\WebView2`。旧缓存可在“删除个人设置”卸载时清理。
- 历史版本备份 `Backups` 不会自动删除；多次更新会占用磁盘（每次约 60MB）。

## TS3 内部插件菜单与官方原生包
- 全局菜单：打开屏幕共享、开始共享、查看频道共享、网络诊断、插件设置、插件管理 · 查看版本、插件管理 · 修复安装、插件管理 · 卸载插件、关于插件。TS3 插件 SDK 只提供扁平 `PluginMenuItem` 列表、没有嵌套子菜单 API，因此“插件管理”的三个子功能以扁平前缀项实现，不能实现真正的二级子菜单。
- 保留频道/用户菜单与快捷键；修复安装/卸载插件通过辅助程序启动本地维护程序；若维护程序副本不存在会提示先运行一次 `TS3-ScreenShare.exe`。
- 官方包：`TS3-ScreenShare.ts3_plugin`（根 `package.ini` + `plugins/`，纯文件条目 ZIP，避免官方 `package_inst.exe` 对目录条目报解压错误）。`package.ini`：Name=TS3 ScreenShare、Type=Plugin、Author=TS3-ScreenShare Project、Version=1.2.0、Platforms=win64。DLL 为 x64、插件 API 26，带 1.2.0.0 版本资源；辅助程序/维护程序/包版本一致。
- V1.2.0 官方安装器 `package_inst.exe` 已实际识别该包并显示安装界面（中止未安装）；完整安装测试因本机用户插件目录已有 V1.1.3 插件未执行，详见 `安装卸载测试报告.md`。V1.1.3 包曾用官方安装器完整安装并验证 290 个文件哈希一致。

## 常见问题 / 更多
见 `已知问题.md` 与包内 `docs/TROUBLESHOOTING.md`、`docs/KNOWN_ISSUES.md`。
