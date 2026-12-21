// Entry point of "Uninstall Aurora.exe".
//
// A separate executable from the installer, because Windows runs the uninstall
// string as an ordinary program that must know what it is removing. It shares
// the engine and the window shell, so both products look and behave alike.

using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace AuroraInstaller
{
    internal static class UninstallProgram
    {
        [System.Runtime.InteropServices.DllImport("shcore.dll")]
        private static extern int SetProcessDpiAwareness(int value);

        [System.Runtime.InteropServices.DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        [STAThread]
        private static void Main(string[] args)
        {
            // Must precede any WebView2 type: those assemblies live inside this exe.
            EmbeddedAssemblies.Install();
            // /S is the silent uninstall: what QuietUninstallString calls, and
            // what a test can verify without a person clicking.
            if (args != null && Array.Exists(args, a => string.Equals(a, "/S", StringComparison.OrdinalIgnoreCase)))
            {
                Environment.ExitCode = new SilentUninstall(args).Run();
                return;
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            try
            {
                SetProcessDpiAwareness(2);
            }
            catch
            {
                try { SetProcessDPIAware(); } catch { }
            }

            Application.Run(new UninstallWindow());
        }
    }

    internal sealed class UninstallWindow : Form
    {
        private readonly WebAppHost _host;
        private readonly UninstallEngine _engine;

        public UninstallWindow()
        {
            var dir = UninstallEngine.DetectInstallDir();
            _engine = new UninstallEngine(dir, Report, Done, CancellationToken.None);

            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.CenterScreen;
            ClientSize = new Size(WebAppHost.DesignWidth, WebAppHost.DesignHeight);
            MaximumSize = new Size(WebAppHost.DesignWidth, WebAppHost.DesignHeight);
            MinimumSize = new Size(WebAppHost.DesignWidth, WebAppHost.DesignHeight);
            BackColor = Color.FromArgb(20, 21, 24);
            Text = "Удаление Aurora";
            MaximizeBox = false;
            MinimizeBox = true;

            var iconPath = Path.Combine(AppContext.BaseDirectory, "icon.ico");
            if (File.Exists(iconPath))
            {
                try { Icon = new Icon(iconPath); } catch { }
            }

            _host = new WebAppHost("uninstaller.html", OnMessage) { Dock = DockStyle.Fill };
            Controls.Add(_host);

            // The driver is opt-in through its own variable: the uninstaller must not
            // start driving itself just because an install test set the other one.
            if (!string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable("AURORA_UNINSTALL_SCRIPT")))
            {
                Shown += async (s, e) =>
                {
                    await Task.Delay(1200);
                    Console.WriteLine(await UninstallDriver.RunAsync(_host));
                };
            }
        }

        private void OnMessage(string json)
        {
            var map = Bridge.ReadObject(json);
            var type = Bridge.String(map, "type");

            switch (type)
            {
                case "ready":
                    _host.Post(new Dictionary<string, object>
                    {
                        { "type", "info" },
                        { "path", _engine.InstallDir },
                        { "version", ProgramInfo.Version },
                        { "bytes", UninstallEngine.MeasureSize(_engine.InstallDir) },
                    });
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

                case "remove":
                    // The checkbox decides whether settings survive. The value
                    // comes from the message so the host never guesses.
                    RunRemove(Bridge.Bool(map, "purge"));
                    break;

                case "cancel":
                case "finish":
                    Close();
                    break;
            }
        }

        private void RunRemove(bool purge)
        {
            // Deletion is I/O bound; a worker thread keeps the window painting
            // while the bar advances.
            var thread = new Thread(() =>
            {
                try
                {
                    _engine.Run(purge);
                }
                catch (Exception ex)
                {
                    _host.ShowFatal(
                        "Удаление прервано. Часть файлов могла остаться на диске.",
                        ex.GetType().Name + ": " + ex.Message);
                }
            });
            thread.IsBackground = true;
            thread.Start();
        }

        private void Report(InstallProgress progress)
        {
            _host.Post(new BridgeMessage
            {
                Type = "state",
                State = new BridgeState
                {
                    Percent = progress.Percent,
                    Current = progress.Current,
                    EtaSeconds = progress.EtaSeconds ?? 0,
                    Finished = progress.Finished,
                    Phase = "remove",
                },
            });
        }

        private void Done(string text)
        {
            _host.Post(new BridgeMessage { Type = "done", Text = text });
        }
    }

    internal sealed class SilentUninstall
    {
        private readonly bool _purge;

        public SilentUninstall(string[] args)
        {
            _purge = Array.Exists(args, a => string.Equals(a, "/PURGE", StringComparison.OrdinalIgnoreCase));
        }

        public int Run()
        {
            try
            {
                var dir = UninstallEngine.DetectInstallDir();
                Console.WriteLine("target: " + dir);
                Console.WriteLine("data: " + UninstallEngine.DataDir);

                var engine = new UninstallEngine(
                    dir,
                    progress => Console.WriteLine(string.Format("{0,5:0}%  {1}", progress.Percent, progress.Current)),
                    marker => Console.WriteLine("  done: " + marker),
                    CancellationToken.None);

                engine.Run(_purge);

                Console.WriteLine("install dir exists: " + Directory.Exists(dir));
                Console.WriteLine("data exists: " + Directory.Exists(UninstallEngine.DataDir));
                Console.WriteLine("DONE");
                return 0;
            }
            catch (Exception ex)
            {
                Console.WriteLine("FAILED: " + ex.GetType().Name + ": " + ex.Message);
                return 1;
            }
        }
    }
}