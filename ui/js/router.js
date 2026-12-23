// Hash router: every screen is a URL; history buttons walk that history.

import { openArtist } from './artist.js';
import { $, $$ } from './dom.js';
import { lyrics } from './instances.js';
import { loadLikes, paintLikes } from './library.js';
import { leaveNow, renderNow } from './now.js';
import { loadPlaylists, openPlaylist } from './playlists.js';
import { runSearch } from './search.js';
import { paintSettingsControls } from './settings-view.js';
import { api, saveLocal, state } from './state.js';
import { loadWaves } from './streams.js';

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// routing
// ---------------------------------------------------------------------------
// Every screen is a URL, so a reload reopens it and the back button walks the
// history instead of guessing. The address is the only source of truth for
// where we are; state is filled in from it.
//
//   #/search?q=...   #/wave   #/likes   #/playlists
//   #/playlist/<id>  #/artist/<id>       #/artist/<id>/tracks|albums
//   #/settings       #/now
const ROUTES = new Set([
  'search',
  'wave',
  'likes',
  'playlists',
  'playlist',
  'artist',
  'settings',
  'now',
]);

/** Build the hash for a screen, keeping only the params that screen uses. */
function routeHash(view, params = {}) {
  if (view === 'playlist' && params.openPlaylistId) {
    return `#/playlist/${encodeURIComponent(params.openPlaylistId)}`;
  }
  if (view === 'artist') {
    const id = params.artistId;
    if (!id) return '#/search';
    return params.artistMode
      ? `#/artist/${encodeURIComponent(id)}/${params.artistMode}`
      : `#/artist/${encodeURIComponent(id)}`;
  }
  if (view === 'search') {
    const query = String(params.query || '').trim();
    return query ? `#/search?q=${encodeURIComponent(query)}` : '#/search';
  }
  return `#/${view}`;
}

