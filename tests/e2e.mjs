// end-to-end: search YouTube through the real service, play it, read the
// <audio> element state. Proves the whole chain in a real browser.

import { chromium } from 'playwright';

const url = process.argv[2] || 'http://127.0.0.1:8801/';
const out = process.argv[3] || 'e2e.png';

const browser = await chromium.launch({
  args: ['--autoplay-policy=no-user-gesture-required', '--disable-gpu'],
});
const page = await browser.newPage({ viewport: { width: 1360, height: 880 } });
const errors = [];
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', (e) => errors.push(e.message));

await page.goto(url, { waitUntil: 'networkidle' });
await page.waitForTimeout(700);

// go to search, choose YouTube, query
await page.click('[data-goto="search"]');
await page.click('[data-search-segs] .seg[data-source="youtube"]');
await page.fill('[data-search-input]', 'kavinsky nightcall');
await page.press('[data-search-input]', 'Enter');

// wait for rows
await page.waitForSelector('[data-search-results] .row', { timeout: 120000 });
const rowCount = await page.locator('[data-search-results] .row').count();

// click first result
await page.locator('[data-search-results] .row').first().click();

// wait for audio to actually play
const played = await page.waitForFunction(() => {
  const a = document.querySelector('audio') || document.createElement('audio');
  const el = window.__audioEl || a;
  return el && el.currentTime > 0.4 ? { t: el.currentTime, d: el.duration, paused: el.paused } : false;
}, { timeout: 120000 }).catch(() => null);

const audioState = await page.evaluate(() => {
  const el = window.__audioEl;
  if (!el) return { found: false };
  return {
    found: true,
    currentTime: Number(el.currentTime.toFixed(2)),
    duration: Number.isFinite(el.duration) ? Number(el.duration.toFixed(1)) : null,
    paused: el.paused,
    src: (el.currentSrc || '').replace(/^https?:\/\/127\.0\.0\.1:\d+/, ''),
  };
});

const uiState = await page.evaluate(() => ({
  stage: document.querySelector('[data-stage]')?.dataset.stage,
  title: document.querySelector('[data-now-title]')?.textContent,
  artist: document.querySelector('[data-now-artist]')?.textContent,
  lyricsMeta: document.querySelector('[data-lyrics-meta]')?.textContent,
  lyricsLines: document.querySelectorAll('.lyric-line').length,
  timeTotal: document.querySelector('[data-time-total]')?.textContent,
  playIcon: document.querySelector('[data-play-icon]')?.dataset.icon,
}));

const eqBands = await page.locator('[data-equalizer] .eq-band').count();

await page.screenshot({ path: out });
console.log(JSON.stringify({
  out, rowCount,
  played: played ? await played.jsonValue() : null,
  audioState, uiState, eqBands,
  errors: errors.slice(0, 12),
}, null, 2));
await browser.close();