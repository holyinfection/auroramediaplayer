// The unattended install path. It drives the same InstallEngine the window
// does, so a silent run proves the real install rather than a copy of it.
//
// This exists because the visual installer cannot be verified without someone
// clicking through it: a silent run is measurable and its exit code is the
// verdict.

using System;
using System.Diagnostics;
using System.IO;

namespace AuroraInstaller
{
    internal sealed class SilentWork
    {
        private readonly string _dir;
        private readonly bool _forceRun;

        public SilentWork(string dir, bool forceRun = false)
        {
            _dir = string.IsNullOrWhiteSpace(dir)
                ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Aurora")
                : dir;
            _forceRun = forceRun;
        }

        public int Run(bool updating = false)
        {
            var clock = Stopwatch.StartNew();
            try
            {
                Console.WriteLine("target: " + _dir);
                Console.WriteLine("python: " + InstallEngine.PythonUrl);
                Console.WriteLine("ffmpeg: " + InstallEngine.FfmpegUrl);

                var lastPercent = -1.0;
                var engine = new InstallEngine(
                    _dir,
                    progress =>
                    {
                        // One line per ten percent, so the log stays readable
                        // while still proving the bar advances.
                        if (progress.Percent - lastPercent >= 10)
                        {
                            lastPercent = progress.Percent;
                            var eta = progress.EtaSeconds.HasValue
                                ? " eta=" + progress.EtaSeconds.Value + "s"
                                : "";
                            Console.WriteLine(string.Format(
                                "{0,5:0}%  {1}{2}", progress.Percent, progress.Current, eta));
                        }
                    },
                    marker => Console.WriteLine("  done: " + marker),
                    System.Threading.CancellationToken.None);

                engine.RunAsync().GetAwaiter().GetResult();

                var exe = Path.Combine(_dir, "Aurora.exe");
                Console.WriteLine("exe present: " + File.Exists(exe));
                if (!File.Exists(exe)) { Console.WriteLine("FAILED: Aurora.exe missing"); return 3; }

                // Use the same clean Electron environment as a manual install.
                if (_forceRun && !engine.Launch())
                {
                    if (updating) System.Windows.Forms.MessageBox.Show(
                        "Обновление установлено. Откройте Aurora вручную.", "Aurora");
                    return 4;
                }

                Console.WriteLine("DONE");
                return 0;
            }
            catch (Exception ex)
            {
                Console.WriteLine("FAILED: " + ex.GetType().Name + ": " + ex.Message);
                if (updating) System.Windows.Forms.MessageBox.Show(
                    "Не удалось обновить Aurora. " + ex.Message, "Aurora");
                return 1;
            }
        }
    }
}