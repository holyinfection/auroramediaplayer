// Confirm the title bar itself behaves like a window handle: double-click
// toggles maximise, and the state survives a reload.
import { chromium } from 'playwright';

const browser = await chromium.connectOverCDP('http://127.0.0.1:9333');
const context = browser.contexts()[0];
const page = context.pages()[0] || (await context.waitForEvent('page'));
await page.waitForTimeout(1500);

const state = () =>
  page.evaluate(() => ({
    label: document.querySelector('[data-window="maximize"]')?.getAttribute('aria-label'),
    maximized: document.querySelector('[data-window="maximize"]')?.dataset.maximized,
    outer: [window.outerWidth, window.outerHeight],
    inner: [window.innerWidth, window.innerHeight],
  }));

const report = {};
report.start = await state();

// Double-click the empty part of the title bar.
await page.mouse.dblclick(620, 20);
await page.waitForTimeout(1600);
report.afterDblClick = await state();

await page.mouse.dblclick(620, 20);
await page.waitForTimeout(1600);
report.afterSecondDblClick = await state();

// The glyph must match reality after a reload too.
await page.reload({ waitUntil: 'networkidle' });
await page.waitForTimeout(2400);
report.afterReload = await state();

console.log(JSON.stringify(report, null, 1));
await browser.close();