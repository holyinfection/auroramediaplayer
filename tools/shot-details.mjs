// Close-up of the source marks in each status, plus the transport row.
import { chromium } from 'playwright';

const BASE = 'http://127.0.0.1:8901';
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1360, height: 880 }, deviceScaleFactor: 2 });
const page = await ctx.newPage();
await page.goto(`${BASE}/?api=${encodeURIComponent(BASE)}`, { waitUntil: 'networkidle' });
await page.waitForTimeout(2200);

// Force the three states so all colours are visible in one shot.
await page.evaluate(() => {
  document.querySelector('[data-source-row="yandex"]').dataset.state = 'ok';
  document.querySelector('[data-source-row="soundcloud"]').dataset.state = 'direct';
  document.querySelector('[data-source-row="youtube"]').dataset.state = 'off';
});
await page.waitForTimeout(400);

const foot = page.locator('.sidebar__foot');
await foot.screenshot({ path: 'shots/rework/sources-closeup.png' });

// The transport row with the corrected prev/next icons and the repeat button.
const transport = page.locator('.transport');
await transport.screenshot({ path: 'shots/rework/transport-closeup.png' });

// Cycle the repeat modes and capture each label.
const labels = [];
for (let i = 0; i < 4; i += 1) {
  const label = await page.evaluate(() => {
    const b = document.querySelector('[data-action="cycle-repeat"]');
    return { title: b.title, pressed: b.getAttribute('aria-pressed'), cls: b.className };
  });
  labels.push(label);
  await page.click('[data-action="cycle-repeat"]');
  await page.waitForTimeout(250);
}
console.log(JSON.stringify(labels, null, 1));
await browser.close();