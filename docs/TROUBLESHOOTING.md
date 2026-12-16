# 故障排查（V1.1.4）

## 安装 / 更新 / 修复 / 卸载问题
- **界面显示“当前程序为低完整性级别”**：EXE 位于带 Low 完整性标签的目录/沙盒，Windows 会拒绝写入用户 AppData/HKCU。请把 `TS3-ScreenShare.exe` 复制到桌面、Downloads 或其它普通用户目录后再运行；不要关闭安全软件或修改系统安全策略。发布包中的 EXE 已设置正常 Medium 标签；若被复制到 Low 标签目录会再次触发提示。
- **提示“目录/文件操作受限或无法确认”**：打开“高级选项”查看真实文件操作能力检测（创建/写入/重命名/替换/删除/子目录/Temp/Backups/所有者）与详细日志。不要用管理员身份绕过；检查目标是否为当前用户的 `%APPDATA%\TS3Client\plugins`、Windows 安全中心“受控文件夹访问”/杀毒软件是否拦截；可用“更改目录…”选择当前用户可写目录。
- **提示“屏幕共享插件正在使用中 / TeamSpeak 3 正在运行”**：完全退出 TeamSpeak 3（不是最小化）以及残留的 `ScreenShare.exe`；点击【等待自动卸载/安装】后程序在释放后自动继续，或退出后点【重新检测】。程序不会强杀 TS3、不会删除加载中的 DLL。若仍占用，可取消后重启系统再试。
- **官方 `.ts3_plugin` 解压错误**：请使用 V1.1.4 包（仅文件条目 ZIP；V1.1.2 目录条目会触发官方 `package_inst.exe` 报“插件 解压 plugins/TS3ScreenShare/runtimes 错误 解压错误”）。安装前退出 TS3。
- **插件菜单“插件管理 · 修复安装/卸载插件”提示找不到维护程序**：先从发布包运行一次 `TS3-ScreenShare.exe` 完成安装/更新（维护程序会部署到 `%LOCALAPPDATA%\TS3ScreenShare\Maintenance\TS3-ScreenShare.exe`），之后插件菜单即可调用。
- **Windows 设置里卸载**：安装成功后会在 `HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\TS3ScreenShare` 注册；Windows 设置“已安装的应用”应显示 TS3 ScreenShare。若列表未刷新，可重新打开设置；也可运行维护程序或下载的 `TS3-ScreenShare.exe` 点击卸载。卸载只删除本插件文件，不删除其它插件或整个 plugins。
- **删除下载的 EXE 后如何卸载**：运行 `%LOCALAPPDATA%\TS3ScreenShare\Maintenance\TS3-ScreenShare.exe`，或使用 Windows 已安装应用卸载入口。安装器在安装/更新时自动部署维护程序副本。
- **安装后启动 TS3 没有菜单/插件未启用**：确认安装到了 TS3 实际加载的插件目录（高级选项“更改目录…”可指定）；重启 TS3；在 选项→插件 中确认已启用。V1.1.4 真实 TS3 内启用/禁用/菜单验证未完成，见 `KNOWN_ISSUES.md`。

## 版本与更新
- 界面自动识别已安装版本（插件 DLL 版本资源 1.1.4.0 / 辅助程序 version.txt / 安装清单 / 维护程序版本）。
- V1.1.3 → V1.1.4 更新保留画质/自定义分辨率/帧率/码率/共享音频/自定义 STUN/连接等待/最大观看人数/自动接受/语言/主题；旧版本备份为 `%LOCALAPPDATA%\TS3ScreenShare\Backups\pre-1.1.3-*`。
- 已安装版本更高时禁止静默降级，只允许卸载/清理；文件缺失/损坏显示一键修复。
- 更新失败自动回滚并保留 `Logs` 记录与 `Backups`；下次启动若发现未完成事务会提示/提供“恢复未完成操作”。

## 屏共享/网络诊断（沿用 V1.1.3）
- 双方进入同一 TS3 服务器、同一频道、插件已启用；在“网络设置/网络诊断”点击“网络检测”，确认 STUN 可用数。
- 诊断 code：`plugin_pipe_lost`（插件通道断开）、`signal_failed`（TS3 信令交换失败）、`exchange_error`、`auth_rejected`、`local_no_candidates`（本机未获得有效候选）、`peer_candidate_exchange_failed`（对方候选交换失败）、`peer_no_candidates`（对方已完成收集但 0 候选）、`stun_unavailable`（STUN 不可用）、`no_public_mapping`、`direct_blocked`（双方无法直连）、`connected_no_frames`（已连接未收到视频）、`decode_failed`（解码失败）、`success`。
- 网络设置没有 TURN/独立信令；只支持 TS3 插件消息 + 免费公共 STUN 纯 P2P。对称 NAT/CGNAT/UDP 受限时可能无解，换网络/手机热点重试。
- 最小化时暂停本地预览/停用远端视频轨道显示/停止统计采样（音频保持）；恢复窗口后继续。

## 日志与诊断
- 安装日志：`%LOCALAPPDATA%\TS3ScreenShare\Logs\install-YYYYMMDD.log`；错误对话框可【重新尝试】【复制诊断报告】【打开日志目录】；高级选项可查看最近日志。
- 复制诊断报告自动隐藏用户名、IP、域名、URL、密码/令牌等。原始本地日志可能包含真实路径，请勿随意外传。
- 个人设置：`%APPDATA%\TS3ScreenShare\config.json`、`logs\`；缓存 `%LOCALAPPDATA%\TS3ScreenShare\Cache\WebView2`；临时 `Temp`；备份 `Backups`。
