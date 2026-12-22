using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using Microsoft.Win32;

class InstallerRegression
{
    const BindingFlags SF = BindingFlags.Static | BindingFlags.NonPublic;
    const string Dll = "TS3ScreenShare_win64.dll";
    const string App = "TS3ScreenShare";
    static Assembly asm;
    static Type ops, form, journalType;
    static string lab, appData, localData, root, managerExe, regOverride;

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr LoadLibraryW(string path);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool FreeLibrary(IntPtr h);

    static void Check(bool ok, string name) { if (!ok) throw new Exception("CHECK FAILED: " + name); Console.WriteLine("PASS " + name); }
    static void Note(string msg) { Console.WriteLine("INFO " + msg); }
    static MethodInfo M(Type t, string name, params Type[] p)
    {
        MethodInfo m = t.GetMethod(name, SF, null, p, null);
        if (m == null) throw new Exception("method not found: " + t.Name + "." + name);
        return m;
    }
    static object Invoke(MethodInfo m, params object[] a)
    {
        try { return m.Invoke(null, a); }
        catch (TargetInvocationException ex) { throw ex.InnerException; }
    }
    static void SetStatic(string name, object val)
    {
        FieldInfo f = ops.GetField(name, SF);
        if (f == null) throw new Exception("field not found: " + name);
        f.SetValue(null, val);
    }
    static object Field(object o, string name)
    {
        Type t = o.GetType();
        FieldInfo f = t.GetField(name);
        if (f != null) return f.GetValue(o);
        PropertyInfo p = t.GetProperty(name);
        return p == null ? null : p.GetValue(o, null);
    }
    static void SetField(object o, string name, object val) { o.GetType().GetField(name).SetValue(o, val); }
    static string Sha(string path)
    {
        using (FileStream fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read))
        using (SHA256 sha = SHA256.Create())
        {
            byte[] h = sha.ComputeHash(fs);
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < h.Length; ++i) sb.Append(h[i].ToString("x2"));
            return sb.ToString();
        }
    }
    static byte[] ResourceBytes(string name)
    {
        using (Stream s = asm.GetManifestResourceStream(name))
        {
            if (s == null) return null;
            MemoryStream ms = new MemoryStream();
            s.CopyTo(ms);
            return ms.ToArray();
        }
    }
    static byte[] ZipEntryBytes(byte[] zipBytes, string entryName)
    {
        using (MemoryStream ms = new MemoryStream(zipBytes))
        using (ZipArchive za = new ZipArchive(ms, ZipArchiveMode.Read))
        {
            foreach (ZipArchiveEntry e in za.Entries)
            {
                if (string.Equals(e.FullName.Replace('\\', '/'), entryName, StringComparison.OrdinalIgnoreCase))
                {
                    using (Stream s = e.Open())
                    {
                        MemoryStream outMs = new MemoryStream();
                        s.CopyTo(outMs);
                        return outMs.ToArray();
                    }
                }
            }
        }
        throw new Exception("zip entry not found: " + entryName);
    }
    static void CopyDir(string src, string dst)
    {
        Directory.CreateDirectory(dst);
        foreach (string f in Directory.GetFiles(src)) File.Copy(f, Path.Combine(dst, Path.GetFileName(f)), true);
        foreach (string d in Directory.GetDirectories(src)) CopyDir(d, Path.Combine(dst, Path.GetFileName(d)));
    }
    static void ForceDeleteTree(string dir)
    {
        try
        {
            if (!Directory.Exists(dir)) return;
            foreach (string d in Directory.GetDirectories(dir, "*", SearchOption.AllDirectories)) { try { File.SetAttributes(d, FileAttributes.Directory); } catch { } }
            foreach (string f in Directory.GetFiles(dir, "*", SearchOption.AllDirectories))
            {
                try { File.SetAttributes(f, FileAttributes.Normal); } catch { }
                try { File.Delete(f); } catch { }
            }
            Directory.Delete(dir, true);
        }
        catch { }
    }
    static string Install(string target, string local, string app)
    {
        return (string)Invoke(M(ops, "InstallEmbedded", typeof(string), typeof(string), typeof(string)), target, local, app);
    }
    static string Uninstall(string target, string local, string app, bool deletePersonal, out string detail)
    {
        object[] args = new object[] { target, local, app, deletePersonal, null };
        MethodInfo m = ops.GetMethod("UninstallPlugin", SF);
        if (m == null) throw new Exception("method not found: PluginOps.UninstallPlugin");
        Invoke(m, args);
        detail = (string)args[4];
        return "";
    }
    static PluginInspectMarker Inspect(string target, string local, string app)
    {
        object o = Invoke(M(ops, "InspectPlugin", typeof(string), typeof(string), typeof(string)), target, app, local);
        PluginInspectMarker m = new PluginInspectMarker();
        m.Installed = (bool)Field(o, "Installed");
        m.Partial = (bool)Field(o, "Partial");
        m.State = Convert.ToString(Field(o, "State"));
        m.IntegrityOk = (bool)Field(o, "IntegrityOk");
        m.IntegrityDetail = Convert.ToString(Field(o, "IntegrityDetail"));
        m.InstalledVersion = Convert.ToString(Field(o, "InstalledVersion"));
        m.PluginDllVersion = Convert.ToString(Field(o, "PluginDllVersion"));
        m.HelperVersion = Convert.ToString(Field(o, "HelperVersion"));
        m.MaintenanceExists = (bool)Field(o, "MaintenanceExists");
        m.MaintenanceVersion = Convert.ToString(Field(o, "MaintenanceVersion"));
        m.ManifestExists = (bool)Field(o, "ManifestExists");
        m.ManifestRootMatches = (bool)Field(o, "ManifestRootMatches");
        m.RegistryEntryExists = (bool)Field(o, "RegistryEntryExists");
        m.RegistryRootMatches = (bool)Field(o, "RegistryRootMatches");
        m.Writable = (bool)Field(o, "Writable");
        m.AnyBlocking = (bool)Field(o, "AnyBlocking");
        m.DllInUse = (bool)Field(o, "DllInUse");
        m.HelperInUse = (bool)Field(o, "HelperInUse");
        m.CapabilitiesRequiredOk = (bool)Field(Field(o, "Capabilities"), "RequiredOk");
        return m;
    }
    class PluginInspectMarker
    {
        public bool Installed, Partial, IntegrityOk, MaintenanceExists, ManifestExists, ManifestRootMatches, RegistryEntryExists, RegistryRootMatches, Writable, AnyBlocking, DllInUse, HelperInUse, CapabilitiesRequiredOk;
        public string State, IntegrityDetail, InstalledVersion, PluginDllVersion, HelperVersion, MaintenanceVersion;
    }

    static void Main(string[] args)
    {
        try { Run(args); }
        catch (Exception e)
        {
            Console.WriteLine("FAIL " + e.GetType().Name + " :: " + e.Message);
            Console.WriteLine(e.StackTrace);
            Environment.ExitCode = 1;
        }
    }

    static void Run(string[] args)
    {
        managerExe = Path.GetFullPath(args[0]);
        asm = Assembly.Load(File.ReadAllBytes(managerExe));
        ops = asm.GetType("Ts3ScreenShareInstaller.PluginOps");
        form = asm.GetType("Ts3ScreenShareInstaller.InstallerForm");
        journalType = asm.GetType("Ts3ScreenShareInstaller.TransactionJournal");
        Console.WriteLine("manager=" + managerExe + " assembly=" + asm.GetName().Version);
        Check(asm.GetName().Version.ToString() == "1.2.2.0", "assembly version 1.2.2.0");
        Check(asm.GetManifestResourceInfo("TS3SS.payload.ts3_plugin") != null && asm.GetManifestResourceInfo("TS3SS.payload.sha256") != null, "embedded payload and sha256 manifest");
        byte[] payload = ResourceBytes("TS3SS.payload.ts3_plugin");
        Check(payload != null && payload.Length > 1000000, "embedded payload non-trivial");
        Dictionary<string, string> manifest = (Dictionary<string, string>)Invoke(M(ops, "ReadManifest", typeof(Stream)),
            new object[] { new MemoryStream(ResourceBytes("TS3SS.payload.sha256")) });
        Check(manifest.Count > 250 && manifest.ContainsKey(Dll) && manifest.ContainsKey(App + "/default-config.json"), "embedded manifest lists plugin files (" + manifest.Count + ")");
        byte[] dllBytes = ZipEntryBytes(payload, "plugins/" + Dll);

        lab = Path.Combine(Path.GetTempPath(), "TS3T-" + Guid.NewGuid().ToString("N").Substring(0, 8));
        appData = Path.Combine(lab, "用户 配置", "Roaming");
        localData = Path.Combine(lab, "用户 配置", "Local", "TS3ScreenShare");
        root = Path.Combine(appData, "TS3Client", "plugins");
        Directory.CreateDirectory(root);
        regOverride = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\TS3ScreenShareTest-" + Guid.NewGuid().ToString("N");
        SetStatic("RegistrySubKeyOverride", regOverride);
        SetStatic("MaintenanceSourceExeOverride", managerExe);
        SetStatic("TestFailStep", null);
        try
        {
            // 目录解析（兼容旧规则）
            {
                var normalize = M(form, "NormalizePluginDir", typeof(string));
                var resolve = M(form, "ResolvePluginDir", typeof(string), typeof(string), typeof(string), typeof(string), typeof(bool));
                string lab2 = Path.Combine(lab, "dir 解析");
                string profile = Path.Combine(lab2, "Profile");
                string cfgPlugins = Path.Combine(profile, "TS3Client", "plugins");
                Directory.CreateDirectory(cfgPlugins);
                string explicitTarget = Path.Combine(lab2, "Chosen", "plugins");
                Check((string)Invoke(resolve, profile, @"C:\Program Files\TeamSpeak 3 Client", explicitTarget, null, false) == explicitTarget, "dirmap explicit target kept");
                Check((string)Invoke(resolve, profile, @"C:\Program Files\TeamSpeak 3 Client", null, null, false) == cfgPlugins, "dirmap profile plugins preferred over Program Files");
                string app2 = Path.Combine(lab2, "FreshProfile"); Directory.CreateDirectory(app2);
                Check((string)Invoke(resolve, app2, @"C:\Program Files\TeamSpeak 3 Client", null, null, false) == Path.Combine(app2, "TS3Client", "plugins"), "dirmap installed TS3 targets user profile");
                string saved = Path.Combine(lab2, "Saved", "plugins");
                Check((string)Invoke(resolve, app2, null, null, saved, true) == saved, "dirmap saved target used");
                Check((string)Invoke(resolve, app2, null, null, saved, false) == null, "dirmap missing saved target ignored");
                Check((string)Invoke(resolve, app2, null, null, null, false) == null, "dirmap no TS3 returns null");
                Check((string)Invoke(normalize, Path.Combine(profile, "TS3Client")) == cfgPlugins, "dirmap normalize TS3Client");
                Check((string)Invoke(normalize, cfgPlugins) == cfgPlugins, "dirmap normalize plugins");
            }

            // 占用检测复现：加载 DLL 后旧实现误报未占用，新实现必须识别
            {
                string lockDir = Path.Combine(lab, "lock test");
                Directory.CreateDirectory(lockDir);
                string lockDll = Path.Combine(lockDir, Dll);
                File.WriteAllBytes(lockDll, dllBytes);
                IntPtr h = LoadLibraryW(lockDll);
                Check(h != IntPtr.Zero, "LoadLibrary test DLL");
                bool inUse = (bool)Invoke(M(ops, "FileInUse", typeof(string)), lockDll);
                Check(inUse, "FileInUse detects loaded DLL via write probe");
                object fast = Invoke(M(ops, "InspectPluginFast", typeof(string), typeof(string), typeof(string)), lockDir, appData, localData);
                Check((bool)Field(fast, "DllInUse") && (bool)Field(fast, "AnyBlocking"), "InspectPluginFast marks loaded DLL as blocking");
                bool delDenied = false;
                try { File.Delete(lockDll); } catch (UnauthorizedAccessException ex) { delDenied = ((ex.HResult & 0xFFFF) == 5); }
                Check(delDenied, "deleting loaded DLL reproduces 0x80070005 (Win32 5)");
                FreeLibrary(h);
                Thread.Sleep(250);
                Check(!(bool)Invoke(M(ops, "FileInUse", typeof(string)), lockDll), "FileInUse clears after FreeLibrary");
                ForceDeleteTree(lockDir);
            }

            // 真实操作能力检测
            {
                string capRoot = Path.Combine(lab, "cap 测试", "plugins");
                Directory.CreateDirectory(capRoot);
                object cap = Invoke(M(ops, "CheckCapabilities", typeof(string), typeof(string), typeof(string)), capRoot, localData, appData);
                Check((bool)Field(cap, "RequiredOk") && (bool)Field(cap, "Writable"), "capability check real file ops pass");
                string il = Convert.ToString(Field(cap, "IntegrityLevel"));
                Check(!(bool)Field(cap, "IsLowIntegrity") && (il == "Medium" || il == "High" || il == "System"), "capability records non-low integrity level (" + il + ")");
                Check((bool)Field(cap, "CreateFileOk") && (bool)Field(cap, "WriteFileOk") && (bool)Field(cap, "RenameFileOk") && (bool)Field(cap, "ReplaceExistingOk") && (bool)Field(cap, "DeleteFileOk") && (bool)Field(cap, "MoveDirOk") && (bool)Field(cap, "TempOpsOk") && (bool)Field(cap, "BackupDirOk"), "capability check covers create/write/rename/replace/delete/dir/temp/backup");
                Check(Directory.GetFiles(capRoot, "ts3ss-cap-*", SearchOption.AllDirectories).Length == 0, "capability probes cleaned");
                string protectedDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "System32");
                object capp = Invoke(M(ops, "CheckCapabilities", typeof(string), typeof(string), typeof(string)), protectedDir, localData, appData);
                Check(!(bool)Field(capp, "RequiredOk"), "capability check reports restricted directory (System32) as not writable");
                string fileRoot = Path.Combine(lab, "file-as-root");
                File.WriteAllText(fileRoot, "x");
                object capf = Invoke(M(ops, "CheckCapabilities", typeof(string), typeof(string), typeof(string)), fileRoot, localData, appData);
                Check(!(bool)Field(capf, "RequiredOk"), "capability check rejects target path that is a file");
            }

            // 首次安装（中文/空格路径、其它插件/个人设置保留、维护程序/注册表/清单/日志）
            Directory.CreateDirectory(root);
            Directory.CreateDirectory(Path.Combine(root, "other_plugin"));
            File.WriteAllText(Path.Combine(root, "other_plugin_win64.dll"), "other plugin dll");
            File.WriteAllText(Path.Combine(root, "other_plugin", "data.txt"), "other");
            string personal = Path.Combine(appData, "TS3ScreenShare");
            Directory.CreateDirectory(Path.Combine(personal, "logs"));
            Directory.CreateDirectory(Path.Combine(personal, "backups", "keep-old"));
            File.WriteAllText(Path.Combine(personal, "config.json"), "{\"quality\":\"hd\",\"custom\":{\"width\":1600,\"height\":900},\"autoAccept\":false}");
            File.WriteAllText(Path.Combine(personal, "logs", "old.log"), "old log");
            File.WriteAllText(Path.Combine(personal, "backups", "keep-old", "keep.txt"), "keep");
            string summary = Install(root, localData, appData);
            Check(summary.Contains("安装/更新成功") && summary.Contains("V1.2.2"), "install reports success V1.2.2");
            string dllPath = Path.Combine(root, Dll);
            string helperDir = Path.Combine(root, App);
            Check(File.Exists(dllPath) && File.Exists(Path.Combine(helperDir, "ScreenShare.exe")) && File.Exists(Path.Combine(helperDir, "version.txt")), "install deployed DLL and helper");
            Check(File.ReadAllText(Path.Combine(helperDir, "version.txt")).Trim() == "1.2.2", "installed version.txt=1.2.2");
            Check(File.Exists(Path.Combine(helperDir, "default-config.json")), "installed default-config.json template");
            FileVersionInfo dvi = FileVersionInfo.GetVersionInfo(dllPath);
            Check(dvi.FileVersion == "1.2.2.0" && dvi.ProductVersion.StartsWith("1.2.2"), "plugin DLL version resource 1.2.2");
            Check(File.Exists(Path.Combine(root, "other_plugin_win64.dll")) && File.Exists(Path.Combine(root, "other_plugin", "data.txt")), "other plugin untouched by install");
            Check(File.ReadAllText(Path.Combine(personal, "config.json")).Contains("1600"), "personal config preserved by install");
            string maintDir = Path.Combine(localData, "Maintenance");
            string maintExe = Path.Combine(maintDir, "TS3-ScreenShare.exe");
            Check(File.Exists(maintExe), "maintenance TS3-ScreenShare.exe deployed");
            Check(Sha(maintExe) == Sha(managerExe), "maintenance copy matches installer exe hash");
            Check(File.Exists(Path.Combine(localData, "installed.json")), "installed.json manifest written");
            using (RegistryKey k = Registry.CurrentUser.OpenSubKey(regOverride))
            {
                Check(k != null, "HKCU uninstall key created");
                string dn = Convert.ToString(k.GetValue("DisplayName"));
                string dv = Convert.ToString(k.GetValue("DisplayVersion"));
                string us = Convert.ToString(k.GetValue("UninstallString"));
                string mp = Convert.ToString(k.GetValue("ModifyPath"));
                string di = Convert.ToString(k.GetValue("DisplayIcon"));
                string il = Convert.ToString(k.GetValue("InstallLocation"));
                string pub = Convert.ToString(k.GetValue("Publisher"));
                object es = k.GetValue("EstimatedSize");
                string idate = Convert.ToString(k.GetValue("InstallDate"));
                Check(dn == "TS3 ScreenShare" && dv == "1.2.2" && pub == "TS3-ScreenShare Project", "uninstall entry DisplayName/Version/Publisher");
                Check(us == "\"" + maintExe + "\" --action uninstall", "UninstallString quoted and points to maintenance exe");
                Check(mp == "\"" + maintExe + "\" --modify", "ModifyPath quoted and points to maintenance exe");
                Check(di.StartsWith("\"" + maintExe + "\","), "DisplayIcon points to maintenance exe");
                Check(il == root, "InstallLocation is plugin root");
                Check(es is int && (int)es > 0, "EstimatedSize DWORD set");
                Check(idate.Length == 8, "InstallDate yyyyMMdd set");
            }
            PluginInspectMarker ins = Inspect(root, localData, appData);
            Check(ins.Installed && ins.State == "Current" && ins.IntegrityOk, "InspectPlugin reports Current and integrity OK");
            Check(ins.InstalledVersion == "1.2.2" && ins.PluginDllVersion == "1.2.2" && ins.HelperVersion == "1.2.2", "InspectPlugin reads DLL/helper versions 1.2.2");
            Check(ins.MaintenanceExists && ins.MaintenanceVersion == "1.2.2", "InspectPlugin detects maintenance 1.2.2");
            Check(ins.ManifestExists && ins.ManifestRootMatches && ins.RegistryEntryExists && ins.RegistryRootMatches, "InspectPlugin detects manifest/registry for target");
            Check(ins.CapabilitiesRequiredOk && ins.Writable, "InspectPlugin capability report passes");
            string[] logFiles = Directory.Exists(Path.Combine(localData, "Logs")) ? Directory.GetFiles(Path.Combine(localData, "Logs"), "install-*.log") : new string[0];
            Check(logFiles.Length > 0 && File.ReadAllText(logFiles[0], Encoding.UTF8).Contains("操作=install") && File.ReadAllText(logFiles[0], Encoding.UTF8).Contains("完成"), "install log written with operation/steps");
            string[] backups = Directory.GetDirectories(Path.Combine(localData, "Backups"));
            Check(backups.Length == 0, "no backup needed on clean install");

            // 只读/修复
            File.SetAttributes(dllPath, FileAttributes.ReadOnly);
            File.SetAttributes(Path.Combine(helperDir, "version.txt"), FileAttributes.ReadOnly);
            File.SetAttributes(Path.Combine(helperDir, "wwwroot", "app.js"), FileAttributes.ReadOnly);
            Install(root, localData, appData);
            Check((File.GetAttributes(dllPath) & FileAttributes.ReadOnly) == 0 && File.Exists(Path.Combine(helperDir, "wwwroot", "app.js")), "repair handles readonly old files");
            Check(Directory.GetDirectories(Path.Combine(localData, "Backups"), "pre-1.2.2-*").Length >= 1, "repair creates pre-1.2.2 backup");
            File.Delete(Path.Combine(helperDir, "wwwroot", "app.js"));
            PluginInspectMarker damaged = Inspect(root, localData, appData);
            Check(damaged.State == "Damaged" && !damaged.IntegrityOk, "missing helper file detected as Damaged");
            Install(root, localData, appData);
            Check(File.Exists(Path.Combine(helperDir, "wwwroot", "app.js")) && Inspect(root, localData, appData).State == "Current", "repair restores missing file");

            // 已加载 DLL 时禁止安装
            IntPtr hDll = LoadLibraryW(dllPath);
            Check(hDll != IntPtr.Zero, "LoadLibrary installed plugin DLL");
            object fastLoaded = Invoke(M(ops, "InspectPluginFast", typeof(string), typeof(string), typeof(string)), root, appData, localData);
            Check((bool)Field(fastLoaded, "DllInUse") && (bool)Field(fastLoaded, "AnyBlocking"), "installed loaded DLL detected as in-use");
            bool blocked = false;
            try { Install(root, localData, appData); }
            catch (Exception ex) { blocked = ex.GetType().Name == "PluginInUseException" && (PluginOpsCode(ex) == 32 || PluginOpsCode(ex) == 0); }
            Check(blocked, "install refuses while plugin DLL loaded");
            Check(File.Exists(dllPath) && File.ReadAllText(Path.Combine(helperDir, "version.txt")).Trim() == "1.2.2", "files intact after blocked install");
            FreeLibrary(hDll);
            Thread.Sleep(250);
            Check(!(bool)Invoke(M(ops, "FileInUse", typeof(string)), dllPath), "DLL lock released after FreeLibrary");
            Install(root, localData, appData);

            // 辅助程序文件被占用检测
            using (FileStream lockHelper = new FileStream(Path.Combine(helperDir, "ScreenShare.exe"), FileMode.Open, FileAccess.Read, FileShare.Read))
            {
                object fastHelper = Invoke(M(ops, "InspectPluginFast", typeof(string), typeof(string), typeof(string)), root, appData, localData);
                Check((bool)Field(fastHelper, "HelperInUse") && (bool)Field(fastHelper, "AnyBlocking"), "occupied helper exe detected as blocking");
            }
            Check(!(bool)Field(Invoke(M(ops, "InspectPluginFast", typeof(string), typeof(string), typeof(string)), root, appData, localData), "HelperInUse"), "helper lock cleared after close");

            // 注入失败与回滚
            SetStatic("TestFailStep", "after-swap");
            File.WriteAllText(Path.Combine(helperDir, "old-marker.txt"), "old");
            bool failed = false;
            try { Install(root, localData, appData); } catch (Exception) { failed = true; }
            SetStatic("TestFailStep", null);
            Check(failed, "injected after-swap failure throws");
            Check(File.Exists(Path.Combine(helperDir, "old-marker.txt")) && File.Exists(dllPath) && File.ReadAllText(Path.Combine(helperDir, "version.txt")).Trim() == "1.2.2", "after-swap rollback restores original files");
            Check(Invoke(M(ops, "ReadJournal", typeof(string)), localData) == null, "journal cleared after rollback");
            Check(File.Exists(Path.Combine(localData, "installed.json")) && Registry.CurrentUser.OpenSubKey(regOverride) != null, "manifest and uninstall entry remain after rollback");
            SetStatic("TestFailStep", "after-register");
            bool failed2 = false;
            try { Install(root, localData, appData); } catch (Exception) { failed2 = true; }
            SetStatic("TestFailStep", null);
            Check(failed2, "injected after-register failure throws");
            Check(Inspect(root, localData, appData).State == "Current" && Invoke(M(ops, "ReadJournal", typeof(string)), localData) == null, "after-register rollback restores files and clears journal");
            Install(root, localData, appData);

            // 事务恢复（模拟崩溃：oldDir 保留旧文件，root 是新文件，journal 存在）
            {
                string oldDir = Path.Combine(root, ".ts3ss-o-01234567");
                Directory.CreateDirectory(oldDir);
                File.Copy(dllPath, Path.Combine(oldDir, Dll), true);
                CopyDir(helperDir, Path.Combine(oldDir, App));
                File.WriteAllText(Path.Combine(oldDir, App, "old-marker.txt"), "old");
                File.WriteAllText(Path.Combine(helperDir, "new-marker.txt"), "new");
                File.Delete(Path.Combine(helperDir, "old-marker.txt"));
                object j = Activator.CreateInstance(journalType);
                SetField(j, "Operation", "install");
                SetField(j, "Root", root);
                SetField(j, "OldDir", oldDir);
                SetField(j, "NewDir", Path.Combine(root, ".ts3ss-n-01234567"));
                SetField(j, "Phase", "swapping");
                SetField(j, "PreviousVersion", "1.2.2");
                SetField(j, "HadOldInstall", true);
                Invoke(M(ops, "SaveJournal", typeof(string), journalType), localData, j);
                string rec = (string)Invoke(M(ops, "RecoverPendingTransaction", typeof(string)), localData);
                Check(File.Exists(Path.Combine(helperDir, "old-marker.txt")) && !File.Exists(Path.Combine(helperDir, "new-marker.txt")), "recovery restores old helper files");
                Check(File.Exists(dllPath), "recovery restores old DLL");
                Check(Invoke(M(ops, "ReadJournal", typeof(string)), localData) == null, "recovery clears journal");
                Check(File.Exists(Path.Combine(localData, "installed.json")) && Registry.CurrentUser.OpenSubKey(regOverride) != null, "recovery restores manifest and uninstall entry");
            }

            {
                string dir = Directory.CreateDirectory(Path.Combine(root,".ts3ss-o-12345678")).FullName;
                File.Move(dllPath,Path.Combine(dir,Dll));
                object j = Activator.CreateInstance(journalType);
                SetField(j,"Operation","install"); SetField(j,"Root",root);
                SetField(j,"OldDir",dir); SetField(j,"NewDir",Path.Combine(root,".ts3ss-n-12345678"));
                SetField(j,"Phase","swapping"); SetField(j,"HadOldInstall",true);
                Invoke(M(ops,"SaveJournal",typeof(string),journalType),localData,j);
                Invoke(M(ops,"RecoverPendingTransaction",typeof(string)),localData);
                Check(File.Exists(dllPath) && File.Exists(Path.Combine(helperDir,"old-marker.txt")) && File.Exists(Path.Combine(helperDir,"ScreenShare.exe")),"partial install interruption preserves unmoved helper");
            }
            // 卸载：默认保留个人设置/备份/其它插件；清理注册/清单/维护程序
            string detail;
            string unrelated = Path.Combine(root,".ts3ss-user-notes");
            Directory.CreateDirectory(unrelated);
            File.WriteAllText(Path.Combine(unrelated,"notes.txt"),"saved");
            string extra = Path.Combine(helperDir,"user-notes.txt");
            File.WriteAllText(extra,"saved");
            string maintExtra = Path.Combine(maintDir,"personal.txt");
            File.WriteAllText(maintExtra,"saved");
            object denied = Invoke(M(ops,"FileFailure",typeof(string),typeof(Exception)),"test",new UnauthorizedAccessException());
            Check(denied.GetType().Name=="PluginOperationException","access denied does not imply plugin in use");
            SetStatic("TestFailStep","uninstall-after-files");
            bool rolled=false;
            try { Uninstall(root,localData,appData,false,out detail); } catch { rolled=true; }
            SetStatic("TestFailStep",null);
            Check(rolled && File.Exists(dllPath) && File.Exists(Path.Combine(helperDir,"ScreenShare.exe")) && File.Exists(extra),"failed uninstall restores both files");
            SetStatic("TestFailStep","uninstall-interrupt");
            Uninstall(root,localData,appData,false,out detail);
            SetStatic("TestFailStep",null);
            object pending=Invoke(M(ops,"ReadJournal",typeof(string)),localData);
            Check(File.Exists(Path.Combine((string)Field(pending,"TombDir"),Dll)) && !File.Exists(dllPath),"journal points to actual staged DLL");
            Invoke(M(ops,"RecoverPendingTransaction",typeof(string)),localData);
            Check(File.Exists(dllPath) && Inspect(root,localData,appData).State=="Current","interrupted uninstall restores plugin");
            string keepBackupCount = Directory.GetDirectories(Path.Combine(localData, "Backups")).Length.ToString();
            Uninstall(root, localData, appData, false, out detail);
            Check(!File.Exists(dllPath) && !File.Exists(Path.Combine(helperDir,"ScreenShare.exe")), "uninstall removes TS3ScreenShare files only");
            Check(File.ReadAllText(extra)=="saved" && File.Exists(Path.Combine(helperDir,"old-marker.txt")) && File.Exists(maintExtra),"uninstall keeps user files inside helper and maintenance");
            Check(File.ReadAllText(Path.Combine(unrelated,"notes.txt"))=="saved","unrelated prefix survives uninstall");
            Check(File.Exists(Path.Combine(root, "other_plugin_win64.dll")) && File.Exists(Path.Combine(root, "other_plugin", "data.txt")), "uninstall keeps other plugins");
            Check(File.Exists(Path.Combine(personal, "config.json")) && File.Exists(Path.Combine(personal, "logs", "old.log")), "default uninstall keeps personal settings/logs");
            Check(File.Exists(Path.Combine(personal, "backups", "keep-old", "keep.txt")), "uninstall keeps existing backups");
            Check(!File.Exists(Path.Combine(localData, "installed.json")), "uninstall removes installed.json");
            Check(Registry.CurrentUser.OpenSubKey(regOverride) == null, "uninstall removes HKCU uninstall entry");
            Check(!File.Exists(maintExe), "uninstall removes maintenance exe when not running from it");
            Check(Directory.GetDirectories(root, ".ts3ss-*").Length == 1, "no temporary dirs after uninstall");
            Check(detail != "self-clean", "downloaded exe uninstall does not request self-clean");
            Check(File.Exists(Path.Combine(localData, "Logs", Path.GetFileName(logFiles[0]))) || Directory.GetFiles(Path.Combine(localData, "Logs")).Length > 0, "install logs retained after uninstall");

            // 删除个人设置卸载 + 旧缓存清理
            Install(root, localData, appData);
            Directory.CreateDirectory(Path.Combine(localData, "Cache", "WebView2"));
            Directory.CreateDirectory(Path.Combine(localData, "Temp", "junk"));
            Directory.CreateDirectory(Path.Combine(localData, "webview2-old"));
            Directory.CreateDirectory(Path.Combine(personal, "random"));
            File.WriteAllText(Path.Combine(personal, "random", "keep.txt"), "keep");
            Uninstall(root, localData, appData, true, out detail);
            Check(!File.Exists(dllPath) && !File.Exists(Path.Combine(personal, "config.json")) && !Directory.Exists(Path.Combine(personal, "logs")), "purge uninstall removes plugin + personal settings/logs");
            Check(!Directory.Exists(Path.Combine(localData, "Cache")) && !Directory.Exists(Path.Combine(localData, "Temp")), "purge removes cache/temp");
            Check(File.Exists(Path.Combine(personal, "backups", "keep-old", "keep.txt")) && File.Exists(Path.Combine(personal, "random", "keep.txt")), "purge preserves backups and unrelated files");
            Check(Directory.GetDirectories(Path.Combine(localData, "Backups")).Length >= int.Parse(keepBackupCount), "purge preserves version backups");

            // 插件文件已丢失时仍可清理残留入口
            Install(root, localData, appData);
            File.Delete(dllPath);
            Directory.Delete(helperDir, true);
            Uninstall(root, localData, appData, false, out detail);
            Check(Registry.CurrentUser.OpenSubKey(regOverride) == null && !File.Exists(Path.Combine(localData, "installed.json")), "uninstall cleans residual manifest/registry when plugin files missing");
            Check(File.Exists(Path.Combine(root, "other_plugin_win64.dll")), "residual cleanup keeps other plugins");

            // 拒绝卸载无关目录
            string badRoot = Path.Combine(lab, "无关 目录");
            Directory.CreateDirectory(badRoot);
            string badKeep = Path.Combine(badRoot, "keep.txt");
            File.WriteAllText(badKeep, "keep");
            bool rejected = false;
            try { Uninstall(badRoot, localData, appData, false, out detail); } catch (Exception) { rejected = true; }
            Check(rejected && File.Exists(badKeep), "uninstall refuses unrelated target");

            // 安全：非法路径与哈希校验
            {
                string stage = Path.Combine(lab, "stage-sec");
                Directory.CreateDirectory(stage);
                byte[] badZip;
                using (MemoryStream ms = new MemoryStream())
                {
                    using (ZipArchive za = new ZipArchive(ms, ZipArchiveMode.Create, true))
                    {
                        ZipArchiveEntry e = za.CreateEntry("../evil.txt");
                        using (Stream s = e.Open()) { byte[] b = Encoding.UTF8.GetBytes("evil"); s.Write(b, 0, b.Length); }
                    }
                    badZip = ms.ToArray();
                }
                bool rejectedPath = false;
                try
                {
                    object[] ea = new object[] { new MemoryStream(badZip), null, stage, new Dictionary<string, string>(), 0L };
                    MethodInfo exm = M(ops, "ExtractAndVerify", typeof(Stream), typeof(Stream), typeof(string), typeof(Dictionary<string, string>), typeof(long).MakeByRefType());
                    Invoke(exm, ea);
                }
                catch (Exception) { rejectedPath = true; }
                Check(rejectedPath && !File.Exists(Path.Combine(lab, "evil.txt")), "payload path traversal rejected");

                byte[] hashZip;
                using (MemoryStream ms = new MemoryStream())
                {
                    using (ZipArchive za = new ZipArchive(ms, ZipArchiveMode.Create, true))
                    {
                        ZipArchiveEntry e = za.CreateEntry("plugins/" + Dll);
                        using (Stream s = e.Open()) { byte[] b = Encoding.UTF8.GetBytes("not a dll"); s.Write(b, 0, b.Length); }
                    }
                    hashZip = ms.ToArray();
                }
                string badManifest = new string('0', 64) + "  " + Dll + "\n";
                bool rejectedHash = false;
                try
                {
                    object[] ea = new object[] { new MemoryStream(hashZip), new MemoryStream(Encoding.UTF8.GetBytes(badManifest)), Path.Combine(lab, "stage-hash"), new Dictionary<string, string>(), 0L };
                    Invoke(M(ops, "ExtractAndVerify", typeof(Stream), typeof(Stream), typeof(string), typeof(Dictionary<string, string>), typeof(long).MakeByRefType()), ea);
                }
                catch (Exception ex) { rejectedHash = ex.Message.Contains("校验失败") || ex.Message.Contains("SHA256"); }
                Check(rejectedHash, "payload SHA256 mismatch rejected");
            }

            // 更新：若存在 V1.1.5 发布包则实际验证，同时保留个人设置并生成旧版本备份
            {
                string oldZip = Path.Combine(Path.GetDirectoryName(Path.GetDirectoryName(managerExe)), "v1.1.5", "TS3-ScreenShare.ts3_plugin");
                if (File.Exists(oldZip))
                {
                    string app2 = Path.Combine(lab, "update user", "Roaming");
                    string local2 = Path.Combine(lab, "update user", "Local", "TS3ScreenShare");
                    string root2 = Path.Combine(app2, "TS3Client", "plugins");
                    Directory.CreateDirectory(root2);
                    using (ZipArchive za = ZipFile.OpenRead(oldZip))
                    {
                        foreach (ZipArchiveEntry e in za.Entries)
                        {
                            string n = e.FullName.Replace('\\', '/');
                            if (n.EndsWith("/")) continue;
                            if (!n.StartsWith("plugins/")) continue;
                            string rel = n.Substring("plugins/".Length);
                            string dst = Path.Combine(root2, rel.Replace('/', Path.DirectorySeparatorChar));
                            Directory.CreateDirectory(Path.GetDirectoryName(dst));
                            e.ExtractToFile(dst, true);
                        }
                    }
                    string personal2 = Path.Combine(app2, "TS3ScreenShare");
                    Directory.CreateDirectory(personal2);
                    File.WriteAllText(Path.Combine(personal2, "config.json"), "{\"quality\":\"custom\",\"custom\":{\"width\":1920,\"height\":1080,\"fps\":60,\"maxKbps\":6000}}");
                    PluginInspectMarker oldIns = Inspect(root2, local2, app2);
                    Check(oldIns.Installed && oldIns.State == "UpdateAvailable" && oldIns.InstalledVersion == "1.1.5", "installed V1.1.5 detected as UpdateAvailable");
                    Install(root2, local2, app2);
                    Check(File.ReadAllText(Path.Combine(root2, App, "version.txt")).Trim() == "1.2.2", "V1.1.5 updated to V1.2.2");
                    Check(File.ReadAllText(Path.Combine(personal2, "config.json")).Contains("1920") && File.ReadAllText(Path.Combine(personal2, "config.json")).Contains("6000"), "update preserves custom resolution/fps/bitrate settings");
                    Check(Directory.GetDirectories(Path.Combine(local2, "Backups"), "pre-1.1.5-*").Length >= 1, "update creates pre-1.1.5 backup");
                    Check(Inspect(root2, local2, app2).State == "Current", "updated state Current");
                    SetStatic("TestFailStep","uninstall-after-commit");
                    bool interrupted=false;
                    try { Uninstall(root2,local2,app2,false,out detail); } catch { interrupted=true; }
                    SetStatic("TestFailStep",null);
                    Invoke(M(ops,"RecoverPendingTransaction",typeof(string)),local2);
                    Check(interrupted && !File.Exists(Path.Combine(root2,Dll)) && !Directory.Exists(Path.Combine(root2,App)) && Invoke(M(ops,"ReadJournal",typeof(string)),local2)==null,"committed uninstall resumes cleanup");

                    // 更高版本：禁止静默降级
                    string app3 = Path.Combine(lab, "newer user", "Roaming");
                    string local3 = Path.Combine(lab, "newer user", "Local", "TS3ScreenShare");
                    string root3 = Path.Combine(app3, "TS3Client", "plugins");
                    Directory.CreateDirectory(root3);
                    using (ZipArchive za = ZipFile.OpenRead(oldZip))
                    {
                        foreach (ZipArchiveEntry e in za.Entries)
                        {
                            string n = e.FullName.Replace('\\', '/');
                            if (n.EndsWith("/") || !n.StartsWith("plugins/")) continue;
                            string dst = Path.Combine(root3, n.Substring("plugins/".Length).Replace('/', Path.DirectorySeparatorChar));
                            Directory.CreateDirectory(Path.GetDirectoryName(dst));
                            e.ExtractToFile(dst, true);
                        }
                    }
                    File.WriteAllText(Path.Combine(root3, App, "version.txt"), "9.9.9\n");
                    PluginInspectMarker newer = Inspect(root3, local3, app3);
                    Check(newer.State == "NewerInstalled", "installed newer version detected as NewerInstalled");
                    bool downgradeBlocked = false;
                    try { Install(root3, local3, app3); } catch (Exception ex) { downgradeBlocked = ex.Message.Contains("禁止降级"); }
                    Check(downgradeBlocked && File.ReadAllText(Path.Combine(root3, App, "version.txt")).Trim() == "9.9.9", "install refuses silent downgrade");
                }
                else Note("V1.1.5 release zip not present; update test skipped");
            }

            // WebView2 缺失/无法确认状态的检测（测试覆盖检测分支）
            {
                SetStatic("TestWebView2Override", "missing");
                PluginInspectMarker missing = Inspect(root, localData, appData);
                object insObj = Invoke(M(ops, "InspectPlugin", typeof(string), typeof(string), typeof(string)), root, appData, localData);
                Check(!(bool)Field(insObj, "WebView2Installed") && !(bool)Field(insObj, "WebView2Unknown"), "WebView2 missing state detected");
                SetStatic("TestWebView2Override", "unknown");
                insObj = Invoke(M(ops, "InspectPlugin", typeof(string), typeof(string), typeof(string)), root, appData, localData);
                Check(!(bool)Field(insObj, "WebView2Installed") && (bool)Field(insObj, "WebView2Unknown"), "WebView2 unknown state detected");
                SetStatic("TestWebView2Override", null);
            }

            // 错误中文说明与脱敏
            {
                MethodInfo fe = M(ops, "FriendlyError", typeof(int), typeof(string));
                Check(((string)Invoke(fe, 5, "")).Contains("访问被拒绝"), "FriendlyError 0x80070005 explanation");
                Check(((string)Invoke(fe, 32, "")).Contains("使用") && ((string)Invoke(fe, 33, "")).Contains("锁定"), "FriendlyError sharing/lock violation");
                Check(((string)Invoke(fe, 112, "")).Contains("磁盘空间不足") && ((string)Invoke(fe, 206, "")).Contains("过长"), "FriendlyError disk/path too long");
                Check(((string)Invoke(fe, 2, "")).Contains("找不到文件") && ((string)Invoke(fe, 3, "")).Contains("路径"), "FriendlyError not found");
                string red = (string)Invoke(M(ops, "RedactText", typeof(string)),
                    "C:\\Users\\alice\\AppData\\x password=abc 1.2.3.4 https://example.com token=xyz");
                Check(!red.Contains("alice") && !red.Contains("abc") && !red.Contains("1.2.3.4") && !red.Contains("example.com") && !red.Contains("xyz"), "diagnostic report redacts user/password/IP/URL/token");
                Check(red.Contains("[用户]") && red.Contains("[已隐藏]") && red.Contains("[IP]"), "redaction placeholders present");
            }

            // WebView2 运行时检测（仅报告信息，不因环境差异失败）
            {
                object[] wa = new object[] { "", false };
                bool wv = (bool)Invoke(M(ops, "DetectWebView2", typeof(string).MakeByRefType(), typeof(bool).MakeByRefType()), wa);
                Note("WebView2 installed=" + wv + " version=" + (wa[0] ?? "") + " unknown=" + wa[1]);
            }
        }
        finally
        {
            try { SetStatic("TestFailStep", null); } catch { }
            try
            {
                SetStatic("RegistrySubKeyOverride", regOverride);
                Invoke(M(ops, "RemoveUninstallEntry"));
            }
            catch { }
            try { SetStatic("RegistrySubKeyOverride", null); } catch { }
            try { SetStatic("MaintenanceSourceExeOverride", null); } catch { }
            ForceDeleteTree(lab);
        }
    }

    static int PluginOpsCode(Exception ex)
    {
        int c = ex.HResult & 0xFFFF;
        if (c == 0 && ex.InnerException != null) c = ex.InnerException.HResult & 0xFFFF;
        return c;
    }
}
