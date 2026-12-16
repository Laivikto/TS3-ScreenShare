# V1.1.4 回归测试

| 文件 | 类型 | 说明 |
|---|---|---|
| `unit/test_util.c` | C 单元 | 工具函数/协议工具（20 PASS） |
| `unit/test_sig_proto.c` | C 单元 | TSS1 分片/重组/CRC/乱序/冲突/NACK/4 并发槽（45 PASS） |
| `unit/sig_protocol_test.mjs` | Node | TSS1 模型/前端关键逻辑/静态约束（40 PASS；真实 SDP 子项需要名为 playwright 的模块，本环境跳过） |
| `unit/net_core_test.mjs` | Node | STUN 池/健康冷却/选择、候选解析去重打包、恢复阶段、诊断分类、脱敏（58 PASS） |
| `unit/start_offline_test.mjs` | Node VM | 实际执行 `startNewShareConfirm`，确认零 HTTP/WS 调用（1 PASS） |
| `config_test/` | C# | 链接真实 `app/HostConfig.cs`，测新安装默认/旧版迁移/保留个人设置/移除旧凭据/白名单/损坏回退（24 PASS） |
| `preview_ui.cjs` | 浏览器 | 真实 Chrome：预览/采集/切换/停止/资源释放；需 playwright-core（V1.1.4 未重跑） |
| `media_loopback.cjs` | 浏览器 + WebRTC | 真实 Chrome + 模拟 TS3 插件桥：Trickle/ICE Restart/重建/信令重同步/新旧兼容；本机回环，不是跨公网（V1.1.4 未重跑） |
| `InstallerRegression.cs` | 安装维护 | 加载最终 `dist\v1.1.4\TS3-ScreenShare.exe` 反射调用：版本 1.1.4.0、内嵌资源、8 项目录解析、加载 DLL 占用检测（旧版 `FileInUse=False` 复现、新版 True、删除复现 0x80070005）、真实操作能力检测（含 System32 受限、目标为文件）、首次安装（中文/空格路径、保留其它插件/个人设置）、维护程序副本与 HKCU 卸载项字段、只读/修复、after-swap 与 after-register 回滚、V1.1.3→V1.1.4 更新与设置保留、更高版本禁止降级、默认/删除设置/残留卸载、拒绝无关目录、载荷路径越界与 SHA256 校验、事务恢复、错误说明与脱敏、WebView2 缺失/未知检测分支。**V1.1.4 实测 103 项 PASS，0 失败**（以最终执行输出为准）。 |

运行：
```powershell
powershell -ExecutionPolicy Bypass -File scripts\test.ps1 -BrowserTests
```
安装维护回归需先打包，再按 `docs\BUILD.md` 单独编译；测试 EXE 必须设为 Medium 完整性（`icacls ... /setintegritylevel Medium`），TEMP 使用普通用户可写目录（Medium），否则工作区 Low 标签会让测试 EXE 以 Low Integrity 运行而被 HKCU/用户目录拒绝。浏览器测试需本机 Chrome 与 `playwright-core`（不随包分发；V1.1.4 未重跑）。单元测试不读写真实用户 TS3 配置；隔离测试数据位于项目 `.tools`/用户 Temp，结束后清理。V1.1.4 未使用真正独立标准用户账户；测试账户为管理员组未提权令牌（Medium）。
