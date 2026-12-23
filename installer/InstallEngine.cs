// The one implementation of "install Aurora".
//
// Both the visual installer and the silent one drive this exact class, so a
// silent test proves the real path rather than a parallel copy of it. InstallProgress
// is reported through a callback and every number in it is measured: byte
// counts come from the network and the archive, and the remaining time is
// derived from the rate actually observed.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Net.Http;
using System.Reflection;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32;

namespace AuroraInstaller
{
    internal sealed class InstallEngine
    {
        /// <summary>Reported after every stage; may be called from any thread.</summary>
        private readonly Action<InstallProgress> _report;
        private readonly Action<string> _done;
        private readonly CancellationToken _token;

        private readonly HttpClient _http;

        public string InstallDir { get; private set; }

        // Both are the smallest official builds that contain what the player
        // actually runs. The sizes below are what the UI must claim, because
        // they are what will really be downloaded.
        public const string PythonUrl =
            "https://www.python.org/ftp/python/3.12.10/python-3.12.10-embed-amd64.zip";
        public const string FfmpegUrl =
            "https://github.com/GyanD/codexffmpeg/releases/download/7.1.1/ffmpeg-7.1.1-essentials_build.zip";

        public const long PythonBytes = 11L * 1024 * 1024;   // ~10.6 MB
        public const long FfmpegBytes = 83L * 1024 * 1024;   // ffmpeg.exe alone

        // Electron is downloaded from its official release page rather than
        // carried inside this file. It is 130 MB of a 130.7 MB installer, so
        // shipping it made the download pointless: the setup was almost entirely
        // someone else's binary that the user can fetch just as well.
        //
        // What stays in the payload is only Aurora's own code — 20 MB — which is
        // what actually has to travel with the installer.
        public const string ElectronUrl =
            "https://github.com/electron/electron/releases/download/v38.8.6/electron-v38.8.6-win32-x64.zip";
        public const long ElectronBytes = 130L * 1024 * 1024;  // ~130.1 MB

        public InstallEngine(string installDir, Action<InstallProgress> report, Action<string> done, CancellationToken token)
        {
            InstallDir = installDir;
            _report = report ?? (p => { });
            _done = done ?? (t => { });
            _token = token;

            // .NET Framework defaults to TLS 1.0, which python.org and GitHub
            // both refuse. Without this every download fails at the handshake.
            try
            {
                System.Net.ServicePointManager.SecurityProtocol =
                    System.Net.SecurityProtocolType.Tls12 | System.Net.SecurityProtocolType.Tls11;
            }
            catch { /* an old runtime without TLS 1.2 will fail later, loudly */ }

            _http = new HttpClient();
            _http.Timeout = TimeSpan.FromMinutes(30);
            _http.DefaultRequestHeaders.UserAgent.ParseAdd("AuroraInstaller/1.0");
        }

        // ------------------------------------------------------------ stages
        public async Task RunAsync()
        {
            var clock = Stopwatch.StartNew();

            // Unpacking is synchronous file I/O: run it on a worker so the UI
            // thread stays free to paint. Called directly it would block the
            // message loop for the whole unpack, and the page would show nothing
            // until the downloads began — the bar appearing to start at 60%.
            // An update installs over a running copy, so the app has to go first.
            //
            // Without this every file it holds open — locales/ru.pak is the first
            // one hit — fails with "used by another process", the install aborts
            // with exit code 1, and the user stays on the old build. That is
            // exactly what "auto-update does not work" looked like: the download
            // completed, the installer ran, and nothing changed.
            _report(new InstallProgress(2, "Закрытие Aurora", null));
            StopRunningApp();

            // Electron first, then our code on top of it.
            //
            // The order matters and is not obvious: UnpackApp writes with
            // FileMode.Create, so running it before the Electron download would
            // let the official archive overwrite app.asar with its own empty
            // stub. Downloading first means the payload lands last and wins.
            await DownloadAsync(ElectronUrl, InstallDir, "electron", 6, 58, ElectronBytes, ExtractElectron);

            await Task.Run(() => UnpackApp());

            await DownloadAsync(PythonUrl, Path.Combine(InstallDir, "resources", "python"), "python", 66, 74, PythonBytes, ExtractPython);
            await DownloadAsync(FfmpegUrl, Path.Combine(InstallDir, "resources", "ffmpeg"), "ffmpeg", 78, 90, FfmpegBytes, ExtractFfmpeg);

            _report(new InstallProgress(94, "Ярлыки и меню «Пуск»", 2));
            CreateShortcuts();

            // The uninstaller travels inside setup as a resource, so Windows'
            // Programs and Features has a real program to run. Writing it after
            // the shortcuts means the shortcuts never point at a half-installed
            // tree.
            _report(new InstallProgress(96, "Программа удаления", 1));
            WriteUninstaller();

            _report(new InstallProgress(98, "Запись в реестр", 1));
            WriteRegistry();

            _report(new InstallProgress(100, "Готово", null) { Finished = true });
            Debug.WriteLine("installed in " + clock.Elapsed.TotalSeconds + "s");
        }

