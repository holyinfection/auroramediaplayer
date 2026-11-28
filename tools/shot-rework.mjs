// Screenshot the redesigned UI across skins, themes and views.
import { chromium } from 'playwright';

const BASE = 'http://127.0.0.1:8901';
const OUT = 'shots/rework';
const problems = [];

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1360, height: 880 } });
const page = await ctx.newPage();

const consoleErrors = [];
page.on('console', (m) => {
  if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 160));
});
page.on('pageerror', (e) => consoleErrors.push(`PAGEERROR ${String(e.message).slice(0, 160)}`));

await page.goto(`${BASE}/?api=${encodeURIComponent(BASE)}`, { waitUntil: 'networkidle' });
await page.waitForTimeout(2500);

async function shot(name) {
  await page.waitForTimeout(450);
  await page.screenshot({ path: `${OUT}/${name}.png` });
}

async function setSkinTheme(skin, theme) {
  await page.evaluate(async (s) => {
    await fetch('/api/settings/save', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(s),
    });
  }, { skin, theme: theme === 'image' ? 'image' : theme });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForTimeout(1800);
}

// --- views in default dark
for (const view of ['wave', 'search', 'likes', 'playlists', 'settings']) {
  await page.click(`[data-goto="${view}"]`);
  await shot(`dark-${view}`);
}

// --- the full player with a track
await page.click('[data-goto="likes"]');
await page.waitForTimeout(1600);
const rows = await page.locator('[data-likes-results] .row').count();
if (rows > 0) {
  await page.locator('[data-likes-results] .row').first().click();
  await page.waitForTimeout(6000);
  await shot('dark-now-playing');
  await page.click('[data-action="open-now"]');
  await page.waitForTimeout(1200);
  await shot('dark-full-player');
  const barHidden = await page.evaluate(() => {
    const bar = document.querySelector('.player');
    return getComputedStyle(bar).display === 'none';
  });
  if (!barHidden) problems.push('player bar still visible in full view');
  const lyricsVisible = await page.evaluate(() => {
    const p = document.querySelector('[data-lyrics-panel]');
    return p ? !p.hidden : null;
  });
  console.log('lyrics panel visible:', lyricsVisible);
}

// --- glass skin, dark and light
await setSkinTheme('glass', 'dark');
await shot('glass-dark-settings');
await page.click('[data-goto="wave"]');
await shot('glass-dark-wave');
await page.click('[data-goto="likes"]');
await shot('glass-dark-likes');

await setSkinTheme('glass', 'light');
await page.click('[data-goto="settings"]');
await shot('glass-light-settings');

// --- dark theme should not be brown: sample the background
await setSkinTheme('standard', 'dark');
await page.click('[data-goto="settings"]');
const bg = await page.evaluate(() => getComputedStyle(document.body).getPropertyValue('--bg').trim());
console.log('dark --bg:', bg);
await shot('standard-dark-settings');

console.log(JSON.stringify({
  consoleErrors: [...new Set(consoleErrors)].slice(0, 10),
  problems,
}, null, 1));

await browser.close();
