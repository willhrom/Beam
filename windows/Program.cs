// Beam for Windows: a tray app that keeps the Beam web app running in the background,
// so other devices can send to this PC at any time. Files are saved to Downloads, or a folder picked in Settings.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO.Pipes;
using System.Linq;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Security.Cryptography.X509Certificates;
using Windows.Management.Deployment;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using CommunityToolkit.WinUI.Notifications;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using Microsoft.Win32;

namespace Beam
{
    static class Program
    {
        /// <summary>Unexpected errors go to %LOCALAPPDATA%\Beam\errors.log (kept small) instead of closing Beam.</summary>
        internal static void CrashLog(string kind, Exception e)
        {
            try
            {
                var dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Beam");
                Directory.CreateDirectory(dir);
                var log = Path.Combine(dir, "errors.log");
                if (File.Exists(log) && new FileInfo(log).Length > 256 * 1024) File.Delete(log);
                File.AppendAllText(log, $"{DateTime.Now:yyyy-MM-dd HH:mm:ss} [{kind}] {e}{Environment.NewLine}{Environment.NewLine}");
            }
            catch { }
        }

        public const string Server = "__BEAM_URL__";
        public const string Repo = "__REPO__";

        [STAThread]
        static void Main(string[] args)
        {
            if (Array.Exists(args, a => a == "--uninstall")) { Installer.Uninstall(); return; }
            // Opened from Downloads (or anywhere else)? Install into the user's Programs folder and run from there.
            if (!Installer.IsInstalledCopy && !Array.Exists(args, a => a == "--portable"))
            {
                if (Installer.Install(args)) return;
            }
            // "Send with Beam" from Explorer runs: Beam.exe --send <file> [<file> ...]
            var files = new List<string>();
            int si = Array.IndexOf(args, "--send");
            if (si >= 0) for (int i = si + 1; i < args.Length; i++) if (File.Exists(args[i]) || Directory.Exists(args[i])) files.Add(Path.GetFullPath(args[i]));
            // Opened from the Windows Share window: collect what was shared.
            string shareText = null;
            var shared = ShareMenu.ReadActivation();
            if (shared != null) { files.AddRange(shared.Value.files); shareText = shared.Value.text; }

            bool updated = Array.Exists(args, a => a == "--updated");
            var mutex = new Mutex(true, "Beam.SingleInstance", out bool first);
            // After an update, the old version is still closing: wait for it to let go.
            for (int i = 0; updated && !first && i < 60; i++)
            {
                Thread.Sleep(250);
                mutex.Dispose();
                mutex = new Mutex(true, "Beam.SingleInstance", out first);
            }
            using var showSignal = new EventWaitHandle(false, EventResetMode.AutoReset, "Beam.ShowWindow");
            bool menuLaunch = Array.Exists(args, a => a.Equals("-ExplorerMenu", StringComparison.OrdinalIgnoreCase) || a.Equals("-Embedding", StringComparison.OrdinalIgnoreCase));
            if (!first && menuLaunch)
            {
                // Windows started this copy to answer "Send with Beam" in the Windows 11 right-click menu, but Beam
                // is already running. Answer Windows here and pass the files to the running Beam; quitting straight
                // away would leave Explorer waiting for an answer that never comes (so nothing would open).
                ExplorerMenu.Log("menu launch while Beam is running: forwarding");
                ExplorerMenu.ServeAndForward();
                return;
            }
            if (!first)
            {
                // Beam is already running: hand it the files (if any) and bring its window up.
                if (files.Count > 0 || shareText != null)
                {
                    AllowSetForegroundWindow(-1); // let the running Beam bring its "Send to…" card to the front
                    // Right-clicking several files starts one Beam.exe per file, all at once. The first one may
                    // still be starting up (no pipe yet), so keep trying for a while instead of giving up.
                    if (!HandOff(files, shareText, 20000)) showSignal.Set(); // couldn't hand it over: at least bring Beam up
                }
                else showSignal.Set(); // opened from the Start menu: show Beam's window
                return;
            }

            // An unexpected error in one place shouldn't take the whole tray app down: note it and carry on.
            Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
            Application.ThreadException += (_, ev) => CrashLog("ui", ev.Exception);
            AppDomain.CurrentDomain.UnhandledException += (_, ev) => CrashLog("fatal", ev.ExceptionObject as Exception);
            System.Threading.Tasks.TaskScheduler.UnobservedTaskException += (_, ev) => { CrashLog("task", ev.Exception); ev.SetObserved(); };
            Application.SetHighDpiMode(HighDpiMode.PerMonitorV2);
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            // Started by Windows to answer the right-click menu (Beam wasn't running): stay in the tray.
            if (menuLaunch) ExplorerMenu.Log("menu launch: starting Beam in the tray");
            bool background = menuLaunch || Array.Exists(args, a => a == "--background") || ToastNotificationManagerCompat.WasCurrentProcessToastActivated();
            if (updated) Updater.CleanUp();
            // Something to send: just the "Send to…" card, not Beam's window.
            var form = new MainForm(!background && files.Count == 0 && shareText == null);
            if (files.Count > 0 || shareText != null) form.QueueShare(files, shareText);
            // Serve "Send with Beam" in the Windows 11 right-click menu (needs the identity package).
            ExplorerMenu.Start(form);
            if (Array.Exists(args, a => a == "--installed"))
                form.Balloon("Beam is installed", "Find it in the Start menu. It also starts with Windows and lives here in the tray.");
            new Thread(() =>
            {
                while (showSignal.WaitOne())
                {
                    try { form.BeginInvoke(new Action(form.ShowMain)); } catch { }
                }
            }) { IsBackground = true }.Start();
            Application.Run(new ApplicationContext());
            GC.KeepAlive(mutex);
        }

        /// <summary>Gives files (and/or shared text) to the Beam that's already running, through its pipe.</summary>
        internal static bool HandOff(List<string> files, string text, int waitMs)
        {
            // Right-clicking several files starts one Beam.exe per file, all at once. The first one may
            // still be starting up (no pipe yet), so keep trying for a while instead of giving up.
            var until = Environment.TickCount64 + waitMs;
            while (Environment.TickCount64 < until)
            {
                try
                {
                    using var pipe = new NamedPipeClientStream(".", MainForm.PipeName, PipeDirection.Out);
                    pipe.Connect(2000);
                    using var w = new StreamWriter(pipe);
                    foreach (var f in files) w.WriteLine(f);
                    if (text != null) w.WriteLine("TEXT\t" + Convert.ToBase64String(Encoding.UTF8.GetBytes(text)));
                    return true;
                }
                catch { Thread.Sleep(250); }
            }
            return false;
        }

        [DllImport("user32.dll")]
        static extern bool AllowSetForegroundWindow(int processId);
    }

    /// What this PC is, from its firmware (SMBIOS): the case type (tower, all-in-one, mini PC, laptop,
    /// tablet) and the model name ("Surface Laptop 5", "OptiPlex 7090"). Windows' System Information reads the same table.
    static class Machine
    {
        [DllImport("kernel32.dll")] static extern uint GetSystemFirmwareTable(uint provider, uint id, byte[] buf, uint size);
        static bool loaded;
        static int chassis = -1;
        static string maker = "", product = "", version = "";

        static void Load()
        {
            if (loaded) return;
            loaded = true;
            try
            {
                const uint RSMB = 0x52534D42; // "RSMB": the raw SMBIOS table
                uint n = GetSystemFirmwareTable(RSMB, 0, null, 0);
                if (n < 8) return;
                var buf = new byte[n];
                if (GetSystemFirmwareTable(RSMB, 0, buf, n) != n) return;
                int end = Math.Min(8 + BitConverter.ToInt32(buf, 4), buf.Length), p = 8;
                while (p + 4 <= end)
                {
                    int type = buf[p], hl = buf[p + 1];
                    if (hl < 4 || p + hl > end) break;
                    // After each record's fixed part come its strings, each ending in a zero byte, then one more zero
                    // (or just two zeros when there are none).
                    var strings = new List<string>();
                    int q = p + hl;
                    if (q + 1 < end && buf[q] == 0 && buf[q + 1] == 0) q += 2;
                    else
                        while (q < end)
                        {
                            int s0 = q;
                            while (q < end && buf[q] != 0) q++;
                            if (q == s0) { q++; break; }
                            strings.Add(Encoding.ASCII.GetString(buf, s0, q - s0).Trim());
                            q++;
                        }
                    string Str(int i) => i >= 1 && i <= strings.Count ? strings[i - 1] : "";
                    if (type == 1 && hl > 6) { maker = Str(buf[p + 4]); product = Str(buf[p + 5]); version = Str(buf[p + 6]); }
                    if (type == 3 && hl > 5 && chassis < 0) chassis = buf[p + 5] & 0x7F;
                    if (type == 127) break;
                    p = q;
                }
            }
            catch { }
        }

        /// laptop, tablet, allinone, mini, tower or desktop.
        public static string Form()
        {
            Load();
            switch (chassis)
            {
                case 8: case 9: case 10: case 14: case 31: return "laptop";  // portable, laptop, notebook, sub-notebook, convertible
                case 30: case 32: return "tablet";                           // tablet, detachable (Surface Pro)
                case 13: return "allinone";
                case 15: case 16: case 35: case 36: return "mini";           // space-saving, lunch box, mini PC, stick PC
                case 6: case 7: case 17: case 23: return "tower";            // mini tower, tower, main server chassis, rack
                case 3: case 4: case 5: return HasBattery() ? "laptop" : "desktop";
            }
            return HasBattery() ? "laptop" : "desktop"; // unknown case type (e.g. a virtual machine)
        }

        /// The maker ("LENOVO", "Dell Inc.", "Razer"...), or "" when the firmware only has a placeholder.
        public static string Maker()
        {
            Load();
            var junk = new[] { "system manufacturer", "to be filled by o.e.m.", "default string", "o.e.m.", "" };
            if (junk.Any(j => maker.Equals(j, StringComparison.OrdinalIgnoreCase))) return "";
            var clean = new string(maker.Where(ch => char.IsLetterOrDigit(ch) || " (),.-".IndexOf(ch) >= 0).ToArray()).Trim();
            return clean.Length > 40 ? clean.Substring(0, 40) : clean;
        }

        /// The model name, or "" when the firmware only has a placeholder.
        public static string Model()
        {
            Load();
            // Lenovo keeps the friendly name ("ThinkPad X1 Carbon Gen 11") in the version field.
            string m = maker.IndexOf("lenovo", StringComparison.OrdinalIgnoreCase) >= 0 && version.Length > 0 ? version : product;
            var junk = new[] { "system product name", "to be filled by o.e.m.", "default string", "all series", "not applicable", "none", "x.x", "type1productconfigid" };
            if (m.Length == 0 || junk.Any(j => m.Equals(j, StringComparison.OrdinalIgnoreCase))) return "";
            if (System.Text.RegularExpressions.Regex.IsMatch(m, "^[A-Z0-9-]{6,}$")) return ""; // a part number, not a name
            var clean = new string(m.Where(ch => char.IsLetterOrDigit(ch) || " (),.-".IndexOf(ch) >= 0).ToArray()).Trim();
            return clean.Length > 40 ? clean.Substring(0, 40) : clean;
        }

        static bool HasBattery()
        {
            try { return Power.GetSystemPowerStatus(out var st) && st.BatteryFlag != 128 && st.BatteryFlag != 255; }
            catch { return false; }
        }
    }

    static class Power
    {
        [StructLayout(LayoutKind.Sequential)]
        public struct SYSTEM_POWER_STATUS { public byte ACLineStatus, BatteryFlag, BatteryLifePercent, SystemStatusFlag; public int BatteryLifeTime, BatteryFullLifeTime; }
        [DllImport("kernel32.dll")] public static extern bool GetSystemPowerStatus(out SYSTEM_POWER_STATUS s);
    }

    sealed class MainForm : Form
    {
        readonly WebView2 web = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = Color.FromArgb(15, 22, 38) };
        readonly NotifyIcon tray = new NotifyIcon();
        readonly ToolStripMenuItem startupItem = new ToolStripMenuItem("Start with Windows");
        readonly Dictionary<string, (FileStream stream, string path)> saves = new();
        readonly HashSet<string> savedPaths = new(StringComparer.OrdinalIgnoreCase);
        readonly Queue<string> savedOrder = new();
        /// Remembers a file Beam saved (so "Show in folder" may open it), keeping only the latest 2,000.
        void RememberSaved(string full)
        {
            if (!savedPaths.Add(full)) return;
            savedOrder.Enqueue(full);
            while (savedOrder.Count > 2000) savedPaths.Remove(savedOrder.Dequeue());
        }
        // Files and folders handed to the page this session: only these can be kept for a restart.
        readonly HashSet<string> handed = new(StringComparer.OrdinalIgnoreCase);
        readonly Uri server = new Uri(Program.Server);
        /// <summary>Where the window's own copy of Beam's screens is shown from. A reserved name that never exists
        /// on the internet: every request to it is answered by Beam itself, from the files built into the app.</summary>
        static readonly Uri local = new Uri("https://beam-app.example");
        bool usingLocal;
        bool online, quitting, pageReady;
        public bool Busy;
        public bool SignedIn;
        public List<DeviceInfo> Devices = new();
        SharePicker picker;
        readonly ProgressPopup popup = new ProgressPopup();
        readonly DropFolders drops = new DropFolders();
        readonly SyncFolders syncer = new SyncFolders();
        readonly Dictionary<string, (string sid, string rel, string final, long mtime, long ctime)> syncSaves = new();
        readonly Updater updater;
        readonly ToolStripMenuItem updateItem = new ToolStripMenuItem("Check for updates");
        readonly ToolStripMenuItem shareItem = new ToolStripMenuItem("Add Beam to the Share and right-click menus") { Visible = false };
        readonly ToolStripMenuItem repairItem = new ToolStripMenuItem("Repair Share menu") { Visible = false };
        CoreWebView2Environment env;
        readonly List<string> shareQueue = new();
        System.Windows.Forms.Timer shareTimer;
        public const string PipeName = "Beam.SendFiles";

        const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";

        public MainForm(bool showNow)
        {
            Text = "Beam";
            ClientSize = new Size(440, 680);
            MinimumSize = new Size(360, 500);
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Color.FromArgb(15, 22, 38);
            Icon = LoadIcon();
            ShowInTaskbar = true;
            Controls.Add(web);

            tray.Icon = Icon;
            tray.Text = "Beam — connecting…";
            tray.Visible = true;
            tray.DoubleClick += (s, e) => ShowMain();
            tray.MouseClick += (s, e) => { if (e.Button == MouseButtons.Left) ShowMain(); };
            var menu = new ContextMenuStrip();
            menu.Items.Add("Open Beam", null, (s, e) => ShowMain());
            menu.Items.Add(new ToolStripSeparator());
            startupItem.Click += (s, e) => SetStartup(!startupItem.Checked);
            menu.Items.Add(startupItem);
            menu.Items.Add("Reload", null, (s, e) => web.CoreWebView2?.Reload());
            updateItem.Click += (s, e) => updater.CheckNow(true);
            // Drop folders: hand new files to the page as real file handles (like Explorer shares).
            drops.Ready = () => pageReady && env != null && web.CoreWebView2 != null;
            drops.Report = json => Js($"beamNative.dropFolders({json})");
            drops.Send = (to, batch, folder, paths) =>
            {
                var handles = new List<object>();
                foreach (var p in paths) { try { handles.Add(env.CreateWebFileSystemFileHandle(p, CoreWebView2FileSystemHandlePermission.ReadOnly)); } catch { } }
                var msg = JsonSerializer.Serialize(new { op = "dropSend", to, batch, folder });
                if (handles.Count > 0) web.CoreWebView2.PostWebMessageAsJson(msg, handles);
                else drops.Done(batch, "failed");
            };
            drops.Start();
            // Synced folders: same idea, with each file's place inside the folder and when it changed.
            syncer.Ready = drops.Ready;
            syncer.Report = json => Js($"beamNative.syncs({json})");
            syncer.Send = (to, batch, sid, files) =>
            {
                var handles = new List<object>();
                var meta = new List<object>();
                foreach (var f in files)
                {
                    try { handles.Add(env.CreateWebFileSystemFileHandle(f.full, CoreWebView2FileSystemHandlePermission.ReadOnly)); meta.Add(new { path = f.dir, mtime = f.mtime, ctime = f.ctime }); } catch { }
                }
                var msg = JsonSerializer.Serialize(new { op = "syncSend", to, batch, sync = sid, meta });
                if (handles.Count > 0) web.CoreWebView2.PostWebMessageAsJson(msg, handles);
                else syncer.Done(batch, "failed");
            };
            syncer.Start();
            menu.Items.Add(updateItem);
            shareItem.Click += (s, e) => AddToShareMenu(true);
            menu.Items.Add(shareItem);
            repairItem.Click += (s, e) => RepairShareMenu();
            menu.Items.Add(repairItem);
            menu.Items.Add(new ToolStripMenuItem("Version 1.0." + Updater.Current) { Enabled = false });
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("Quit Beam", null, (s, e) => Quit());
            tray.ContextMenuStrip = menu;

            // First run: start with Windows by default, so Beam is always ready to receive.
            using (var k = Registry.CurrentUser.CreateSubKey(@"Software\Beam"))
            {
                if (k.GetValue("launchedBefore") == null)
                {
                    k.SetValue("launchedBefore", 1);
                    SetStartup(true);
                }
            }
            if (IsStartup()) SetStartup(true); // keep the path current if the exe moved
            startupItem.Checked = IsStartup();
            InstallExplorerMenus();
            StartPipeServer();
            ListenForQuit();
            popup.Clicked += ShowMain;
            updater = new Updater(this);
            updater.Start();
            var shareCheck = new System.Windows.Forms.Timer { Interval = 4000 };
            shareCheck.Tick += (s, e) => { shareCheck.Stop(); shareCheck.Dispose(); CheckShareMenu(); };
            shareCheck.Start();

            // Create the window handles without showing it, so the page loads in the background.
            CreateHandle();
            _ = web.Handle;
            ToastNotificationManagerCompat.OnActivated += OnToast;
            _ = InitWeb();
            if (showNow) ShowMain();
        }

        static Icon LoadIcon()
        {
            using var s = typeof(MainForm).Assembly.GetManifestResourceStream("Beam.beam.ico");
            return s != null ? new Icon(s) : SystemIcons.Application;
        }

        /// <summary>This PC's IPv4 addresses on its local networks, the ones with a router first.</summary>
        static List<string> LanAddresses()
        {
            var first = new List<string>();
            var rest = new List<string>();
            try
            {
                foreach (var n in System.Net.NetworkInformation.NetworkInterface.GetAllNetworkInterfaces())
                {
                    if (n.OperationalStatus != System.Net.NetworkInformation.OperationalStatus.Up || n.NetworkInterfaceType == System.Net.NetworkInformation.NetworkInterfaceType.Loopback) continue;
                    try
                    {
                        var props = n.GetIPProperties();
                        foreach (var a in props.UnicastAddresses)
                        {
                            if (a.Address.AddressFamily != System.Net.Sockets.AddressFamily.InterNetwork) continue;
                            var ip = a.Address.ToString();
                            if (ip.StartsWith("127.") || ip.StartsWith("169.254.")) continue;
                            (props.GatewayAddresses.Count > 0 ? first : rest).Add(ip);
                        }
                    }
                    catch { }
                }
            }
            catch { }
            first.AddRange(rest);
            return first;
        }

        async Task InitWeb()
        {
            var dataDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Beam", "WebView2");
            var opts = new CoreWebView2EnvironmentOptions
            {
                // Keep the connection alive while the window is hidden.
                AdditionalBrowserArguments = "--disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows"
                    // Use this PC's real local address to connect. By default it's hidden behind a made-up ".local" name
                    // that many networks don't pass along, which pushes transfers onto the relay.
                    + " --disable-features=WebRtcHideLocalIpsWithMdns"
            };
            try
            {
                env = await CoreWebView2Environment.CreateAsync(null, dataDir, opts);
                await web.EnsureCoreWebView2Async(env);
            }
            catch (Exception ex)
            {
                MessageBox.Show("Beam needs the Microsoft Edge WebView2 Runtime, which comes with Windows 10 and 11.\n\n" + ex.Message, "Beam");
                return;
            }
            var core = web.CoreWebView2;
            // Tell the page what this PC is (laptop or desktop) before any of its code runs,
            // so other devices show the right icon.
            try { await core.AddScriptToExecuteOnDocumentCreatedAsync("window.beamForm = " + JsonSerializer.Serialize(Machine.Form()) + "; window.beamModel = " + JsonSerializer.Serialize(Machine.Model()) + "; window.beamMaker = " + JsonSerializer.Serialize(Machine.Maker()) + "; window.beamServer = " + JsonSerializer.Serialize(server.GetLeftPart(UriPartial.Authority)) + ";"); } catch { }
            // Show the screens built into the app (works offline); an app built without them uses the server's.
            usingLocal = LocalPages.Has("index.html");
            if (usingLocal)
            {
                core.AddWebResourceRequestedFilter(local.GetLeftPart(UriPartial.Authority) + "/*", CoreWebView2WebResourceContext.All);
                core.WebResourceRequested += (s, e) =>
                {
                    try { e.Response = LocalPages.Respond(env, e.Request.Uri, server); }
                    catch (Exception ex) { Program.CrashLog("page", ex); }
                };
            }
            core.Settings.AreDevToolsEnabled = false;
            core.Settings.AreDefaultContextMenusEnabled = true;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.IsZoomControlEnabled = false;
            core.WebMessageReceived += OnMessage;
            core.NavigationStarting += (s, e) =>
            {
                if (!IsOurs(e.Uri)) { e.Cancel = true; OpenExternal(e.Uri); }
            };
            core.NewWindowRequested += (s, e) => { e.Handled = true; OpenExternal(e.Uri); };
            core.NavigationCompleted += (s, e) =>
            {
                if (!e.IsSuccess) { RetryLater(); return; }
                pageReady = true;
                if (shareQueue.Count > 0 || shareTextQueue != null) { shareTimer?.Stop(); shareTimer?.Start(); }
            };
            core.ProcessFailed += (s, e) => { pageReady = false; try { core.Reload(); } catch { } };
            core.Navigate(usingLocal ? local.GetLeftPart(UriPartial.Authority) + "/index.html?app=windows" : Program.Server + "/?app=windows");
        }

        /// <summary>Beam's own server. Only it may talk to the app (save keys, files, settings…).</summary>
        /// <summary>Beam's own page: the copy built into the app, or (for an app built without one) the server's.</summary>
        bool IsServer(string uri)
        {
            var page = usingLocal ? local : server;
            return Uri.TryCreate(uri, UriKind.Absolute, out var u) && u.Scheme == page.Scheme && u.Host == page.Host && u.Port == page.Port;
        }

