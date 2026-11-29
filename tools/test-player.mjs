// Checks the full player and the mini bar after the redesign.
import { chromium } from 'playwright';

const BASE = 'http://127.0.0.1:5175/?api=' + encodeURIComponent('http://127.0.0.1:8901');
const log = [];
const check = (name, ok, extra = '') => log.push(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1360, height: 880 } });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 200)));

await page.goto(BASE, { waitUntil: 'networkidle' });
await page.waitForTimeout(2500);

// Use Yandex so the track carries artists with ids.
await page.click('[data-search-segs] [data-source="yandex"]');
await page.waitForTimeout(600);
await page.locator('[data-search-input]').first().fill('james taylor');
await page.locator('[data-search-input]').first().press('Enter');
await page.waitForTimeout(6000);

// Pick the multi-artist track if it is on the page, else the first.
const rows = await page.locator('[data-search-results] .row').count();
let picked = 0;
for (let i = 0; i < rows; i += 1) {
  const name = await page.locator('[data-search-results] .row').nth(i).locator('.row__artist').first().textContent().catch(() => '');
  if ((name || '').includes(',')) { picked = i; break; }
}
await page.locator('[data-search-results] .row').nth(picked).click();
await page.waitForTimeout(5000);

// --- mini bar -------------------------------------------------------------
const mini = await page.evaluate(() => {
  const q = (s) => document.querySelector(s);
  const player = q('.player');
  const track = q('.player__track');
  return {
    shuffle: Boolean(q('.player__center [data-action="toggle-shuffle"]')),
    grip: Boolean(q('.player__grip')),
    overAll: Boolean(q('.player__open')),
    sourceIcon: Boolean(q('[data-mini-source] svg')),
    sourceText: (q('[data-mini-source]')?.textContent || '').trim(),
    artistLinks: document.querySelectorAll('[data-mini-artists] .player__artist-link').length,
    transportButtons: document.querySelectorAll('.player__center .transport > *').length,
    openRect: (() => { const r = q('.player__open')?.getBoundingClientRect(); const p = player.getBoundingClientRect(); return r ? { w: Math.round(r.width), h: Math.round(r.height), pw: Math.round(p.width), ph: Math.round(p.height) } : null; })(),
  };
});
check('mini has shuffle', mini.shuffle === true);
check('mini grip removed', mini.grip === false);
check('mini bar covers whole footer', mini.openRect && mini.openRect.w >= mini.openRect.pw - 4 && mini.openRect.h >= mini.openRect.ph - 4, JSON.stringify(mini.openRect));
check('mini source is an icon', mini.sourceIcon === true && mini.sourceText === '', JSON.stringify([mini.sourceIcon, mini.sourceText]));
check('mini artist links exist', mini.artistLinks >= 1, String(mini.artistLinks));
check('mini transport has 5 buttons', mini.transportButtons === 5, String(mini.transportButtons));

// Centering: the play button should sit on the bar's centre line.
const centered = await page.evaluate(() => {
  const player = document.querySelector('.player').getBoundingClientRect();
  const play = document.querySelector('.player__center .playbtn').getBoundingClientRect();
  return Math.round(Math.abs((play.left + play.width / 2) - (player.left + player.width / 2)));
});
check('mini transport is centred', centered <= 2, `${centered}px off`);

// Clicking an empty part of the bar (not a control) opens the player.
const barBox = await page.locator('.player').boundingBox();
await page.mouse.click(barBox.x + 250, barBox.y + 8);
await page.waitForTimeout(4000);
check('clicking empty bar area opens player', (await page.evaluate(() => document.body.dataset.view)) === 'now');
await page.waitForTimeout(4000);

// --- full player ----------------------------------------------------------
const now = await page.evaluate(() => {
  const q = (s) => document.querySelector(s);
  const close = q('.stage__close');
  const meta = q('.now__meta');
  const transport = q('.now__transport');
  const art = q('.now__art');
  const lyrics = q('.now__lyrics');
  const cs = close ? getComputedStyle(close) : null;
  const r = close?.getBoundingClientRect();
  const screen = { w: window.innerWidth, h: window.innerHeight };
  return {
    closeBg: cs?.backgroundColor,
    closeBorder: cs?.borderTopWidth,
    closeStroke: cs ? getComputedStyle(close.querySelector('svg')).strokeWidth : null,
    closeStrokeAttr: cs ? close.querySelector('svg')?.getAttribute('stroke-width') : null,    closeCentre: r ? Math.round(r.left + r.width / 2) : null,
    screenCentre: Math.round(screen.w / 2),
    closeAboveMeta: r && meta ? r.bottom <= meta.getBoundingClientRect().top + 4 : null,
    albumGone: !q('[data-now-album]'),
    sourceIcon: Boolean(q('[data-now-source] svg')),
    artistLinks: document.querySelectorAll('[data-now-artists] .now__artist').length,
    artLeft: art ? Math.round(art.getBoundingClientRect().left) : null,
    metaLeft: meta ? Math.round(meta.getBoundingClientRect().left) : null,
    lyricsWidth: lyrics ? Math.round(lyrics.getBoundingClientRect().width) : null,
    transportCentred: (() => {
      const play = q('.now__transport .playbtn').getBoundingClientRect();
      const box = transport.getBoundingClientRect();
      return Math.round(Math.abs((play.left + play.width / 2) - (box.left + box.width / 2)));
    })(),
    transportGapToMeta: (() => {
      const t = transport.getBoundingClientRect();
      const m = meta.getBoundingClientRect();
      return Math.round(t.top - m.bottom);
    })(),
  };
});
check('close button has no background', now.closeBg === 'rgba(0, 0, 0, 0)' || now.closeBg === 'transparent', String(now.closeBg));
check('close button has no border', now.closeBorder === '0px', String(now.closeBorder));
check('close arrow is bolder', parseFloat(now.closeStroke) >= 2.2, String(now.closeStroke));
check('close sits above metadata', now.closeAboveMeta === true);
check('album name removed', now.albumGone === true);
check('player source is an icon', now.sourceIcon === true);
check('player artist links exist', now.artistLinks >= 1, String(now.artistLinks));
check('player transport centred', now.transportCentred <= 2, `${now.transportCentred}px off`);
check('transport sits under metadata', now.transportGapToMeta >= -2 && now.transportGapToMeta <= 40, `${now.transportGapToMeta}px`);
check('close is horizontally centred on screen', Math.abs(now.closeCentre - now.screenCentre) <= 2, `${now.closeCentre} vs ${now.screenCentre}`);

console.log(log.join('\n'));
console.log('\nerrors:', JSON.stringify([...new Set(errors)], null, 1));
await browser.close();
