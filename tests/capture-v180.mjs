// Screenshot sweep for the v1.8.0 review.
//
// The brief asked for a meticulous pass over spacing and alignment, which is
// only possible with images of every view in every state that matters. This
// captures them into shots/v18/review/ so the whole release can be compared at
// once instead of one page at a time.

import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';

const BASE = 'http://127.0.0.1:5175/?api=' + encodeURIComponent('http://127.0.0.1:8901');
const OUT = 'shots/v18/review';
mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch({ args: ['--disable-gpu'] });
const context = await browser.newContext({ viewport: { width: 1360, height: 880 } });
const page = await context.newPage();

const shot = async (name, hash) => {
  await page.goto(BASE + hash, { waitUntil: 'networkidle' });
  await page.waitForTimeout(2400);
  await page.screenshot({ path: `${OUT}/${name}.png` });
  console.log(`${name} <- ${hash}`);
};

await shot('01-search', '#/search');
await shot('02-wave', '#/wave');
await shot('03-likes', '#/likes');
await shot('04-playlists', '#/playlists');
await shot('05-settings-top', '#/settings');
await shot('06-settings-bottom', '#/settings');
await shot('07-now', '#/now');

// The stations with their results showing: the state a person actually sits in.
await page.goto(BASE + '#/wave', { waitUntil: 'networkidle' });
await page.waitForTimeout(2000);
await page.evaluate(() => document.querySelector('.wave-card[data-wave="main"]')?.click());
await page.waitForTimeout(9000);
await page.screenshot({ path: `${OUT}/08-wave-playing.png` });
console.log('08-wave-playing');

// Settings scrolled to the bottom, where the update panel lives.
await page.goto(BASE + '#/settings', { waitUntil: 'networkidle' });
await page.waitForTimeout(2000);
await page.evaluate(() => {
  const panel = document.querySelector('[data-update-panel]');
  panel?.scrollIntoView({ block: 'center' });
});
await page.waitForTimeout(900);
await page.screenshot({ path: `${OUT}/09-settings-updates.png` });
console.log('09-settings-updates');

// The visualizer previews, enlarged enough to judge them.
await page.goto(BASE + '#/settings', { waitUntil: 'networkidle' });
await page.waitForTimeout(2000);
const box = await page.evaluate(() => {
  const card = document.querySelector('[data-viz-mode]')?.closest('.field');
  if (!card) return null;
  const r = card.getBoundingClientRect();
  return { x: Math.max(0, r.x - 8), y: Math.max(0, r.y - 8), width: r.width + 16, height: r.height + 16 };
});
if (box) {
  await page.screenshot({ path: `${OUT}/10-viz-modes.png`, clip: box });
  console.log('10-viz-modes');
}

await browser.close();
console.log('done');