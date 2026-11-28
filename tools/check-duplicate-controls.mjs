// Click every copy of the duplicated controls and check that each one reacts.
// This is the bug class that bit twice already: an element rendered in two
// places while the handler was bound to the first match only.
import { chromium } from 'playwright';

const BASE = 'http://127.0.0.1:8901';
const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
const page = await (await browser.newContext({ viewport: { width: 1360, height: 880 } })).newPage();
const errors = [];
page.on('pageerror', (error) => errors.push(String(error.message).slice(0, 160)));

await page.goto(`${BASE}/?api=${encodeURIComponent(BASE)}`, { waitUntil: 'networkidle' });
await page.waitForTimeout(2400);

// Start something so the transport has a real track to act on.
await page.click('[data-goto="likes"]');
await page.waitForTimeout(1600);
await page.locator('[data-likes-results] .row').first().click();
await page.waitForTimeout(6500);
await page.evaluate(() => window.__audioEl?.play());
await page.waitForTimeout(2000);

const results = {};

// --- equalizer from the bar (list view) ---
await page.click('.player__right [data-action="toggle-eq"]');
await page.waitForTimeout(600);
results.eqFromBar = await page.evaluate(() => !document.querySelector('[data-eq-drawer]').hidden);
await page.click('.player__right [data-action="toggle-eq"]');
await page.waitForTimeout(400);
results.eqFromBarClosed = await page.evaluate(() => document.querySelector('[data-eq-drawer]').hidden);

// --- equalizer from the full player ---
await page.click('[data-action="open-now"]');
await page.waitForTimeout(1200);
await page.click('.now__transport [data-action="toggle-eq"]');
await page.waitForTimeout(600);
results.eqFromNow = await page.evaluate(() => !document.querySelector('[data-eq-drawer]').hidden);
await page.keyboard.press('Escape');
await page.waitForTimeout(300);

// --- transport in the full player ---
const before = await page.evaluate(() => ({
  time: window.__audioEl?.currentTime || 0,
  paused: window.__audioEl?.paused,
}));
await page.click('.now__transport [data-action="toggle"]');
await page.waitForTimeout(900);
const afterPause = await page.evaluate(() => window.__audioEl?.paused);
await page.click('.now__transport [data-action="toggle"]');
await page.waitForTimeout(900);
const afterPlay = await page.evaluate(() => window.__audioEl?.paused);
results.nowToggle = { wasPlaying: before.paused === false, pausedAfterClick: afterPause, playingAgain: afterPlay === false };

await page.click('.now__transport [data-action="next"]');
await page.waitForTimeout(5000);
const afterNext = await page.evaluate(() => ({
  title: document.querySelector('[data-now-title]')?.textContent,
  time: window.__audioEl?.currentTime || 0,
}));
results.nowNext = { previousTitle: before.title || null, newTitle: afterNext.title, restarted: afterNext.time < 30 };

// --- like from the full player and from the bar ---
await page.click('[data-action="close-now"]');
await page.waitForTimeout(800);
const likeBefore = await page.evaluate(() => document.querySelector('.now__actions [data-action="like-track"]')?.classList.contains('is-liked'));
await page.click('.player__track [data-action="like-track"]');
await page.waitForTimeout(800);
const likeAfter = await page.evaluate(() => document.querySelector('.now__actions [data-action="like-track"]')?.classList.contains('is-liked'));
results.likeSync = { before: likeBefore, after: likeAfter, changed: likeBefore !== likeAfter };

// --- create playlist from the sidebar and from the page button ---
results.playlistButtons = await page.evaluate(() =>
  [...document.querySelectorAll('[data-action="new-playlist"]')].map((node) => ({
    where: node.closest('.sidebar') ? 'sidebar' : 'page',
    visible: node.getBoundingClientRect().width > 0,
  })));

console.log(JSON.stringify({ results, errors: [...new Set(errors)] }, null, 1));
await browser.close();