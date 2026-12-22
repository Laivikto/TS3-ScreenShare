## Windows V1.2.5

移除固定转发站点。支持保存和清除用户自建的 HTTPS 转发地址，按站点隔离 WebView2 配置。未配置时关闭转发自动申请，保留手动 P2P 直连。兼容 Linux 插件名称。

## V1.2.2 服务器投屏

共享者和观看者安装同版插件，连接同一 TS3 频道。共享者点「服务器转发」登录并选择屏幕。频道只有一位转发主播时，默认自动申请，主播允许后自动打开观看窗口。在首页可关闭自动申请。多位主播时到共享成员列表选择。蓝色耳机屏幕表示启用插件，绿色电脑表示正在投屏。观看时点击「还原窗口」或按 Esc 退出铺满模式。

每个转发房间最多 1 位主播和 4 位观众。复制链接供浏览器直接观看时，持链接者可直接加入，请仅发给授权的人。插件离开频道会关闭观看窗口。直接用浏览器打开的链接独立于 TS3 频道。

## V1.2.1 观看审批

双方均须更新至 V1.2.1，并在同一个 TS3 频道。观看者先点「测试连接」，通过后点「申请观看」。共享者须在测试通过后的 60 秒内允许，才会发送画面和已启用的系统声音。拒绝、超时或离开频道会关闭连接，重建连接需重新申请。直连测试期间对方就可能从网络流量获知你的公网 IP，界面不展示该地址。部分网络无法直连。仅在服务商允许插件信令时使用。

# V1.2.0 跨网连接修复

- 分开计算 TS3 信令等待、备用 STUN 探测、ICE 连接和视频播放超时。
- 活跃共享定期在本机续期，插件回收失效信令会话。
- 共享端发送媒体，观看端接收媒体。保留 IPv4 与 IPv6 自动候选选择。

# V1.1.5 安装维护与重连修复

- 修复连续断线时新一轮 ICE 重启被误判为重复请求的问题，忽略上一轮过期播放回调。

- 卸载使用内置清单，保护额外文件和其他目录。
- 统一暂存路径与事务记录，区分提交前回滚和提交后清理。
- 修复更新中断时误删未移动组件的问题，区分访问拒绝与文件占用。
- 新增 V1.1.4 升级、回滚、清理及文件保护测试。

# Changelog

## V1.1.4（2026-12-16）—— 单文件安装维护系统重构（TS3-ScreenShare.exe）

### 主要变更
- **单文件分发目标**：发布 `TS3-ScreenShare.exe`（安装维护程序 1.1.4.0，`asInvoker`，无管理员/UAC/自动提权/服务/计划任务）；内嵌 TS3 插件 DLL、ScreenShare 辅助程序（自包含 .NET 8 + WebView2 资源/界面/默认配置模板）、安装清单与 SHA256 校验数据、许可证。可放桌面/下载/C:/E:/中文/空格目录，不依赖同级文件或当前工作目录。
- **根因修复（0x80070005 / 未占用却失败）**：
  - 旧 `FileInUse` 使用只读打开，对已加载 DLL 误报“未占用”；V1.1.4 改为 `GENERIC_WRITE` 打开探测（不写入内容）+ TS3 模块/辅助程序进程交叉验证。
  - 旧“目录可写”只创建临时子目录；V1.1.4 新增真实操作能力检测（创建/写入/关闭/重命名/替换已有探针/删除/子目录移动/Temp/Backups/Logs/目标所有者），不触真实插件；失败或无法确认不显示绿色正常，安装按钮禁用并给出诊断。
  - 发现并处理 **Low 完整性级别**：工作区/受限目录可能带 Low 标签，导致 EXE 以 Low Integrity 运行而无法写用户 AppData 与 HKCU 注册表（同 EXE 从不同目录/磁盘结果不同）。程序检测并明确提示把 EXE 复制到桌面/下载目录后运行；构建/打包对 `ScreenShare.exe` 和发布 `TS3-ScreenShare.exe` 设置 Medium 完整性标签，不修改系统安全策略。
