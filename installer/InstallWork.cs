// The window's side of installing: turns the engine's callbacks into messages
// the page understands, and owns the cancellation token.
//
// All the work lives in InstallEngine, which the silent path drives too, so
// what a test exercises is what the window runs.

using System;
using System.IO;
using System.Threading;
using System.Threading.Tasks;

namespace AuroraInstaller
{
    internal sealed class InstallWork
    {
        private readonly InstallerWindow _window;
        private CancellationTokenSource _cancel = new CancellationTokenSource();
        private InstallEngine _engine;
        private bool _running;

        public InstallWork(InstallerWindow window)
        {
            _window = window;
        }

        /// <summary>Where the app goes; the folder picker may change it.</summary>
        public string InstallDir
        {
            get
            {
                return _engine != null
                    ? _engine.InstallDir
                    : Path.Combine(
                        Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Aurora");
            }
            set
            {
                // Rebuild the engine so a changed folder is honoured.
                if (_running) return;
                _engine = new InstallEngine(value, Report, Done, _cancel.Token);
            }
        }

        public void Cancel()
        {
            try { _cancel.Cancel(); } catch { }
        }

        // ------------------------------------------------------------- state
        /// <summary>Tell the UI where things stand before any work begins.</summary>
        public void PushEnvironment()
        {
            long free = 0;
            try
            {
                var root = Path.GetPathRoot(InstallDir) ?? "C:\\";
                free = new DriveInfo(root).AvailableFreeSpace;
            }
            catch { }

            _window.Post(new BridgeMessage
            {
                Type = "state",
                State = new BridgeState
                {
                    Path = InstallDir,
                    FreeBytes = free,
                    // What the install really needs: the app tree plus the two
                    // downloads, with a little room to spare.
                    NeedBytes = 480L * 1024 * 1024,
                },
            });
        }

        private void Report(InstallProgress progress)
        {
            _window.Post(new BridgeMessage
            {
                Type = "state",
                State = new BridgeState
                {
                    Path = InstallDir,
                    Percent = progress.Percent,
                    Current = progress.Current,
                    EtaSeconds = progress.EtaSeconds ?? 0,
                    Finished = progress.Finished,
                    Phase = "install",
                },
            });
        }

        private void Done(string text)
        {
            _window.Post(new BridgeMessage { Type = "done", Text = text });
        }

        // --------------------------------------------------------------- run
        public async Task RunAsync()
        {
            if (_running) return;
            _running = true;

            try
            {
                // A fresh token per run: cancelling a previous attempt must not
                // poison the next one.
                _cancel = new CancellationTokenSource();
                _engine = new InstallEngine(InstallDir, Report, Done, _cancel.Token);
                await _engine.RunAsync();
            }
            catch (OperationCanceledException)
            {
                // Cancelled: the window is already closing.
            }
            catch (Exception ex)
            {
                _window.ShowFatal(
                    "Установка прервана. Файлы, которые успели записаться, можно удалить вручную.",
                    ex.GetType().Name + ": " + ex.Message);
            }
            finally
            {
                _running = false;
            }
        }

        public void LaunchInstalled()
        {
            if (_engine != null) _engine.Launch();
        }
    }
}
