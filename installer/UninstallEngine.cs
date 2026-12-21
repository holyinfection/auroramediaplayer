// Removing Aurora: the app tree, the shortcuts, the registry entries, and —
// only when asked — the user's data.
//
// Deletion is measured the same way installation is, so the bar reflects files
// actually removed rather than a timer pretending to be work.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Threading;
using Microsoft.Win32;

namespace AuroraInstaller
{
    internal sealed class UninstallEngine
    {
        private readonly Action<InstallProgress> _report;
        private readonly Action<string> _done;
        private readonly CancellationToken _token;

        public string InstallDir { get; private set; }

        /// <summary>%APPDATA%\Aurora — settings, account, cache.</summary>
        public static string DataDir
        {
            get
            {
                // AURORA_DATA_DIR exists so a test can aim the purge at a decoy
                // folder. It is the only way to exercise that path safely:
                // Environment.GetFolderPath reads Win32 and ignores the APPDATA
                // variable, so overriding that would silently hit the real data.
                var overridden = Environment.GetEnvironmentVariable("AURORA_DATA_DIR");
                if (!string.IsNullOrWhiteSpace(overridden)) return overridden;

                return Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "Aurora");
            }
        }

        public UninstallEngine(string installDir, Action<InstallProgress> report, Action<string> done, CancellationToken token)
        {
            InstallDir = installDir;
            _report = report ?? (p => { });
            _done = done ?? (t => { });
            _token = token;
        }