        /// <summary>What the window may show: Beam's page, plus downloads Beam makes itself (blob:) and blank pages.
        /// Never data: pages, which could otherwise run their own script inside Beam's window.</summary>
        bool IsOurs(string uri) =>
            uri.StartsWith("blob:" + (usingLocal ? local : server).GetLeftPart(UriPartial.Authority) + "/", StringComparison.OrdinalIgnoreCase) || uri == "about:blank" || IsServer(uri);

        static void OpenExternal(string uri)
        {
            if (Uri.TryCreate(uri, UriKind.Absolute, out var u) && (u.Scheme == "http" || u.Scheme == "https" || u.Scheme == "mailto"))
                Process.Start(new ProcessStartInfo(u.AbsoluteUri) { UseShellExecute = true })?.Dispose();
        }

        void RetryLater()
        {
            var t = new System.Windows.Forms.Timer { Interval = 5000 };
            t.Tick += (s, e) => { t.Stop(); t.Dispose(); if (!online) web.CoreWebView2?.Reload(); };
            t.Start();
        }

        // Another copy of Beam (the installer, or Uninstall) asks this one to close.
        void ListenForQuit()
        {
            new Thread(() =>
            {
                using var ev = new EventWaitHandle(false, EventResetMode.AutoReset, Installer.QuitEvent);
                ev.WaitOne();
                try { BeginInvoke(new Action(Quit)); } catch { Environment.Exit(0); }
            }) { IsBackground = true }.Start();
        }

        // ---------- the Windows Share window ----------
        void CheckShareMenu()
        {
            ExplorerMenu.Log($"share check: installed={Installer.IsInstalledCopy} packageInApp={ShareMenu.Available} os={Environment.OSVersion.Version}");
            if (!Installer.IsInstalledCopy || !ShareMenu.Available) return;
            ShareMenu.PlaceIcons(); // also repairs the icons for copies registered before they were placed
            var state = ShareMenu.State();
            ExplorerMenu.Log("share check: package is " + state);
            shareItem.Visible = state == ShareMenu.Status.Missing;
            repairItem.Visible = true; // always offered, so the top-level right-click entry can be re-set up by hand
            if (state == ShareMenu.Status.Current) return;
            if (state == ShareMenu.Status.Outdated)
            {
                using var rk = Registry.CurrentUser.CreateSubKey(@"Software\Beam");
                // We already asked Windows for this version and Beam has restarted since, but it's still not in
                // place: Windows is stuck on an older copy. Repair rather than piling another update on top.
                if ((rk.GetValue("shareRequested") as string) == ShareMenu.PackageVersionText) { OfferRepair(); return; }
                AddToShareMenu(false); // already trusted: update quietly
                return;
            }
            using var k = Registry.CurrentUser.CreateSubKey(@"Software\Beam");
            if (k.GetValue("shareMenuAsked") != null) return;
            k.SetValue("shareMenuAsked", 1);
            ShowMain();
            var answer = MessageBox.Show(this,
                "Add Beam to the Windows Share and right-click menus?\n\nYou'll be able to send photos, videos and files to your devices straight from the Share button in Photos and other apps, and with \"Send with Beam\" at the top of File Explorer's right-click menu.\n\nWindows will ask for permission once.",
                "Beam", MessageBoxButtons.YesNo, MessageBoxIcon.Question);
            if (answer == DialogResult.Yes) AddToShareMenu(true);
        }

        async void AddToShareMenu(bool askPermission)
        {
            shareItem.Enabled = false;
            string error;
            try { error = await ShareMenu.Register(askPermission); }
            catch (Exception e) { Program.CrashLog("share", e); error = e.Message; }
            shareItem.Enabled = true;
            shareItem.Visible = ShareMenu.State() == ShareMenu.Status.Missing;
            if (ShareMenu.NeedsRepair) { OfferRepair(); return; }
            if (!askPermission) return;
            if (error == null) Balloon("Beam is in the Share menu", "In Photos or File Explorer, choose Share, then Beam. \"Send with Beam\" joins the right-click menu the next time Beam starts.");
            else Balloon("Couldn't add Beam to the Share menu", error);
        }

        /// Windows is stuck on an old copy of the Share package. Ask once per version (it needs admin), and keep
        /// "Repair Share menu" in the tray menu for later.
        void OfferRepair()
        {
            repairItem.Visible = true;
            using var k = Registry.CurrentUser.CreateSubKey(@"Software\Beam");
            if ((k.GetValue("shareRepairAsked") as string) == ShareMenu.PackageVersionText) return;
            k.SetValue("shareRepairAsked", ShareMenu.PackageVersionText);
            ShowMain();
            var answer = MessageBox.Show(this,
                "Beam's Share menu needs a quick repair.\n\nWindows is holding on to an old, half-installed copy of it, which stops the newest one from installing. Beam can clear it out and set the Share menu up fresh.\n\nWindows will ask for permission once.",
                "Beam", MessageBoxButtons.YesNo, MessageBoxIcon.Information);
            if (answer == DialogResult.Yes) RepairShareMenu();
        }

        async void RepairShareMenu()
        {
            repairItem.Enabled = false;
            string error;
            try { error = await ShareMenu.Repair(); }
            catch (Exception e) { Program.CrashLog("repair", e); error = e.Message; }
            repairItem.Enabled = true;
            var state = ShareMenu.State();
            shareItem.Visible = state == ShareMenu.Status.Missing;
            if (error == null && state == ShareMenu.Status.Current)
                Balloon("Share menu repaired", "Beam is back in the Share and right-click menus.");
            else
                Balloon("Couldn't finish the repair", (error ?? "The Share menu will finish setting up the next time Beam starts.") + " You can try again from the Beam icon in the tray.");
        }

