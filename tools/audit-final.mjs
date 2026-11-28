// Final check: every skin x theme x view, no console errors, no layout overflow.
import { chromium } from 'playwright';

const browser = await chromium.connectOverCDP('http://127.0.0.1:9222');
const page = browser.contexts()[0].pages()[0];
const errors = [];
page.on('pageerror', (e) => errors.push(String(e.message)));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 160)); });

await page.setViewportSize({ width: 1360, height: 880 });

const skins = ['standard', 'glass'];
const themes = ['dark', 'light', 'gradient', 'image', 'gif'];
const views = ['now', 'search', 'likes', 'playlists', 'settings'];

const problems = [];
for (const skin of skins) {
  for (const theme of themes) {
    for (const view of views) {
      await page.evaluate(({ s, t, v }) => {
        document.body.dataset.skin = s;
        document.body.dataset.theme = t;
        document.querySelectorAll('[data-goto]').forEach((b) => {
          if (b.dataset.goto === v) b.click();
        });
      }, { s: skin, t: theme, v: view });
      await page.waitForTimeout(420);
      const info = await page.evaluate(() => {
        const visible = document.querySelector('.view:not([hidden])');
        const body = document.body;
        const overflowX = body.scrollWidth > window.innerWidth + 2;
        const overflowY = body.scrollHeight > window.innerHeight + 400;
        return {
          view: visible?.dataset.view || 'none',
          overflowX,
          overflowY,
          bg: getComputedStyle(body).backgroundColor,
        };
      });
      if (info.overflowX || info.overflowY) {
        problems.push({ skin, theme, view, ...info });
      }
    }
  }
}

// restore sane state
await page.evaluate(() => {
  document.body.dataset.skin = 'standard';
  document.body.dataset.theme = 'image';
});

console.log(JSON.stringify({
  combos: skins.length * themes.length * views.length,
  problems,
  errors: [...new Set(errors)].slice(0, 8),
}, null, 1));

await page.screenshot({ path: 'shots/26-final.png' });
await browser.close();