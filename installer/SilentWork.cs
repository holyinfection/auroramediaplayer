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

        public int Run()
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

                var files = Directory.GetFiles(_dir, "*", SearchOption.AllDirectories);
                long bytes = 0;
                foreach (var file in files) bytes += new FileInfo(file).Length;
                Console.WriteLine("files: {0}  size: {1:N1} MB", files.Length, bytes / 1024.0 / 1024.0);

                Console.WriteLine("python: " + File.Exists(Path.Combine(_dir, "resources", "python", "python.exe")));
                Console.WriteLine("ffmpeg: " + File.Exists(Path.Combine(_dir, "resources", "ffmpeg", "ffmpeg.exe")));

                Console.WriteLine("elapsed: {0:N1}s", clock.Elapsed.TotalSeconds);

                // The updater asks for a silent install and, with --force-run, for
                // the app to come back by itself. Ignoring that flag left the user
                // with a closed player after every update: the files were replaced
                // but nothing reopened, which reads as a failed update.
                if (_forceRun)
                {
                    try
                    {
                        System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(exe)
                        {
                            WorkingDirectory = _dir,
                            UseShellExecute = true,
                        });
                        Console.WriteLine("relaunched");
                    }
                    catch (Exception ex)
                    {
                        Console.WriteLine("relaunch failed: " + ex.Message);
                    }
                }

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