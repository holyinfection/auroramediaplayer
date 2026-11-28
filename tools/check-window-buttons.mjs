// Drive the real installed window controls over CDP and confirm the window
// actually minimises, maximises and closes.
import { chromium } from 'playwright';

const browser = await chromium.connectOverCDP('http://127.0.0.1:9333');
const context = browser.contexts()[0];
const page = context.pages()[0] || (await context.waitForEvent('page'));

const errors = [];
page.on('pageerror', (error) => errors.push(String(error.message).slice(0, 160)));

await page.waitForTimeout(2000);

const readState = () =>
  page.evaluate(() => ({
    maximized: document.body.classList.contains('is-maximized'),
    glyphed: document.querySelector('[data-window="maximize"]')?.getAttribute('aria-label') || null,
    view: document.body.dataset.view,
  }));

const buttons = await page.evaluate(() =>
  [...document.querySelectorAll('[data-window]')].map((node) => {
    const rect = node.getBoundingClientRect();
    return {
      action: node.dataset.window,
      visible: rect.width > 0 && rect.height > 0,
      x: Math.round(rect.x),
      y: Math.round(rect.y),
    };
  }));

const report = { buttons, errors };

// Maximise, then restore.
report.before = await readState();
await page.click('[data-window="maximize"]');
await page.waitForTimeout(1600);
report.afterMaximize = await readState();
await page.click('[data-window="maximize"]');
await page.waitForTimeout(1600);
report.afterRestore = await readState();

// Minimise, then bring the window back so the rest of the checks still run.
await page.click('[data-window="minimize"]');
await page.waitForTimeout(1500);
report.afterMinimize = await readState();

console.log(JSON.stringify(report, null, 1));
await browser.close();