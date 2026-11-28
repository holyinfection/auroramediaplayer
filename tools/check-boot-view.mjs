// Sample the view right after load to catch a wrong initial screen.
import { chromium } from 'playwright';

const BASE = 'http://127.0.0.1:8901';
const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1360, height: 880 } })).newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 160)));

await page.goto(`${BASE}/?api=${encodeURIComponent(BASE)}`, { waitUntil: 'domcontentloaded' });

const samples = [];
for (const delay of [0, 150, 400, 1000, 2500]) {
  if (delay) await page.waitForTimeout(delay);
  samples.push(await page.evaluate(() => ({
    view: document.body.dataset.view,
    isNow: document.body.classList.contains('is-now'),
    rail: getComputedStyle(document.querySelector('.sidebar')).display,
  })));
}
console.log(JSON.stringify({ samples, errors }, null, 1));
await browser.close();
