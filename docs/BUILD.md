# 构建与打包（V1.1.4）

## 工具链
- MinGW-w64 GCC（无空格路径，当前环境 `E:\ts3ss-tools\mingw64` 或由脚本自动查找）、CMake 4.x、Ninja、TS3 客户端插件 SDK（`third_party/ts3sdk/include`）。
- .NET 8 SDK（`.tools\dotnet`）、WebView2 NuGet 包（1.0.4402.50，离线缓存）。
- .NET Framework 4.x `csc.exe` 编译单文件安装维护程序（`installer\Installer.cs` + `installer\InstallerForm.cs`，内嵌 `.ts3_plugin` 与 SHA256 清单）。
- Node.js（测试脚本；运行时不需要 Node）。
- 真实浏览器测试需要本机 Chrome/Edge 与 `playwright-core`（不随包分发；V1.1.4 未重跑）。

## 构建
```powershell
powershell -ExecutionPolicy Bypass -File scripts\build.ps1            # 插件 + 辅助程序
powershell -ExecutionPolicy Bypass -File scripts\build.ps1 -SkipApp   # 仅插件
```
- 插件版本资源 `plugin/ts3plugin.rc` 由 build.ps1 使用 `windres` 先编译为 `build\plugin\ts3plugin.res` 再链接（项目路径含空格，不能交给 CMake 自带 RC 规则）。
- 辅助程序发布后 `build\app\ScreenShare.exe` 会被设置 Medium 完整性标签（避免工作区/目录 Low 标签导致辅助程序以 Low Integrity 运行无法写用户目录）。
- 产物：`build\plugin\bin\TS3ScreenShare_win64.dll`（1.1.4.0 版本资源）、`build\app\`（ScreenShare.exe + wwwroot + locales + default-config.json）。

## 测试
```powershell
powershell -ExecutionPolicy Bypass -File scripts\test.ps1              # 单元/逻辑/配置/离线启动/产物
powershell -ExecutionPolicy Bypass -File scripts\test.ps1 -BrowserTests # 另加真实浏览器回归（V1.1.4 未重跑）
```
- C 测试：`tests\unit\test_util.c`、`test_sig_proto.c`。
- Node：`sig_protocol_test.mjs`、`net_core_test.mjs`、`start_offline_test.mjs`。
- C#：`tests\config_test\ConfigTest.csproj` 直接链接真实 `app\HostConfig.cs`。
- 浏览器：`tests\preview_ui.cjs`、`tests\media_loopback.cjs`（本机回环，不是跨公网；V1.1.4 未重跑）。
- 插件 DLL 导出检查与产物完整性检查在 `test.ps1` 内。
- 安装维护回归（独立编译/运行）：
  ```powershell
  $csc = "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
  & $csc /nologo /platform:x64 /out:build\InstallerRegression.exe /r:System.dll /r:System.Core.dll /r:System.IO.Compression.dll /r:System.IO.Compression.FileSystem.dll tests\InstallerRegression.cs
  # 工作区可能继承 Low 完整性标签；测试 EXE 必须设置为 Medium，且 TEMP 建议使用用户目录（Medium）
  icacls build\InstallerRegression.exe /setintegritylevel Medium
  $env:TEMP = "$env:LOCALAPPDATA\Temp\TS3SS-v114-test"; $env:TMP = $env:TEMP
  & build\InstallerRegression.exe "dist\v1.1.4\TS3-ScreenShare.exe"
  ```
  V1.1.4 实测 103 项 PASS（版本/内嵌资源/目录解析/加载 DLL 占用与 0x80070005 复现/真实能力检测/受限目录/安装/修复/只读/回滚注入/更新 V1.1.3→V1.1.4/禁止降级/默认与删除设置及残留卸载/拒绝无关目录/载荷路径越界与 SHA256/事务恢复/HKCU 卸载项/维护程序/WebView2 分支/中文错误与脱敏）。

## 打包
```powershell
powershell -ExecutionPolicy Bypass -File scripts\package.ps1
```
输出到 `dist\v1.1.4\`（旧版 `dist\v1.1.0`、`dist\v1.1.3` 等保留不动）：
- **`TS3-ScreenShare.exe`**（单文件安装维护程序 1.1.4.0，`asInvoker`，内嵌 `.ts3_plugin` 与 `TS3SS.payload.sha256`；发布后 `icacls /setintegritylevel Medium` 去除 Low 标签）。
- `TS3-ScreenShare.ts3_plugin`（官方插件包：根 `package.ini` + `plugins/`；仅文件条目 ZIP，无目录条目；辅助目录含 `version.txt=1.1.4`、`default-config.json`、docs/licenses）。
- `TS3-ScreenShare-win64.zip`（解压/手动部署版）。
- `TS3-ScreenShare-source.zip`（完整源码，不含构建产物/缓存/测试临时数据）。
- `使用说明.md`、`更新日志.md`、`安装卸载测试报告.md`、`权限问题分析报告.md`、`已知问题.md`、`licenses\`、`SHA256SUMS.txt`（9 项：EXE/插件包/两个 ZIP/5 文档）。
- 打包先在 `build\package-114\out` 完整构建和校验，再逐个发布到 dist；`TS3-ScreenShare.exe` 编译命令：
  `csc /target:winexe /win32manifest:installer\installer.manifest /resource:TS3-ScreenShare.ts3_plugin,TS3SS.payload.ts3_plugin /resource:payload-sha256.txt,TS3SS.payload.sha256 installer\Installer.cs installer\InstallerForm.cs ...`
- 不包含个人配置、真实服务器地址、日志、测试截图、凭据、临时文件；不上传 GitHub/远程仓库。
