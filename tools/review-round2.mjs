// Re-shoot the screens that changed since the last review, and prove the two
// flows the user complained about: a saved playlist opens on its own screen,
// and an artist card leads to albums and releases.
import { chromium } from 'playwright';

const BASE = 'http://127.0.0.1:8901';
const OUT = 'shots/review';

const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
const page = await (await browser.newContext({ viewport: { width: 1360, height: 880 } })).newPage();
const errors = [];
page.on('pageerror', (error) => errors.push(String(error.message).slice(0, 180)));
page.on('console', (message) => {
  if (message.type() === 'error') errors.push(`console: ${message.text().slice(0, 160)}`);
});

await page.goto(`${BASE}/?api=${encodeURIComponent(BASE)}`, { waitUntil: 'networkidle' });
await page.waitForTimeout(2400);

const report = {};

// --- search results now sit in a list ---
await page.fill('[data-search-input]', 'Мэйби Бэйби');
await page.press('[data-search-input]', 'Enter');
await page.waitForTimeout(4500);
await page.screenshot({ path: `${OUT}/20-search-list.png` });
report.search = await page.evaluate(() => {
  const host = document.querySelector('[data-search-results]');
  const style = getComputedStyle(host);
  return {
    display: style.display,
    radius: style.borderRadius,
    rows: host.querySelectorAll('.row').length,
    artists: document.querySelectorAll('[data-search-artists] .artist-chip').length,
  };
});

// --- artist page and both tabs ---
await page.locator('[data-search-artists] .artist-chip').first().click();
await page.waitForTimeout(3500);
await page.screenshot({ path: `${OUT}/21-artist-tracks.png` });
report.artistTracks = await page.evaluate(() => ({
  view: document.body.dataset.view,
  name: document.querySelector('.artist-hero__name')?.textContent,
  rows: document.querySelectorAll('[data-artist-tracks] .row').length,
}));

await page.click('[data-artist-tabs] [data-artist-tab="albums"]');
await page.waitForTimeout(1800);
await page.screenshot({ path: `${OUT}/22-artist-albums.png` });
report.artistAlbums = await page.evaluate(() => ({
  cards: document.querySelectorAll('[data-artist-albums] .album-card').length,
}));

await page.click('[data-artist-tabs] [data-artist-tab="releases"]');
await page.waitForTimeout(1800);
report.artistReleases = await page.evaluate(() => ({
  cards: document.querySelectorAll('[data-artist-releases] .album-card').length,
}));

// --- a saved playlist must open on its own screen, not on likes ---
const saved = await page.evaluate(async () => {
  const base = new URLSearchParams(location.search).get('api') || location.origin;
  const likes = await (await fetch(`${base}/api/likes`)).json();
  const tracks = (likes.tracks || likes.likes || []).slice(0, 3);
  const body = JSON.stringify({ playlists: [{ id: 'review-pl', name: 'Вечерний сборник', tracks }] });
  const response = await fetch(`${base}/api/playlists/save`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  });
  return { status: response.status, count: tracks.length };
});
report.playlistSeeded = saved;

await page.reload({ waitUntil: 'networkidle' });
await page.waitForTimeout(2400);
await page.click('[data-goto="playlists"]');
await page.waitForTimeout(1400);
await page.screenshot({ path: `${OUT}/23-playlists.png` });

// Click the playlist by its own row button.
await page.locator('[data-playlists-results] .pl-card__open').first().click();
await page.waitForTimeout(1800);
await page.screenshot({ path: `${OUT}/24-playlist-open.png` });
report.playlistOpen = await page.evaluate(() => ({
  view: document.body.dataset.view,
  title: document.querySelector('[data-playlist-title]')?.textContent,
  count: document.querySelector('[data-playlist-count]')?.textContent,
  rows: document.querySelectorAll('[data-playlist-tracks] .row').length,
  likesHeading: document.querySelector('.view[data-view="likes"] .page-head__title')?.textContent,
}));

// --- equalizer from the transport bar ---
await page.click('.player__right [data-action="toggle-eq"]');
await page.waitForTimeout(700);
await page.screenshot({ path: `${OUT}/25-eq-open.png` });
report.eq = await page.evaluate(() => {
  const drawer = document.querySelector('[data-eq-drawer]');
  const rect = drawer.getBoundingClientRect();
  return {
    open: !drawer.hidden,
    inWindow: rect.top >= 0 && rect.bottom <= window.innerHeight,
    top: Math.round(rect.top),
    bottom: Math.round(rect.bottom),
    winH: window.innerHeight,
    hasTitle: Boolean(drawer.querySelector('.eq-drawer__title')),
    hasToggle: Boolean(drawer.querySelector('[data-eq-toggle]')),
  };
});

console.log(JSON.stringify({ report, errors: [...new Set(errors)] }, null, 1));
await browser.close();