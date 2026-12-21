// Drives the uninstaller's UI the way the installer's driver does, so the two
// can be verified the same way: press the buttons, watch what the page shows.
//
// The removal deletes this very folder, so the observations are written to a
// file outside it.

using System;
using System.IO;
using System.Threading.Tasks;

namespace AuroraInstaller
{
    internal static class UninstallDriver
    {
        private static void Emit(string line)
        {
            try
            {
                var path = Environment.GetEnvironmentVariable("AURORA_SETUP_LOG");
                if (string.IsNullOrWhiteSpace(path)) return;
                File.AppendAllText(path, line + Environment.NewLine);
            }
            catch { }
        }

        public static async Task<string> RunAsync(WebAppHost host)
        {
            var sequence = Environment.GetEnvironmentVariable("AURORA_UNINSTALL_SCRIPT");
            if (string.IsNullOrWhiteSpace(sequence)) return "no script";

            await Task.Delay(600);

            // What the confirm screen claims.
            Emit("confirm: " + await Eval(host,
                "(function(){" +
                "return 'path='+document.querySelector('[data-path]').textContent" +
                "+' version='+document.querySelector('[data-version]').textContent" +
                "+' size='+document.querySelector('[data-size]').textContent" +
                "+' checked='+document.querySelector('[data-purge]').checked;" +
                "})()"));

            Emit("RECTS " + await Eval(host,
                "(function(){" +
                "function r(sel){var e=document.querySelector(sel);" +
                "if(!e)return sel+'=none';" +
                "var b=e.getBoundingClientRect();" +
                "return sel+'='+Math.round(b.left)+','+Math.round(b.top)+','+Math.round(b.width)+','+Math.round(b.height);}" +
                "return [r('[data-action=remove]'),r('[data-action=cancel]'),r('.windowbody__action')].join('|');" +
                "})()"));

            if (sequence == "remove") await Eval(host, "document.querySelector('[data-action=\"remove\"]').click()");
            if (sequence == "remove-purge")
            {
                await Eval(host, "document.querySelector('[data-purge]').checked=true");
                await Eval(host, "document.querySelector('[data-action=\"remove\"]').click()");
            }

            // Watch the panel appear and advance, which is what a user sees.
            for (var i = 0; i < 20; i++)
            {
                await Task.Delay(500);
                var view = await Eval(host,
                    "(function(){" +
                    "var work=document.querySelector('.screen--working');" +
                    "var panel=document.querySelector('.install');" +
                    "var bar=document.querySelector('[data-bar]');" +
                    "var pct=document.getElementById('install-pct');" +
                    "var now=document.querySelector('[data-now]');" +
                    "var fin=document.querySelector('.windowbody__action').classList.contains('is-finished');" +
                    "var finBtn=document.querySelector('[data-finish-btn]');" +
                    "var fr=finBtn?finBtn.getBoundingClientRect():{width:0};" +
                    "return 'shown='+work.classList.contains('is-shown')" +
                    "+' opacity='+getComputedStyle(panel).opacity" +
                    "+' width='+Math.round(bar.getBoundingClientRect().width)" +
                    "+' pct='+(pct?pct.textContent:'')" +
                    "+' now='+(now?now.textContent:'')" +
                    "+' finished='+fin" +
                    "+' finishBtn='+Math.round(fr.width);" +
                    "})()");
                Emit("REMOVE " + view);
                if (view.Contains("pct=100%")) break;
            }

            Emit("REMOVE_DONE");
            return "driver finished";
        }

        private static async Task<string> Eval(WebAppHost host, string script)
        {
            try
            {
                var json = await host.ExecuteScriptAsync(script);
                return (json ?? "").Trim().Trim('"');
            }
            catch (Exception ex)
            {
                return "error: " + ex.Message;
            }
        }
    }
}