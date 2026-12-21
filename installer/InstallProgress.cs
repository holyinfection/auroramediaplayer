// The progress record shared by installing and uninstalling.
//
// It lives in its own file because both engines and both windows need it, and
// the uninstaller must not have to compile the installer's engine just to get a
// struct definition.

namespace AuroraInstaller
{
    /// <summary>One progress reading, in the shape every front end needs.</summary>
    internal sealed class InstallProgress
    {
        public double Percent;
        public string Current;
        public double? EtaSeconds;
        public bool Finished;

        public InstallProgress(double percent, string current, double? eta)
        {
            Percent = percent;
            Current = current;
            EtaSeconds = eta;
        }
    }
}

namespace AuroraInstaller
{
    // Messages the host sends to a page. Plain properties so the bridge's
    // reflection writer emits them in declaration order.

    internal sealed class BridgeMessage
    {
        public string Type { get; set; }
        public BridgeState State { get; set; }
        public string Text { get; set; }
        public string Message { get; set; }
        public string Code { get; set; }
    }

    internal sealed class BridgeState
    {
        public string Path { get; set; }
        public long FreeBytes { get; set; }
        public long NeedBytes { get; set; }
        public double Percent { get; set; }
        public string Current { get; set; }
        public double EtaSeconds { get; set; }
        public bool Finished { get; set; }
        public string Phase { get; set; }
    }
}
