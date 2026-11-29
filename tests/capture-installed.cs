// Captures the running installed app, not a dev server.
//
// The dev-server screenshots prove the code is right; these prove the thing the
// user actually launches is right too, which is the only version that matters
// in the end. It screenshots the real window through PrintWindow so the capture
// is the composited app rather than whatever is on top of it.

using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

static class Capture
{
    [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern void mouse_event(uint f, uint dx, uint dy, uint d, IntPtr e);
    [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr h, ref POINT p);

    [StructLayout(LayoutKind.Sequential)]
    struct RECT { public int Left, Top, Right, Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    struct POINT { public int X, Y; }

    const uint LEFTDOWN = 0x0002, LEFTUP = 0x0004;

    static IntPtr FindWindow()
    {
        foreach (var p in Process.GetProcessesByName("Aurora"))
        {
            if (p.MainWindowHandle != IntPtr.Zero) return p.MainWindowHandle;
        }
        return IntPtr.Zero;
    }

    static void Click(IntPtr h, int x, int y)
    {
        var origin = new POINT();
        ClientToScreen(h, ref origin);
        SetCursorPos(origin.X + x, origin.Y + y);
        Thread.Sleep(120);
        mouse_event(LEFTDOWN, 0, 0, 0, IntPtr.Zero);
        Thread.Sleep(60);
        mouse_event(LEFTUP, 0, 0, 0, IntPtr.Zero);
        Thread.Sleep(900);
    }

    static void Shot(IntPtr h, string path)
    {
        RECT r;
        GetWindowRect(h, out r);
        int w = r.Right - r.Left, ht = r.Bottom - r.Top;
        using (var bmp = new Bitmap(w, ht))
        using (var g = Graphics.FromImage(bmp))
        {
            IntPtr hdc = g.GetHdc();
            PrintWindow(h, hdc, 2);
            g.ReleaseHdc(hdc);
            bmp.Save(path, ImageFormat.Png);
        }
        Console.WriteLine(Path.GetFileName(path) + " " + w + "x" + ht);
    }

    static int Main(string[] args)
    {
        string outDir = args.Length > 0 ? args[0] : "shots/v18/installed";
        Directory.CreateDirectory(outDir);

        IntPtr h = IntPtr.Zero;
        for (int i = 0; i < 40 && h == IntPtr.Zero; i++) { Thread.Sleep(500); h = FindWindow(); }
        if (h == IntPtr.Zero) { Console.WriteLine("no Aurora window"); return 1; }

        SetForegroundWindow(h);
        ShowWindow(h, 9);
        Thread.Sleep(1500);

        RECT rect;
        GetWindowRect(h, out rect);
        Console.WriteLine("window " + (rect.Right - rect.Left) + "x" + (rect.Bottom - rect.Top));

        // Sidebar entries, measured from the window this build actually draws.
        // Each is a guess checked by the screenshots that follow.
        Click(h, 96, 300); Shot(h, Path.Combine(outDir, "01-wave.png"));
        Click(h, 96, 356); Shot(h, Path.Combine(outDir, "02-search.png"));
        Click(h, 96, 412); Shot(h, Path.Combine(outDir, "03-likes.png"));
        Click(h, 96, 470); Shot(h, Path.Combine(outDir, "04-playlists.png"));
        Click(h, 96, 528); Shot(h, Path.Combine(outDir, "05-settings.png"));
        return 0;
    }
}