- **独立维护程序与 Windows 卸载入口**：
  - 维护程序保存到 `%LOCALAPPDATA%\TS3ScreenShare\Maintenance\TS3-ScreenShare.exe`；删除下载的原始 EXE 后仍可卸载/修复；辅助程序损坏、TS3 已卸载仍可清理本插件文件。
  - 写入 `HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\TS3ScreenShare`（DisplayName/DisplayVersion/DisplayIcon/Publisher/InstallLocation/UninstallString/ModifyPath/EstimatedSize/InstallDate，路径正确加引号）；卸载成功后删除；`--action uninstall` 由维护程序副本执行，界面关闭后短时清理（最多约 20 秒重试）删除 Maintenance 目录，无常驻脚本/计划任务/服务。
- **事务式安装/更新/修复/卸载**：独立 Temp 解压 → SHA256/必要文件/版本/x64 PE/默认配置校验 → 旧版本备份（`Backups\pre-<版本>-<时间>`）→ 目标卷 `.ts3ss-new-<guid>` 暂存（全部复制，避免跨卷移动）→ 改名移出旧文件 → 放入新版本 → 完整性再验证 → 失败自动回滚（文件/清单/注册项）；事务日志 `Transaction\pending.txt` 下次启动可识别并恢复；磁盘空间检查；命名互斥锁防止多实例并发。
- **版本识别与更新**：读取插件 DLL 版本资源（本次为 DLL 增加 1.1.4.0 版本资源）、辅助程序/维护程序版本与安装清单；未安装→一键安装；旧版本（V1.1.3 实测）→立即更新并保留个人设置/生成 pre-1.1.3 备份；当前版本→启动 TS3/修复/卸载；文件缺失或损坏→一键修复；安装版本较高→禁止静默降级；检测到残留入口→清理/修复。
- **界面重做**：深色简洁 TS3 风格；首次/已安装两种主界面（状态三行 + 主按钮 + 修复/卸载 + 卸载保留/删除设置选项）；高级选项可展开收起（版本、路径、TS3/WebView2/占用/只读、真实能力检测明细、清单/注册项/维护程序、日志）；错误对话框提供【重新尝试】【复制诊断报告】【打开日志目录】；复制报告脱敏；支持 100%~200% DPI 手动缩放布局；安装器不使用 WebView2。
- **目录与日志**：临时 `%LOCALAPPDATA%\TS3ScreenShare\Temp`；缓存 `Cache\WebView2`；安装日志 `Logs\install-YYYYMMDD.log`（版本/操作/时间/步骤/文件操作/源/目标/HRESULT/Win32/属性/占用/权限/回滚）；备份 `Backups`；安装清单 `installed.json`。个人配置/日志仍在 `%APPDATA%\TS3ScreenShare`；辅助程序 WebView2 缓存改为 `%LOCALAPPDATA%\TS3ScreenShare\Cache\WebView2`。兼容旧目录与 `TS3_CONFIG_DIR`/便携版/自定义插件目录。
- **插件菜单与官方包**：全局菜单 9 项扁平呈现“打开屏幕共享、开始共享、查看频道共享、网络诊断、插件设置、插件管理 · 查看版本、插件管理 · 修复安装、插件管理 · 卸载插件、关于插件”（TS3 SDK 无嵌套子菜单 API，采用扁平前缀项）；保留频道/用户菜单与快捷键；插件/辅助程序/维护程序/包版本统一 1.1.4；`package.ini` 1.1.4/win64/Plugin；`.ts3_plugin` 仅文件条目、无目录条目（兼容官方 `package_inst.exe`）。
- **保留屏幕共享功能**：未修改媒体传输/TS3 信令/纯 P2P/无 TURN 架构；保留画质/自定义分辨率/帧率/码率/系统声音/观看授权/网络诊断/中文界面。