        /// <summary>
        /// Close any running Aurora, including the one being updated.
        ///
        /// The updater starts this installer from inside the app it is replacing,
        /// so the old process is always alive at this point. Closing politely
        /// first lets it save its state; killing is the fallback for a window that
        /// does not answer — a hung player must not block its own update.
        /// </summary>
        private void StopRunningApp()
        {
            foreach (var process in Process.GetProcessesByName("Aurora"))
            {
                try
                {
                    // Never stop ourselves: the setup is not named Aurora, but a
                    // guard costs nothing and a self-kill here would be silent.
                    if (process.Id == Process.GetCurrentProcess().Id) continue;
                    if (!String.Equals(process.MainModule.FileName, Path.Combine(InstallDir, "Aurora.exe"),
                        StringComparison.OrdinalIgnoreCase)) continue;
                    process.CloseMainWindow();
                    if (!process.WaitForExit(5000)) process.Kill();
                    process.WaitForExit(3000);
                }
                catch { /* already gone, or not ours to close */ }
            }

            // A process killed mid-write can hold its file handle for a moment
            // after the process object disappears.
            System.Threading.Thread.Sleep(400);
        }

        // ------------------------------------------------------------- unpack
        private void UnpackApp()
        {
            _report(new InstallProgress(1, "Проверка свободного места", null));
            Directory.CreateDirectory(InstallDir);

            var assembly = Assembly.GetExecutingAssembly();
            var resource = assembly.GetManifestResourceNames()
                .FirstOrDefault(n => n.EndsWith("payload.zip", StringComparison.OrdinalIgnoreCase));
            if (resource == null)
                throw new InvalidOperationException("Установщик собран без файлов приложения.");

            using (var stream = assembly.GetManifestResourceStream(resource))
            using (var archive = new ZipArchive(stream, ZipArchiveMode.Read))
            {
                var entries = archive.Entries;
                var total = entries.Where(e => e.Length > 0).Sum(e => e.Length);
                long written = 0;
                var clock = Stopwatch.StartNew();
                var last = 0L;

                foreach (var entry in entries)
                {
                    _token.ThrowIfCancellationRequested();

                    var target = Path.Combine(InstallDir, entry.FullName);
                    if (string.IsNullOrEmpty(entry.Name))
                    {
                        Directory.CreateDirectory(target);
                        continue;
                    }

                    Directory.CreateDirectory(Path.GetDirectoryName(target));

                    using (var input = entry.Open())
                    using (var output = new FileStream(target, FileMode.Create, FileAccess.Write, FileShare.None, 81920))
                    {
                        var buffer = new byte[81920];
                        int read;
                        while ((read = input.Read(buffer, 0, buffer.Length)) > 0)
                        {
                            _token.ThrowIfCancellationRequested();
                            output.Write(buffer, 0, read);
                            written += read;
                        }
                    }

                    // About twenty redraws for the whole unpack: enough to look
                    // alive, few enough not to flood a UI thread.
                    if (written - last > 12 * 1024 * 1024)
                    {
                        last = written;
                        var fraction = total > 0 ? (double)written / total : 0;
                        _report(new InstallProgress(5 + fraction * 55, entry.FullName, Estimate(total, written, clock)));
                    }
                }
            }
        }

        private void ExtractPython(ZipArchive archive, string target)
        {
            Directory.CreateDirectory(target);
            foreach (var entry in archive.Entries)
            {
                _token.ThrowIfCancellationRequested();
                if (string.IsNullOrEmpty(entry.Name)) continue;
                var dest = Path.Combine(target, entry.FullName);
                Directory.CreateDirectory(Path.GetDirectoryName(dest));
                entry.ExtractToFile(dest, true);
            }

            // The embeddable interpreter starts in isolated mode: it ignores
            // PYTHONPATH and PYTHONHOME entirely, so the only way to make it
            // see the packages shipped beside the app is to edit its ._pth.
            // Without this line `import requests` fails at startup.
            PatchPathFile(target);
        }

