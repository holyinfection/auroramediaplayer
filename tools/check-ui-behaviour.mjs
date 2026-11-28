// Check accent picker, wallpaper dropzone, and leaving the full player.
import { chromium } from 'playwright';

const BASE = 'http://127.0.0.1:8901';
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1360, height: 880 } });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 200)));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 200)); });

await page.goto(`${BASE}/?api=${encodeURIComponent(BASE)}`, { waitUntil: 'networkidle' });
await page.waitForTimeout(2200);

const results = {};

// ---- accent: set a custom colour and confirm the token changes
await page.click('[data-goto="settings"]');
await page.waitForTimeout(700);
await page.evaluate(() => {
  const input = document.querySelector('[data-accent-custom]');
  input.value = '#3fa9f5';
  input.dispatchEvent(new Event('input', { bubbles: true }));
});
await page.waitForTimeout(500);
results.accent = await page.evaluate(() => ({
  token: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim(),
  saved: document.querySelector('[data-accent-custom]').value,
}));

// ---- theme switch must clear the wallpaper picture
await page.click('[data-theme="gradient"]');
await page.waitForTimeout(600);
results.gradient = await page.evaluate(() => {
  const media = document.querySelector('.wallpaper__media');
  return {
    theme: document.body.dataset.theme,
    mediaDisplay: media ? getComputedStyle(media).display : 'none',
  };
});
await page.click('[data-theme="dark"]');
await page.waitForTimeout(500);
results.dark = await page.evaluate(() => {
  const media = document.querySelector('.wallpaper__media');
  return { theme: document.body.dataset.theme, mediaPresent: Boolean(media), mediaDisplay: media ? getComputedStyle(media).display : null };
});

// ---- wallpaper field only shows for the wallpaper theme
await page.click('[data-theme="image"]');
await page.waitForTimeout(400);
results.wallpaperField = await page.evaluate(() => {
  const f = document.querySelector('[data-wallpaper-field]');
  return { theme: document.body.dataset.theme, fieldHidden: f.hidden };
});
await page.click('[data-theme="dark"]');

// ---- full player open/close
await page.click('[data-goto="likes"]');
await page.waitForTimeout(1500);
await page.locator('[data-likes-results] .row').first().click();
await page.waitForTimeout(5000);
await page.click('[data-action="open-now"]');
await page.waitForTimeout(700);
results.fullOpen = await page.evaluate(() => ({
  view: document.body.dataset.view,
  bar: getComputedStyle(document.querySelector('.player')).display,
  rail: getComputedStyle(document.querySelector('.sidebar')).display,
}));
await page.click('[data-action="close-now"]');
await page.waitForTimeout(700);
results.fullClosed = await page.evaluate(() => ({
  view: document.body.dataset.view,
  bar: getComputedStyle(document.querySelector('.player')).display,
  rail: getComputedStyle(document.querySelector('.sidebar')).display,
}));

console.log(JSON.stringify({ ...results, errors: [...new Set(errors)] }, null, 1));
await browser.close();