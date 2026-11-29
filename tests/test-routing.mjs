// Navigation regression: reload, back/forward and deep links must all land on
// the screen that was open, not on the default one.
import { chromium } from 'playwright';

const BASE = 'http://127.0.0.1:5175/?api=' + encodeURIComponent('http://127.0.0.1:8901');

const log = [];
const check = (name, ok, extra = '') =>
  log.push(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1360, height: 880 } });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 160)));

const view = () => page.evaluate(() => document.body.dataset.view);
const hash = () => page.evaluate(() => location.hash);

await page.goto(BASE, { waitUntil: 'networkidle' });
await page.waitForTimeout(2500);

// --- 1. search, then reload keeps the query and results ----------------------
await page.click('[data-goto="search"]');
await page.locator('[data-search-input]').first().fill('james taylor');
await page.locator('[data-search-input]').first().press('Enter');
await page.waitForTimeout(5000);
const rowsBefore = await page.evaluate(() => document.querySelectorAll('[data-search-results] .row').length);
const hashAfterSearch = await hash();
await page.reload({ waitUntil: 'networkidle' });
await page.waitForTimeout(6000);
const afterReload = await page.evaluate(() => ({
  view: document.body.dataset.view,
  query: document.querySelector('[data-search-input]')?.value,
  rows: document.querySelectorAll('[data-search-results] .row').length,
}));
check('reload keeps search view', afterReload.view === 'search', afterReload.view);
check('reload keeps query', afterReload.query === 'james taylor', JSON.stringify(afterReload.query));
check('reload re-runs search', afterReload.rows > 0 && afterReload.rows === rowsBefore, `${afterReload.rows} vs ${rowsBefore}`);
check('search writes hash', hashAfterSearch.includes('q=james'), hashAfterSearch);

