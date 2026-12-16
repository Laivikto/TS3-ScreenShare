using System.Text;

namespace Ts3ScreenShare;

/// <summary>辅助程序本地日志（当前用户应用数据目录，不记录 SDP/token 等敏感数据）</summary>
internal static class Logger
{
    private static readonly object Lock = new();
    private static string _logPath = "";
    private static int _ts3Pid;

    public static string AppDataDir
    {
        get
        {
            // 开发/测试覆盖：TS3SS_DATA_DIR 指定数据目录（生产环境默认 %APPDATA%\TS3ScreenShare）
            string overrideDir = Environment.GetEnvironmentVariable("TS3SS_DATA_DIR");
            string dir = !string.IsNullOrWhiteSpace(overrideDir)
                ? overrideDir
                : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "TS3ScreenShare");
            Directory.CreateDirectory(dir);
            return dir;
        }
    }

    /// <summary>缓存与临时文件目录：%LOCALAPPDATA%\TS3ScreenShare（可由 TS3SS_LOCAL_DATA_DIR 覆盖）。</summary>
    public static string LocalDataDir
    {
        get
        {
            string overrideDir = Environment.GetEnvironmentVariable("TS3SS_LOCAL_DATA_DIR");
            string baseDir = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string dir;
            if (!string.IsNullOrWhiteSpace(overrideDir)) dir = overrideDir;
            else if (!string.IsNullOrWhiteSpace(baseDir)) dir = Path.Combine(baseDir, "TS3ScreenShare");
            else dir = Path.Combine(AppDataDir, "cache");
            try
            {
                Directory.CreateDirectory(dir);
                return dir;
            }
            catch
            {
                string fallback = Path.Combine(AppDataDir, "cache");
                Directory.CreateDirectory(fallback);
                return fallback;
            }
        }
    }

    public static string LogDir
    {
        get
        {
            string dir = Path.Combine(AppDataDir, "logs");
            Directory.CreateDirectory(dir);
            return dir;
        }
    }

    public static void Init(int ts3Pid)
    {
        _ts3Pid = ts3Pid;
        _logPath = Path.Combine(LogDir, "helper.log");
        try
        {
            if (File.Exists(_logPath) && new FileInfo(_logPath).Length > 2 * 1024 * 1024)
            {
                string bak = _logPath + ".1";
                if (File.Exists(bak)) File.Delete(bak);
                File.Move(_logPath, bak);
            }
        }
        catch
        {
            // 日志轮转失败不影响主流程
        }
    }

    public static void Info(string message) => Write("INFO", message);
    public static void Error(string message) => Write("ERROR", message);

    private static void Write(string level, string message)
    {
        if (string.IsNullOrEmpty(_logPath)) _logPath = Path.Combine(LogDir, "helper.log");
        try
        {
            string line = $"[{DateTime.Now:yyyy-MM-dd HH:mm:ss.fff}][{level}][ts3pid={_ts3Pid}] {message}{Environment.NewLine}";
            lock (Lock) File.AppendAllText(_logPath, line, new UTF8Encoding(false));
        }
        catch
        {
            // 忽略日志写入异常
        }
    }
}
