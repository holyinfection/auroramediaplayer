// A scripted driver for the real window.
//
// Visual checking by eye does not scale and cannot be re-run, so the same
// clicks a person would make are issued to the live page through WebView2 and
// their effects are observed from inside the host: did the screen change, did
// the window close, did the app launch.
//
// Enabled only when AURORA_SETUP_SCRIPT names a sequence, e.g.
//   cancel | finish | finish-open | walk
// Nothing here runs in a normal install.

using System;
using System.Collections.Generic;
using System.Text;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace AuroraInstaller
{
    internal static class TestDriver
    {
        /// <summary>
        /// A windowed process has no console, so the trace goes to a file named
        /// by AURORA_SETUP_LOG. A test reads that file instead of a pipe.
        /// </summary>
        private static void Emit(string line)
        {
            try
            {
                var path = Environment.GetEnvironmentVariable("AURORA_SETUP_LOG");
                if (string.IsNullOrWhiteSpace(path)) return;
                System.IO.File.AppendAllText(path, line + Environment.NewLine);
            }
            catch { }
        }

        /// <summary>The sequence requested by the environment, or null.</summary>
        public static string Requested
        {
            get { return Environment.GetEnvironmentVariable("AURORA_SETUP_SCRIPT"); }
        }

        public static bool Enabled
        {
            get { return !string.IsNullOrWhiteSpace(Requested); }
        }

        /// <summary>
        /// Run the sequence against a page. Reports each step to stdout so a
        /// test can assert on it.
        /// </summary>
        public static async Task RunAsync(WebAppHost host, Form window, string sequence)
        {
            // Let the page finish its first paint and its "ready" handshake.
            await Task.Delay(1200);

            switch ((sequence ?? "").Trim().ToLowerInvariant())
            {
                case "cancel":
                    await Click(host, "[data-action=\"cancel\"]");
                    await ReportClosed(window, "cancel");
                    break;

                case "finish":
                    // Walk to the last screen and install, then finish.
                    await WalkToLocation(host);
                    await Click(host, "[data-action=\"next\"]");   // "Установить"
                    await WaitForFinishAsync(host, 180000);
                    await Click(host, "[data-action=\"finish\"]");
                    await ReportClosed(window, "finish");
                    break;

                case "finish-open":
                    await WalkToLocation(host);
                    await Click(host, "[data-action=\"next\"]");
                    await WaitForFinishAsync(host, 180000);
                    await Click(host, "[data-action=\"finish-open\"]");
                    await ReportClosed(window, "finish-open");
                    break;

                case "progress":
                    await WalkToLocation(host);
                    await Click(host, "[data-action=\"next\"]");
                    // Watch what the user would actually see, not what the state
                    // says: the install panel has to become visible.
                    for (var i = 0; i < 25; i++)
                    {
                        await Task.Delay(1000);
                        var view = await Evaluate(host,
                            "(function(){" +
                            "var loc=document.querySelector('.screen--location');" +
                            "var panel=document.querySelector('.install');" +
                            "var bar=document.querySelector('[data-bar]');" +
                            "var pct=document.getElementById('install-pct');" +
                            "var now=document.querySelector('[data-now]');" +
                            "var cs=getComputedStyle(panel);" +
                            "return 'installing='+loc.classList.contains('is-installing')" +
                            "+' opacity='+cs.opacity" +
                            "+' visibility='+cs.visibility" +
                            "+' width='+Math.round(bar.getBoundingClientRect().width)" +
                            "+' pct='+(pct?pct.textContent:'')" +
                            "+' now='+(now?now.textContent:'');" +
                            "})()");
                        Emit("PROGRESS " + view);
                        if (view.Contains("installing=True") && view.Contains("pct=100%")) break;
                    }
                    Emit("PROGRESS_DONE");
                    break;

                case "rects":
                    await Task.Delay(1500);
                    Emit("RECTS " + await Evaluate(host,
                        "(function(){" +
                        "function r(sel){var e=document.querySelector(sel);" +
                        "if(!e)return sel+'=none';" +
                        "var b=e.getBoundingClientRect();" +
                        "return sel+'='+Math.round(b.left)+','+Math.round(b.top)+','+Math.round(b.width)+','+Math.round(b.height);}" +
                        "return [r('[data-action=next]'),r('[data-action=cancel]'),r('[data-action=minimize]')].join('|');" +
                        "})()"));
                    Emit("RECTS_DONE");
                    break;

                case "walk":
                    await ReportScreen(host, "after-ready");
                    await Click(host, "[data-action=\"next\"]");
                    await Task.Delay(700);
                    await ReportScreen(host, "terms");
                    await Click(host, ".terms__tab[data-tab=\"privacy\"]");
                    await Task.Delay(300);
                    Emit("privacy doc visible: " + await Visible(host, ".doc[data-doc=\"privacy\"]"));
                    Emit("back hidden on terms: " + await Hidden(host, "[data-action=\"back\"]"));
                    await Click(host, "[data-action=\"next\"]");
                    await Task.Delay(700);
                    await ReportScreen(host, "location");
                    Emit("back visible on location: " + await Visible(host, "[data-action=\"back\"]"));
                    await Click(host, "[data-action=\"back\"]");
                    await Task.Delay(700);
                    await ReportScreen(host, "back-to-terms");
                    Emit("WALK_DONE");
                    break;
            }
        }

        private static async Task WalkToLocation(WebAppHost host)
        {
            await Click(host, "[data-action=\"next\"]");  // welcome -> terms
            await Task.Delay(600);
            await Click(host, "[data-action=\"next\"]");  // terms -> location
            await Task.Delay(600);
        }

        /// <summary>
        /// Poll the page until it reports a finished install, or give up.
        /// A failure overlay ends the wait at once: otherwise a broken install
        /// looks the same as a slow one.
        /// </summary>
        private static async Task WaitForFinishAsync(WebAppHost host, int timeoutMs)
        {
            var deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
            while (DateTime.UtcNow < deadline)
            {
                var state = await Evaluate(host,
                    "(function(){" +
                    "var f=document.querySelector('[data-fatal].is-shown');" +
                    "if(f)return 'fatal:'+(document.querySelector('[data-fatal-text]').textContent||'')+' | '+(document.querySelector('[data-fatal-code]').textContent||'');" +
                    "var s=document.querySelector('.screen--location');" +
                    "if(s&&s.classList.contains('is-finished'))return 'finished';" +
                    "var now=document.querySelector('[data-now]');" +
                    "var pct=document.getElementById('install-pct');" +
                    "return 'running:'+(pct?pct.textContent:'')+' '+(now?now.textContent:'');" +
                    "})()");

                if (state.StartsWith("fatal:"))
                {
                    Emit("INSTALL FAILED: " + state.Substring(6));
                    return;
                }
                if (state == "finished") return;

                Emit("  " + state);
                await Task.Delay(2000);
            }
            Emit("TIMEOUT waiting for install to finish");
        }

        private static async Task Click(WebAppHost host, string selector)
        {
            // A real click event, not a direct handler call: the page's own
            // listeners decide what happens, which is what is being tested.
            var script = "(function(){var el=document.querySelector(" + Quote(selector) + ");" +
                         "if(!el)return 'missing';el.click();return 'clicked';})()";
            var result = await Evaluate(host, script);
            Emit("click " + selector + " -> " + result);
        }

        private static async Task ReportScreen(WebAppHost host, string label)
        {
            var shown = await Evaluate(host,
                "(function(){var s=document.querySelector('.screen.is-shown');" +
                "return s?s.getAttribute('data-screen'):'none';})()");
            var title = await Evaluate(host,
                "(function(){var n=document.querySelector('.btn:not([hidden])');return n?n.textContent:'';})()");
            Emit("screen " + label + ": " + shown + " | primary: " + title);
        }

        private static async Task<string> Visible(WebAppHost host, string selector)
        {
            return await Evaluate(host,
                "(function(){var el=document.querySelector(" + Quote(selector) + ");" +
                "if(!el)return 'missing';var r=el.getBoundingClientRect();" +
                "return (r.width>0&&r.height>0)?'true':'false';})()");
        }

        private static async Task<string> Hidden(WebAppHost host, string selector)
        {
            return await Evaluate(host,
                "(function(){var el=document.querySelector(" + Quote(selector) + ");" +
                "if(!el)return 'missing';var r=el.getBoundingClientRect();" +
                "return (r.width===0||r.height===0)?'true':'false';})()");
        }

        private static string Quote(string text)
        {
            return "\"" + text.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"";
        }

        private static async Task<string> Evaluate(WebAppHost host, string script)
        {
            try
            {
                var json = await host.ExecuteScriptAsync(script);
                // WebView2 returns the JSON-encoded result, so a JS string comes
                // back quoted.
                return (json ?? "").Trim().Trim('"');
            }
            catch (Exception ex)
            {
                return "error: " + ex.Message;
            }
        }

        private static async Task ReportClosed(Form window, string step)
        {
            // Give the click a moment to reach Close().
            for (var i = 0; i < 40; i++)
            {
                if (window == null || window.IsDisposed || !window.Visible) break;
                await Task.Delay(100);
            }
            var closed = window == null || window.IsDisposed || !window.Visible;
            Emit("closed after " + step + ": " + closed);
            Emit("TEST_DONE");
        }
    }
}