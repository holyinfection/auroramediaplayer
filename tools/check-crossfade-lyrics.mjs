// Functional check: crossfade overlap and word-level lyric highlighting.
import { chromium } from 'playwright';

const BASE = 'http://127.0.0.1:8901';
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1360, height: 880 } });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 200)));
page.on('console', (m) => {
  if (m.type() === 'error') errors.push(m.text().slice(0, 200));
});

await page.goto(`${BASE}/?api=${encodeURIComponent(BASE)}`, { waitUntil: 'networkidle' });
await page.waitForTimeout(2200);

// ---- word-level lyrics
await page.click('[data-goto="likes"]');
await page.waitForTimeout(1500);
await page.locator('[data-likes-results] .row').first().click();
await page.waitForTimeout(7000);

const lyricInfo = await page.evaluate(() => {
  const panel = document.querySelector('[data-lyrics-panel]');
  const lines = document.querySelectorAll('.lyric-line');
  const words = document.querySelectorAll('.lyric-word');
  return {
    panelHidden: panel ? panel.hidden : null,
    lineCount: lines.length,
    wordCount: words.length,
    hasWordClass: [...words].slice(0, 5).map((w) => w.className),
  };
});

// Play a bit and check that words light up progressively.
await page.evaluate(() => window.__audioEl && window.__audioEl.play());
await page.waitForTimeout(4000);
const highlighting = await page.evaluate(() => {
  const sung = document.querySelectorAll('.lyric-word.is-sung').length;
  const active = document.querySelectorAll('.lyric-line.is-active').length;
  return { sung, active, t: window.__audioEl?.currentTime };
});

// ---- crossfade: enable 4 s and confirm two decks exist and overlap
await page.evaluate(() => {
  const el = document.querySelector('[data-crossfade]');
  el.value = '4';
  el.dispatchEvent(new Event('input', { bubbles: true }));
});
await page.waitForTimeout(600);

const deckInfo = await page.evaluate(() => {
  const el = window.__audioEl;
  return {
    deckCount: window.__engineDecks ?? null,
    audioSrc: el?.src?.slice(0, 40),
    volume: el?.volume,
  };
});

console.log(JSON.stringify({ lyricInfo, highlighting, deckInfo, errors: [...new Set(errors)] }, null, 1));
await browser.close();