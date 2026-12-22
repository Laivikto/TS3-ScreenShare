// TS3-ScreenShare V1.2.2 安装维护界面（WinForms .NET Framework 4，简洁深色，100%~200% DPI 手动缩放布局，不使用 WebView2）
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Text;
using System.Windows.Forms;

namespace Ts3ScreenShareInstaller
{
    internal enum UiPhase
    {
        Idle, Detecting, Checking, WaitingForTS3Exit, Extracting, Verifying, BackingUp,
        Installing, Registering, Validating, Completed, Failed, RollingBack
    }

    internal sealed class InstallerForm : Form
    {
        private const string AppTitle = "TS3 ScreenShare";
        private static readonly Color ColBg = Color.FromArgb(0x16, 0x1a, 0x22);
        private static readonly Color ColCard = Color.FromArgb(0x1c, 0x22, 0x30);
        private static readonly Color ColInput = Color.FromArgb(0x13, 0x18, 0x21);
        private static readonly Color ColBorder = Color.FromArgb(0x2a, 0x33, 0x45);
        private static readonly Color ColText = Color.FromArgb(0xe6, 0xed, 0xf5);
        private static readonly Color ColMuted = Color.FromArgb(0x94, 0xa3, 0xb8);
        private static readonly Color ColAccent = Color.FromArgb(0x2f, 0x6f, 0xed);
        private static readonly Color ColDanger = Color.FromArgb(0xef, 0x44, 0x44);
        private static readonly Color ColSuccess = Color.FromArgb(0x22, 0xc5, 0x5e);
        private static readonly Color ColWarn = Color.FromArgb(0xea, 0xb3, 0x08);

        private readonly string _appDataDir;
        private readonly string _localDataDir;
        private readonly float _scale;
        private string _target;
        private PluginInspect _inspect;
        private PackageState _state = PackageState.NotInstalled;
        private bool _busy;
        private bool _waitPrompt;
        private bool _waitActive;
        private bool _advancedOpen;
        private bool _pendingRecovery;
        private bool _helperCloseAttempted;
        private bool _closingForSelfClean;
        private string _pendingAction;
        private string _lastAction;
        private string _lastMessage = "";
        private string _uninstallDetail = "";
        private UiPhase _phase = UiPhase.Idle;

        private System.Windows.Forms.Timer _waitTimer;

        private Label lblBrand;
        private Label lblHero;
        private Label lblSub;
        private Label lblVersion;
        private Panel cardStatus;
        private Label lblTs3Key, lblTs3Val;
        private Label lblPluginKey, lblPluginVal;
        private Label lblEnvKey, lblEnvVal;
        private Button btnPrimary;
        private Button btnRepair;
        private Button btnUninstall;
        private Button btnWebView2;
        private Button btnRecover;
        private RadioButton rbKeep;
        private RadioButton rbPurge;
        private Label lblStatus;
        private Button btnWait;
        private Button btnRecheck;
        private Button btnCancelWait;
        private Button btnAdvanced;
        private Button btnLogs;
        private Panel advancedPanel;
        private TextBox txtAdvanced;
        private Button btnOpenDir;
        private Button btnBrowse;
        private Button btnAutoDetect;
        private Button btnRescan;
        private Button btnRecoverAdv;
        private Button btnCopyReport;
        private Button btnOpenLogs;
        private Button btnCloseAdv;

        public InstallerForm()
        {
            _appDataDir = Program.ResolveAppDataDir();
            _localDataDir = Program.ResolveLocalDataDir();
            float dpi = 1f;
            try { using (Graphics g = Graphics.FromHwnd(IntPtr.Zero)) dpi = g.DpiX / 96f; } catch { dpi = 1f; }
            string envScale = Environment.GetEnvironmentVariable("TS3SS_TEST_DPI_SCALE");
            if (!string.IsNullOrEmpty(envScale)) { float s; if (float.TryParse(envScale, System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out s) && s >= 0.8f && s <= 2.5f) dpi = s; }
            Rectangle wa = Screen.PrimaryScreen.WorkingArea;
            float fit = Math.Min((wa.Width - 20f) / 800f, (wa.Height - 60f) / 640f);
            _scale = Math.Max(0.8f, Math.Min(dpi, fit));
            AutoScaleMode = AutoScaleMode.None;
            Text = AppTitle;
            FormBorderStyle = FormBorderStyle.FixedSingle;
            MaximizeBox = false;
            MinimizeBox = true;
            StartPosition = FormStartPosition.CenterScreen;
            ClientSize = new Size(Px(800), Px(638));
            BackColor = ColBg;
            ForeColor = ColText;
            Font = new Font("Microsoft YaHei UI", 9F);
            try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }

            try { InstallLog.Start(_localDataDir, "maintenance"); } catch { }

            lblBrand = MakeLabel("●  TS3 ScreenShare", 32, 14, 320, 24, new Font("Microsoft YaHei UI", 10F, FontStyle.Bold), ColAccent);
            Controls.Add(lblBrand);
            lblHero = MakeLabel("TeamSpeak 屏幕共享", 0, 44, 800, 38, new Font("Microsoft YaHei UI", 20F, FontStyle.Bold), ColText, ContentAlignment.MiddleCenter);
            Controls.Add(lblHero);
            lblSub = MakeLabel("轻量 · 简单 · 即装即用", 0, 84, 800, 24, new Font("Microsoft YaHei UI", 9.5F), ColMuted, ContentAlignment.MiddleCenter);
            Controls.Add(lblSub);

            cardStatus = new Panel();
            cardStatus.Location = new Point(Px(48), Px(116));
            cardStatus.Size = new Size(Px(704), Px(142));
            cardStatus.BackColor = ColCard;
            cardStatus.BorderStyle = BorderStyle.FixedSingle;
            Controls.Add(cardStatus);
            lblTs3Key = AddStatusRow(cardStatus, "TeamSpeak 3", 0);
            lblPluginKey = AddStatusRow(cardStatus, "屏幕共享插件", 1);
            lblEnvKey = AddStatusRow(cardStatus, "安装环境", 2);

            btnWebView2 = MakeLinkButton("获取 WebView2 Runtime（官方页面）", 220, 262, 360, 26, ColAccent);
            btnWebView2.Click += delegate { OpenWebView2Page(); };
            Controls.Add(btnWebView2);

            btnRecover = MakeLinkButton("恢复未完成操作", 310, 262, 180, 26, ColWarn);
            btnRecover.Click += delegate { RecoverTransaction(); };
            Controls.Add(btnRecover);

            btnPrimary = MakeButton("一键安装", 230, 296, true, 340);
            btnPrimary.Location = new Point(Px(230), Px(296));
            btnPrimary.Size = new Size(Px(340), Px(48));
            btnPrimary.Font = new Font("Microsoft YaHei UI", 12F, FontStyle.Bold);
            btnPrimary.Click += delegate { OnPrimaryClick(); };
            Controls.Add(btnPrimary);

            btnRepair = MakeButton("修复安装", 202, 354, false, 180);
            btnRepair.Location = new Point(Px(210), Px(354));
            btnRepair.Size = new Size(Px(174), Px(34));
            btnRepair.Click += delegate { ExecuteAction("repair"); };
            Controls.Add(btnRepair);
            btnUninstall = MakeButton("卸载插件", 416, 354, false, 180);
            btnUninstall.Location = new Point(Px(416), Px(354));
            btnUninstall.Size = new Size(Px(174), Px(34));
            btnUninstall.ForeColor = Color.FromArgb(0xfe, 0xca, 0xca);
            btnUninstall.Click += delegate { OnUninstallClick(); };
            Controls.Add(btnUninstall);

            rbKeep = new RadioButton();
            rbKeep.Text = "仅卸载插件，保留个人设置（默认）";
            rbKeep.AutoSize = true;
            rbKeep.ForeColor = ColMuted;
            rbKeep.BackColor = ColBg;
            rbKeep.Location = new Point(Px(150), Px(396));
            rbKeep.Checked = !Program.DeleteSettingsOnUninstall;
            Controls.Add(rbKeep);
            rbPurge = new RadioButton();
            rbPurge.Text = "卸载插件并删除个人设置与日志（保留已有备份）";
            rbPurge.AutoSize = true;
            rbPurge.ForeColor = ColMuted;
            rbPurge.BackColor = ColBg;
            rbPurge.Location = new Point(Px(150), Px(418));
            rbPurge.Checked = Program.DeleteSettingsOnUninstall;
            Controls.Add(rbPurge);

            lblStatus = MakeLabel("正在检测…", 60, 448, 680, 38, new Font("Microsoft YaHei UI", 9.5F), ColMuted, ContentAlignment.MiddleCenter);
            Controls.Add(lblStatus);

