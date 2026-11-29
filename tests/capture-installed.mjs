// Captures the installed app over the DevTools protocol.
//
// Driving the real window by pixel coordinates meant guessing where the
// sidebar was and getting it wrong, so this attaches to the app's own renderer
// and navigates by clicking real elements. What gets screenshotted is the
// production build in Program Files, not a dev server.

import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';

const OUT = 'shots/v18/installed';
mkdirSync(OUT, { recursive: true });

const fails = [];
const check = (name, ok, detail) => {
  if (!ok) fails.push(name);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
};

const browser = await chromium.connectOverCDP('http://127.0.0.1:9222');
const context = browser.contexts()[0];
const page = context.pages()[0] || (await context.waitForEvent('page'));
await page.waitForTimeout(2500);

const errors = [];
page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 140)));

console.log('build:', await page.evaluate(() => navigator.userAgent));

const view = async (hash, name) => {
  await page.evaluate((h) => { location.hash = h; }, hash);
  await page.waitForTimeout(2600);
  await page.screenshot({ path: `${OUT}/${name}.png` });
  console.log(`${name}.png <- ${hash}`);
};

await view('#/wave', '01-wave');
await view('#/search', '02-search');
await view('#/likes', '03-likes');
await view('#/playlists', '04-playlists');
await view('#/settings', '05-settings');

// The wave as it is actually used: pick the first station and let it load.
await page.evaluate(() => { location.hash = '#/wave'; });
await page.waitForTimeout(2200);
await page.evaluate(() => document.querySelector('.wave-card[data-wave="main"]')?.click());
await page.waitForTimeout(11000);
await page.screenshot({ path: `${OUT}/06-wave-playing.png` });
console.log('06-wave-playing.png');

const playing = await page.evaluate(() => ({
  rows: document.querySelectorAll('.track').length,
  playing: !!document.querySelector('.player__title')?.textContent?.trim(),
  title: document.querySelector('.player__title')?.textContent?.trim() || '',
  artist: document.querySelector('.player__artist')?.textContent?.trim() || '',
}));
check('a station loads tracks into the queue', playing.rows > 0, JSON.stringify(playing));
check('the player picked something up', playing.playing, `${playing.artist} — ${playing.title}`);

// Settings at the bottom, where the update panel and the version live.
await page.evaluate(() => { location.hash = '#/settings'; });
await page.waitForTimeout(2400);
await page.evaluate(() => document.querySelector('[data-update-panel]')?.scrollIntoView({ block: 'center' }));
await page.waitForTimeout(1000);
await page.screenshot({ path: `${OUT}/07-settings-updates.png` });
console.log('07-settings-updates.png');

const facts = await page.evaluate(() => {
  const cells = [...document.querySelectorAll('.facts dd')].map((d) => d.textContent.trim());
  return { version: cells.find((t) => /^\d+\.\d+\.\d+$/.test(t)) || '', cells };
});
check('the installed app reports its version', facts.version === '1.8.1', JSON.stringify(facts.cells));

// The settings rail must track scrolling in the real window too.
await page.evaluate(() => document.querySelector('[data-settings-go="updates"]')?.click());
await page.waitForTimeout(1200);
const rail = await page.evaluate(() =>
  document.querySelector('.settings__tab.is-active')?.textContent?.trim() || '');
check('the settings rail follows the section', rail === 'Обновления', rail);

check('no renderer errors', errors.length === 0, errors.join(' | '));

console.log(`\n${fails.length ? 'FAILURES: ' + fails.join(', ') : 'ALL CHECKS PASSED'}`);
await browser.close();
process.exit(fails.length ? 1 : 0);