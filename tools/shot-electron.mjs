// Screenshot the *real* Electron window over the DevTools protocol.
// usage: node tools/shot-electron.mjs <out.png> [scenario]

import { chromium } from 'playwright';

const out = process.argv[2] || 'electron.png';
const scenario = process.argv[3] || 'home';

const browser = await chromium.connectOverCDP('http://127.0.0.1:9222');
const contexts = browser.contexts();
const pages = contexts.flatMap((c) => c.pages());
const page = pages.find((p) => p.url().includes('127.0.0.1')) || pages[0];
if (!page) throw new Error('no page in the Electron window');

const errors = [];
page.on('pageerror', (e) => errors.push(String(e.message)));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

await page.waitForTimeout(1500);

if (scenario === 'glass') {
  await page.evaluate(() => {
    document.body.dataset.skin = 'glass';
  });
  await page.waitForTimeout(400);
}
if (scenario === 'settings') {
  await page.evaluate(() => {
    document.querySelectorAll('.view').forEach((v) => { v.hidden = v.dataset.view !== 'settings'; });
    document.querySelectorAll('.nav__item').forEach((n) => n.classList.toggle('is-active', n.dataset.goto === 'settings'));
  });
  await page.waitForTimeout(400);
}

const info = await page.evaluate(() => ({
  api: window.auroraEnv?.api,
  skin: document.body.dataset.skin,
  theme: document.body.dataset.theme,
  host: Boolean(window.auroraHost),
  eqBands: document.querySelectorAll('[data-equalizer] .eq-band').length,
  view: document.body.dataset.view,
}));

await page.screenshot({ path: out });
console.log(JSON.stringify({ out, info, errors: errors.slice(0, 8) }, null, 2));
await browser.close();