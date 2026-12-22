> 本文记录早期直连架构。V1.2.2 新增的 LiveKit 转发路径见 [项目首页](../README.md)。

# 架构说明（V1.1.4）

## 组件
1. **TS3 客户端插件** `plugin/src/plugin.c`（C，DLL，API 26）
   - 菜单/快捷键、同频道发现（`TSS1` 插件命令）、共享状态、观看请求/授权/拒绝、频道与身份校验。
   - Named Pipe 服务端（Overlapped I/O，ACL 当前用户+SYSTEM），按需启动辅助程序 `ScreenShare.exe --pipe ... --ts3pid ...`。
   - TS3 信令传输层：已批准 `SigSession` 表、`SIG` 分片出站（全局 FIFO、每会话队列 12、全局 48、约 100ms/片）、NACK/重发/超时、4 槽重组器（`sig_proto.c` CRC32/动态安全容量）、`sig_data` 只交付完整校验后的整条消息。`k` 支持 `o/a/c/d/r/s/x`。
2. **辅助程序** `app/`（.NET 8 WinForms + WebView2，自包含单目录）
   - `MainForm.cs`：窗口、WebView2 初始化（保持默认 WebView2 参数，不禁用 mDNS/安全设置）、本地 `https://ts3ss.local` 映射、Named Pipe 客户端、权限/日志/退出；已移除 HTTP 诊断与独立信令访问。
   - `HostConfig.cs`：配置白名单、默认值、旧版迁移（保留个人设置、移除 TURN/独立信令/仅中转并立即清理落盘）、损坏回退。
   - `wwwroot/index.html` + `app.css`：本地界面；网络设置固定项 + 高级自定义 STUN + 检测/复制诊断/恢复默认；网络诊断页。
   - `wwwroot/net-core.js`：浏览器/Node 共用纯逻辑——公共 STUN 池、健康记录/指数冷却/自动恢复、节点选择（主/备/轮换）、候选解析/去重/分类/批量打包、恢复阶段规划、最终诊断分类、脱敏。
   - `wwwroot/app.js`：信令协议 v3（Trickle ICE）、旧版 proto=2 兼容、四阶段恢复、授权记忆、诊断事件、媒体/画面/统计/界面渲染；仅 TS3 信令、仅 STUN 纯 P2P。
3. **测试与构建**
   - `tests/unit/test_util.c`、`test_sig_proto.c`（C）；`sig_protocol_test.mjs`、`net_core_test.mjs`、`start_offline_test.mjs`；`tests/config_test`（C# 真实 HostConfig）；`tests/preview_ui.cjs`、`tests/media_loopback.cjs`（真实 Chrome WebRTC + 模拟 TS3 插件桥，Playwright-core 仅测试用）；`tests/InstallerRegression.cs`。
   - `scripts/build.ps1`、`test.ps1`、`package.ps1`；`installer/Installer.cs` 单文件安装/卸载程序（内嵌 `.ts3_plugin`，仅替换插件文件、可保留个人数据）。

## 信令与媒体数据流
```
观看者界面/JS ──sig_send──► 观看者插件 ──SIG 分片(TSS1)──► TS3 服务器 ──定向──► 共享者插件 ──sig_data──► 共享者 JS
                                  ▲                                                              │
                                  └─────────── ACK/NACK/重传（同会话代次隔离）───────────────────┘
观看者 WebRTC P2P ◄════════ DTLS-SRTP 视频（仅 host/srflx/prflx，无 TURN） ════════► 共享者 WebRTC（每个观看者独立 PC，复用同一采集轨道）
```

## Trickle 与兼容
- `proto=3`：共享者 `setLocalDescription` 后立即发送 `o`，候选批量 `c`、完成 `d`；观看者同样立即回 `a` 并增量发候选；早到候选按代次缓存，重复去重；每代次候选上限 64。
- `proto=2`：等待 `iceGatheringState=complete` 后发送完整 SDP（含候选），两端均保留该路径。
- 共享者对多个观看者各自维护独立 PC / 代次 / 恢复历史；共享采集流与 `videoTrack` 在观看者重建时不被重建。

