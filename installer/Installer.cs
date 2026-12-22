// TS3-ScreenShare V1.2.5 安装维护核心（单文件 .NET Framework 4，asInvoker，不请求管理员权限/UAC）
// 设计：真实文件操作能力检测；只写当前用户目录；临时/缓存/日志/备份/维护程序位于 %LOCALAPPDATA%\TS3ScreenShare；
// 事务式安装/更新/修复/卸载（校验、备份、目标卷暂存、回滚、中断恢复日志）；当前用户 HKCU 卸载入口。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("TS3 ScreenShare")]
[assembly: AssemblyDescription("TS3 ScreenShare 安装/维护程序（普通用户权限）")]
[assembly: AssemblyCompany("TS3-ScreenShare Project")]
[assembly: AssemblyProduct("TS3 ScreenShare")]
[assembly: AssemblyVersion("1.2.5.0")]
[assembly: AssemblyFileVersion("1.2.5.0")]

namespace Ts3ScreenShareInstaller
{
    internal class PluginOperationException : Exception
    {
        public readonly int Win32Code;
        public PluginOperationException(string message, int win32Code) : base(message)
        {
            Win32Code = win32Code;
            if (win32Code > 0) HResult = unchecked((int)(0x80070000u | ((uint)win32Code & 0xFFFFu)));
        }
        public PluginOperationException(string message, int win32Code, Exception inner) : base(message, inner)
        {
            Win32Code = win32Code;
            if (win32Code > 0) HResult = unchecked((int)(0x80070000u | ((uint)win32Code & 0xFFFFu)));
        }
    }

    internal sealed class PluginInUseException : PluginOperationException
    {
        public PluginInUseException(string message, int win32Code) : base(message, win32Code) { }
        public PluginInUseException(string message, int win32Code, Exception inner) : base(message, win32Code, inner) { }
    }

    internal enum PackageState
    {
        NotInstalled,
        Current,
        UpdateAvailable,
        NewerInstalled,
        Damaged,
        Residue
    }

    internal enum FileAccessState
    {
        Missing,
        Free,
        InUse,
        ReadOnly,
        AccessDenied,
        Unknown
    }

    internal sealed class PluginInspect
    {
        public string Root = "";
        public bool Ts3Installed = false;
        public string Ts3InstallDir = null;
        public string Ts3Exe = null;
        public bool Ts3X86Only = false;
        public string Ts3Version = null;
        public bool RootExists = false;
        public bool Installed = false;
        public bool Partial = false;
        public string InstalledVersion = null;
        public string PluginDllVersion = null;
        public string HelperVersion = null;
        public string MaintenanceVersion = null;
        public bool Ts3Running = false;
        public bool Ts3UsingPlugin = false;
        public bool DllInUse = false;
        public bool DllAccessDenied = false;
        public bool DllReadOnly = false;
        public bool HelperRunning = false;
        public bool HelperInUse = false;
        public bool HelperReadOnly = false;
        public bool LockUnknown = false;
        public bool Writable = false;
        public bool IntegrityOk = true;
        public string IntegrityDetail = "";
        public bool WebView2Installed = false;
        public bool WebView2Unknown = false;
        public string WebView2Version = "";
        public bool ManifestExists = false;
        public bool ManifestRootMatches = false;
        public bool RegistryEntryExists = false;
        public bool RegistryRootMatches = false;
        public bool MaintenanceExists = false;
        public long InstalledSizeBytes = 0;
        public PackageState State = PackageState.NotInstalled;
        public CapabilityCheck Capabilities = null;

        public bool AnyBlocking { get { return Ts3UsingPlugin || DllInUse || HelperRunning || HelperInUse; } }
        public bool HasAnyInstallation { get { return Installed || Partial; } }
    }

    internal sealed class CapabilityCheck
    {
        public bool Elevated = false;
        public string IntegrityLevel = "未知";
        public bool IsLowIntegrity = false;
        public string UserName = "";
        public string UserSid = "";
        public string TargetOwner = "";
        public bool OwnerKnown = false;
        public bool TargetOwnerIsUser = false;
        public bool RootExists = false;
        public bool CreateFileOk = false;
        public bool WriteFileOk = false;
        public bool RenameFileOk = false;
        public bool ReplaceExistingOk = false;
        public bool DeleteFileOk = false;
        public bool CreateSubdirOk = false;
        public bool MoveDirOk = false;
        public bool TempOpsOk = false;
        public bool BackupDirOk = false;
        public bool LogsDirOk = false;
        public bool RequiredOk = false;
        public bool Writable = false;
        public string Summary = "";
        public string Details = "";
        public List<string> Lines = new List<string>();
    }

    internal sealed class InstallManifest
    {
        public string Root = "";
        public string Version = "";
        public string InstalledAt = "";
        public string MaintenancePath = "";
        public int FileCount = 0;
    }

    internal sealed class TransactionJournal
    {
        public string Operation = "";
        public string Root = "";
        public string OldDir = "";
        public string NewDir = "";
        public string TombDir = "";
        public string BackupDir = "";
        public string Phase = "";
        public string PreviousVersion = "";
        public bool HadOldInstall = false;
    }

    internal static class InstallLog
    {
        private static string _file = "";
        private static string _operation = "";
        private static string _localDir = "";

        internal static string LogsDirectory(string localDataDir) { return Path.Combine(localDataDir, "Logs"); }
        internal static string CurrentLogFile { get { return _file; } }

        internal static void Start(string localDataDir, string operation)
        {
            _localDir = localDataDir;
            _operation = operation;
            try
            {
                string dir = LogsDirectory(localDataDir);
                Directory.CreateDirectory(dir);
                _file = Path.Combine(dir, "install-" + DateTime.Now.ToString("yyyyMMdd") + ".log");
                string who = PluginOps.CurrentUserIdentity();
                Write("INFO", "启动", "操作=" + operation + " 软件版本=" + PluginOps.PackageVersion +
                    " 程序=" + SafeExePath() + " 当前用户=" + who +
                    " 是否提权=" + (PluginOps.IsProcessElevated() ? "是" : "否") + " 工作目录=" + SafeCurrentDir());
            }
            catch { _file = ""; }
        }

        private static string SafeExePath()
        {
            try { return Application.ExecutablePath; } catch { return "未知"; }
        }

        private static string SafeCurrentDir()
        {
            try { return Environment.CurrentDirectory; } catch { return "未知"; }
        }

        internal static void Write(string level, string step, string message)
        {
            try
            {
                if (string.IsNullOrEmpty(_file)) return;
                string line = "[" + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff") + "][V" + PluginOps.PackageVersion + "][" + _operation + "][" + level + "][" + step + "] " + message;
                File.AppendAllText(_file, line + "\r\n", new UTF8Encoding(false));
            }
            catch { }
        }

        internal static void Info(string step, string message) { Write("INFO", step, message); }
        internal static void Warn(string step, string message) { Write("WARN", step, message); }
        internal static void Error(string step, string message) { Write("ERROR", step, message); }

        internal static void Failure(string step, string fileOp, string src, string dst, Exception ex, string attrs, string lockState, string rollback)
        {
            int code = PluginOps.CodeOf(ex);
            string msg = ex == null ? "" : ex.Message;
            Write("ERROR", step,
                "失败步骤=" + step + " 文件操作=" + fileOp +
                " 源路径=" + (src ?? "") + " 目标路径=" + (dst ?? "") +
                " HRESULT=0x" + (ex == null ? "00000000" : ex.HResult.ToString("X8")) +
                " Win32=" + code + " 错误=" + msg +
                " 文件属性=" + (attrs ?? "未知") + " 占用状态=" + (lockState ?? "未知") +
                " 当前用户提权=" + (PluginOps.IsProcessElevated() ? "是" : "否") +
                " 回滚结果=" + (rollback ?? "无"));
            string friendly = PluginOps.FriendlyError(code, msg);
            if (!string.IsNullOrEmpty(friendly)) Write("ERROR", step, "中文诊断=" + friendly);
        }

