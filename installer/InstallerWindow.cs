// The installer's window: a fixed, frameless 1360x880 frame with the setup
// page inside it, plus the bridge that answers what the page asks for.

using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Windows.Forms;

namespace AuroraInstaller
{
    internal sealed class InstallerWindow : Form
    {
        private readonly WebAppHost _host;
        private readonly InstallWork _work;

        public InstallerWindow(string[] args)
        {
            _work = new InstallWork(this);

            // `/D=<dir>` chooses the folder, the same switch the silent mode
            // honours. Ignoring it here would quietly install somewhere the
            // caller did not ask for.
            var requested = Array.Find(args ?? new string[0],
                a => a.StartsWith("/D=", StringComparison.OrdinalIgnoreCase));
            if (requested != null && requested.Length > 3)
            {
                _work.InstallDir = requested.Substring(3);
            }

            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.CenterScreen;
            ClientSize = new Size(WebAppHost.DesignWidth, WebAppHost.DesignHeight);
            MaximumSize = new Size(WebAppHost.DesignWidth, WebAppHost.DesignHeight);
            MinimumSize = new Size(WebAppHost.DesignWidth, WebAppHost.DesignHeight);
            BackColor = Color.FromArgb(20, 21, 24);
            Text = "Установка Aurora";
            ShowInTaskbar = true;
            // Fixed size, so no maximise button and no system menu.
            MaximizeBox = false;
            MinimizeBox = true;

            var iconPath = Path.Combine(AppContext.BaseDirectory, "icon.ico");
            if (File.Exists(iconPath))
            {
                try { Icon = new Icon(iconPath); } catch { /* cosmetic only */ }
            }

            _host = new WebAppHost("installer.html", OnMessage) { Dock = DockStyle.Fill };
            Controls.Add(_host);

            // A scripted run drives the same page a person would.
            if (TestDriver.Enabled)
            {
                Shown += async (s, e) =>
                {
                    await TestDriver.RunAsync(_host, this, TestDriver.Requested);
                    Console.WriteLine("driver finished");
                };
            }
        }

        /// <summary>Send one message to the page.</summary>
        public void Post(object message)
        {
            _host.Post(message);
        }

        public void ShowFatal(string message, string code)
        {
            _host.ShowFatal(message, code);
        }

        private void OnMessage(string json)
        {
            var map = Bridge.ReadObject(json);
            var type = Bridge.String(map, "type");

            switch (type)
            {
                case "ready":
                    _work.PushEnvironment();
                    break;

                case "drag":
                    var move = Bridge.String(map, "action");
                    var px = (int)(Bridge.Number(map, "x") ?? 0);
                    var py = (int)(Bridge.Number(map, "y") ?? 0);
                    if (move == "begin") _host.BeginDrag(px, py);
                    if (move == "move") _host.ContinueDrag(px, py);
                    if (move == "end") _host.EndDrag();
                    break;

                case "window":
                    var action = Bridge.String(map, "action");
                    if (action == "minimize") WindowState = FormWindowState.Minimized;
                    if (action == "close") Close();
                    if (action == "drag") _host.StartDrag();
                    break;

                case "screen":
                    // Reserved: the host does not need to act on navigation.
                    break;

                case "pick-folder":
                    PickFolder();
                    break;

                case "install":
                    // Fire and forget on the UI thread; the work reports back
                    // through the same bridge.
                    var ignored = _work.RunAsync();
                    break;

                case "cancel":
                    // Cancel closes the installer everywhere, mid-install or not.
                    _work.Cancel();
                    Close();
                    break;

                case "finish":
                    var open = Bridge.Bool(map, "open");
                    Console.WriteLine("finish requested, open=" + open + " dir=" + _work.InstallDir);
                    // Launch before closing: closing tears down the process and
                    // a pending Start would never happen.
                    if (open) _work.LaunchInstalled();
                    _work.Cancel();
                    Close();
                    break;
            }
        }

        private void PickFolder()
        {
            using (var dialog = new FolderBrowserDialog())
            {
                dialog.Description = "Куда установить Aurora";
                dialog.SelectedPath = _work.InstallDir;
                dialog.ShowNewFolderButton = true;
                if (dialog.ShowDialog(this) == DialogResult.OK)
                {
                    _work.InstallDir = dialog.SelectedPath;
                    _work.PushEnvironment();
                }
            }
        }
    }
}