### 验证（详见 `docs/TEST_REPORT.md`）
- `tests/InstallerRegression.cs`（Medium 完整性、未提权账户、隔离中文/空格路径）：最终 **103 项 PASS**（版本/资源/目录解析、加载 DLL 占用识别与 0x80070005 复现、真实操作能力检测、受限目录/文件路径拒绝、安装/修复/只读、after-swap 与 after-register 回滚、V1.1.3→V1.1.4 更新保留设置、更高版本禁止降级、默认/删除设置/残留卸载、拒绝无关目录、载荷路径越界与哈希校验、事务恢复、HKCU 卸载项字段、维护程序副本、WebView2 检测分支、中文错误与脱敏）。
- 真实 GUI（当前未提权账户、Medium 拷贝、隔离目录）：一键安装、已安装界面、高级诊断面板、删除下载 EXE 后维护程序执行卸载并自清理、DLL 被独立进程占用时等待/自动继续卸载、Low 完整性级别诊断、桌面/Downloads/C:/E:/中文/空格/不同工作目录安装、150% 实际 DPI 截图与 100/125/150/175/200 布局缩放边界检查、错误对话框。
- 官方 `package_inst.exe` 实际识别 V1.1.4 `.ts3_plugin` 并显示安装界面，点击“放弃”后真实插件目录未变化；V1.1.4 完整官方安装未执行（本机已有用户在用 V1.1.3 插件，未获授权覆盖）。
- 未验证：真正独立标准用户账户；真实 TS3 客户端内 V1.1.4 插件列表/启用禁用/菜单点击/维护程序启动/真实占用等待；Windows 设置 UI 点击卸载（已验证注册表与 UninstallString 可执行）；真实 WebView2 缺失环境；长路径实际部署；多实例 GUI；性能/大小基准；媒体浏览器回归未重跑。
- 修复安装路径过长问题：临时/暂存/回滚目录名从 32 位 GUID 缩短为 8 位，避免在较长用户目录下触发 Windows 260 字符限制（`0x800700CE`/Win32 206）；错误信息明确区分“安装路径过长”与“磁盘空间不足”。最终 `scripts\test.ps1` 全部 PASS（含 InstallerRegression 103 PASS / 0 FAIL）。

## V1.1.3（2026-12-15）—— 普通权限安装管理器重写、官方插件包修复、菜单与诊断增量升级