            btnWait = MakeButton("等待自动安装", 170, 494, true, 170);
            btnWait.Location = new Point(Px(165), Px(494));
            btnWait.Size = new Size(Px(170), Px(36));
            btnWait.Click += delegate { StartWaiting(); };
            Controls.Add(btnWait);
            btnRecheck = MakeButton("重新检测", 345, 494, false, 130);
            btnRecheck.Location = new Point(Px(345), Px(494));
            btnRecheck.Size = new Size(Px(130), Px(36));
            btnRecheck.Click += delegate { Recheck(); };
            Controls.Add(btnRecheck);
            btnCancelWait = MakeButton("取消", 485, 494, false, 110);
            btnCancelWait.Location = new Point(Px(485), Px(494));
            btnCancelWait.Size = new Size(Px(120), Px(36));
            btnCancelWait.Click += delegate { CancelWait(); };
            Controls.Add(btnCancelWait);

            btnAdvanced = MakeLinkButton("高级选项 ▾", 48, 590, 170, 30, ColMuted);
            btnAdvanced.Click += delegate { ToggleAdvanced(); };
            Controls.Add(btnAdvanced);
            btnLogs = MakeLinkButton("查看日志", 612, 590, 140, 30, ColMuted);
            btnLogs.Click += delegate { ShowLogViewer(); };
            Controls.Add(btnLogs);
            lblVersion = MakeLabel("V" + PluginOps.PackageVersion + " · 普通用户权限（asInvoker）", 250, 596, 300, 20, new Font("Microsoft YaHei UI", 8F), ColMuted, ContentAlignment.MiddleCenter);
            Controls.Add(lblVersion);

            advancedPanel = new Panel();
            advancedPanel.Location = new Point(Px(48), Px(44));
            advancedPanel.Size = new Size(Px(704), Px(512));
            advancedPanel.BackColor = ColCard;
            advancedPanel.BorderStyle = BorderStyle.FixedSingle;
            advancedPanel.Visible = false;
            Controls.Add(advancedPanel);
            txtAdvanced = new TextBox();
            txtAdvanced.Multiline = true;
            txtAdvanced.ReadOnly = true;
            txtAdvanced.ScrollBars = ScrollBars.Vertical;
            txtAdvanced.WordWrap = true;
            txtAdvanced.BorderStyle = BorderStyle.None;
            txtAdvanced.BackColor = ColInput;
            txtAdvanced.ForeColor = ColText;
            txtAdvanced.Font = new Font("Microsoft YaHei UI", 8.5F);
            txtAdvanced.Location = new Point(Px(10), Px(10));
            txtAdvanced.Size = new Size(Px(684), Px(388));
            advancedPanel.Controls.Add(txtAdvanced);
            btnOpenDir = MakeSmallButton("打开插件目录", 10, 406, 128, 32);
            btnOpenDir.Click += delegate { OpenPluginDir(); };
            advancedPanel.Controls.Add(btnOpenDir);
            btnBrowse = MakeSmallButton("更改目录…", 146, 406, 112, 32);
            btnBrowse.Click += delegate { BrowseTarget(); };
            advancedPanel.Controls.Add(btnBrowse);
            btnAutoDetect = MakeSmallButton("自动检测", 266, 406, 112, 32);
            btnAutoDetect.Click += delegate { AutoDetectTarget(); };
            advancedPanel.Controls.Add(btnAutoDetect);
            btnRescan = MakeSmallButton("重新检测", 386, 406, 108, 32);
            btnRescan.Click += delegate { RefreshState(true); };
            advancedPanel.Controls.Add(btnRescan);
            btnRecoverAdv = MakeSmallButton("恢复未完成操作", 502, 406, 146, 32);
            btnRecoverAdv.Click += delegate { RecoverTransaction(); };
            advancedPanel.Controls.Add(btnRecoverAdv);
            btnCopyReport = MakeSmallButton("复制诊断报告", 10, 446, 132, 32);
            btnCopyReport.Click += delegate { CopyDiagnosticReport(); };
            advancedPanel.Controls.Add(btnCopyReport);
            btnOpenLogs = MakeSmallButton("打开日志目录", 150, 446, 132, 32);
            btnOpenLogs.Click += delegate { OpenLogsFolder(); };
            advancedPanel.Controls.Add(btnOpenLogs);
            btnCloseAdv = MakeSmallButton("返回", 290, 446, 100, 32);
            btnCloseAdv.Click += delegate { SetAdvanced(false); };
            advancedPanel.Controls.Add(btnCloseAdv);

            _waitTimer = new System.Windows.Forms.Timer();
            _waitTimer.Interval = 700;
            _waitTimer.Tick += delegate { WaitTick(); };

            PluginOps.StepReporter = new Action<string>(OnCoreStep);

            LoadTargetOnStartup();
            RefreshState(true);
            Shown += delegate
            {
                string auto = Program.AutoAction;
                if (!string.IsNullOrEmpty(auto))
                {
                    auto = auto.Trim().ToLowerInvariant();
                    if (auto == "install" || auto == "update" || auto == "repair" || auto == "uninstall")
                    {
                        BeginInvoke((Action)delegate { ExecuteAction(auto); });
                    }
                }
            };
        }

        private int Px(float v) { return (int)Math.Round(v * _scale); }

        private Label MakeLabel(string text, int x, int y, int w, int h, Font font, Color color)
        {
            return MakeLabel(text, x, y, w, h, font, color, ContentAlignment.MiddleLeft);
        }

        private Label MakeLabel(string text, int x, int y, int w, int h, Font font, Color color, ContentAlignment align)
        {
            Label l = new Label();
            l.Text = text;
            l.Location = new Point(Px(x), Px(y));
            l.Size = new Size(Px(w), Px(h));
            l.Font = font;
            l.ForeColor = color;
            l.BackColor = ColBg;
            l.AutoSize = false;
            l.TextAlign = align;
            return l;
        }

        private Label AddStatusRow(Panel card, string key, int row)
        {
            Label k = new Label();
            k.Text = key;
            k.AutoSize = false;
            k.Location = new Point(Px(24), Px(18 + row * 40));
            k.Size = new Size(Px(210), Px(30));
            k.Font = new Font("Microsoft YaHei UI", 9.5F);
            k.ForeColor = ColMuted;
            k.BackColor = ColCard;
            k.TextAlign = ContentAlignment.MiddleLeft;
            card.Controls.Add(k);
            Label v = new Label();
            v.Text = "—";
            v.AutoSize = false;
            v.Location = new Point(Px(236), Px(18 + row * 40));
            v.Size = new Size(Px(450), Px(30));
            v.Font = new Font("Microsoft YaHei UI", 10F, FontStyle.Bold);
            v.ForeColor = ColText;
            v.BackColor = ColCard;
            v.TextAlign = ContentAlignment.MiddleLeft;
            card.Controls.Add(v);
            if (row == 0) lblTs3Val = v;
            else if (row == 1) lblPluginVal = v;
            else lblEnvVal = v;
            return k;
        }

        private Button MakeButton(string text, int x, int y, bool primary)
        {
            return MakeButton(text, x, y, primary, 160);
        }

        private Button MakeButton(string text, int x, int y, bool primary, int width)
        {
            Button b = new Button();
            b.Text = text;
            b.Location = new Point(Px(x), Px(y));
            b.Size = new Size(Px(width), Px(36));
            b.FlatStyle = FlatStyle.Flat;
            b.Font = new Font("Microsoft YaHei UI", 9F, primary ? FontStyle.Bold : FontStyle.Regular);
            b.UseVisualStyleBackColor = false;
            if (primary)
            {
                b.BackColor = ColAccent;
                b.ForeColor = Color.White;
                b.FlatAppearance.BorderSize = 0;
            }
            else
            {
                b.BackColor = Color.FromArgb(0x25, 0x2d, 0x3d);
                b.ForeColor = ColText;
                b.FlatAppearance.BorderColor = ColBorder;
                b.FlatAppearance.BorderSize = 1;
            }
            return b;
        }

        private Button MakeSmallButton(string text, int x, int y, int w, int h)
        {
            Button b = MakeButton(text, x, y, false, w);
            b.Location = new Point(Px(x), Px(y));
            b.Size = new Size(Px(w), Px(h));
            b.Font = new Font("Microsoft YaHei UI", 8.5F);
            return b;
        }

        private Button MakeLinkButton(string text, int x, int y, int w, int h, Color color)
        {
            Button b = new Button();
            b.Text = text;
            b.Location = new Point(Px(x), Px(y));
            b.Size = new Size(Px(w), Px(h));
            b.FlatStyle = FlatStyle.Flat;
            b.FlatAppearance.BorderSize = 0;
            b.BackColor = ColBg;
            b.ForeColor = color;
            b.Font = new Font("Microsoft YaHei UI", 9F);
            b.UseVisualStyleBackColor = false;
            b.Cursor = Cursors.Hand;
            return b;
        }

        // ---------- 目标目录 ----------
        private string SavedTargetPath { get { return Path.Combine(_localDataDir, "manager-target.txt"); } }