        // ---------- "Send with Beam" from File Explorer ----------
        void InstallExplorerMenus()
        {
            var exe = Environment.ProcessPath;
            try
            {
                // Right-click a file → "Send with Beam" (Windows 11: under "Show more options")
                using (var k = Registry.CurrentUser.CreateSubKey(@"Software\Classes\*\shell\Beam"))
                {
                    k.SetValue("", "Send with Beam");
                    k.SetValue("Icon", $"\"{exe}\",0");
                    using var c = k.CreateSubKey("command");
                    c.SetValue("", $"\"{exe}\" --send \"%1\"");
                }
            }
            catch { }
            try
            {
                // Right-click a folder → "Send with Beam"
                using (var k = Registry.CurrentUser.CreateSubKey(@"Software\Classes\Directory\shell\Beam"))
                {
                    k.SetValue("", "Send with Beam");
                    k.SetValue("Icon", $"\"{exe}\",0");
                    using var c = k.CreateSubKey("command");
                    c.SetValue("", $"\"{exe}\" --send \"%1\"");
                }
            }
            catch { }
            try
            {
                // Right-click → Send to → Beam (handles many files at once)
                Installer.CreateLink(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.SendTo), "Beam.lnk"), exe, "--send", "Send with Beam");
            }
            catch { }
        }

        void RemoveExplorerMenus()
        {
            try { Registry.CurrentUser.DeleteSubKeyTree(@"Software\Classes\*\shell\Beam", false); } catch { }
            try { Registry.CurrentUser.DeleteSubKeyTree(@"Software\Classes\Directory\shell\Beam", false); } catch { }
            try { File.Delete(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.SendTo), "Beam.lnk")); } catch { }
        }

        // Other launches of Beam.exe (one per file when several are right-clicked) pass their files here.
        void StartPipeServer()
        {
            new Thread(() =>
            {
                while (true)
                {
                    try
                    {
                        var listener = new NamedPipeServerStream(PipeName, PipeDirection.In, NamedPipeServerStream.MaxAllowedServerInstances, PipeTransmissionMode.Byte);
                        listener.WaitForConnection();
                        // Read this caller on its own thread and go straight back to listening for the next.
                        ThreadPool.QueueUserWorkItem(_ => ReadPipe(listener));
                    }
                    catch { Thread.Sleep(500); }
                }
            }) { IsBackground = true }.Start();
        }

        void ReadPipe(NamedPipeServerStream pipe)
        {
            try
            {
                using var _ = pipe;
                using var r = new StreamReader(pipe);
                var got = new List<string>();
                string line;
                string text = null;
                while ((line = r.ReadLine()) != null)
                {
                    if (line.StartsWith("TEXT\t"))
                    {
                        try { text = Encoding.UTF8.GetString(Convert.FromBase64String(line.Substring(5))); } catch { }
                    }
                    else if (File.Exists(line) || Directory.Exists(line)) got.Add(line);
                }
                if (got.Count > 0 || text != null) BeginInvoke(new Action(() => QueueShare(got, text)));
            }
            catch { }
        }

        // Collect files for a moment (Explorer may launch us once per file), then hand them to the page.
        string shareTextQueue;

        public void QueueShare(IEnumerable<string> paths, string text = null)
        {
            foreach (var p in paths) if (!shareQueue.Contains(p)) shareQueue.Add(p);
            if (!string.IsNullOrWhiteSpace(text)) shareTextQueue = shareTextQueue == null ? text : shareTextQueue + "\n" + text;
            if (shareTimer == null)
            {
                shareTimer = new System.Windows.Forms.Timer { Interval = 700 };
                shareTimer.Tick += (s, e) => { shareTimer.Stop(); OpenPicker(); };
            }
            shareTimer.Stop();
            shareTimer.Start();
        }

        // Things to send arrived (Share window, right-click, Send to): show the small "Send to…" card.
        void OpenPicker()
        {
            if (shareQueue.Count == 0 && shareTextQueue == null) return;
            long bytes = 0;
            foreach (var p in shareQueue) { try { if (File.Exists(p)) bytes += new FileInfo(p).Length; } catch { } }
            string what = shareQueue.Count == 1 ? (Directory.Exists(shareQueue[0]) ? "the folder \"" + Path.GetFileName(shareQueue[0]) + "\"" : Path.GetFileName(shareQueue[0]))
                : shareQueue.Count > 1 ? $"{shareQueue.Count} items"
                : Uri.TryCreate(shareTextQueue?.Trim(), UriKind.Absolute, out var u) && (u.Scheme == "http" || u.Scheme == "https") ? "a link" : "some text";
            if (picker == null || picker.IsDisposed)
            {
                picker = new SharePicker();
                picker.Picked += ids => { FlushShare(ids); };
                picker.Cancelled += () => { shareQueue.Clear(); shareTextQueue = null; };
                picker.OpenBeam += () => { ShowMain(); FlushShare(null); };
            }
            picker.SetWhat(what, bytes > 0 ? FormatSize(bytes) : null);
            picker.SetDevices(Devices, online, SignedIn);
            picker.ShowNearCursor();
        }

        static string FormatSize(long n) =>
            n < 1024 ? n + " B" : n < 1048576 ? (n / 1024) + " KB" : n < 1073741824 ? (n / 1048576.0).ToString("0.0") + " MB" : (n / 1073741824.0).ToString("0.00") + " GB";

        /// <param name="to">The devices picked in the "Send to…" card, or null to choose in Beam's window.</param>
        void FlushShare(List<string> to)
        {
            if (!pageReady || env == null || web.CoreWebView2 == null || (shareQueue.Count == 0 && shareTextQueue == null)) return;
            var handles = new List<object>();
            var paths = new List<string>(); // same order as the handles: where each one is on disk
            foreach (var p in shareQueue)
            {
                try
                {
                    var full = Path.GetFullPath(p);
                    if (Directory.Exists(full)) handles.Add(env.CreateWebFileSystemDirectoryHandle(full, CoreWebView2FileSystemHandlePermission.ReadOnly));
                    else handles.Add(env.CreateWebFileSystemFileHandle(full, CoreWebView2FileSystemHandlePermission.ReadOnly));
                    paths.Add(full);
                    handed.Add(full);
                }
                catch { }
            }
            shareQueue.Clear();
            var msg = JsonSerializer.Serialize(new { op = "share", text = shareTextQueue, to = to != null && to.Count > 0 ? to : null, paths });
            shareTextQueue = null;
            if (handles.Count > 0) web.CoreWebView2.PostWebMessageAsJson(msg, handles);
            else web.CoreWebView2.PostWebMessageAsJson(msg);
        }

        // ---------- window ----------
        public void ShowMain()
        {
            if (!Visible) Show();
            if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
            Activate();
            BringToFront();
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            int dark = 1; // dark title bar
            try { DwmSetWindowAttribute(Handle, 20, ref dark, sizeof(int)); } catch { }
        }

        // Closing the window only hides it; Beam keeps running in the tray.
        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (!quitting && e.CloseReason == CloseReason.UserClosing)
            {
                e.Cancel = true;
                Hide();
                return;
            }
            base.OnFormClosing(e);
        }

        /// <summary>Restart into the freshly installed version.</summary>
        public void RestartForUpdate(string exe)
        {
            var args = "--updated" + (Visible ? "" : " --background");
            try { Process.Start(new ProcessStartInfo(exe, args) { UseShellExecute = false })?.Dispose(); } catch { return; }
            Quit();
        }

        public void Balloon(string title, string text) => tray.ShowBalloonTip(5000, title, text, ToolTipIcon.Info);

        public void Quit()
        {
            quitting = true;
            popup.Hide();
            picker?.Close();
            tray.Visible = false;
            foreach (var s in saves.Values) { try { s.stream.Dispose(); File.Delete(s.path); } catch { } }
            Application.Exit();
            Environment.Exit(0);
        }

        // ---------- start with Windows ----------
        static bool IsStartup()
        {
            using var k = Registry.CurrentUser.OpenSubKey(RunKey);
            return k?.GetValue("Beam") != null;
        }

        void SetStartup(bool on)
        {
            using var k = Registry.CurrentUser.CreateSubKey(RunKey);
            if (on) k.SetValue("Beam", $"\"{Environment.ProcessPath}\" --background");
            else k.DeleteValue("Beam", false);
            startupItem.Checked = on;
        }

        // ---------- bridge from the page ----------
        void OnMessage(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            if (!IsServer(e.Source)) return; // only Beam's own page, never a blob:, data: or other page
            JsonElement d;
            try { d = JsonDocument.Parse(e.WebMessageAsJson).RootElement; } catch { return; }
            string Str(string name) => d.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
            string id = Str("id") ?? "";
            switch (Str("op"))
            {
                case "status":
                    online = d.TryGetProperty("online", out var o) && o.ValueKind == JsonValueKind.True;
                    Busy = d.TryGetProperty("busy", out var bz) && bz.ValueKind == JsonValueKind.True;
                    SignedIn = d.TryGetProperty("signedIn", out var si) && si.ValueKind == JsonValueKind.True;
                    if (d.TryGetProperty("devices", out var dv) && dv.ValueKind == JsonValueKind.Array)
                    {
                        var list = new List<DeviceInfo>();
                        foreach (var x in dv.EnumerateArray())
                            list.Add(new DeviceInfo(x.GetProperty("id").GetString(), x.GetProperty("name").GetString(),
                                x.TryGetProperty("kind", out var kd) ? kd.GetString() : "web", x.TryGetProperty("mine", out var mn) && mn.ValueKind == JsonValueKind.True,
                                x.TryGetProperty("look", out var lk) && lk.ValueKind == JsonValueKind.String ? lk.GetString() : null,
                                x.TryGetProperty("model", out var md) && md.ValueKind == JsonValueKind.String ? md.GetString() : null));
                        Devices = list;
                    }
                    if (picker != null && !picker.IsDisposed) picker.SetDevices(Devices, online, SignedIn);
                    int peers = d.TryGetProperty("peers", out var p) && p.ValueKind == JsonValueKind.Number ? p.GetInt32() : 0;
                    tray.Text = online ? $"Beam — {peers} device{(peers == 1 ? "" : "s")} nearby" : "Beam — connecting…";
                    break;
                case "progress":
                {
                    bool showIt = d.TryGetProperty("show", out var sh) && sh.ValueKind == JsonValueKind.True;
                    double frac = d.TryGetProperty("pct", out var pv) && pv.ValueKind == JsonValueKind.Number ? pv.GetDouble() : 0;
                    int hold = d.TryGetProperty("hold", out var hv) && hv.ValueKind == JsonValueKind.Number ? hv.GetInt32() : 0;
                    // Beam's own window already shows progress when it's in front.
                    bool inFront = Visible && WindowState != FormWindowState.Minimized && Form.ActiveForm == this;
                    popup.Set(showIt && !inFront, Str("title"), Str("detail"), frac, Str("state") ?? "active", Str("dir") ?? "in", hold);
                    break;
                }
                case "notify":
                {
                    bool request = d.TryGetProperty("actions", out var a) && a.ValueKind == JsonValueKind.True;
                    bool front = Visible && WindowState != FormWindowState.Minimized && Form.ActiveForm == this;
                    if (request && !front)
                        // Beam's own drop-down card, with buttons that are always visible.
                        RequestCard.ShowFor(Str("tag") ?? "", Str("title") ?? "Beam", Str("body") ?? "",
                            new RequestCard.Info
                            {
                                From = Str("from"), Device = Str("device"), What = Str("what"), Kind = Str("kind"), Size = Str("size"),
                                Count = d.TryGetProperty("count", out var reqCount) && reqCount.ValueKind == JsonValueKind.Number ? reqCount.GetInt32() : 0,
                                Mine = d.TryGetProperty("mine", out var reqMine) && reqMine.ValueKind == JsonValueKind.True,
                            },
                            (tag, what) => Js($"beamNative.action({Q(tag)}, {Q(what)})"), ShowMain);
                    else if (!request)
                        Notify(Str("tag") ?? "", Str("title") ?? "Beam", Str("body") ?? "", false);
                    break;
                }
                case "unnotify":
                    try { ToastNotificationManagerCompat.History.Remove(Short(Str("tag") ?? "")); } catch { }
                    RequestCard.CloseFor(Str("tag") ?? "");
                    break;
                case "openUrl":
                    // A link from one of my own devices: open it in the default browser (web links only).
                    if (Uri.TryCreate(Str("url") ?? "", UriKind.Absolute, out var lu) && (lu.Scheme == Uri.UriSchemeHttp || lu.Scheme == Uri.UriSchemeHttps))
                        OpenExternal(lu.AbsoluteUri);
                    break;
                case "show":
                    ShowMain();
                    break;
                case "saveBegin":
                    if (!string.IsNullOrEmpty(Str("sync")))
                        StartSyncSave(id, Str("sync"), Str("name") ?? "file", Str("path") ?? "",
                            d.TryGetProperty("mtime", out var mt) && mt.ValueKind == JsonValueKind.Number ? mt.GetInt64() : 0,
                            d.TryGetProperty("ctime", out var ct) && ct.ValueKind == JsonValueKind.Number ? ct.GetInt64() : 0);
                    else
                    {
                        StartSave(id, Str("name") ?? "file", Str("path") ?? "");
                        // keep: remember where this half-received file is, so it can continue after a restart.
                        if (d.TryGetProperty("keep", out var kp) && kp.ValueKind == JsonValueKind.True && saves.TryGetValue(id, out var started))
                            ResumeStore.KeepPartial(id, started.path);
                    }
                    break;
                case "saveResume":
                    ResumeSave(id, d.TryGetProperty("off", out var ro) && ro.ValueKind == JsonValueKind.Number ? ro.GetInt64() : 0);
                    break;
                case "keepFiles":
                    KeepFiles(Str("tid") ?? "", d);
                    break;
                case "forgetFiles":
                    ResumeStore.ForgetFiles(Str("tid") ?? "");
                    break;
                case "reopen":
                    Reopen(Str("tid") ?? "");
                    break;
                case "saveChunk":
                    if (saves.TryGetValue(id, out var sv))
                    {
                        try
                        {
                            var bytes = Convert.FromBase64String(Str("b64") ?? "");
                            sv.stream.Write(bytes, 0, bytes.Length);
                        }
                        catch
                        {
                            AbortSave(id);
                            Js($"beamNative.saveFailed({Q(id)})");
                        }
                    }
                    break;
                case "saveEnd":
                    ResumeStore.ForgetPartial(id);
                    if (saves.Remove(id, out var done))
                    {
                        done.stream.Dispose();
                        if (syncSaves.Remove(id, out var ss))
                        {
                            var final = FinishSyncSave(done.path, ss);
                            RememberSaved(Path.GetFullPath(final));
                            Js($"beamNative.saved({Q(id)}, {Q(final)})");
                            break;
                        }
                        RememberSaved(Path.GetFullPath(done.path));
                        Js($"beamNative.saved({Q(id)}, {Q(done.path)})");
                        if (Converter.Enabled && Converter.Wants(done.path)) ConvertLater(id, done.path);
                    }
                    break;
                case "saveAbort":
                    AbortSave(id);
                    break;
                case "reveal":
                    // Only files Beam saved itself, in Downloads or the chosen folder.
                    var path = Str("path");
                    if (path != null && File.Exists(path) && (savedPaths.Contains(Path.GetFullPath(path)) || Path.GetFullPath(path).StartsWith(Downloads() + "\\", StringComparison.OrdinalIgnoreCase) || Path.GetFullPath(path).StartsWith(SaveRoot().TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase)))
                        Process.Start("explorer.exe", $"/select,\"{Path.GetFullPath(path)}\"")?.Dispose();
                    break;
                case "setConvert":
                    Converter.Enabled = d.TryGetProperty("on", out var cv) && cv.ValueKind == JsonValueKind.True;
                    break;
                case "getBoot":
                {
                    // This PC's login key and the page's settings copy, kept in Beam's folder under the user's
                    // profile. The key is also locked to this Windows user (DPAPI).
                    string ReadBeamFile(string fileName) { try { var bf = Path.Combine(BeamDir, fileName); return File.Exists(bf) ? File.ReadAllText(bf) : ""; } catch { return ""; } }
                    var idStr = Unprotect(ReadBeamFile("identity.dat"));
                    var kvStr = ReadBeamFile("settings.json");
                    Js($"beamNative.boot({{identity: {(idStr.Length == 0 ? "null" : Q(idStr))}, kv: {(kvStr.Length == 0 ? "null" : Q(kvStr))}}})");
                    break;
                }
                case "saveIdentity":
                case "saveKv":
                {
                    bool isId = Str("op") == "saveIdentity";
                    var text = Str(isId ? "jwk" : "kv") ?? "";
                    if (text.Length == 0 || text.Length > 512 * 1024) break;
                    try { using var _ = JsonDocument.Parse(text); } catch { break; }
                    try
                    {
                        Directory.CreateDirectory(BeamDir);
                        var bfile = Path.Combine(BeamDir, isId ? "identity.dat" : "settings.json");
                        File.WriteAllText(bfile + ".tmp", isId ? Protect(text) : text);
                        File.Move(bfile + ".tmp", bfile, true);
                    }
                    catch { }
                    break;
                }
                case "getSyncs":
                    syncer.DoReport();
                    break;
                case "syncStart":
                {
                    // This PC picks the folder; the page then asks the other computer to make its copy.
                    string sid = Str("sid") ?? Guid.NewGuid().ToString("N"), peer = Str("peer") ?? "", peerName = Str("peerName") ?? "your other computer";
                    using var dlg = new FolderBrowserDialog { Description = "Choose a folder to sync", UseDescriptionForTitle = true, ShowNewFolderButton = true };
                    if (dlg.ShowDialog(this) == DialogResult.OK && !string.IsNullOrEmpty(dlg.SelectedPath))
                    {
                        var pickedSync = NormDir(dlg.SelectedPath);
                        var name = Path.GetFileName(pickedSync.TrimEnd('\\'));
                        if (string.IsNullOrEmpty(name)) name = "Synced folder";
                        syncer.Add(new SyncFolders.Sync { id = sid, name = name, path = pickedSync, peer = peer, peerName = peerName, active = false });
                        Js($"beamNative.syncPicked({Q(sid)}, {Q(name)})");
                    }
                    break;
                }
                case "syncJoin":
                {
                    // The other computer asked: choose where this copy lives. Beam makes (or reuses) a folder with the same name there.
                    string sid = Str("sid") ?? "", peer = Str("peer") ?? "", peerName = Str("peerName") ?? "your other computer";
                    var name = SafeName(Str("name") ?? "Synced folder");
                    using var dlg = new FolderBrowserDialog { Description = "Choose where to keep the synced folder", UseDescriptionForTitle = true, ShowNewFolderButton = true, InitialDirectory = SaveRoot() };
                    if (dlg.ShowDialog(this) == DialogResult.OK && !string.IsNullOrEmpty(dlg.SelectedPath))
                    {
                        var parent = NormDir(dlg.SelectedPath);
                        var folder = string.Equals(Path.GetFileName(parent.TrimEnd('\\')), name, StringComparison.OrdinalIgnoreCase) ? parent : Path.Combine(parent, name);
                        try
                        {
                            Directory.CreateDirectory(folder);
                            syncer.Add(new SyncFolders.Sync { id = sid, name = name, path = NormDir(folder), peer = peer, peerName = peerName, active = true });
                            Js($"beamNative.syncReady({Q(sid)}, true)");
                        }
                        catch { Js($"beamNative.syncReady({Q(sid)}, false)"); }
                    }
                    else Js($"beamNative.syncReady({Q(sid)}, false)");
                    break;
                }
                case "syncActivate":
                    syncer.Activate(id, Str("peer") ?? "");
                    break;
                case "syncRemove":
                    syncer.Remove(id);
                    break;
                case "syncCheck":
                {
                    // The other computer asks which of its files we need. Same file already here: no (and remember it,
                    // so it isn't sent back). Ours is newer: no (ours goes the other way). Otherwise: yes.
                    string csid = Str("sid") ?? "", cn = Str("n") ?? "", cfrom = Str("from") ?? "";
                    var need = new List<int>();
                    var cx = syncer.Get(csid);
                    if (cx != null && cx.peer == cfrom && d.TryGetProperty("q", out var cq) && cq.ValueKind == JsonValueKind.Array)
                    {
                        var croot = NormDir(cx.path);
                        int ci = -1;
                        foreach (var ce in cq.EnumerateArray())
                        {
                            ci++;
                            var cparts = (ce.TryGetProperty("p", out var pp) ? pp.GetString() ?? "" : "").Split('/', '\\')
                                .Where(seg => seg.Length > 0 && seg != "." && seg != "..").Select(SafeName).ToList();
                            if (cparts.Count == 0) continue;
                            var crel = string.Join("/", cparts);
                            var cfull = Path.Combine(new[] { croot }.Concat(cparts).ToArray());
                            long csize = ce.TryGetProperty("s", out var ps) && ps.ValueKind == JsonValueKind.Number ? ps.GetInt64() : -1;
                            double cinc = (ce.TryGetProperty("m", out var pm) && pm.ValueKind == JsonValueKind.Number ? pm.GetDouble() : 0) / 1000;
                            double ctheirs = Math.Max(cinc, (ce.TryGetProperty("c", out var pc) && pc.ValueKind == JsonValueKind.Number ? pc.GetDouble() : 0) / 1000);
                            if (!InsideSync(cfull, croot)) continue;
                            var cfi = new FileInfo(cfull);
                            if (!cfi.Exists) { need.Add(ci); continue; }
                            double cmine = new DateTimeOffset(cfi.LastWriteTimeUtc).ToUnixTimeMilliseconds() / 1000.0;
                            if (cfi.Length == csize && Math.Abs(cmine - cinc) <= 2) { syncer.Received(csid, crel, cfull); continue; }   // already the same
                            // Unchanged here since the last sync: take theirs (even if its date is older, like a replacement
                            // copied in). Changed on both sides: whichever changed last wins.
                            if (syncer.Unchanged(csid, crel, cfull)) { need.Add(ci); continue; }
                            if (new DateTimeOffset(SyncFolders.Changed(cfi)).ToUnixTimeMilliseconds() / 1000.0 > ctheirs + 1) continue;
                            need.Add(ci);
                        }
                    }
                    Js($"beamNative.syncNeed({Q(cn)}, {Q(cfrom)}, {Q(csid)}, {JsonSerializer.Serialize(need)})");
                    break;
                }
                case "syncDone":
                    syncer.Done(Str("batch") ?? "", Str("result") ?? "failed");
                    break;
                case "getDropFolders":
                    drops.DoReport();
                    break;
                case "dropAdd":
                {
                    string to = Str("to") ?? "", toName = Str("toName") ?? "device";
                    using var dlg = new FolderBrowserDialog { Description = "New files saved here will be sent to " + toName, UseDescriptionForTitle = true, ShowNewFolderButton = true };
                    if (dlg.ShowDialog(this) == DialogResult.OK && !string.IsNullOrEmpty(dlg.SelectedPath)) drops.Add(NormDir(dlg.SelectedPath), to, toName);
                    break;
                }
                case "dropRemove":
                    drops.Remove(Str("path") ?? "");
                    break;
                case "dropDone":
                    drops.Done(Str("batch") ?? "", Str("result") ?? "failed");
                    break;
                case "getVersion":
                    Js($"beamNative.appVersion({Q("1.0." + Updater.Current)})");
                    break;
                case "checkUpdates":
                    updater.CheckNow(true);
                    break;
                case "lanIps":
                    Js($"beamNative.lanIps({JsonSerializer.Serialize(LanAddresses())})");
                    break;
                case "getSaveDir":
                    SendSaveDir();
                    break;
                case "pickItems":
                {
                    // The page asked for a folder to send: Windows' own picker (no browser upload warning),
                    // then real folder handles back to the page, the same way a shared folder arrives.
                    var token = id;
                    string chosenDir = null;
                    using (var dlg = new FolderBrowserDialog { Description = "Choose a folder to send", UseDescriptionForTitle = true, ShowNewFolderButton = false })
                        if (dlg.ShowDialog(this) == DialogResult.OK && !string.IsNullOrEmpty(dlg.SelectedPath)) chosenDir = dlg.SelectedPath;
                    if (chosenDir == null || env == null || web.CoreWebView2 == null) break;
                    try
                    {
                        var full = Path.GetFullPath(chosenDir);
                        var h = env.CreateWebFileSystemDirectoryHandle(full, CoreWebView2FileSystemHandlePermission.ReadOnly);
                        handed.Add(full);
                        web.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new { op = "picked", id = token, paths = new[] { full } }), new List<object> { h });
                    }
                    catch (Exception ex) { Program.CrashLog("pickItems", ex); }
                    break;
                }
                case "pickSaveDir":
                    using (var dlg = new FolderBrowserDialog
                    {
                        Description = "Choose where Beam saves the files you receive",
                        UseDescriptionForTitle = true,
                        ShowNewFolderButton = true,
                        InitialDirectory = SaveRoot(),
                    })
                    {
                        if (dlg.ShowDialog(this) == DialogResult.OK && !string.IsNullOrEmpty(dlg.SelectedPath))
                        {
                            var picked = NormDir(dlg.SelectedPath);
                            using var k = Registry.CurrentUser.CreateSubKey(@"Software\Beam");
                            if (string.Equals(picked, Downloads(), StringComparison.OrdinalIgnoreCase)) k.DeleteValue("saveDir", false);
                            else k.SetValue("saveDir", picked);
                        }
                    }
                    SendSaveDir();
                    break;
                case "resetSaveDir":
                    using (var k = Registry.CurrentUser.CreateSubKey(@"Software\Beam")) k.DeleteValue("saveDir", false);
                    SendSaveDir();
                    break;
            }
        }

        static string Downloads()
        {
            try
            {
                SHGetKnownFolderPath(new Guid("374DE290-123F-4565-9164-39C4925E467B"), 0, IntPtr.Zero, out var p);
                if (!string.IsNullOrEmpty(p)) return Path.GetFullPath(p);
            }
            catch { }
            return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "Downloads");
        }

        /// Full path without a trailing slash, except for a drive root ("D:\\") which needs it.
        static string NormDir(string p)
        {
            var full = Path.GetFullPath(p);
            var root = Path.GetPathRoot(full);
            return string.Equals(full, root, StringComparison.OrdinalIgnoreCase) ? full : full.TrimEnd('\\');
        }

        static string ChosenSaveDir()
        {
            try { using var k = Registry.CurrentUser.OpenSubKey(@"Software\Beam"); return k?.GetValue("saveDir") as string; }
            catch { return null; }
        }

        /// The folder picked in Settings, or Downloads. If the picked folder is gone
        /// (an unplugged drive, a deleted folder) files land in Downloads instead.
        static string SaveRoot()
        {
            var p = ChosenSaveDir();
            if (!string.IsNullOrEmpty(p))
            {
                try { if (Directory.Exists(p)) return NormDir(p); } catch { }
            }
            return Downloads();
        }

        /// iPhone photos (HEIC) and HEVC videos don't open on many PCs. Convert them to JPG / H.264 MP4
        /// in the background, then point the transfer card at the new file.
        void ConvertLater(string id, string path)
        {
            Js($"beamNative.converting({Q(id)}, true)");
            Task.Run(async () =>
            {
                string result = null, problem = null;
                try { result = await Converter.Convert(path); }
                catch (Converter.MissingCodec) { problem = "codec"; }
                catch { problem = "failed"; }
                BeginInvoke(new Action(() =>
                {
                    if (result != null)
                    {
                        RememberSaved(Path.GetFullPath(result));
                        Js($"beamNative.converted({Q(id)}, {Q(result)})");
                    }
                    else
                    {
                        Js($"beamNative.converting({Q(id)}, false)");
                        if (problem == "codec" && !Converter.Warned)
                        {
                            Converter.Warned = true;
                            Balloon("Beam", "This PC can't convert iPhone photos and videos yet. Install \"HEVC Video Extensions\" from the Microsoft Store, then Beam converts them automatically.");
                        }
                    }
                }));
            });
        }

        void SendSaveDir()
        {
            var root = SaveRoot();
            var isDefault = string.Equals(root, Downloads(), StringComparison.OrdinalIgnoreCase);
            var missing = isDefault && !string.IsNullOrEmpty(ChosenSaveDir());
            var home = Path.GetFullPath(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile)).TrimEnd('\\');
            var shown = root.StartsWith(home + "\\", StringComparison.OrdinalIgnoreCase) ? root.Substring(home.Length + 1) : root;
            var label = missing ? "Downloads, because the chosen folder isn't available" : isDefault ? "Downloads" : shown;
            Js($"beamNative.saveDir({Q(root)}, {Q(label)}, {(isDefault && !missing ? "true" : "false")})");
        }

        static string SafeName(string s)
        {
            var safe = Path.GetFileName(s ?? "");
            foreach (var c in Path.GetInvalidFileNameChars()) safe = safe.Replace(c, '_');
            // Invisible direction and zero-width characters can disguise "evil.exe" as "evil-exe.png".
            safe = System.Text.RegularExpressions.Regex.Replace(safe, "[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]", "");
            // Windows drops trailing dots and spaces, and treats CON, NUL, COM1… as devices.
            safe = safe.TrimStart('.').Trim().TrimEnd('.', ' ');
            if (System.Text.RegularExpressions.Regex.IsMatch(safe, "^(con|prn|aux|nul|com\\d|lpt\\d)(\\..*)?$", System.Text.RegularExpressions.RegexOptions.IgnoreCase)) safe = "_" + safe;
            return safe.Length == 0 ? "file" : safe;
        }

        /// <param name="relPath">The folder inside the transfer this file belongs to ("Trip\Day 1"), recreated under the save folder.</param>
        void StartSave(string id, string name, string relPath)
        {
            var safe = SafeName(name);
            var root = SaveRoot();
            var dir = root;
            foreach (var part in (relPath ?? "").Split('/', '\\'))
            {
                if (part.Length == 0 || part == "." || part == "..") continue;
                dir = Path.Combine(dir, SafeName(part));
            }
            if (!Path.GetFullPath(dir).StartsWith(root, StringComparison.OrdinalIgnoreCase)) dir = root;
            Directory.CreateDirectory(dir);
            var baseName = Path.GetFileNameWithoutExtension(safe);
            var ext = Path.GetExtension(safe);
            var path = Path.Combine(dir, safe);
            for (int n = 2; File.Exists(path); n++) path = Path.Combine(dir, $"{baseName} ({n}){ext}");
            try
            {
                saves[id] = (new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.Read), path);
            }
            catch
            {
                Js($"beamNative.saveFailed({Q(id)})");
            }
        }

        /// A file for a synced folder: written next to its place as a hidden temp file, then put in place
        /// when it's complete (unless the copy here changed more recently).
        /// The folder (after following any links) is still inside the synced folder.
        static bool InsideSync(string full, string root)
        {
            try
            {
                var r = Path.GetFullPath(root).TrimEnd('\\');
                var dir = Path.GetDirectoryName(Path.GetFullPath(full)).TrimEnd('\\');
                if (!dir.Equals(r, StringComparison.OrdinalIgnoreCase) && !dir.StartsWith(r + "\\", StringComparison.OrdinalIgnoreCase)) return false;
                // No folder between the synced folder and the file may be a link (junction or symlink) out of it.
                for (var di = new DirectoryInfo(dir); di != null && di.FullName.TrimEnd('\\').Length > r.Length; di = di.Parent)
                    if (di.Exists && di.LinkTarget != null) return false;
                return true;
            }
            catch { return false; }
        }

        void StartSyncSave(string id, string sid, string name, string relPath, long mtime, long ctime)
        {
            var x = syncer.Get(sid);
            if (x == null) { Js($"beamNative.saveFailed({Q(id)})"); return; }
            var root = NormDir(x.path);
            var dir = root;
            var parts = new List<string>();
            foreach (var part in (relPath ?? "").Split('/', '\\'))
            {
                if (part.Length == 0 || part == "." || part == "..") continue;
                if (parts.Count >= 20) break;
                var p = SafeName(part); parts.Add(p); dir = Path.Combine(dir, p);
            }
            if (!Path.GetFullPath(dir).StartsWith(root, StringComparison.OrdinalIgnoreCase)) { Js($"beamNative.saveFailed({Q(id)})"); return; }
            var safe = SafeName(name);
            parts.Add(safe);
            try
            {
                Directory.CreateDirectory(dir);
                if (!InsideSync(Path.Combine(dir, safe), root)) { Js($"beamNative.saveFailed({Q(id)})"); return; }
                var temp = Path.Combine(dir, "." + safe + "." + id.Substring(0, Math.Min(8, id.Length)) + ".beam-part");
                var fs = new FileStream(temp, FileMode.Create, FileAccess.Write, FileShare.Read);
                try { File.SetAttributes(temp, File.GetAttributes(temp) | FileAttributes.Hidden); } catch { }
                saves[id] = (fs, temp);
                syncSaves[id] = (sid, string.Join("/", parts), Path.Combine(dir, safe), mtime, ctime);
            }
            catch { Js($"beamNative.saveFailed({Q(id)})"); }
        }

        string FinishSyncSave(string temp, (string sid, string rel, string final, long mtime, long ctime) ss)
        {
            var incoming = ss.mtime > 0 ? DateTimeOffset.FromUnixTimeMilliseconds(ss.mtime).UtcDateTime : DateTime.UtcNow;
            var theirs = ss.ctime > ss.mtime ? DateTimeOffset.FromUnixTimeMilliseconds(ss.ctime).UtcDateTime : incoming;
            try
            {
                // Changed here too while this was on its way, and more recently: keep ours (it goes the other way next).
                if (File.Exists(ss.final) && !syncer.Unchanged(ss.sid, ss.rel, ss.final) && SyncFolders.Changed(new FileInfo(ss.final)) > theirs.AddSeconds(1))
                {
                    File.Delete(temp);
                    return ss.final;
                }
                try { File.SetAttributes(temp, File.GetAttributes(temp) & ~FileAttributes.Hidden); } catch { }
                File.Move(temp, ss.final, true);
                File.SetLastWriteTimeUtc(ss.final, incoming);
                syncer.Received(ss.sid, ss.rel, ss.final);
            }
            catch { try { File.Delete(temp); } catch { } }
            return ss.final;
        }

        static string BeamDir => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Beam");

        // DPAPI: only this Windows user on this PC can unlock it.
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct DataBlob { public int cbData; public IntPtr pbData; }
        [DllImport("crypt32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        static extern bool CryptProtectData(ref DataBlob dataIn, string desc, IntPtr entropy, IntPtr reserved, IntPtr prompt, int flags, ref DataBlob dataOut);
        [DllImport("crypt32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        static extern bool CryptUnprotectData(ref DataBlob dataIn, IntPtr desc, IntPtr entropy, IntPtr reserved, IntPtr prompt, int flags, ref DataBlob dataOut);
        [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr p);

        static byte[] Dpapi(byte[] input, bool protect)
        {
            var inB = new DataBlob { cbData = input.Length, pbData = Marshal.AllocHGlobal(Math.Max(1, input.Length)) };
            var outB = new DataBlob();
            try
            {
                Marshal.Copy(input, 0, inB.pbData, input.Length);
                bool ok = protect ? CryptProtectData(ref inB, "Beam", IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, 1, ref outB)
                                  : CryptUnprotectData(ref inB, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, 1, ref outB);
                if (!ok) return null;
                var r = new byte[outB.cbData];
                Marshal.Copy(outB.pbData, r, 0, outB.cbData);
                return r;
            }
            finally { Marshal.FreeHGlobal(inB.pbData); if (outB.pbData != IntPtr.Zero) LocalFree(outB.pbData); }
        }
        static string Protect(string s) { var b = Dpapi(Encoding.UTF8.GetBytes(s), true); return b == null ? "" : Convert.ToBase64String(b); }
        static string Unprotect(string s)
        {
            try { if (s.Length == 0) return ""; var b = Dpapi(Convert.FromBase64String(s.Trim()), false); return b == null ? "" : Encoding.UTF8.GetString(b); }
            catch { return ""; }
        }

        void AbortSave(string id)
        {
            syncSaves.Remove(id);
            var kept = ResumeStore.Partial(id);
            ResumeStore.ForgetPartial(id);
            if (saves.Remove(id, out var s)) { try { s.stream.Dispose(); File.Delete(s.path); } catch { } return; }
            // A half-received file from before a restart that won't be finished: remove it (only one Beam made).
            if (kept != null) try { File.Delete(kept); } catch { }
        }

        // ---------- carrying on after a restart ----------
        /// <summary>Opens a half-received file again and goes on writing at its end (cut back to what the page
        /// knows it received). Tells the page how much is there; -1 if the file is gone.</summary>
        void ResumeSave(string id, long upTo)
        {
            var path = ResumeStore.Partial(id);
            if (path == null || !File.Exists(path)) { Js($"beamNative.resumed({Q(id)}, -1)"); return; }
            try
            {
                var fs = new FileStream(path, FileMode.Open, FileAccess.Write, FileShare.Read);
                if (fs.Length > upTo) fs.SetLength(Math.Max(0, upTo));
                fs.Seek(0, SeekOrigin.End);
                saves[id] = (fs, path);
                Js($"beamNative.resumed({Q(id)}, {fs.Length})");
            }
            catch { Js($"beamNative.resumed({Q(id)}, -1)"); }
        }

        /// <summary>The page is sending these files: remember them (only ones Beam was handed this session,
        /// or files inside a handed folder), so they can be opened again after a restart.</summary>
        void KeepFiles(string tid, JsonElement d)
        {
            if (tid.Length == 0 || tid.Length > 64 || !d.TryGetProperty("srcs", out var arr) || arr.ValueKind != JsonValueKind.Array) return;
            var srcs = new List<string>();
            foreach (var x in arr.EnumerateArray())
            {
                if (x.ValueKind != JsonValueKind.String) { srcs.Add(null); continue; }
                string full;
                try { full = Path.GetFullPath(x.GetString()); } catch { return; }
                bool ok = handed.Contains(full) || handed.Any(h => full.StartsWith(h.TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase));
                if (!ok || !File.Exists(full)) return; // anything unexpected: don't keep this transfer at all
                srcs.Add(full);
            }
            ResumeStore.KeepFiles(tid, srcs);
        }

        /// <summary>Hands the page the files of an interrupted transfer again, as real file handles.</summary>
        void Reopen(string tid)
        {
            var srcs = ResumeStore.Files(tid) ?? new List<string>();
            var handles = new List<object>();
            var have = new List<int>();
            for (int i = 0; i < srcs.Count; i++)
            {
                if (srcs[i] == null || !File.Exists(srcs[i])) continue;
                try { handles.Add(env.CreateWebFileSystemFileHandle(srcs[i], CoreWebView2FileSystemHandlePermission.ReadOnly)); have.Add(i); handed.Add(srcs[i]); } catch { }
            }
            var msg = JsonSerializer.Serialize(new { op = "reopened", tid, n = srcs.Count, have });
            if (handles.Count > 0) web.CoreWebView2.PostWebMessageAsJson(msg, handles);
            else web.CoreWebView2.PostWebMessageAsJson(msg);
        }

        void Js(string code) => web.CoreWebView2?.ExecuteScriptAsync(code);
        static string Q(string s) => JsonSerializer.Serialize(s);
        static string Short(string tag) => tag.Length > 60 ? tag.Substring(0, 60) : tag;

        // ---------- notifications ----------
        void Notify(string tag, string title, string body, bool request)
        {
            try
            {
                var b = new ToastContentBuilder().AddArgument("tag", tag).AddText(title).AddText(body);
                if (request)
                {
                    b.AddButton(new ToastButton().SetContent("Accept").AddArgument("action", "accept").AddArgument("tag", tag));
                    b.AddButton(new ToastButton().SetContent("Decline").AddArgument("action", "decline").AddArgument("tag", tag));
                }
                b.Show(t => { t.Tag = Short(tag); });
            }
            catch
            {
                tray.ShowBalloonTip(5000, title, body, ToolTipIcon.None);
            }
        }

        void OnToast(ToastNotificationActivatedEventArgsCompat e)
        {
            var args = ToastArguments.Parse(e.Argument);
            args.TryGetValue("tag", out string tag);
            args.TryGetValue("action", out string action);
            BeginInvoke(new Action(() =>
            {
                if ((action == "accept" || action == "decline") && tag != null) Js($"beamNative.action({Q(tag)}, {Q(action)})");
                else ShowMain();
            }));
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing) { tray.Dispose(); web.Dispose(); }
            base.Dispose(disposing);
        }

        [DllImport("dwmapi.dll")]
        static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int value, int size);

        [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
        static extern int SHGetKnownFolderPath([MarshalAs(UnmanagedType.LPStruct)] Guid id, uint flags, IntPtr token, out string path);
    }
    /// <summary>
    /// Puts Beam in the Windows Share window. Windows only lists apps that have a package
    /// identity there, so Beam registers a small signed identity package that points at the
    /// installed Beam.exe. Its certificate has to be trusted on the PC first, which needs
    /// admin permission once.
    /// </summary>
    /// <summary>
    /// What lets a transfer carry on after Beam or the computer restarts: which files each outgoing
    /// transfer is sending, and where each half-received file is. Kept in %LOCALAPPDATA%\Beam\resume.json;
    /// anything older than two days is dropped.
    /// </summary>
    static class ResumeStore
    {
        public sealed class Entry { public List<string> srcs { get; set; } = new(); public long at { get; set; } }
        public sealed class Part { public string path { get; set; } = ""; public long at { get; set; } }
        public sealed class Data
        {
            public Dictionary<string, Entry> files { get; set; } = new();
            public Dictionary<string, Part> partials { get; set; } = new();
        }

        static string FilePath => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Beam", "resume.json");
        static Data data;
        static readonly object gate = new();
        static long Now => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

        static Data Load()
        {
            if (data != null) return data;
            try { data = JsonSerializer.Deserialize<Data>(File.ReadAllText(FilePath)) ?? new Data(); } catch { data = new Data(); }
            data.files ??= new(); data.partials ??= new();
            var cut = Now - 2 * 86400000L;
            foreach (var k in data.files.Where(x => x.Value == null || x.Value.at < cut).Select(x => x.Key).ToList()) data.files.Remove(k);
            foreach (var k in data.partials.Where(x => x.Value == null || x.Value.at < cut).Select(x => x.Key).ToList()) data.partials.Remove(k);
            return data;
        }

        static void Save()
        {
            try
            {
                Directory.CreateDirectory(Path.GetDirectoryName(FilePath));
                var tmp = FilePath + ".tmp";
                File.WriteAllText(tmp, JsonSerializer.Serialize(data));
                File.Move(tmp, FilePath, true);
            }
            catch { }
        }

        public static void KeepFiles(string tid, List<string> srcs) { lock (gate) { Load().files[tid] = new Entry { srcs = srcs, at = Now }; Save(); } }
        public static List<string> Files(string tid) { lock (gate) { return Load().files.TryGetValue(tid, out var e) ? e.srcs : null; } }
        public static void ForgetFiles(string tid) { lock (gate) { if (Load().files.Remove(tid)) Save(); } }
        public static void KeepPartial(string id, string path) { lock (gate) { Load().partials[id] = new Part { path = path, at = Now }; Save(); } }
        public static string Partial(string id) { lock (gate) { return Load().partials.TryGetValue(id, out var p) ? p.path : null; } }
        public static void ForgetPartial(string id) { lock (gate) { if (Load().partials.Remove(id)) Save(); } }
    }

    /// <summary>
    /// "Send with Beam" at the top of the Windows 11 right-click menu. Windows 11 only shows classic
    /// registry verbs (Software\Classes\*\shell) under "Show more options"; the top-level menu asks a COM
    /// object instead. The identity package declares one (windows.fileExplorerContextMenus) and Beam serves
    /// it from its own process, so the selected files go straight into the "Send to…" card.
    /// </summary>
    static class ExplorerMenu
    {
        public static readonly Guid Clsid = new Guid("6f3b1c9e-4b0a-4d6e-9c55-2a8e7d41b0f3"); // keep in step with identity/AppxManifest.xml
        static MainForm form;
        static uint cookie;

        public static void Start(MainForm f)
        {
            form = f;
            if (!OperatingSystem.IsWindowsVersionAtLeast(10, 0, 19041)) return;
            // Register on a free-threaded thread, so Explorer gets answers even while Beam's window is busy.
            var t = new Thread(() =>
            {
                try
                {
                    var clsid = Clsid;
                    int hr = CoRegisterClassObject(ref clsid, new Factory(), 4 /* CLSCTX_LOCAL_SERVER */, 1 /* REGCLS_MULTIPLEUSE */, out cookie);
                    Log("menu handler registered: hr=0x" + hr.ToString("X8"));
                    if (hr != 0) return;
                    Thread.Sleep(Timeout.Infinite); // keeps the apartment (and the registration) alive
                }
                catch { }
            }) { IsBackground = true, Name = "Beam right-click menu" };
            t.SetApartmentState(ApartmentState.MTA);
            t.Start();
        }

        static bool forwarding;
        static long lastUse;

        /// <summary>
        /// For a copy of Beam that Windows started just to answer the right-click menu while Beam is already
        /// running: answer Windows from here, pass whatever was picked to the running Beam, then quit once idle.
        /// </summary>
        public static void ServeAndForward()
        {
            forwarding = true;
            lastUse = Environment.TickCount64;
            // Answer on a free-threaded thread: Main's thread can't take Windows' calls while it waits.
            var t = new Thread(() =>
            {
                try
                {
                    var clsid = Clsid;
                    int hr = CoRegisterClassObject(ref clsid, new Factory(), 4 /* CLSCTX_LOCAL_SERVER */, 1 /* REGCLS_MULTIPLEUSE */, out cookie);
                    Log("forwarder registered: hr=0x" + hr.ToString("X8"));
                    if (hr != 0) return;
                    // Stay up while Explorer may still be asking (it can ask several times per right-click), then quit.
                    var started = Environment.TickCount64;
                    while (Environment.TickCount64 - Interlocked.Read(ref lastUse) < 15000 && Environment.TickCount64 - started < 120000) Thread.Sleep(250);
                }
                catch (Exception e) { Log("forwarder failed: " + e.Message); }
            }) { IsBackground = false, Name = "Beam right-click menu (forwarding)" };
            t.SetApartmentState(ApartmentState.MTA);
            t.Start();
            t.Join();
        }

        internal static void Send(List<string> paths)
        {
            Interlocked.Exchange(ref lastUse, Environment.TickCount64);
            Log($"Send with Beam: {paths.Count} item(s)" + (forwarding ? ", handing to the running Beam" : ""));
            if (paths.Count == 0) return;
            if (forwarding)
            {
                AllowSetForegroundWindow(-1); // let the running Beam bring its "Send to…" card to the front
                if (!Program.HandOff(paths, null, 10000)) Log("couldn't reach the running Beam");
                return;
            }
            var f = form;
            if (f == null) { Log("no window yet"); return; }
            try { f.BeginInvoke(new Action(() => f.QueueShare(paths))); } catch (Exception e) { Log("couldn't open the card: " + e.Message); }
        }

        /// <summary>A short log of right-click menu activity (%LOCALAPPDATA%\Beam\menu.log), for troubleshooting.</summary>
        internal static void Log(string line)
        {
            try
            {
                var dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Beam");
                Directory.CreateDirectory(dir);
                var log = Path.Combine(dir, "menu.log");
                if (File.Exists(log) && new FileInfo(log).Length > 64 * 1024) File.Delete(log);
                File.AppendAllText(log, $"{DateTime.Now:yyyy-MM-dd HH:mm:ss} [{Environment.ProcessId}] {line}{Environment.NewLine}");
            }
            catch { }
        }

        [DllImport("user32.dll")] static extern bool AllowSetForegroundWindow(int processId);

        [DllImport("ole32.dll")]
        static extern int CoRegisterClassObject(ref Guid rclsid, [MarshalAs(UnmanagedType.IUnknown)] object pUnk, uint dwClsContext, uint flags, out uint lpdwRegister);

        [ComImport, Guid("00000001-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IClassFactory
        {
            [PreserveSig] int CreateInstance(IntPtr pUnkOuter, ref Guid riid, out IntPtr ppvObject);
            [PreserveSig] int LockServer([MarshalAs(UnmanagedType.Bool)] bool fLock);
        }

        [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        internal interface IShellItem
        {
            [PreserveSig] int BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);
            [PreserveSig] int GetParent(out IShellItem ppsi);
            [PreserveSig] int GetDisplayName(uint sigdnName, out IntPtr ppszName);
            [PreserveSig] int GetAttributes(uint sfgaoMask, out uint psfgaoAttribs);
            [PreserveSig] int Compare(IShellItem psi, uint hint, out int piOrder);
        }

        [ComImport, Guid("b63ea76d-1f85-456f-a19c-48159efa858b"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        internal interface IShellItemArray
        {
            [PreserveSig] int BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppvOut);
            [PreserveSig] int GetPropertyStore(int flags, ref Guid riid, out IntPtr ppv);
            [PreserveSig] int GetPropertyDescriptionList(IntPtr keyType, ref Guid riid, out IntPtr ppv);
            [PreserveSig] int GetAttributes(int attribFlags, uint sfgaoMask, out uint psfgaoAttribs);
            [PreserveSig] int GetCount(out uint pdwNumItems);
            [PreserveSig] int GetItemAt(uint dwIndex, out IShellItem ppsi);
            [PreserveSig] int EnumItems(out IntPtr ppenumShellItems);
        }

        [ComImport, Guid("a08ce4d0-fa25-44ab-b57c-c7b1c323e0b9"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        internal interface IExplorerCommand
        {
            [PreserveSig] int GetTitle(IShellItemArray psiItemArray, out IntPtr ppszName);
            [PreserveSig] int GetIcon(IShellItemArray psiItemArray, out IntPtr ppszIcon);
            [PreserveSig] int GetToolTip(IShellItemArray psiItemArray, out IntPtr ppszInfotip);
            [PreserveSig] int GetCanonicalName(out Guid pguidCommandName);
            [PreserveSig] int GetState(IShellItemArray psiItemArray, [MarshalAs(UnmanagedType.Bool)] bool fOkToBeSlow, out uint pCmdState);
            [PreserveSig] int Invoke(IShellItemArray psiItemArray, [MarshalAs(UnmanagedType.IUnknown)] object pbc);
            [PreserveSig] int GetFlags(out uint pFlags);
            [PreserveSig] int EnumSubCommands(out IntPtr ppEnum);
        }

        const int S_OK = 0, E_NOTIMPL = unchecked((int)0x80004001), CLASS_E_NOAGGREGATION = unchecked((int)0x80040110);

        [ComVisible(true), ClassInterface(ClassInterfaceType.None)]
        sealed class Factory : IClassFactory
        {
            public int CreateInstance(IntPtr pUnkOuter, ref Guid riid, out IntPtr ppvObject)
            {
                ppvObject = IntPtr.Zero;
                if (pUnkOuter != IntPtr.Zero) return CLASS_E_NOAGGREGATION;
                var unk = Marshal.GetIUnknownForObject(new Command());
                try { return Marshal.QueryInterface(unk, ref riid, out ppvObject); }
                finally { Marshal.Release(unk); }
            }
            public int LockServer(bool fLock) => S_OK;
        }

        [ComVisible(true), ClassInterface(ClassInterfaceType.None)]
        sealed class Command : IExplorerCommand
        {
            static readonly Guid Name = new Guid("0d4f6a3e-2c7b-4e59-9f1a-6b2e8c5d7a10");
            public int GetTitle(IShellItemArray items, out IntPtr name) { Log("explorer asked for the menu title"); name = Marshal.StringToCoTaskMemUni("Send with Beam"); return S_OK; }
            public int GetIcon(IShellItemArray items, out IntPtr icon) { icon = Marshal.StringToCoTaskMemUni($"{Environment.ProcessPath},0"); return S_OK; }
            public int GetToolTip(IShellItemArray items, out IntPtr tip) { tip = IntPtr.Zero; return E_NOTIMPL; }
            public int GetCanonicalName(out Guid guid) { guid = Name; return S_OK; }
            public int GetState(IShellItemArray items, bool okToBeSlow, out uint state) { Log("explorer asked if the menu item is shown"); state = 0; /* ECS_ENABLED */ return S_OK; }
            public int GetFlags(out uint flags) { flags = 0; /* ECF_DEFAULT */ return S_OK; }
            public int EnumSubCommands(out IntPtr e) { e = IntPtr.Zero; return E_NOTIMPL; }

            public int Invoke(IShellItemArray items, object bindCtx)
            {
                Log("explorer clicked the menu item");
                var paths = new List<string>();
                try
                {
                    if (items != null && items.GetCount(out uint n) == S_OK)
                    {
                        for (uint i = 0; i < n; i++)
                        {
                            if (items.GetItemAt(i, out var item) != S_OK || item == null) continue;
                            if (item.GetDisplayName(0x80058000 /* SIGDN_FILESYSPATH */, out var p) == S_OK && p != IntPtr.Zero)
                            {
                                var path = Marshal.PtrToStringUni(p);
                                Marshal.FreeCoTaskMem(p);
                                if (!string.IsNullOrEmpty(path) && (File.Exists(path) || Directory.Exists(path))) paths.Add(path);
                            }
                            Marshal.ReleaseComObject(item);
                        }
                    }
                }
                catch { }
                Send(paths);
                return S_OK;
            }
        }
    }

    static class ShareMenu
    {
        const string PackageName = "Beam.Share", Publisher = "CN=Beam Share";
        const string PackageVersion = "1.0.4.0"; // keep in step with identity/AppxManifest.xml
        public static string PackageVersionText => PackageVersion;
        public enum Status { Missing, Outdated, Current }

        static string Dir => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Beam", "identity");

        static byte[] Resource(string name)
        {
            using var s = typeof(ShareMenu).Assembly.GetManifestResourceStream(name);
            if (s == null) return null;
            using var m = new MemoryStream();
            s.CopyTo(m);
            return m.ToArray();
        }

        public static bool Available =>
            OperatingSystem.IsWindowsVersionAtLeast(10, 0, 19041) &&
            typeof(ShareMenu).Assembly.GetManifestResourceInfo("Beam.share.msix") != null;

        static Windows.ApplicationModel.Package Registered()
        {
            try { foreach (var p in new PackageManager().FindPackagesForUser("", PackageName, Publisher)) return p; } catch { }
            return null;
        }

        public static Status State()
        {
            var p = Registered();
            if (p == null) return Status.Missing;
            var v = p.Id.Version;
            return new Version(v.Major, v.Minor, v.Build, v.Revision) >= Version.Parse(PackageVersion) ? Status.Current : Status.Outdated;
        }

        static bool Trusted(X509Certificate2 cert)
        {
            try
            {
                using var store = new X509Store(StoreName.TrustedPeople, StoreLocation.LocalMachine);
                store.Open(OpenFlags.ReadOnly);
                return store.Certificates.Find(X509FindType.FindByThumbprint, cert.Thumbprint, false).Count > 0;
            }
            catch { return false; }
        }

        /// <summary>
        /// Puts the package's icons (Assets\*.png and the resources.pri that indexes them) next to Beam.exe.
        /// With an external location, Windows looks for the files the manifest names (like the logo) in that
        /// folder, not inside the package, so without these the Share window shows Beam as a blank page.
        /// </summary>
        public static void PlaceIcons()
        {
            try
            {
                var msix = Resource("Beam.share.msix");
                if (msix == null) return;
                var root = Path.GetFullPath(Installer.Dir) + Path.DirectorySeparatorChar;
                using var zip = new System.IO.Compression.ZipArchive(new MemoryStream(msix), System.IO.Compression.ZipArchiveMode.Read);
                foreach (var e in zip.Entries)
                {
                    var name = Uri.UnescapeDataString(e.FullName).Replace('/', Path.DirectorySeparatorChar);
                    bool icon = name.StartsWith("Assets" + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase) && name.EndsWith(".png", StringComparison.OrdinalIgnoreCase);
                    if (!icon && !name.Equals("resources.pri", StringComparison.OrdinalIgnoreCase)) continue;
                    var dest = Path.GetFullPath(Path.Combine(root, name));
                    if (!dest.StartsWith(root, StringComparison.OrdinalIgnoreCase)) continue; // stay inside Beam's folder
                    if (File.Exists(dest) && new FileInfo(dest).Length == e.Length) continue;
                    Directory.CreateDirectory(Path.GetDirectoryName(dest));
                    using var src = e.Open();
                    using var dst = File.Create(dest);
                    src.CopyTo(dst);
                }
            }
            catch { }
        }

        /// <returns>null when Beam is in the Share menu, otherwise what went wrong.</returns>
        /// <summary>Set when Windows refused because an old copy of the package is stuck; Repair() fixes it.</summary>
        public static bool NeedsRepair;

        public static async Task<string> Register(bool askPermission, bool defer = true)
        {
            try
            {
                Directory.CreateDirectory(Dir);
                var cerPath = Path.Combine(Dir, "beam-share.cer");
                var msixPath = Path.Combine(Dir, "Beam.Share.msix");
                var cerBytes = Resource("Beam.share.cer");
                var msixBytes = Resource("Beam.share.msix");
                if (cerBytes == null || msixBytes == null) return "This copy of Beam can't add itself to the Share menu.";
                File.WriteAllBytes(cerPath, cerBytes);
                File.WriteAllBytes(msixPath, msixBytes);

                var cert = new X509Certificate2(cerBytes);
                if (!Trusted(cert))
                {
                    if (!askPermission) return "Needs permission";
                    // Trust Beam's certificate for packages on this PC (Windows asks for admin permission).
                    bool ok = await Task.Run(() =>
                    {
                        try
                        {
                            using var p = Process.Start(new ProcessStartInfo("certutil.exe", $"-addstore TrustedPeople \"{cerPath}\"")
                            { UseShellExecute = true, Verb = "runas", WindowStyle = ProcessWindowStyle.Hidden });
                            p.WaitForExit();
                            return p.ExitCode == 0;
                        }
                        catch { return false; } // permission declined
                    });
                    if (!ok || !Trusted(cert)) return "Windows didn't give permission, so Beam can't add itself to the Share menu. You can try again from the Beam icon in the tray.";
                }

                PlaceIcons();
                var options = new AddPackageOptions
                {
                    ExternalLocationUri = new Uri(Installer.Dir + Path.DirectorySeparatorChar),
                    // Beam itself is running with this identity: finish the update when it next restarts.
                    DeferRegistrationWhenPackagesAreInUse = defer,
                    // Replace whatever version is there (older, newer or half-installed) instead of refusing
                    // with "a higher version of the package is already installed".
                    ForceUpdateFromAnyVersion = true,
                };
                var result = await new PackageManager().AddPackageByUriAsync(new Uri(msixPath), options);
                if (result.IsRegistered || result.ExtendedErrorCode == null)
                {
                    // Remember what we asked for. If it was deferred and still isn't in place after Beam restarts,
                    // Windows is stuck on an older copy, and Beam repairs it instead of piling another update on top.
                    using var k = Microsoft.Win32.Registry.CurrentUser.CreateSubKey(@"Software\Beam");
                    k.SetValue("shareRequested", PackageVersion);
                    return null;
                }
                // 0x80073D06: "a higher version is already installed", from a half-finished older update.
                if ((uint)result.ExtendedErrorCode.HResult == 0x80073D06) NeedsRepair = true;
                return "Windows said: " + (result.ErrorText ?? "unknown error");
            }
            catch (Exception e)
            {
                return e.Message;
            }
        }

        /// <summary>
        /// Clears every copy of Beam's Share package Windows has (registered, staged or stuck half-way, for any
        /// user on this PC) and installs the current one fresh. Removing other users' copies needs admin, so
        /// Windows asks for permission once. This is the fix for "a higher version is already installed".
        /// </summary>
        public static async Task<string> Repair()
        {
            try
            {
                var p0 = Registered();
                var publisherId = p0?.Id.PublisherId ?? "af6r1gf5kzyv8";
                // Old versions by name too: a stuck staged copy doesn't always show up in the list.
                var names = string.Join(",", Enumerable.Range(0, 40).Select(i => $"'Beam.Share_1.0.{i}.0_neutral__{publisherId}'"));
                var script =
                    "$ErrorActionPreference = 'SilentlyContinue'\n" +
                    "Get-AppxPackage -AllUsers -Name 'Beam.Share' | ForEach-Object { Remove-AppxPackage -Package $_.PackageFullName -AllUsers }\n" +
                    $"foreach ($n in @({names})) {{ Remove-AppxPackage -Package $n -AllUsers }}\n";
                var ps1 = Path.Combine(Dir, "repair-share.ps1");
                Directory.CreateDirectory(Dir);
                File.WriteAllText(ps1, script);
                bool ran = await Task.Run(() =>
                {
                    try
                    {
                        using var p = Process.Start(new ProcessStartInfo("powershell.exe", $"-NoProfile -ExecutionPolicy Bypass -File \"{ps1}\"")
                        { UseShellExecute = true, Verb = "runas", WindowStyle = ProcessWindowStyle.Hidden });
                        p.WaitForExit();
                        return true;
                    }
                    catch { return false; } // permission declined
                });
                try { File.Delete(ps1); } catch { }
                if (!ran) return "Windows didn't give permission, so the Share menu wasn't repaired.";
                NeedsRepair = false;
                // Nothing of ours is registered now, so install directly (no deferring, nothing to stack on).
                var err = await Register(false, defer: false);
                return err;
            }
            catch (Exception e) { return e.Message; }
        }

        /// <summary>If Beam was opened from the Share window, returns what was shared (and tells Windows it's handled).</summary>
        public static (List<string> files, string text)? ReadActivation()
        {
            if (!OperatingSystem.IsWindowsVersionAtLeast(10, 0, 19041)) return null;
            try
            {
                if (Windows.ApplicationModel.AppInstance.GetActivatedEventArgs() is not Windows.ApplicationModel.Activation.ShareTargetActivatedEventArgs share) return null;
                var op = share.ShareOperation;
                op.ReportStarted();
                var data = op.Data;
                var files = new List<string>();
                string text = null;
                if (data.Contains(Windows.ApplicationModel.DataTransfer.StandardDataFormats.StorageItems))
                {
                    var items = data.GetStorageItemsAsync().AsTask().GetAwaiter().GetResult();
                    var temp = Path.Combine(Path.GetTempPath(), "Beam share", Guid.NewGuid().ToString("N"));
                    foreach (var item in items)
                    {
                        if (item is Windows.Storage.StorageFolder folder && Directory.Exists(folder.Path)) { files.Add(folder.Path); continue; }
                        if (item is not Windows.Storage.StorageFile f) continue;
                        if (!string.IsNullOrEmpty(f.Path) && File.Exists(f.Path)) { files.Add(f.Path); continue; }
                        // Some apps share files that aren't on disk; keep a copy we can read.
                        Directory.CreateDirectory(temp);
                        var copy = f.CopyAsync(Windows.Storage.StorageFolder.GetFolderFromPathAsync(temp).AsTask().GetAwaiter().GetResult(),
                            f.Name, Windows.Storage.NameCollisionOption.GenerateUniqueName).AsTask().GetAwaiter().GetResult();
                        files.Add(copy.Path);
                    }
                }
                if (data.Contains(Windows.ApplicationModel.DataTransfer.StandardDataFormats.WebLink))
                    text = data.GetWebLinkAsync().AsTask().GetAwaiter().GetResult()?.ToString();
                else if (data.Contains(Windows.ApplicationModel.DataTransfer.StandardDataFormats.Text))
                    text = data.GetTextAsync().AsTask().GetAwaiter().GetResult();
                op.ReportDataRetrieved();
                op.ReportCompleted();
                return (files, string.IsNullOrWhiteSpace(text) ? null : text);
            }
            catch
            {
                return null;
            }
        }
    }

    public record DeviceInfo(string Id, string Name, string Kind, bool Mine, string Look = null, string Model = null);

    /// <summary>
    /// The small "Send to…" card for things shared from Windows (Share window, right-click,
    /// Send to): pick a device and it sends, without opening Beam's window.
    /// </summary>
    sealed class SharePicker : Form
    {
        public event Action<List<string>> Picked;
        readonly HashSet<string> chosen = new();
        Rectangle sendR;
        public event Action Cancelled;
        public event Action OpenBeam;
        static readonly Color Raised = Color.FromArgb(23, 33, 54), Raised2 = Color.FromArgb(31, 44, 71), Line = Color.FromArgb(42, 55, 82),
            Paper = Color.FromArgb(237, 242, 250), Dim = Color.FromArgb(147, 161, 184), Signal = Color.FromArgb(92, 200, 255), Beam = Color.FromArgb(47, 107, 255);
        string what = "", size;
        List<DeviceInfo> devices = new();
        bool online, signedIn, done;
        readonly List<(Rectangle r, string id)> hits = new();
        Rectangle cancelR, openR;
        string hover;
        int focusIndex = -1;
        bool multiTouched; // the person has toggled selections (so a tap no longer sends immediately)

        public SharePicker()
        {
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.Manual;
            ShowInTaskbar = false;
            TopMost = true;
            KeyPreview = true;
            BackColor = Raised;
            Text = "Send with Beam";
            Icon = SystemIcons.Application;
            SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.OptimizedDoubleBuffer, true);
            glide.Tick += (s, e) => Glide();
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            int round = 2, border = 0x0052372A, dark = 1;
            try
            {
                DwmSetWindowAttribute(Handle, 33, ref round, sizeof(int));
                DwmSetWindowAttribute(Handle, 34, ref border, sizeof(int));
                DwmSetWindowAttribute(Handle, 20, ref dark, sizeof(int));
            }
            catch { }
        }

        float K => DeviceDpi / 96f;
        int S(float v) => (int)Math.Round(v * K);

        public void SetWhat(string newWhat, string newSize) { what = newWhat; size = newSize; done = false; Relayout(); }

        public void SetDevices(List<DeviceInfo> list, bool isOnline, bool isSignedIn)
        {
            devices = list ?? new();
            online = isOnline;
            signedIn = isSignedIn;
            if (IsHandleCreated) Relayout();
        }

        public void ShowNearCursor()
        {
            if (!IsHandleCreated) CreateHandle();
            Relayout();
            var area = Screen.FromPoint(Cursor.Position).WorkingArea;
            Location = new Point(area.Left + (area.Width - Width) / 2, area.Top + (int)((area.Height - Height) * 0.4));
            if (!Visible) Show();
            Activate();
            SetForegroundWindow(Handle);
        }

        // ---- layout: one row per device, full names, scrolls when there are many ----
        const int MaxRows = 6;
        // The list scrolls by pixels and glides: `pos` is where it is, `goal` where it's heading.
        double pos, goal;
        int first;                          // device index of the first row in `hits`
        double lastTick;
        readonly System.Windows.Forms.Timer glide = new System.Windows.Forms.Timer { Interval = 10 };
        readonly Stopwatch clock = Stopwatch.StartNew();
        static bool Calm => !SystemInformation.UIEffectsEnabled; // "Animation effects" off in Windows settings
        int MaxScroll => Math.Max(0, (devices.Count - MaxRows) * rowH);
        Rectangle ListBox2 => new Rectangle(S(12), listTop, Width - S(24), listH - S(4));
        int rowH, listTop, listH, cardW;
        readonly ToolTip tip = new ToolTip { InitialDelay = 250, ReshowDelay = 100 };
        string tipFor;
        static readonly Dictionary<string, Bitmap> pics = new();

        static Bitmap Pic(DeviceInfo d)
        {
            string look = d.Look;
            if (string.IsNullOrEmpty(look)) look = d.Kind switch
            {
                "android" => "android", "iphone" or "phone" => "iphone", "ipad" or "tablet" => "ipad", "mac" => "macbook",
                "chromebook" => "chromebook", "allinone" => "pcallinone", "mini" or "studio" => "minipc", "tower" => "pctower",
                "windows" or "desktop" => "pcdesktop", "laptop" => "pclaptop", "web" or "guest" => "browser", _ => "browser",
            };
            lock (pics)
            {
                if (pics.TryGetValue(look, out var bmp)) return bmp;
                try
                {
                    using var st = typeof(SharePicker).Assembly.GetManifestResourceStream("Beam.dev/dev_" + look + ".png")
                                ?? typeof(SharePicker).Assembly.GetManifestResourceStream("Beam.dev/dev_browser.png");
                    bmp = st == null ? null : new Bitmap(st);
                }
                catch { bmp = null; }
                pics[look] = bmp;
                return bmp;
            }
        }

        /// <summary>The picture already shrunk to its size on screen, so drawing it many times a second is cheap.</summary>
        static readonly Dictionary<(Bitmap, int), Bitmap> smalls = new();
        static Bitmap Small(DeviceInfo d, int px)
        {
            var full = Pic(d);
            if (full == null || px <= 0) return null;
            if (smalls.TryGetValue((full, px), out var b)) return b;
            b = new Bitmap(px, px, System.Drawing.Imaging.PixelFormat.Format32bppPArgb);
            using (var g = Graphics.FromImage(b))
            {
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                g.DrawImage(full, new Rectangle(0, 0, px, px));
            }
            return smalls[(full, px)] = b;
        }

        string Sub(DeviceInfo d) => !string.IsNullOrWhiteSpace(d.Model) ? d.Model : d.Mine ? "My device" : "Nearby";

        void Relayout()
        {
            if (!IsHandleCreated) return;
            int pad = S(20);
            rowH = S(64);
            // wide enough for the longest name (up to a limit), so names are read in full where they can be
            int longest = 0;
            using (var gm = CreateGraphics())
            using (var f = new Font("Segoe UI Semibold", 14.5f * K, FontStyle.Regular, GraphicsUnit.Pixel))
                foreach (var d in devices) longest = Math.Max(longest, (int)Math.Ceiling(gm.MeasureString(d.Name, f).Width));
            cardW = Math.Max(S(380), Math.Min(S(560), pad * 2 + S(44) + S(14) + longest + S(14) + S(30) + S(8)));
            int shown = Math.Min(MaxRows, Math.Max(devices.Count, 0));
            goal = Math.Max(0, Math.Min(goal, MaxScroll));
            pos = Math.Max(0, Math.Min(pos, MaxScroll));
            listTop = S(84);
            listH = devices.Count == 0 ? S(72) : shown * rowH;
            int h = listTop + listH + S(14) + S(66);
            int w = cardW;
            cancelR = new Rectangle(w - pad - S(88), h - S(52), S(88), S(36));
            int sendW = S(chosen.Count > 1 ? 150 : 96);
            sendR = new Rectangle(cancelR.X - S(8) - sendW, h - S(52), sendW, S(36));
            openR = new Rectangle(pad - S(8), h - S(52), S(120), S(36));
            if (Size != new Size(w, h))
            {
                var c = Visible ? new Point(Left + Width / 2, Top + Height / 2) : Point.Empty;
                Size = new Size(w, h);
                if (Visible) Location = new Point(c.X - w / 2, c.Y - h / 2);
            }
            PlaceRows();
            Invalidate();
        }

        /// <summary>Where each row is right now (only the ones showing, including any partly scrolled off).</summary>
        void PlaceRows()
        {
            hits.Clear();
            if (rowH <= 0) return;
            int y = (int)Math.Round(pos);
            first = y / rowH;
            for (int i = first; i < devices.Count && i * rowH - y < listH; i++)
                hits.Add((new Rectangle(S(12), listTop + i * rowH - y, Width - S(24), rowH - S(4)), devices[i].Id));
        }

        protected override void OnMouseWheel(MouseEventArgs e)
        {
            // One wheel notch (120) moves a row and a half; touchpads send small amounts, which add up smoothly.
            ScrollTo(goal - e.Delta / 120.0 * rowH * 1.5);
        }

        void EnsureVisible(int i)
        {
            if (i * rowH < goal) ScrollTo(i * rowH);
            else if ((i + 1) * rowH > goal + MaxRows * rowH) ScrollTo((i + 1 - MaxRows) * rowH);
        }

        void ScrollTo(double y)
        {
            goal = Math.Max(0, Math.Min(MaxScroll, y));
            if (goal == pos) return;
            if (Calm) { pos = goal; Moved(); return; }
            if (!glide.Enabled) { lastTick = clock.Elapsed.TotalMilliseconds; glide.Start(); }
        }

        void Glide()
        {
            double now = clock.Elapsed.TotalMilliseconds, dt = Math.Min(50, now - lastTick);
            lastTick = now;
            pos += (goal - pos) * (1 - Math.Exp(-dt / 55)); // same speed whatever the frame rate
            if (Math.Abs(goal - pos) < 0.5) { pos = goal; glide.Stop(); }
            Moved();
        }

        void Moved()
        {
            PlaceRows();
            // The row under a still pointer changes as the list moves.
            var h = HitTest(PointToClient(Cursor.Position));
            if (h != hover) { hover = h; Cursor = h != null ? Cursors.Hand : Cursors.Default; }
            if (tipFor != null) { tipFor = null; tip.Hide(this); }
            Invalidate(ListBox2);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            var g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;
            g.Clear(Raised);
            int pad = S(20);
            using var h1 = new Font("Segoe UI Semibold", 17 * K, FontStyle.Regular, GraphicsUnit.Pixel);
            using var body = new Font("Segoe UI", 13 * K, FontStyle.Regular, GraphicsUnit.Pixel);
            using var name = new Font("Segoe UI Semibold", 14.5f * K, FontStyle.Regular, GraphicsUnit.Pixel);
            using var bold = new Font("Segoe UI Semibold", 13.5f * K, FontStyle.Regular, GraphicsUnit.Pixel);
            using var small = new Font("Segoe UI", 12 * K, FontStyle.Regular, GraphicsUnit.Pixel);
            using var paper = new SolidBrush(Paper);
            using var dim = new SolidBrush(Dim);
            using var one = new StringFormat(StringFormatFlags.NoWrap) { Trimming = StringTrimming.EllipsisCharacter };
            using var left = new StringFormat(StringFormatFlags.NoWrap) { LineAlignment = StringAlignment.Center, Trimming = StringTrimming.EllipsisCharacter };
            using var mid = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center };

            g.DrawString("Send " + what, h1, paper, new RectangleF(pad, S(18), Width - pad * 2, S(28)), one);
            g.DrawString((size != null ? size + ". " : "") + (chosen.Count == 0 ? "Pick one device or several." : "Pick more, or Send."), body, dim, new RectangleF(pad, S(48), Width - pad * 2, S(22)), one);

            if (devices.Count == 0)
            {
                string msg = !signedIn && online ? "Sign in to Beam to send." : !online ? "Connecting to Beam…" : "Looking for devices…";
                g.DrawString(msg, body, dim, new RectangleF(pad, listTop, Width - pad * 2, listH), mid);
            }
            // The list sits in one rounded box, like the app's setting groups.
            if (devices.Count > 0)
            {
                var box = new Rectangle(pad - S(8), listTop, Width - pad * 2 + S(16), listH - S(4));
                using var bp = Pill(box, S(14));
                using (var bf = new SolidBrush(Color.FromArgb(19, 28, 46))) g.FillPath(bf, bp);
                using (var bl = new Pen(Line, 1)) g.DrawPath(bl, bp);
                var clip = g.Clip;
                g.SetClip(bp, System.Drawing.Drawing2D.CombineMode.Intersect);
                for (int i = 0; i < hits.Count && first + i < devices.Count; i++)
                {
                    var (r, id) = hits[i];
                    var d = devices[first + i];
                    bool sel = chosen.Contains(id);
                    bool hot = hover == id || focusIndex == first + i;
                    if (sel || hot)
                        using (var hb = new SolidBrush(sel ? Color.FromArgb(40, 47, 107, 255) : Raised2)) g.FillRectangle(hb, box.X, r.Y, box.Width, r.Height + S(4));
                    if (first + i > 0) using (var dl = new Pen(Color.FromArgb(120, Line), 1)) g.DrawLine(dl, box.X + S(70), r.Y, box.Right, r.Y);
                    float dia = S(44);
                    var circle = new RectangleF(r.X + S(16), r.Y + (r.Height - dia) / 2, dia, dia);
                    using (var fill = new SolidBrush(Raised)) g.FillEllipse(fill, circle);
                    using (var ring = new Pen(sel ? Signal : d.Mine ? Color.FromArgb(140, Signal) : Line, S(sel ? 2f : 1.2f))) g.DrawEllipse(ring, circle);
                    var pic = Small(d, S(34));
                    if (pic != null) g.DrawImage(pic, new Rectangle((int)circle.X + S(5), (int)circle.Y + S(5), S(34), S(34)));
                    float tx = circle.Right + S(14), tw = box.Right - S(46) - tx;
                    g.DrawString(d.Name, name, paper, new RectangleF(tx, r.Y + S(9), tw, S(22)), one);
                    using var tag = new SolidBrush(d.Mine ? Signal : Dim);
                    g.DrawString(Sub(d), small, tag, new RectangleF(tx, r.Y + S(32), tw, S(18)), one);
                    // selection mark on the right
                    var mark = new RectangleF(box.Right - S(36), r.Y + (r.Height - S(22)) / 2, S(22), S(22));
                    if (sel)
                    {
                        using var bb = new SolidBrush(Beam);
                        g.FillEllipse(bb, mark);
                        using var tp = new Pen(Color.White, S(2)) { StartCap = LineCap.Round, EndCap = LineCap.Round };
                        float bx = mark.X, by = mark.Y, bs = mark.Width;
                        g.DrawLines(tp, new[] { new PointF(bx + bs * 0.28f, by + bs * 0.52f), new PointF(bx + bs * 0.45f, by + bs * 0.7f), new PointF(bx + bs * 0.74f, by + bs * 0.34f) });
                    }
                    else using (var mp = new Pen(Color.FromArgb(hot ? 200 : 110, Dim), S(1.5f))) g.DrawEllipse(mp, mark);
                }
                g.Clip = clip;
                if (devices.Count > MaxRows)
                {
                    // small scroll bar
                    float th = (float)(listH - S(20)) * MaxRows / devices.Count;
                    float ty = listTop + S(8) + (float)((listH - S(20) - th) * pos / Math.Max(1, MaxScroll));
                    using var sb = new SolidBrush(Color.FromArgb(120, Dim));
                    g.FillRectangle(sb, box.Right - S(5), ty, S(3), th);
                }
            }

            // footer
            using (var line = new Pen(Line, 1)) g.DrawLine(line, 0, Height - S(66), Width, Height - S(66));
            using (var link = new SolidBrush(hover == "open" ? Paper : Signal))
                g.DrawString("Open Beam", bold, link, openR, mid);
            using (var path = Pill(cancelR, S(10)))
            {
                using var b = new SolidBrush(hover == "cancel" ? Raised2 : Raised);
                g.FillPath(b, path);
                using var pn = new Pen(Line, 1);
                g.DrawPath(pn, path);
            }
            g.DrawString("Cancel", bold, paper, cancelR, mid);
            if (chosen.Count > 0)
            {
                using var path = Pill(sendR, S(10));
                using var b = new LinearGradientBrush(sendR, hover == "send" ? Color.FromArgb(93, 142, 255) : Color.FromArgb(74, 128, 255), hover == "send" ? Color.FromArgb(59, 117, 255) : Beam, 90f);
                g.FillPath(b, path);
                using var white = new SolidBrush(Color.White);
                g.DrawString(chosen.Count > 1 ? $"Send to {chosen.Count} devices" : "Send", bold, white, sendR, mid);
            }
        }

        static GraphicsPath Pill(Rectangle r, int radius)
        {
            var p = new GraphicsPath();
            int d = radius * 2;
            p.AddArc(r.X, r.Y, d, d, 180, 90);
            p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
            p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
            p.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
            p.CloseFigure();
            return p;
        }

        string HitTest(Point pt)
        {
            if (ListBox2.Contains(pt)) foreach (var (r, id) in hits) if (r.Contains(pt)) return id;
            if (cancelR.Contains(pt)) return "cancel";
            if (chosen.Count > 0 && sendR.Contains(pt)) return "send";
            if (openR.Contains(pt)) return "open";
            return null;
        }

        protected override void OnMouseMove(MouseEventArgs e)
        {
            var h = HitTest(e.Location);
            if (h != hover) { hover = h; Cursor = h != null ? Cursors.Hand : Cursors.Default; Invalidate(); }
            // Full name (and model) as a tip, for names too long for the row.
            var dev = h == null ? null : devices.Find(x => x.Id == h);
            string t = dev == null ? null : dev.Name + (string.IsNullOrWhiteSpace(dev.Model) ? "" : "\n" + dev.Model);
            if (t != tipFor) { tipFor = t; if (t == null) tip.Hide(this); else tip.Show(t, this, e.X + S(14), e.Y + S(18), 4000); }
        }

        protected override void OnMouseLeave(EventArgs e) { hover = null; tipFor = null; tip.Hide(this); Invalidate(); }

        protected override void OnMouseClick(MouseEventArgs e)
        {
            var h = HitTest(e.Location);
            if (h == "cancel") Finish(null);
            else if (h == "send") Finish(new List<string>(chosen));
            else if (h == "open") { done = true; Hide(); OpenBeam?.Invoke(); }
            else if (h != null)
            {
                // tap = select (tap again to unselect); a single tap with nothing else chosen sends straight away
                if (!chosen.Remove(h)) chosen.Add(h);
                if (chosen.Count == 1 && !multiTouched) { Finish(new List<string>(chosen)); return; }
                multiTouched = true;
                Relayout();
            }
        }

        protected override void OnKeyDown(KeyEventArgs e)
        {
            if (e.KeyCode == Keys.Escape) { Finish(null); return; }
            if (devices.Count == 0) return;
            if (e.KeyCode == Keys.Right || e.KeyCode == Keys.Down || e.KeyCode == Keys.Tab) { focusIndex = (focusIndex + 1) % devices.Count; EnsureVisible(focusIndex); }
            else if (e.KeyCode == Keys.Left || e.KeyCode == Keys.Up) { focusIndex = (focusIndex - 1 + devices.Count) % devices.Count; EnsureVisible(focusIndex); }
            else if (e.KeyCode == Keys.Space && focusIndex >= 0) { var id = devices[focusIndex].Id; if (!chosen.Remove(id)) chosen.Add(id); multiTouched = true; Relayout(); return; }
            else if (e.KeyCode == Keys.Enter) { if (chosen.Count > 0) Finish(new List<string>(chosen)); else if (focusIndex >= 0) Finish(new List<string> { devices[focusIndex].Id }); return; }
            else return;
            Invalidate();
        }

        protected override bool ProcessDialogKey(Keys keyData)
        {
            if (keyData == Keys.Tab) { OnKeyDown(new KeyEventArgs(Keys.Tab)); return true; }
            return base.ProcessDialogKey(keyData);
        }

        // Clicking somewhere else cancels, like a menu.
        protected override void OnDeactivate(EventArgs e)
        {
            base.OnDeactivate(e);
            if (Visible && !done) Finish(null);
        }

        void Finish(List<string> ids)
        {
            if (done) return;
            done = true;
            Hide();
            focusIndex = -1;
            glide.Stop();
            pos = goal = 0;
            tipFor = null; tip.Hide(this);
            chosen.Clear();
            multiTouched = false;
            if (ids != null && ids.Count > 0) Picked?.Invoke(ids);
            else Cancelled?.Invoke();
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (e.CloseReason == CloseReason.UserClosing) { e.Cancel = true; Finish(null); return; }
            base.OnFormClosing(e);
        }

        [DllImport("dwmapi.dll")]
        static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int value, int size);

        [DllImport("user32.dll")]
        static extern bool SetForegroundWindow(IntPtr hWnd);
    }

    /// <summary>
    /// A small card in the lower-right corner of the screen showing a transfer's progress
    /// while Beam's window isn't in front. It never takes focus; clicking it opens Beam.
    /// </summary>
    /// "Someone wants to send you something" card. While Beam's window isn't in front, each request
    /// drops down from the top-right corner with Accept and Decline, and stays until it's answered
    /// (or the sender gives up). Several requests stack downwards.
    /// Drop folders: watches chosen folders and hands newly saved files to the page, which sends them to
    /// that folder's device. Files stay where they are; Beam remembers what it already sent.
    sealed class DropFolders
    {
        public sealed class Folder { public string path { get; set; } public string to { get; set; } public string toName { get; set; } }
        public List<Folder> Folders = new List<Folder>();
        readonly HashSet<string> sent = new HashSet<string>(StringComparer.OrdinalIgnoreCase);   // "path|size|modified"
        readonly Dictionary<string, string> lastLook = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        readonly Dictionary<string, (List<string> keys, List<string> paths, string folder)> inFlight = new Dictionary<string, (List<string>, List<string>, string)>();
        readonly HashSet<string> busy = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        readonly Dictionary<string, DateTime> retryAfter = new Dictionary<string, DateTime>(StringComparer.OrdinalIgnoreCase);
        readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer { Interval = 3000 };
        static readonly HashSet<string> Skip = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { ".tmp", ".part", ".crdownload", ".download", ".partial", ".opdownload" };
        static string SentFile => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Beam", "drop-sent.txt");
        public Func<bool> Ready = () => false;
        public Action<string> Report = _ => { };
        public Action<string, string, string, List<string>> Send = (to, batch, folder, paths) => { };

        public DropFolders()
        {
            try
            {
                using var k = Registry.CurrentUser.OpenSubKey(@"Software\Beam");
                if (k?.GetValue("dropFolders") is string json) Folders = JsonSerializer.Deserialize<List<Folder>>(json) ?? new List<Folder>();
            }
            catch { }
            try { if (File.Exists(SentFile)) foreach (var l in File.ReadAllLines(SentFile)) if (l.Length > 0) sent.Add(l); } catch { }
            timer.Tick += (s, e) => Tick();
        }

        public void Start() => timer.Start();

        void Save()
        {
            try { using var k = Registry.CurrentUser.CreateSubKey(@"Software\Beam"); k.SetValue("dropFolders", JsonSerializer.Serialize(Folders)); } catch { }
            try
            {
                Directory.CreateDirectory(Path.GetDirectoryName(SentFile));
                var list = sent.ToList();
                if (list.Count > 20000) list = list.Skip(list.Count - 20000).ToList();
                File.WriteAllLines(SentFile, list);
            }
            catch { }
        }

        static List<(string path, string key)> FilesIn(string dir)
        {
            var o = new List<(string, string)>();
            try
            {
                foreach (var f in new DirectoryInfo(dir).EnumerateFiles())
                {
                    if ((f.Attributes & (FileAttributes.Hidden | FileAttributes.System)) != 0) continue;
                    if (Skip.Contains(f.Extension) || f.Name.StartsWith("~$") || f.Name.StartsWith(".")) continue;
                    o.Add((f.FullName, $"{f.FullName}|{f.Length}|{f.LastWriteTimeUtc.Ticks / 10000000}"));
                }
            }
            catch { }
            return o;
        }

        public void Add(string path, string to, string toName)
        {
            foreach (var f in FilesIn(path)) sent.Add(f.key); // what's already there isn't sent
            Folders.RemoveAll(x => string.Equals(x.path, path, StringComparison.OrdinalIgnoreCase));
            Folders.Add(new Folder { path = path, to = to, toName = toName });
            Save();
            DoReport();
        }

        public void Remove(string path)
        {
            Folders.RemoveAll(x => string.Equals(x.path, path, StringComparison.OrdinalIgnoreCase));
            Save();
            DoReport();
        }

        public void DoReport()
        {
            var list = Folders.Select(f => new { f.path, name = Path.GetFileName(f.path.TrimEnd('\\')) is string n && n.Length > 0 ? n : f.path, f.to, f.toName }).ToList();
            Report(JsonSerializer.Serialize(list));
        }

        void Tick()
        {
            if (!Ready()) return;
            foreach (var f in Folders.ToList())
            {
                if (retryAfter.TryGetValue(f.path, out var r) && r > DateTime.UtcNow) continue;
                var ready = new List<(string path, string key)>();
                foreach (var file in FilesIn(f.path))
                {
                    if (sent.Contains(file.key) || busy.Contains(file.path)) continue;
                    if (lastLook.TryGetValue(file.path, out var prev) && prev == file.key) ready.Add(file); // unchanged twice in a row: done saving
                    else lastLook[file.path] = file.key;
                    if (ready.Count >= 500) break;
                }
                if (ready.Count == 0) continue;
                var batch = Guid.NewGuid().ToString("N");
                inFlight[batch] = (ready.Select(x => x.key).ToList(), ready.Select(x => x.path).ToList(), f.path);
                foreach (var x in ready) busy.Add(x.path);
                Send(f.to, batch, Path.GetFileName(f.path.TrimEnd('\\')), ready.Select(x => x.path).ToList());
            }
        }

        /// The page says how a batch went. Sent (or declined): never send those files again. Otherwise try again in a minute.
        public void Done(string batch, string result)
        {
            if (!inFlight.Remove(batch, out var b)) return;
            foreach (var p in b.paths) busy.Remove(p);
            if (result == "done" || result == "declined") { foreach (var k in b.keys) sent.Add(k); Save(); }
            else retryAfter[b.folder] = DateTime.UtcNow.AddMinutes(1);
        }
    }

    /// Synced folders: one folder kept the same on two of my computers. Both apps watch their copy
    /// (subfolders too) and send new or changed files to the other. Nothing is ever deleted; when both
    /// changed, the newer file wins. A ledger of "size|modified" per file keeps files from bouncing back.
    sealed class SyncFolders
    {
        public sealed class Sync { public string id { get; set; } public string name { get; set; } public string path { get; set; } public string peer { get; set; } public string peerName { get; set; } public bool active { get; set; } }
        public List<Sync> Syncs = new List<Sync>();
        readonly Dictionary<string, Dictionary<string, string>> ledger = new Dictionary<string, Dictionary<string, string>>();
        readonly Dictionary<string, string> lastLook = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        readonly HashSet<string> busy = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        readonly Dictionary<string, (string sid, List<string> rels, List<string> keys)> inFlight = new Dictionary<string, (string, List<string>, List<string>)>();
        readonly Dictionary<string, DateTime> retryAfter = new Dictionary<string, DateTime>();
        readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer { Interval = 4000 };
        static readonly HashSet<string> Skip = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { ".tmp", ".part", ".crdownload", ".download", ".partial", ".opdownload", ".beam-part" };
        static string Dir => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Beam");
        static string LedgerFile(string id) => Path.Combine(Dir, "sync-" + string.Concat(id.Where(char.IsLetterOrDigit)) + ".json");
        public Func<bool> Ready = () => false;
        public Action<string> Report = _ => { };
        /// to, batch, sync id, files (full path, folder inside the sync with "/", modified in ms)
        public Action<string, string, string, List<(string full, string dir, long mtime, long ctime)>> Send = (to, batch, sid, files) => { };
        // Windows says when something inside a synced folder changes; only then is the folder looked through.
        readonly Dictionary<string, FileSystemWatcher> watchers = new Dictionary<string, FileSystemWatcher>();
        readonly HashSet<string> dirty = new HashSet<string>(), pending = new HashSet<string>();
        readonly Dictionary<string, DateTime> lastFull = new Dictionary<string, DateTime>();

        public SyncFolders()
        {
            try
            {
                using var k = Registry.CurrentUser.OpenSubKey(@"Software\Beam");
                if (k?.GetValue("syncFolders") is string json) Syncs = JsonSerializer.Deserialize<List<Sync>>(json) ?? new List<Sync>();
            }
            catch { }
            foreach (var x in Syncs)
            {
                var l = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                try { if (File.Exists(LedgerFile(x.id))) foreach (var kv in JsonSerializer.Deserialize<Dictionary<string, string>>(File.ReadAllText(LedgerFile(x.id))) ?? new()) l[kv.Key] = kv.Value; } catch { }
                ledger[x.id] = l;
            }
            timer.Tick += (s, e) => Tick();
        }

        public void Start() { timer.Interval = 3000; timer.Start(); Watch(); }

        void Watch()
        {
            foreach (var w in watchers.Values) { try { w.EnableRaisingEvents = false; w.Dispose(); } catch { } }
            watchers.Clear();
            foreach (var x in Syncs)
            {
                try
                {
                    var id = x.id;
                    var w = new FileSystemWatcher(x.path) { IncludeSubdirectories = true, InternalBufferSize = 64 * 1024,
                        NotifyFilter = NotifyFilters.FileName | NotifyFilters.DirectoryName | NotifyFilters.Size | NotifyFilters.LastWrite | NotifyFilters.CreationTime };
                    FileSystemEventHandler on = (s, e) => { lock (dirty) dirty.Add(id); };
                    w.Changed += on; w.Created += on; w.Renamed += (s, e) => { lock (dirty) dirty.Add(id); };
                    w.Error += (s, e) => { lock (dirty) dirty.Add(id); };   // too many changes at once: look through everything
                    w.EnableRaisingEvents = true;
                    watchers[id] = w;
                }
                catch { }
            }
        }

        /// Whether this file is just as it was when it last synced (so a newer copy from the other side can replace it).
        public bool Unchanged(string sid, string rel, string full)
        {
            try
            {
                var f = new FileInfo(full);
                return f.Exists && ledger.TryGetValue(sid, out var l) && l.TryGetValue(rel, out var k) && k == Key(f.Length, f.LastWriteTimeUtc);
            }
            catch { return false; }
        }

        public static DateTime Changed(FileInfo f) => f.CreationTimeUtc > f.LastWriteTimeUtc ? f.CreationTimeUtc : f.LastWriteTimeUtc;

        void Save(string ledgerOf = null)
        {
            try { using var k = Registry.CurrentUser.CreateSubKey(@"Software\Beam"); k.SetValue("syncFolders", JsonSerializer.Serialize(Syncs)); } catch { }
            if (ledgerOf != null && ledger.TryGetValue(ledgerOf, out var l))
                try { Directory.CreateDirectory(Dir); File.WriteAllText(LedgerFile(ledgerOf), JsonSerializer.Serialize(l)); } catch { }
        }

        public void DoReport() => Report(JsonSerializer.Serialize(Syncs));

        public Sync Get(string id) => Syncs.FirstOrDefault(x => x.id == id);

        static string Key(long size, DateTime utc) => $"{size}|{new DateTimeOffset(utc).ToUnixTimeSeconds()}";

        /// Every file in the folder and its subfolders (no hidden, temporary or half-written files), by relative path ("a/b.txt").
        static List<(string rel, string full, string key, DateTime mtime, DateTime changed)> Walk(string root)
        {
            var o = new List<(string, string, string, DateTime, DateTime)>();
            var stack = new Stack<(DirectoryInfo dir, string rel, int depth)>();
            try { stack.Push((new DirectoryInfo(root), "", 0)); } catch { return o; }
            while (stack.Count > 0 && o.Count < 50000)
            {
                var (dir, rel, depth) = stack.Pop();
                try
                {
                    foreach (var e in dir.EnumerateFileSystemInfos())
                    {
                        if ((e.Attributes & (FileAttributes.Hidden | FileAttributes.System)) != 0 || e.Name.StartsWith(".") || e.Name.StartsWith("~$")) continue;
                        var r = rel.Length == 0 ? e.Name : rel + "/" + e.Name;
                        if (e is DirectoryInfo d)
                        {
                            if (depth < 20 && (d.Attributes & FileAttributes.ReparsePoint) == 0) stack.Push((d, r, depth + 1));
                        }
                        else if (e is FileInfo f && !Skip.Contains(f.Extension))
                            // "changed": a copied-in replacement keeps its old modified date, but is created now.
                            o.Add((r, f.FullName, Key(f.Length, f.LastWriteTimeUtc), f.LastWriteTimeUtc, f.CreationTimeUtc > f.LastWriteTimeUtc ? f.CreationTimeUtc : f.LastWriteTimeUtc));
                    }
                }
                catch { }
            }
            return o;
        }

        void Tick()
        {
            if (!Ready()) return;
            foreach (var x in Syncs.Where(y => y.active).ToList())
            {
                if (retryAfter.TryGetValue(x.id, out var r) && r > DateTime.UtcNow) continue;
                if (inFlight.Values.Any(b => b.sid == x.id)) continue;   // one batch at a time per folder
                if (!Directory.Exists(x.path)) continue;
                // Only when Windows said something changed (or files are settling, or a batch needs another go),
                // plus a full check every 5 minutes just in case.
                bool due = !lastFull.TryGetValue(x.id, out var lf) || (DateTime.UtcNow - lf).TotalSeconds > 300;
                lock (dirty) { if (!dirty.Contains(x.id) && !pending.Contains(x.id) && !due) continue; dirty.Remove(x.id); pending.Remove(x.id); }
                if (due) lastFull[x.id] = DateTime.UtcNow;
                var known = ledger.TryGetValue(x.id, out var l) ? l : new Dictionary<string, string>();
                var ready = new List<(string rel, string full, string key, DateTime mtime, DateTime changed)>();
                foreach (var f in Walk(x.path))
                {
                    var look = x.id + "|" + f.rel;
                    if ((known.TryGetValue(f.rel, out var k) && k == f.key) || busy.Contains(look)) { lastLook.Remove(look); continue; }
                    if (lastLook.TryGetValue(look, out var prev) && prev == f.key) ready.Add(f); // unchanged twice in a row: done saving
                    else { lastLook[look] = f.key; lock (dirty) pending.Add(x.id); }
                    if (ready.Count >= 500) { lock (dirty) pending.Add(x.id); break; }
                }
                if (ready.Count == 0) continue;
                var batch = Guid.NewGuid().ToString("N");
                inFlight[batch] = (x.id, ready.Select(f => f.rel).ToList(), ready.Select(f => f.key).ToList());
                foreach (var f in ready) busy.Add(x.id + "|" + f.rel);
                Send(x.peer, batch, x.id, ready.Select(f =>
                {
                    var i = f.rel.LastIndexOf('/');
                    return (f.full, i < 0 ? "" : f.rel.Substring(0, i), new DateTimeOffset(f.mtime).ToUnixTimeMilliseconds(), new DateTimeOffset(f.changed).ToUnixTimeMilliseconds());
                }).ToList());
            }
        }

        public void Done(string batch, string result)
        {
            if (!inFlight.Remove(batch, out var b)) return;
            foreach (var r in b.rels) busy.Remove(b.sid + "|" + r);
            if (result == "done")
            {
                if (!ledger.TryGetValue(b.sid, out var l)) ledger[b.sid] = l = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                for (int i = 0; i < b.rels.Count; i++) l[b.rels[i]] = b.keys[i];
                Save(b.sid);
            }
            else { retryAfter[b.sid] = DateTime.UtcNow.AddSeconds(result == "offline" ? 20 : result == "declined" ? 600 : 60); lock (dirty) pending.Add(b.sid); }
        }

        public void Add(Sync x)
        {
            Syncs.RemoveAll(y => y.id == x.id);
            Syncs.Add(x);
            if (!ledger.ContainsKey(x.id)) ledger[x.id] = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            Save(x.id);
            DoReport();
            Watch();
            lock (dirty) dirty.Add(x.id);
        }

        public void Activate(string id, string peer)
        {
            var x = Syncs.FirstOrDefault(y => y.id == id && y.peer == peer);
            if (x == null) return;
            x.active = true;
            Save();
            DoReport();
            lock (dirty) dirty.Add(id);
        }

        public void Remove(string id)
        {
            Syncs.RemoveAll(y => y.id == id);
            ledger.Remove(id);
            try { File.Delete(LedgerFile(id)); } catch { }
            Save();
            DoReport();
            Watch();
        }

        /// A file arrived and was saved into the folder: remember it so it isn't sent straight back.
        public void Received(string sid, string rel, string full)
        {
            try
            {
                var f = new FileInfo(full);
                if (!ledger.TryGetValue(sid, out var l)) ledger[sid] = l = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                l[rel] = Key(f.Length, f.LastWriteTimeUtc);
                Save(sid);
            }
            catch { }
        }
    }

    /// <summary>Fonts made once and reused: the cards redraw many times a second, and making fonts each time is slow.</summary>
    static class Fonts
    {
        static readonly Dictionary<(string, float, FontStyle), Font> cache = new();
        public static Font Get(string family, float px, FontStyle style = FontStyle.Regular)
        {
            px = (float)Math.Round(px, 1);
            lock (cache)
            {
                if (!cache.TryGetValue((family, px, style), out var f)) cache[(family, px, style)] = f = new Font(family, px, style, GraphicsUnit.Pixel);
                return f;
            }
        }
    }

    sealed class RequestCard : Form
    {
        /// <summary>What the page tells us about a request (all optional: older pages only send title/body).</summary>
        public sealed class Info { public string From, Device, What, Kind, Size; public int Count; public bool Mine; }

        public readonly string Tag2;
        readonly string title, body;
        readonly Info info;
        readonly Action<string, string> answer;
        readonly Action open;
        readonly System.Windows.Forms.Timer anim = new System.Windows.Forms.Timer { Interval = 15 };
        readonly Stopwatch clock = Stopwatch.StartNew();
        double startAt = -1, endAt = -1, moveAt = -1, bornAt;
        int fromY, toY, baseX, fromX;
        public int Slot;
        RectangleF accR, decR, openR;
        string hover, pressed;
        static readonly List<RequestCard> Open = new List<RequestCard>();
        /// <summary>How many requests are waiting in the top-right corner. The progress card sits below them.</summary>
        public static int Waiting => Open.Count;
        public static event Action StackChanged;
        static bool Calm => !SystemInformation.UIEffectsEnabled;
        float K => DeviceDpi / 96f;

        static readonly Color Raised = Color.FromArgb(23, 33, 54), Raised2 = Color.FromArgb(31, 44, 71), Line = Color.FromArgb(48, 62, 92),
            Paper = Color.FromArgb(237, 242, 250), Dim = Color.FromArgb(147, 161, 184), Signal = Color.FromArgb(92, 200, 255),
            Beam = Color.FromArgb(47, 107, 255), Good = Color.FromArgb(74, 222, 154), Bad = Color.FromArgb(255, 123, 123);

        public static void ShowFor(string tag, string title, string body, Info info, Action<string, string> answer, Action open)
        {
            if (Open.Any(c => c.Tag2 == tag)) return;
            var card = new RequestCard(tag, title, body, info ?? new Info(), answer, open);
            Open.Add(card);
            card.Slot = Open.Count - 1;
            card.Appear();
            StackChanged?.Invoke();
            try { System.Media.SystemSounds.Asterisk.Play(); } catch { }
        }

        public static void CloseFor(string tag)
        {
            var c = Open.FirstOrDefault(x => x.Tag2 == tag);
            c?.Disappear();
        }

        RequestCard(string tag, string title, string body, Info info, Action<string, string> answer, Action open)
        {
            Tag2 = tag; this.title = title; this.body = body; this.info = info; this.answer = answer; this.open = open;
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            StartPosition = FormStartPosition.Manual;
            AutoScaleMode = AutoScaleMode.None;
            BackColor = Raised;
            SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
            float k = DeviceDpi / 96f;
            Size = new Size((int)(372 * k), (int)(142 * k));
            Layout2();
            anim.Tick += (s, e) => Step();
        }

        void Layout2()
        {
            float k = K, m = 16 * k, bw = 100 * k, bh = 34 * k, y = Height - m - bh;
            accR = new RectangleF(Width - m - bw, y, bw, bh);
            decR = new RectangleF(accR.X - 8 * k - bw, y, bw, bh);
            openR = new RectangleF(m - 4 * k, y, 92 * k, bh);
        }

        protected override bool ShowWithoutActivation => true;

        protected override CreateParams CreateParams
        {
            get
            {
                var cp = base.CreateParams;
                cp.ExStyle |= 0x08000000 | 0x00000080 | 0x00000008; // never activate, no taskbar button, always on top
                return cp;
            }
        }

        [System.Runtime.InteropServices.DllImport("dwmapi.dll")]
        static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int value, int size);

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            int round = 2, border = 0x00A0703A, dark = 1; // rounded corners, soft blue border (BGR), dark frame
            try
            {
                DwmSetWindowAttribute(Handle, 33, ref round, sizeof(int));
                DwmSetWindowAttribute(Handle, 34, ref border, sizeof(int));
                DwmSetWindowAttribute(Handle, 20, ref dark, sizeof(int));
            }
            catch { }
        }

        // ---------- placement and motion ----------
        // Cards slide in from the right edge (like Windows' own notifications), stack downwards from the
        // top-right corner, close up the gap when one goes, and slide back out to the right.
        Point SlotPoint(int slot)
        {
            var area = Screen.PrimaryScreen.WorkingArea;
            int m = (int)(14 * K);
            return new Point(area.Right - Width - m, area.Top + m + slot * (Height + (int)(10 * K)));
        }

        void Appear()
        {
            var p = SlotPoint(Slot);
            baseX = p.X; toY = fromY = p.Y; fromX = p.X + (int)(56 * K);
            bornAt = clock.Elapsed.TotalMilliseconds;
            if (Calm) { Location = p; Show(); return; }
            Opacity = 0;
            Location = new Point(fromX, p.Y);
            Show();
            startAt = bornAt;
            anim.Start();
        }

        void Disappear()
        {
            if (!Open.Remove(this)) return;
            for (int i = 0; i < Open.Count; i++) Open[i].MoveTo(i);
            StackChanged?.Invoke();
            if (Calm) { Close(); return; }
            endAt = clock.Elapsed.TotalMilliseconds;
            fromX = Location.X;
            startAt = -1;
            anim.Start();
        }

        void MoveTo(int slot)
        {
            Slot = slot;
            var p = SlotPoint(slot);
            fromY = Location.Y; toY = p.Y; baseX = p.X;
            if (Calm) { Location = p; return; }
            moveAt = clock.Elapsed.TotalMilliseconds;
            anim.Start();
        }

        static double EaseOutCubic(double t) => 1 - Math.Pow(1 - t, 3);
        static double EaseInCubic(double t) => t * t * t;
        // A single soft overshoot (much gentler than the classic "back" curve).
        static double EaseOutSoft(double t) { const double c1 = 0.9, c3 = c1 + 1; return 1 + c3 * Math.Pow(t - 1, 3) + c1 * Math.Pow(t - 1, 2); }

        void Step()
        {
            double now = clock.Elapsed.TotalMilliseconds;
            if (endAt >= 0)
            {
                double t = Math.Min(1, (now - endAt) / 220);
                Location = new Point(fromX + (int)Math.Round(EaseInCubic(t) * 60 * K), Location.Y);
                Opacity = 1 - EaseOutCubic(t);
                if (t >= 1) { anim.Stop(); Close(); }
                return;
            }
            int x = Location.X, y = Location.Y;
            if (startAt >= 0)
            {
                double t = Math.Min(1, (now - startAt) / 420);
                x = fromX + (int)Math.Round((baseX - fromX) * EaseOutSoft(t));
                Opacity = Math.Min(1, EaseOutCubic(Math.Min(1, t * 1.8)));
                if (t >= 1) { startAt = -1; x = baseX; }
            }
            if (moveAt >= 0)
            {
                double t = Math.Min(1, (now - moveAt) / 300);
                y = fromY + (int)Math.Round((toY - fromY) * EaseOutCubic(t));
                if (t >= 1) { moveAt = -1; y = toY; }
            }
            if (x != Location.X || y != Location.Y) Location = new Point(x, y);
            bool moving = startAt >= 0 || moveAt >= 0;
            // Moving: ~60 fps. Just waiting: the slow ripple only needs ~20 fps, and only around the sender's disc.
            anim.Interval = moving ? 15 : 50;
            if (moving) { Invalidate(); return; }
            if (now - bornAt < RippleMs) { Invalidate(RippleArea()); return; }
            // Waited a while: the ripple settles and the card stays still, costing nothing however long it waits.
            Invalidate();
            anim.Stop();
        }

        const double RippleMs = 20000;
        Rectangle RippleArea()
        {
            float k = K, m = 16 * k, d = 44 * k, reach = d / 2 + 16 * k, c = m + d / 2;
            return Rectangle.Inflate(new Rectangle((int)(c - reach), (int)(c - reach), (int)(reach * 2), (int)(reach * 2)), 2, 2);
        }

        // ---------- mouse ----------
        string HitTest(Point p) => accR.Contains(p) ? "accept" : decR.Contains(p) ? "decline" : openR.Contains(p) ? "open" : null;

        protected override void OnMouseMove(MouseEventArgs e)
        {
            base.OnMouseMove(e);
            var h = HitTest(e.Location);
            if (h != hover) { hover = h; Cursor = h != null ? Cursors.Hand : Cursors.Default; Invalidate(); }
        }

        protected override void OnMouseLeave(EventArgs e) { base.OnMouseLeave(e); hover = pressed = null; Invalidate(); }
        protected override void OnMouseDown(MouseEventArgs e) { base.OnMouseDown(e); pressed = HitTest(e.Location); Invalidate(); }

        protected override void OnMouseUp(MouseEventArgs e)
        {
            base.OnMouseUp(e);
            var h = HitTest(e.Location);
            bool same = h != null && h == pressed;
            pressed = null;
            Invalidate();
            if (!same) return;
            if (h == "open") { open(); Disappear(); }
            else { answer(Tag2, h); Disappear(); }
        }

        // ---------- drawing ----------
        static string iconFont;
        static string IconFont()
        {
            if (iconFont != null) return iconFont;
            using var fonts = new System.Drawing.Text.InstalledFontCollection();
            iconFont = fonts.Families.Any(f => f.Name == "Segoe Fluent Icons") ? "Segoe Fluent Icons"
                : fonts.Families.Any(f => f.Name == "Segoe MDL2 Assets") ? "Segoe MDL2 Assets" : "";
            return iconFont;
        }

        static string DeviceGlyph(string kind) => kind switch
        {
            "android" or "iphone" or "phone" => "",   // phone
            "ipad" or "tablet" => "",                  // tablet
            "mac" or "chromebook" or "laptop" => "",   // laptop
            "windows" or "desktop" => "",               // monitor
            "allinone" => "\uE7F4",                     // monitor
            "mini" or "studio" or "tower" => "\uE977",  // PC
            _ => "",                       // globe (a browser)
        };

        static (string glyph, Color color, string label) KindLook(string kind) => kind switch
        {
            "photo" => ("", Color.FromArgb(92, 200, 255), "Photo"),
            "video" => ("", Color.FromArgb(182, 156, 255), "Video"),
            "audio" => ("", Color.FromArgb(255, 159, 107), "Audio"),
            "doc" => ("", Color.FromArgb(143, 176, 255), "Document"),
            "archive" => ("", Color.FromArgb(255, 209, 102), "Archive"),
            "folder" => ("", Color.FromArgb(74, 222, 154), "Folder"),
            "text" => ("", Color.FromArgb(182, 194, 214), "Text"),
            "link" => ("", Color.FromArgb(92, 200, 255), "Link"),
            "many" => ("", Color.FromArgb(143, 176, 255), "Files"),
            _ => ("", Color.FromArgb(182, 194, 214), "File"),
        };

        static GraphicsPath Rounded(RectangleF r, float rad)
        {
            var p = new GraphicsPath();
            float d = rad * 2;
            p.AddArc(r.X, r.Y, d, d, 180, 90);
            p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
            p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
            p.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
            p.CloseFigure();
            return p;
        }

        void Glyph(Graphics g, string glyph, float size, Color color, RectangleF box)
        {
            var name = IconFont();
            if (name == "") return;
            var f = Fonts.Get(name, size);
            using var b = new SolidBrush(color);
            using var fmt = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center };
            g.DrawString(glyph, f, b, box, fmt);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            try { PaintCard(e.Graphics); }
            catch { try { PaintPlain(e.Graphics); } catch { } }
        }

        void PaintPlain(Graphics g)
        {
            float k = K;
            g.Clear(Raised);
            var f = Fonts.Get("Segoe UI", 12f * k);
            using var paper = new SolidBrush(Paper);
            g.DrawString(title, f, paper, new RectangleF(14 * k, 14 * k, Width - 28 * k, 40 * k));
            g.DrawString(body, f, Brushes.Gray, 14 * k, 56 * k);
            using var accent = new SolidBrush(Beam);
            g.FillRectangle(accent, accR); g.DrawString("Accept", f, Brushes.White, accR.X + 22 * k, accR.Y + 8 * k);
            using var dark = new SolidBrush(Raised2);
            g.FillRectangle(dark, decR); g.DrawString("Decline", f, paper, decR.X + 20 * k, decR.Y + 8 * k);
        }

        void PaintCard(Graphics g)
        {
            float k = K;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;
            // A faint wash of the signal colour from the top-left, so the card glows rather than sits flat.
            using (var bg = new LinearGradientBrush(ClientRectangle, Color.FromArgb(28, 42, 70), Raised, LinearGradientMode.ForwardDiagonal)) g.FillRectangle(bg, ClientRectangle);

            float m = 16 * k;
            // Sender: a gradient disc with the device's icon and a slow ripple (the same as the web card).
            float d = 44 * k, cx = m + d / 2, cy = m + d / 2;
            if (!Calm && clock.Elapsed.TotalMilliseconds - bornAt < RippleMs)
            {
                double now = clock.Elapsed.TotalMilliseconds - bornAt;
                for (int i = 0; i < 2; i++)
                {
                    double ph = ((now + i * 1200) % 2400) / 2400;
                    float rr = d / 2 + (float)(EaseOutCubic(ph) * 14 * k);
                    using var wave = new Pen(Color.FromArgb((int)(120 * (1 - ph)), Signal), 1.4f * k);
                    g.DrawEllipse(wave, cx - rr, cy - rr, rr * 2, rr * 2);
                }
            }
            var disc = new RectangleF(cx - d / 2, cy - d / 2, d, d);
            using (var db = new LinearGradientBrush(disc, Beam, Signal, 45f)) g.FillEllipse(db, disc);
            using (var ring = new Pen(Color.FromArgb(70, 255, 255, 255), 1f * k)) g.DrawEllipse(ring, disc.X + .5f * k, disc.Y + .5f * k, disc.Width - k, disc.Height - k);
            Glyph(g, DeviceGlyph(info.Device ?? ""), 20 * k, Color.White, disc);

            // Who, and what they want to send.
            float left = m + d + 14 * k, right = Width - m;
            var nameFont = Fonts.Get("Segoe UI Semibold", 14f * k);
            var subFont = Fonts.Get("Segoe UI", 12.5f * k);
            var smallFont = Fonts.Get("Segoe UI", 12f * k);
            using var paper = new SolidBrush(Paper);
            using var dim = new SolidBrush(Dim);
            using var oneLine = new StringFormat(StringFormatFlags.NoWrap) { Trimming = StringTrimming.EllipsisCharacter };
            bool rich = !string.IsNullOrEmpty(info.From);
            if (rich)
            {
                g.DrawString(info.From, nameFont, paper, new RectangleF(left, m - 2 * k, right - left, 20 * k), oneLine);
                var sub = info.Mine ? "One of your devices · wants to send you" : "wants to send you";
                using var subBrush = new SolidBrush(info.Mine ? Color.FromArgb(150, Good) : Dim);
                g.DrawString(sub, subFont, subBrush, new RectangleF(left, m + 18 * k, right - left, 18 * k), oneLine);

                // The thing itself: a tinted chip with a glyph by kind, the name and the size.
                var (kg, kc, _) = KindLook(info.Kind ?? "");
                var chip = new RectangleF(left - 2 * k, m + 42 * k, right - left + 2 * k, 30 * k);
                using (var cp = Rounded(chip, 8 * k))
                {
                    using var cb = new SolidBrush(Color.FromArgb(14, 255, 255, 255));
                    g.FillPath(cb, cp);
                    using var cl = new Pen(Line, 1f);
                    g.DrawPath(cl, cp);
                }
                var gbox = new RectangleF(chip.X + 6 * k, chip.Y + 4 * k, 22 * k, 22 * k);
                using (var gp = Rounded(gbox, 6 * k)) using (var gb = new SolidBrush(Color.FromArgb(40, kc))) g.FillPath(gb, gp);
                Glyph(g, kg, 13 * k, kc, gbox);
                string sizeText = string.IsNullOrEmpty(info.Size) ? "" : info.Size;
                float sw = sizeText == "" ? 0 : g.MeasureString(sizeText, smallFont).Width + 4 * k;
                var what = (info.What ?? "").Trim('"');
                if (what.StartsWith("the folder \"")) what = what.Substring(12).TrimEnd('"');
                g.DrawString(what, subFont, paper, new RectangleF(gbox.Right + 8 * k, chip.Y + 6 * k, chip.Right - gbox.Right - 16 * k - sw, 18 * k), oneLine);
                if (sw > 0)
                    using (var far = new StringFormat(StringFormatFlags.NoWrap) { Alignment = StringAlignment.Far })
                        g.DrawString(sizeText, smallFont, dim, new RectangleF(chip.Right - 8 * k - sw, chip.Y + 7 * k, sw, 18 * k), far);
            }
            else
            {
                // An older page sent only a sentence: show it as before, just tidier.
                using var wrap = new StringFormat { Trimming = StringTrimming.EllipsisCharacter };
                g.DrawString(title, nameFont, paper, new RectangleF(left, m - 2 * k, right - left, 40 * k), wrap);
                g.DrawString(body, subFont, dim, new RectangleF(left, m + 40 * k, right - left, 18 * k), oneLine);
            }

            // Buttons: Decline (quiet, turns red on hover), Accept (Beam blue, glows on hover).
            var btnFont = Fonts.Get("Segoe UI Semibold", 13f * k);
            using var center = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center };
            DrawButton(g, decR, "Decline", "", false, btnFont, center);
            DrawButton(g, accR, "Accept", "", true, btnFont, center);
            // "Open Beam" link
            var lf = Fonts.Get("Segoe UI", 12.5f * k, hover == "open" ? FontStyle.Underline : FontStyle.Regular);
            using (var lb = new SolidBrush(hover == "open" ? Paper : Signal))
            using (var lfmt = new StringFormat { LineAlignment = StringAlignment.Center })
                g.DrawString("Open Beam", lf, lb, openR, lfmt);
        }

        void DrawButton(Graphics g, RectangleF r, string text, string glyph, bool primary, Font font, StringFormat center)
        {
            float k = K;
            bool hot = hover == (primary ? "accept" : "decline"), down = pressed == (primary ? "accept" : "decline");
            var rr = down ? RectangleF.Inflate(r, -1.2f * k, -1.2f * k) : r;
            using var path = Rounded(rr, 9 * k);
            if (primary)
            {
                if (hot && !down)
                    using (var glow = new Pen(Color.FromArgb(60, Beam), 6 * k)) g.DrawPath(glow, path);
                using var b = new LinearGradientBrush(rr, hot ? Color.FromArgb(74, 128, 255) : Beam, hot ? Color.FromArgb(88, 160, 255) : Color.FromArgb(63, 139, 255), LinearGradientMode.ForwardDiagonal);
                g.FillPath(b, path);
                using var hi = new Pen(Color.FromArgb(45, 255, 255, 255), 1f);
                g.DrawLine(hi, rr.X + 9 * k, rr.Y + 1, rr.Right - 9 * k, rr.Y + 1);
            }
            else
            {
                using var b = new SolidBrush(hot ? Color.FromArgb(22, Bad) : Color.FromArgb(10, 255, 255, 255));
                g.FillPath(b, path);
                using var pen = new Pen(hot ? Color.FromArgb(110, Bad) : Line, 1f);
                g.DrawPath(pen, path);
            }
            Color fg = primary ? Color.White : hot ? Bad : Paper;
            using var fb = new SolidBrush(fg);
            float tw = g.MeasureString(text, font).Width;
            bool hasIcon = IconFont() != "";
            float iw = hasIcon ? 12 * k + 6 * k : 0, total = iw + tw, x0 = rr.X + (rr.Width - total) / 2;
            if (hasIcon) Glyph(g, glyph, 11 * k, fg, new RectangleF(x0, rr.Y, 12 * k, rr.Height));
            g.DrawString(text, font, fb, new RectangleF(x0 + iw - 2 * k, rr.Y, tw + 4 * k, rr.Height), new StringFormat { LineAlignment = StringAlignment.Center });
        }
    }

    sealed class ProgressPopup : Form
    {
        string title = "", detail = "", state = "active", dir = "in";
        double pct;           // where the bar is going
        double shownPct;      // where the bar is drawn (eases toward pct)
        bool regionCorners;
        readonly System.Windows.Forms.Timer hideTimer = new System.Windows.Forms.Timer();
        // Animation: one ~60 fps timer drives entering, leaving, the bar, the badge pop and the shake.
        readonly System.Windows.Forms.Timer anim = new System.Windows.Forms.Timer { Interval = 15 };
        readonly Stopwatch clock = Stopwatch.StartNew();
        double enterAt = -1, leaveAt = -1, popAt = -1, shakeAt = -1, lastStep, activeSince = -1;
        int baseX, baseY;
        double restY = -1;    // where the card rests right now (eases toward baseY when requests come and go)
        public event Action Clicked;

        public ProgressPopup()
        {
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            StartPosition = FormStartPosition.Manual;
            AutoScaleMode = AutoScaleMode.None;
            BackColor = Color.FromArgb(23, 33, 54);
            Cursor = Cursors.Hand;
            SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.OptimizedDoubleBuffer, true);
            hideTimer.Tick += (s, e) => { hideTimer.Stop(); SlideAway(); };
            anim.Tick += (s, e) => Step();
            RequestCard.StackChanged += Restack;
        }

        /// <summary>Top-right corner, the same place requests appear, just below any that are waiting.</summary>
        void Place()
        {
            var area = Screen.PrimaryScreen.WorkingArea;
            int m = (int)(14 * K);
            baseX = area.Right - (int)(332 * K) - m;
            baseY = area.Top + m + RequestCard.Waiting * ((int)(142 * K) + (int)(10 * K));
        }

        void Restack()
        {
            if (!Visible) return;
            Place();
            if (Calm) { restY = baseY; Location = new Point(baseX, baseY); }
            else if (!anim.Enabled) anim.Start();
        }

        protected override bool ShowWithoutActivation => true;

        protected override CreateParams CreateParams
        {
            get
            {
                var cp = base.CreateParams;
                cp.ExStyle |= 0x08000000 | 0x00000080 | 0x00000008; // never activate, no taskbar button, always on top
                return cp;
            }
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            // Windows 11 rounds the corners and draws the border for us; older versions get a clipped shape.
            int round = 2, border = 0x0052372A;
            try
            {
                regionCorners = DwmSetWindowAttribute(Handle, 33, ref round, sizeof(int)) != 0;
                DwmSetWindowAttribute(Handle, 34, ref border, sizeof(int));
            }
            catch { regionCorners = true; }
        }

        float K => DeviceDpi / 96f;
        double Now => clock.Elapsed.TotalMilliseconds;
        static bool Calm => !SystemInformation.UIEffectsEnabled; // "Animation effects" off in Windows settings

        static double EaseOutBack(double t) { const double c1 = 1.70158, c3 = c1 + 1; return 1 + c3 * Math.Pow(t - 1, 3) + c1 * Math.Pow(t - 1, 2); }
        static double EaseOutCubic(double t) => 1 - Math.Pow(1 - t, 3);
        static double EaseInCubic(double t) => t * t * t;

        public void Set(bool show, string newTitle, string newDetail, double fraction, string newState, string newDir, int holdMs)
        {
            hideTimer.Stop();
            bool ended = newState == "done" || newState == "failed";
            if (!show || (ended && holdMs <= 0)) { SlideAway(); return; }
            if (newState != state)
            {
                activeSince = newState == "active" ? Now : -1;
                if (newState == "done") popAt = Now;
                if (newState == "failed") { popAt = Now; shakeAt = Now; }
            }
            title = newTitle ?? "";
            detail = newDetail ?? "";
            pct = Math.Max(0, Math.Min(1, fraction));
            if (newState == "done") pct = 1;
            state = newState;
            dir = newDir;
            int w = (int)(332 * K), h = (int)(78 * K);
            Place();
            if (Width != w || Height != h)
            {
                Size = new Size(w, h);
                if (regionCorners)
                {
                    using var path = new GraphicsPath();
                    int r = (int)(20 * K);
                    path.AddArc(0, 0, r, r, 180, 90);
                    path.AddArc(w - r, 0, r, r, 270, 90);
                    path.AddArc(w - r, h - r, r, r, 0, 90);
                    path.AddArc(0, h - r, r, r, 90, 90);
                    path.CloseFigure();
                    var oldRegion = Region;
                    Region = new Region(path);
                    oldRegion?.Dispose();
                }
            }
            if (!Visible || leaveAt >= 0)
            {
                // Slide down from the top edge and fade in (or come back if it was on its way out).
                if (!Visible) { shownPct = pct; restY = baseY; Opacity = Calm ? 1 : 0; Location = new Point(baseX, baseY - (Calm ? 0 : (int)(28 * K))); Show(); }
                leaveAt = -1;
                enterAt = Calm ? -1 : Now;
            }
            if (Calm) { shownPct = pct; restY = baseY; Location = new Point(baseX, baseY); Opacity = 1; }
            if (!anim.Enabled && !Calm) anim.Start();
            if (Now - lastStep > 500) shownPct = pct; // animation timer not ticking: don't let the bar lag
            Invalidate();
            if (ended) { hideTimer.Interval = Math.Max(500, holdMs); hideTimer.Start(); }
        }

        void SlideAway()
        {
            if (!Visible) return;
            if (Calm) { Hide(); return; }
            if (leaveAt < 0) leaveAt = Now;
            enterAt = -1;
            if (!anim.Enabled) anim.Start();
        }

        void Step()
        {
            if (!Visible) { anim.Stop(); enterAt = leaveAt = shakeAt = -1; return; }
            double now = Now;
            restY += (baseY - restY) * 0.22; // glide when the requests above come or go
            if (Math.Abs(baseY - restY) < 0.5) restY = baseY;
            int rest = (int)Math.Round(restY);
            int x = baseX, y = rest;
            double opacity = 1;
            if (enterAt >= 0)
            {
                double t = Math.Min(1, (now - enterAt) / 420);
                y = rest - (int)Math.Round((1 - EaseOutBack(t)) * 28 * K);
                opacity = EaseOutCubic(Math.Min(1, t * 1.6));
                if (t >= 1) enterAt = -1;
            }
            if (leaveAt >= 0)
            {
                double t = Math.Min(1, (now - leaveAt) / 260);
                y = rest - (int)Math.Round(EaseInCubic(t) * 22 * K);
                opacity = 1 - EaseOutCubic(t);
                if (t >= 1) { leaveAt = -1; anim.Stop(); Hide(); Opacity = 1; return; }
            }
            if (shakeAt >= 0)
            {
                double t = Math.Min(1, (now - shakeAt) / 480);
                x = baseX + (int)Math.Round(Math.Sin(t * Math.PI * 5) * 8 * K * (1 - t));
                if (t >= 1) shakeAt = -1;
            }
            if (Location.X != x || Location.Y != y) Location = new Point(x, y);
            if (Math.Abs(Opacity - opacity) > 0.01) Opacity = opacity;
            // The bar glides toward its target instead of jumping.
            shownPct += (pct - shownPct) * 0.18;
            if (Math.Abs(pct - shownPct) < 0.0005) shownPct = pct;
            Invalidate();
            bool running = state == "active";
            bool busy = enterAt >= 0 || leaveAt >= 0 || shakeAt >= 0 || restY != baseY || shownPct != pct || (popAt >= 0 && now - popAt <= 700);
            // Only the "waiting" arc is moving: ~25 fps, and gentler still once it's been waiting a while.
            anim.Interval = busy ? 15 : (activeSince >= 0 && now - activeSince > 20000 ? 80 : 40);
            if (!busy && !running) anim.Stop();
            lastStep = now;
        }

        protected override void OnMouseClick(MouseEventArgs e)
        {
            base.OnMouseClick(e);
            SlideAway();
            Clicked?.Invoke();
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            try { PaintCard(e.Graphics); }
            catch
            {
                // Never let a drawing problem freeze the card: fall back to a plain version.
                try { PaintPlain(e.Graphics); } catch { }
            }
        }

        void PaintPlain(Graphics g)
        {
            float k = K;
            g.Clear(BackColor);
            var font = Fonts.Get("Segoe UI", 13f * k, FontStyle.Regular);
            using var paper = new SolidBrush(Color.FromArgb(237, 242, 250));
            g.DrawString(title + "  " + (int)Math.Floor(pct * 100) + "%", font, paper, 14 * k, 14 * k);
            g.DrawString(detail, font, Brushes.Gray, 14 * k, 34 * k);
            g.FillRectangle(Brushes.DimGray, 14 * k, ClientSize.Height - 18 * k, ClientSize.Width - 28 * k, 4 * k);
            using (var bar = new SolidBrush(Color.FromArgb(92, 200, 255))) g.FillRectangle(bar, 14 * k, ClientSize.Height - 18 * k, (float)((ClientSize.Width - 28 * k) * pct), 4 * k);
        }

        void PaintCard(Graphics g)
        {
            float k = K;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality; // fills and outlines on the same half-pixel grid, so the halo stays centred on the badge
            g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;
            g.Clear(BackColor);
            Color accent = state == "done" ? Color.FromArgb(74, 222, 154)
                : state == "failed" ? Color.FromArgb(255, 123, 123)
                : state == "paused" ? Color.FromArgb(147, 161, 184)
                : Color.FromArgb(92, 200, 255);

            // round badge with an arrow (down = receiving, up = sending), tick, cross or pause
            float pad = 14 * k, d = 36 * k;
            double now = Now;
            // Finishing pops the badge; while running, a soft ring breathes around it.
            float pop = 1f;
            if (popAt >= 0 && now - popAt < 700) { double t = (now - popAt) / 700; pop = (float)(t < 0.35 ? 0.6 + EaseOutBack(t / 0.35) * 0.55 : 1.15 - (t - 0.35) / 0.65 * 0.15); }
            float bx = pad + d / 2, by = 13 * k + d / 2;
            if (state == "active" && !Calm)
            {
                double ph = (now % 1600) / 1600;
                float rr = d / 2 + (float)(ph * 8 * k);
                using var halo = new Pen(Color.FromArgb((int)(110 * (1 - ph)), accent), 1.6f * k);
                g.DrawEllipse(halo, bx - rr, by - rr, rr * 2, rr * 2);
            }
            var badge = new RectangleF(bx - d * pop / 2, by - d * pop / 2, d * pop, d * pop);
            using (var b = new SolidBrush(Color.FromArgb(38, accent))) g.FillEllipse(b, badge);
            d *= pop;
            using (var pen = new Pen(accent, 2.2f * k) { StartCap = LineCap.Round, EndCap = LineCap.Round, LineJoin = LineJoin.Round })
            {
                float cx = badge.X + d / 2, cy = badge.Y + d / 2, a = 6.5f * k * pop;
                if (state == "done")
                    g.DrawLines(pen, new[] { new PointF(cx - a, cy + a * 0.1f), new PointF(cx - a * 0.3f, cy + a * 0.75f), new PointF(cx + a, cy - a * 0.65f) });
                else if (state == "failed")
                {
                    g.DrawLine(pen, cx - a * 0.7f, cy - a * 0.7f, cx + a * 0.7f, cy + a * 0.7f);
                    g.DrawLine(pen, cx + a * 0.7f, cy - a * 0.7f, cx - a * 0.7f, cy + a * 0.7f);
                }
                else if (state == "paused")
                {
                    g.DrawLine(pen, cx - a * 0.45f, cy - a * 0.75f, cx - a * 0.45f, cy + a * 0.75f);
                    g.DrawLine(pen, cx + a * 0.45f, cy - a * 0.75f, cx + a * 0.45f, cy + a * 0.75f);
                }
                else
                {
                    float s = dir == "out" ? -1 : 1;
                    g.DrawLine(pen, cx, cy - a * s, cx, cy + a * s);
                    g.DrawLines(pen, new[] { new PointF(cx - a * 0.75f, cy + a * 0.25f * s), new PointF(cx, cy + a * s), new PointF(cx + a * 0.75f, cy + a * 0.25f * s) });
                }
            }

            float left = pad + 36 * k + 12 * k, right = ClientSize.Width - pad;
            var titleFont = Fonts.Get("Segoe UI Semibold", 13.5f * k, FontStyle.Regular);
            var smallFont = Fonts.Get("Segoe UI", 12.5f * k, FontStyle.Regular);
            using var paper = new SolidBrush(Color.FromArgb(237, 242, 250));
            using var dim = new SolidBrush(Color.FromArgb(147, 161, 184));
            using var oneLine = new StringFormat(StringFormatFlags.NoWrap) { Trimming = StringTrimming.EllipsisCharacter };
            using var farRight = new StringFormat(StringFormatFlags.NoWrap) { Alignment = StringAlignment.Far };
            bool running = state == "active" || state == "paused";
            float pctWidth = running ? g.MeasureString("100%", smallFont).Width + 4 * k : 0;
            g.DrawString(title, titleFont, paper, new RectangleF(left, 11 * k, right - left - pctWidth, 20 * k), oneLine);
            if (running) g.DrawString((int)Math.Floor(shownPct * 100) + "%", smallFont, dim, new RectangleF(right - pctWidth, 12.5f * k, pctWidth, 20 * k), farRight);
            g.DrawString(detail, smallFont, dim, new RectangleF(left, 31 * k, right - left, 18 * k), oneLine);

            // progress bar
            var track = new RectangleF(left + 2 * k, ClientSize.Height - 18 * k, right - left - 2 * k, 4 * k);
            using (var trackBrush = new SolidBrush(Color.FromArgb(30, 255, 255, 255))) FillPill(g, trackBrush, track);
            float fill = (float)(track.Width * shownPct);
            if (fill >= track.Height)
            {
                var fillRect = new RectangleF(track.X, track.Y, fill, track.Height);
                using var fillBrush = new SolidBrush(accent);
                FillPill(g, fillBrush, fillRect);
                // A highlight sweeps along the filled part while data moves.
                if (state == "active" && !Calm && fill > 30 * k)
                {
                    float sw = 46 * k, sx = track.X - sw + (float)((now % 1300) / 1300) * (fill + sw);
                    var shine = new RectangleF(sx, track.Y, sw, track.Height);
                    using var lg = new LinearGradientBrush(shine, Color.FromArgb(0, 255, 255, 255), Color.FromArgb(0, 255, 255, 255), LinearGradientMode.Horizontal);
                    lg.InterpolationColors = new ColorBlend { Colors = new[] { Color.FromArgb(0, 255, 255, 255), Color.FromArgb(150, 255, 255, 255), Color.FromArgb(0, 255, 255, 255) }, Positions = new[] { 0f, 0.5f, 1f } };
                    var clip = g.Clip;
                    using (var p = new GraphicsPath()) { p.AddRectangle(fillRect); g.SetClip(p); }
                    g.FillRectangle(lg, shine);
                    g.Clip = clip;
                }
            }
        }

        static void FillPill(Graphics g, Brush brush, RectangleF r)
        {
            using var p = new GraphicsPath();
            float d = r.Height;
            p.AddArc(r.X, r.Y, d, d, 90, 180);
            p.AddArc(r.Right - d, r.Y, d, d, 270, 180);
            p.CloseFigure();
            g.FillPath(brush, p);
        }

        [DllImport("dwmapi.dll")]
        static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int value, int size);
    }

    /// <summary>
    /// Keeps Beam up to date: checks the latest release every few hours, downloads it in the
    /// background, and swaps it in (a quick restart) when no transfer is running.
    /// </summary>
    sealed class Updater
    {
        static readonly string ManifestUrl = $"https://github.com/{Program.Repo}/releases/download/windows/windows.json";
        public static int Current => typeof(Updater).Assembly.GetName().Version?.Build ?? 0;
        static string Exe => Environment.ProcessPath;
        static string NewPath => Exe + ".new";
        static string OldPath => Exe + ".old";

        readonly MainForm form;
        readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer { Interval = 6 * 3600 * 1000 };
        readonly System.Windows.Forms.Timer applyTimer = new System.Windows.Forms.Timer { Interval = 15000 };
        static readonly System.Net.Http.HttpClient http = new System.Net.Http.HttpClient { Timeout = TimeSpan.FromMinutes(10) };
        bool checking;
        int ready; // version downloaded and waiting to be applied

        public Updater(MainForm form)
        {
            this.form = form;
            timer.Tick += (s, e) => CheckNow(false);
            applyTimer.Tick += (s, e) => TryApply();
        }

        public void Start()
        {
            timer.Start();
            var first = new System.Windows.Forms.Timer { Interval = 30000 };
            first.Tick += (s, e) => { first.Stop(); first.Dispose(); CheckNow(false); };
            first.Start();
        }

        /// <summary>Removes the previous version left behind by the last update.</summary>
        public static void CleanUp()
        {
            new Thread(() =>
            {
                for (int i = 0; i < 20; i++)
                {
                    try { if (File.Exists(OldPath)) File.Delete(OldPath); return; } catch { Thread.Sleep(500); }
                }
            }) { IsBackground = true }.Start();
        }

        public async void CheckNow(bool loud)
        {
            if (checking || Program.Repo.StartsWith("__")) return;
            checking = true;
            try
            {
                var json = await http.GetStringAsync(ManifestUrl);
                var d = JsonDocument.Parse(json).RootElement;
                int version = d.GetProperty("version").GetInt32();
                if (version <= Current || version <= ready)
                {
                    if (loud) form.Balloon("Beam", version <= Current ? "Beam is up to date." : "An update is ready and will install shortly.");
                    return;
                }
                // Download next to Beam.exe, check it, then wait for a quiet moment.
                var url = d.GetProperty("url").GetString();
                var want = d.GetProperty("sha256").GetString().ToLowerInvariant();
                using (var res = await http.GetAsync(url, System.Net.Http.HttpCompletionOption.ResponseHeadersRead))
                {
                    res.EnsureSuccessStatusCode();
                    using var src = await res.Content.ReadAsStreamAsync();
                    using var dst = new FileStream(NewPath, FileMode.Create, FileAccess.Write);
                    await src.CopyToAsync(dst);
                }
                string got;
                using (var f = File.OpenRead(NewPath)) got = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(f)).ToLowerInvariant();
                if (got != want) { File.Delete(NewPath); if (loud) form.Balloon("Beam", "The update download was damaged. It'll try again later."); return; }
                ready = version;
                if (loud) form.Balloon("Beam", "Updating to version 1.0." + version + "…");
                applyTimer.Start();
                TryApply();
            }
            catch (UnauthorizedAccessException)
            {
                if (loud) form.Balloon("Beam", "Beam can't update itself in this folder. Move Beam.exe to a folder you own, like Documents.");
            }
            catch
            {
                if (loud) form.Balloon("Beam", "Couldn't check for updates right now.");
            }
            finally { checking = false; }
        }

        // Swap in the new version once nothing is being sent or received.
        void TryApply()
        {
            if (ready == 0 || form.Busy || !File.Exists(NewPath)) return;
            applyTimer.Stop();
            try
            {
                if (File.Exists(OldPath)) File.Delete(OldPath);
                File.Move(Exe, OldPath);       // Windows lets a running program be renamed
                File.Move(NewPath, Exe);
            }
            catch
            {
                try { if (!File.Exists(Exe) && File.Exists(OldPath)) File.Move(OldPath, Exe); } catch { }
                return;
            }
            form.RestartForUpdate(Exe);
        }
    }
    /// <summary>
    /// Installs Beam for the current user (no admin rights needed): copies it to
    /// %LOCALAPPDATA%\Programs\Beam, adds a Start menu shortcut and an entry in
    /// Settings → Apps so it can be uninstalled like any other app.
    /// </summary>
    static class Installer
    {
        public const string QuitEvent = "Beam.Quit";
        const string UninstallKey = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\Beam";
        public static string Dir => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "Beam");
        public static string Exe => Path.Combine(Dir, "Beam.exe");
        static string StartMenuLink => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), "Beam.lnk");

        public static bool IsInstalledCopy =>
            string.Equals(Path.GetFullPath(Environment.ProcessPath), Path.GetFullPath(Exe), StringComparison.OrdinalIgnoreCase);

        /// <summary>Asks a running Beam to quit and waits for it to close.</summary>
        static bool CloseRunning()
        {
            if (!Mutex.TryOpenExisting("Beam.SingleInstance", out var m)) return true;
            m.Dispose();
            try { using var ev = new EventWaitHandle(false, EventResetMode.AutoReset, QuitEvent); ev.Set(); } catch { }
            for (int i = 0; i < 40; i++)
            {
                Thread.Sleep(250);
                if (!Mutex.TryOpenExisting("Beam.SingleInstance", out var m2)) return true;
                m2.Dispose();
            }
            return false;
        }

        /// <returns>true if this process should exit (the installed copy has been started).</returns>
        public static bool Install(string[] args)
        {
            try
            {
                if (!CloseRunning())
                {
                    MessageBox.Show("Beam is already running. Right-click the Beam icon in the system tray, choose Quit Beam, then open this file again.", "Beam");
                    return true;
                }
                Directory.CreateDirectory(Dir);
                var src = Environment.ProcessPath;
                if (File.Exists(Exe))
                {
                    var old = Exe + ".old";
                    try { if (File.Exists(old)) File.Delete(old); } catch { }
                    try { File.Delete(Exe); } catch { File.Move(Exe, old); }
                }
                File.Copy(src, Exe);
                CreateLink(StartMenuLink, Exe, "", "Beam: send files to your devices");
                using (var k = Registry.CurrentUser.CreateSubKey(UninstallKey))
                {
                    var v = typeof(Installer).Assembly.GetName().Version;
                    k.SetValue("DisplayName", "Beam");
                    k.SetValue("DisplayVersion", $"1.0.{v?.Build ?? 0}");
                    k.SetValue("Publisher", "Beam");
                    k.SetValue("DisplayIcon", Exe + ",0");
                    k.SetValue("InstallLocation", Dir);
                    k.SetValue("UninstallString", $"\"{Exe}\" --uninstall");
                    k.SetValue("NoModify", 1, RegistryValueKind.DWord);
                    k.SetValue("NoRepair", 1, RegistryValueKind.DWord);
                    k.SetValue("EstimatedSize", (int)(new FileInfo(Exe).Length / 1024), RegistryValueKind.DWord);
                }
                // Start the installed copy (passing along any files to send) and step aside.
                var pass = string.Join(" ", Array.ConvertAll(args, a => "\"" + a + "\"")) + " --installed";
                Process.Start(new ProcessStartInfo(Exe, pass) { UseShellExecute = false })?.Dispose();
                return true;
            }
            catch (Exception e)
            {
                // Couldn't install; just run from where we are.
                Debug.WriteLine(e);
                return false;
            }
        }

        public static void CreateLink(string link, string target, string args, string description)
        {
            var shellType = Type.GetTypeFromProgID("WScript.Shell");
            if (shellType == null) return;
            dynamic shell = Activator.CreateInstance(shellType);
            dynamic lnk = shell.CreateShortcut(link);
            lnk.TargetPath = target;
            lnk.Arguments = args;
            lnk.IconLocation = target + ",0";
            lnk.Description = description;
            lnk.Save();
        }

        public static void Uninstall()
        {
            if (MessageBox.Show("Remove Beam from this PC? This signs this PC out of Beam and deletes its settings.", "Beam",
                    MessageBoxButtons.OKCancel, MessageBoxIcon.Question) != DialogResult.OK) return;
            CloseRunning();
            void Try(Action a) { try { a(); } catch { } }
            Try(() => { using var k = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run", true); k?.DeleteValue("Beam", false); });
            Try(() => Registry.CurrentUser.DeleteSubKeyTree(@"Software\Classes\*\shell\Beam", false));
            Try(() => Registry.CurrentUser.DeleteSubKeyTree(@"Software\Classes\Directory\shell\Beam", false));
            Try(() => Registry.CurrentUser.DeleteSubKeyTree(@"Software\Beam", false));
            Try(() => Registry.CurrentUser.DeleteSubKeyTree(UninstallKey, false));
            Try(() => File.Delete(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.SendTo), "Beam.lnk")));
            Try(() => File.Delete(StartMenuLink));
            Try(() => ToastNotificationManagerCompat.Uninstall());
            var data = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Beam");
            // The program can't delete itself while running, so a short-lived helper finishes the job.
            Try(() => Process.Start(new ProcessStartInfo("cmd.exe",
                $"/c ping 127.0.0.1 -n 3 > nul & powershell -NoProfile -Command \"Get-AppxPackage Beam.Share | Remove-AppxPackage\" & rmdir /s /q \"{Dir}\" & rmdir /s /q \"{data}\"")
            { CreateNoWindow = true, UseShellExecute = false }));
            MessageBox.Show("Beam was removed.", "Beam");
        }
    }

    /// Converts iPhone formats into ones every Windows app opens: HEIC/HEIF photos to JPG and
    /// HEVC videos to H.264 MP4. Uses Windows' own codecs (HEVC Video Extensions must be installed).
    /// The original is replaced only once the new file is complete.
    static class Converter
    {
        public sealed class MissingCodec : Exception { }

        public static bool Warned;

        public static bool Enabled
        {
            get { try { using var k = Registry.CurrentUser.OpenSubKey(@"Software\Beam"); return !(k?.GetValue("convert") is int v && v == 0); } catch { return true; } }
            set { try { using var k = Registry.CurrentUser.CreateSubKey(@"Software\Beam"); k.SetValue("convert", value ? 1 : 0, RegistryValueKind.DWord); } catch { } }
        }

        static readonly string[] Photos = { ".heic", ".heif", ".hif" };
        static readonly string[] Videos = { ".mov", ".mp4", ".m4v", ".hevc" };

        public static bool Wants(string path)
        {
            var ext = Path.GetExtension(path).ToLowerInvariant();
            return Photos.Contains(ext) || Videos.Contains(ext);
        }

        /// Returns the new file's path, or null when nothing needed converting.
        public static async Task<string> Convert(string path)
        {
            var ext = Path.GetExtension(path).ToLowerInvariant();
            return Photos.Contains(ext) ? await Photo(path) : await Video(path);
        }

        static string FreeName(string dir, string baseName, string ext)
        {
            var p = Path.Combine(dir, baseName + ext);
            for (int n = 2; File.Exists(p); n++) p = Path.Combine(dir, $"{baseName} ({n}){ext}");
            return p;
        }

        static async Task<string> Photo(string path)
        {
            var src = await Windows.Storage.StorageFile.GetFileFromPathAsync(path);
            Windows.Graphics.Imaging.SoftwareBitmap bmp;
            Windows.Graphics.Imaging.BitmapPropertySet meta = null;
            using (var input = await src.OpenAsync(Windows.Storage.FileAccessMode.Read))
            {
                Windows.Graphics.Imaging.BitmapDecoder dec;
                try { dec = await Windows.Graphics.Imaging.BitmapDecoder.CreateAsync(input); }
                catch { throw new MissingCodec(); }
                try
                {
                    bmp = await dec.GetSoftwareBitmapAsync(Windows.Graphics.Imaging.BitmapPixelFormat.Bgra8, Windows.Graphics.Imaging.BitmapAlphaMode.Premultiplied,
                        new Windows.Graphics.Imaging.BitmapTransform(), Windows.Graphics.Imaging.ExifOrientationMode.RespectExifOrientation,
                        Windows.Graphics.Imaging.ColorManagementMode.ColorManageToSRgb);
                }
                catch { throw new MissingCodec(); }
                try { meta = await dec.BitmapProperties.GetPropertiesAsync(new[] { "System.Photo.DateTaken", "System.Photo.CameraManufacturer", "System.Photo.CameraModel" }); } catch { }
            }
            var dir = Path.GetDirectoryName(path);
            var outPath = FreeName(dir, Path.GetFileNameWithoutExtension(path), ".jpg");
            var folder = await Windows.Storage.StorageFolder.GetFolderFromPathAsync(dir);
            var dst = await folder.CreateFileAsync(Path.GetFileName(outPath), Windows.Storage.CreationCollisionOption.GenerateUniqueName);
            try
            {
                using (var output = await dst.OpenAsync(Windows.Storage.FileAccessMode.ReadWrite))
                {
                    var opts = new Windows.Graphics.Imaging.BitmapPropertySet { { "ImageQuality", new Windows.Graphics.Imaging.BitmapTypedValue(0.92f, Windows.Foundation.PropertyType.Single) } };
                    var enc = await Windows.Graphics.Imaging.BitmapEncoder.CreateAsync(Windows.Graphics.Imaging.BitmapEncoder.JpegEncoderId, output, opts);
                    enc.SetSoftwareBitmap(bmp);
                    if (meta != null && meta.Count > 0) try { await enc.BitmapProperties.SetPropertiesAsync(meta); } catch { }
                    await enc.FlushAsync();
                }
            }
            catch { try { await dst.DeleteAsync(); } catch { } throw; }
            finally { bmp.Dispose(); }
            Finish(path, dst.Path);
            return dst.Path;
        }

        static async Task<string> Video(string path)
        {
            var src = await Windows.Storage.StorageFile.GetFileFromPathAsync(path);
            Windows.Media.MediaProperties.MediaEncodingProfile inProfile;
            try { inProfile = await Windows.Media.MediaProperties.MediaEncodingProfile.CreateFromFileAsync(src); }
            catch { return null; } // not a video Windows can read; leave it
            var sub = inProfile.Video?.Subtype ?? "";
            if (!sub.Equals("HEVC", StringComparison.OrdinalIgnoreCase) && !sub.Equals("H265", StringComparison.OrdinalIgnoreCase)) return null; // already H.264 etc.

            var dir = Path.GetDirectoryName(path);
            var outPath = FreeName(dir, Path.GetFileNameWithoutExtension(path), ".mp4");
            var folder = await Windows.Storage.StorageFolder.GetFolderFromPathAsync(dir);
            var dst = await folder.CreateFileAsync(Path.GetFileName(outPath), Windows.Storage.CreationCollisionOption.GenerateUniqueName);
            try
            {
                var outProfile = Windows.Media.MediaProperties.MediaEncodingProfile.CreateMp4(Windows.Media.MediaProperties.VideoEncodingQuality.Auto);
                outProfile.Video.Width = inProfile.Video.Width;
                outProfile.Video.Height = inProfile.Video.Height;
                if (inProfile.Video.FrameRate.Denominator > 0)
                {
                    outProfile.Video.FrameRate.Numerator = inProfile.Video.FrameRate.Numerator;
                    outProfile.Video.FrameRate.Denominator = inProfile.Video.FrameRate.Denominator;
                }
                // Keep the quality close to the original: about 0.12 bits per pixel per frame, at least 8 Mbps.
                double fps = inProfile.Video.FrameRate.Denominator > 0 ? (double)inProfile.Video.FrameRate.Numerator / inProfile.Video.FrameRate.Denominator : 30;
                outProfile.Video.Bitrate = (uint)Math.Max(8_000_000, Math.Min(60_000_000, inProfile.Video.Width * inProfile.Video.Height * fps * 0.12));
                var tc = new Windows.Media.Transcoding.MediaTranscoder { HardwareAccelerationEnabled = true };
                var prep = await tc.PrepareFileTranscodeAsync(src, dst, outProfile);
                if (!prep.CanTranscode)
                {
                    if (prep.FailureReason == Windows.Media.Transcoding.TranscodeFailureReason.CodecNotFound) throw new MissingCodec();
                    throw new Exception("can't transcode");
                }
                await prep.TranscodeAsync();
            }
            catch { try { await dst.DeleteAsync(); } catch { } throw; }
            Finish(path, dst.Path);
            return dst.Path;
        }

        /// Keeps the original's dates on the new file, then removes the original.
        static void Finish(string original, string converted)
        {
            try
            {
                File.SetCreationTimeUtc(converted, File.GetCreationTimeUtc(original));
                File.SetLastWriteTimeUtc(converted, File.GetLastWriteTimeUtc(original));
            }
            catch { }
            try { File.Delete(original); } catch { }
        }
    }

    /// <summary>Beam's screens, built into the app (web/ in the repository). Answers the window's requests for
    /// https://beam-app.example/... from those files, so nothing has to come from the internet to show Beam.</summary>
    static class LocalPages
    {
        static Dictionary<string, string> names;
        static Dictionary<string, string> Names()
        {
            if (names != null) return names;
            var d = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (var n in typeof(LocalPages).Assembly.GetManifestResourceNames())
                if (n.StartsWith("Beam.web/", StringComparison.Ordinal)) d[n.Substring(9).Replace('\\', '/')] = n;
            return names = d;
        }
        public static bool Has(string path) => Names().ContainsKey(path);

        static string TypeOf(string path) => Path.GetExtension(path).ToLowerInvariant() switch
        {
            ".html" => "text/html; charset=utf-8",
            ".js" => "text/javascript; charset=utf-8",
            ".css" => "text/css; charset=utf-8",
            ".svg" => "image/svg+xml",
            ".png" => "image/png",
            ".woff2" => "font/woff2",
            ".json" => "application/json",
            ".txt" => "text/plain; charset=utf-8",
            _ => "application/octet-stream",
        };

        public static CoreWebView2WebResourceResponse Respond(CoreWebView2Environment env, string uri, Uri server)
        {
            string path = Uri.TryCreate(uri, UriKind.Absolute, out var u) ? Uri.UnescapeDataString(u.AbsolutePath).TrimStart('/') : "";
            if (path == "") path = "index.html";
            if (path.Contains("..") || !Names().TryGetValue(path, out var name))
                return env.CreateWebResourceResponse(new MemoryStream(Encoding.UTF8.GetBytes("Not found")), 404, "Not Found", "Content-Type: text/plain");
            var data = new MemoryStream();
            using (var s = typeof(LocalPages).Assembly.GetManifestResourceStream(name)) s.CopyTo(data);
            data.Position = 0;
            string origin = server.GetLeftPart(UriPartial.Authority);
            string ws = (server.Scheme == "https" ? "wss://" : "ws://") + server.Authority;
            string headers =
                "Content-Type: " + TypeOf(path) + "\r\n" +
                "Cache-Control: no-cache\r\n" +
                "X-Content-Type-Options: nosniff\r\n" +
                // The same rules the server's copy has, plus permission to talk to the server.
                "Content-Security-Policy: default-src 'self'; connect-src 'self' " + origin + " " + ws + " blob:; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; script-src 'self'; object-src 'none'; base-uri 'none'";
            return env.CreateWebResourceResponse(data, 200, "OK", headers);
        }
    }
}