// --- 2. open an artist, reload, artist is still open ------------------------
await page.locator('[data-search-results] .row').first().click();
await page.waitForTimeout(3500);
// Open the artist from the full player, where each credited name is a link.
await page.evaluate(() => {
  const bar = document.querySelector('.player');
  const box = bar.getBoundingClientRect();
  document.querySelector('.player__open')?.click();
  return box;
});
await page.waitForTimeout(4000);
await page.evaluate(() =>
  document.querySelector('[data-now-artists] .now__artist')?.dispatchEvent(new MouseEvent('click', { bubbles: true })),
);
await page.waitForTimeout(8000);
const artistHash = await hash();
const artistName = await page.evaluate(() => document.querySelector('[data-artist-title]')?.textContent);
const artistCards = await page.evaluate(() => document.querySelectorAll('[data-artist-tracks] .tcard').length);
await page.reload({ waitUntil: 'networkidle' });
await page.waitForTimeout(9000);
const artistAfter = await page.evaluate(() => ({
  view: document.body.dataset.view,
  name: document.querySelector('[data-artist-title]')?.textContent,
  cards: document.querySelectorAll('[data-artist-tracks] .tcard').length,
}));
check('artist writes hash', /#\/artist\/\d+/.test(artistHash), artistHash);
check('reload keeps artist view', artistAfter.view === 'artist', artistAfter.view);
check('reload keeps same artist', artistAfter.name === artistName, `${artistAfter.name} vs ${artistName}`);
check('reload re-renders rails', artistAfter.cards > 0 && artistAfter.cards === artistCards, `${artistAfter.cards}`);

// --- 3. open the full discography, reload, still on the list view ----------
await page.click('[data-action="artist-all-tracks"]');
await page.waitForTimeout(6000);
const listHash = await hash();
const listRows = await page.evaluate(() => document.querySelectorAll('[data-artist-tracks] .row').length);
await page.reload({ waitUntil: 'networkidle' });
await page.waitForTimeout(9000);
const listAfter = await page.evaluate(() => ({
  view: document.body.dataset.view,
  mode: document.body.dataset.artistMode,
  rows: document.querySelectorAll('[data-artist-tracks] .row').length,
  // The full list lives inside the popular rail, so that rail must stay shown;
  // the other two go away. Nothing else may remain on screen.
  railsHidden: (() => {
    const shown = [...document.querySelectorAll('.rail[data-rail]')]
      .filter((r) => !r.hidden)
      .map((r) => r.dataset.rail);
    return shown.length === 1 && shown[0] === 'popular';
  })(),
}));
check('list view writes hash', listHash.endsWith('/tracks'), listHash);
check('reload keeps list view', listAfter.mode === 'tracks', String(listAfter.mode));
check('reload re-renders full list', listAfter.rows === listRows && listRows > 20, `${listAfter.rows} vs ${listRows}`);
check('only the list rail stays in list view', listAfter.railsHidden === true);

// --- 4. back/forward walks the recorded screens -----------------------------
await page.goBack({ waitUntil: 'networkidle' }); // back to artist rails
await page.waitForTimeout(8000);
const back1 = await page.evaluate(() => ({
  view: document.body.dataset.view,
  mode: document.body.dataset.artistMode || null,
  hash: location.hash,
}));
check('back returns to artist rails', back1.view === 'artist' && back1.mode === null, JSON.stringify(back1));

await page.goBack({ waitUntil: 'networkidle' }); // back to the player, which is a screen too
await page.waitForTimeout(6000);
const backPlayer = await page.evaluate(() => ({ view: document.body.dataset.view, hash: location.hash }));
check('back returns to the player screen', backPlayer.view === 'now', JSON.stringify(backPlayer));

await page.goBack({ waitUntil: 'networkidle' }); // back to search
await page.waitForTimeout(7000);
const back2 = await page.evaluate(() => ({
  view: document.body.dataset.view,
  query: document.querySelector('[data-search-input]')?.value,
  hash: location.hash,
}));
check('back returns to search', back2.view === 'search', JSON.stringify(back2));
check('back restores the query', back2.query === 'james taylor', JSON.stringify(back2.query));

await page.goForward({ waitUntil: 'networkidle' }); // forward to the player
await page.waitForTimeout(6000);
await page.goForward({ waitUntil: 'networkidle' }); // forward to artist
await page.waitForTimeout(8000);
const fwd = await page.evaluate(() => ({ view: document.body.dataset.view, name: document.querySelector('[data-artist-title]')?.textContent }));
check('forward returns to artist', fwd.view === 'artist' && fwd.name === artistName, JSON.stringify(fwd));

// --- 5. a deep link typed from scratch works -------------------------------
const deep = await context.newPage();
const deepErrors = [];
deep.on('pageerror', (e) => deepErrors.push(String(e.message).slice(0, 160)));
await deep.goto(BASE + '#/artist/2812/albums', { waitUntil: 'networkidle' });
await deep.waitForTimeout(9000);
const deepState = await deep.evaluate(() => ({
  view: document.body.dataset.view,
  mode: document.body.dataset.artistMode,
  cards: document.querySelectorAll('[data-artist-albums] .acard').length,
  name: document.querySelector('[data-artist-title]')?.textContent,
}));
check('deep link opens albums of an artist', deepState.view === 'artist' && deepState.mode === 'albums' && deepState.cards > 10, JSON.stringify(deepState));

// --- 6. playlists screen survives a reload ---------------------------------
await deep.goto(BASE + '#/playlists', { waitUntil: 'networkidle' });
await deep.waitForTimeout(4000);
await deep.reload({ waitUntil: 'networkidle' });
await deep.waitForTimeout(5000);
check('reload keeps playlists', (await deep.evaluate(() => document.body.dataset.view)) === 'playlists');

console.log(log.join('\n'));
console.log('\nerrors:', JSON.stringify([...new Set(errors)], null, 1));
console.log('deep errors:', JSON.stringify([...new Set(deepErrors)], null, 1));
await browser.close();
