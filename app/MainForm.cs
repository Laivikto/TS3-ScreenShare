using System.Diagnostics;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace Ts3ScreenShare;

/// <summary>
/// 独立辅助程序主窗口：承载 WebView2 本地界面（WebRTC 运行在 WebView2 内），
/// 并通过 Named Pipe 与 TS3 插件 DLL 交换状态/控制消息。
/// </summary>
internal sealed class MainForm : Form
{
    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int val, int size);

    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr hWnd);

    private readonly LaunchOptions _opts;
    private readonly WebView2 _webView;
    private readonly HostConfig _config = new();
    private readonly Queue<string> _preReady = new();
    private readonly SemaphoreSlim _pipeWriteLock = new(1, 1);
    private readonly CancellationTokenSource _cts = new();
    private NamedPipeClientStream _pipe;
    private StreamWriter _pipeWriter;
    private System.Windows.Forms.Timer _shutdownTimer;
    private bool _coreReady;
    private bool _webReady;
    private bool _shownByCommand;
    private volatile bool _pipeConnected;
    private bool _closing;
    private bool _lastMinimizedSent = true;

    public MainForm(LaunchOptions opts)
    {
        _opts = opts;
        AutoScaleMode = AutoScaleMode.None; // 由下方按 DPI 计算物理像素尺寸，WebView2 内部自行缩放 CSS 像素
        Text = "TS3 ScreenShare";
        Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        ClientSize = new Size(1180, 800);
        MinimumSize = new Size(900, 600);
        StartPosition = FormStartPosition.CenterScreen;
        BackColor = Color.FromArgb(0x16, 0x1a, 0x22);
        Font = new Font("Microsoft YaHei UI", 9f);

        _webView = new WebView2
        {
            Dock = DockStyle.Fill,
            DefaultBackgroundColor = Color.FromArgb(0x16, 0x1a, 0x22)
        };
        Controls.Add(_webView);

        if (_opts.Background)
        {
            ShowInTaskbar = false;
            WindowState = FormWindowState.Minimized;
        }

        Load += OnLoadAsync;
        Shown += (_, _) =>
        {
            if (_opts.Background && !_shownByCommand) Hide();
        };
        FormClosing += OnFormClosing;
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        try
        {
            int dark = 1;
            DwmSetWindowAttribute(Handle, 20, ref dark, sizeof(int));
        }
        catch
        {
            // 忽略暗色标题栏设置失败
        }
    }

    private async void OnLoadAsync(object? sender, EventArgs e)
    {
        try
        {
            // 高 DPI（125%/150%/200%）：按物理像素设定窗口，使 CSS 视口约 1180x800，同时不超过工作区
            var wa = Screen.FromControl(this).WorkingArea;
            float scale = Math.Max(1f, DeviceDpi / 96f);
            int targetW = (int)Math.Round(1180 * scale);
            int targetH = (int)Math.Round(800 * scale);
            MinimumSize = new Size(
                Math.Min((int)Math.Round(900 * scale), Math.Max(640, wa.Width - 20)),
                Math.Min((int)Math.Round(600 * scale), Math.Max(480, wa.Height - 20)));
            int w = Math.Min(targetW, Math.Max(640, wa.Width - 20));
            int h = Math.Min(targetH, Math.Max(480, wa.Height - 20));
            StartPosition = FormStartPosition.Manual;
            Location = new Point(wa.Left + Math.Max(0, (wa.Width - w) / 2), wa.Top + Math.Max(0, (wa.Height - h) / 2));
            Size = new Size(w, h);
            string webRoot = Path.Combine(AppContext.BaseDirectory, "wwwroot");
            if (!Directory.Exists(webRoot)) Logger.Error("wwwroot 目录不存在: " + webRoot);
            // WebView2 缓存属于可再生成的缓存，放在 %LOCALAPPDATA%\TS3ScreenShare\Cache，避免污染个人设置目录
            string userData = Path.Combine(Logger.LocalDataDir, "Cache", "WebView2");
            Directory.CreateDirectory(userData);
            var env = await CoreWebView2Environment.CreateAsync(null, userData,
                new CoreWebView2EnvironmentOptions("--autoplay-policy=no-user-gesture-required"));
            await _webView.EnsureCoreWebView2Async(env);
            var core = _webView.CoreWebView2;
            core.Settings.AreDefaultContextMenusEnabled = false;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.AreDevToolsEnabled = false;
            core.NewWindowRequested += (_, args) => args.Handled = true;
            core.Settings.IsZoomControlEnabled = false;
            core.Settings.AreBrowserAcceleratorKeysEnabled = false;
            core.Settings.IsSwipeNavigationEnabled = false;
            core.SetVirtualHostNameToFolderMapping("ts3ss.local", webRoot, CoreWebView2HostResourceAccessKind.Allow);
            core.WebMessageReceived += OnWebMessageReceived;
            core.PermissionRequested += OnPermissionRequested;
            core.ScreenCaptureStarting += (_, args) =>
            {
                // 不拦截：由 WebView2/Edge 内置屏幕选择器让本机用户主动选择共享源（显示器/窗口/多显示器）
                Logger.Info("getDisplayMedia 请求，显示系统屏幕选择器");
            };
            core.NavigationCompleted += (_, args) =>
            {
                if (!args.IsSuccess) Logger.Error("页面加载失败: " + args.WebErrorStatus);
            };
            core.NavigationStarting += (_, args) =>
            {
                if (!IsLocalPage(args.Uri)) { args.Cancel = true; return; }
                _webReady = false;
            };
            _coreReady = true;
            _webView.Source = new Uri("https://ts3ss.local/index.html");
            // 页面脚本尚未注册监听器前不发送消息，统一在收到页面 ready 后按队列顺序补发
            Logger.Info("WebView2 初始化完成，运行时版本 " + CoreWebView2Environment.GetAvailableBrowserVersionString());
            StartPipeLoop();
        }
        catch (Exception ex)
        {
            Logger.Error("初始化 WebView2 失败: " + ex.Message);
            MessageBox.Show("无法初始化 WebView2 运行时：\n" + ex.Message + "\n\n请确认已安装 Microsoft Edge WebView2 Runtime。",
                "TS3 ScreenShare", MessageBoxButtons.OK, MessageBoxIcon.Error);
            Close();
        }
    }

    private RelayWindow? _relayWindow;
    private static string RelayFile => Path.Combine(Logger.AppDataDir, "relay-url.txt");
    private RelayEndpoint? _endpoint = LoadRelay();

    private static RelayEndpoint? LoadRelay()
    {
        try { return RelayEndpoint.Parse(File.ReadAllText(RelayFile)); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { return null; }
    }

    private void SendRelay(string error = "", bool saved = false) =>
        PostToJs(JsonSerializer.Serialize(new { type = "relay_config", url = _endpoint?.Url ?? "", error, saved }));

    private void SaveRelay(string raw)
    {
        if (_relayWindow is { IsDisposed: false }) { SendRelay("请先关闭转发窗口。"); return; }
        var endpoint = RelayEndpoint.Parse(raw);
        if (endpoint == null && !string.IsNullOrWhiteSpace(raw))
        {
            SendRelay("请填写 HTTPS 站点或 /ts-share/ 地址，不要填写邀请链接、密码或 TS3 语音端口。");
            return;
        }
        try
        {
            Directory.CreateDirectory(Logger.AppDataDir);
            if (endpoint == null) File.Delete(RelayFile);
            else
            {
                string tmp = RelayFile + "." + Guid.NewGuid().ToString("N");
                try { File.WriteAllText(tmp, endpoint.Url); File.Move(tmp, RelayFile, true); }
                finally { File.Delete(tmp); }
            }
            _endpoint = endpoint;
            SendRelay(saved: true);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            SendRelay("保存失败，请检查配置目录是否可写。");
        }
    }

    private FormWindowState? _playerPrevious;

    private void ShowRelayWindow(string? key)
    {
        if (_relayWindow is { IsDisposed: false })
        {
            if (_relayWindow.WindowState == FormWindowState.Minimized) _relayWindow.WindowState = FormWindowState.Normal;
            _relayWindow.Activate();
            return;
        }

        if (key != null && !System.Text.RegularExpressions.Regex.IsMatch(key, @"\A[A-Za-z0-9_-]{32}\z")) return;
        if (_endpoint == null) { SendRelay("请先配置转发地址。"); PostToJs("{\"type\":\"cast_closed\"}"); return; }
        _relayWindow = new RelayWindow(_endpoint, key);
        _relayWindow.AddressChanged += invite => PostToJs(JsonSerializer.Serialize(new { type = "cast_address", key = invite }));
        _relayWindow.FormClosed += (_, _) => {
            _relayWindow = null;
            if (!_closing) PostToJs("{\"type\":\"cast_closed\"}");
        };
        _relayWindow.Show();
    }

    private static bool IsLocalPage(string address) =>
        Uri.TryCreate(address, UriKind.Absolute, out var uri)
        && uri.Scheme == Uri.UriSchemeHttps && uri.IsDefaultPort
        && uri.Host == "ts3ss.local" && uri.AbsolutePath == "/index.html";

    private void OnPermissionRequested(object? sender, CoreWebView2PermissionRequestedEventArgs e)
    {
        Logger.Info($"权限请求 kind={e.PermissionKind}");
        if (e.PermissionKind == CoreWebView2PermissionKind.Autoplay)
        {
            e.State = CoreWebView2PermissionState.Allow;
            e.Handled = true;
        }
        else if (e.PermissionKind == CoreWebView2PermissionKind.Notifications)
        {
            e.State = CoreWebView2PermissionState.Deny;
            e.Handled = true;
        }
        // 其它权限（摄像头/麦克风/位置等）本程序不需要，交由默认处理（默认拒绝）
    }

    // ---------------- 与页面通信 ----------------

    private void PostToJs(string json)
    {
        if (IsDisposed || _closing) return;
        if (InvokeRequired)
        {
            try
            {
                BeginInvoke(new Action(() => PostToJs(json)));
            }
            catch
            {
                // 窗口正在销毁
            }
            return;
        }
        if (!_coreReady || _webView.CoreWebView2 == null || !_webReady)
        {
            if (_preReady.Count > 512) _preReady.Dequeue();
            _preReady.Enqueue(json);
            return;
        }
        try
        {
            _webView.CoreWebView2.PostWebMessageAsJson(json);
        }
        catch
        {
            // 忽略发送失败
        }
    }

    private void SendConfig()
    {
        PostToJs("{\"type\":\"config\",\"config\":" + _config.ToJson() + "}");
    }

    private void SendAppInfo()
    {
        var info = new JsonObject
        {
            ["version"] = HostConfig.Version,
            ["pipeConnected"] = _pipeConnected,
            ["ts3Pid"] = _opts.Ts3Pid,
            ["appDataDir"] = Logger.AppDataDir,
            ["localDataDir"] = Logger.LocalDataDir,
            ["logDir"] = Logger.LogDir,
            ["webView2Version"] = SafeWebView2Version(),
            ["dotnetVersion"] = Environment.Version.ToString(),
            ["topMost"] = TopMost,
            ["background"] = _opts.Background
        };
        PostToJs("{\"type\":\"app_info\",\"info\":" + info.ToJsonString(HostConfig.JsonOpts) + "}");
    }

    private static string SafeWebView2Version()
    {
        try
        {
            return CoreWebView2Environment.GetAvailableBrowserVersionString() ?? "";
        }
        catch
        {
            return "unavailable";
        }
    }

    private void OnWebMessageReceived(object? sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        if (!IsLocalPage(e.Source)) return;
        string raw;
        try
        {
            raw = e.TryGetWebMessageAsString();
        }
        catch
        {
            return;
        }
        if (string.IsNullOrEmpty(raw) || raw.Length > 262144) return;

        JsonObject msg;
        try
        {
            msg = JsonNode.Parse(raw) as JsonObject;
        }
        catch
        {
            return;
        }
        if (msg == null) return;
        string type = msg["type"]?.GetValue<string>() ?? "";

        switch (type)
        {
            case "ready":
            {
                _webReady = true;
                var core = _webView.CoreWebView2;
                if (core != null)
                {
                    while (_preReady.Count > 0) core.PostWebMessageAsJson(_preReady.Dequeue());
                    SendRelay();
                    SendConfig();
                    string notice = _config.ConsumeNotice();
                    if (notice.Length > 0)
                    {
                        PostToJs("{\"type\":\"notice\",\"code\":\"" + notice + "\"}");
                    }
                    SendAppInfo();
                    core.PostWebMessageAsJson("{\"type\":\"pipe_status\",\"connected\":" + (_pipeConnected ? "true" : "false") + "}");
                    bool min0 = WindowState == FormWindowState.Minimized;
                    _lastMinimizedSent = min0;
                    PostToJs("{\"type\":\"window_state\",\"minimized\":" + (min0 ? "true" : "false") + "}");
                }
                break;
            }

            case "config_get":
                SendConfig();
                break;

            case "config_set":
            {
                if (msg["config"] is JsonObject cfg)
                {
                    string merged = _config.MergeFromJson(cfg.ToJsonString(HostConfig.JsonOpts));
                    PostToJs("{\"type\":\"config\",\"config\":" + merged + "}");
                }
                break;
            }

            case "app_info":
                SendAppInfo();
                break;

            case "log":
            {
                string level = msg["level"]?.GetValue<string>() ?? "info";
                string text = msg["msg"]?.GetValue<string>() ?? "";
                if (text.Length > 2000) text = text.Substring(0, 2000);
                if (level == "error") Logger.Error("page: " + text);
                else Logger.Info("page: " + text);
                break;
            }

            case "pipe":
            {
                if (msg["message"] is JsonNode inner) _ = WritePipeAsync(inner.ToJsonString(HostConfig.JsonOpts));
                break;
            }

            case "window":
            {
                string action = msg["action"]?.GetValue<string>() ?? "";
                if (action == "minimize") WindowState = FormWindowState.Minimized;
                else if (action == "close") { Logger.Info("页面请求关闭窗口"); Close(); }
                else if (action == "show") ShowFromBackground();
                else if (action == "maximize_player") {
                    _playerPrevious ??= WindowState;
                    WindowState = FormWindowState.Maximized;
                }
                else if (action == "restore_player" && _playerPrevious.HasValue) {
                    WindowState = _playerPrevious.Value;
                    _playerPrevious = null;
                }
                else if (action == "topmost")
                {
                    bool value = msg["value"]?.GetValue<bool>() ?? false;
                    TopMost = value;
                    SendAppInfo();
                }
                break;
            }

            case "exit_now":
                Logger.Info("页面请求退出");
                Close();
                break;

            case "save_relay":
                if (msg["url"] is JsonValue relayValue && relayValue.TryGetValue<string>(out var relayText)) SaveRelay(relayText);
                break;
            case "open_relay":
                ShowRelayWindow(msg["key"]?.GetValue<string>());
                break;
            case "close_relay":
                _relayWindow?.Close();
                break;

            case "open_logs":
                try
                {
                    Process.Start(new ProcessStartInfo("explorer.exe", "\"" + Logger.LogDir + "\"") { UseShellExecute = true });
                }
                catch (Exception ex)
                {
                    Logger.Error("打开日志目录失败: " + ex.Message);
                }
                break;

        }
    }

    // ---------------- Named Pipe 客户端 ----------------

    private static string ShortPipeName(string full)
    {
        const string prefix = @"\\.\pipe\";
        if (full.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) return full.Substring(prefix.Length);
        return full;
    }

    private async void StartPipeLoop()
    {
        if (string.IsNullOrEmpty(_opts.PipeName))
        {
            Logger.Error("未指定 --pipe 参数，无法连接 TS3 插件");
            PostToJs("{\"type\":\"pipe_status\",\"connected\":false}");
            return;
        }
        string name = ShortPipeName(_opts.PipeName);
        var ct = _cts.Token;
        while (!ct.IsCancellationRequested)
        {
            try
            {
                using var pipe = new NamedPipeClientStream(".", name, PipeDirection.InOut,
                    PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly);
                await pipe.ConnectAsync(800, ct);
                var writer = new StreamWriter(pipe, new UTF8Encoding(false)) { AutoFlush = true, NewLine = "\n" };
                _pipe = pipe;
                _pipeWriter = writer;
                _pipeConnected = true;
                Logger.Info("已连接 TS3 插件管道 " + name);
                await WritePipeAsync("{\"type\":\"hello\",\"version\":\"" + HostConfig.Version + "\"}");
                await WritePipeAsync("{\"type\":\"get_state\"}");
                PostToJs("{\"type\":\"pipe_status\",\"connected\":true}");

                using var reader = new StreamReader(pipe, Encoding.UTF8);
                while (!ct.IsCancellationRequested)
                {
                    string line = await reader.ReadLineAsync(ct);
                    if (line == null) break;
                    HandlePipeLine(line);
                }
            }
            catch (OperationCanceledException)
            {
                break;
            }
            catch (TimeoutException)
            {
                // 插件管道尚未就绪，继续重试
            }
            catch (Exception ex)
            {
                if (!_closing) Logger.Info("管道连接中断: " + ex.Message);
            }
            _pipeConnected = false;
            _pipe = null;
            _pipeWriter = null;
            PostToJs("{\"type\":\"pipe_status\",\"connected\":false}");
            try
            {
                await Task.Delay(700, ct);
            }
            catch (OperationCanceledException)
            {
                break;
            }
        }
    }

    private async Task WritePipeAsync(string json)
    {
        var writer = _pipeWriter;
        if (writer == null) return;
        await _pipeWriteLock.WaitAsync();
        try
        {
            await writer.WriteLineAsync(json);
            await writer.FlushAsync();
        }
        catch (Exception ex)
        {
            Logger.Info("发送到插件失败: " + ex.Message);
        }
        finally
        {
            _pipeWriteLock.Release();
        }
    }

    protected override void OnResize(EventArgs e)
    {
        base.OnResize(e);
        if (!_coreReady || _webView.CoreWebView2 == null) return;
        bool minimized = WindowState == FormWindowState.Minimized;
        if (minimized == _lastMinimizedSent) return;
        _lastMinimizedSent = minimized;
        PostToJs("{\"type\":\"window_state\",\"minimized\":" + (minimized ? "true" : "false") + "}");
    }

    /// <summary>从插件菜单“修复安装/卸载插件”启动本地安装管理器；管理器会等待 TS3 退出后继续。</summary>
    private void LaunchManager(string action)
    {
        try
        {
            string mgr = Path.Combine(Logger.LocalDataDir, "Maintenance", "TS3-ScreenShare.exe");
            if (!File.Exists(mgr))
            {
                string legacy = Path.Combine(Logger.LocalDataDir, "TS3-ScreenShare-安装管理器.exe");
                if (File.Exists(legacy)) mgr = legacy;
            }
            if (!File.Exists(mgr))
            {
                MessageBox.Show(
                    "未找到本地安装维护程序。\n\n请运行一次 TS3-ScreenShare.exe（安装管理器）完成安装/更新，之后即可在插件菜单中修复或卸载。\n\n当前插件目录：" +
                    (Path.GetDirectoryName(AppContext.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar)) ?? ""),
                    "TS3 ScreenShare", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            string pluginRoot = Path.GetDirectoryName(AppContext.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar)) ?? "";
            string args = "--action \"" + action + "\" --target \"" + pluginRoot + "\" --appdata \"" + Logger.AppDataDir +
                          "\" --localappdata \"" + Logger.LocalDataDir + "\"";
            Process.Start(new ProcessStartInfo(mgr, args) { UseShellExecute = true });
            Logger.Info("已启动安装管理器 action=" + action);
        }
        catch (Exception ex)
        {
            Logger.Error("启动安装管理器失败: " + ex.Message);
            MessageBox.Show("无法启动安装管理器：" + ex.Message, "TS3 ScreenShare", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }
    }

    private void HandlePipeLine(string line)
    {
        if (line.Length > 262144) return;
        string type = "";
        string commandAction = "";
        try
        {
            var node = JsonNode.Parse(line) as JsonObject;
            if (node == null) return;
            type = node["type"]?.GetValue<string>() ?? "";
            if (type == "command") commandAction = node["action"]?.GetValue<string>() ?? "";
        }
        catch
        {
            return;
        }
        if (type == "command" && (commandAction == "repair_install" || commandAction == "uninstall_plugin"))
        {
            LaunchManager(commandAction == "repair_install" ? "repair" : "uninstall");
            return;
        }
        if (type != "ts3_state") Logger.Info("插件: " + type);
        PostToJs("{\"type\":\"plugin\",\"message\":" + line + "}");

        if (type == "command" || type == "incoming_watch")
        {
            ShowFromBackground();
        }
        else if (type == "shutdown")
        {
            // 给页面留出停止采集/关闭连接的时间；超时后强制退出
            if (_shutdownTimer == null)
            {
                _shutdownTimer = new System.Windows.Forms.Timer { Interval = 1500 };
                _shutdownTimer.Tick += (_, _) =>
                {
                    _shutdownTimer?.Stop();
                    Close();
                };
                _shutdownTimer.Start();
            }
        }
    }

    private void ShowFromBackground()
    {
        if (IsDisposed || _closing) return;
        if (InvokeRequired)
        {
            try
            {
                BeginInvoke(new Action(ShowFromBackground));
            }
            catch
            {
            }
            return;
        }
        _shownByCommand = true;
        ShowInTaskbar = true;
        if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
        if (!Visible) Show();
        WindowState = FormWindowState.Normal;
        Activate();
        try
        {
            SetForegroundWindow(Handle);
        }
        catch
        {
        }
    }

    private void OnFormClosing(object? sender, FormClosingEventArgs e)
    {
        if (_closing) return;
        Logger.Info($"窗口关闭 reason={e.CloseReason}");
        _closing = true;
        _relayWindow?.Close();
        try
        {
            if (_pipeWriter != null)
            {
                _pipeWriter.WriteLine("{\"type\":\"closing\"}");
                _pipeWriter.Flush();
            }
        }
        catch
        {
        }
        try
        {
            _cts.Cancel();
        }
        catch
        {
        }
        try
        {
            _pipe?.Dispose();
        }
        catch
        {
        }
        _shutdownTimer?.Stop();
        Logger.Info("辅助程序退出");
    }
}
