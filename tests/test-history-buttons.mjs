// The two history buttons in the titlebar must behave like browser back/forward:
// walk the recorded screens, light up only when there is somewhere to go.
import { chromium } from 'playwright';

const BASE = 'http://127.0.0.1:5175/?api=' + encodeURIComponent('http://127.0.0.1:8901');
const log = [];
const check = (name, ok, extra = '') =>
  log.push(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1360, height: 880 } });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 160)));

const stateNow = () =>
  page.evaluate(() => ({
    view: document.body.dataset.view,
    hash: location.hash,
    backDisabled: document.querySelector('[data-action="history-back"]')?.disabled,
    fwdDisabled: document.querySelector('[data-action="history-forward"]')?.disabled,
  }));

await page.goto(BASE, { waitUntil: 'networkidle' });
await page.waitForTimeout(2500);

const start = await stateNow();
check('back is disabled at the start', start.backDisabled === true, JSON.stringify(start));

// Three real navigations: search -> likes -> playlists.
await page.click('[data-goto="search"]');
await page.waitForTimeout(600);
await page.click('[data-goto="likes"]');
await page.waitForTimeout(2500);
await page.click('[data-goto="playlists"]');
await page.waitForTimeout(1500);

const afterNav = await stateNow();
check('back is enabled after navigating', afterNav.backDisabled === false);
check('forward stays off after a new navigation', afterNav.fwdDisabled === true);

// Titlebar back -> likes.
await page.click('[data-action="history-back"]');
await page.waitForTimeout(3000);
const back1 = await stateNow();
check('titlebar back goes to the previous screen', back1.view === 'likes', JSON.stringify(back1));
check('forward lights up after going back', back1.fwdDisabled === false);

// Titlebar back again -> search.
await page.click('[data-action="history-back"]');
await page.waitForTimeout(2500);
const back2 = await stateNow();
check('titlebar back again reaches search', back2.view === 'search', JSON.stringify(back2));

// Titlebar forward -> likes, then forward -> playlists.
await page.click('[data-action="history-forward"]');
await page.waitForTimeout(3000);
const fwd1 = await stateNow();
check('titlebar forward returns to likes', fwd1.view === 'likes', JSON.stringify(fwd1));

await page.click('[data-action="history-forward"]');
await page.waitForTimeout(2500);
const fwd2 = await stateNow();
check('titlebar forward again reaches playlists', fwd2.view === 'playlists', JSON.stringify(fwd2));
check('forward greys out at the end of the stack', fwd2.fwdDisabled === true, JSON.stringify(fwd2));

// A new navigation after going back must cut the forward branch.
await page.click('[data-action="history-back"]');
await page.waitForTimeout(3000);
await page.click('[data-goto="settings"]');
await page.waitForTimeout(1500);
const cut = await stateNow();
check('new navigation clears forward', cut.view === 'settings' && cut.fwdDisabled === true, JSON.stringify(cut));

// The buttons must survive a reload.
await page.reload({ waitUntil: 'networkidle' });
await page.waitForTimeout(5000);
const reloaded = await stateNow();
check('reload keeps the screen', reloaded.view === 'settings', JSON.stringify(reloaded));

console.log(log.join('\n'));
console.log('\nerrors:', JSON.stringify([...new Set(errors)], null, 1));
await browser.close();
