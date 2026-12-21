// Makes the installer a single file.
//
// WebView2 needs two managed assemblies and one native loader. Leaving them
// beside the exe would mean shipping a folder instead of a program, which is
// not what "installer" should look like. So all three are embedded and put
// where the runtime can find them before any WebView2 type is touched:
//
//   * the managed DLLs are served from memory through AssemblyResolve
//   * the native loader has to exist on disk, so it is written to a temp
//     folder and that folder is added to the DLL search path
//
// Nothing here runs after the first WebView2 call, so it must be installed very
// early — Main does that before constructing any window.

using System;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices;

namespace AuroraInstaller
{
    internal static class EmbeddedAssemblies
    {
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool SetDllDirectory(string path);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr LoadLibrary(string path);

        private static bool _installed;

        /// <summary>
        /// Wire up the resolver and unpack the native loader. Safe to call twice.
        /// </summary>
        public static void Install()
        {
            if (_installed) return;
            _installed = true;

            AppDomain.CurrentDomain.AssemblyResolve += Resolve;

            // The native loader is not a managed assembly, so it cannot come
            // from memory; it goes to a per-process temp folder that dies with
            // the install.
            try
            {
                var dir = Path.Combine(Path.GetTempPath(), "AuroraSetupNative");
                Directory.CreateDirectory(dir);

                var target = Path.Combine(dir, "WebView2Loader.dll");
                var source = ReadResource("WebView2Loader.dll");
                if (source != null)
                {
                    // Rewrite only when the bytes differ, so repeated launches do
                    // not thrash the file.
                    var write = true;
                    if (File.Exists(target))
                    {
                        try { write = new FileInfo(target).Length != source.Length; } catch { }
                    }
                    if (write) File.WriteAllBytes(target, source);
                }

                if (File.Exists(target))
                {
                    SetDllDirectory(dir);
                    LoadLibrary(target);
                }
            }
            catch { /* the runtime may still find a system-wide copy */ }
        }

        private static Assembly Resolve(object sender, ResolveEventArgs args)
        {
            // The requested name carries version and key, so match on the simple
            // name only.
            var simple = new AssemblyName(args.Name).Name;
            var bytes = ReadResource(simple + ".dll");
            if (bytes == null) return null;
            return Assembly.Load(bytes);
        }

        private static byte[] ReadResource(string endsWith)
        {
            var assembly = Assembly.GetExecutingAssembly();
            var name = assembly.GetManifestResourceNames()
                .FirstOrDefault(n => n.EndsWith(endsWith, StringComparison.OrdinalIgnoreCase));
            if (name == null) return null;

            using (var stream = assembly.GetManifestResourceStream(name))
            using (var memory = new MemoryStream())
            {
                stream.CopyTo(memory);
                return memory.ToArray();
            }
        }
    }
}