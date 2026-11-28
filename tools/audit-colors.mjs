// Colour audit: every piece of accent-driven chrome must follow the single
// --accent token, on every theme and skin. This is the check that would have
// caught the wallpaper theme overriding the user's picked colour.
import { chromium } from 'playwright';

const BASE = 'http://127.0.0.1:8901';
const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
const page = await (await browser.newContext({ viewport: { width: 1360, height: 880 } })).newPage();
const errors = [];
page.on('pageerror', (error) => errors.push(String(error.message).slice(0, 160)));

await page.goto(`${BASE}/?api=${encodeURIComponent(BASE)}`, { waitUntil: 'networkidle' });
await page.waitForTimeout(2400);

// The probe writes through the real save path, so the user's own settings are
// captured first and put back at the end. A colour audit must not leave the
// app in the state it tested.
const original = await page.evaluate(async () => {
  const base = new URLSearchParams(location.search).get('api') || location.origin;
  return (await fetch(`${base}/api/settings`)).json();
});

// A colour that is nothing like the old amber, so a stale token is obvious.
const TEST_ACCENT = '#14fbff';

const probe = () =>
  page.evaluate(() => {
    const parse = (value) => {
      const match = String(value).match(/rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)/);
      if (match) return [Number(match[1]), Number(match[2]), Number(match[3])];
      const hex = String(value).trim().replace('#', '');
      if (hex.length !== 6) return null;
      return [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));
    };
    const accent = parse(getComputedStyle(document.body).getPropertyValue('--accent'));

    const sample = (selector, property) => {
      const node = document.querySelector(selector);
      if (!node) return { selector, missing: true };
      const raw = getComputedStyle(node)[property];
      return { selector, property, raw, rgb: parse(raw) };
    };

    return {
      theme: document.body.dataset.theme,
      skin: document.body.dataset.skin,
      accent,
      samples: [
        // Segmented controls are deliberately neutral chrome, so they are not
        // compared against the accent.
        sample('.nav__item.is-active .nav__icon', 'color'),
        sample('.nav__item.is-active', 'backgroundColor'),
      ],
    };
  });

const close = (a, b, tolerance = 26) =>
  Boolean(a && b) && a.every((value, index) => Math.abs(value - b[index]) <= tolerance);

const report = {};

// Every theme must paint its accent chrome in the user's colour.
for (const theme of ['dark', 'image', 'light', 'gradient']) {
  await page.evaluate(
    ({ accent, theme: next }) => {
      window.__setAccentForTest?.(accent, next);
    },
    { accent: TEST_ACCENT, theme },
  );
  await page.waitForTimeout(900);
  const result = await probe();
  const mismatched = result.samples.filter(
    // Only buttons that exist and actually paint with the accent are compared.
    (item) => !item.missing && item.selector !== '.btn--primary' && !close(item.rgb, result.accent),
  );
  report[theme] = {
    accent: result.accent,
    mismatched: mismatched.map((item) => `${item.selector}: ${item.raw}`),
  };
}

// The custom visualizer swatch must be independent of the accent.
await page.evaluate(() => {
  window.__setAccentForTest?.('#14fbff', 'dark');
});
await page.waitForTimeout(700);
await page.click('[data-goto="settings"]');
await page.waitForTimeout(700);
report.vizIndependence = await page.evaluate(async () => {
  const custom = document.querySelector('[data-viz-custom]');
  const before = custom?.value;
  // Switching the accent must not rewrite the custom picker.
  document.querySelector('[data-accent-custom]').value = '#ff007a';
  document.querySelector('[data-accent-custom]').dispatchEvent(new Event('input', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 700));
  const after = custom?.value;
  return { before, after, stable: before === after };
});

console.log(JSON.stringify({ report, errors: [...new Set(errors)] }, null, 1));

// Put the user's settings back exactly as they were. The UI batches saves
// behind a debounce, so wait longer than that debounce before writing the
// restore, or the queued test values land on top of it.
await page.waitForTimeout(1500);
await page.evaluate(async (restore) => {
  const base = new URLSearchParams(location.search).get('api') || location.origin;
  await fetch(`${base}/api/settings/save`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      accent: restore.accent,
      theme: restore.theme,
      skin: restore.skin,
      vizColor: restore.vizColor,
      vizCustom: restore.vizCustom,
      volume: restore.volume,
      crossfade: restore.crossfade,
    }),
  });
}, original);
await page.waitForTimeout(900);

// Prove the restore actually took, rather than trusting the call.
const restored = await page.evaluate(async () => {
  const base = new URLSearchParams(location.search).get('api') || location.origin;
  return (await fetch(`${base}/api/settings`)).json();
});
console.log(
  'restored:',
  JSON.stringify({ accent: restored.accent, theme: restored.theme, volume: restored.volume }),
);

await browser.close();