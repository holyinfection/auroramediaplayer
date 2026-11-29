// Functional test of playlists, likes and the bypass toggle through the
// real UI. Verifies state changes, not pixels.

import { chromium } from 'playwright';

const url = process.argv[2] || 'http://127.0.0.1:8801/';
const browser = await chromium.launch({ args: ['--disable-gpu'] });
const page = await browser.newPage({ viewport: { width: 1360, height: 880 } });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e.message)));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

await page.goto(url, { waitUntil: 'networkidle' });
await page.waitForTimeout(800);

const out = {};

// --- create a playlist through the real prompt modal
await page.click('[data-goto="playlists"]');
await page.click('[data-action="new-playlist"]');
await page.waitForSelector('[data-modal="prompt"]:not([hidden])', { timeout: 8000 });
await page.fill('[data-modal="prompt"] [data-prompt-input]', 'Дорога');
await page.press('[data-modal="prompt"] [data-prompt-input]', 'Enter');
await page.waitForTimeout(900);

out.afterCreate = await page.evaluate(() => ({
  cards: document.querySelectorAll('.pl-card').length,
  sidebarRows: document.querySelectorAll('.playlist-row').length,
  counter: document.querySelector('[data-count="playlists"]')?.textContent,
  firstName: document.querySelector('.pl-card__name')?.textContent,
}));

// --- add a search result into the playlist
await page.click('[data-goto="search"]');
await page.waitForSelector('[data-search-segs] .seg[data-source="youtube"]', { state: 'visible' });
await page.click('[data-search-segs] .seg[data-source="youtube"]');
await page.waitForFunction(() =>
  document.querySelector('[data-search-segs] .seg[data-source="youtube"]')?.classList.contains('is-active'),
);
await page.fill('[data-search-input]', 'kavinsky nightcall');
await page.press('[data-search-input]', 'Enter');
await page.waitForSelector('[data-search-results] .row', { timeout: 90000 });
await page.locator('[data-search-results] .row').first().hover();
await page.locator('[data-search-results] .row').first().locator('.row__add').click();
await page.waitForSelector('[data-modal="picker"]:not([hidden])', { timeout: 8000 });
const pickerItems = await page.locator('[data-picker-list] .picker__item').count();
await page.locator('[data-picker-list] .picker__item').first().click();
await page.waitForTimeout(900);

out.afterAdd = await page.evaluate(() => ({
  pickerItemsFound: 0,
  cards: [...document.querySelectorAll('.pl-card')].map((c) => ({
    name: c.querySelector('.pl-card__name').textContent,
    meta: c.querySelector('.pl-card__meta').textContent,
  })),
}));
out.pickerItems = pickerItems;

// --- reload: the playlist must survive (it is saved by the service)
await page.reload({ waitUntil: 'networkidle' });
await page.waitForTimeout(1200);
await page.click('[data-goto="playlists"]');
await page.waitForTimeout(700);
out.afterReload = await page.evaluate(() => ({
  cards: [...document.querySelectorAll('.pl-card')].map((c) => ({
    name: c.querySelector('.pl-card__name').textContent,
    meta: c.querySelector('.pl-card__meta').textContent,
  })),
}));

// --- bypass toggle must flip the service state
await page.click('[data-goto="settings"]');
await page.waitForTimeout(500);
const beforeBypass = await page.getAttribute('[data-bypass-toggle]', 'aria-pressed');
await page.click('[data-action="toggle-bypass"]');
await page.waitForTimeout(2500);
const afterBypass = await page.getAttribute('[data-bypass-toggle]', 'aria-pressed');
out.bypass = { before: beforeBypass, after: afterBypass };
// restore
if (afterBypass !== beforeBypass) {
  await page.click('[data-action="toggle-bypass"]');
  await page.waitForTimeout(2000);
}

out.errors = [...new Set(errors)].slice(0, 10);
console.log(JSON.stringify(out, null, 2));
await browser.close();