        private void LoadTargetOnStartup()
        {
            string target = null;
            string explicitTarget = Program.TargetOverride;
            if (string.IsNullOrEmpty(explicitTarget))
            {
                string env = Environment.GetEnvironmentVariable("TS3SS_PLUGIN_DIR");
                if (!string.IsNullOrEmpty(env)) explicitTarget = env;
            }
            if (!string.IsNullOrEmpty(explicitTarget)) target = PluginOps.NormalizePluginDir(explicitTarget);
            if (string.IsNullOrEmpty(target))
            {
                try
                {
                    if (File.Exists(SavedTargetPath))
                    {
                        string saved = File.ReadAllText(SavedTargetPath, Encoding.UTF8).Trim();
                        if (saved.Length > 0 && saved.Length < 400 && Directory.Exists(saved)) target = PluginOps.NormalizePluginDir(saved);
                    }
                }
                catch { }
            }
            if (string.IsNullOrEmpty(target))
            {
                InstallManifest m = PluginOps.ReadInstallManifest(_localDataDir);
                if (m != null && !string.IsNullOrEmpty(m.Root)) target = PluginOps.NormalizePluginDir(m.Root);
            }
            if (string.IsNullOrEmpty(target))
            {
                Dictionary<string, object> reg = PluginOps.ReadUninstallEntry();
                if (reg.ContainsKey("InstallLocation") && reg["InstallLocation"] != null)
                {
                    string r = Convert.ToString(reg["InstallLocation"]);
                    if (!string.IsNullOrEmpty(r)) target = PluginOps.NormalizePluginDir(r);
                }
            }
            if (string.IsNullOrEmpty(target)) target = PluginOps.DetectPluginDir(_appDataDir, PluginOps.FindTs3InstallDir());
            _target = target;
        }

        private void SaveTarget()
        {
            try
            {
                if (string.IsNullOrEmpty(_target)) return;
                Directory.CreateDirectory(_localDataDir);
                File.WriteAllText(SavedTargetPath, _target, new UTF8Encoding(false));
            }
            catch { }
        }

        private void BrowseTarget()
        {
            if (_busy || _waitPrompt || _waitActive) return;
            using (FolderBrowserDialog dlg = new FolderBrowserDialog())
            {
                dlg.Description = "选择 TeamSpeak 3 实际加载插件的 plugins 文件夹（通常为 %APPDATA%\\TS3Client\\plugins；便携版选择其 plugins 目录）";
                dlg.ShowNewFolderButton = true;
                try
                {
                    if (!string.IsNullOrEmpty(_target) && Directory.Exists(_target)) dlg.SelectedPath = _target;
                    else if (Directory.Exists(Path.Combine(_appDataDir, "TS3Client"))) dlg.SelectedPath = Path.Combine(_appDataDir, "TS3Client");
                }
                catch { }
                if (dlg.ShowDialog(this) != DialogResult.OK) return;
                _target = PluginOps.NormalizePluginDir(dlg.SelectedPath);
                Program.TargetOverride = null;
                SaveTarget();
                _lastMessage = "";
                RefreshState(true);
            }
        }

        private void AutoDetectTarget()
        {
            if (_busy || _waitPrompt || _waitActive) return;
            try { if (File.Exists(SavedTargetPath)) File.Delete(SavedTargetPath); } catch { }
            Program.TargetOverride = null;
            InstallManifest m = PluginOps.ReadInstallManifest(_localDataDir);
            if (m != null && !string.IsNullOrEmpty(m.Root) && Directory.Exists(m.Root)) _target = PluginOps.NormalizePluginDir(m.Root);
            else _target = PluginOps.DetectPluginDir(_appDataDir, PluginOps.FindTs3InstallDir());
            _lastMessage = "";
            RefreshState(true);
        }

