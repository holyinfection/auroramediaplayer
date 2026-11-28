// Verify local like persistence and the system media session.
import { chromium } from 'playwright';

const browser = await chromium.connectOverCDP('http://127.0.0.1:9333');
const page = browser.contexts()[0].pages()[0];
const errors = [];
page.on('pageerror', (e) => errors.push(String(e.message)));

await page.reload({ waitUntil: 'networkidle' });
await page.waitForTimeout(3000);

const likes = await page.evaluate(() => ({
  library: window.__state?.library?.length ?? null,
  rows: document.querySelectorAll('[data-likes-results] .row').length,
  count: document.querySelector('[data-likes-count]')?.textContent,
}));

// Media session: what the system popup would show.
await page.click('[data-goto="likes"]');
await page.waitForTimeout(2000);
const before = await page.locator('[data-likes-results] .row').count();
if (before > 0) {
  await page.locator('[data-likes-results] .row').first().click();
  await page.waitForTimeout(4000);
}
const session = await page.evaluate(() => {
  const ms = navigator.mediaSession;
  const md = ms?.metadata;
  return {
    supported: 'mediaSession' in navigator,
    title: md?.title ?? null,
    artist: md?.artist ?? null,
    album: md?.album ?? null,
    artwork: md?.artwork?.length ?? 0,
    state: ms?.playbackState ?? null,
    handlers: ['play', 'pause', 'nexttrack', 'previoustrack']
      .filter((a) => { try { return Boolean(ms.setActionHandler); } catch { return false; } }).length,
  };
});

console.log(JSON.stringify({ likes, session, errors: [...new Set(errors)].slice(0, 6) }, null, 1));
await browser.close();