## 观看端智能恢复状态机
```
connecting/watching
  ├─ ICE 失败/超时 ──► ice_restart（真实 iceRestart offer/answer，复用 PC）
  │                      └─ 失败/超时 ─► rebuild_alternate（新 PC + 备用 STUN 组合）
  │                                         └─ 失败/超时 ─► rebuild_reserve（轮换节点）
  │                                                            └─ 失败 ─► diagnose（双方候选完整性）
  ├─ 连接成功无帧/解码失败 ─► rebuild_alternate ─► rebuild_reserve ─► diagnose
  └─ 信令失败（OFFER 超时等）─► signal_resync（新 reqId/peerId，保留 UID 授权，不重复弹窗）─► 媒体阶段
所有阶段各执行一次（观看者 history + 共享者 stageKey 校验）；诊断后停止并显示准确原因。
```
恢复与停止会清理旧 PC/候选/控制器/定时器/媒体与 ICE 凭据；共享者失败后等待观看者请求（45s 握手看门狗、90s 失败空闲清理），最多在观看者诊断结束时释放该连接。

## 网络与 STUN
- `net-core.js` 管理 13 个默认公共 STUN 节点（主用 8 + 备用）；可用性只看是否收到 srflx；失败冷却指数增长；缓存 10 分钟。自动检测只探主用，全部失败再探全部；重建阶段如缓存超过 60 秒才重新探测。
- 每个 PC 最多 4 个健康 STUN 节点；不设置 `iceTransportPolicy`、不配置 TURN、不设 `iceCandidatePoolSize`。
- IPv4/IPv6 与多网卡由 WebView2/Chromium 默认 ICE 收集完成；JS 仅做候选去重、按 srflx/prflx 优先排序与统计。

## 安装维护系统与插件包（V1.1.4）
- `installer/Installer.cs`（核心/程序）+ `installer/InstallerForm.cs`（界面/对话框）：单文件 .NET Framework WinForms 维护程序，`asInvoker`；内嵌官方 `.ts3_plugin` 与 SHA256 清单；只写当前用户 `%APPDATA%\TS3Client\plugins`；临时/缓存/日志/备份/维护程序位于 `%LOCALAPPDATA%\TS3ScreenShare\{Temp,Cache,Logs,Backups,Maintenance}`；安装清单 `installed.json`；HKCU 卸载入口 `Software\Microsoft\Windows\CurrentVersion\Uninstall\TS3ScreenShare`。
- 占用检测：`GENERIC_WRITE` 打开探测（不写入）+ TS3/辅助程序进程模块检查；真实能力检测：临时探针文件执行创建/写入/重命名/替换/删除/子目录移动 + Temp/Backups/Logs + 所有者/完整性级别；安装/更新/修复/卸载采用临时目录解压校验 → 备份 → 目标卷复制暂存 → 改名替换 → 再验证 → 回滚，事务日志 `Transaction\pending.txt` 支持中断恢复；等待 TS3 退出（不强杀）；独立维护程序部署与卸载后短时自清理；单实例互斥；Medium/Low 完整性检测。
- `plugin/src/plugin.c`：全局插件菜单 9 项扁平呈现（打开屏幕共享、开始共享、查看频道共享、网络诊断、插件设置、插件管理 · 查看版本、插件管理 · 修复安装、插件管理 · 卸载插件、关于插件）；TS3 SDK 无嵌套子菜单 API；频道/用户菜单与快捷键保留；“插件管理 · 修复安装/卸载插件”通过辅助程序启动维护程序。
- `packaging/package.ps1`：生成仅文件条目的 `.ts3_plugin`（官方 `package_inst.exe` 对目录条目会报解压错误）；辅助目录写入 `version.txt=1.1.4` 与 `default-config.json`；`package.ini` 为 Version=1.1.4/win64/Plugin；`TS3-ScreenShare.exe` 设置 Medium 完整性标签。

## 性能与资源
- 空闲不探测 STUN；插件初始化只定位辅助程序，不启动 `ScreenShare.exe`/WebView2；不共享不创建编码器/采集；不观看不创建解码器/PC；预览直接复用采集流，不在开始时二次采集。
- 统计采样只在显示中的 share/player/diag 页面且窗口未最小化时以 1 秒间隔进行；最小化/页面隐藏时暂停本地预览、停用远端视频轨道显示（保留音频）、暂停无音频播放器并停止轮询。
- WebView2 用户数据/缓存位于 `%LOCALAPPDATA%\TS3ScreenShare\WebView2`；个人配置/日志仍在 `%APPDATA%\TS3ScreenShare`。
- 停止观看/停止共享/关闭窗口（beforeunload）/插件卸载时释放 PC、轨道、预览、定时器与解码媒体。
- 上述为代码层设计；V1.1.3 未进行实际 CPU/内存性能测量（见 `TEST_REPORT.md`、`KNOWN_ISSUES.md`）。
