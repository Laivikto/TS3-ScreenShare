# V1.1.5 权限检查

新增维护目录、事务目录和现有文件替换权限预检。文件移动失败时依据实际错误码区分拒绝访问及共享冲突。运行中权限或文件占用仍可能变化，以实际操作日志为准。

以下为旧版分析。

# 权限问题与普通用户安装/卸载失败分析报告（V1.1.4）

## 一、已复现的根因
### 根因 1：旧版占用检测对已加载 DLL 误报“未占用”
- V1.1.3 安装管理器的 `PluginOps.FileInUse` 使用 `FileAccess.Read + FileShare.None` 打开文件。Windows 允许这样读取一个已被加载（内存映射）的 DLL，因此函数返回 false。
- 实测（把 `TS3ScreenShare_win64.dll` 用 `LoadLibraryW` 加载到当前进程后，调用 V1.1.3 管理器内部方法）：
  - `PluginOps.FileInUse(已加载 DLL)` = **False**
  - `InspectPlugin(...)`：`DllInUse=False`、`Ts3UsingPlugin=False`、`Writable=True`
  - 同一时刻对同一 DLL 执行删除：
    `UnauthorizedAccessException`，HRESULT `0x80070005`，Win32 5，消息“对路径…的访问被拒绝”
  - 对照：`FileAccess.ReadWrite + FileShare.None` 打开返回 Win32 32（共享冲突）；`File.Delete` 返回 Win32 5；只读打开/只读共享打开仍成功。
- 因此旧界面会显示“插件 DLL / 辅助程序占用：未占用”“目标目录可写：是”，但实际替换/删除 DLL 时返回 0x80070005。实际失败的文件操作位于旧事务替换/删除阶段：`File.Move(TS3ScreenShare_win64.dll, …)` 或删除该 DLL（已加载映像不允许删除；Windows 对加载中 DLL 的删除返回访问被拒绝）。
- 若 TS3 以不同完整性/账户运行导致进程模块列表不可读，旧代码的回退又依赖上述错误的 `FileInUse`，误报进一步放大。

### 根因 2：旧版“目录可写”检测不能证明真实文件操作成功
- V1.1.3 的 `IsDirectoryWritable`/`CanWriteTarget` 只在目标目录创建一个临时子目录并删除，没有验证文件创建、写入、重命名、替换已有文件、删除、子目录移动、Temp/Backups 目录，也没有验证目标文件只读/ACL/占用。
- 所以它能返回 `Writable=True`，而真实安装/卸载仍可能在替换或删除旧 DLL 时失败。

### 根因 3：运行目录/磁盘的 Low 完整性级别标签导致“同 EXE 不同目录结果不同”
- 本轮实测发现：当前工作区目录 `<本地工作区>` 带有 `Mandatory Label\Low Mandatory Level:(OI)(CI)(NW)`；从该目录编译/继承得到的 EXE 文件带有 `Mandatory Label\Low`。Windows 执行带 Low 标签的 EXE 时，进程令牌为 **Low Integrity**。
- Low Integrity 进程无法写入普通用户目录（默认 Medium）和 `HKCU` 注册表：
  - 编译出的测试 EXE（Low）调用原生 `RegCreateKeyExW(HKCU\Software\…)` 返回 **5（访问被拒绝）**；.NET `Registry.CurrentUser.CreateSubKey` 同样抛 `UnauthorizedAccessException`。
  - Low 进程对未标注的普通 AppData/用户目录执行真实文件探针失败/无法确认。
  - 同一 EXE 复制到桌面、Downloads、用户 Temp 或 `icacls 文件 /setintegritylevel Medium` 后运行（Medium），安装/注册表/维护程序全部正常。
- 这解释了“相同安装程序从不同磁盘和目录启动产生不同结果”：若运行的文件继承了 Low 完整性标签（或位于受限/沙盒目录），即使目录 ACL 看起来允许当前用户，也会被 Windows 完整性级别（MIC）拒绝。它不是用户目录 ACL 默认拒绝，也不是旧版“必须管理员”的问题；管理员提权或修改系统安全策略都不是正确修复，并且本版本禁止自动提权。
- V1.1.4 处理：
  - 安装器检测当前进程完整性级别（TokenIntegrityLevel）并写入日志/高级诊断；若为 Low，界面明确提示：“当前 EXE 以低完整性级别运行（通常因所在目录带 Low 标签/沙盒限制）；请把 TS3-ScreenShare.exe 复制到桌面或下载目录后再运行”，不显示绿色“检测正常”，安装按钮禁用。
  - 打包脚本对发布 `TS3-ScreenShare.exe` 执行 `icacls /setintegritylevel Medium`，保证本工作区生成的发布 EXE 具有正常下载文件同样的 Medium 标签；构建脚本对 `build\app\ScreenShare.exe` 同样设置 Medium，避免辅助程序从工作区运行测试时被降级。
  - 普通用户从网络下载/复制到桌面/Downloads 得到的文件默认就是 Medium/未标注，不会触发此问题；文档同时说明不要放在受限 Low 标签目录运行。