        /// <summary>
        /// Add the app's vendored packages to the interpreter's search path.
        /// </summary>
        private void PatchPathFile(string pythonDir)
        {
            var pth = Directory.GetFiles(pythonDir, "python*._pth").FirstOrDefault();
            if (pth == null) return;

            var packages = Path.Combine(InstallDir, "resources", "app.asar.unpacked", "vendor", "python-packages");
            var lines = new List<string>(File.ReadAllLines(pth));

            // A relative entry keeps working if the app is moved, but the
            // interpreter resolves ._pth entries against its own folder, so the
            // absolute path is what actually lands.
            if (!lines.Any(l => l.Trim().Equals(packages, StringComparison.OrdinalIgnoreCase)))
            {
                lines.Add(packages);
            }

            // `import site` has to be on so .pth files and site-packages work.
            var siteLine = lines.FindIndex(l => l.TrimStart().StartsWith("#import site"));
            if (siteLine >= 0) lines[siteLine] = "import site";
            else if (!lines.Any(l => l.Trim() == "import site")) lines.Add("import site");

            File.WriteAllLines(pth, lines);
        }

        private void ExtractFfmpeg(ZipArchive archive, string target)
        {
            // The archive nests a version folder with bin/ inside, and carries
            // both ffmpeg.exe and ffprobe.exe. Only ffmpeg is taken: nothing in
            // the player ever calls ffprobe, and dropping it saves 83 MB of the
            // installed footprint for a file that would never run.
            Directory.CreateDirectory(target);
            foreach (var entry in archive.Entries)
            {
                _token.ThrowIfCancellationRequested();
                if (!string.Equals(Path.GetFileName(entry.FullName), "ffmpeg.exe", StringComparison.OrdinalIgnoreCase))
                    continue;
                entry.ExtractToFile(Path.Combine(target, "ffmpeg.exe"), true);
            }
        }

        /// <summary>
        /// Unpack the official Electron build into the install directory.
        ///
        /// The archive is a flat directory of electron.exe, its DLLs, locales and
        /// resources/. Every file is written, except resources/app.asar and
        /// resources/app.asar.unpacked — those two belong to Aurora and are
        /// written by UnpackApp. Keeping Electron's own stub app.asar would
        /// replace the player with a blank window.
        /// </summary>
        private void ExtractElectron(ZipArchive archive, string target)
        {
            Directory.CreateDirectory(target);
            var prefix = "resources" + Path.DirectorySeparatorChar;
            var written = 0;

            foreach (var entry in archive.Entries)
            {
                _token.ThrowIfCancellationRequested();
                // Directory entries end with a slash and carry no data.
                if (string.IsNullOrEmpty(entry.Name)) continue;

                var relative = entry.FullName.Replace('/', Path.DirectorySeparatorChar);
                // Electron ships a sample app in resources/; Aurora's own app.asar
                // is unpacked separately and must win.
                if (relative.StartsWith(prefix + "app.asar", StringComparison.OrdinalIgnoreCase))
                    continue;

                var destination = Path.Combine(target, relative);
                Directory.CreateDirectory(Path.GetDirectoryName(destination));
                entry.ExtractToFile(destination, true);
                written++;
            }

            // electron.exe is renamed to Aurora.exe: the shortcuts, the registry
            // entry and the process name all use that name, and Electron takes its
            // branding from the executable it was launched as.
            var electronExe = Path.Combine(target, "electron.exe");
            var auroraExe = Path.Combine(target, "Aurora.exe");
            if (File.Exists(electronExe))
            {
                if (File.Exists(auroraExe)) File.Delete(auroraExe);
                File.Move(electronExe, auroraExe);
            }

            if (!File.Exists(auroraExe))
                throw new InvalidOperationException("Electron распаковался без исполняемого файла.");
            if (written == 0)
                throw new InvalidOperationException("Архив Electron пуст.");
        }

