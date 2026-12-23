// Entry point of "Aurora-setup.exe".
//
// Two modes share one executable: the visual installer, and a silent one used
// by tests and by anyone who wants an unattended install.

using System;
using System.Windows.Forms;

namespace AuroraInstaller
{
    internal static class SetupProgram
    {
        private static System.Threading.Mutex _single;

        [System.Runtime.InteropServices.DllImport("shcore.dll")]
        private static extern int SetProcessDpiAwareness(int value);

        [System.Runtime.InteropServices.DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        [STAThread]
        private static void Main(string[] args)
        {
            // Must precede any WebView2 type: those assemblies live inside this exe.
            EmbeddedAssemblies.Install();
            // /S runs unattended, /D=<dir> chooses the folder. Progress goes to
            // stdout and the exit code is the verdict.
            //
            // --updated and --force-run are what electron-updater passes when it
            // hands over to this installer. It puts --updated first
            // (["--updated", "/S", "--force-run", "/D=..."]), so the presence of
            // --updated has to mean "silent" on its own: keying only off /S left
            // the updater opening the full wizard, and the update appeared to do
            // nothing. Either flag now selects the unattended path.
            var silent = Array.Exists(args, a => string.Equals(a, "/S", StringComparison.OrdinalIgnoreCase))
                || Array.Exists(args, a => string.Equals(a, "--updated", StringComparison.OrdinalIgnoreCase));
            if (args != null && silent)
            {
                var dir = Array.Find(args, a => a.StartsWith("/D=", StringComparison.OrdinalIgnoreCase));
                var updating = Array.Exists(args, a => string.Equals(a, "--updated", StringComparison.OrdinalIgnoreCase));
                var forceRun = Array.Exists(args, a => string.Equals(a, "--force-run", StringComparison.OrdinalIgnoreCase));
                Environment.ExitCode = new SilentWork(dir != null ? dir.Substring(3) : null, forceRun).Run(updating);
                return;
            }

            // Two installers over one folder would corrupt it.
            bool created;
            _single = new System.Threading.Mutex(true, "AuroraInstaller.SingleInstance", out created);
            if (!created)
            {
                MessageBox.Show(
                    "Установщик Aurora уже запущен.",
                    "Aurora",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Information);
                return;
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            // The window is a fixed 1360x880 in device pixels, so the process
            // must be DPI aware or Windows would rescale the whole design.
            try
            {
                SetProcessDpiAwareness(2 /* PROCESS_PER_MONITOR_DPI_AWARE */);
            }
            catch
            {
                try { SetProcessDPIAware(); } catch { }
            }

            try
            {
                Application.Run(new InstallerWindow(args));
            }
            finally
            {
                _single.ReleaseMutex();
            }
        }
    }
}