### 根因 4：系统/目录 ACL 或安全软件拦截（无法从现有数据确认）
- 本机实测当前用户对 `%APPDATA%\TS3Client\plugins` 具有 FullControl（继承），普通探针可写；未发现可确认的第三方安全软件拦截记录（Defender 组件不可用、日志无匹配事件）。无法回溯历史上是否曾被外部 ACL/安全软件拦截。
- 若目标目录被外部策略/受控文件夹访问/异常 ACL 真正拒绝，V1.1.4 的真实能力检测会显示为“受限/无法确认”并给出具体失败操作与 Win32 错误，不会显示绿色正常；不会修改系统权限或关闭安全软件。

## 二、V1.1.4 修复措施（已实现并测试）
1. **占用检测**：`FileInUse` 改为 `CreateFileW(GENERIC_WRITE, FILE_SHARE_READ|WRITE|DELETE)`（不写入任何字节）检测：已加载 DLL/运行中 EXE 返回共享冲突 32 → 识别为占用；只读文件单独识别；访问被拒绝单独记录为“无法确认/被拒”；同时扫描 TS3 进程模块与辅助程序进程作为交叉验证。已加载插件 DLL 时 `InspectPluginFast` 返回 `DllInUse=True`/`AnyBlocking=True`，安装被拒绝且文件保持原状（回归测试实测）。
2. **真实操作能力检测**：唯一命名的临时探针文件执行“创建 → 写入 → 关闭 → 重命名 → 替换已有探针 → 删除 → 创建/移动/删除子目录”，另测 Temp、Backups、Logs 目录；不删除/不改写真实插件 DLL。结果以“正常/失败/无法确认”展示；任一项失败则安装/修复按钮禁用并显示受限状态。测试覆盖 System32 受限目录（报告不可写）与目标为文件（报告不可用）。
3. **只读/占用/事务**：清除只读属性后以改名方式移出旧文件；先备份到 `%LOCALAPPDATA%\TS3ScreenShare\Backups\pre-<版本>-<时间>`；目标卷独立暂存目录 `.ts3ss-new-<guid>`；全部复制（不跨卷移动）；验证失败自动回滚（回归注入 after-swap、after-register 均恢复原文件/清单/注册项）；事务日志支持下次启动恢复。
4. **等待 TS3 退出**：检测到 TS3 加载插件或文件占用时不强杀 TS3、不删加载中的 DLL；提示用户正常退出，提供【等待自动卸载/安装】【重新检测】【取消】；文件释放后自动继续（GUI 用独立进程锁定 DLL 模拟验证；真实 TS3 加载场景未验证）。
5. **普通用户权限**：`requestedExecutionLevel level="asInvoker" uiAccess="false"`，无 runas/requireAdministrator/highestAvailable/自动提权/服务/计划任务；只写当前用户目录与 HKCU 卸载项；不写 Program Files/Windows/HKLM。
6. **日志与诊断**：`%LOCALAPPDATA%\TS3ScreenShare\Logs\install-*.log` 记录版本、操作、时间、失败步骤、文件操作类型、源/目标路径、HRESULT、Win32、文件属性、占用状态、提权/完整性级别、回滚结果；错误对话框提供【重新尝试】【复制诊断报告】【打开日志目录】；复制报告脱敏用户名、IP、域名、URL、密码/令牌。

## 三、尚未确认/未验证
- 不同 Windows 账户（真正的独立标准用户账户）未测试；当前测试账户是管理员组但 UAC 过滤的未提权进程（Medium，Administrators deny-only）。这是按账户类型区分的测试限制，不把它冒充成“真实标准用户账户测试”。
- 未观察到/无法确认第三方安全软件或 Windows 受控文件夹访问历史拦截；若存在，V1.1.4 只能报告真实失败与限制，不会绕过。
- 真实 TeamSpeak 3 加载 V1.1.4 插件时的等待提示与卸载自动继续未验证（仅文件占用模拟验证）；官方 `.ts3_plugin` V1.1.4 完整安装未执行（见测试报告）。
- 跨磁盘/跨卷替换路径已按设计统一为“临时目录解压 + 目标卷复制暂存”，但仅在同一台机器 C:/E: 不同运行位置验证了 EXE 启动与安装；未在双物理磁盘环境做专门测试。