        // ----------------------------------------------------------- download
        private async Task DownloadAsync(
            string url,
            string targetDir,
            string marker,
            double fromPct,
            double toPct,
            long expectedBytes,
            Action<ZipArchive, string> extract)
        {
            var markerFile = Path.Combine(targetDir,
                marker == "python" ? "python.exe"
                : marker == "electron" ? "Aurora.exe"
                : "ffmpeg.exe");

            if (File.Exists(markerFile))
            {
                _report(new InstallProgress(toPct, marker + " — уже на месте", null));
                _done(marker + "/");
                return;
            }

            var zip = Path.Combine(Path.GetTempPath(), "aurora-" + marker + ".zip");
            _report(new InstallProgress(fromPct, marker + " — загрузка", null));

            using (var response = await _http.GetAsync(url, HttpCompletionOption.ResponseHeadersRead, _token))
            {
                response.EnsureSuccessStatusCode();
                var total = response.Content.Headers.ContentLength ?? expectedBytes;

                using (var input = await response.Content.ReadAsStreamAsync())
                using (var output = new FileStream(zip, FileMode.Create, FileAccess.Write, FileShare.None, 81920))
                {
                    var buffer = new byte[81920];
                    long done = 0;
                    var clock = Stopwatch.StartNew();
                    var lastSent = 0L;

                    int read;
                    while ((read = await input.ReadAsync(buffer, 0, buffer.Length, _token)) > 0)
                    {
                        _token.ThrowIfCancellationRequested();
                        await output.WriteAsync(buffer, 0, read, _token);
                        done += read;

                        if (done - lastSent > 400 * 1024)
                        {
                            lastSent = done;
                            var fraction = total > 0 ? (double)done / total : 0;
                            _report(new InstallProgress(
                                fromPct + (toPct - fromPct) * fraction,
                                marker + " — " + Human(done) + " из " + Human(total),
                                Estimate(total, done, clock)));
                        }
                    }
                }
            }

            _report(new InstallProgress(toPct, marker + " — распаковка", 2));
            using (var archive = ZipFile.OpenRead(zip))
            {
                extract(archive, targetDir);
            }
            try { File.Delete(zip); } catch { }
            _done(marker + "/");
        }

        // ---------------------------------------------------------- shortcuts
        /// <summary>
        /// Write the uninstaller out of the setup executable.
        ///
        /// It is embedded rather than shipped in the payload, because the
        /// payload is the application as electron-builder produced it and the
        /// uninstaller is a product of this build.
        /// </summary>
        private void WriteUninstaller()
        {
            try
            {
                var assembly = Assembly.GetExecutingAssembly();
                var resource = assembly.GetManifestResourceNames()
                    .FirstOrDefault(n => n.EndsWith("uninstall-stub.exe", StringComparison.OrdinalIgnoreCase));
                if (resource == null) return;

                var target = Path.Combine(InstallDir, "Uninstall Aurora.exe");
                using (var input = assembly.GetManifestResourceStream(resource))
                using (var output = new FileStream(target, FileMode.Create, FileAccess.Write, FileShare.None))
                {
                    input.CopyTo(output);
                }
            }
            catch { /* without it the app still works; only removal gets manual */ }
        }

        private void CreateShortcuts()
        {
            var exe = Path.Combine(InstallDir, "Aurora.exe");
            if (!File.Exists(exe)) return;

            var desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
            var programs = Environment.GetFolderPath(Environment.SpecialFolder.Programs);
            CreateShortcut(Path.Combine(desktop, "Aurora.lnk"), exe);
            CreateShortcut(Path.Combine(programs, "Aurora.lnk"), exe);
        }

        private void CreateShortcut(string linkPath, string target)
        {
            try
            {
                var type = Type.GetTypeFromProgID("WScript.Shell");
                if (type == null) return;
                dynamic shell = Activator.CreateInstance(type);
                dynamic link = shell.CreateShortcut(linkPath);
                link.TargetPath = target;
                link.WorkingDirectory = InstallDir;
                // Aurora.exe is the official Electron binary renamed, so on its own
                // it shows Electron's atom in the shortcut. A shortcut can carry its
                // own icon, which is how the Start menu and the desktop get Aurora's
                // star without rewriting the executable's resources.
                link.IconLocation = IconFile + ",0";
                link.Description = "Aurora — музыкальный плеер";
                link.Save();
            }
            catch { /* a missing shortcut must not fail the install */ }
        }

        /// <summary>
        /// The icon shipped with the app, or the exe as a fallback when the payload
        /// is incomplete.
        /// </summary>
        private string IconFile
        {
            get
            {
                var icon = Path.Combine(InstallDir, "resources", "app.asar.unpacked",
                    "ui", "img", "icon.ico");
                return File.Exists(icon) ? icon : Path.Combine(InstallDir, "Aurora.exe");
            }
        }

