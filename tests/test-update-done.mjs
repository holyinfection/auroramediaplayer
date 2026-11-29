// Checks the confirmation shown after an update installs itself.
//
// The veil is driven by the host bridge, which does not exist in a browser, so
// the test stubs window.auroraHost with exactly the two calls app.js makes and
// then reads what the player actually painted.

import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';

const BASE = 'http://127.0.0.1:5175/?api=' + encodeURIComponent('http://127.0.0.1:8901');
const OUT = 'shots/v18/review';
mkdirSync(OUT, { recursive: true });

const fails = [];
const check = (name, ok, detail) => {
  if (!ok) fails.push(name);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
};

const browser = await chromium.launch({ args: ['--disable-gpu'] });
const context = await browser.newContext({ viewport: { width: 1360, height: 880 } });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 140)));

// Pretend this launch is the first one after an install from 1.7.0.
await page.addInitScript(() => {
  window.auroraHost = {
    update: (action) =>
      Promise.resolve(
        action === 'installed'
          ? { ok: true, from: '1.7.0', to: '1.8.0' }
          : { ok: true, status: { state: 'current', version: null, percent: 0 } },
      ),
    info: () => Promise.resolve({ version: '1.8.0', platform: 'win32' }),
    onUpdateStatus: () => () => {},
    window: () => Promise.resolve(false),
    discord: () => Promise.resolve(true),
  };
});

await page.goto(BASE + '#/settings', { waitUntil: 'networkidle' });
await page.waitForTimeout(1800);

const state = await page.evaluate(() => {
  const veil = document.querySelector('[data-update-veil]');
  if (!veil) return null;
  const mark = veil.querySelector('.updateveil__mark');
  const arc = veil.querySelector('.updateveil__ring .arc');
  return {
    hidden: veil.hidden,
    state: veil.dataset.state,
    mark: mark?.dataset.mark,
    // The tick is a path with a single "m...l..." shape; the arrow has three.
    markPaths: mark ? mark.querySelectorAll('path').length : 0,
    title: veil.querySelector('[data-update-title]')?.textContent?.trim(),
    sub: veil.querySelector('[data-update-sub]')?.textContent?.trim(),
    phase: veil.querySelector('[data-update-phase]')?.textContent?.trim(),
    arcOffset: arc ? getComputedStyle(arc).strokeDashoffset : '',
    fillWidth: veil.querySelector('.updateveil__bar > span')?.style.width,
  };
});

check('confirmation is visible after an install', state && state.hidden === false, JSON.stringify(state?.hidden));
check('confirmation is in the done state', state?.state === 'done', state?.state);
check('the mark becomes a tick, not a download arrow',
  state?.mark === 'check' && state?.markPaths === 1, `mark=${state?.mark} paths=${state?.markPaths}`);
check('the ring is complete', /^0(px)?$/.test(String(state?.arcOffset || '')), state?.arcOffset);
check('the bar is full', state?.fillWidth === '100%', state?.fillWidth);
check('the title says the update is installed',
  /Обновление установлено/.test(state?.title || ''), state?.title);
check('the subtitle names both versions',
  /1\.7\.0/.test(state?.sub || '') && /1\.8\.0/.test(state?.sub || ''), state?.sub);

await page.screenshot({ path: `${OUT}/11-update-done.png` });
console.log('11-update-done.png');

// It must clear itself without a click.
await page.waitForTimeout(5000);
const after = await page.evaluate(() => document.querySelector('[data-update-veil]')?.hidden);
check('the confirmation clears itself', after === true, String(after));

check('no page errors', errors.length === 0, errors.join(' | '));

console.log(`\n${fails.length ? 'FAILURES: ' + fails.join(', ') : 'ALL CHECKS PASSED'}`);
await browser.close();
process.exit(fails.length ? 1 : 0);