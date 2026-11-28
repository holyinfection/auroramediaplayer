import { chromium } from 'playwright';

const BASE = 'http://127.0.0.1:8901';
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1360, height: 880 } });
const page = await ctx.newPage();
await page.goto(`${BASE}/?api=${encodeURIComponent(BASE)}`, { waitUntil: 'networkidle' });
await page.waitForTimeout(2000);

await page.click('[data-goto="likes"]');
await page.waitForTimeout(1600);
const rows = await page.locator('[data-likes-results] .row').count();
if (rows) {
  await page.locator('[data-likes-results] .row').first().click();
  await page.waitForTimeout(5000);
}
await page.click('[data-action="open-now"]');
await page.waitForTimeout(900);

const box = await page.evaluate(() => {
  const pick = (sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height), x: Math.round(r.x), y: Math.round(r.y) };
  };
  const info = document.querySelector('.now__info');
  const cs = info ? getComputedStyle(info) : null;
  return {
    now: pick('.now'),
    art: pick('.now__art'),
    cover: pick('.now .artifact__cover'),
    info: pick('.now__info'),
    infoCS: cs ? { display: cs.display, width: cs.width, maxWidth: cs.maxWidth, gridColumn: cs.gridColumn } : null,
    title: pick('[data-now-title]'),
    album: pick('[data-now-album]'),
    actions: pick('.artifact__actions'),
    view: pick('.view[data-view="now"]'),
    stage: pick('.stage'),
    content: pick('.stage__content'),
    main: pick('.main'),
  };
});
console.log(JSON.stringify(box, null, 1));
await browser.close();
