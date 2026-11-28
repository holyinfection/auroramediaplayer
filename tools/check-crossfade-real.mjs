// Prove the crossfade actually overlaps two decks and ramps the gains.
import { chromium } from 'playwright';

const BASE = 'http://127.0.0.1:8901';
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1360, height: 880 } });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 200)));

await page.goto(`${BASE}/?api=${encodeURIComponent(BASE)}`, { waitUntil: 'networkidle' });
await page.waitForTimeout(2200);

// Expose the engine decks for the check.
await page.evaluate(() => {
  window.__decks = () =>
    (window.__engine?.decks || []).map((d) => ({
      src: String(d.el.src || '').split('/').pop().slice(0, 10),
      paused: d.el.paused,
      time: Math.round((d.el.currentTime || 0) * 10) / 10,
      gain: d.gain ? Math.round(d.gain.gain.value * 100) / 100 : null,
    }));
});

await page.click('[data-goto="likes"]');
await page.waitForTimeout(1500);
await page.locator('[data-likes-results] .row').first().click();
await page.waitForTimeout(7000);

// Jump near the end of the track so the crossfade arms immediately.
const before = await page.evaluate(async () => {
  const el = window.__audioEl;
  const dur = el.duration;
  el.currentTime = Math.max(0, dur - 5.5);
  return { dur: Math.round(dur), at: Math.round(el.currentTime) };
});

// Wait through the overlap window.
const samples = [];
for (let i = 0; i < 10; i += 1) {
  await page.waitForTimeout(700);
  samples.push(await page.evaluate(() => window.__decks()));
}

const maxSimultaneous = samples.reduce((best, row) => {
  const playing = (row || []).filter((a) => !a.paused && a.time > 0).length;
  return Math.max(best, playing);
}, 0);

console.log(JSON.stringify({
  before,
  maxSimultaneous,
  lastSample: samples.at(-1),
  errors: [...new Set(errors)],
}, null, 1));
await browser.close();