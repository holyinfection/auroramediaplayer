// Create a playlist through the UI, then look at its card controls.
import { chromium } from 'playwright';

const OUT = 'shots/installed';
const browser = await chromium.connectOverCDP('http://127.0.0.1:9333');
const ctx = browser.contexts()[0];
const page = ctx.pages()[0] || (await ctx.newPage());

await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForTimeout(3000);
await page.click('[data-goto="playlists"]');
await page.waitForTimeout(800);

// Create one.
await page.click('[data-view="playlists"] [data-action="new-playlist"]');
await page.waitForTimeout(600);
const modal = await page.locator('[data-prompt-form]').count();
if (modal) {
  await page.fill('[data-prompt-input]', 'Проверка кнопок');
  await page.click('[data-prompt-form] button[type="submit"]');
  await page.waitForTimeout(900);
}

const cards = await page.evaluate(() => {
  const card = document.querySelector('.pl-card');
  if (!card) return null;
  const r = card.getBoundingClientRect();
  return {
    name: card.querySelector('.pl-card__name')?.textContent,
    buttons: [...card.querySelectorAll('.pl-card__actions .iconbtn')].map((b) => ({
      action: b.dataset.action,
      label: b.getAttribute('aria-label'),
      disabled: b.disabled,
      box: { w: Math.round(b.getBoundingClientRect().width), h: Math.round(b.getBoundingClientRect().height) },
    })),
    box: { w: Math.round(r.width), h: Math.round(r.height) },
    hasWordDelete: [...card.querySelectorAll('button, span')].some((n) => n.textContent.trim() === 'РЈРґР°Р»РёС‚СЊ'),
  };
});

await page.locator('.pl-card').first().screenshot({ path: `${OUT}/playlist-card.png` });
console.log(JSON.stringify(cards, null, 1));
await browser.close();