/** Read the hash back into { view, params }. Unknown routes fall back. */
function parseHash(hash = location.hash) {
  const raw = String(hash || '').replace(/^#\/?/, '');
  const [pathPart, queryPart] = raw.split('?');
  const parts = pathPart.split('/').filter(Boolean).map(decodeURIComponent);
  const view = ROUTES.has(parts[0]) ? parts[0] : 'search';
  const params = {};

  if (view === 'search' && queryPart) {
    const search = new URLSearchParams(queryPart);
    params.query = search.get('q') || '';
  }
  if (view === 'playlist' && parts[1]) {
    params.openPlaylistId = parts[1];
  }
  if (view === 'artist') {
    if (parts[1]) params.artistId = parts[1];
    if (parts[2] === 'tracks' || parts[2] === 'albums') params.artistMode = parts[2];
  }
  return { view, params };
}

/**
 * Navigate to a screen.
 *
 * `push` distinguishes a real navigation (a click, which adds a history entry)
 * from a restore (a reload or a back/forward move, which must not add one).
 */
function navigate(view, params = {}, { push = true, replace = false } = {}) {
  const next = {
    view,
    query: params.query !== undefined ? params.query : state.query,
    artistId: params.artistId !== undefined ? params.artistId : state.artistId,
    artistMode: params.artistMode !== undefined ? params.artistMode : state.artistMode,
    openPlaylistId:
      params.openPlaylistId !== undefined ? params.openPlaylistId : state.openPlaylistId,
  };

  // The full player is a layer over the current screen, not a destination of
  // its own: remembering where it was opened lets "close" return there.
  if (view === 'now' && state.view !== 'now') state.previousView = state.view;

  const hash = routeHash(view, next);
  if (location.hash !== hash) {
    // A click pushes a new entry so "back" returns to the previous screen. A
    // restore (reload, back/forward, typing) replaces, so the history does not
    // fill up with entries nobody asked for.
    if (push) {
      history.pushState({ view, ...next, depth: historyDepth + 1 }, '', hash);
      historyDepth += 1;
      historyMaxDepth = Math.max(historyMaxDepth, historyDepth);
      // A new navigation throws away whatever used to be ahead of us.
      historyForwardAvail = false;
    } else {
      history.replaceState({ view, ...next, depth: historyDepth }, '', hash);
    }
  }
  applyRoute(view, next);
  syncHistoryButtons();
}

/** Paint one screen without touching history. */
function applyRoute(view, params) {
  Object.assign(state, {
    view,
    query: params.query !== undefined ? params.query : state.query,
    artistId: params.artistId !== undefined ? params.artistId : state.artistId,
    artistMode: params.artistMode !== undefined ? params.artistMode : state.artistMode,
    openPlaylistId:
      params.openPlaylistId !== undefined ? params.openPlaylistId : state.openPlaylistId,
  });
  gotoScreen(view);
}

/** The original screen switch, without any routing. */
function gotoScreen(view) {
  if (view === 'search' && document.body.dataset.view !== 'search') {
    // Drop any half-typed query left behind when navigating during debounce.
    $('[data-search-input]').value = state.query || '';
  }
  state.view = view;
  document.body.dataset.view = view;
  $$('.view').forEach((node) => {
    node.hidden = node.dataset.view !== view;
  });
  $$('[data-goto]').forEach((node) => {
    if (node.classList.contains('nav__item')) node.classList.toggle('is-active', node.dataset.goto === view);
  });
  // "now" is not a nav item: it opens over the bar and hides it.
  document.body.classList.toggle('is-now', view === 'now');
  // SPEC_03: on leaving the full player the coverviz/edgeviz canvases are
  // refitted for their new boxes and wiped at once, not left to a later tick.
  if (view !== 'now') leaveNow();
  const main = $('.main');
  if (main) main.scrollTop = 0;
  if (view === 'likes' && !state.library.length) loadLikes();
  if (view === 'wave') loadWaves();
  if (view === 'settings') paintSettingsControls();
  if (view === 'now') renderNow();
  persistRoute();
  // Lets an outside observer (the browser session, a debugging run) see which
  // screen is open. Best-effort: a missing endpoint must not break navigation.
  try {
    api?.post?.('/api/ui-state', { view });
  } catch {
    /* no backend */
  }
}

/** Keep the last screen in local storage for the next cold start. */
function persistRoute() {
  try {
    saveLocal();
  } catch {
    /* storage blocked */
  }
}

/**
 * Re-open whatever the URL points at. Called on a reload, on back/forward and
 * once at boot. Each screen needs its own data, so the loader is chosen here
 * rather than in the click handler.
 */
async function restoreRoute() {
  const { view, params } = parseHash();
  applyRoute(view, params);

  if (view === 'artist' && params.artistId) {
    await openArtist(params.artistId, { push: false, mode: params.artistMode || null });
    return;
  }
  if (view === 'playlist' && params.openPlaylistId) {
    if (!state.playlists.length) await loadPlaylists();
    openPlaylist(params.openPlaylistId, { push: false });
    return;
  }
  if (view === 'search' && (params.query || state.query)) {
    const input = $('[data-search-input]');
    if (input) input.value = params.query || '';
    await runSearch(params.query || '', { push: false });
  }
}

/** One place that wires the browser's own navigation to ours. */
function bindRouting() {
  window.addEventListener('popstate', (event) => {
    // The entry we landed on carries its own depth. Landed shallower than the
    // deepest entry we have seen means there is something ahead to go forward
    // to; landed at the deepest means the forward branch is empty.
    const depth = Number(event.state?.depth);
    if (Number.isFinite(depth)) {
      historyDepth = depth;
      historyForwardAvail = depth < historyMaxDepth;
    }
    restoreRoute();
    syncHistoryButtons();
  });
  // A hash typed by hand or a link opened from outside lands here.
  window.addEventListener('hashchange', () => {
    const { view } = parseHash();
    if (view !== state.view) restoreRoute();
  });
  $('[data-action="history-back"]')?.addEventListener('click', () => {
    if (historyDepth > 0) history.back();
  });
  $('[data-action="history-forward"]')?.addEventListener('click', () => {
    if (historyForwardAvail) history.forward();
  });
  // Fill in a history entry for the screen we booted on, so the first "back"
  // leaves the app rather than jumping past the initial state.
  const { view, params } = parseHash();
  history.replaceState({ view, ...params, depth: 0 }, '', routeHash(view, params));
  historyDepth = 0;
  historyMaxDepth = 0;
  syncHistoryButtons();
}

// views
// ---------------------------------------------------------------------------
/**
 * Navigate to a screen and, when it needs a record, load it.
 *
 * Kept as the single entry point used by the interface: it decides the URL and
 * delegates the data loading, so a click and a reload take the same path.
 */
function goto(view, params = {}) {
  navigate(view, params, { push: true });
}

/**
 * The in-app "back" button.
 *
 * It walks the real history when there is something to walk, so pressing it and
 * pressing the browser's back do the same thing. When history has no previous
 * entry (a deep link opened directly), it falls back to `fallback` with a
 * replace, so the history does not grow just from pressing back.
 */
function goBack(fallback = 'search') {
  if (historyDepth > 0) history.back();
  else navigate(fallback, {}, { push: false });
}

// Whether "forward" can still be reached. The History API does not expose this,
// so it is tracked alongside a depth counter stored in each entry: moving to an
// entry with a smaller depth than the deepest one seen means we stepped back,
// which is exactly when "forward" becomes possible again.
let historyForwardAvail = false;
let historyDepth = 0;
let historyMaxDepth = 0;

/** Light up or grey out the two history buttons in the titlebar. */
function syncHistoryButtons() {
  const back = $('[data-action="history-back"]');
  const forward = $('[data-action="history-forward"]');
  if (back) back.disabled = historyDepth <= 0;
  if (forward) forward.disabled = !historyForwardAvail;
}

/** Open the full player, the way clicking the bar does in Yandex Music. */
function openNow() {
  if (state.view === 'now') return;
  state.previousView = state.view;
  // The player is remembered in the URL too, so a reload keeps it open and
  // "back" closes it instead of jumping to an unrelated screen.
  goto('now');
  // The lyrics column only has its real height once the view is visible.
  requestAnimationFrame(() => lyrics.recentre());
}

/** Closing the player is the same step as pressing back. */
function closeNow() {
  if (historyDepth > 0) {
    history.back();
    return;
  }
  const back = state.previousView && state.previousView !== 'now' ? state.previousView : 'search';
  navigate(back, {}, { push: false });
}

// Wires this feature's DOM handlers (called once from app.js bindUi).
export function bindRouterLinks() {
  $$('[data-goto]').forEach((node) => {
    node.addEventListener('click', () => {
      if (node.dataset.goto === 'likes') {
        const heading = $('.view[data-view="likes"] .page-title');
        if (heading) heading.textContent = 'Любимое';
        paintLikes();
      }
      goto(node.dataset.goto);
    });
  });
  // The bar itself opens the full player, like Yandex Music. The overlay
  // button covers the whole footer, so anywhere that is not a control opens it.
  $('.player__open')?.addEventListener('click', () => openNow());
  $('[data-action="close-now"]')?.addEventListener('click', (event) => {
    event.stopPropagation();
    closeNow();
  });
}

export { ROUTES, routeHash, parseHash, navigate, applyRoute, gotoScreen, persistRoute, restoreRoute, bindRouting, goto, goBack, historyForwardAvail, historyDepth, historyMaxDepth, syncHistoryButtons, openNow, closeNow };