        internal static string Tail(int maxLines)
        {
            try
            {
                if (string.IsNullOrEmpty(_file) || !File.Exists(_file)) return "";
                string[] lines = File.ReadAllLines(_file, Encoding.UTF8);
                int start = Math.Max(0, lines.Length - maxLines);
                StringBuilder sb = new StringBuilder();
                for (int i = start; i < lines.Length; ++i) sb.AppendLine(lines[i]);
                return sb.ToString();
            }
            catch { return ""; }
        }
    }

    internal static class NativeMethods
    {
        internal const uint GENERIC_WRITE = 0x40000000;
        internal const uint FILE_SHARE_READ = 0x1;
        internal const uint FILE_SHARE_WRITE = 0x2;
        internal const uint FILE_SHARE_DELETE = 0x4;
        internal const uint OPEN_EXISTING = 3;
        internal const uint INVALID_FILE_ATTRIBUTES = 0xFFFFFFFF;
        internal const uint TOKEN_QUERY = 0x0008;
        internal const int TokenElevation = 20;
        internal const int TokenIntegrityLevel = 25;

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        internal static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
        [DllImport("kernel32.dll", SetLastError = true)]
        internal static extern bool CloseHandle(IntPtr handle);
        [DllImport("kernel32.dll", SetLastError = true)]
        internal static extern uint GetFileAttributesW(string name);
        [DllImport("kernel32.dll")]
        internal static extern IntPtr GetCurrentProcess();
        [DllImport("advapi32.dll", SetLastError = true)]
        internal static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
        [DllImport("advapi32.dll", SetLastError = true)]
        internal static extern bool GetTokenInformation(IntPtr token, int infoClass, out uint info, uint length, out uint returned);

        [StructLayout(LayoutKind.Sequential)]
        internal struct TOKEN_ELEVATION
        {
            public uint TokenIsElevated;
        }
        [DllImport("advapi32.dll", SetLastError = true)]
        internal static extern bool GetTokenInformation(IntPtr token, int infoClass, out TOKEN_ELEVATION info, uint length, out uint returned);
        [DllImport("advapi32.dll", SetLastError = true)]
        internal static extern bool GetTokenInformation(IntPtr token, int infoClass, IntPtr info, int length, out int returned);
        [DllImport("advapi32.dll")]
        internal static extern IntPtr GetSidSubAuthorityCount(IntPtr sid);
        [DllImport("advapi32.dll")]
        internal static extern IntPtr GetSidSubAuthority(IntPtr sid, uint index);
    }

    internal static class PluginOps
    {
        internal const string PluginDll = "TS3ScreenShare_win64.dll";
        internal const string HelperFolder = "TS3ScreenShare";
        internal const string PackageVersion = "1.2.5";
        internal const string PayloadResource = "TS3SS.payload.ts3_plugin";
        internal const string ManifestResource = "TS3SS.payload.sha256";
        internal const string ProgramFileName = "TS3-ScreenShare.exe";
        internal const string OldManagerFileName = "TS3-ScreenShare-安装管理器.exe";
        internal const string UninstallKeyDefault = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\TS3ScreenShare";
        internal const string WebView2ClientGuid = "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";

        // 测试隔离：卸载注册表子键覆盖与维护程序源文件覆盖（仅回归测试通过反射设置）
        internal static string RegistrySubKeyOverride = null;
        internal static string MaintenanceSourceExeOverride = null;
        internal static string TestFailStep = null;
        internal static string TestWebView2Override = null;
        internal static Action<string> StepReporter = null;

        internal static void ReportStep(string step)
        {
            try { if (StepReporter != null) StepReporter(step); } catch { }
        }

        internal static string RegistrySubKey
        {
            get { return string.IsNullOrEmpty(RegistrySubKeyOverride) ? UninstallKeyDefault : RegistrySubKeyOverride; }
        }

        private static readonly string[] RequiredHelperFiles = new string[]
        {
            "ScreenShare.exe",
            "version.txt",
            "default-config.json",
            "wwwroot\\index.html",
            "wwwroot\\app.js",
            "wwwroot\\net-core.js",
            "wwwroot\\app.css",
            "locales\\zh-CN.json"
        };

        private static readonly string[] LegacyRequiredHelperFiles = new string[]
        {
            "ScreenShare.exe",
            "version.txt",
            "wwwroot\\index.html",
            "wwwroot\\app.js",
            "wwwroot\\net-core.js",
            "wwwroot\\app.css",
            "locales\\zh-CN.json"
        };

        private static readonly string[] IntegrityCheckFiles = new string[]
        {
            PluginDll,
            HelperFolder + "/ScreenShare.exe",
            HelperFolder + "/version.txt",
            HelperFolder + "/wwwroot/index.html",
            HelperFolder + "/wwwroot/app.js",
            HelperFolder + "/wwwroot/net-core.js",
            HelperFolder + "/locales/zh-CN.json"
        };

        // ---------- 路径约定 ----------
        internal static string PersonalDataDir(string appDataDir)
        {
            if (string.IsNullOrEmpty(appDataDir)) return appDataDir;
            string trimmed = appDataDir.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            if (string.Equals(Path.GetFileName(trimmed), "TS3ScreenShare", StringComparison.OrdinalIgnoreCase)) return trimmed;
            return Path.Combine(trimmed, "TS3ScreenShare");
        }
        internal static string TempDir(string localDataDir) { return Path.Combine(localDataDir, "Temp"); }
        internal static string CacheDir(string localDataDir) { return Path.Combine(localDataDir, "Cache"); }
        internal static string LogsDir(string localDataDir) { return Path.Combine(localDataDir, "Logs"); }
        internal static string BackupsDir(string localDataDir) { return Path.Combine(localDataDir, "Backups"); }
        internal static string MaintenanceDir(string localDataDir) { return Path.Combine(localDataDir, "Maintenance"); }
        internal static string MaintenanceExe(string localDataDir) { return Path.Combine(MaintenanceDir(localDataDir), ProgramFileName); }
        internal static string TransactionDir(string localDataDir) { return Path.Combine(localDataDir, "Transaction"); }
        internal static string ShortId() { return Guid.NewGuid().ToString("N").Substring(0, 8); }
        internal static string InstallManifestPath(string localDataDir) { return Path.Combine(localDataDir, "installed.json"); }
        internal static string JournalPath(string localDataDir) { return Path.Combine(TransactionDir(localDataDir), "pending.txt"); }

        internal static void EnsureDir(string dir)
        {
            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
        }

        // ---------- 错误/身份/文件状态 ----------
        internal static int CodeOf(Exception ex)
        {
            Exception cur = ex;
            int best = 0;
            while (cur != null)
            {
                int c = cur.HResult & 0xFFFF;
                if (c != 0) best = c;
                cur = cur.InnerException;
            }
            return best;
        }

        internal static bool IsInUseCode(Exception ex)
        {
            int c = CodeOf(ex);
            return c == 32 || c == 33;
        }

        internal static bool IsAccessCode(Exception ex)
        {
            int c = CodeOf(ex);
            return c == 5 || c == 1314;
        }

        internal static bool IsProcessElevated()
        {
            try
            {
                IntPtr token = IntPtr.Zero;
                if (!NativeMethods.OpenProcessToken(NativeMethods.GetCurrentProcess(), NativeMethods.TOKEN_QUERY, out token)) return false;
                try
                {
                    NativeMethods.TOKEN_ELEVATION elev;
                    uint ret;
                    if (NativeMethods.GetTokenInformation(token, NativeMethods.TokenElevation, out elev, (uint)Marshal.SizeOf(typeof(NativeMethods.TOKEN_ELEVATION)), out ret))
                        return elev.TokenIsElevated != 0;
                }
                finally { NativeMethods.CloseHandle(token); }
            }
            catch { }
            return false;
        }

        /// <summary>读取当前进程令牌完整性级别 RID（2000=Low, 3000=Medium, 4000=High, 5000=System）。</summary>
        internal static int GetIntegrityRid()
        {
            try
            {
                IntPtr token = IntPtr.Zero;
                if (!NativeMethods.OpenProcessToken(NativeMethods.GetCurrentProcess(), NativeMethods.TOKEN_QUERY, out token)) return -1;
                try
                {
                    int len = 0;
                    NativeMethods.GetTokenInformation(token, NativeMethods.TokenIntegrityLevel, IntPtr.Zero, 0, out len);
                    if (len <= 0) return -1;
                    IntPtr buf = Marshal.AllocHGlobal(len);
                    try
                    {
                        int ret;
                        if (!NativeMethods.GetTokenInformation(token, NativeMethods.TokenIntegrityLevel, buf, len, out ret)) return -1;
                        IntPtr sid = Marshal.ReadIntPtr(buf);
                        if (sid == IntPtr.Zero) return -1;
                        IntPtr cntPtr = NativeMethods.GetSidSubAuthorityCount(sid);
                        if (cntPtr == IntPtr.Zero) return -1;
                        byte count = Marshal.ReadByte(cntPtr);
                        if (count == 0) return -1;
                        IntPtr ridPtr = NativeMethods.GetSidSubAuthority(sid, (uint)(count - 1));
                        if (ridPtr == IntPtr.Zero) return -1;
                        return Marshal.ReadInt32(ridPtr);
                    }
                    finally { Marshal.FreeHGlobal(buf); }
                }
                finally { NativeMethods.CloseHandle(token); }
            }
            catch { return -1; }
        }

        internal static string IntegrityLevelName(int rid)
        {
            if (rid < 0) return "未知";
            if (rid < 0x1000) return "Untrusted";
            if (rid < 0x2000) return "Low";
            if (rid < 0x3000) return "Medium";
            if (rid < 0x4000) return "High";
            return "System";
        }

        internal static string IntegrityLevelName() { return IntegrityLevelName(GetIntegrityRid()); }

        internal static bool IsLowIntegrity()
        {
            int rid = GetIntegrityRid();
            return rid >= 0 && rid < 0x2000;
        }

        internal static string CurrentUserIdentity()
        {
            try
            {
                WindowsIdentity id = WindowsIdentity.GetCurrent();
                if (id == null) return "未知";
                return id.Name + " (" + (id.User == null ? "?" : id.User.Value) + ")";
            }
            catch { return "未知"; }
        }

        internal static string CurrentUserSid()
        {
            try { WindowsIdentity id = WindowsIdentity.GetCurrent(); return id.User == null ? "" : id.User.Value; }
            catch { return ""; }
        }

        internal static bool HasReadOnlyAttribute(string path)
        {
            try
            {
                if (!File.Exists(path)) return false;
                return (File.GetAttributes(path) & FileAttributes.ReadOnly) != 0;
            }
            catch { return false; }
        }

        internal static string AttributesText(string path)
        {
            try
            {
                if (File.Exists(path)) return File.GetAttributes(path).ToString();
                if (Directory.Exists(path)) return File.GetAttributes(path).ToString();
                return "不存在";
            }
            catch (Exception ex) { return "无法读取(" + ex.GetType().Name + ")"; }
        }

        /// <summary>以真实写入打开（不写入内容、不修改文件）检测占用：已加载 DLL/运行中 EXE 对 GENERIC_WRITE 会返回共享冲突；
        /// 不能使用只读打开（对已加载 DLL 会成功，V1.1.3 因此误报“未占用”）。</summary>
        internal static FileAccessState GetFileAccessState(string path)
        {
            if (string.IsNullOrEmpty(path) || !File.Exists(path)) return FileAccessState.Missing;
            if (HasReadOnlyAttribute(path)) return FileAccessState.ReadOnly;
            try
            {
                IntPtr h = NativeMethods.CreateFileW(path, NativeMethods.GENERIC_WRITE,
                    NativeMethods.FILE_SHARE_READ | NativeMethods.FILE_SHARE_WRITE | NativeMethods.FILE_SHARE_DELETE,
                    IntPtr.Zero, NativeMethods.OPEN_EXISTING, 0, IntPtr.Zero);
                if (h != new IntPtr(-1))
                {
                    NativeMethods.CloseHandle(h);
                    return FileAccessState.Free;
                }
                int err = Marshal.GetLastWin32Error();
                if (err == 32 || err == 33) return FileAccessState.InUse;
                if (err == 5) return FileAccessState.AccessDenied;
                return FileAccessState.Unknown;
            }
            catch { return FileAccessState.Unknown; }
        }

        internal static bool FileInUse(string path)
        {
            return GetFileAccessState(path) == FileAccessState.InUse;
        }

        internal static bool ProcessHasModule(Process p, string[] fullPaths)
        {
            try
            {
                foreach (ProcessModule m in p.Modules)
                {
                    string fn;
                    try { fn = Path.GetFullPath(m.FileName); } catch { continue; }
                    foreach (string target in fullPaths)
                    {
                        if (!string.IsNullOrEmpty(target) && string.Equals(fn, target, StringComparison.OrdinalIgnoreCase)) return true;
                    }
                }
            }
            catch { }
            return false;
        }

        private static string SafeFullPath(string p)
        {
            try { return string.IsNullOrEmpty(p) ? null : Path.GetFullPath(p); } catch { return null; }
        }

        internal static bool IsPathMappedByProcesses(string path, out bool scanIncomplete)
        {
            scanIncomplete = false;
            string full = SafeFullPath(path);
            if (string.IsNullOrEmpty(full)) return false;
            string[] targets = new string[] { full };
            Process[] all;
            try { all = Process.GetProcesses(); } catch { scanIncomplete = true; return false; }
            try
            {
                foreach (Process p in all)
                {
                    if (p.Id == Process.GetCurrentProcess().Id) continue;
                    try
                    {
                        ProcessModuleCollection mods = p.Modules;
                        foreach (ProcessModule m in mods)
                        {
                            string fn;
                            try { fn = Path.GetFullPath(m.FileName); } catch { continue; }
                            if (string.Equals(fn, full, StringComparison.OrdinalIgnoreCase)) return true;
                        }
                    }
                    catch { scanIncomplete = true; }
                }
            }
            finally { foreach (Process p in all) { try { p.Dispose(); } catch { } } }
            return false;
        }

        // ---------- 目录/TS3 检测 ----------
        internal static string NormalizePluginDir(string path)
        {
            if (string.IsNullOrEmpty(path)) return null;
            string p = path.Trim().Trim('"');
            if (p.Length == 0) return null;
            try { p = Path.GetFullPath(p); } catch { return null; }
            string trimmed = p.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            if (string.Equals(Path.GetFileName(trimmed), "plugins", StringComparison.OrdinalIgnoreCase)) return trimmed;
            string sub = Path.Combine(trimmed, "plugins");
            if (Directory.Exists(sub)) return sub;
            string cfg = Path.Combine(trimmed, "TS3Client");
            if (Directory.Exists(Path.Combine(cfg, "plugins"))) return Path.Combine(cfg, "plugins");
            if (string.Equals(Path.GetFileName(trimmed), "TS3Client", StringComparison.OrdinalIgnoreCase)) return sub;
            return trimmed;
        }

        internal static string ResolvePluginDir(string appData, string installDir, string explicitTarget, string savedTarget, bool savedTargetExists)
        {
            if (!string.IsNullOrEmpty(explicitTarget)) return NormalizePluginDir(explicitTarget);
            if (!string.IsNullOrEmpty(savedTarget) && savedTargetExists) return NormalizePluginDir(savedTarget);
            string cfgBase = Path.Combine(appData, "TS3Client");
            if (Directory.Exists(cfgBase)) return Path.Combine(cfgBase, "plugins");
            if (!string.IsNullOrEmpty(installDir)) return Path.Combine(cfgBase, "plugins");
            return null;
        }

        internal static bool IsTs3InstallDir(string dir)
        {
            if (string.IsNullOrEmpty(dir)) return false;
            try
            {
                return File.Exists(Path.Combine(dir, "ts3client_win64.exe")) ||
                       File.Exists(Path.Combine(dir, "ts3client_win32.exe"));
            }
            catch { return false; }
        }

        private static string ReadRegistryInstallDir(RegistryHive hive, RegistryView view)
        {
            try
            {
                using (RegistryKey baseKey = RegistryKey.OpenBaseKey(hive, view))
                using (RegistryKey k = baseKey.OpenSubKey(@"SOFTWARE\TeamSpeak 3 Client"))
                {
                    if (k == null) return null;
                    string v = k.GetValue("") as string;
                    if (!string.IsNullOrEmpty(v)) return v;
                }
            }
            catch { }
            return null;
        }

        internal static string FindTs3InstallDir()
        {
            string[] dirs = new string[]
            {
                ReadRegistryInstallDir(RegistryHive.LocalMachine, RegistryView.Registry64),
                ReadRegistryInstallDir(RegistryHive.LocalMachine, RegistryView.Registry32),
                ReadRegistryInstallDir(RegistryHive.CurrentUser, RegistryView.Default)
            };
            foreach (string d in dirs) if (IsTs3InstallDir(d)) return d;
            try
            {
                string pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
                string d86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
                foreach (string d in new string[] { Path.Combine(pf, "TeamSpeak 3 Client"), Path.Combine(d86, "TeamSpeak 3 Client") })
                    if (IsTs3InstallDir(d)) return d;
            }
            catch { }
            List<Process> ps = GetTs3Processes();
            try
            {
                foreach (Process p in ps)
                {
                    try
                    {
                        string exe = p.MainModule.FileName;
                        string dir = Path.GetDirectoryName(exe);
                        if (IsTs3InstallDir(dir)) return dir;
                    }
                    catch { }
                }
            }
            finally { DisposeList(ps); }
            return null;
        }

        internal static string DetectPluginDir(string appData, string installDir)
        {
            string cfgEnv = Environment.GetEnvironmentVariable("TS3_CONFIG_DIR");
            if (!string.IsNullOrEmpty(cfgEnv))
            {
                string cfg = cfgEnv.Trim().Trim('"');
                string c1 = Path.Combine(cfg, "TS3Client", "plugins");
                string c2 = Path.Combine(cfg, "plugins");
                if (Directory.Exists(c1) || File.Exists(Path.Combine(cfg, "TS3Client", "settings.db"))) return c1;
                if (Directory.Exists(c2) || File.Exists(Path.Combine(cfg, "settings.db"))) return c2;
                if (Directory.Exists(cfg) && string.Equals(Path.GetFileName(cfg.TrimEnd('\\', '/')), "TS3Client", StringComparison.OrdinalIgnoreCase))
                    return Path.Combine(cfg, "plugins");
            }
            string cfgBase = Path.Combine(appData, "TS3Client");
            if (Directory.Exists(cfgBase)) return Path.Combine(cfgBase, "plugins");
            if (!string.IsNullOrEmpty(installDir))
            {
                string instPlugins = Path.Combine(installDir, "plugins");
                if (Directory.Exists(instPlugins) && IsDirectoryWritable(instPlugins)) return instPlugins;
                return Path.Combine(cfgBase, "plugins");
            }
            return null;
        }

        internal static bool IsDirectoryWritable(string dir)
        {
            try
            {
                bool a,b,c,d,e,f,g;
                string error;
                TestOneFileOps(dir, "dir", out a,out b,out c,out d,out e,out f,out g,out error);
                return a && b && c && d && e && f && g && string.IsNullOrEmpty(error);
            }
            catch { return false; }
        }

        internal static bool CanWriteTarget(string root)
        {
            if (string.IsNullOrEmpty(root)) return false;
            try
            {
                string dir = root;
                while (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir)) dir = Path.GetDirectoryName(dir.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar));
                if (string.IsNullOrEmpty(dir)) return false;
                return IsDirectoryWritable(dir);
            }
            catch { return false; }
        }

        // ---------- 进程监听/占用 ----------
        internal static List<Process> GetTs3Processes()
        {
            List<Process> list = new List<Process>();
            string[] names = new string[] { "ts3client_win64", "ts3client_win32", "ts3client" };
            foreach (string name in names)
            {
                try
                {
                    Process[] ps = Process.GetProcessesByName(name);
                    foreach (Process p in ps) list.Add(p);
                }
                catch { }
            }
            return list;
        }

        internal static List<Process> GetHelperProcesses(string root)
        {
            List<Process> list = new List<Process>();
            try
            {
                string helperDir = string.IsNullOrEmpty(root) ? null : Path.Combine(root, HelperFolder);
                Process[] ps = Process.GetProcessesByName("ScreenShare");
                foreach (Process p in ps)
                {
                    bool mine = true;
                    try
                    {
                        if (!string.IsNullOrEmpty(helperDir))
                        {
                            string path = p.MainModule.FileName;
                            mine = string.Equals(Path.GetDirectoryName(path), helperDir, StringComparison.OrdinalIgnoreCase);
                        }
                    }
                    catch { mine = true; }
                    if (mine) list.Add(p); else p.Dispose();
                }
            }
            catch { }
            return list;
        }

        internal static void DisposeList(List<Process> ps)
        {
            if (ps == null) return;
            foreach (Process p in ps) { try { p.Dispose(); } catch { } }
        }

        internal static bool TryCloseHelperProcesses(string root, int waitMs, out string detail)
        {
            detail = "";
            List<Process> helpers = GetHelperProcesses(root);
            try
            {
                if (helpers.Count == 0) return true;
                detail = "请求本插件辅助程序正常关闭（窗口关闭）";
                foreach (Process p in helpers) { try { p.CloseMainWindow(); } catch { } }
                DateTime end = DateTime.UtcNow.AddMilliseconds(waitMs);
                while (DateTime.UtcNow < end)
                {
                    bool any = false;
                    foreach (Process p in helpers) { try { if (!p.HasExited) { any = true; break; } } catch { } }
                    if (!any) { detail += "；已正常退出"; return true; }
                    System.Threading.Thread.Sleep(100);
                }
                detail += "；仍在运行";
                return false;
            }
            finally { DisposeList(helpers); }
        }

        internal static string DescribeLockState(PluginInspect ins)
        {
            if (ins == null) return "未检测";
            if (ins.Ts3UsingPlugin) return "TeamSpeak 3 正在加载本插件 DLL";
            if (ins.DllInUse) return "插件 DLL 正被其它进程占用";
            if (ins.HelperRunning) return "辅助程序 ScreenShare.exe 正在运行";
            if (ins.HelperInUse) return "辅助程序文件正被占用";
            if (ins.DllReadOnly || ins.HelperReadOnly) return "文件带只读属性（安装时可自动清除）";
            if (ins.DllAccessDenied) return "DLL 访问被拒绝（无法确认是否占用）";
            if (ins.LockUnknown) return "占用状态无法确认";
            return "未占用";
        }

        // ---------- 版本 ----------
        internal static string NormalizeVersion(string s)
        {
            if (string.IsNullOrEmpty(s)) return null;
            Match m = Regex.Match(s, @"(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?");
            if (!m.Success) return null;
            return m.Groups[1].Value + "." + m.Groups[2].Value + "." + m.Groups[3].Value;
        }

        internal static string FileVersionOf(string path)
        {
            try
            {
                if (string.IsNullOrEmpty(path) || !File.Exists(path)) return null;
                FileVersionInfo fi = FileVersionInfo.GetVersionInfo(path);
                string v = NormalizeVersion(fi.ProductVersion);
                if (string.IsNullOrEmpty(v)) v = NormalizeVersion(fi.FileVersion);
                return v;
            }
            catch { return null; }
        }

        internal static string PluginDllVersion(string root)
        {
            return string.IsNullOrEmpty(root) ? null : FileVersionOf(Path.Combine(root, PluginDll));
        }

        internal static string HelperVersion(string root)
        {
            if (string.IsNullOrEmpty(root)) return null;
            try
            {
                string vf = Path.Combine(root, HelperFolder, "version.txt");
                if (File.Exists(vf))
                {
                    string v = NormalizeVersion(File.ReadAllText(vf, Encoding.UTF8).Trim());
                    if (!string.IsNullOrEmpty(v)) return v;
                }
            }
            catch { }
            return FileVersionOf(Path.Combine(root, HelperFolder, "ScreenShare.exe"));
        }

        internal static string InstalledVersion(string root)
        {
            string dllV = PluginDllVersion(root);
            if (!string.IsNullOrEmpty(dllV)) return dllV;
            string helperV = HelperVersion(root);
            if (!string.IsNullOrEmpty(helperV)) return helperV;
            return null;
        }

        internal static bool IsNewerVersion(string package, string installed)
        {
            if (string.IsNullOrEmpty(installed)) return true;
            try { return new Version(package) > new Version(installed); }
            catch { return true; }
        }

        // ---------- WebView2 Runtime 检测 ----------
        internal static bool DetectWebView2(out string version, out bool unknown)
        {
            version = "";
            unknown = false;
            if (!string.IsNullOrEmpty(TestWebView2Override))
            {
                if (TestWebView2Override == "missing") return false;
                if (TestWebView2Override == "unknown") { unknown = true; return false; }
                if (TestWebView2Override == "ok") { version = "99.0.0.0"; return true; }
            }
            try
            {
                string[] views = new string[] { "pv" };
                RegistryHive[] hives = new RegistryHive[] { RegistryHive.LocalMachine, RegistryHive.CurrentUser };
                RegistryView[] rviews = new RegistryView[] { RegistryView.Registry64, RegistryView.Registry32 };
                foreach (RegistryHive hive in hives)
                {
                    foreach (RegistryView view in rviews)
                    {
                        try
                        {
                            using (RegistryKey baseKey = RegistryKey.OpenBaseKey(hive, view))
                            using (RegistryKey k = baseKey.OpenSubKey(@"Software\Microsoft\EdgeUpdate\Clients\" + WebView2ClientGuid))
                            {
                                if (k != null)
                                {
                                    string pv = k.GetValue("pv") as string;
                                    if (!string.IsNullOrEmpty(pv) && pv != "0.0.0.0") { version = pv; return true; }
                                }
                            }
                        }
                        catch { }
                    }
                }
                string[] roots = new string[]
                {
                    Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "Microsoft", "EdgeWebView", "Application"),
                    Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Microsoft", "EdgeWebView", "Application"),
                    string.IsNullOrEmpty(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData)) ? "" : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Microsoft", "EdgeWebView", "Application")
                };
                foreach (string root in roots)
                {
                    if (string.IsNullOrEmpty(root) || !Directory.Exists(root)) continue;
                    string[] dirs = Directory.GetDirectories(root);
                    Array.Sort(dirs);
                    Array.Reverse(dirs);
                    foreach (string d in dirs)
                    {
                        string exe = Path.Combine(d, "msedgewebview2.exe");
                        if (File.Exists(exe)) { version = Path.GetFileName(d); return true; }
                    }
                }
                return false;
            }
            catch { unknown = true; return false; }
        }

        // ---------- 真实操作能力检测 ----------
        internal static string TestOneFileOps(string dir, string prefix, out bool createOk, out bool writeOk, out bool renameOk, out bool replaceOk, out bool deleteOk, out bool subdirOk, out bool moveDirOk, out string error)
        {
            createOk = writeOk = renameOk = replaceOk = deleteOk = subdirOk = moveDirOk = false;
            error = "";
            string baseName = "ts3ss-cap-" + prefix + "-" + Guid.NewGuid().ToString("N");
            string f1 = Path.Combine(dir, baseName + ".tmp");
            string f2 = Path.Combine(dir, baseName + ".new");
            string f3 = Path.Combine(dir, baseName + ".existing");
            string sub = Path.Combine(dir, baseName + "-dir");
            string sub2 = Path.Combine(dir, baseName + "-dir-renamed");
            try
            {
                using (FileStream fs = new FileStream(f1, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                {
                    createOk = true;
                    byte[] data = Encoding.UTF8.GetBytes("TS3ScreenShare capability probe");
                    fs.Write(data, 0, data.Length);
                    fs.Flush();
                    writeOk = true;
                }
                string f1r = f1 + ".renamed";
                File.Move(f1, f1r);
                renameOk = true;
                // 已有文件替换（使用自建临时文件，绝不触碰真实插件 DLL）
                File.WriteAllText(f3, "old");
                File.WriteAllText(f2, "new");
                File.Replace(f2, f3, null);
                replaceOk = true;
                File.Delete(f3);
                File.Delete(f1r);
                deleteOk = true;
                Directory.CreateDirectory(sub);
                string sf = Path.Combine(sub, "a.tmp");
                File.WriteAllText(sf, "x");
                subdirOk = true;
                Directory.Move(sub, sub2);
                moveDirOk = true;
                Directory.Delete(sub2, true);
                return dir;
            }
            catch (Exception ex)
            {
                error = "文件能力测试失败（" + dir + "）：" + ex.Message + " [Win32 " + CodeOf(ex) + "]";
                return null;
            }
            finally
            {
                try { if (File.Exists(f1)) File.Delete(f1); } catch { }
                try { if (File.Exists(f1 + ".renamed")) File.Delete(f1 + ".renamed"); } catch { }
                try { if (File.Exists(f2)) File.Delete(f2); } catch { }
                try { if (File.Exists(f3)) File.Delete(f3); } catch { }
                try { if (Directory.Exists(sub)) Directory.Delete(sub, true); } catch { }
                try { if (Directory.Exists(sub2)) Directory.Delete(sub2, true); } catch { }
            }
        }

        internal static CapabilityCheck CheckCapabilities(string root, string localDataDir, string appDataDir)
        {
            CapabilityCheck c = new CapabilityCheck();
            c.Elevated = IsProcessElevated();
            int integrityRid = GetIntegrityRid();
            c.IntegrityLevel = IntegrityLevelName(integrityRid);
            c.IsLowIntegrity = integrityRid >= 0 && integrityRid < 0x2000;
            c.UserSid = CurrentUserSid();
            try { c.UserName = WindowsIdentity.GetCurrent().Name; } catch { c.UserName = "未知"; }
            try
            {
                string ownerDir = root;
                while (!string.IsNullOrEmpty(ownerDir) && !Directory.Exists(ownerDir))
                    ownerDir = Path.GetDirectoryName(ownerDir.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar));
                if (!string.IsNullOrEmpty(ownerDir) && Directory.Exists(ownerDir))
                {
                    DirectorySecurity sec = Directory.GetAccessControl(ownerDir);
                    IdentityReference owner = sec.GetOwner(typeof(SecurityIdentifier));
                    c.TargetOwner = owner == null ? "" : owner.Value;
                    c.OwnerKnown = true;
                    c.TargetOwnerIsUser = !string.IsNullOrEmpty(c.UserSid) && string.Equals(c.TargetOwner, c.UserSid, StringComparison.OrdinalIgnoreCase);
                }
            }
            catch { c.OwnerKnown = false; }

            try
            {
                string targetDir = root;
                c.RootExists = !string.IsNullOrEmpty(root) && Directory.Exists(root);
                if (!string.IsNullOrEmpty(root) && File.Exists(root))
                {
                    c.Details += "目标路径是一个文件而不是目录：" + root + "\r\n";
                    targetDir = null;
                }
                else if (!c.RootExists)
                {
                    string parent = string.IsNullOrEmpty(root) ? null : Path.GetDirectoryName(root.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar));
                    while (!string.IsNullOrEmpty(parent) && !Directory.Exists(parent)) parent = Path.GetDirectoryName(parent);
                    targetDir = parent;
                }
                string err;
                bool created, write, rename, replace, del, subdir, movedir;
                if (!string.IsNullOrEmpty(targetDir) && Directory.Exists(targetDir))
                {
                    TestOneFileOps(targetDir, "t", out created, out write, out rename, out replace, out del, out subdir, out movedir, out err);
                    c.CreateFileOk = created; c.WriteFileOk = write; c.RenameFileOk = rename; c.ReplaceExistingOk = replace;
                    c.DeleteFileOk = del; c.CreateSubdirOk = subdir; c.MoveDirOk = movedir;
                    if (!string.IsNullOrEmpty(err)) c.Details += err + "\r\n";
                    // 测试 createSubdirOk 标志在 TestOneFileOps 中实际已覆盖；重新赋值防止未初始化语义
                    c.CreateSubdirOk = subdir;
                }
                else
                {
                    c.Details += "目标目录不存在且找不到可用父目录。\r\n";
                }
                // 临时目录与备份目录
                string temp = TempDir(localDataDir);
                try { Directory.CreateDirectory(temp); c.TempOpsOk = IsDirectoryWritable(temp) && Directory.Exists(temp); } catch (Exception ex) { c.TempOpsOk = false; c.Details += "临时目录不可用：" + ex.Message + "\r\n"; }
                string backups = BackupsDir(localDataDir);
                try { Directory.CreateDirectory(backups); c.BackupDirOk = IsDirectoryWritable(backups); } catch (Exception ex) { c.BackupDirOk = false; c.Details += "备份目录不可用：" + ex.Message + "\r\n"; }
                string logs = LogsDir(localDataDir);
                try { Directory.CreateDirectory(logs); c.LogsDirOk = IsDirectoryWritable(logs); } catch (Exception ex) { c.LogsDirOk = false; c.Details += "日志目录不可用：" + ex.Message + "\r\n"; }
                if (!string.IsNullOrEmpty(appDataDir))
                {
                    try
                    {
                        string personal = PersonalDataDir(appDataDir);
                        Directory.CreateDirectory(personal);
                    }
                    catch (Exception ex) { c.Details += "个人设置目录不可用：" + ex.Message + "\r\n"; }
                }
            }
            catch (Exception ex) { c.Details += "能力检测异常：" + ex.Message + "\r\n"; }

            bool support = true;
            foreach (string dir in new string[] { localDataDir, MaintenanceDir(localDataDir), TransactionDir(localDataDir) })
            {
                try
                {
                    CheckNotReparse(dir);
                    Directory.CreateDirectory(dir);
                    if (!IsDirectoryWritable(dir)) throw new IOException("无法创建、替换或清理文件");
                }
                catch (Exception ex) { support = false; c.Details += dir + " " + ex.Message + Environment.NewLine; }
            }
            if (!string.IsNullOrEmpty(root))
            {
                foreach (string file in new string[] { Path.Combine(root,PluginDll), Path.Combine(root,HelperFolder,"ScreenShare.exe"), MaintenanceExe(localDataDir), InstallManifestPath(localDataDir) })
                {
                    if (Directory.Exists(file)) { support = false; c.Details += "文件位置被目录占用：" + file + Environment.NewLine; continue; }
                    if (!File.Exists(file) || (file == MaintenanceExe(localDataDir) && IsRunningFromMaintenance(localDataDir))) continue;
                    IntPtr h = NativeMethods.CreateFileW(file, 0x10000, 7, IntPtr.Zero, NativeMethods.OPEN_EXISTING, 0, IntPtr.Zero);
                    if (h == new IntPtr(-1))
                    {
                        int code = Marshal.GetLastWin32Error();
                        if (!(code == 5 && HasReadOnlyAttribute(file)))
                        {
                            support = false;
                            c.Details += "无法确认替换权限：" + file + " Win32=" + code + Environment.NewLine;
                        }
                    }
                    else NativeMethods.CloseHandle(h);
                }
            }
            c.Lines.Add("维护、事务目录及现有文件替换检查：" + (support ? "通过" : "受限或无法确认"));
            c.RequiredOk = support && c.CreateFileOk && c.WriteFileOk && c.RenameFileOk && c.ReplaceExistingOk && c.DeleteFileOk
                && c.CreateSubdirOk && c.MoveDirOk && c.TempOpsOk && c.BackupDirOk;
            c.Writable = c.RequiredOk;
            c.Summary = c.RequiredOk
                ? (c.RootExists ? "检测正常（真实文件操作验证通过）" : "父目录可写（真实文件操作验证通过，插件目录将自动创建）")
                : (c.IsLowIntegrity ? "当前进程为低完整性级别（请将 EXE 复制到桌面/下载目录后运行）" : "文件操作受限或无法确认");
            c.Lines.Add("当前用户：" + c.UserName + "（SID " + c.UserSid + "）");
            c.Lines.Add("进程是否提权：" + (c.Elevated ? "是" : "否（asInvoker 普通权限）"));
            c.Lines.Add("进程完整性级别：" + c.IntegrityLevel + (c.IsLowIntegrity ? "（Low：无法写入普通用户 AppData/HKCU 注册表）" : ""));
            if (c.IsLowIntegrity)
                c.Details += "当前进程以低完整性级别（Low）运行。这通常是因为 EXE 所在目录带有 Low 完整性标签（沙盒/受限目录）或被系统降级；Windows 会拒绝对普通用户目录和 HKCU 注册表的写入。请把 TS3-ScreenShare.exe 复制到桌面或下载目录后运行；本程序不会修改系统安全策略或提权。\r\n";
            c.Lines.Add("目标目录是否存在：" + (c.RootExists ? "是" : "否（使用父目录测试）"));
            c.Lines.Add("目标目录所有者：" + (c.OwnerKnown ? (c.TargetOwner + (c.TargetOwnerIsUser ? "（当前用户）" : "（非当前用户）")) : "无法确认"));
            c.Lines.Add("创建文件：" + (c.CreateFileOk ? "正常" : "失败/无法确认"));
            c.Lines.Add("写入文件：" + (c.WriteFileOk ? "正常" : "失败/无法确认"));
            c.Lines.Add("重命名文件：" + (c.RenameFileOk ? "正常" : "失败/无法确认"));
            c.Lines.Add("替换已有文件（临时探针）：" + (c.ReplaceExistingOk ? "正常" : "失败/无法确认"));
            c.Lines.Add("删除文件（临时探针）：" + (c.DeleteFileOk ? "正常" : "失败/无法确认"));
            c.Lines.Add("创建/移动/删除子目录：" + ((c.CreateSubdirOk && c.MoveDirOk) ? "正常" : "失败/无法确认"));
            c.Lines.Add("临时目录（Temp）：" + (c.TempOpsOk ? "正常" : "失败/无法确认"));
            c.Lines.Add("备份目录（Backups）：" + (c.BackupDirOk ? "正常" : "失败/无法确认"));
            c.Lines.Add("日志目录（Logs）：" + (c.LogsDirOk ? "正常" : "失败/无法确认"));
            if (!string.IsNullOrEmpty(c.Details)) c.Lines.Add("详情：" + c.Details.Trim());
            c.Lines.Add("检测说明：仅操作唯一命名的临时探针文件；不删除/不改写真实插件 DLL。");
            return c;
        }

        // ---------- Manifest / 校验 ----------
        internal static Dictionary<string, string> ReadManifest(Stream manifestStream)
        {
            Dictionary<string, string> dict = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            if (manifestStream == null) return dict;
            using (StreamReader r = new StreamReader(manifestStream, Encoding.UTF8, true))
            {
                string line;
                while ((line = r.ReadLine()) != null)
                {
                    line = line.Trim();
                    if (line.Length == 0) continue;
                    int sp = line.IndexOf(' ');
                    if (sp <= 0) continue;
                    string hash = line.Substring(0, sp).Trim().ToLowerInvariant();
                    string path = line.Substring(sp).Trim();
                    if (path.StartsWith("*", StringComparison.Ordinal)) path = path.Substring(1);
                    if (hash.Length != 64) continue;
                    dict[path.Replace('\\', '/')] = hash;
                }
            }
            return dict;
        }

        internal static Dictionary<string, string> LoadEmbeddedManifest()
        {
            try
            {
                Assembly asm = typeof(PluginOps).Assembly;
                using (Stream s = asm.GetManifestResourceStream(ManifestResource))
                {
                    if (s != null) return ReadManifest(s);
                }
            }
            catch { }
            return new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        }

        internal static Stream OpenEmbeddedPayload(out string error)
        {
            error = "";
            try
            {
                Assembly asm = typeof(PluginOps).Assembly;
                Stream s = asm.GetManifestResourceStream(PayloadResource);
                if (s == null) { error = "当前程序缺少内置安装数据，请重新获取完整的 TS3-ScreenShare.exe。"; return null; }
                return s;
            }
            catch (Exception ex) { error = "读取内置安装数据失败：" + ex.Message; return null; }
        }

        internal static bool HasEmbeddedPayload()
        {
            try
            {
                Assembly asm = typeof(PluginOps).Assembly;
                return asm.GetManifestResourceStream(PayloadResource) != null && asm.GetManifestResourceStream(ManifestResource) != null;
            }
            catch { return false; }
        }

        internal static string Sha256File(string path)
        {
            using (FileStream fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read))
            using (SHA256 sha = SHA256.Create())
            {
                byte[] hash = sha.ComputeHash(fs);
                return Hex(hash);
            }
        }

        internal static string Sha256Stream(Stream s)
        {
            using (SHA256 sha = SHA256.Create())
            {
                byte[] hash = sha.ComputeHash(s);
                return Hex(hash);
            }
        }

        internal static string Hex(byte[] hash)
        {
            StringBuilder sb = new StringBuilder(hash.Length * 2);
            for (int i = 0; i < hash.Length; ++i) sb.Append(hash[i].ToString("x2"));
            return sb.ToString();
        }

        internal static bool IsPe64(string path)
        {
            try
            {
                using (FileStream fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read))
                using (BinaryReader br = new BinaryReader(fs))
                {
                    if (fs.Length < 0x40) return false;
                    if (br.ReadUInt16() != 0x5A4D) return false;
                    fs.Position = 0x3C;
                    int pe = br.ReadInt32();
                    if (pe <= 0 || (long)pe + 6 > fs.Length) return false;
                    fs.Position = pe;
                    if (br.ReadUInt32() != 0x00004550) return false;
                    return br.ReadUInt16() == 0x8664;
                }
            }
            catch { return false; }
        }

        internal static int ExtractAndVerify(Stream payload, Stream manifestStream, string stageRoot, Dictionary<string, string> manifest, out long totalBytes)
        {
            totalBytes = 0;
            if (manifest != null) manifest.Clear();
            Dictionary<string, string> loaded = ReadManifest(manifestStream);
            bool hasManifest = manifestStream != null;
            if (manifest != null) foreach (KeyValuePair<string, string> kv in loaded) manifest[kv.Key] = kv.Value;
            if (hasManifest && loaded.Count == 0) throw new InvalidDataException("安装资源校验清单为空。");
            HashSet<string> extracted = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            int count = 0;
            using (ZipArchive zip = new ZipArchive(payload, ZipArchiveMode.Read, true))
            {
                foreach (ZipArchiveEntry entry in zip.Entries)
                {
                    string name = entry.FullName.Replace('\\', '/');
                    if (name.EndsWith("/", StringComparison.Ordinal)) continue;
                    if (name.StartsWith("/", StringComparison.Ordinal) || name.IndexOf("..", StringComparison.Ordinal) >= 0 || name.IndexOf(':') >= 0)
                        throw new InvalidDataException("安装资源包含非法路径：" + name);
                    if (string.Equals(name, "package.ini", StringComparison.OrdinalIgnoreCase)) continue;
                    if (!name.StartsWith("plugins/", StringComparison.OrdinalIgnoreCase))
                        throw new InvalidDataException("安装资源包含非插件路径：" + name);
                    string rel = name.Substring("plugins/".Length);
                    if (!(string.Equals(rel, PluginDll, StringComparison.OrdinalIgnoreCase) ||
                          rel.StartsWith(HelperFolder + "/", StringComparison.OrdinalIgnoreCase)))
                        throw new InvalidDataException("安装资源包含未知插件文件：" + name);
                    string dest = Path.Combine(stageRoot, rel.Replace('/', Path.DirectorySeparatorChar));
                    string fullStage = Path.GetFullPath(stageRoot).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
                    if (!Path.GetFullPath(dest).StartsWith(fullStage, StringComparison.OrdinalIgnoreCase))
                        throw new InvalidDataException("安装资源路径越界：" + name);
                    Directory.CreateDirectory(Path.GetDirectoryName(dest));
                    string hash;
                    using (Stream es = entry.Open())
                    using (FileStream fs = new FileStream(dest, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                    using (SHA256 sha = SHA256.Create())
                    {
                        byte[] buffer = new byte[65536];
                        int n;
                        while ((n = es.Read(buffer, 0, buffer.Length)) > 0)
                        {
                            fs.Write(buffer, 0, n);
                            sha.TransformBlock(buffer, 0, n, null, 0);
                            totalBytes += n;
                        }
                        sha.TransformFinalBlock(new byte[0], 0, 0);
                        hash = Hex(sha.Hash);
                    }
                    if (hasManifest)
                    {
                        string expected;
                        if (!loaded.TryGetValue(rel, out expected))
                            throw new InvalidDataException("校验清单缺少文件：" + rel);
                        if (!string.Equals(expected, hash, StringComparison.OrdinalIgnoreCase))
                            throw new InvalidDataException("安装资源校验失败（SHA256 不一致）：" + rel);
                    }
                    extracted.Add(rel);
                    count++;
                }
            }
            foreach (string req in RequiredHelperFiles)
            {
                string rel = HelperFolder + "/" + req.Replace('\\', '/');
                if (!extracted.Contains(rel)) throw new InvalidDataException("安装资源缺少必要文件：" + rel);
            }
            if (!extracted.Contains(PluginDll)) throw new InvalidDataException("安装资源缺少插件 DLL。");
            if (hasManifest)
            {
                foreach (string key in loaded.Keys)
                {
                    if (!extracted.Contains(key)) throw new InvalidDataException("安装资源缺少校验清单中的文件：" + key);
                }
            }
            string versionFile = Path.Combine(stageRoot, HelperFolder, "version.txt");
            string version = NormalizeVersion(File.ReadAllText(versionFile, Encoding.UTF8).Trim());
            if (!string.Equals(version, PackageVersion, StringComparison.Ordinal))
                throw new InvalidDataException("安装资源版本不匹配：需要 " + PackageVersion + "，实际 " + (version ?? "未知"));
            if (!IsPe64(Path.Combine(stageRoot, PluginDll))) throw new InvalidDataException("插件 DLL 不是有效的 x64 PE 文件。");
            if (string.IsNullOrEmpty(FileVersionOf(Path.Combine(stageRoot, PluginDll))))
                throw new InvalidDataException("插件 DLL 缺少版本信息。");
            return count;
        }

        internal static void VerifyInstalledFiles(string root, Dictionary<string, string> manifest, bool full)
        {
            foreach (string req in RequiredHelperFiles)
            {
                if (!File.Exists(Path.Combine(root, HelperFolder, req.Replace('/', Path.DirectorySeparatorChar))))
                    throw new InvalidDataException("安装后缺少文件：" + req);
            }
            if (!File.Exists(Path.Combine(root, PluginDll))) throw new InvalidDataException("安装后缺少插件 DLL。");
            if (manifest != null && manifest.Count > 0)
            {
                foreach (KeyValuePair<string, string> kv in manifest)
                {
                    if (!full && Array.IndexOf(IntegrityCheckFiles, kv.Key) < 0) continue;
                    string path = Path.Combine(root, kv.Key.Replace('/', Path.DirectorySeparatorChar));
                    if (!File.Exists(path)) throw new InvalidDataException("缺少或损坏文件：" + kv.Key);
                    if (!string.Equals(Sha256File(path), kv.Value, StringComparison.OrdinalIgnoreCase))
                        throw new InvalidDataException("文件校验失败（SHA256 不一致）：" + kv.Key);
                }
            }
            if (!IsPe64(Path.Combine(root, PluginDll))) throw new InvalidDataException("插件 DLL 校验失败（不是 x64 PE）。");
            string dllV = PluginDllVersion(root);
            string helperV = HelperVersion(root);
            if (!string.Equals(dllV, PackageVersion, StringComparison.Ordinal))
                throw new InvalidDataException("插件 DLL 版本不匹配：" + (dllV ?? "未知"));
            if (!string.Equals(helperV, PackageVersion, StringComparison.Ordinal))
                throw new InvalidDataException("辅助程序版本不匹配：" + (helperV ?? "未知"));
        }

        // ---------- 安装清单 ----------
        internal static InstallManifest ReadInstallManifest(string localDataDir)
        {
            try
            {
                string path = InstallManifestPath(localDataDir);
                if (!File.Exists(path)) return null;
                InstallManifest m = new InstallManifest();
                foreach (string line in File.ReadAllLines(path, Encoding.UTF8))
                {
                    int eq = line.IndexOf('=');
                    if (eq <= 0) continue;
                    string k = line.Substring(0, eq).Trim();
                    string v = line.Substring(eq + 1).Trim();
                    if (k == "root") m.Root = v;
                    else if (k == "version") m.Version = v;
                    else if (k == "date") m.InstalledAt = v;
                    else if (k == "maintenance") m.MaintenancePath = v;
                    else if (k == "files") { int n; int.TryParse(v, out n); m.FileCount = n; }
                }
                if (string.IsNullOrEmpty(m.Root)) return null;
                return m;
            }
            catch { return null; }
        }

        internal static void WriteInstallManifest(string localDataDir, string root, string version, string maintenanceExe, int fileCount)
        {
            EnsureDir(localDataDir);
            StringBuilder sb = new StringBuilder();
            sb.AppendLine("root=" + root);
            sb.AppendLine("version=" + version);
            sb.AppendLine("date=" + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss"));
            sb.AppendLine("maintenance=" + maintenanceExe);
            sb.AppendLine("files=" + fileCount);
            string tmp = InstallManifestPath(localDataDir) + ".tmp";
            File.WriteAllText(tmp, sb.ToString(), new UTF8Encoding(false));
            string target = InstallManifestPath(localDataDir);
            if (File.Exists(target)) File.Delete(target);
            File.Move(tmp, target);
        }

        internal static void DeleteInstallManifest(string localDataDir)
        {
            try { if (File.Exists(InstallManifestPath(localDataDir))) File.Delete(InstallManifestPath(localDataDir)); } catch { }
        }

        // ---------- 事务日志 ----------
        internal static void SaveJournal(string localDataDir, TransactionJournal j)
        {
            try
            {
                EnsureDir(TransactionDir(localDataDir));
                StringBuilder sb = new StringBuilder();
                sb.AppendLine("operation=" + j.Operation);
                sb.AppendLine("root=" + j.Root);
                sb.AppendLine("oldDir=" + j.OldDir);
                sb.AppendLine("newDir=" + j.NewDir);
                sb.AppendLine("tombDir=" + j.TombDir);
                sb.AppendLine("backupDir=" + j.BackupDir);
                sb.AppendLine("phase=" + j.Phase);
                sb.AppendLine("previousVersion=" + j.PreviousVersion);
                sb.AppendLine("hadOldInstall=" + (j.HadOldInstall ? "1" : "0"));
                string tmp = JournalPath(localDataDir) + ".tmp";
                File.WriteAllText(tmp, sb.ToString(), new UTF8Encoding(false));
                string target = JournalPath(localDataDir);
                if (File.Exists(target)) File.Replace(tmp, target, null);
                else File.Move(tmp, target);
            }
            catch (Exception ex) { throw FileFailure("事务记录写入失败",ex); }
        }

        internal static TransactionJournal ReadJournal(string localDataDir)
        {
            try
            {
                string path = JournalPath(localDataDir);
                if (!File.Exists(path)) return null;
                Dictionary<string, string> d = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                foreach (string line in File.ReadAllLines(path, Encoding.UTF8))
                {
                    int eq = line.IndexOf('=');
                    if (eq > 0) d[line.Substring(0, eq).Trim()] = line.Substring(eq + 1).Trim();
                }
                TransactionJournal j = new TransactionJournal();
                d.TryGetValue("operation", out j.Operation);
                d.TryGetValue("root", out j.Root);
                d.TryGetValue("oldDir", out j.OldDir);
                d.TryGetValue("newDir", out j.NewDir);
                d.TryGetValue("tombDir", out j.TombDir);
                d.TryGetValue("backupDir", out j.BackupDir);
                d.TryGetValue("phase", out j.Phase);
                d.TryGetValue("previousVersion", out j.PreviousVersion);
                string had;
                d.TryGetValue("hadOldInstall", out had);
                j.HadOldInstall = had == "1";
                if (string.IsNullOrEmpty(j.Operation) || string.IsNullOrEmpty(j.Root)) return null;
                return j;
            }
            catch { return null; }
        }

        internal static void ClearJournal(string localDataDir)
        {
            try { if (File.Exists(JournalPath(localDataDir))) File.Delete(JournalPath(localDataDir)); } catch { }
        }

        // ---------- 只读/重解析点/复制 ----------
        internal static void CheckNotReparse(string path)
        {
            try
            {
                if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
                    throw new InvalidOperationException("路径是符号链接/重解析点，已停止以防越界操作：" + path);
            }
            catch (FileNotFoundException) { }
            catch (DirectoryNotFoundException) { }
        }

        internal static void ClearReadOnlyFile(string path)
        {
            if (string.IsNullOrEmpty(path) || !File.Exists(path)) return;
            CheckNotReparse(path);
            FileAttributes attrs = File.GetAttributes(path);
            if ((attrs & FileAttributes.ReadOnly) != 0) File.SetAttributes(path, attrs & ~FileAttributes.ReadOnly);
        }

        internal static void ClearReadOnlyTree(string path)
        {
            if (string.IsNullOrEmpty(path)) return;
            if (File.Exists(path)) { ClearReadOnlyFile(path); return; }
            if (!Directory.Exists(path)) return;
            CheckNotReparse(path);
            foreach (string f in Directory.GetFiles(path)) ClearReadOnlyFile(f);
            foreach (string d in Directory.GetDirectories(path)) ClearReadOnlyTree(d);
        }

        internal static void CopyDirectory(string src, string dst)
        {
            CheckNotReparse(src);
            Directory.CreateDirectory(dst);
            foreach (string f in Directory.GetFiles(src))
            {
                CheckNotReparse(f);
                string target = Path.Combine(dst, Path.GetFileName(f));
                File.Copy(f, target, true);
                try { File.SetAttributes(target, File.GetAttributes(target) & ~FileAttributes.ReadOnly); } catch { }
            }
            foreach (string d in Directory.GetDirectories(src))
            {
                CheckNotReparse(d);
                CopyDirectory(d, Path.Combine(dst, Path.GetFileName(d)));
            }
        }

        internal static string CreateBackupIfInstalled(string root, string localDataDir)
        {
            string dll = Path.Combine(root, PluginDll);
            string helperDir = Path.Combine(root, HelperFolder);
            if (!File.Exists(dll) && !Directory.Exists(helperDir)) return null;
            string ver = InstalledVersion(root);
            if (string.IsNullOrEmpty(ver)) ver = "unknown";
            string stamp = DateTime.Now.ToString("yyyyMMdd-HHmmss-fff");
            string dir = Path.Combine(BackupsDir(localDataDir), "pre-" + ver + "-" + stamp);
            try
            {
                Directory.CreateDirectory(dir);
                if (File.Exists(dll)) File.Copy(dll, Path.Combine(dir, PluginDll), true);
                if (Directory.Exists(helperDir)) CopyDirectory(helperDir, Path.Combine(dir, HelperFolder));
                return dir;
            }
            catch (Exception ex)
            {
                throw new PluginOperationException("备份现有版本失败（未修改原插件）：" + ex.Message + "；备份目录：" + dir, CodeOf(ex), ex);
            }
        }

        // ---------- 卸载注册表（HKCU） ----------
        internal static Dictionary<string, object> ReadUninstallEntry()
        {
            Dictionary<string, object> d = new Dictionary<string, object>();
            try
            {
                using (RegistryKey k = Registry.CurrentUser.OpenSubKey(RegistrySubKey))
                {
                    if (k == null) return d;
                    foreach (string name in k.GetValueNames()) d[name] = k.GetValue(name);
                }
            }
            catch { }
            return d;
        }

        internal static bool HasUninstallEntry() { return ReadUninstallEntry().Count > 0; }

        internal static void RemoveUninstallEntry()
        {
            try { Registry.CurrentUser.DeleteSubKeyTree(RegistrySubKey, false); }
            catch { }
            try
            {
                using (RegistryKey parent = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Uninstall", true))
                {
                    if (parent != null) parent.DeleteSubKey(RegistrySubKey, false);
                }
            }
            catch { }
        }

        internal static void RegisterUninstallEntry(string localDataDir, string root, long installedBytes)
        {
            string maint = MaintenanceExe(localDataDir);
            using (RegistryKey k = Registry.CurrentUser.CreateSubKey(RegistrySubKey))
            {
                if (k == null) throw new PluginOperationException("无法创建当前用户卸载注册表项（HKCU）。", 5);
                k.SetValue("DisplayName", "TS3 ScreenShare", RegistryValueKind.String);
                k.SetValue("DisplayVersion", PackageVersion, RegistryValueKind.String);
                k.SetValue("DisplayIcon", "\"" + maint + "\",0", RegistryValueKind.String);
                k.SetValue("Publisher", "TS3-ScreenShare Project", RegistryValueKind.String);
                k.SetValue("InstallLocation", root, RegistryValueKind.String);
                k.SetValue("UninstallString", "\"" + maint + "\" --action uninstall", RegistryValueKind.String);
                k.SetValue("ModifyPath", "\"" + maint + "\" --modify", RegistryValueKind.String);
                int kb = (int)Math.Max(1, installedBytes / 1024);
                k.SetValue("EstimatedSize", kb, RegistryValueKind.DWord);
                k.SetValue("InstallDate", DateTime.Now.ToString("yyyyMMdd"), RegistryValueKind.String);
            }
        }

        // ---------- 维护程序 ----------
        internal static string CurrentExePath()
        {
            if (!string.IsNullOrEmpty(MaintenanceSourceExeOverride)) return MaintenanceSourceExeOverride;
            try { return Application.ExecutablePath; } catch { return ""; }
        }

        internal static bool IsRunningFromMaintenance(string localDataDir)
        {
            try
            {
                string cur = CurrentExePath();
                string maint = MaintenanceExe(localDataDir);
                return !string.IsNullOrEmpty(cur) && string.Equals(Path.GetFullPath(cur), Path.GetFullPath(maint), StringComparison.OrdinalIgnoreCase);
            }
            catch { return false; }
        }

        internal static void EnsureMaintenanceCopy(string localDataDir, out string detail)
        {
            detail = "";
            try
            {
                string src = CurrentExePath();
                if (string.IsNullOrEmpty(src) || !File.Exists(src))
                {
                    // 测试/异常情况下没有可复制源时，不阻断核心文件安装；仅记录
                    detail = "未找到当前程序文件，跳过维护程序部署。";
                    return;
                }
                string dir = MaintenanceDir(localDataDir);
                EnsureDir(dir);
                string dst = MaintenanceExe(localDataDir);
                string srcFull = Path.GetFullPath(src);
                string dstFull = Path.GetFullPath(dst);
                if (string.Equals(srcFull, dstFull, StringComparison.OrdinalIgnoreCase))
                {
                    detail = "维护程序已在 " + dst;
                    return;
                }
                string tmp = dst + ".new-" + Guid.NewGuid().ToString("N");
                File.Copy(srcFull, tmp, true);
                string srcHash = Sha256File(srcFull);
                string tmpHash = Sha256File(tmp);
                if (!string.Equals(srcHash, tmpHash, StringComparison.OrdinalIgnoreCase))
                {
                    try { File.Delete(tmp); } catch { }
                    throw new PluginOperationException("维护程序复制校验失败。", 0);
                }
                try { ClearReadOnlyFile(dst); } catch { }
                if (File.Exists(dst))
                {
                    try { File.Delete(dst); }
                    catch
                    {
                        string old = dst + ".old-" + Guid.NewGuid().ToString("N");
                        File.Move(dst, old);
                    }
                }
                File.Move(tmp, dst);
                detail = "维护程序已部署：" + dst;
            }
            catch (Exception ex)
            {
                throw new PluginOperationException("部署独立维护程序失败：" + ex.Message, CodeOf(ex), ex);
            }
        }

        internal static string MaintenanceSourcePathForReport()
        {
            return MaintenanceSourceExeOverride ?? "";
        }

        internal static void ScheduleMaintenanceSelfClean(string localDataDir)
        {
            try
            {
                string dir = MaintenanceDir(localDataDir);
                if (!Directory.Exists(dir)) return;
                // 短时清理进程：最多重试约 20 秒（维护程序退出后通常立即删除；不创建脚本/计划任务/服务）
                string cmd = "/d /c for /l %i in (1,1,12) do @(if exist \"%TS3SS_EXE%\" (ping -n 2 127.0.0.1 >nul & del /q \"%TS3SS_EXE%\" 2>nul & rmdir \"%TS3SS_DIR%\" 2>nul))";
                ProcessStartInfo psi = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory,"cmd.exe"), cmd);
                psi.EnvironmentVariables["TS3SS_EXE"] = MaintenanceExe(localDataDir);
                psi.EnvironmentVariables["TS3SS_DIR"] = dir;
                psi.CreateNoWindow = true;
                psi.UseShellExecute = false;
                psi.WindowStyle = ProcessWindowStyle.Hidden;
                Process.Start(psi);
                InstallLog.Info("维护程序自清理", "已启动短时清理进程（约2秒后删除 Maintenance 目录；无常驻脚本/计划任务/服务）");
            }
            catch (Exception ex) { InstallLog.Warn("维护程序自清理", "安排清理失败（可由用户手动删除 Maintenance 目录）：" + ex.Message); }
        }

        // ---------- 删除个人设置/缓存 ----------
        internal static string DeletePersonalData(string appDataDir, string localDataDir)
        {
            List<string> notes = new List<string>();
            string personal = PersonalDataDir(appDataDir);
            DeleteFileSafe(Path.Combine(personal, "config.json"), notes);
            DeleteDirSafe(Path.Combine(personal, "logs"), notes);
            DeleteDirSafe(Path.Combine(personal, "WebView2"), notes);
            DeleteFileSafe(Path.Combine(personal, "installer-target.txt"), notes);
            DeleteDirSafe(Path.Combine(localDataDir, "Cache"), notes);
            DeleteDirSafe(Path.Combine(localDataDir, "Temp"), notes);
            DeleteDirSafe(Path.Combine(localDataDir, "temp"), notes);          // V1.1.3 旧目录
            DeleteDirSafe(Path.Combine(localDataDir, "WebView2"), notes);      // V1.1.3 旧缓存
            DeleteFileSafe(Path.Combine(localDataDir, "manager-target.txt"), notes);
            DeleteFileSafe(Path.Combine(localDataDir, OldManagerFileName), notes);
            notes.Add("个人配置、日志与可再生成缓存已清理；已有备份、安装日志与其它用户文件/插件已保留。");
            return string.Join("\r\n", notes.ToArray());
        }

        private static void DeleteFileSafe(string path, List<string> notes)
        {
            try
            {
                if (File.Exists(path)) { ClearReadOnlyFile(path); File.Delete(path); }
            }
            catch (Exception ex) { notes.Add("未删除 " + Path.GetFileName(path) + "：" + ex.Message); }
        }

        private static void DeleteDirSafe(string path, List<string> notes)
        {
            try
            {
                if (!Directory.Exists(path)) return;
                CheckNotReparse(path);
                ClearReadOnlyTree(path);
                Directory.Delete(path, true);
            }
            catch (Exception ex) { notes.Add("未删除 " + Path.GetFileName(path) + "：" + ex.Message); }
        }

        // ---------- 状态检测 ----------
        internal static PluginInspect InspectPlugin(string root, string appDataDir)
        {
            return InspectPlugin(root, appDataDir, Program.ResolveLocalDataDir(), true, true);
        }

        internal static PluginInspect InspectPlugin(string root, string appDataDir, string localDataDir)
        {
            return InspectPlugin(root, appDataDir, localDataDir, true, true);
        }

        internal static PluginInspect InspectPlugin(string root, string appDataDir, string localDataDir, bool deep, bool runCapabilities)
        {
            PluginInspect r = new PluginInspect();
            r.Root = root ?? "";
            r.Ts3InstallDir = FindTs3InstallDir();
            string instDir = r.Ts3InstallDir;
            r.Ts3Installed = (instDir != null) || Directory.Exists(Path.Combine(appDataDir, "TS3Client"));
            if (!string.IsNullOrEmpty(instDir))
            {
                string exe64 = Path.Combine(instDir, "ts3client_win64.exe");
                string exe32 = Path.Combine(instDir, "ts3client_win32.exe");
                if (File.Exists(exe64)) r.Ts3Exe = exe64;
                else if (File.Exists(exe32)) { r.Ts3Exe = exe32; r.Ts3X86Only = true; }
                if (!string.IsNullOrEmpty(r.Ts3Exe)) r.Ts3Version = FileVersionOf(r.Ts3Exe);
                r.Ts3Installed = true;
            }
            List<Process> ts3 = GetTs3Processes();
            r.Ts3Running = ts3.Count > 0;
            try
            {
                if (r.Ts3Running && string.IsNullOrEmpty(r.Ts3Exe))
                {
                    // 进程路径可读时用于“启动 TS3”，不依赖注册表
                    foreach (Process p in ts3)
                    {
                        try { r.Ts3Exe = p.MainModule.FileName; r.Ts3Version = FileVersionOf(r.Ts3Exe); break; } catch { }
                    }
                }
                if (!string.IsNullOrEmpty(root))
                {
                    string dll = Path.Combine(root, PluginDll);
                    string helperDir = Path.Combine(root, HelperFolder);
                    string helperExe = Path.Combine(helperDir, "ScreenShare.exe");
                    r.RootExists = Directory.Exists(root);
                    bool hasDll = File.Exists(dll);
                    bool hasHelper = Directory.Exists(helperDir) && File.Exists(helperExe);
                    r.Installed = hasDll && hasHelper;
                    r.Partial = (hasDll != hasHelper) || (Directory.Exists(helperDir) && !hasHelper && hasDll);
                    if (r.Installed || hasDll || hasHelper)
                    {
                        r.PluginDllVersion = PluginDllVersion(root);
                        r.HelperVersion = HelperVersion(root);
                        r.InstalledVersion = r.PluginDllVersion ?? r.HelperVersion;
                    }
                    FileAccessState dllState = GetFileAccessState(dll);
                    FileAccessState helperState = GetFileAccessState(helperExe);
                    r.DllInUse = dllState == FileAccessState.InUse;
                    r.DllAccessDenied = dllState == FileAccessState.AccessDenied;
                    r.DllReadOnly = dllState == FileAccessState.ReadOnly;
                    r.HelperInUse = helperState == FileAccessState.InUse;
                    r.HelperReadOnly = helperState == FileAccessState.ReadOnly;
                    List<Process> helpers = GetHelperProcesses(root);
                    r.HelperRunning = helpers.Count > 0;
                    DisposeList(helpers);
                    string[] dllPaths = new string[] { SafeFullPath(dll) };
                    string[] helperPaths = new string[] { SafeFullPath(helperExe) };
                    foreach (Process p in ts3)
                    {
                        if (ProcessHasModule(p, dllPaths) || ProcessHasModule(p, helperPaths)) { r.Ts3UsingPlugin = true; break; }
                    }
                    if ((r.DllInUse || r.DllReadOnly || r.DllAccessDenied) && r.Ts3Running && !r.Ts3UsingPlugin)
                    {
                        // 如果 TS3 模块列表不可读且文件状态异常，无法准确确认是否被 TS3 占用
                        bool modulesReadable = true;
                        foreach (Process p in ts3) { try { ProcessModuleCollection mods = p.Modules; if (mods == null) modulesReadable = false; } catch { modulesReadable = false; } }
                        if (!modulesReadable && r.DllInUse) r.LockUnknown = true;
                    }
                    // 其它进程（非 TS3）加载 DLL/辅助程序的情况
                    if (!r.DllInUse && !r.DllReadOnly && r.DllAccessDenied)
                    {
                        bool incomplete;
                        if (IsPathMappedByProcesses(dll, out incomplete)) r.DllInUse = true;
                        else if (!r.Ts3Running && incomplete) r.LockUnknown = true;
                    }
                    // 文件完整性与状态
                    Dictionary<string, string> manifest = deep ? LoadEmbeddedManifest() : null;
                    if (hasDll || hasHelper)
                    {
                        bool versionsConsistent = true;
                        if (!string.IsNullOrEmpty(r.PluginDllVersion) && !string.IsNullOrEmpty(r.HelperVersion) &&
                            !string.Equals(r.PluginDllVersion, r.HelperVersion, StringComparison.OrdinalIgnoreCase))
                            versionsConsistent = false;
                        if (!r.Installed) { r.IntegrityOk = false; r.IntegrityDetail = "插件文件不完整（缺少 DLL 或辅助程序）"; }
                        else if (!versionsConsistent)
                        {
                            r.IntegrityOk = false;
                            r.IntegrityDetail = "插件 DLL 与辅助程序版本不一致：" + (r.PluginDllVersion ?? "未知") + " / " + (r.HelperVersion ?? "未知");
                        }
                        else if (string.IsNullOrEmpty(r.InstalledVersion))
                        {
                            r.IntegrityOk = false;
                            r.IntegrityDetail = "无法读取已安装版本（文件可能损坏）";
                        }
                        else if (!deep)
                        {
                            r.IntegrityOk = true;
                            r.IntegrityDetail = "（快速检测未校验文件内容）";
                        }
                        else if (!string.Equals(r.InstalledVersion, PackageVersion, StringComparison.Ordinal))
                        {
                            // 已安装其它版本（旧/新）：不与当前安装包哈希比较，只检查必要文件存在且可读
                            bool allExist = File.Exists(dll) && File.Exists(helperExe);
                            foreach (string req in LegacyRequiredHelperFiles)
                                if (!File.Exists(Path.Combine(root, HelperFolder, req.Replace('/', Path.DirectorySeparatorChar)))) { allExist = false; break; }
                            r.IntegrityOk = allExist;
                            r.IntegrityDetail = allExist
                                ? ("文件存在（已安装 V" + r.InstalledVersion + " 与安装包 V" + PackageVersion + " 不同，不比较当前包哈希）")
                                : "插件文件缺失（需要修复）";
                        }
                        else
                        {
                            try
                            {
                                if (manifest == null || manifest.Count == 0) throw new InvalidDataException("内置校验清单不可用");
                                VerifyInstalledFiles(root, manifest, true);
                                r.IntegrityOk = true;
                                r.IntegrityDetail = "文件完整";
                            }
                            catch (Exception ex) { r.IntegrityOk = false; r.IntegrityDetail = ex.Message; }
                        }
                    }
                    try
                    {
                        if (r.Installed)
                        {
                            long total = 0;
                            if (File.Exists(dll)) total += new FileInfo(dll).Length;
                            if (Directory.Exists(helperDir))
                            {
                                foreach (string f in Directory.GetFiles(helperDir, "*", SearchOption.AllDirectories))
                                    { try { total += new FileInfo(f).Length; } catch { } }
                            }
                            r.InstalledSizeBytes = total;
                        }
                    }
                    catch { }
                    try { if (runCapabilities) r.Capabilities = CheckCapabilities(root, localDataDir, appDataDir); } catch { }
                    r.Writable = r.Capabilities != null && r.Capabilities.Writable;
                }
            }
            finally { DisposeList(ts3); }
            r.WebView2Installed = DetectWebView2(out r.WebView2Version, out r.WebView2Unknown);
            InstallManifest im = ReadInstallManifest(localDataDir);
            r.ManifestExists = im != null;
            r.ManifestRootMatches = im != null && !string.IsNullOrEmpty(root) &&
                string.Equals(SafeFullPath(im.Root), SafeFullPath(root), StringComparison.OrdinalIgnoreCase);
            Dictionary<string, object> ureg = ReadUninstallEntry();
            r.RegistryEntryExists = ureg.Count > 0;
            if (ureg.ContainsKey("InstallLocation") && ureg["InstallLocation"] != null && !string.IsNullOrEmpty(root))
                r.RegistryRootMatches = string.Equals(SafeFullPath(Convert.ToString(ureg["InstallLocation"])), SafeFullPath(root), StringComparison.OrdinalIgnoreCase);
            r.MaintenanceExists = File.Exists(MaintenanceExe(localDataDir));
            r.MaintenanceVersion = r.MaintenanceExists ? FileVersionOf(MaintenanceExe(localDataDir)) : null;
            // 状态判定
            bool hasFiles = r.Installed || r.Partial;
            bool residue = r.ManifestRootMatches || r.RegistryRootMatches || (r.ManifestExists == false && r.RegistryEntryExists == false && false);
            Version hv;
            if (Version.TryParse(r.HelperVersion, out hv) && hv > new Version(PackageVersion)) r.State = PackageState.NewerInstalled;
            else if (!hasFiles)
            {
                if (r.ManifestRootMatches || r.RegistryRootMatches) r.State = PackageState.Residue;
                else r.State = PackageState.NotInstalled;
            }
            else if (!r.Installed || !r.IntegrityOk || string.IsNullOrEmpty(r.InstalledVersion))
            {
                r.State = PackageState.Damaged;
            }
            else
            {
                try
                {
                    Version pv = new Version(PackageVersion);
                    Version iv = new Version(r.InstalledVersion);
                    if (iv > pv) r.State = PackageState.NewerInstalled;
                    else if (iv < pv) r.State = PackageState.UpdateAvailable;
                    else r.State = PackageState.Current;
                }
                catch { r.State = PackageState.Damaged; }
            }
            return r;
        }

        internal static PluginInspect InspectPluginFast(string root, string appDataDir, string localDataDir)
        {
            return InspectPlugin(root, appDataDir, localDataDir, false, false);
        }

        // ---------- 安装事务 ----------
        internal static string InstallEmbedded(string root, string localDataDir)
        {
            return InstallEmbedded(root, localDataDir, Program.ResolveAppDataDir());
        }

        internal static string InstallEmbedded(string root, string localDataDir, string appDataDir)
        {
            InstallLog.Start(localDataDir, "install");
            if (File.Exists(JournalPath(localDataDir))) throw new IOException("请先恢复上次未完成的操作。");
            string err;
            using (Stream payload = OpenEmbeddedPayload(out err))
            {
                if (payload == null) throw new PluginOperationException(err, 0);
                using (Stream manifest = typeof(PluginOps).Assembly.GetManifestResourceStream(ManifestResource))
                {
                    if (manifest == null) throw new PluginOperationException("当前程序缺少内置 SHA256 校验清单，请重新获取完整的 TS3-ScreenShare.exe。", 0);
                    return InstallCore(root, localDataDir, appDataDir, payload, manifest);
                }
            }
        }

        internal static string InstallCore(string root, string localDataDir, string appDataDir, Stream payload, Stream manifestStream)
        {
            if (string.IsNullOrEmpty(root)) throw new PluginOperationException("未确定 TeamSpeak 3 插件目录。", 0);
            root = Path.GetFullPath(root);
            ReportStep("Detecting");
            InstallLog.Info("检测", "开始安装/更新/修复：目标目录=" + root + " 当前用户=" + CurrentUserIdentity() + " 提权=" + (IsProcessElevated() ? "是" : "否"));

            PluginInspect pre = InspectPlugin(root, appDataDir, localDataDir, true, true);
            if (pre.State == PackageState.NewerInstalled)
                throw new PluginOperationException("当前安装版本（V" + pre.InstalledVersion + "）高于安装包版本（V" + PackageVersion + "），已禁止降级。", 0);
            if (pre.AnyBlocking) throw new PluginInUseException("插件或辅助程序正在使用中：" + DescribeLockState(pre), 32);
            if (pre.Partial) { pre.Capabilities = pre.Capabilities ?? CheckCapabilities(root, localDataDir, appDataDir); }
            if (pre.Capabilities == null) pre.Capabilities = CheckCapabilities(root, localDataDir, appDataDir);
            if (!pre.Capabilities.RequiredOk)
            {
                string detail = string.Join("；", pre.Capabilities.Lines.ToArray());
                throw new PluginOperationException("当前安装目录无法完成真实文件操作，请查看高级诊断信息。" + (string.IsNullOrEmpty(pre.Capabilities.Details) ? "" : "（" + pre.Capabilities.Details.Trim() + "）"), 5);
            }
            try { EnsureDir(root); }
            catch (Exception ex) { InstallLog.Failure("创建目录", "创建目录", root, root, ex, AttributesText(root), DescribeLockState(pre), "未开始"); throw new PluginOperationException("当前安装目录无法写入，请查看详细诊断信息。", CodeOf(ex), ex); }
            if (!IsDirectoryWritable(root))
            {
                Exception ex = new UnauthorizedAccessException("创建/删除探针失败：" + root);
                InstallLog.Failure("目录检查", "创建目录", root, root, ex, AttributesText(root), DescribeLockState(pre), "未开始");
                throw new PluginOperationException("当前安装目录无法写入，请查看详细诊断信息。", 5, ex);
            }

            // 磁盘空间检查（解压临时 + 目标副本 + 备份）
            long payloadBytes = 0;
            try
            {
                long psize = 0;
                if (payload.CanSeek)
                {
                    using (ZipArchive za = new ZipArchive(payload, ZipArchiveMode.Read, true)) { foreach (ZipArchiveEntry e in za.Entries) psize += e.Length; }
                    payload.Position = 0;
                }
                payloadBytes = psize;
                long need = Math.Max(64L * 1024 * 1024, payloadBytes * 2 + 32L * 1024 * 1024);
                string volRoot = Path.GetPathRoot(root);
                DriveInfo di = new DriveInfo(volRoot);
                if (di.AvailableFreeSpace < need)
                {
                    Exception ex = new IOException("磁盘空间不足：需要约 " + (need / 1024 / 1024) + " MB，可用 " + (di.AvailableFreeSpace / 1024 / 1024) + " MB");
                    InstallLog.Failure("检查磁盘空间", "检查空间", root, "", ex, AttributesText(root), DescribeLockState(pre), "未开始");
                    throw new PluginOperationException("磁盘空间不足，无法完成文件部署。", 112, ex);
                }
            }
            catch (PluginOperationException) { throw; }
            catch { }

            string guid = ShortId();
            string tempStage = Path.Combine(TempDir(localDataDir), "s-" + guid);
            string newDir = Path.Combine(root, ".ts3ss-n-" + guid);
            string oldDir = Path.Combine(root, ".ts3ss-o-" + guid);
            string dll = Path.Combine(root, PluginDll);
            string rootHelper = Path.Combine(root, HelperFolder);
            bool movedDll = false, movedApp = false, newDllPlaced = false, newAppPlaced = false;
            string backupDir = null;
            TransactionJournal journal = null;
            Dictionary<string, string> manifest = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            int fileCount = 0;
            long installedBytes = 0;
            string cleanupNote = "";
            try
            {
                ReportStep("Extracting");
                InstallLog.Info("解压", "解压到独立临时目录：" + tempStage);
                EnsureDir(tempStage);
                try { fileCount = ExtractAndVerify(payload, manifestStream, tempStage, manifest, out installedBytes); }
                catch (Exception ex)
                {
                    InstallLog.Failure("解压/校验", "解压文件", "内嵌安装包", tempStage, ex, AttributesText(tempStage), DescribeLockState(pre), "未开始");
                    int code = CodeOf(ex);
                    string hint = code == 206 ? "（安装路径过长）" : (code == 112 ? "（磁盘空间不足）" : "");
                    throw new PluginOperationException("安装资源校验失败" + hint + "：" + ex.Message + "。请重新获取完整安装包。", code, ex);
                }

                ReportStep("BackingUp");
                InstallLog.Info("备份", "备份现有版本（若存在）");
                backupDir = CreateBackupIfInstalled(root, localDataDir);
                if (!string.IsNullOrEmpty(backupDir)) InstallLog.Info("备份", "备份目录=" + backupDir);

                InstallLog.Info("暂存", "在目标卷准备新版本目录：" + newDir);
                EnsureDir(newDir);
                try
                {
                    File.Copy(Path.Combine(tempStage, PluginDll), Path.Combine(newDir, PluginDll), true);
                    CopyDirectory(Path.Combine(tempStage, HelperFolder), Path.Combine(newDir, HelperFolder));
                    if (Directory.Exists(rootHelper))
                        PreserveExtras(rootHelper, Path.Combine(newDir, HelperFolder));
                }
                catch (Exception ex)
                {
                    InstallLog.Failure("暂存", "复制文件", tempStage, newDir, ex, AttributesText(newDir), DescribeLockState(pre), "未修改目标");
                    throw new PluginOperationException("准备新版本文件失败，请查看详细诊断信息。", CodeOf(ex), ex);
                }

                // 写事务日志：之后任何失败都可回滚/恢复
                journal = new TransactionJournal();
                journal.Operation = "install";
                journal.Root = root;
                journal.OldDir = oldDir;
                journal.NewDir = newDir;
                journal.BackupDir = backupDir ?? "";
                journal.Phase = "swapping";
                journal.PreviousVersion = pre.InstalledVersion ?? "";
                journal.HadOldInstall = pre.Installed || pre.Partial || Directory.Exists(rootHelper);
                SaveJournal(localDataDir, journal);

                ReportStep("Installing");
                InstallLog.Info("替换", "移出旧版本（只改名，不直接删除运行中的文件）");
                if (File.Exists(dll) || Directory.Exists(rootHelper))
                {
                    EnsureDir(oldDir);
                    if (File.Exists(dll))
                    {
                        try { ClearReadOnlyFile(dll); File.Move(dll, Path.Combine(oldDir, PluginDll)); movedDll = true; }
                        catch (Exception ex)
                        {
                            InstallLog.Failure("替换", "重命名文件", dll, oldDir, ex, AttributesText(dll), DescribeLockState(InspectPluginFast(root, appDataDir, localDataDir)), "旧文件未移出，目标未修改");
                            throw FileFailure("已有插件文件无法替换", ex);
                        }
                    }
                    if (Directory.Exists(rootHelper))
                    {
                        try { ClearReadOnlyTree(rootHelper); Directory.Move(rootHelper, Path.Combine(oldDir, HelperFolder)); movedApp = true; }
                        catch (Exception ex)
                        {
                            if (movedDll) { try { File.Move(Path.Combine(oldDir, PluginDll), dll); movedDll = false; } catch { } }
                            InstallLog.Failure("替换", "移动目录", rootHelper, oldDir, ex, AttributesText(rootHelper), DescribeLockState(InspectPluginFast(root, appDataDir, localDataDir)), "已恢复旧 DLL");
                            throw FileFailure("已有插件目录无法替换", ex);
                        }
                    }
                }
                try
                {
                    Directory.Move(Path.Combine(newDir, HelperFolder), rootHelper);
                    newAppPlaced = true;
                    File.Move(Path.Combine(newDir, PluginDll), dll);
                    newDllPlaced = true;
                }
                catch (Exception ex)
                {
                    InstallLog.Failure("安装", "放置新文件", newDir, root, ex, AttributesText(rootHelper), DescribeLockState(InspectPluginFast(root, appDataDir, localDataDir)), "准备回滚");
                    throw FileFailure("写入新版本失败", ex);
                }
                if (!string.IsNullOrEmpty(TestFailStep) && TestFailStep == "after-swap")
                {
                    Exception ex = new IOException("测试注入失败：after-swap");
                    InstallLog.Failure("测试注入", "安装", newDir, root, ex, AttributesText(root), DescribeLockState(pre), "准备回滚");
                    throw new PluginOperationException("测试注入失败：after-swap", 0, ex);
                }
                ReportStep("Verifying");
                InstallLog.Info("验证", "安装后完整性校验");
                try { VerifyInstalledFiles(root, manifest, true); }
                catch (Exception ex)
                {
                    InstallLog.Failure("验证", "校验文件", root, root, ex, AttributesText(dll), DescribeLockState(pre), "准备回滚");
                    throw new PluginOperationException("安装后文件校验失败，已准备回滚。", CodeOf(ex), ex);
                }

                ReportStep("Registering");
                InstallLog.Info("部署维护程序", "复制独立维护程序到 " + MaintenanceDir(localDataDir));
                string maintDetail;
                try { EnsureMaintenanceCopy(localDataDir, out maintDetail); InstallLog.Info("部署维护程序", maintDetail); }
                catch (Exception ex)
                {
                    InstallLog.Failure("部署维护程序", "复制文件", CurrentExePath(), MaintenanceExe(localDataDir), ex, AttributesText(MaintenanceDir(localDataDir)), "无", "准备回滚");
                    throw new PluginOperationException("部署维护程序失败：" + ex.Message, CodeOf(ex), ex);
                }

                string oldRegistry = SerializeRegistrySnapshot(ReadUninstallEntry());
                try
                {
                    InstallLog.Info("注册", "写入当前用户卸载入口 HKCU\\" + RegistrySubKey);
                    RegisterUninstallEntry(localDataDir, root, installedBytes > 0 ? installedBytes : (pre.InstalledSizeBytes > 0 ? pre.InstalledSizeBytes : 0));
                    WriteInstallManifest(localDataDir, root, PackageVersion, MaintenanceExe(localDataDir), fileCount);
                }
                catch (Exception ex)
                {
                    try { RestoreRegistrySnapshot(oldRegistry); } catch { }
                    InstallLog.Failure("注册", "写入注册表", RegistrySubKey, root, ex, AttributesText(root), "无", "准备回滚");
                    throw new PluginOperationException("写入当前用户卸载信息失败，安装已准备回滚。", CodeOf(ex), ex);
                }
                if (!string.IsNullOrEmpty(TestFailStep) && TestFailStep == "after-register")
                {
                    Exception ex = new IOException("测试注入失败：after-register");
                    InstallLog.Failure("测试注入", "注册", RegistrySubKey, root, ex, AttributesText(root), DescribeLockState(pre), "准备回滚");
                    throw new PluginOperationException("测试注入失败：after-register", 0, ex);
                }

                ReportStep("Validating");
                InstallLog.Info("验证", "验证已安装文件与版本");
                try { VerifyInstalledFiles(root, manifest, true); }
                catch (Exception ex)
                {
                    InstallLog.Failure("最终验证", "校验文件", root, root, ex, AttributesText(dll), DescribeLockState(pre), "准备回滚");
                    throw new PluginOperationException("最终安装校验失败，已准备回滚。", CodeOf(ex), ex);
                }

                journal.Phase = "completed";
                SaveJournal(localDataDir, journal);
                try
                {
                    if (Directory.Exists(oldDir))
                    {
                        ClearReadOnlyTree(oldDir);
                        Directory.Delete(oldDir, true);
                    }
                }
                catch (Exception ex) { cleanupNote = "旧版本文件暂未清理，请核查日志：" + ex.Message; InstallLog.Warn("清理旧文件", cleanupNote); }
                ClearJournal(localDataDir);
                ReportStep("Completed");
                string summary = "安装/更新成功：已部署 V" + PackageVersion + "，共 " + fileCount + " 个文件。" +
                                 "\r\n插件目录：" + root +
                                 "\r\n维护程序：" + MaintenanceExe(localDataDir) +
                                 (backupDir != null ? "\r\n旧版本备份：" + backupDir : "") + cleanupNote;
                InstallLog.Info("完成", "安装/更新成功：" + summary.Replace("\r\n", " | "));
                return summary;
            }
            catch (Exception ex)
            {
                string rollbackNote = "";

                try
                {
                    ReportStep("RollingBack");
                    InstallLog.Warn("回滚", "开始回滚");
                    if (newDllPlaced && File.Exists(dll)) { ClearReadOnlyFile(dll); File.Delete(dll); newDllPlaced = false; }
                    if (newAppPlaced && Directory.Exists(rootHelper)) { ClearReadOnlyTree(rootHelper); Directory.Delete(rootHelper, true); newAppPlaced = false; }
                    if (movedApp && Directory.Exists(Path.Combine(oldDir, HelperFolder)))
                    {
                        ClearReadOnlyTree(Path.Combine(oldDir, HelperFolder));
                        Directory.Move(Path.Combine(oldDir, HelperFolder), rootHelper);
                    }
                    if (movedDll && File.Exists(Path.Combine(oldDir, PluginDll)))
                    {
                        ClearReadOnlyFile(Path.Combine(oldDir, PluginDll));
                        File.Move(Path.Combine(oldDir, PluginDll), dll);
                    }
                    try { if (Directory.Exists(oldDir)) Directory.Delete(oldDir, true); } catch { }
                    ClearJournal(localDataDir);
                    // 恢复原有注册信息/安装清单（旧版 V1.1.3 可能没有注册表项）
                    if (journal != null)
                    {
                        if (!string.IsNullOrEmpty(journal.BackupDir) && Directory.Exists(journal.BackupDir)) { /* 备份保留，供手动恢复 */ }
                        if (journal.HadOldInstall)
                        {
                            string oldVer = journal.PreviousVersion;
                            try
                            {
                                string oldMaintDetail;
                                EnsureMaintenanceCopy(localDataDir, out oldMaintDetail);
                                RegisterUninstallEntry(localDataDir, root, pre.InstalledSizeBytes);
                                if (!string.IsNullOrEmpty(oldVer)) WriteInstallManifest(localDataDir, root, oldVer, MaintenanceExe(localDataDir), fileCount);
                            }
                            catch { }
                        }
                        else
                        {
                            RemoveUninstallEntry();
                            DeleteInstallManifest(localDataDir);
                        }
                    }
                    rollbackNote = "已回滚到原有版本";
                    InstallLog.Info("回滚", "回滚完成，原版本已恢复（若有备份： " + (backupDir ?? "无") + "）");
                }
                catch (Exception rb)
                {

                    rollbackNote = "回滚未完全成功：" + rb.Message + (backupDir != null ? "；可用备份手动恢复：" + backupDir : "");
                    InstallLog.Error("回滚", rollbackNote);
                }
                InstallLog.Failure("失败", "安装事务", root, root, ex, AttributesText(dll), DescribeLockState(pre), rollbackNote);
                if (ex is PluginInUseException) throw new PluginInUseException(ex.Message + "（" + rollbackNote + "）", CodeOf(ex), ex);
                if (ex is PluginOperationException) throw new PluginOperationException(ex.Message + "（" + rollbackNote + "）", CodeOf(ex), ex);
                throw new PluginOperationException("安装失败：" + ex.Message + "（" + rollbackNote + "）", CodeOf(ex), ex);
            }
            finally
            {
                try { if (Directory.Exists(tempStage)) { ClearReadOnlyTree(tempStage); Directory.Delete(tempStage, true); } } catch { }
                try { if (Directory.Exists(newDir)) { ClearReadOnlyTree(newDir); Directory.Delete(newDir, true); } } catch { }
                try { if (Directory.Exists(oldDir) && Directory.GetFileSystemEntries(oldDir).Length == 0) Directory.Delete(oldDir); } catch { }
            }
        }

        // ---------- 事务恢复 ----------
        internal static string RecoverPendingTransaction(string localDataDir)
        {
            TransactionJournal j = ReadJournal(localDataDir);
            if (j == null) return "没有需要恢复的未完成操作。";
            InstallLog.Start(localDataDir, "recover");
            InstallLog.Info("恢复", "发现未完成事务：" + j.Operation + " root=" + j.Root + " phase=" + j.Phase);
            try
            {
                if (j.Operation == "install")
                {
                    string root = j.Root;
                    string dll = Path.Combine(root, PluginDll);
                    string helper = Path.Combine(root, HelperFolder);
                    string id = Path.GetFileName(j.OldDir);
                    if (string.IsNullOrEmpty(id) || !Regex.IsMatch(id, @"^\.ts3ss-o-[a-f0-9]{8}$")
                        || !string.Equals(j.OldDir, Path.Combine(root,id), StringComparison.OrdinalIgnoreCase)
                        || !string.Equals(j.NewDir, Path.Combine(root,id.Replace("-o-","-n-")), StringComparison.OrdinalIgnoreCase))
                        throw new InvalidDataException("安装事务路径不匹配，已停止恢复。");
                    CheckNotReparse(root);
                    CheckNotReparse(j.OldDir);
                    CheckNotReparse(j.NewDir);
                    if (j.Phase == "completed")
                    {
                        ClearJournal(localDataDir);
                        return "安装已提交。若有尚未清理的旧版文件，请核查日志。";
                    }
                    if (j.Phase != "swapping") throw new InvalidDataException("无法识别安装恢复阶段。");
                    string oldDll = Path.Combine(j.OldDir, PluginDll);
                    string oldHelper = Path.Combine(j.OldDir, HelperFolder);
                    CheckNotReparse(oldDll);
                    CheckNotReparse(oldHelper);
                    // 只回滚实际移出的组件。替换前将中断时的文件保留在备份中。
                    bool restoreDll = File.Exists(oldDll);
                    bool restoreHelper = Directory.Exists(oldHelper);
                    bool removeDll = !j.HadOldInstall && !File.Exists(Path.Combine(j.NewDir, PluginDll));
                    bool removeHelper = !j.HadOldInstall && !Directory.Exists(Path.Combine(j.NewDir, HelperFolder));
                    string saved = Path.Combine(BackupsDir(localDataDir), "interrupted-" + ShortId());
                    if (File.Exists(dll) && (restoreDll || removeDll))
                    {
                        CheckNotReparse(dll);
                        Directory.CreateDirectory(saved);
                        File.Copy(dll, Path.Combine(saved,PluginDll));
                        ClearReadOnlyFile(dll);
                        File.Delete(dll);
                    }
                    if (restoreDll) File.Move(oldDll,dll);
                    if (Directory.Exists(helper) && (restoreHelper || removeHelper))
                    {
                        CopyDirectory(helper,Path.Combine(saved,HelperFolder));
                        ClearReadOnlyTree(helper);
                        Directory.Delete(helper,true);
                    }
                    if (restoreHelper) Directory.Move(oldHelper,helper);
                    if (Directory.Exists(j.OldDir) && Directory.GetFileSystemEntries(j.OldDir).Length == 0) Directory.Delete(j.OldDir);
                    // 重新建立原有注册信息/清单
                    string restoredVer = InstalledVersion(root);
                    if (!string.IsNullOrEmpty(restoredVer) && File.Exists(Path.Combine(root, HelperFolder, "ScreenShare.exe")))
                    {
                        try
                        {
                            string detail;
                            EnsureMaintenanceCopy(localDataDir, out detail);
                            long sz = 0;
                            try { sz = new FileInfo(dll).Length + new FileInfo(Path.Combine(helper, "ScreenShare.exe")).Length; } catch { }
                            RegisterUninstallEntry(localDataDir, root, sz);
                            WriteInstallManifest(localDataDir, root, restoredVer, MaintenanceExe(localDataDir), 0);
                        }
                        catch (Exception ex) { throw FileFailure("恢复卸载入口",ex); }
                    }
                    else
                    {
                        RemoveUninstallEntry();
                        DeleteInstallManifest(localDataDir);
                    }
                    ClearJournal(localDataDir);
                    try { if (!string.IsNullOrEmpty(j.BackupDir) && Directory.Exists(j.BackupDir)) { } } catch { }
                    InstallLog.Info("恢复", "安装事务已回滚恢复");
                    return "已恢复未完成的安装：已回滚到操作前状态。";
                }
                else if (j.Operation == "uninstall")
                {
                    string root = j.Root;

                    ValidateUninstallTarget(root,localDataDir);
                    bool committed = j.Phase == "committed";
                    if (committed) FinishRemoval(j, localDataDir);
                    else
                    {
                        if (j.Phase != "staging") throw new IOException("旧版卸载日志无法确定暂存位置，保留原文件和日志，请核查备份。");
                        ProcessUninstallFiles(j, "restore");
                    }
                    ClearJournal(localDataDir);
                    return committed ? "已完成卸载清理。" : "已恢复中断前的插件文件。";
                }
                ClearJournal(localDataDir);
                return "未知事务类型，已清理事务记录。";
            }
            catch (Exception ex)
            {
                InstallLog.Failure("恢复", "恢复事务", j.Root, "", ex, AttributesText(j.Root), "未知", "未完成");
                return "恢复失败：" + ex.Message + "（详细日志已保存）";
            }
        }

        private static string SerializeRegistrySnapshot(Dictionary<string, object> d)
        {
            StringBuilder sb = new StringBuilder();
            foreach (KeyValuePair<string, object> kv in d)
            {
                sb.AppendLine(kv.Key + "\t" + (kv.Value == null ? "" : Convert.ToString(kv.Value)));
            }
            return sb.ToString();
        }

        private static void RestoreRegistrySnapshot(string snapshot)
        {
            RemoveUninstallEntry();
            if (string.IsNullOrEmpty(snapshot)) return;
            using (RegistryKey k = Registry.CurrentUser.CreateSubKey(RegistrySubKey))
            {
                if (k == null) return;
                foreach (string line in snapshot.Split(new string[] { "\r\n", "\n" }, StringSplitOptions.RemoveEmptyEntries))
                {
                    int tab = line.IndexOf('\t');
                    if (tab <= 0) continue;
                    string name = line.Substring(0, tab);
                    string val = line.Substring(tab + 1);
                    if (name == "EstimatedSize") { int n; int.TryParse(val, out n); k.SetValue(name, n, RegistryValueKind.DWord); }
                    else k.SetValue(name, val, RegistryValueKind.String);
                }
            }
        }

        // ---------- 卸载事务 ----------
        internal static PluginOperationException FileFailure(string step, Exception ex)
        {
            int code = CodeOf(ex);
            if (IsInUseCode(ex)) return new PluginInUseException(step + "：文件正在使用。", code, ex);
            return new PluginOperationException(step + "：" + FriendlyError(code, ex.Message), code, ex);
        }

        // 仅使用编译进 EXE 的清单，绝不依据目录名通配删除。
        private static void PreserveExtras(string src, string dst)
        {
            CheckNotReparse(src);
            foreach (string file in Directory.GetFiles(src))
            {
                CheckNotReparse(file);
                string target = Path.Combine(dst, Path.GetFileName(file));
                if (!File.Exists(target)) File.Copy(file, target);
            }
            foreach (string dir in Directory.GetDirectories(src))
            {
                string target = Path.Combine(dst, Path.GetFileName(dir));
                Directory.CreateDirectory(target);
                PreserveExtras(dir, target);
            }
        }

        private static string[] OwnedFiles()
        {
            Dictionary<string,string> files = LoadEmbeddedManifest();
            if (files == null || !files.ContainsKey(PluginDll) || !files.ContainsKey(HelperFolder + "/ScreenShare.exe"))
                throw new InvalidDataException("安装资源清单不完整，已停止卸载。");
            string[] names = new List<string>(files.Keys).ToArray();
            Array.Sort(names, StringComparer.OrdinalIgnoreCase);
            return names;
        }

        private static string OwnedPath(string root, string name)
        {
            CheckNotReparse(root);
            string path = root;
            foreach (string part in name.Split('/'))
            {
                if (part.Length == 0 || part == "." || part == ".." || part.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0)
                    throw new InvalidDataException("清单文件名无效");
                path = Path.Combine(path, part);
                CheckNotReparse(path);
            }
            return path;
        }

        private static void TrimEmptyParents(string root, string file)
        {
            for (string p = Path.GetDirectoryName(file); !string.IsNullOrEmpty(p) && !string.Equals(p, root, StringComparison.OrdinalIgnoreCase); p = Path.GetDirectoryName(p))
            {
                if (!Directory.Exists(p) || Directory.GetFileSystemEntries(p).Length != 0) break;
                Directory.Delete(p, false);
            }
        }

        private static void ProcessUninstallFiles(TransactionJournal j, string action)
        {
            string root = Path.GetFullPath(j.Root).TrimEnd('\\');
            string tomb = Path.GetFullPath(j.TombDir);
            if (!string.Equals(Path.GetDirectoryName(tomb), root, StringComparison.OrdinalIgnoreCase) ||
                !Regex.IsMatch(Path.GetFileName(tomb), @"^\.ts3ss-u-[a-fA-F0-9]{8}$"))
                throw new InvalidDataException("卸载暂存目录无效，已保留事务。");
            CheckNotReparse(root);
            CheckNotReparse(tomb);
            if (action == "stage")
            {
                if (Directory.Exists(tomb)) throw new IOException("暂存目录已经存在");
                Directory.CreateDirectory(tomb);
            }
            foreach (string name in OwnedFiles())
            {
                string live = OwnedPath(root, name);
                string temp = OwnedPath(tomb, name);
                try
                {
                    if (action == "stage")
                    {
                        if (!File.Exists(live)) continue;
                        Directory.CreateDirectory(Path.GetDirectoryName(temp));
                        File.Move(live, temp);
                    }
                    else if (action == "restore")
                    {
                        if (File.Exists(temp))
                        {
                            Directory.CreateDirectory(Path.GetDirectoryName(live));
                            File.Move(temp, live);
                        }
                        TrimEmptyParents(tomb, temp);
                    }
                    else if (action == "commit")
                    {
                        if (File.Exists(temp)) { ClearReadOnlyFile(temp); File.Delete(temp); }
                        TrimEmptyParents(tomb, temp);
                        TrimEmptyParents(root, live);
                    }
                    else throw new InvalidOperationException();
                }
                catch (Exception ex) { throw FileFailure("卸载 " + action + " " + name, ex); }
            }
            if (action != "stage" && Directory.Exists(tomb)) Directory.Delete(tomb, false);
        }

        private static void FinishRemoval(TransactionJournal j, string localDataDir)
        {
            ProcessUninstallFiles(j, "commit");
            Registry.CurrentUser.DeleteSubKeyTree(RegistrySubKey, false);
            File.Delete(InstallManifestPath(localDataDir));
            if (!IsRunningFromMaintenance(localDataDir))
            {
                string dir = MaintenanceDir(localDataDir);
                if (Directory.Exists(dir))
                {
                    CheckNotReparse(dir);
                    string exe = MaintenanceExe(localDataDir);
                    ClearReadOnlyFile(exe);
                    File.Delete(exe);
                    if (Directory.GetFileSystemEntries(dir).Length == 0) Directory.Delete(dir);
                }
            }
        }

        private static string ValidateUninstallTarget(string root, string localDataDir)
        {
            if (string.IsNullOrEmpty(root)) throw new PluginOperationException("未确定要卸载的插件目录。", 0);
            root = Path.GetFullPath(root);
            InstallManifest m = ReadInstallManifest(localDataDir);
            string trimmed = root.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            bool endsPlugins = string.Equals(Path.GetFileName(trimmed), "plugins", StringComparison.OrdinalIgnoreCase);
            bool manifestMatch = m != null && !string.IsNullOrEmpty(m.Root) &&
                string.Equals(Path.GetFullPath(m.Root).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar), trimmed, StringComparison.OrdinalIgnoreCase);
            bool hasMarker = File.Exists(Path.Combine(root, PluginDll)) ||
                File.Exists(Path.Combine(root, HelperFolder, "ScreenShare.exe")) ||
                File.Exists(Path.Combine(root, HelperFolder, "version.txt"));
            Dictionary<string, object> ureg = ReadUninstallEntry();
            bool registryMatch = ureg.ContainsKey("InstallLocation") && ureg["InstallLocation"] != null &&
                string.Equals(Path.GetFullPath(Convert.ToString(ureg["InstallLocation"])).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar), trimmed, StringComparison.OrdinalIgnoreCase);
            if (!endsPlugins && !manifestMatch && !registryMatch && !hasMarker)
                throw new PluginOperationException("拒绝卸载：目标目录不属于 TS3ScreenShare（缺少本插件标记/安装清单/卸载入口）。", 0);
            return root;
        }

        internal static string UninstallPlugin(string root, string localDataDir, string appDataDir, bool deletePersonalData, out string detail)
        {
            detail = "";
            InstallLog.Start(localDataDir, "uninstall");
            if (File.Exists(JournalPath(localDataDir))) throw new IOException("请先恢复上次未完成的操作。");
            root = ValidateUninstallTarget(root, localDataDir);
            ReportStep("Checking");
            InstallLog.Info("卸载", "目标目录=" + root + " 删除个人设置=" + (deletePersonalData ? "是" : "否"));
            PluginInspect pre = InspectPlugin(root, appDataDir, localDataDir, true, false);
            if (pre.AnyBlocking) throw new PluginInUseException("屏幕共享插件正在使用中，请退出 TeamSpeak 3 后继续。", 32);
            bool existed = pre.Installed || pre.Partial;
            // 卸载前关闭可能残留的辅助程序（UI 也会先尝试；核心再保护一次）
            string helperDetail;
            if (!TryCloseHelperProcesses(root, 2500, out helperDetail))
                throw new PluginInUseException("辅助程序 ScreenShare.exe 仍在运行，请等待其退出后重试。", 32);
            if (!string.IsNullOrEmpty(helperDetail)) InstallLog.Info("停止辅助程序", helperDetail);

            TransactionJournal journal = new TransactionJournal();
            journal.Operation = "uninstall";
            bool committed = false;
            journal.Root = root;
            journal.TombDir = Path.Combine(root, ".ts3ss-u-" + ShortId());
            journal.Phase = "staging";
            journal.HadOldInstall = existed;
            journal.PreviousVersion = pre.InstalledVersion ?? "";
            SaveJournal(localDataDir, journal);
            try
            {
                ReportStep("Installing");
                ProcessUninstallFiles(journal, "stage");
                if (TestFailStep == "uninstall-after-files") throw new IOException("测试：卸载暂存失败");
                if (TestFailStep == "uninstall-interrupt") return "test-interrupted";
                journal.Phase = "committed";
                SaveJournal(localDataDir, journal);
                committed = true;
                if (TestFailStep == "uninstall-after-commit") throw new IOException("测试：卸载提交后中断");
                bool runningFromMaint = IsRunningFromMaintenance(localDataDir);
                FinishRemoval(journal, localDataDir);
                string filesSummary = "已按内置清单清理插件，保留清单以外文件。";
                // 清理旧版 V1.1.3 缓存的管理器副本
                try
                {
                    string oldMgr = Path.Combine(localDataDir, OldManagerFileName);
                    if (File.Exists(oldMgr)) { ClearReadOnlyFile(oldMgr); File.Delete(oldMgr); }
                }
                catch { }
                string personalNote = "";
                if (deletePersonalData)
                {
                    personalNote = DeletePersonalData(appDataDir, localDataDir);
                    InstallLog.Info("个人设置", personalNote.Replace("\r\n", " | "));
                }
                else InstallLog.Info("个人设置", "保留个人设置、日志与备份");
                if (!string.IsNullOrEmpty(TestFailStep) && TestFailStep == "uninstall-after-clean")
                {
                    Exception ex = new IOException("测试注入失败：uninstall-after-clean");
                    InstallLog.Failure("测试注入", "卸载", root, "", ex, AttributesText(root), "无", "文件已移除，无法恢复");
                    throw new PluginOperationException("测试注入失败：uninstall-after-clean", 0, ex);
                }
                // 最终验证
                ReportStep("Validating");
                bool stillThere = File.Exists(Path.Combine(root, PluginDll)) || File.Exists(Path.Combine(root, HelperFolder, "ScreenShare.exe"));
                if (stillThere) throw new PluginOperationException("卸载验证失败：插件文件仍然存在。", 0);
                ClearJournal(localDataDir);
                detail = (runningFromMaint ? "self-clean" : "");
                string summary = "卸载完成：已移除 TS3ScreenShare 插件" + (existed ? "" : "（原文件已不存在，已清理残留入口）") + "。" +
                                 "\r\n" + filesSummary +
                                 (deletePersonalData ? "\r\n" + personalNote : "\r\n个人设置、日志与已有备份已保留。") +
                                 "\r\n其它 TS3 插件、TS3Client 目录与无关用户数据均未删除。";
                InstallLog.Info("完成", "卸载成功：" + summary.Replace("\r\n", " | "));
                return summary;
            }
            catch (Exception ex)
            {
                string rb = "已提交，需继续清理";
                if (!committed)
                {
                    try { ProcessUninstallFiles(journal, "restore"); ClearJournal(localDataDir); rb = "原文件已恢复"; }
                    catch (Exception restore) { rb = "恢复未完成，已保留日志：" + restore.Message; }
                }
                InstallLog.Failure("卸载失败","卸载事务",root,"",ex,AttributesText(root),"未知",rb);
                throw FileFailure("卸载失败（" + rb + "）",ex);
            }
        }

        internal static string NormalizePluginDirCompat(string path) { return NormalizePluginDir(path); }

        internal static string Swap(string root, string stage)
        {
            string dll = Path.Combine(root, PluginDll), app = Path.Combine(root, HelperFolder);
            string backup = Path.Combine(root, ".ts3ss-" + Path.GetRandomFileName());
            string oldDll = Path.Combine(backup, PluginDll), oldApp = Path.Combine(backup, HelperFolder);
            if (stage != null && (!File.Exists(Path.Combine(stage, PluginDll)) ||
                !File.Exists(Path.Combine(stage, HelperFolder, "ScreenShare.exe")) ||
                !File.Exists(Path.Combine(stage, HelperFolder, "wwwroot", "app.js"))))
                throw new InvalidDataException("缺少 DLL、主程序或前端资源。");
            if (Directory.Exists(app)) CheckNotReparse(app);
            Directory.CreateDirectory(backup);
            bool installedApp = false;
            try
            {
                if (File.Exists(dll)) { ClearReadOnlyFile(dll); File.Move(dll, oldDll); }
                if (Directory.Exists(app)) { ClearReadOnlyTree(app); Directory.Move(app, oldApp); }
                if (stage != null)
                {
                    Directory.Move(Path.Combine(stage, HelperFolder), app);
                    installedApp = true;
                    File.Move(Path.Combine(stage, PluginDll), dll);
                }
            }
            catch
            {
                if (installedApp) Directory.Move(app, Path.Combine(stage, HelperFolder));
                if (Directory.Exists(oldApp)) Directory.Move(oldApp, app);
                if (File.Exists(oldDll)) File.Move(oldDll, dll);
                try { Directory.Delete(backup); } catch { }
                throw;
            }
            try
            {
                ClearReadOnlyTree(backup);
                Directory.Delete(backup, true);
            }
            catch (Exception ex) { return "\r\n旧文件未完全清理：" + backup + "\r\n" + ex.Message; }
            return "";
        }

        // ---------- 错误中文说明/脱敏/诊断报告 ----------
        internal static string FriendlyError(int win32, string raw)
        {
            switch (win32)
            {
                case 5: return "访问被拒绝（0x80070005）：文件可能被占用、只读或目标目录权限不足；请查看详细诊断，不需要管理员权限绕过。";
                case 32: return "文件正被另一进程使用（0x80070020：共享冲突）；请退出 TeamSpeak 3 或关闭占用程序后重试。";
                case 33: return "文件被锁定（0x80070021：锁定冲突）；请退出 TeamSpeak 3 或关闭占用程序后重试。";
                case 2: return "找不到文件（0x80070002）；请点击修复安装重新部署。";
                case 3: return "找不到路径（0x80070003）；请检查目标目录或重新选择目录。";
                case 112: return "磁盘空间不足（0x80070070）；请清理磁盘空间后重试。";
                case 206: return "文件名或路径过长（0x800700CE）；请缩短路径或把插件目标放到较短的用户目录。";
                case 17: return "跨磁盘移动失败（错误 17）；维护程序已避免直接跨卷移动，请查看日志。";
                default: return string.IsNullOrEmpty(raw) ? ("操作失败（Win32 " + win32 + "）") : raw;
            }
        }

        internal static string RedactText(string text)
        {
            if (string.IsNullOrEmpty(text)) return "";
            string s = text.Replace("\r\n", "\n");
            try
            {
                string userName = Environment.UserName;
                if (!string.IsNullOrEmpty(userName))
                    s = Regex.Replace(s, Regex.Escape(userName), "[用户]", RegexOptions.IgnoreCase);
            }
            catch { }
            s = Regex.Replace(s, @"(?i)([A-Za-z]:\\Users\\)[^\\\s\""']+", "$1[用户]");
            s = Regex.Replace(s, @"(?i)(/home/)[^/\s]+", "$1[用户]");
            s = Regex.Replace(s, @"\b(?:\d{1,3}\.){3}\d{1,3}\b", "[IP]");
            s = Regex.Replace(s, @"(?i)((?:password|passwd|pwd|token|secret|credential|apikey|api_key)\s*[:=]\s*)(\S+)", "$1[已隐藏]");
            s = Regex.Replace(s, @"(?i)(https?|wss?|stun|stuns|turn|turns)://[^\s\""']+", "[地址已隐藏]");
            s = Regex.Replace(s, @"(?i)\b([a-z0-9-]+\.)+(com|net|org|cn|io|me|local)\b", "[域名已隐藏]");
            return s.Replace("\n", "\r\n");
        }

        internal static string BuildDiagnosticReport(string localDataDir, PluginInspect ins, string lastMessage)
        {
            StringBuilder sb = new StringBuilder();
            sb.AppendLine("TS3 ScreenShare V" + PackageVersion + " 诊断报告（已脱敏）");
            sb.AppendLine("时间：" + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss"));
            sb.AppendLine("软件版本：" + PackageVersion + "；维护程序版本：" + (ins != null && !string.IsNullOrEmpty(ins.MaintenanceVersion) ? ins.MaintenanceVersion : "未读取"));
            sb.AppendLine("当前用户是否提权：" + (IsProcessElevated() ? "是" : "否（asInvoker 普通权限）"));
            if (ins != null)
            {
                sb.AppendLine("目标插件目录：" + (ins.Root ?? ""));
                sb.AppendLine("TS3 检测：" + (ins.Ts3Installed ? ("已检测到 " + (ins.Ts3InstallDir ?? "")) : "未检测到") + "；架构：" + (ins.Ts3X86Only ? "32 位（不支持）" : "64 位"));
                sb.AppendLine("TS3 运行：" + (ins.Ts3Running ? "运行中" : "未运行") + "；是否加载本插件：" + (ins.Ts3UsingPlugin ? "是" : "否"));
                sb.AppendLine("已安装版本：" + (ins.InstalledVersion ?? "无") + "；DLL 版本：" + (ins.PluginDllVersion ?? "无") + "；辅助程序版本：" + (ins.HelperVersion ?? "无"));
                sb.AppendLine("插件状态：" + ins.State + "；完整性：" + (ins.IntegrityOk ? "正常" : ins.IntegrityDetail));
                sb.AppendLine("占用状态：" + DescribeLockState(ins));
                sb.AppendLine("文件属性：DLL=" + AttributesText(Path.Combine(ins.Root, PluginDll)) + "；只读=" + (ins.DllReadOnly || ins.HelperReadOnly ? "是" : "否"));
                sb.AppendLine("WebView2 Runtime：" + (ins.WebView2Installed ? ("已安装 " + ins.WebView2Version) : (ins.WebView2Unknown ? "检测失败/无法确认" : "未检测到")));
                sb.AppendLine("安装清单：" + (ins.ManifestExists ? ("存在；路径匹配=" + ins.ManifestRootMatches) : "不存在") + "；卸载注册项：" + (ins.RegistryEntryExists ? ("存在；路径匹配=" + ins.RegistryRootMatches) : "不存在"));
                sb.AppendLine("维护程序副本：" + (ins.MaintenanceExists ? ("存在 V" + (ins.MaintenanceVersion ?? "未知")) : "不存在"));
                if (ins.Capabilities != null)
                {
                    sb.AppendLine("--- 真实操作能力检测 ---");
                    foreach (string l in ins.Capabilities.Lines) sb.AppendLine(l);
                }
            }
            if (!string.IsNullOrEmpty(lastMessage)) sb.AppendLine("最近错误/操作：" + lastMessage.Replace("\r\n", " | "));
            sb.AppendLine("--- 最近日志 ---");
            string tail = InstallLog.Tail(200);
            sb.AppendLine(string.IsNullOrEmpty(tail) ? "（无日志）" : tail);
            return RedactText(sb.ToString());
        }

        internal static void StartProcessSafe(string fileName, string arguments)
        {
            ProcessStartInfo psi = new ProcessStartInfo(fileName, arguments);
            psi.UseShellExecute = false;
            Process.Start(psi);
        }

        internal static void OpenFolder(string path)
        {
            if (string.IsNullOrEmpty(path)) return;
            try { EnsureDir(path); ProcessStartInfo psi = new ProcessStartInfo("explorer.exe", "\"" + path + "\""); psi.UseShellExecute = true; Process.Start(psi); } catch { }
        }
    }

    internal static class Program
    {
        internal static string AppDataOverride = null;
        internal static string LocalDataOverride = null;
        internal static string TargetOverride = null;
        internal static string AutoAction = null;
        internal static bool DeleteSettingsOnUninstall = false;
        internal static Mutex InstanceMutex = null;

        internal static string ResolveAppDataDir()
        {
            if (!string.IsNullOrEmpty(AppDataOverride)) return AppDataOverride;
            string env = Environment.GetEnvironmentVariable("APPDATA");
            if (!string.IsNullOrEmpty(env)) return env;
            return Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
        }

        internal static string ResolveLocalDataDir()
        {
            if (!string.IsNullOrEmpty(LocalDataOverride)) return LocalDataOverride;
            string explicitDir = Environment.GetEnvironmentVariable("TS3SS_LOCAL_DATA_DIR");
            string baseDir;
            if (!string.IsNullOrEmpty(explicitDir)) return explicitDir;
            string env = Environment.GetEnvironmentVariable("LOCALAPPDATA");
            if (!string.IsNullOrEmpty(env)) baseDir = env;
            else baseDir = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            if (string.IsNullOrEmpty(baseDir)) baseDir = Path.Combine(ResolveAppDataDir(), "TS3ScreenShare");
            return Path.Combine(baseDir, "TS3ScreenShare");
        }

        [STAThread]
        private static void Main(string[] args)
        {
            for (int i = 0; i < args.Length; ++i)
            {
                string a = args[i];
                if (a == "--appdata" && i + 1 < args.Length) AppDataOverride = args[++i];
                else if (a == "--localappdata" && i + 1 < args.Length) LocalDataOverride = args[++i];
                else if (a == "--data-dir" && i + 1 < args.Length) LocalDataOverride = args[++i];
                else if (a == "--target" && i + 1 < args.Length) TargetOverride = args[++i];
                else if (a == "--action" && i + 1 < args.Length) AutoAction = args[++i];
                else if (a == "--delete-settings") DeleteSettingsOnUninstall = true;
            }
            string localDir = ResolveLocalDataDir();
            bool created;
            InstanceMutex = new Mutex(true, "Local\\TS3ScreenShare.Maintenance", out created);
            if (!created)
            {
                try
                {
                    MessageBox.Show("另一个 TS3 ScreenShare 安装/维护程序实例正在运行，请先关闭它。", "TS3 ScreenShare",
                        MessageBoxButtons.OK, MessageBoxIcon.Information);
                }
                catch { }
                return;
            }
            try
            {
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new InstallerForm());
            }
            finally
            {
                try { InstanceMutex.ReleaseMutex(); } catch { }
                try { InstanceMutex.Dispose(); } catch { }
            }
        }
    }
}