### 安装管理器（`TS3-ScreenShare-安装管理器.exe`，1.1.3.0）
- **彻底移除管理员/UAC 提权路径**：删除“以管理员身份重启”、`runas`/自动提权代码；manifest 保持 `requestedExecutionLevel level="asInvoker" uiAccess="false"`。普通权限只写入当前用户目录，不修改系统权限/安全策略/安全软件。
- **0x80070005 根因与修复**：实测确认当前用户目录 ACL 正常；拒绝访问来自对已加载 DLL/只读文件直接删除或覆盖。旧安装器在 TS3 仍占用 DLL、辅助程序残留或只读属性存在时直接删除/覆盖会触发访问被拒绝；V1.1.2 安装器的进程检测与等待也不完整。
- **全新事务式流程**：目标可写检查 → 内嵌 `.ts3_plugin` 解压到独立临时目录（`%LOCALAPPDATA%\TS3ScreenShare\temp`，跨卷时使用目标卷临时目录）→ SHA256 清单/必要文件/版本/x64 PE 校验 → 备份旧版本（`%LOCALAPPDATA%\TS3ScreenShare\backups\pre-<版本>-<时间>\`，保留已有备份）→ 改名移出旧文件 → 放入新版本 → 安装后再次校验 → 清理临时目录；失败自动回滚旧版本。自动清除旧只读属性；不直接删除运行中 DLL。
- **TS3 占用等待**：检测 TS3 是否加载本插件 DLL、DLL/辅助程序是否被占用、TS3 进程/辅助程序运行、目录可写、已安装/包版本；检测到占用时提示“检测到 TeamSpeak 3 正在使用屏幕共享插件，请完全退出 TS3，程序将在退出后自动继续卸载/更新/修复。”并提供【等待 TS3 退出】【重新检测】【取消】；用户完全退出 TS3 后自动继续。**禁止强杀 TS3**；辅助程序单独残留时先请求正常关闭，仍不退出才询问用户是否结束该辅助程序。
- **五个主按钮与统一深色界面**：立即安装、更新插件、修复安装、卸载插件、打开插件目录；保留“更改目录…/自动检测”；状态区显示客户端检测、安装状态、已安装/包版本、TS3 运行、占用、目录可写；卸载选项默认“仅卸载插件，保留个人设置”，可选“卸载插件并删除个人设置与日志（保留已有备份与其它插件）”；普通用户权限说明；300/150% 等 DPI 下手动缩放布局（当前系统 150% 实测截图通过；其它缩放未验证）。
- **目录自动识别**：默认 `%APPDATA%\TS3Client\plugins`；支持 `TS3_CONFIG_DIR` 自定义配置、便携版安装目录下可写 `plugins`、TS3 进程/注册表/Program Files 常见安装位置；不写死用户名/盘符；支持 C:/E:/下载目录/中文/空格路径运行；不默认写 Program Files/Windows。管理器自身缓存到 `%LOCALAPPDATA%\TS3ScreenShare\TS3-ScreenShare-安装管理器.exe` 供插件菜单“修复安装/卸载插件”调用。
- 修正“删除个人设置”目录层级：正确清理 `%APPDATA%\TS3ScreenShare\config.json`、`logs`、旧 `WebView2` 缓存及本地临时/缓存；始终保留已有备份、其它插件、未知用户文件与 V1.1.2 之前的个人设置（除非选择删除）。

### 官方 `.ts3_plugin` 插件包（`TS3-ScreenShare-v1.1.3.ts3_plugin`）
- **修复官方安装器实际报错**：V1.1.2 `.ts3_plugin` 含目录条目，官方 `package_inst.exe` 报“插件 解压 plugins/TS3ScreenShare/runtimes 错误 解压错误”。V1.1.3 改为**仅文件条目的 ZIP**（根 `package.ini` + `plugins/`），`package.ini` 为 Version=1.1.3、Platforms=win64、Type=Plugin。
- 辅助目录新增 `version.txt`（1.1.3），用于管理器准确识别已安装版本；包内仍包含辅助程序、WebView2 资源、文档/许可，不包含个人配置/日志/服务器地址/凭据/测试截图。
- 实际用官方 `D:\teamspeak3\package_inst.exe` 验证：识别插件信息 → 安全确认 → “插件已成功安装” → 安装到当前用户 `%APPDATA%\TS3Client\plugins`，290 个插件文件 SHA256 全部与包清单一致；测试后恢复真实插件目录、`settings.db` 未修改。最终文档更新后的重新打包版本仅做结构/文件校验，未再次完整安装。

### 插件菜单与插件管理（`plugin/src/plugin.c`）
- 全局插件菜单改为 8 项：**打开屏幕共享、开始共享、查看频道共享、网络诊断、插件设置、修复安装、卸载插件、关于插件**；保留频道菜单（在当前频道共享屏幕、查看正在共享的成员、停止我的屏幕共享）、用户菜单（观看屏幕共享、停止观看、查看共享状态）与 5 个快捷键；版本 1.1.3。
- “修复安装/卸载插件”经辅助程序命令启动本地安装管理器（`--action repair|uninstall --target ... --appdata ... --localappdata ...`），由管理器在 TS3 占用时等待退出后继续；若管理器缓存不存在则提示先运行一次管理器。
- 插件卸载/禁用时沿用停止 ticker、发送 `shutdown`、等待辅助程序退出（超时终止）的清理逻辑；空闲加载不启动辅助程序。
- 注意：真实 TS3 内菜单显示/点击、插件管理启用/禁用/重新加载/卸载与禁用后资源清理**未完成真实客户端验证**（见 `docs/TEST_REPORT.md`、`docs/KNOWN_ISSUES.md`）。

### 辅助程序与界面（`app/`）
- 版本统一 1.1.3；WebView2 用户数据缓存迁移到 `%LOCALAPPDATA%\TS3ScreenShare\WebView2`（可用 `TS3SS_LOCAL_DATA_DIR` 覆盖）；个人设置/日志仍在 `%APPDATA%\TS3ScreenShare`；`HostConfig.Version=1.1.3`，V1.1.2 设置（画质/自定义分辨率、帧率、码率、共享音频、连接超时、最大观看人数、自动接受、语言、主题、自定义 STUN）在 V1.1.2→V1.1.3 更新中保留，旧 TURN/独立信令字段继续清理。
- 窗口最小化/页面隐藏时可减少界面渲染：暂停本地预览、停用远端视频轨道显示并暂停无音频的播放器（保留远端音频播放）、停止 1 秒统计采样与不必要轮询；恢复可见后自动继续。不在共享/观看时不创建对应编解码/PeerConnection；停止/关闭/`beforeunload` 继续释放资源。
- 辅助程序处理插件“修复安装/卸载插件”命令并启动管理器；关于页/诊断显示缓存目录；界面版本/文案统一 1.1.3。
- 诊断分类（`net-core.js`/`app.js`）新增并精确区分：**STUN 不可用（`stun_unavailable`）**、**对方候选交换失败（`peer_candidate_exchange_failed`）**、**对方已完成收集但未获得有效候选（`peer_no_candidates`）**、本机未获得有效候选（`local_no_candidates`）、TS3 信令交换失败（`signal_failed`）、交换异常、未授权、无公网映射、双方无法直连、已连接但未收到视频、视频解码失败、成功；诊断事实新增 STUN 健康节点数/是否已检测、对方候选收集是否完整。
- 保持纯 P2P 约束：仅 TS3 插件消息信令 + WebRTC 媒体 + 免费公共 STUN；不含 TURN/独立信令/服务端插件/SSH/VPS/第三方账号；多 STUN、Trickle、IPv4/IPv6、ICE Restart、分片重组、乱序缓存、去重、四阶段恢复与授权保留沿用 V1.1.2 并补充诊断区分。

### 构建、文档与验证（诚实记录）
- 版本统一 1.1.3（插件 `TS3SS_VERSION`、`package.ini`、辅助程序/程序集、安装管理器 1.1.3.0、前端/关于/诊断、脚本与文档）。
- 打包脚本输出：`TS3-ScreenShare-v1.1.3.ts3_plugin`、`TS3-ScreenShare-安装管理器.exe`、`TS3-ScreenShare-v1.1.3-win64.zip`、`TS3-ScreenShare-v1.1.3-source.zip`、5 份中文文档与 `SHA256SUMS.txt`；`.ts3_plugin`/`.zip` 均为纯文件条目 ZIP；不包含个人配置、真实服务器地址、身份、日志、测试截图、凭据或临时文件。
- 实测通过：`scripts/test.ps1` 全套无浏览器测试（app.js 语法、test_util 20、test_sig_proto 45、sig_protocol 40/1 skip、net_core 58、HostConfig 24、offline share start、DLL API26 导出、辅助程序产物与包检查），失败 0；安装管理器回归 42 项 PASS；隔离环境安装管理器界面（普通权限）安装、删除个人设置卸载、文件占用等待/取消/重新检测/解除后自动继续实测通过；官方 `package_inst.exe` 对 `.ts3_plugin` 实际安装成功并校验 290 文件哈希一致；150% DPI 布局截图通过。
- **未验证/未完成**：真实 TS3 客户端内插件菜单/插件管理启用禁用重载卸载/禁用清理/真实占用等待流程；V1.1.3 真实 Chrome/WebView2 媒体与公共 STUN 重测；性能实测（空闲 CPU/内存、开界面内存、720P/1080P 共享、停止释放）；跨公网/第二台电脑/热点/运营商/IPv6-only/多网卡/VPN/对称 NAT；管理器除 150% 外的缩放；30 分钟长稳等。详见 `docs/TEST_REPORT.md` 第 6 节与 `docs/KNOWN_ISSUES.md`；未虚构任何未测数据。

## V1.1.2（2026-12-15，安装器 1.1.2.1 修订）—— 权限/安装失败修复
- **修复装不到/卸不掉**：
  - 自动检测到 TS3 但 `%APPDATA%\TS3Client` 尚未存在时，不再回退写入 `安装目录\plugins`（通常位于 Program Files，会触发“拒绝访问”且 TS3 不会加载）；现在始终默认安装到当前用户的 `%APPDATA%\TS3Client\plugins`，普通用户即可写入。
  - 新增“更改目录…”：可手动选择 TS3 实际加载插件的 `plugins` 文件夹（便携版/特殊用户配置可用），选择结果保存到 `%APPDATA%\TS3ScreenShare\installer-target.txt`；新增“自动检测”恢复默认。
  - 新增“以管理员身份重启”按钮，并在访问被拒绝（0x80070005）时主动询问是否提权重启；提权时通过 `--target`/`--appdata` 保留原目标目录与用户配置目录，避免安装到管理员账户或错误位置。
  - 安装/卸载前同时检测 TeamSpeak 3 与本插件残留的 `ScreenShare.exe`（此前只查 TS3，残留辅助程序会锁定目录），经用户确认后自动正常关闭/结束占用进程再继续。
  - TS3 安装目录识别增加 HKLM 64/32 位视图、HKCU 与 Program Files 常见路径。
  - 错误提示显示目标目录、当前权限（标准/管理员）、占用进程/拒绝访问原因与处理建议；失败后支持直接提权重试。
  - 安装/卸载核心文件事务（Swap）回归保持通过；安装器版本 1.1.2.1。

## V1.1.2（2026-12-15）—— Trickle ICE、纯 P2P + 多 STUN 自动池、纯 TS3 信令

### 新增 / 改进
- **删除 TURN/中继与独立信令服务器**：界面不再有 TURN 地址/用户/密码、仅中转、信令服务器地址与模式选择；代码不再访问 `/health` 或任何独立 WebSocket 信令服务；项目与安装包移除 `signaling/` 服务器；配置白名单拒绝旧字段并清理旧 TURN 凭据。
- **TS3 Trickle ICE（协议版本 3，保持 proto=2 兼容）**：
  - 新增载荷类型：`k=o` SDP_OFFER、`a` SDP_ANSWER、`c` ICE_CANDIDATES（JSON 批量，最多 8 条/2400 字节）、`d` ICE_COMPLETE、`r` ICE_RESTART/恢复请求、`s` CONNECTION_STATE/诊断、`x` CONNECTION_CLOSE。
  - OFFER/ANSWER 立即发送，不再等待全部候选；候选增量批量定向发送，去重、按代次缓存乱序候选、设置每代次候选上限；有限丢失重传沿用插件分片 NACK/重发；分片与插件会话均做会话/代次隔离。
  - 旧版对端（proto=2）自动切换为整 SDP（等收集完成）兼容模式；新观看者←旧共享者、新共享者←旧观看者两种方向均测试。
- **多 STUN 池与自动管理**：Cloudflare、Google 1–4、小米 miwifi、哔哩哔哩主用；Nextcloud:443、Hot-Chilli、BlackBerry、QQ、wide.net.cn 备用。可用性按是否收到 srflx 判定（701 解析错误不误判）；失败节点指数冷却临时跳过、冷却结束自动重试；检测缓存 10 分钟，空闲不探测，仅在开始共享/观看、重连或用户点击检测时按需进行；支持自定义 STUN（最多 8 个）与主/备/轮换组合。
- **IPv4/IPv6 与多网卡**：保持 WebView2 默认 ICE/IP handling 与 mDNS 隐私机制（不关闭安全机制、不改网卡/路由/防火墙）；同时收集 host/mDNS/srflx IPv4+IPv6，候选去重并按 srflx/prflx 优先排序；界面固定显示 IPv6 自动、网络优化自动。
- **四阶段智能恢复**：初始 → ICE Restart（真实 `createOffer({iceRestart:true})` 重收集）→ 重建 PeerConnection + 备用 STUN 组合 → 备用节点轮换 → 双方候选完整性检查与诊断 → 停止并给出原因；共享端拒绝同一阶段重复执行；重连保留观看授权（按客户端 UID），`autoAccept=false` 时也不重复弹窗；不重复采集、不重建编码器外的采集源；清理旧 PC/候选/定时器/ICE 凭据。
- **信令重同步**：OFFER 超时等信令层失败时换新 reqId/peerId 重新请求，已授权共享者自动批准。
- **诊断与隐私**：固定显示 TS3 插件信令（仅 P2P 自动）、STUN 自动、IPv6 自动、优化自动、自动重连开启；新增网络检测/重新检测、复制诊断报告、恢复默认网络设置（仅重置网络参数）。报告与日志脱敏，不写完整 IP/SDP/候选地址/凭据/Token/SID/UID/服务器/频道/昵称/用户名；精确区分插件通道断开、信令失败、交换异常、未授权、对方无候选、本机无候选、无公网映射、有候选但无法直连、已连接无画面、解码失败、成功。
- **性能/资源**：空闲不探测 STUN、不创建编码器/解码器；预览复用采集轨道；关闭窗口/页面 `beforeunload` 停止采集与释放 PeerConnection；观看结束/共享停止释放对应 PC 与媒体；TS3 插件卸载时退出辅助程序（沿用）。
- 插件信令层：出站全局 FIFO 保序、每会话队列 12 条、全局 48 条、重组器 4 槽；新代次清理旧代次未发完消息；版本号统一 1.1.2。
- 网络设置固定项 + 高级自定义 STUN；版本、文档、安装器（1.1.2）、包名与 SHA256 全部更新。

### 测试（详见 docs/TEST_REPORT.md）
- 纯逻辑：`tests/unit/net_core_test.mjs` 55 PASS；`tests/unit/test_sig_proto.c` 45 PASS；`tests/unit/sig_protocol_test.mjs` 40 PASS（1 项真实 SDP 子测试因该测试模块名缺 playwright 跳过，由 media_loopback 的真实 WebRTC 测试覆盖）；HostConfig 迁移/白名单 24 PASS。
- 真实浏览器（Chrome headless + WebRTC + 模拟 TS3 插件桥）：Trickle/候选乱序重复/ICE_COMPLETE/真实视频帧；ICE Restart 恢复；阶段升级到重建 PC + 备用 STUN；清空释放；信令重同步不重复弹窗；新旧协议双向兼容（A–E 全部 PASS）。
- 真实公共 STUN 检测（页面代码 `runNetworkDetection`）：13 节点中 10 可用（Cloudflare、Google 1–4、哔哩哔哩、Nextcloud、Hot-Chilli、BlackBerry 可用；miwifi/QQ/wide 该次超时并进入冷却；IPv6 srflx 可用）。
- 未验证：跨公网/第二台电脑、对称 NAT、真实多网卡/VPN、真实 IPv6-only 场、30 分钟长稳、V1.1.2 真实 TS3 双客户端 UI E2E、安装器 UI 双击（安装/卸载核心逻辑由 InstallerRegression 覆盖）。

## V1.1.1 测试版（历史）
- 单次画质设置与本地预览，空闲减少轮询；分片轮转调度、授权/协商代次校验；限制宿主页面导航与消息来源；发布包排除本地截图；新增浏览器预览与 WebRTC 回归测试。

## V1.1.0（2026-12-15）—— 免 TS3 后台投屏（历史）
- 引入 TS3 插件消息分片信令（非 Trickle 完整 SDP）、proto=2、host/viewer 会话、NACK/重发/重组；默认 `signalMode=ts3`、配置迁移与一次性提示；网络设置可选择 TS3/独立服务器/自动；`sig_send/sig_ctrl/sig_ready/sig_data/sig_failed/sig_peer_bye/sig_cancel`；真实 TS3 双端/三端本地测试。

## V1.0.0（2026-12-15，历史）
- 首个功能版本：TS3 客户端插件 API 26（菜单/快捷键、发现/授权/频道隔离）、Named Pipe、.NET 8 WinForms + WebView2 界面、独立 WebSocket 信令服务器（已在 V1.1.2 移除）、画质预设、预览/共享控制/播放器/网络/诊断/关于；中文文档与首次打包。
