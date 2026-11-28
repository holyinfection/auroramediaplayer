// Check the equalizer drawer: presets, on/off switch, layout.
import { chromium } from 'playwright';

const BASE = 'http://127.0.0.1:8901';
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1360, height: 880 }, deviceScaleFactor: 2 });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 200)));

await page.goto(`${BASE}/?api=${encodeURIComponent(BASE)}`, { waitUntil: 'networkidle' });
await page.waitForTimeout(2200);

// Start closed.
const closed = await page.evaluate(() => {
  const d = document.querySelector('[data-eq-drawer]');
  return { hidden: d.hidden };
});

await page.click('[data-action="toggle-eq"]');
await page.waitForTimeout(500);

const opened = await page.evaluate(() => {
  const d = document.querySelector('[data-eq-drawer]');
  const r = d.getBoundingClientRect();
  return {
    hidden: d.hidden,
    box: { w: Math.round(r.width), h: Math.round(r.height), x: Math.round(r.x), y: Math.round(r.y) },
    presets: document.querySelectorAll('[data-eq-presets] .seg').length,
    enabled: document.querySelector('[data-eq-toggle]')?.getAttribute('aria-pressed'),
    state: document.querySelector('[data-eq-state]')?.textContent,
  };
});

// Toggle the switch and confirm the engine follows.
await page.click('[data-action="toggle-eq-enabled"]');
await page.waitForTimeout(500);
const afterToggle = await page.evaluate(() => ({
  aria: document.querySelector('[data-eq-toggle]')?.getAttribute('aria-pressed'),
  state: document.querySelector('[data-eq-state]')?.textContent,
  engineEnabled: window.__engine?.enabled,
  nonzeroGains: window.__engine?.filters?.filter((f) => Math.abs(f.gain.value) > 0.01).length,
}));

// Pick a preset and confirm the filters move.
await page.click('[data-eq-presets] [data-preset="bass"]');
await page.waitForTimeout(600);
const afterPreset = await page.evaluate(() => ({
  active: document.querySelector('[data-eq-presets] .seg.is-active')?.dataset.preset,
  gains: window.__engine?.gains,
  filterGains: window.__engine?.filters?.map((f) => Math.round(f.gain.value * 10) / 10),
}));

await page.locator('[data-eq-drawer]').screenshot({ path: 'shots/rework/eq-drawer.png' });

console.log(JSON.stringify({ closed, opened, afterToggle, afterPreset, errors: [...new Set(errors)] }, null, 1));
await browser.close();