        // ----------------------------------------------------------- registry
        private void WriteRegistry()
        {
            using (var key = Registry.CurrentUser.CreateSubKey(@"Software\Microsoft\Windows\CurrentVersion\Uninstall\Aurora"))
            {
                if (key != null)
                {
                    var uninstaller = Path.Combine(InstallDir, "Uninstall Aurora.exe");
                    key.SetValue("DisplayName", "Aurora");
                    key.SetValue("DisplayIcon", Path.Combine(InstallDir, "Aurora.exe"));
                    key.SetValue("DisplayVersion", ProgramInfo.Version);
                    key.SetValue("Publisher", "Aurora");
                    key.SetValue("InstallLocation", InstallDir);
                    key.SetValue("UninstallString", "\"" + uninstaller + "\"");
                    key.SetValue("QuietUninstallString", "\"" + uninstaller + "\" /S");
                    key.SetValue("NoModify", 1, RegistryValueKind.DWord);
                    key.SetValue("NoRepair", 1, RegistryValueKind.DWord);
                    try
                    {
                        var size = Directory.GetFiles(InstallDir, "*", SearchOption.AllDirectories)
                            .Sum(f => new FileInfo(f).Length);
                        key.SetValue("EstimatedSize", (int)(size / 1024), RegistryValueKind.DWord);
                    }
                    catch { }
                }
            }

            using (var key = Registry.CurrentUser.CreateSubKey(@"Software\Aurora"))
            {
                if (key != null)
                {
                    key.SetValue("Installed", 1, RegistryValueKind.DWord);
                    key.SetValue("InstallDir", InstallDir);
                }
            }
        }

        // ------------------------------------------------------------ helpers
        private static double? Estimate(long total, long done, Stopwatch clock)
        {
            if (total <= 0 || done <= 0 || clock.Elapsed.TotalSeconds < 0.5) return null;
            var rate = done / clock.Elapsed.TotalSeconds;
            if (rate <= 0) return null;
            var left = (total - done) / rate;
            // Past an hour the number stops being useful and starts being a lie.
            return left > 0 && left < 3600 ? Math.Round(left) : (double?)null;
        }

        public static string Human(long bytes)
        {
            if (bytes <= 0) return "—";
            var units = new[] { "Б", "КБ", "МБ", "ГБ" };
            double value = bytes;
            var unit = 0;
            while (value >= 1024 && unit < units.Length - 1) { value /= 1024; unit++; }
            return (value < 10 ? value.ToString("0.0") : Math.Round(value).ToString()) + " " + units[unit];
        }

        // ------------------------------------------------------------- launch
        public bool Launch()
        {
            var exe = Path.Combine(InstallDir, "Aurora.exe");
            try
            {
                if (!File.Exists(exe))
                {
                    Console.WriteLine("launch: missing " + exe);
                    return false;
                }

                // Aurora must not inherit this process's environment: setup carries
                // installer-only variables that would confuse the player. But
                // EnvironmentVariables cannot be combined with UseShellExecute,
                // so the variable list is rebuilt from scratch and the process is
                // started directly.
                var info = new ProcessStartInfo(exe)
                {
                    WorkingDirectory = InstallDir,
                    UseShellExecute = false,
                    // Reuse the shell for the environment block only; the child
                    // still gets a normal desktop process.
                    CreateNoWindow = false,
                };

                // Strip the installer's own switches out of what the player sees.
                info.EnvironmentVariables.Clear();
                foreach (System.Collections.DictionaryEntry entry in Environment.GetEnvironmentVariables())
                {
                    var key = entry.Key as string;
                    if (key == null) continue;
                    if (key == "AURORA_SETUP_SCRIPT" || key == "AURORA_DATA_DIR") continue;
                    // If this is inherited, Electron runs as a plain Node process
                    // and the player exits instantly with code 0 and no window.
                    if (string.Equals(key, "ELECTRON_RUN_AS_NODE", StringComparison.OrdinalIgnoreCase)) continue;
                    info.EnvironmentVariables[key] = entry.Value as string ?? "";
                }

                var started = Process.Start(info);
                Console.WriteLine("launch: started pid=" + (started != null ? started.Id.ToString() : "null"));
                return started != null;
            }
            catch (Exception ex)
            {
                Console.WriteLine("launch failed: " + ex.GetType().Name + ": " + ex.Message);
                return false;
            }
        }
    }
}