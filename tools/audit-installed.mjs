// Final audit of the installed Electron app: every view, both skins, the
// full player, word lyrics and SMTC metadata.
import { chromium } from 'playwright';

const OUT = 'shots/installed';
const errors = [];
const problems = [];

const browser = await chromium.connectOverCDP('http://127.0.0.1:9333');
const ctx = browser.contexts()[0];
const page = ctx.pages()[0] || (await ctx.newPage());
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 180)); });
page.on('pageerror', (e) => errors.push(`PAGEERROR ${String(e.message).slice(0, 180)}`));

await page.waitForTimeout(1500);

async function shot(name) {
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${OUT}/${name}.png` });
}

// Measure a real start, not whatever state the previous run left behind.
await page.reload({ waitUntil: 'networkidle' });
await page.waitForTimeout(2400);

const info = await page.evaluate(() => ({
  view: document.body.dataset.view,
  skin: document.body.dataset.skin,
  theme: document.body.dataset.theme,
  accent: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim(),
  railVisible: getComputedStyle(document.querySelector('.sidebar')).display !== 'none',
  sourcesHorizontal: (() => {
    const s = document.querySelector('[data-sources]');
    return s ? getComputedStyle(s).flexDirection : null;
  })(),
  sourceIcons: [...document.querySelectorAll('[data-mask]')].map((n) => n.dataset.mask),
  lyricsPanel: (() => {
    const p = document.querySelector('[data-lyrics-panel]');
    return p ? (p.hidden ? 'hidden' : 'shown') : 'absent';
  })(),
  eqDrawer: (() => {
    const d = document.querySelector('[data-eq-drawer]');
    return d ? (d.hidden ? 'closed' : 'open') : 'absent';
  })(),
}));

if (info.view === 'now') problems.push('app started on the player view instead of a browsable one');
if (!info.railVisible) problems.push('sidebar hidden on start');
if (info.sourcesHorizontal !== 'row') problems.push(`source marks are ${info.sourcesHorizontal}, expected row`);

// A previous run can leave the app on the full player; come back first so the
// rail is there to navigate with.
if (info.view === 'now') {
  await page.click('[data-action="close-now"]').catch(() => {});
  await page.waitForTimeout(800);
}

// Views.
for (const view of ['wave', 'search', 'likes', 'playlists', 'settings']) {
  await page.click(`[data-goto="${view}"]`);
  await shot(`dark-${view}`);
}

// Play a track, then the full player.
await page.click('[data-goto="likes"]');
await page.waitForTimeout(1800);
const rows = await page.locator('[data-likes-results] .row').count();
if (!rows) problems.push('likes list is empty');
if (rows) {
  await page.locator('[data-likes-results] .row').first().click();
  await page.waitForTimeout(6500);

  await page.evaluate(() => window.__audioEl?.play());
  await page.waitForTimeout(3000);
  await shot('dark-playing');

  const media = await page.evaluate(() => ({
    title: navigator.mediaSession.metadata?.title,
    artist: navigator.mediaSession.metadata?.artist,
    state: navigator.mediaSession.playbackState,
    arts: navigator.mediaSession.metadata?.artwork?.length ?? 0,
  }));

  const words = await page.evaluate(() => ({
    words: document.querySelectorAll('.lyric-word').length,
    sung: [...document.querySelectorAll('.lyric-word')].filter((w) => parseFloat(getComputedStyle(w).getPropertyValue('--p')) > 0).length,
    lines: document.querySelectorAll('.lyric-line').length,
    activeLines: document.querySelectorAll('.lyric-line.is-active').length,
  }));

  await page.click('[data-action="open-now"]');
  await page.waitForTimeout(1000);
  await shot('dark-full-player');
  const full = await page.evaluate(() => {
    const box = (selector) => {
      const node = document.querySelector(selector);
      if (!node) return 0;
      return Math.round(node.getBoundingClientRect().width);
    };
    const active = document.querySelector('.lyric-line.is-active');
    const body = document.querySelector('[data-lyrics-body]');
    let centred = null;
    if (active && body) {
      const a = active.getBoundingClientRect();
      const b = body.getBoundingClientRect();
      centred = Math.round(a.y + a.height / 2 - (b.y + b.height / 2));
    }
    return {
      bar: getComputedStyle(document.querySelector('.player')).display,
      rail: getComputedStyle(document.querySelector('.sidebar')).display,
      leftWidth: box('.now__left'),
      lyricsWidth: box('.now__lyrics'),
      transportButtons: document.querySelectorAll('.now__transport .transport button').length,
      centred,
    };
  });
  if (full.bar !== 'none') problems.push('player bar visible in the full player');
  if (full.rail !== 'none') problems.push('sidebar visible in the full player');
  if (full.leftWidth < 300) problems.push(`cover column collapsed to ${full.leftWidth}px`);
  if (full.transportButtons < 4) problems.push(`transport has only ${full.transportButtons} buttons`);
  if (full.centred !== null && Math.abs(full.centred) > 40) {
    problems.push(`active lyric is ${full.centred}px off centre`);
  }

  await page.click('[data-action="close-now"]');
  await page.waitForTimeout(700);

  console.log(JSON.stringify({ info, media, words, full, rows, errors: [...new Set(errors)], problems }, null, 1));
} else {
  console.log(JSON.stringify({ info, errors: [...new Set(errors)], problems }, null, 1));
}

// Glass skin screenshots.
await page.click('[data-goto="settings"]');
await page.waitForTimeout(600);
await page.click('[data-skin-cards] [data-skin="glass"]');
await page.waitForTimeout(1200);
await shot('glass-settings');
await page.click('[data-goto="wave"]');
await shot('glass-wave');
await page.click('[data-goto="settings"]');
await page.waitForTimeout(500);
await page.click('[data-skin-cards] [data-skin="standard"]');
await page.waitForTimeout(800);

await browser.close();
