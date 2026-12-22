using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace Ts3ScreenShare;

internal sealed class RelayWindow : Form
{
    private readonly RelayEndpoint _endpoint;
    private string RelayUrl => _endpoint.Url;
    private readonly WebView2 _browser = new() { Dock = DockStyle.Fill };
    private readonly TextBox _address = new() { ReadOnly = true, Dock = DockStyle.Fill };
    private readonly Button _copy = new() { Text = "复制观看地址", AutoSize = true, Enabled = false };

    private readonly string? _key;
    internal event Action<string>? AddressChanged;

    public RelayWindow(RelayEndpoint endpoint, string? key)
    {
        _endpoint = endpoint;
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

    private async void InitializeAsync(object? sender, EventArgs e)
    {
        try
        {
            var profile = Path.Combine(Logger.LocalDataDir, "Cache", "RelayProfiles", Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(RelayUrl))));
            var env = await CoreWebView2Environment.CreateAsync(userDataFolder: profile);
            if (IsDisposed) return;
            await _browser.EnsureCoreWebView2Async(env);
            if (IsDisposed) return;
            var core = _browser.CoreWebView2;
            core.PermissionRequested += (_, args) =>
            {
                if (args.PermissionKind is CoreWebView2PermissionKind.Camera or CoreWebView2PermissionKind.Microphone or CoreWebView2PermissionKind.ClipboardRead)
                    args.State = CoreWebView2PermissionState.Deny;
            };
            core.NewWindowRequested += (_, args) => args.Handled = true;
            core.NavigationStarting += (_, args) => {
                if (!_endpoint.SameOrigin(args.Uri)) { args.Cancel = true; return; }
                if (_key != null && args.Uri != RelayUrl + "#watch=" + _key) { args.Cancel = true; return; }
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
        if (_key != null || !_endpoint.SameOrigin(args.Source) || new Uri(args.Source).AbsolutePath != "/ts-share/") return;
        if (args.WebMessageAsJson.Length > 320) return;
        string? address;
        try { address = JsonSerializer.Deserialize<string>(args.WebMessageAsJson); }
        catch (JsonException) { return; }
        if (address is null || address.Length != 0 &&
            !_endpoint.IsInvite(address)) return;
        _address.Text = address;
        _copy.Enabled = address.Length > 0;
        AddressChanged?.Invoke(address.Length == 0 ? "" : address[^32..]);
    }
}
