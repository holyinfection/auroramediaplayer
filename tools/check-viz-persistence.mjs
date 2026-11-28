// Visualizer and Discord settings must survive a restart. Before this, the
// store dropped any key it did not know, so every choice there was lost.
import { chromium } from 'playwright';

const BASE = 'http://127.0.0.1:8901';

const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1360, height: 880 } })).newPage();
await page.goto(`${BASE}/?api=${encodeURIComponent(BASE)}`, { waitUntil: 'networkidle' });
await page.waitForTimeout(2200);

const original = await page.evaluate(async () => {
  const base = new URLSearchParams(location.search).get('api') || location.origin;
  return (await fetch(`${base}/api/settings`)).json();
});

const save = (patch) =>
  page.evaluate(async (payload) => {
    const base = new URLSearchParams(location.search).get('api') || location.origin;
    const response = await fetch(`${base}/api/settings/save`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return response.json();
  }, patch);

const read = () =>
  page.evaluate(async () => {
    const base = new URLSearchParams(location.search).get('api') || location.origin;
    return (await fetch(`${base}/api/settings`)).json();
  });

const report = {};

const saved = await save({
  vizColor: 'cool',
  vizCustom: '#12ab34',
  vizIntensity: 0.8,
  vizEnabled: false,
  discordEnabled: false,
});
report.afterSave = {
  vizColor: saved.vizColor,
  vizCustom: saved.vizCustom,
  vizIntensity: saved.vizIntensity,
  vizEnabled: saved.vizEnabled,
  discordEnabled: saved.discordEnabled,
};

// Re-read through a fresh request: this is what a restart would see.
report.afterReread = await read().then((settings) => ({
  vizColor: settings.vizColor,
  vizCustom: settings.vizCustom,
  vizIntensity: settings.vizIntensity,
  vizEnabled: settings.vizEnabled,
  discordEnabled: settings.discordEnabled,
}));

// Restore the user's own values.
await save({
  vizColor: original.vizColor,
  vizCustom: original.vizCustom,
  vizIntensity: original.vizIntensity,
  vizEnabled: original.vizEnabled,
  discordEnabled: original.discordEnabled,
  accent: original.accent,
  theme: original.theme,
  volume: original.volume,
  crossfade: original.crossfade,
});
report.restored = await read().then((settings) => ({
  accent: settings.accent,
  theme: settings.theme,
  volume: settings.volume,
  vizColor: settings.vizColor,
  discordEnabled: settings.discordEnabled,
}));

console.log(JSON.stringify(report, null, 1));
await browser.close();