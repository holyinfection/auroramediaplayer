// Checks the wave page in both of its states: nothing playing, and running.
//
// The empty state needs a reason to exist rather than a blank half-page, and
// the explanation must get out of the way once a station is actually playing.

import { chromium } from 'playwright';

const BASE = 'http://127.0.0.1:5175/?api=' + encodeURIComponent('http://127.0.0.1:8901');
const fails = [];
const check = (name, ok, detail) => {
  if (!ok) fails.push(name);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
};

const browser = await chromium.launch({ args: ['--disable-gpu'] });
const page = await (await browser.newContext({ viewport: { width: 1360, height: 880 } })).newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 140)));

await page.goto(BASE + '#/wave', { waitUntil: 'networkidle' });
await page.waitForTimeout(2600);

const empty = await page.evaluate(() => {
  const lead = document.querySelector('[data-wave-lead]');
  const cards = [...document.querySelectorAll('.wave-card')];
  return {
    leadShown: !!lead && getComputedStyle(lead).display !== 'none',
    leadText: (lead?.textContent || '').replace(/\s+/g, ' ').trim(),
    rows: new Set(cards.map((c) => Math.round(c.getBoundingClientRect().top))).size,
    cards: cards.length,
    queueHidden: document.querySelector('[data-wave-result]')?.hidden,
  };
});

check('the explanation is shown while nothing plays', empty.leadShown);
check('it explains where the station comes from',
  /любимых треков/.test(empty.leadText) && /похожих/.test(empty.leadText),
  empty.leadText.slice(0, 60));
check('it says the stream never ends', /не заканчивается/.test(empty.leadText));
check('four stations sit on one row', empty.cards === 4 && empty.rows === 1,
  `cards=${empty.cards} rows=${empty.rows}`);

await page.screenshot({ path: 'shots/v18/review/13-wave-empty.png' });

await page.evaluate(() => document.querySelector('.wave-card[data-wave="main"]')?.click());
await page.waitForTimeout(10000);

const running = await page.evaluate(() => {
  const lead = document.querySelector('[data-wave-lead]');
  return {
    leadHidden: !!lead && getComputedStyle(lead).display === 'none',
    queueShown: !document.querySelector('[data-wave-result]')?.hidden,
    rows: document.querySelectorAll('[data-wave-results] .row').length,
    station: document.querySelector('[data-wave-station]')?.textContent?.trim() || '',
  };
});

check('the explanation steps aside once a station runs', running.leadHidden);
check('the queue is visible', running.queueShown && running.rows >= 6, `${running.rows} rows`);
check('the header names the station', Boolean(running.station), running.station);

await page.screenshot({ path: 'shots/v18/review/14-wave-running.png' });
check('no page errors', errors.length === 0, errors.join(' | '));

console.log(`\n${fails.length ? 'FAILURES: ' + fails.join(', ') : 'ALL CHECKS PASSED'}`);
await browser.close();
process.exit(fails.length ? 1 : 0);