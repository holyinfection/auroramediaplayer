// The shared window shell: a fixed, frameless 1360x880 WebView2 host.
//
// The installer and the uninstaller differ only in which page they load and
// which handler answers messages, so the shell lives here once. Duplicating it
// would mean every fix had to be made twice and could drift apart.

using System;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace AuroraInstaller
{
    internal sealed class WebAppHost : UserControl
    {
        private readonly WebView2 _web;
        private readonly Dispatcher _toUi;
        private readonly string _page;
        private readonly Action<string> _onMessage;

        public const int DesignWidth = 1360;
        public const int DesignHeight = 880;

        /// <param name="page">Resource name of the HTML to show.</param>
        /// <param name="onMessage">Receives each message's raw JSON.</param>
        public WebAppHost(string page, Action<string> onMessage)
        {
            _page = page;
            _onMessage = onMessage;

            _web = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = BackColor };
            Controls.Add(_web);

            _toUi = new Dispatcher(this);
            Load += async (s, e) => await BootAsync();
        }

        private async Task BootAsync()
        {
            try
            {
                var dataDir = Path.Combine(Path.GetTempPath(), "AuroraSetup-" + Guid.NewGuid().ToString("N").Substring(0, 8));
                Directory.CreateDirectory(dataDir);

                var env = await CoreWebView2Environment.CreateAsync(null, dataDir, null);
                await _web.EnsureCoreWebView2Async(env);

                var core = _web.CoreWebView2;
                core.Settings.AreDevToolsEnabled = Environment.GetEnvironmentVariable("AURORA_SETUP_DEBUG") == "1";
                core.Settings.AreDefaultContextMenusEnabled = false;
                core.Settings.IsStatusBarEnabled = false;
                core.Settings.IsZoomControlEnabled = false;
                core.Settings.AreBrowserAcceleratorKeysEnabled = false;
                core.Settings.IsSwipeNavigationEnabled = false;

                // Every page this shell serves is an embedded resource, copied
                // to a temp folder so WebView2 can serve it over https.
                var html = ReadResource(_page);
                var folder = Path.Combine(dataDir, "ui");
                Directory.CreateDirectory(folder);
                var fileName = Path.GetFileName(_page);
                File.WriteAllText(Path.Combine(folder, fileName), html, System.Text.Encoding.UTF8);

                core.SetVirtualHostNameToFolderMapping(
                    "aurora.setup",
                    folder,
                    CoreWebView2HostResourceAccessKind.Allow);

                core.WebMessageReceived += (s, e) =>
                {
                    try { _onMessage(e.WebMessageAsJson); } catch { /* never crash the shell */ }
                };

                core.NavigationCompleted += (s, e) =>
                {
                    if (!e.IsSuccess)
                        ShowFatal("Не удалось отобразить окно.", e.WebErrorStatus.ToString());
                };

                core.Navigate("https://aurora.setup/" + fileName);
            }
            catch (Exception ex)
            {
                MessageBox.Show(
                    "Не удалось запустить окно.\n\n" +
                    "Нужен компонент «Microsoft Edge WebView2 Runtime». " +
                    "Он уже есть в Windows 11 и в большинстве сборок Windows 10; " +
                    "если его нет, скачайте с сайта Microsoft.\n\n" + ex.Message,
                    "Aurora",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Warning);
                var form = FindForm();
                if (form != null) form.Close();
            }
        }

        private static string ReadResource(string name)
        {
            var assembly = Assembly.GetExecutingAssembly();
            var full = assembly.GetManifestResourceNames()
                .FirstOrDefault(n => n.EndsWith(name, StringComparison.OrdinalIgnoreCase));
            if (full == null) throw new InvalidOperationException("Resource not found: " + name);
            using (var stream = assembly.GetManifestResourceStream(full))
            using (var reader = new StreamReader(stream, System.Text.Encoding.UTF8))
            {
                return reader.ReadToEnd();
            }
        }

        /// <summary>
        /// Move the window while the page reports a drag.
        ///
        /// A frameless window has no caption, and WebView2 renders in a separate
        /// process, so neither a native non-client message nor WM_PARENTNOTIFY
        /// ever reaches this window. The page therefore reports pointer
        /// coordinates and the host applies the offset itself.
        /// </summary>
        private Point _dragOrigin;
        private Point _dragPointer;
        private bool _dragging;

        public void BeginDrag(int screenX, int screenY)
        {
            var form = FindForm();
            if (form == null) return;
            _dragging = true;
            _dragOrigin = form.Location;
            _dragPointer = new Point(screenX, screenY);
        }

        public void ContinueDrag(int screenX, int screenY)
        {
            if (!_dragging) return;
            var form = FindForm();
            if (form == null) return;

            var dx = screenX - _dragPointer.X;
            var dy = screenY - _dragPointer.Y;
            form.Location = new Point(_dragOrigin.X + dx, _dragOrigin.Y + dy);
        }

        public void EndDrag()
        {
            _dragging = false;
        }

        /// <summary>Left as a hook for a future native caption hit-test.</summary>
        public void StartDrag()
        {
            var form = FindForm();
            if (form == null) return;
            ReleaseCapture();
            SendMessage(form.Handle, WM_NCLBUTTONDOWN, HTCAPTION, IntPtr.Zero);
        }

        [DllImport("user32.dll")]
        private static extern bool ReleaseCapture();

        [DllImport("user32.dll", CharSet = CharSet.Auto)]
        private static extern IntPtr SendMessage(IntPtr hWnd, int message, IntPtr wParam, IntPtr lParam);

        private const int WM_NCLBUTTONDOWN = 0xA1;
        private static readonly IntPtr HTCAPTION = (IntPtr)2;

        /// <summary>Send one message to the page, marshalled to the UI thread.</summary>
        public void Post(object message)
        {
            var json = Bridge.Write(message);
            _toUi.Run(() =>
            {
                try
                {
                    if (_web.CoreWebView2 != null) _web.CoreWebView2.PostWebMessageAsJson(json);
                }
                catch { /* the window is closing */ }
            });
        }

        /// <summary>
        /// Run JavaScript in the page and return its JSON-encoded result.
        /// Only the scripted driver calls this, never the product.
        /// </summary>
        public async Task<string> ExecuteScriptAsync(string script)
        {
            var core = _web.CoreWebView2;
            if (core == null) return null;
            return await core.ExecuteScriptAsync(script);
        }

        public void ShowFatal(string message, string code)
        {
            Post(new BridgeMessage { Type = "fatal", Message = message, Code = code });
        }
    }

    /// <summary>Runs a delegate on the UI thread from any thread.</summary>
    internal sealed class Dispatcher
    {
        private readonly Control _control;

        public Dispatcher(Control control) { _control = control; }

        public void Run(Action action)
        {
            if (_control == null || _control.IsDisposed) return;
            if (_control.InvokeRequired)
            {
                try { _control.BeginInvoke(action); } catch { /* shutting down */ }
            }
            else
            {
                action();
            }
        }
    }
}