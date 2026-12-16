using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace Ts3ScreenShare;

internal sealed class RelayWindow : Form
{
    private const string RelayUrl = "https://laivikto.online/ts-share/";
    private readonly WebView2 _browser = new() { Dock = DockStyle.Fill };
    private readonly TextBox _address = new() { ReadOnly = true, Dock = DockStyle.Fill };
    private readonly Button _copy = new() { Text = "复制观看地址", AutoSize = true, Enabled = false };

    private readonly string? _key;
    internal event Action<string>? AddressChanged;

    public RelayWindow(string? key)
    {
        _key = key;
        Text = key == null ? "TS3 ScreenShare · 服务器转发" : "TS3 ScreenShare · 观看投屏";
        Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        MaximizeBox = true;
        FormBorderStyle = FormBorderStyle.Sizable;
        if (key != null) WindowState = FormWindowState.Maximized;
        Width = 1040;
        Height = 780;
        StartPosition = FormStartPosition.CenterParent;
        var addressBar = new TableLayoutPanel { Dock = DockStyle.Bottom, Height = 44, ColumnCount = 3, Padding = new(8) };
        addressBar.ColumnStyles.Add(new(SizeType.Percent, 100));
        addressBar.ColumnStyles.Add(new(SizeType.AutoSize));
        addressBar.ColumnStyles.Add(new(SizeType.AutoSize));
        var relayHome = new Button { Text = "返回转发页", AutoSize = true };
        relayHome.Click += (_, _) => { if (_browser.CoreWebView2 != null) _browser.Source = new Uri(RelayUrl); };
        addressBar.Controls.Add(_address);
        addressBar.Controls.Add(_copy);
        addressBar.Controls.Add(relayHome);
        Controls.Add(_browser);
        Controls.Add(addressBar);
        addressBar.Visible = key == null;
        _copy.Click += (_, _) =>
        {
            if (_address.TextLength == 0) return;
            try { Clipboard.SetText(_address.Text); }
            catch (System.Runtime.InteropServices.ExternalException) { _address.SelectAll(); }
        };
        Load += InitializeAsync;
    }

    private static bool IsPortal(string raw) =>
        Uri.TryCreate(raw, UriKind.Absolute, out var u) &&
        u.Scheme == "https" && u.Host == "laivikto.online" && u.IsDefaultPort && u.UserInfo.Length == 0;

    private async void InitializeAsync(object? sender, EventArgs e)
    {
        try
        {
            var profile = Path.Combine(Logger.LocalDataDir, "Cache", "RelayWebView");
            var env = await CoreWebView2Environment.CreateAsync(userDataFolder: profile);
            if (IsDisposed) return;
            await _browser.EnsureCoreWebView2Async(env);
            if (IsDisposed) return;
            var core = _browser.CoreWebView2;
            core.NewWindowRequested += (_, args) => args.Handled = true;
            core.NavigationStarting += (_, args) => {
                if (!IsPortal(args.Uri)) { args.Cancel = true; return; }
                if (_key != null && new Uri(args.Uri).AbsolutePath != "/ts-share/") { args.Cancel = true; return; }
                if (_address.TextLength > 0) {
                    _address.Clear();
                    _copy.Enabled = false;
                    AddressChanged?.Invoke("");
                }
            };
            core.WebMessageReceived += (_, args) => ReceiveAddress(args);
            _browser.Source = new Uri(_key == null ? RelayUrl : RelayUrl + "#watch=" + _key);
        }
        catch (Exception ex)
        {
            if (!IsDisposed) MessageBox.Show(this, ex.Message, Text, MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }

    private void ReceiveAddress(CoreWebView2WebMessageReceivedEventArgs args)
    {
        if (_key != null || !IsPortal(args.Source) || new Uri(args.Source).AbsolutePath != "/ts-share/") return;
        if (args.WebMessageAsJson.Length > 250) return;
        string? address;
        try { address = JsonSerializer.Deserialize<string>(args.WebMessageAsJson); }
        catch (JsonException) { return; }
        if (address is null || address.Length != 0 &&
            !Regex.IsMatch(address, @"\Ahttps://laivikto\.online/ts-share/#watch=[A-Za-z0-9_-]{32}\z")) return;
        _address.Text = address;
        _copy.Enabled = address.Length > 0;
        AddressChanged?.Invoke(address.Length == 0 ? "" : address[^32..]);
    }
}