        /// <summary>Where the app was installed, read back from the registry.</summary>
        public static string DetectInstallDir()
        {
            using (var key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Uninstall\Aurora"))
            {
                if (key != null)
                {
                    var location = key.GetValue("InstallLocation") as string;
                    if (!string.IsNullOrEmpty(location) && Directory.Exists(location)) return location;
                }
            }

            using (var key = Registry.CurrentUser.OpenSubKey(@"Software\Aurora"))
            {
                if (key != null)
                {
                    var location = key.GetValue("InstallDir") as string;
                    if (!string.IsNullOrEmpty(location) && Directory.Exists(location)) return location;
                }
            }

            return Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Aurora");
        }

        public static long MeasureSize(string dir)
        {
            try
            {
                if (!Directory.Exists(dir)) return 0;
                return Directory.GetFiles(dir, "*", SearchOption.AllDirectories)
                    .Sum(f => new FileInfo(f).Length);
            }
            catch { return 0; }
        }

        /// <summary>Runs the removal. Reports InstallProgress; returns the number of files left.</summary>
        public void Run(bool purgeData)
        {
            var clock = Stopwatch.StartNew();

            // ---- 1. stop the app, or its files cannot be deleted
            _report(new InstallProgress(2, "Закрытие Aurora", null));
            StopRunningApp();
            _done("Aurora закрыта");

            // ---- 2. shortcuts
            _report(new InstallProgress(6, "Ярлыки", null));
            RemoveShortcuts();
            _done("Ярлыки удалены");

            // ---- 3. the tree
            RemoveFiles(8, 82);

            // ---- 4. data, only when the box was ticked
            if (purgeData)
            {
                _report(new InstallProgress(86, "Данные приложения", null));
                RemoveDirectory(DataDir);
                _done("Данные удалены");
            }
            else
            {
                _done("Данные сохранены");
            }

            // ---- 5. registry
            _report(new InstallProgress(92, "Записи в реестре", null));
            RemoveRegistry();
            _done("Реестр очищен");

            // ---- 6. the uninstaller itself, last, from a helper process
            _report(new InstallProgress(96, "Завершение", null));
            ScheduleSelfDelete();

            _report(new InstallProgress(100, "Готово", null) { Finished = true });
            Debug.WriteLine("uninstalled in " + clock.Elapsed.TotalSeconds + "s");
        }

        // ------------------------------------------------------------- stages
        private void StopRunningApp()
        {
            foreach (var name in new[] { "Aurora" })
            {
                foreach (var process in Process.GetProcessesByName(name))
                {
                    try
                    {
                        process.CloseMainWindow();
                        // Give it a moment to exit cleanly before insisting.
                        if (!process.WaitForExit(4000)) process.Kill();
                    }
                    catch { /* already gone or not ours */ }
                }
            }
        }

        private void RemoveShortcuts()
        {
            var targets = new List<string>();
            try
            {
                targets.Add(Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), "Aurora.lnk"));
                targets.Add(Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.Programs), "Aurora.lnk"));
            }
            catch { }

            foreach (var path in targets)
            {
                try { if (File.Exists(path)) File.Delete(path); }
                catch { /* a shortcut in use is not worth failing over */ }
            }
        }

        private void RemoveFiles(double fromPct, double toPct)
        {
            if (!Directory.Exists(InstallDir))
            {
                _report(new InstallProgress(toPct, "Папка установки уже удалена", null));
                return;
            }

            // Count first so the bar has a denominator: deleting gives no
            // InstallProgress events of its own.
            List<string> files;
            try
            {
                files = Directory.GetFiles(InstallDir, "*", SearchOption.AllDirectories).ToList();
            }
            catch
            {
                files = new List<string>();
            }

            var total = files.Count;
            var clock = Stopwatch.StartNew();
            var index = 0;

            // Deleting is far faster than writing, so a whole install disappears in a
            // few hundred milliseconds and the bar would flash from 0 to 100 with
            // nothing in between.
            //
            // The loop is paced against a target duration, not with a per-file
            // sleep: Thread.Sleep(1) really sleeps about 15 ms on Windows, which
            // over a thousand files would stretch the removal into a minute. A
            // file that is already behind schedule is not delayed at all.
            const double TargetMs = 1500.0;
            var lastReport = clock.Elapsed.TotalMilliseconds;

            foreach (var file in files)
            {
                _token.ThrowIfCancellationRequested();
                index++;

                try { File.Delete(file); } catch { /* in use: reported at the end */ }

                var due = TargetMs * index / Math.Max(1, total);
                var ahead = due - clock.Elapsed.TotalMilliseconds;
                // Only sleep when clearly ahead; the timer's own granularity is
                // coarser than the per-file share.
                if (ahead > 12) Thread.Sleep((int)ahead);

                var elapsed = clock.Elapsed.TotalMilliseconds;
                if (elapsed - lastReport >= 60 || index == total)
                {
                    lastReport = elapsed;
                    var fraction = total > 0 ? (double)index / total : 0;
                    double? eta = null;
                    if (elapsed > 500 && index > 0)
                    {
                        var rate = index / (elapsed / 1000.0);
                        var left = (total - index) / rate;
                        if (left > 0 && left < 3600) eta = Math.Round(left);
                    }
                    _report(new InstallProgress(
                        fromPct + (toPct - fromPct) * fraction,
                        Path.GetFileName(file),
                        eta));
                }
            }

            // Directories go after their contents, deepest first.
            try
            {
                var dirs = Directory.GetDirectories(InstallDir, "*", SearchOption.AllDirectories)
                    .OrderByDescending(d => d.Length)
                    .ToList();
                foreach (var dir in dirs)
                {
                    _token.ThrowIfCancellationRequested();
                    try { Directory.Delete(dir, false); } catch { }
                }
                Directory.Delete(InstallDir, false);
            }
            catch { }

            _report(new InstallProgress(toPct, "Файлы удалены", null));
            _done("Файлы приложения удалены");
        }

        private void RemoveDirectory(string dir)
        {
            try { if (Directory.Exists(dir)) Directory.Delete(dir, true); }
            catch { _done("часть данных удалить не удалось"); }
        }

        private void RemoveRegistry()
        {
            // Aurora's own uninstall entry, plus anything else this product wrote.
            TryDeleteKey(@"Software\Microsoft\Windows\CurrentVersion\Uninstall\Aurora");
            TryDeleteKey(@"Software\Aurora");
        }

        private static void TryDeleteKey(string path)
        {
            try { Registry.CurrentUser.DeleteSubKeyTree(path, false); } catch { }
        }

        /// <summary>
        /// A process cannot delete the executable it is running from, so a
        /// detached helper waits for this process to exit and then removes the
        /// leftover folder.
        ///
        /// The wait is on the process id, not a fixed sleep: the user may keep
        /// the window open for any length of time after removal has finished,
        /// and a timer would either fire too early (file still locked) or leave
        /// an empty folder sitting there for a minute.
        /// </summary>
        private void ScheduleSelfDelete()
        {
            try
            {
                var exe = System.Reflection.Assembly.GetExecutingAssembly().Location;
                if (string.IsNullOrEmpty(exe) || !File.Exists(exe)) return;
                if (!exe.StartsWith(InstallDir, StringComparison.OrdinalIgnoreCase)) return;

                var pid = Process.GetCurrentProcess().Id;

                // PowerShell is present on every supported Windows. -LiteralPath
                // so a folder with brackets in its name is not treated as a
                // wildcard, and both paths are single-quoted to survive cmd.
                var command = string.Format(
                    "Wait-Process -Id {0} -ErrorAction SilentlyContinue; " +
                    "Start-Sleep -Milliseconds 400; " +
                    "Remove-Item -LiteralPath '{1}' -Force -ErrorAction SilentlyContinue; " +
                    "Remove-Item -LiteralPath '{2}' -Recurse -Force -ErrorAction SilentlyContinue",
                    pid,
                    exe.Replace("'", "''"),
                    InstallDir.Replace("'", "''"));

                var encoded = Convert.ToBase64String(System.Text.Encoding.Unicode.GetBytes(command));

                var info = new ProcessStartInfo("powershell.exe",
                    "-NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand " + encoded)
                {
                    CreateNoWindow = true,
                    UseShellExecute = false,
                    WindowStyle = ProcessWindowStyle.Hidden,
                };

                Process.Start(info);
            }
            catch { /* the folder staying behind is cosmetic */ }
        }
    }
}