        private void OpenPluginDir()
        {
            try
            {
                string dir = _target;
                if (string.IsNullOrEmpty(dir)) return;
                if (!Directory.Exists(dir)) dir = Path.GetDirectoryName(dir.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar));
                if (!string.IsNullOrEmpty(dir) && Directory.Exists(dir)) PluginOps.OpenFolder(dir);
            }
            catch { }
        }

        // ---------- 状态刷新与界面 ----------
        private void OnCoreStep(string step)
        {
            if (string.IsNullOrEmpty(step)) return;
            if (step == "Detecting" || step == "Checking") { _phase = UiPhase.Checking; SetBusyText("正在检查插件状态与真实文件操作能力…"); }
            else if (step == "Extracting") { _phase = UiPhase.Extracting; SetBusyText("正在解压安装资源并校验 SHA256…"); }
            else if (step == "Verifying") { _phase = UiPhase.Verifying; SetBusyText("正在校验文件完整性…"); }
            else if (step == "BackingUp") { _phase = UiPhase.BackingUp; SetBusyText("正在备份现有版本…"); }
            else if (step == "Installing") { _phase = UiPhase.Installing; SetBusyText("正在部署插件文件…"); }
            else if (step == "Registering") { _phase = UiPhase.Registering; SetBusyText("正在部署维护程序与当前用户卸载入口…"); }
            else if (step == "Validating") { _phase = UiPhase.Validating; SetBusyText("正在验证安装/卸载结果…"); }
            else if (step == "RollingBack") { _phase = UiPhase.RollingBack; SetBusyText("操作失败，正在自动回滚…"); }
            else if (step == "Completed") { _phase = UiPhase.Completed; SetBusyText("操作完成。"); }
        }

        private void SetBusyText(string text)
        {
            try
            {
                lblStatus.ForeColor = ColAccent;
                lblStatus.Text = text;
                Application.DoEvents();
            }
            catch { }
        }

        private void RefreshState(bool full)
        {
            if (_busy) return;
            try { _inspect = PluginOps.InspectPlugin(_target, _appDataDir, _localDataDir, full, full); }
            catch (Exception ex)
            {
                _inspect = new PluginInspect();
                _inspect.Root = _target ?? "";
                _lastMessage = "检测状态失败：" + ex.Message;
            }
            _state = _inspect.State;
            _pendingRecovery = PluginOps.ReadJournal(_localDataDir) != null;
            UpdateMainTexts();
            if (_advancedOpen) UpdateAdvancedText();
            ApplyVisibility();
            if (_phase == UiPhase.Idle) { }
        }

        private void UpdateMainTexts()
        {
            if (_inspect == null) return;
            // TeamSpeak 3
            if (_inspect.Ts3X86Only)
            {
                lblTs3Val.Text = "● 检测到 32 位 TS3（不支持，仅支持 64 位 TS3 3.6+）";
                lblTs3Val.ForeColor = ColDanger;
            }
            else if (_inspect.Ts3Installed)
            {
                lblTs3Val.Text = "● 已检测到" + (string.IsNullOrEmpty(_inspect.Ts3Version) ? "" : "  V" + _inspect.Ts3Version);
                lblTs3Val.ForeColor = ColSuccess;
            }
            else
            {
                lblTs3Val.Text = "○ 未检测到 TeamSpeak 3";
                lblTs3Val.ForeColor = ColWarn;
            }
            // Plugin
            switch (_state)
            {
                case PackageState.NotInstalled:
                    lblPluginVal.Text = "○ 尚未安装"; lblPluginVal.ForeColor = ColMuted; break;
                case PackageState.Current:
                    lblPluginVal.Text = "● 已安装 V" + _inspect.InstalledVersion; lblPluginVal.ForeColor = ColSuccess; break;
                case PackageState.UpdateAvailable:
                    lblPluginVal.Text = "● 已安装 V" + _inspect.InstalledVersion + "  →  可更新 V" + PluginOps.PackageVersion;
                    lblPluginVal.ForeColor = ColWarn; break;
                case PackageState.NewerInstalled:
                    lblPluginVal.Text = "● 已安装 V" + _inspect.InstalledVersion + "（较新，不会自动降级）";
                    lblPluginVal.ForeColor = ColWarn; break;
                case PackageState.Damaged:
                    lblPluginVal.Text = "● 文件缺失或损坏，需要修复"; lblPluginVal.ForeColor = ColDanger; break;
                case PackageState.Residue:
                    lblPluginVal.Text = "● 仅有残留记录/入口（插件文件不在）"; lblPluginVal.ForeColor = ColWarn; break;
            }
            // Environment
            bool capsOk = _inspect.Capabilities != null && _inspect.Capabilities.RequiredOk;
            bool wvMissing = !_inspect.WebView2Installed && !_inspect.WebView2Unknown;
            if (_inspect.WebView2Unknown)
            {
                lblEnvVal.Text = "● 安装环境无法确认（WebView2 检测失败）"; lblEnvVal.ForeColor = ColWarn;
            }
            else if (wvMissing)
            {
                lblEnvVal.Text = "● 缺少 Microsoft Edge WebView2 Runtime"; lblEnvVal.ForeColor = ColDanger;
            }
            else if (_inspect.Ts3X86Only)
            {
                lblEnvVal.Text = "● 团队语音客户端架构不支持（需要 64 位 TS3）"; lblEnvVal.ForeColor = ColDanger;
            }
            else if (string.IsNullOrEmpty(_target))
            {
                lblEnvVal.Text = "○ 尚未确定 TS3 插件目录（高级选项中更改目录）"; lblEnvVal.ForeColor = ColWarn;
            }
            else if (!capsOk)
            {
                bool lowIntegrity = _inspect.Capabilities != null && _inspect.Capabilities.IsLowIntegrity;
                lblEnvVal.Text = lowIntegrity ? "● 当前程序为低完整性级别（请把 EXE 复制到桌面/下载目录后运行）" : "● 目录/文件操作受限或无法确认";
                lblEnvVal.ForeColor = ColDanger;
            }
            else
            {
                lblEnvVal.Text = "● 检测正常"; lblEnvVal.ForeColor = ColSuccess;
            }

            bool hasPayload = PluginOps.HasEmbeddedPayload();
            bool envCanInstall = hasPayload && !string.IsNullOrEmpty(_target) && !wvMissing && !_inspect.Ts3X86Only && (capsOk || _inspect.AnyBlocking);
            // Primary button
            string primaryText = "一键安装";
            bool primaryEnabled = false;
            bool showPrimary = true;
            switch (_state)
            {
                case PackageState.NotInstalled:
                    primaryText = "一键安装"; primaryEnabled = envCanInstall; break;
                case PackageState.UpdateAvailable:
                    primaryText = "立即更新"; primaryEnabled = envCanInstall; break;
                case PackageState.Current:
                    primaryText = "启动 TS3";
                    primaryEnabled = _inspect.Ts3Exe != null && !_inspect.Ts3X86Only;
                    break;
                case PackageState.NewerInstalled:
                    primaryText = "当前版本较新，不自动降级"; primaryEnabled = false; showPrimary = false; break;
                case PackageState.Damaged:
                    primaryText = "一键修复"; primaryEnabled = envCanInstall; break;
                case PackageState.Residue:
                    primaryText = "一键修复"; primaryEnabled = envCanInstall; break;
            }
            btnPrimary.Visible = showPrimary;
            btnPrimary.Enabled = !_busy && primaryEnabled;
            btnPrimary.Text = primaryText;

            bool showRepair = _state == PackageState.Current || _state == PackageState.UpdateAvailable;
            bool showUninstall = _state != PackageState.NotInstalled;
            btnRepair.Visible = showRepair;
            btnRepair.Enabled = !_busy && envCanInstall && showRepair;
            btnUninstall.Visible = showUninstall;
            btnUninstall.Enabled = !_busy && showUninstall;
            rbKeep.Visible = showUninstall;
            rbPurge.Visible = showUninstall;
            rbKeep.Enabled = !_busy;
            rbPurge.Enabled = !_busy;
            btnWebView2.Visible = wvMissing;
            btnWebView2.Enabled = wvMissing && !_busy;
            btnRecover.Visible = _pendingRecovery;
            btnRecover.Enabled = _pendingRecovery && !_busy;
            btnRecoverAdv.Visible = _pendingRecovery;
            btnRecoverAdv.Enabled = _pendingRecovery && !_busy;

            // Status message and color
            string status = "";
            Color statusColor = ColMuted;
            if (!hasPayload)
            {
                status = "安装资源缺失：请重新获取完整的 TS3-ScreenShare.exe。"; statusColor = ColDanger;
            }
            else if (_pendingRecovery && _state == PackageState.NotInstalled)
            {
                status = "检测到上次未完成的操作，可点击“恢复未完成操作”。"; statusColor = ColWarn;
            }
            else if (wvMissing)
            {
                status = "未检测到 Microsoft Edge WebView2 Runtime，请先点击上方官方页面安装后再安装插件。"; statusColor = ColDanger;
            }
            else if (_inspect.Ts3X86Only)
            {
                status = "检测到 32 位 TeamSpeak 3；本插件仅支持 64 位（win64），不能安装不兼容 DLL。"; statusColor = ColDanger;
            }
            else if (string.IsNullOrEmpty(_target))
            {
                status = "未找到 TeamSpeak 3 插件目录；请在“高级选项 → 更改目录…”选择 TS3 的 plugins 文件夹。"; statusColor = ColWarn;
            }
            else if (!capsOk && _state == PackageState.NotInstalled)
            {
                bool lowIntegrity = _inspect.Capabilities != null && _inspect.Capabilities.IsLowIntegrity;
                status = lowIntegrity
                    ? "当前 EXE 以低完整性级别运行（通常因所在目录带 Low 标签/沙盒限制）；请把 TS3-ScreenShare.exe 复制到桌面或下载目录后再运行。"
                    : "当前安装目录无法完成真实文件操作，请点“高级选项”查看详细诊断信息。";
                statusColor = ColDanger;
            }
            else
            {
                switch (_state)
                {
                    case PackageState.NotInstalled:
                        status = "自动安装全部组件，无需手动配置。"; statusColor = ColMuted; break;
                    case PackageState.Current:
                        status = _inspect.Ts3Exe != null ? "插件已安装，可启动 TS3 使用；需要时可修复或卸载。" : "插件已安装，但未找到 64 位 TeamSpeak 3 客户端。";
                        statusColor = _inspect.Ts3Exe != null ? ColMuted : ColWarn; break;
                    case PackageState.UpdateAvailable:
                        status = "检测到已安装 V" + _inspect.InstalledVersion + "，可更新到 V" + PluginOps.PackageVersion + "（保留个人设置）。"; statusColor = ColMuted; break;
                    case PackageState.NewerInstalled:
                        status = "当前安装版本较新（V" + _inspect.InstalledVersion + "），已禁止静默降级。"; statusColor = ColWarn; break;
                    case PackageState.Damaged:
                        status = "检测到插件文件缺失或损坏，可一键修复（保留个人设置）。"; statusColor = ColWarn; break;
                    case PackageState.Residue:
                        status = "检测到残留的安装/卸载入口，可一键修复或卸载清理。"; statusColor = ColWarn; break;
                }
            }
            lblStatus.Text = status;
            lblStatus.ForeColor = statusColor;
        }

        private void UpdateAdvancedText()
        {
            if (txtAdvanced == null) return;
            StringBuilder sb = new StringBuilder();
            sb.AppendLine("TS3 ScreenShare V" + PluginOps.PackageVersion + "  高级诊断");
            sb.AppendLine("时间：" + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss"));
            sb.AppendLine("当前用户：" + PluginOps.CurrentUserIdentity());
            sb.AppendLine("当前进程是否提权：" + (PluginOps.IsProcessElevated() ? "是" : "否（asInvoker 普通权限）"));
            sb.AppendLine("当前进程完整性级别：" + PluginOps.IntegrityLevelName());
            sb.AppendLine("软件版本：" + PluginOps.PackageVersion + "；维护程序版本：" + (_inspect != null && !string.IsNullOrEmpty(_inspect.MaintenanceVersion) ? _inspect.MaintenanceVersion : "未读取"));
            if (_inspect != null)
            {
                sb.AppendLine("TS3 插件目录：" + (_target ?? "（未确定）"));
                sb.AppendLine("TS3 客户端：" + (_inspect.Ts3Installed ? ("已检测到 " + (_inspect.Ts3InstallDir ?? "")) : "未检测到") +
                    "；架构=" + (_inspect.Ts3X86Only ? "32 位（不支持）" : "64 位") + "；启动文件=" + (_inspect.Ts3Exe ?? "未找到"));
                sb.AppendLine("TS3 运行状态：" + (_inspect.Ts3Running ? "运行中" : "未运行") + "；是否加载本插件=" + (_inspect.Ts3UsingPlugin ? "是" : "否"));
                sb.AppendLine("插件安装状态：" + _inspect.State + "；已安装版本=" + (_inspect.InstalledVersion ?? "无") +
                    "；DLL 版本=" + (_inspect.PluginDllVersion ?? "无") + "；辅助程序版本=" + (_inspect.HelperVersion ?? "无"));
                sb.AppendLine("文件完整性：" + (_inspect.IntegrityOk ? "正常" : ("需要修复（" + _inspect.IntegrityDetail + "）")));
                sb.AppendLine("占用状态：" + PluginOps.DescribeLockState(_inspect) + "；DLL 只读=" + (_inspect.DllReadOnly ? "是" : "否") + "；辅助程序只读=" + (_inspect.HelperReadOnly ? "是" : "否"));
                sb.AppendLine("WebView2 Runtime：" + (_inspect.WebView2Installed ? ("已安装 " + _inspect.WebView2Version) : (_inspect.WebView2Unknown ? "检测失败/无法确认" : "未检测到")) + "（官方页面：https://developer.microsoft.com/microsoft-edge/webview2/）");
                sb.AppendLine("安装清单：" + (_inspect.ManifestExists ? ("存在（路径匹配=" + _inspect.ManifestRootMatches + "）") : "不存在") +
                    "；卸载注册项：" + (_inspect.RegistryEntryExists ? ("存在（路径匹配=" + _inspect.RegistryRootMatches + "）") : "不存在"));
                sb.AppendLine("维护程序副本：" + (_inspect.MaintenanceExists ? ("存在 V" + (_inspect.MaintenanceVersion ?? "未知")) : "不存在") +
                    "；路径=" + PluginOps.MaintenanceExe(_localDataDir));
                sb.AppendLine("安装日志目录：" + InstallLog.LogsDirectory(_localDataDir));
                sb.AppendLine("临时/缓存/备份：" + PluginOps.TempDir(_localDataDir) + " ; " + PluginOps.CacheDir(_localDataDir) + " ; " + PluginOps.BackupsDir(_localDataDir));
                sb.AppendLine("未完成事务：" + (_pendingRecovery ? ("存在（" + PluginOps.JournalPath(_localDataDir) + "）") : "无"));
                sb.AppendLine();
                sb.AppendLine("--- 真实操作能力检测（非破坏性临时探针）---");
                if (_inspect.Capabilities != null)
                {
                    foreach (string l in _inspect.Capabilities.Lines) sb.AppendLine(l);
                }
                else sb.AppendLine("（未运行能力检测）");
            }
            if (!string.IsNullOrEmpty(_lastMessage)) { sb.AppendLine(); sb.AppendLine("--- 最近错误/说明 ---"); sb.AppendLine(_lastMessage); }
            sb.AppendLine();
            sb.AppendLine("--- 最近日志 ---");
            string tail = InstallLog.Tail(40);
            sb.AppendLine(string.IsNullOrEmpty(tail) ? "（暂无日志）" : tail);
            sb.AppendLine();
            sb.AppendLine("说明：安装器只写入当前用户目录；维护程序位于 %LOCALAPPDATA%\\TS3ScreenShare\\Maintenance，删除下载的原始 EXE 后仍可卸载/修复。");
            txtAdvanced.Text = sb.ToString();
            txtAdvanced.SelectionStart = 0;
            txtAdvanced.SelectionLength = 0;
        }

        private void ApplyVisibility()
        {
            bool lockedUi = _busy;
            if (_advancedOpen)
            {
                advancedPanel.Visible = true;
                advancedPanel.BringToFront();
                lblHero.Visible = false; lblSub.Visible = false; cardStatus.Visible = false;
                btnWebView2.Visible = false; btnPrimary.Visible = false; btnRepair.Visible = false; btnUninstall.Visible = false;
                rbKeep.Visible = false; rbPurge.Visible = false; lblStatus.Visible = false;
                btnWait.Visible = false; btnRecheck.Visible = false; btnCancelWait.Visible = false;
                btnRecover.Visible = false;
                btnAdvanced.Text = "收起高级选项 ▴";
                btnAdvanced.Enabled = !lockedUi;
                btnOpenDir.Enabled = !lockedUi && !string.IsNullOrEmpty(_target);
                btnBrowse.Enabled = !lockedUi;
                btnAutoDetect.Enabled = !lockedUi;
                btnRescan.Enabled = !lockedUi;
                btnRecoverAdv.Enabled = !lockedUi && _pendingRecovery;
                btnCopyReport.Enabled = true;
                btnOpenLogs.Enabled = true;
                btnCloseAdv.Enabled = !lockedUi;
                return;
            }
            advancedPanel.Visible = false;
            lblHero.Visible = true; lblSub.Visible = true; cardStatus.Visible = true;
            btnAdvanced.Text = "高级选项 ▾";
            btnAdvanced.Enabled = !lockedUi;
            btnLogs.Enabled = !lockedUi;
            if (_waitPrompt)
            {
                bool showRemaining = _state != PackageState.NotInstalled;
                btnWebView2.Visible = false;
                btnPrimary.Visible = false; btnRepair.Visible = false; btnUninstall.Visible = false;
                rbKeep.Visible = false; rbPurge.Visible = false;
                btnRecover.Visible = false;
                lblStatus.Visible = true;
                btnWait.Visible = !_waitActive;
                btnRecheck.Visible = true;
                btnCancelWait.Visible = true;
                btnWait.Enabled = !lockedUi && !_waitActive;
                btnRecheck.Enabled = !lockedUi;
                btnCancelWait.Enabled = !lockedUi;
                return;
            }
            btnWait.Visible = false; btnRecheck.Visible = false; btnCancelWait.Visible = false;
            lblStatus.Visible = true;
            bool showRepair = _state == PackageState.Current || _state == PackageState.UpdateAvailable;
            bool showUninstall = _state != PackageState.NotInstalled;
            bool wvMissing = _inspect != null && !_inspect.WebView2Installed && !_inspect.WebView2Unknown;
            btnWebView2.Visible = wvMissing;
            btnRecover.Visible = _pendingRecovery;
            btnPrimary.Visible = _state != PackageState.NewerInstalled;
            btnRepair.Visible = showRepair;
            btnUninstall.Visible = showUninstall;
            rbKeep.Visible = showUninstall; rbPurge.Visible = showUninstall;
        }

        // ---------- 操作流程 ----------
        private void OnPrimaryClick()
        {
            if (_busy) return;
            if (_state == PackageState.NotInstalled) ExecuteAction("install");
            else if (_state == PackageState.UpdateAvailable) ExecuteAction("update");
            else if (_state == PackageState.Current) LaunchTs3();
            else if (_state == PackageState.Damaged || _state == PackageState.Residue) ExecuteAction("repair");
        }

        private void OnUninstallClick()
        {
            if (_busy) return;
            if (rbPurge.Checked)
            {
                DialogResult r = MessageBox.Show(this,
                    "将卸载插件并删除个人设置、日志与可再生成缓存。\r\n已有版本备份和其他 TS3 插件会保留。\r\n\r\n确定继续吗？",
                    AppTitle, MessageBoxButtons.YesNo, MessageBoxIcon.Warning);
                if (r != DialogResult.Yes) return;
            }
            ExecuteAction("uninstall");
        }

        private void LaunchTs3()
        {
            try
            {
                if (_inspect == null) RefreshState(false);
                string exe = _inspect == null ? null : _inspect.Ts3Exe;
                if (string.IsNullOrEmpty(exe) || !File.Exists(exe))
                {
                    ShowError("无法启动 TeamSpeak 3", "未找到 64 位 TeamSpeak 3 客户端（ts3client_win64.exe）。", null, null);
                    return;
                }
                Process.Start(new ProcessStartInfo(exe) { UseShellExecute = true });
                InstallLog.Info("启动 TS3", "已启动 " + exe);
            }
            catch (Exception ex)
            {
                _lastMessage = "启动 TS3 失败：" + ex.Message;
                ShowError("无法启动 TeamSpeak 3", "启动失败：" + ex.Message, ex, null);
            }
        }

        private void ExecuteAction(string action)
        {
            if (_busy || _waitPrompt) return;
            _lastAction = action;
            _lastMessage = "";
            InstallLog.Start(_localDataDir, action);
            InstallLog.Info("操作", "开始操作=" + action + " target=" + (_target ?? "（未确定）") + " state=" + _state);
            _phase = UiPhase.Checking;
            RefreshState(true);
            if (string.IsNullOrEmpty(_target))
            {
                ShowError("未确定 TeamSpeak 3 插件目录", "请点击“高级选项 → 更改目录…”选择 TS3 实际的 plugins 文件夹。", null, action);
                return;
            }
            if (!PluginOps.HasEmbeddedPayload() && action != "uninstall")
            {
                ShowError("安装资源缺失", "当前程序缺少内置安装数据或 SHA256 校验清单，请重新获取完整的 TS3-ScreenShare.exe。", null, action);
                return;
            }
            if (_state == PackageState.NewerInstalled && action != "uninstall")
            {
                ShowError("已禁止降级", "当前安装版本（V" + _inspect.InstalledVersion + "）高于安装包版本（V" + PluginOps.PackageVersion + "），不会静默降级。", null, null);
                return;
            }
            bool wvMissing = !_inspect.WebView2Installed && !_inspect.WebView2Unknown;
            if (action != "uninstall" && wvMissing)
            {
                ShowError("缺少运行环境", "未检测到 Microsoft Edge WebView2 Runtime。\r\n请点击主界面的“获取 WebView2 Runtime（官方页面）”安装后再试。", null, action);
                return;
            }
            if (action != "uninstall" && _inspect.Ts3X86Only)
            {
                ShowError("架构不支持", "检测到 32 位 TeamSpeak 3。本插件仅支持 64 位 TS3（win64），不能安装不兼容 DLL。", null, null);
                return;
            }
            if (action != "uninstall" && !_inspect.AnyBlocking && (_inspect.Capabilities == null || !_inspect.Capabilities.RequiredOk))
            {
                string details = "真实文件操作能力检测未通过：\r\n" + (_inspect.Capabilities != null ? _inspect.Capabilities.Details : "未运行能力检测");
                _lastMessage = details;
                InstallLog.Error("能力检查", details.Replace("\r\n", " | "));
                bool lowInt = _inspect.Capabilities != null && _inspect.Capabilities.IsLowIntegrity;
                string lowHint = lowInt ? "\r\n\r\n检测到当前进程为低完整性级别（Low）：这通常发生在 EXE 位于带 Low 完整性标签的目录/沙盒中，Windows 会拒绝写入用户 AppData 和 HKCU 注册表。请把 TS3-ScreenShare.exe 复制到桌面或下载目录后运行；不要修改系统安全策略或关闭安全软件。" : "";
                ShowError("当前安装目录无法完成文件操作", "安装维护程序以普通用户权限运行，不会自动提权。\r\n" + (_inspect.Capabilities != null ? _inspect.Capabilities.Summary : "") +
                    "\r\n请查看详细诊断信息或更换可写目录。" + lowHint, null, action);
                return;
            }
            // 请求辅助程序正常关闭（不强制结束）
            _helperCloseAttempted = false;
            if (_inspect.HelperRunning)
            {
                string hdetail;
                bool helperClosed = PluginOps.TryCloseHelperProcesses(_target, 3000, out hdetail);
                InstallLog.Info("辅助程序", hdetail);
                PluginInspect afterHelper = PluginOps.InspectPluginFast(_target, _appDataDir, _localDataDir);
                _inspect = afterHelper;
                _state = _inspect.State;
            }
            else
            {
                _inspect = PluginOps.InspectPluginFast(_target, _appDataDir, _localDataDir);
                _state = _inspect.State;
            }
            if (_inspect.AnyBlocking)
            {
                ShowWaitPrompt(action);
                return;
            }
            ExecuteNow(action);
        }

        private void ShowWaitPrompt(string action)
        {
            _pendingAction = action;
            _waitPrompt = true;
            _waitActive = false;
            _phase = UiPhase.WaitingForTS3Exit;
            _waitTimer.Stop();
            string text;
            if (_inspect != null && _inspect.Ts3UsingPlugin)
            {
                text = action == "uninstall"
                    ? "屏幕共享插件正在使用中，请退出 TeamSpeak 3，软件将在退出后自动完成卸载。"
                    : "TeamSpeak 3 正在运行，请正常退出 TS3，安装程序将自动继续。";
            }
            else if (_inspect != null && _inspect.HelperRunning)
            {
                text = "检测到屏幕共享辅助程序仍在运行，请关闭后继续；程序将在文件释放后自动继续。";
            }
            else
            {
                text = action == "uninstall"
                    ? "屏幕共享插件正在使用中，请退出占用程序，软件将在文件释放后自动完成卸载。"
                    : "检测到插件文件正被占用，请关闭占用程序，安装程序将自动继续。";
            }
            lblStatus.Text = text + "\r\n不会强制结束 TeamSpeak 3；点击按钮后会在释放时自动继续。";
            lblStatus.ForeColor = ColWarn;
            btnWait.Text = action == "uninstall" ? "等待自动卸载" : "等待自动安装";
            UpdateMainTextsForWait(action);
            ApplyVisibility();
        }

        private void UpdateMainTextsForWait(string action)
        {
            // 等待界面中仅改状态文案与按钮文字，避免把 lblStatus 覆盖回普通提示
            btnWait.Text = action == "uninstall" ? "等待自动卸载" : "等待自动安装";
            if (_inspect != null)
            {
                // 更新状态行但保留等待提示
                string keep = lblStatus.Text;
                Color keepColor = lblStatus.ForeColor;
                UpdateMainTexts();
                lblStatus.Text = keep;
                lblStatus.ForeColor = keepColor;
            }
        }

        private void StartWaiting()
        {
            if (!_waitPrompt || _waitActive) return;
            _waitActive = true;
            btnWait.Visible = false;
            lblStatus.ForeColor = ColAccent;
            lblStatus.Text = "正在等待 TeamSpeak 3 退出 / 文件释放…（不会强制结束 TS3；完成后自动继续）";
            _waitTimer.Start();
            ApplyVisibility();
        }

        private void WaitTick()
        {
            if (!_waitActive) { _waitTimer.Stop(); return; }
            PluginInspect ins;
            try { ins = PluginOps.InspectPluginFast(_target, _appDataDir, _localDataDir); }
            catch { return; }
            _inspect = ins;
            if (!ins.AnyBlocking)
            {
                _waitTimer.Stop();
                _waitActive = false;
                _waitPrompt = false;
                string action = _pendingAction ?? "uninstall";
                _pendingAction = null;
                ExecuteNow(action);
                return;
            }
            // 若只有辅助程序残留且 TS3 未占用 DLL，尝试以正常窗口关闭方式请求一次
            if (!_helperCloseAttempted && ins.HelperRunning && !ins.Ts3UsingPlugin && !ins.DllInUse)
            {
                _helperCloseAttempted = true;
                string detail;
                if (PluginOps.TryCloseHelperProcesses(_target, 1000, out detail))
                {
                    _waitTimer.Stop();
                    _waitActive = false;
                    _waitPrompt = false;
                    string action = _pendingAction ?? "uninstall";
                    _pendingAction = null;
                    ExecuteNow(action);
                }
            }
        }

        private void Recheck()
        {
            if (_busy) return;
            if (!_waitPrompt)
            {
                RefreshState(true);
                return;
            }
            PluginInspect ins;
            try { ins = PluginOps.InspectPluginFast(_target, _appDataDir, _localDataDir); }
            catch { return; }
            _inspect = ins;
            _state = ins.State;
            if (!ins.AnyBlocking)
            {
                _waitTimer.Stop();
                _waitActive = false;
                _waitPrompt = false;
                string action = _pendingAction ?? "uninstall";
                _pendingAction = null;
                ExecuteNow(action);
            }
            else
            {
                string keepText = lblStatus.Text;
                Color keepColor = lblStatus.ForeColor;
                ShowWaitPrompt(_pendingAction ?? "uninstall");
                if (_waitActive)
                {
                    btnWait.Visible = false;
                    _waitTimer.Start();
                    lblStatus.ForeColor = ColAccent;
                    lblStatus.Text = "正在等待 TeamSpeak 3 退出 / 文件释放…（不会强制结束 TS3；完成后自动继续）";
                }
            }
        }

        private void CancelWait()
        {
            _waitTimer.Stop();
            _waitActive = false;
            _waitPrompt = false;
            _pendingAction = null;
            _phase = UiPhase.Idle;
            _lastMessage = "已取消等待操作。";
            InstallLog.Info("取消", "用户取消等待");
            RefreshState(true);
        }

        private void ExecuteNow(string action)
        {
            if (_busy) return;
            _busy = true;
            _lastAction = action;
            _pendingAction = null;
            _waitPrompt = false;
            _waitActive = false;
            _phase = action == "uninstall" ? UiPhase.Installing : UiPhase.Installing;
            lblStatus.ForeColor = ColAccent;
            lblStatus.Text = action == "uninstall" ? "正在卸载插件…（不会结束 TeamSpeak 3）" : "正在安装/更新插件…（请稍候）";
            UpdateControlsBusy();
            Application.DoEvents();
            try
            {
                string summary;
                if (action == "uninstall")
                {
                    summary = PluginOps.UninstallPlugin(_target, _localDataDir, _appDataDir, rbPurge.Checked, out _uninstallDetail);
                    _phase = UiPhase.Completed;
                    _busy = false;
                    bool selfClean = _uninstallDetail == "self-clean";
                    _lastMessage = "卸载成功";
                    RefreshState(true);
                    MessageBox.Show(this, summary + "\r\n\r\n" + (selfClean ? "维护程序目录将自动清理。" : "维护程序副本与个人设置按选项处理。"),
                        AppTitle, MessageBoxButtons.OK, MessageBoxIcon.Information);
                    if (selfClean)
                    {
                        _closingForSelfClean = true;
                        PluginOps.ScheduleMaintenanceSelfClean(_localDataDir);
                        Close();
                        return;
                    }
                }
                else
                {
                    summary = PluginOps.InstallEmbedded(_target, _localDataDir, _appDataDir);
                    _phase = UiPhase.Completed;
                    _busy = false;
                    _lastMessage = "安装/更新完成";
                    RefreshState(true);
                    string extra = _inspect != null && _inspect.Ts3Running ? "\r\n\r\n检测到 TeamSpeak 3 正在运行，请重启 TS3 以加载插件。" : "\r\n\r\n现在可以启动 TeamSpeak 3 使用屏幕共享。";
                    MessageBox.Show(this, summary + extra, AppTitle, MessageBoxButtons.OK, MessageBoxIcon.Information);
                }
            }
            catch (Exception ex)
            {
                _busy = false;
                _phase = UiPhase.Failed;
                PluginInspect now = null;
                try { now = PluginOps.InspectPluginFast(_target, _appDataDir, _localDataDir); } catch { }
                if (now != null)
                {
                    _inspect = now;
                    _state = now.State;
                    if (now.AnyBlocking && (PluginOps.IsInUseCode(ex) || ex is PluginInUseException))
                    {
                        _lastMessage = "操作被占用阻塞：" + PluginOps.DescribeLockState(now);
                        ShowWaitPrompt(action);
                        return;
                    }
                }
                string friendly = PluginOps.FriendlyError(PluginOps.CodeOf(ex), ex.Message);
                _lastMessage = friendly + "\r\n" + ex.Message;
                try { RefreshState(true); } catch { }
                bool isInUse = ex is PluginInUseException || PluginOps.IsInUseCode(ex);
                if (isInUse)
                {
                    ShowWaitPrompt(action);
                    return;
                }
                InstallLog.Failure("操作失败", action, _target, "", ex, PluginOps.AttributesText(_target), PluginOps.DescribeLockState(_inspect), "见日志");
                ShowError("操作失败", friendly, ex, action);
            }
            finally
            {
                _busy = false;
                if (!_waitPrompt && !_waitActive && !_closingForSelfClean)
                {
                    try { RefreshState(true); } catch { }
                }
            }
        }

        private void UpdateControlsBusy()
        {
            btnPrimary.Enabled = false; btnRepair.Enabled = false; btnUninstall.Enabled = false;
            btnWebView2.Enabled = false; btnRecover.Enabled = false;
            rbKeep.Enabled = false; rbPurge.Enabled = false;
            btnAdvanced.Enabled = false; btnLogs.Enabled = false;
            btnWait.Enabled = false; btnRecheck.Enabled = false; btnCancelWait.Enabled = false;
            btnOpenDir.Enabled = false; btnBrowse.Enabled = false; btnAutoDetect.Enabled = false; btnRescan.Enabled = false;
            btnCopyReport.Enabled = false; btnOpenLogs.Enabled = false; btnCloseAdv.Enabled = false; btnRecoverAdv.Enabled = false;
        }

        // ---------- 高级面板/日志/错误 ----------
        private void ToggleAdvanced()
        {
            if (_busy) return;
            SetAdvanced(!_advancedOpen);
        }

        private void SetAdvanced(bool open)
        {
            _advancedOpen = open;
            if (open) UpdateAdvancedText();
            else RefreshState(false);
            ApplyVisibility();
        }

        private void RecoverTransaction()
        {
            if (_busy) return;
            _busy = true;
            try
            {
                string msg = PluginOps.RecoverPendingTransaction(_localDataDir);
                MessageBox.Show(this, msg, AppTitle, MessageBoxButtons.OK, MessageBoxIcon.Information);
                _phase = UiPhase.Idle;
                _pendingRecovery = false;
            }
            catch (Exception ex)
            {
                _lastMessage = "恢复失败：" + ex.Message;
                ShowError("恢复失败", "恢复未完成操作失败：" + ex.Message, ex, null);
            }
            finally { _busy = false; RefreshState(true); }
        }

        private void OpenWebView2Page()
        {
            try { Process.Start(new ProcessStartInfo("https://developer.microsoft.com/microsoft-edge/webview2/") { UseShellExecute = true }); }
            catch (Exception ex) { MessageBox.Show(this, "无法打开官方页面：" + ex.Message + "\r\n请手动访问 https://developer.microsoft.com/microsoft-edge/webview2/", AppTitle, MessageBoxButtons.OK, MessageBoxIcon.Information); }
        }

        private void CopyDiagnosticReport()
        {
            try
            {
                string report = PluginOps.BuildDiagnosticReport(_localDataDir, _inspect ?? PluginOps.InspectPlugin(_target, _appDataDir, _localDataDir, true, false), _lastMessage);
                Clipboard.SetText(report);
                _lastMessage = "已复制脱敏诊断报告到剪贴板。";
                if (_advancedOpen) UpdateAdvancedText();
                lblStatus.Visible = true;
                lblStatus.ForeColor = ColSuccess;
                lblStatus.Text = "已复制脱敏诊断报告（已隐藏用户名、IP、域名与凭据）。";
            }
            catch (Exception ex)
            {
                MessageBox.Show(this, "复制诊断报告失败：" + ex.Message, AppTitle, MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }

        private void OpenLogsFolder()
        {
            try
            {
                if (string.IsNullOrEmpty(InstallLog.CurrentLogFile)) InstallLog.Start(_localDataDir, "maintenance");
                PluginOps.EnsureDir(InstallLog.LogsDirectory(_localDataDir));
                PluginOps.OpenFolder(InstallLog.LogsDirectory(_localDataDir));
            }
            catch (Exception ex) { MessageBox.Show(this, "打开日志目录失败：" + ex.Message, AppTitle, MessageBoxButtons.OK, MessageBoxIcon.Warning); }
        }

        private void ShowLogViewer()
        {
            try
            {
                if (string.IsNullOrEmpty(InstallLog.CurrentLogFile)) InstallLog.Start(_localDataDir, "maintenance");
                LogViewerForm f = new LogViewerForm(_localDataDir, new Func<PluginInspect>(delegate { return _inspect ?? PluginOps.InspectPlugin(_target, _appDataDir, _localDataDir, true, false); }), _lastMessage);
                f.ShowDialog(this);
            }
            catch (Exception ex) { MessageBox.Show(this, "打开日志失败：" + ex.Message, AppTitle, MessageBoxButtons.OK, MessageBoxIcon.Warning); }
        }

        private void ShowError(string title, string message, Exception ex, string retryAction)
        {
            string details = message;
            if (ex != null)
            {
                details += "\r\n" + ex.GetType().Name + "：0x" + ex.HResult.ToString("X8") + " / Win32 " + PluginOps.CodeOf(ex) + "\r\n" + ex.Message;
            }
            string logTail = InstallLog.Tail(60);
            string full = details + (string.IsNullOrEmpty(logTail) ? "" : "\r\n\r\n--- 最近日志 ---\r\n" + logTail);
            _lastMessage = details;
            ResultDialog dlg = new ResultDialog(_localDataDir, title, message, full, ex != null, _target, _appDataDir,
                new Func<PluginInspect>(delegate { return _inspect ?? PluginOps.InspectPlugin(_target, _appDataDir, _localDataDir, true, false); }),
                delegate { return _lastMessage; });
            DialogResult dr = dlg.ShowDialog(this);
            if (dr == DialogResult.Retry && !string.IsNullOrEmpty(retryAction))
            {
                string act = retryAction;
                BeginInvoke((Action)delegate { ExecuteAction(act); });
            }
        }

        // 旧版回归测试通过反射调用的静态入口
        internal static string NormalizePluginDir(string path) { return PluginOps.NormalizePluginDir(path); }
        internal static string ResolvePluginDir(string appData, string installDir, string explicitTarget, string savedTarget, bool savedTargetExists)
        {
            return PluginOps.ResolvePluginDir(appData, installDir, explicitTarget, savedTarget, savedTargetExists);
        }
        internal static string Swap(string root, string stage) { return PluginOps.Swap(root, stage); }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (_busy)
            {
                e.Cancel = true;
                return;
            }
            _waitTimer.Stop();
            PluginOps.StepReporter = null;
            base.OnFormClosing(e);
        }
    }

    /// <summary>错误/结果对话框：重新尝试 / 复制脱敏诊断报告 / 打开日志目录 / 关闭。</summary>
    internal sealed class ResultDialog : Form
    {
        public ResultDialog(string localDataDir, string title, string message, string details, bool isError, string target, string appDataDir, Func<PluginInspect> inspectProvider, Func<string> lastMessageProvider)
        {
            Text = "TS3 ScreenShare - " + title;
            StartPosition = FormStartPosition.CenterParent;
            ClientSize = new Size(660, 460);
            MinimumSize = new Size(480, 320);
            BackColor = Color.FromArgb(0x16, 0x1a, 0x22);
            ForeColor = Color.FromArgb(0xe6, 0xed, 0xf5);
            Font = new Font("Microsoft YaHei UI", 9F);
            AutoScaleMode = AutoScaleMode.Font;
            try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }

            Label lblTitle = new Label();
            lblTitle.Text = title;
            lblTitle.Dock = DockStyle.Top;
            lblTitle.Height = 52;
            lblTitle.TextAlign = ContentAlignment.MiddleLeft;
            lblTitle.Padding = new Padding(18, 0, 0, 0);
            lblTitle.Font = new Font("Microsoft YaHei UI", 12F, FontStyle.Bold);
            lblTitle.ForeColor = isError ? Color.FromArgb(0xef, 0x44, 0x44) : Color.FromArgb(0x22, 0xc5, 0x5e);
            Controls.Add(lblTitle);

            Label lblMsg = new Label();
            lblMsg.Text = message;
            lblMsg.Dock = DockStyle.Top;
            lblMsg.AutoSize = false;
            lblMsg.Height = 74;
            lblMsg.Padding = new Padding(18, 0, 18, 0);
            lblMsg.ForeColor = Color.FromArgb(0xe6, 0xed, 0xf5);
            Controls.Add(lblMsg);
            lblMsg.BringToFront();

            TextBox tb = new TextBox();
            tb.Multiline = true;
            tb.ReadOnly = true;
            tb.ScrollBars = ScrollBars.Vertical;
            tb.WordWrap = true;
            tb.Dock = DockStyle.Fill;
            tb.BackColor = Color.FromArgb(0x13, 0x18, 0x21);
            tb.ForeColor = Color.FromArgb(0xcbd5e1);
            tb.BorderStyle = BorderStyle.FixedSingle;
            tb.Font = new Font("Microsoft YaHei UI", 8.5F);
            tb.Text = details;
            Panel textPanel = new Panel();
            textPanel.Dock = DockStyle.Fill;
            textPanel.Padding = new Padding(16, 4, 16, 8);
            textPanel.BackColor = Color.FromArgb(0x16, 0x1a, 0x22);
            textPanel.Controls.Add(tb);
            Controls.Add(textPanel);

            FlowLayoutPanel flow = new FlowLayoutPanel();
            flow.Dock = DockStyle.Bottom;
            flow.Height = 56;
            flow.FlowDirection = FlowDirection.RightToLeft;
            flow.Padding = new Padding(12, 10, 12, 6);
            flow.BackColor = Color.FromArgb(0x16, 0x1a, 0x22);
            Button btnClose = DialogButton("关闭", Color.FromArgb(0x25, 0x2d, 0x3d), Color.FromArgb(0xe6, 0xed, 0xf5));
            btnClose.DialogResult = DialogResult.Cancel;
            flow.Controls.Add(btnClose);
            if (isError)
            {
                Button btnLogs = DialogButton("打开日志目录", Color.FromArgb(0x25, 0x2d, 0x3d), Color.FromArgb(0xe6, 0xed, 0xf5));
                btnLogs.Click += delegate { try { PluginOps.EnsureDir(InstallLog.LogsDirectory(localDataDir)); PluginOps.OpenFolder(InstallLog.LogsDirectory(localDataDir)); } catch { } };
                flow.Controls.Add(btnLogs);
                Button btnCopy = DialogButton("复制诊断报告", Color.FromArgb(0x25, 0x2d, 0x3d), Color.FromArgb(0xe6, 0xed, 0xf5));
                btnCopy.Click += delegate
                {
                    try
                    {
                        PluginInspect ins = inspectProvider == null ? null : inspectProvider();
                        string report = PluginOps.BuildDiagnosticReport(localDataDir, ins, lastMessageProvider == null ? "" : lastMessageProvider());
                        Clipboard.SetText(report);
                        MessageBox.Show(this, "已复制脱敏诊断报告到剪贴板。", "TS3 ScreenShare", MessageBoxButtons.OK, MessageBoxIcon.Information);
                    }
                    catch (Exception ex) { MessageBox.Show(this, "复制失败：" + ex.Message, "TS3 ScreenShare", MessageBoxButtons.OK, MessageBoxIcon.Warning); }
                };
                flow.Controls.Add(btnCopy);
                Button btnRetry = DialogButton("重新尝试", Color.FromArgb(0x2f, 0x6f, 0xed), Color.White);
                btnRetry.DialogResult = DialogResult.Retry;
                flow.Controls.Add(btnRetry);
            }
            Controls.Add(flow);
            AcceptButton = btnClose;
            CancelButton = btnClose;
        }

        private static Button DialogButton(string text, Color back, Color fore)
        {
            Button b = new Button();
            b.Text = text;
            b.AutoSize = true;
            b.MinimumSize = new Size(104, 32);
            b.FlatStyle = FlatStyle.Flat;
            b.UseVisualStyleBackColor = false;
            b.BackColor = back;
            b.ForeColor = fore;
            b.FlatAppearance.BorderColor = Color.FromArgb(0x2a, 0x33, 0x45);
            b.Margin = new Padding(6, 0, 0, 0);
            return b;
        }
    }

    internal sealed class LogViewerForm : Form
    {
        private readonly string _localDataDir;
        private readonly Func<PluginInspect> _inspectProvider;
        private readonly string _lastMessage;
        private TextBox _tb;

        public LogViewerForm(string localDataDir, Func<PluginInspect> inspectProvider, string lastMessage)
        {
            _localDataDir = localDataDir;
            _inspectProvider = inspectProvider;
            _lastMessage = lastMessage;
            Text = "TS3 ScreenShare - 日志";
            StartPosition = FormStartPosition.CenterParent;
            ClientSize = new Size(760, 520);
            BackColor = Color.FromArgb(0x16, 0x1a, 0x22);
            ForeColor = Color.FromArgb(0xe6, 0xed, 0xf5);
            Font = new Font("Microsoft YaHei UI", 9F);
            AutoScaleMode = AutoScaleMode.Font;
            try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }
            Label lbl = new Label();
            lbl.Text = "安装维护日志（仅保存在本机：" + InstallLog.LogsDirectory(localDataDir) + "）";
            lbl.Dock = DockStyle.Top;
            lbl.Height = 44;
            lbl.TextAlign = ContentAlignment.MiddleLeft;
            lbl.Padding = new Padding(14, 0, 0, 0);
            lbl.ForeColor = Color.FromArgb(0x94, 0xa3, 0xb8);
            Controls.Add(lbl);
            _tb = new TextBox();
            _tb.Multiline = true;
            _tb.ReadOnly = true;
            _tb.ScrollBars = ScrollBars.Both;
            _tb.WordWrap = false;
            _tb.Dock = DockStyle.Fill;
            _tb.BackColor = Color.FromArgb(0x13, 0x18, 0x21);
            _tb.ForeColor = Color.FromArgb(0xcbd5e1);
            _tb.Font = new Font("Consolas", 9F);
            Panel p = new Panel();
            p.Dock = DockStyle.Fill;
            p.Padding = new Padding(14, 0, 14, 8);
            p.BackColor = Color.FromArgb(0x16, 0x1a, 0x22);
            p.Controls.Add(_tb);
            Controls.Add(p);
            FlowLayoutPanel flow = new FlowLayoutPanel();
            flow.Dock = DockStyle.Bottom;
            flow.Height = 56;
            flow.FlowDirection = FlowDirection.RightToLeft;
            flow.Padding = new Padding(12, 10, 12, 6);
            flow.BackColor = Color.FromArgb(0x16, 0x1a, 0x22);
            Button btnClose = new Button();
            btnClose.Text = "关闭"; btnClose.AutoSize = true; btnClose.MinimumSize = new Size(104, 32);
            btnClose.FlatStyle = FlatStyle.Flat; btnClose.BackColor = Color.FromArgb(0x25, 0x2d, 0x3d); btnClose.ForeColor = Color.FromArgb(0xe6, 0xed, 0xf5);
            btnClose.DialogResult = DialogResult.Cancel;
            flow.Controls.Add(btnClose);
            Button btnLogs = new Button();
            btnLogs.Text = "打开日志目录"; btnLogs.AutoSize = true; btnLogs.MinimumSize = new Size(120, 32);
            btnLogs.FlatStyle = FlatStyle.Flat; btnLogs.BackColor = Color.FromArgb(0x25, 0x2d, 0x3d); btnLogs.ForeColor = Color.FromArgb(0xe6, 0xed, 0xf5);
            btnLogs.Click += delegate { try { PluginOps.OpenFolder(InstallLog.LogsDirectory(_localDataDir)); } catch { } };
            flow.Controls.Add(btnLogs);
            Button btnCopy = new Button();
            btnCopy.Text = "复制诊断报告"; btnCopy.AutoSize = true; btnCopy.MinimumSize = new Size(120, 32);
            btnCopy.FlatStyle = FlatStyle.Flat; btnCopy.BackColor = Color.FromArgb(0x25, 0x2d, 0x3d); btnCopy.ForeColor = Color.FromArgb(0xe6, 0xed, 0xf5);
            btnCopy.Click += delegate
            {
                try
                {
                    PluginInspect ins = _inspectProvider == null ? null : _inspectProvider();
                    Clipboard.SetText(PluginOps.BuildDiagnosticReport(_localDataDir, ins, _lastMessage));
                    MessageBox.Show(this, "已复制脱敏诊断报告到剪贴板。", "TS3 ScreenShare", MessageBoxButtons.OK, MessageBoxIcon.Information);
                }
                catch (Exception ex) { MessageBox.Show(this, "复制失败：" + ex.Message, "TS3 ScreenShare", MessageBoxButtons.OK, MessageBoxIcon.Warning); }
            };
            flow.Controls.Add(btnCopy);
            Controls.Add(flow);
            AcceptButton = btnClose;
            CancelButton = btnClose;
            string text = "";
            try
            {
                if (!string.IsNullOrEmpty(InstallLog.CurrentLogFile) && File.Exists(InstallLog.CurrentLogFile))
                    text = File.ReadAllText(InstallLog.CurrentLogFile, Encoding.UTF8);
            }
            catch { }
            if (text.Length > 400000) text = text.Substring(text.Length - 400000);
            _tb.Text = text;
            _tb.SelectionStart = _tb.Text.Length;
            _tb.ScrollToCaret();
        }
    }
}
