// Aurora renderer. Wires the local service to the DOM.

import { AudioEngine, BANDS, EQ_PRESETS } from './audio.js';
import { $, $$, debounce, escapeHtml, fmtDuration, fmtTime } from './dom.js';
import { EqualizerUI } from './equalizer.js';
import { hydrateIcons, icon, sourceMark, SOURCE_NAME } from './icons.js';
import { LyricsView } from './lyrics.js';
import {
  initApi,
  isLiked,
  loadLocal,
  notify,
  saveLocal,
  sameTrack,
  state,
  subscribe,
  trackKey,
} from './state.js';
import { trackByKey } from './tracks.js';
import {
  bindMediaSession,
  clearMediaSession,
  updateMediaSession,
} from './mediasession.js';
import { closeAllModals, closeModal, openModal, promptText, toast, tracksLabel } from './ui.js';
import { clearDiscordPresence, setDiscordEnabled, syncDiscordPresence } from './presence.js';
import { EdgeVisualizer } from './visualizer.js';

const engine = new AudioEngine();
const visualizer = new EdgeVisualizer($('[data-edgeviz]'), engine);

// The visualizer can follow the accent or use a colour of its own. Only the
// accent option tracks the accent setting; the rest are fixed so the listener
// can keep the bars calm while the accent is loud.
const VIZ_COLORS = {
  warm: '#e0a45e',
  cool: '#7aa3c2',
  mono: '#9aa1ab',
};

function vizColor() {
  const choice = settings?.vizColor || 'accent';
  if (choice === 'custom') return settings?.vizCustom || '#e0a45e';
  if (choice === 'accent') return settings?.accent || '#e0a45e';
  return VIZ_COLORS[choice] || settings?.accent || '#e0a45e';
}

function paintDiscord() {
  const enabled = settings?.discordEnabled !== false;
  $$('[data-discord-toggle]').forEach((node) => node.setAttribute('aria-pressed', String(enabled)));
}

function applyVisualizer() {
  const enabled = settings?.vizEnabled !== false;
  visualizer.setEnabled(enabled);
  visualizer.setColor(vizColor());
  visualizer.setIntensity(settings?.vizIntensity ?? 1);
  visualizer.setMode(settings?.vizMode || 'bars');
  if (enabled && engine.audio && !engine.audio.paused) visualizer.start();
  $$('[data-viz-toggle]').forEach((node) => node.setAttribute('aria-pressed', String(enabled)));
  const stateLabel = $('[data-viz-state]');
  if (stateLabel) stateLabel.textContent = enabled ? 'вкл' : 'выкл';
  $$('[data-viz-color]').forEach((node) => {
    const active = (settings?.vizColor || 'accent') === node.dataset.vizColor;
    node.classList.toggle('is-active', active);
  });
  const custom = $('[data-viz-custom]');
  // The picker owns its colour outright. Falling back to the accent made it
  // move whenever the accent was changed, which read as the preset resetting.
  if (custom) custom.value = settings?.vizCustom || '#e0a45e';
  // One segment control for the three looks, so the mode is visible at a glance.
  $$('[data-viz-mode]').forEach((node) => {
    node.classList.toggle('is-active', node.dataset.vizMode === (settings?.vizMode || 'bars'));
  });
}
engine.bind();
const lyrics = new LyricsView();
const eq = new EqualizerUI(engine, () => {
  queueSettingsSave({ eqGains: eq.gains, eqPreset: eq.currentPreset || 'custom' });
});

const ACCENTS = ['#e0a45e', '#d98a5c', '#c9a227', '#8fb07a', '#7aa3c2', '#b58ac4', '#c98a8a'];

/** Black or white text for a given background, by perceived brightness. */
function readableInk(color) {
  const hex = String(color || '').replace('#', '');
  if (hex.length !== 6 && hex.length !== 3) return '#000000';
  const full = hex.length === 3 ? hex.split('').map((c) => c + c).join('') : hex;
  const r = parseInt(full.slice(0, 2), 16);
  const g = parseInt(full.slice(2, 4), 16);
  const b = parseInt(full.slice(4, 6), 16);
  if ([r, g, b].some((v) => Number.isNaN(v))) return '#000000';
  // Rec. 601 luma is close enough for the two-value choice made here.
  const luma = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luma > 0.62 ? '#1a1409' : '#ffffff';
}

/** The accent at low opacity, as a plain rgba string for the same reason. */
function accentSoft(color, alpha = 0.16) {
  const hex = String(color || '').replace('#', '');
  const full = hex.length === 3 ? hex.split('').map((c) => c + c).join('') : hex;
  if (full.length !== 6) return `rgba(224, 164, 94, ${alpha})`;
  const r = parseInt(full.slice(0, 2), 16);
  const g = parseInt(full.slice(2, 4), 16);
  const b = parseInt(full.slice(4, 6), 16);
  if ([r, g, b].some((v) => Number.isNaN(v))) return `rgba(224, 164, 94, ${alpha})`;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

let api = null;
let settings = null;
let pendingSettings = {};
let deviceTimer = null;
let pendingTrackForPlaylist = null;
let currentQueueSource = 'library';

const saveSettingsDebounced = debounce(() => flushSettings(), 420);

// ---------------------------------------------------------------------------
// settings
// ---------------------------------------------------------------------------
function queueSettingsSave(patch) {
  Object.assign(pendingSettings, patch);
  saveSettingsDebounced();
}

async function flushSettings() {
  if (!api || !Object.keys(pendingSettings).length) return;
  const patch = pendingSettings;
  pendingSettings = {};
  try {
    settings = await api.post('/api/settings/save', patch);
    state.settings = settings;
  } catch (err) {
    toast(`Не удалось сохранить настройки: ${err.message}`, 'error');
  }
}

function applySettings(next) {
  settings = { ...(settings || {}), ...(next || {}) };
  state.settings = settings;
  document.body.dataset.skin = settings.skin || 'standard';
  document.body.dataset.theme = settings.theme || 'dark';

  // The accent has to live on <body>, not <html>: themes such as the wallpaper
  // one declare their own --accent on body, and an inline value on html loses
  // to it for every element inside. The soft tint is derived here for the same
  // reason, since it would otherwise mix against the theme's colour.
  const accentNode = document.body;
  const accent = settings.accent || '#e0a45e';
  accentNode.style.setProperty('--accent', accent);
  // Text sitting on top of the accent has to stay readable for whatever
  // colour the user picks, so the ink is computed from the accent's
  // brightness instead of being a fixed token.
  accentNode.style.setProperty('--accent-ink', readableInk(accent));
  accentNode.style.setProperty('--accent-soft', accentSoft(accent));
  const gradient = settings.gradient || ['#1b1a18', '#3a2f24', '#0f1012'];
  accentNode.style.setProperty('--grad-1', gradient[0]);
  accentNode.style.setProperty('--grad-2', gradient[1]);
  accentNode.style.setProperty('--grad-3', gradient[2]);
  accentNode.style.setProperty('--wallpaper-dim', String(settings.wallpaperDim ?? 0.45));

  applyWallpaper(settings.wallpaper);
  applyVisualizer();
  setDiscordEnabled(settings.discordEnabled !== false);
  paintDiscord();
  paintSettingsControls();
}

// Test seam for the colour audit: applies an accent and a theme in one go
// without writing to the user's stored settings.
window.__setAccentForTest = (accent, theme) => {
  applySettings({ accent, ...(theme ? { theme } : {}) });
};

let wallpaperUrl = '';       // resolved http URL for the current wallpaper
let wallpaperRequest = 0;
function applyWallpaper(path) {
  const layer = $('.wallpaper');
  if (!layer) return;
  layer.querySelectorAll('img, video').forEach((node) => node.remove());
  wallpaperUrl = '';
  // The media only belongs to the wallpaper theme. On dark, light or
  // gradient the layer must stay empty, otherwise the old picture keeps
  // showing through.
  const theme = settings.theme || 'dark';
  if (!path || theme !== 'image') return;

  const isVideo = /\.(mp4|webm)$/i.test(path);
  const token = ++wallpaperRequest;

  const attach = (src) => {
    if (token !== wallpaperRequest) return;   // a newer wallpaper won
    wallpaperUrl = src;
    const layerNow = $('.wallpaper');
    if (!layerNow) return;
    layerNow.querySelectorAll('img, video').forEach((node) => node.remove());
    if (isVideo) {
      const video = document.createElement('video');
      video.className = 'wallpaper__media';
      video.src = src;
      video.autoplay = true;
      video.loop = true;
      video.muted = true;
      video.playsInline = true;
      layerNow.prepend(video);
    } else {
      const img = document.createElement('img');
      img.className = 'wallpaper__media';
      img.src = src;
      img.alt = '';
      layerNow.prepend(img);
    }
  };

  if (/^(https?|data):/i.test(path)) {
    attach(path);
    return;
  }
  // Local file: ask the service for a data URL, since http pages cannot
  // read file:// directly.
  api
    .get('/api/local-file', { path })
    .then((data) => attach(`data:${data.type};base64,${data.data}`))
    .catch((err) => toast(`Фон не загрузился: ${err.message}`, 'error'));
}

/** Covers come from the platforms as https URLs; local paths are not used. */
function toFileUrl(path) {
  if (!path) return '';
  if (/^(https?|data|blob):/i.test(path)) return path;
  if (path === settings?.wallpaper && wallpaperUrl) return wallpaperUrl;
  return '';
}

function paintSettingsControls() {
  const skin = settings.skin || 'standard';
  $$('[data-skin]').forEach((node) => node.classList.toggle('is-active', node.dataset.skin === skin));

  const theme = settings.theme || 'dark';
  $$('[data-theme]').forEach((node) => {
    if (node.dataset.theme) node.classList.toggle('is-active', node.dataset.theme === theme);
  });

  const wallpaperField = $('[data-wallpaper-field]');
  if (wallpaperField) wallpaperField.hidden = theme !== 'image';
  const gradientField = $('[data-gradient-field]');
  if (gradientField) gradientField.hidden = theme !== 'gradient';

  const name = $('[data-wallpaper-name]');
  if (name) name.textContent = settings.wallpaper ? settings.wallpaper.split(/[\\/]/).pop() : 'Загрузить фон';
  const clear = $('[data-action="clear-wallpaper"]');
  if (clear) clear.hidden = !settings.wallpaper;

  const dim = $('[data-wallpaper-dim]');
  if (dim) dim.value = String(Math.round((settings.wallpaperDim ?? 0.45) * 100));
  const dimValue = $('[data-wallpaper-dim-value]');
  if (dimValue) dimValue.textContent = `${Math.round((settings.wallpaperDim ?? 0.45) * 100)}%`;

  const gradient = settings.gradient || ['#1b1a18', '#3a2f24', '#0f1012'];
  $$('[data-gradient-color]').forEach((input) => {
    input.value = gradient[Number(input.dataset.gradientColor)] || '#000000';
  });

  $$('[data-preset]').forEach((node) => node.classList.toggle('is-active', node.dataset.preset === settings.eqPreset));
  paintAccent();

  // There are two bypass switches (sidebar + settings), so paint them all.
  $$('[data-bypass-toggle]').forEach((node) => {
    node.setAttribute('aria-pressed', String(Boolean(settings.zapretEnabled)));
  });
  $$('[data-youtube-toggle]').forEach((node) => {
    node.setAttribute('aria-pressed', String(settings.ytEnabled !== false));
  });
}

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
  if (view === 'search' && params.query) {
    const input = $('[data-search-input]');
    if (input) input.value = params.query;
    await runSearch(params.query, { push: false });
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

function renderSources() {
  // A source mark is a lit or unlit icon: green works, grey offline,
  // amber means SoundCloud is going through the system proxy, not ours.
  const scState = state.bypass?.running ? 'ok' : 'direct';
  const rows = {
    yandex: state.yandex.signed_in ? 'ok' : 'off',
    soundcloud: scState,
    youtube: state.sources.yt ? 'ok' : 'off',
  };
  const titles = {
    ok: 'работает',
    off: 'не подключено',
    direct: 'идёт напрямую, без прокси приложения',
  };
  Object.entries(rows).forEach(([key, kind]) => {
    const node = $(`[data-source-row="${key}"]`);
    if (!node) return;
    node.dataset.state = kind;
    const name = { yandex: 'Яндекс Музыка', soundcloud: 'SoundCloud', youtube: 'YouTube Music' }[key];
    node.title = `${name}: ${titles[kind]}`;
    node.setAttribute('aria-label', `${name}: ${titles[kind]}`);
  });

  // The switches must reflect what is actually running, otherwise the UI
  // keeps showing the previous state after a toggle.
  const running = Boolean(state.bypass?.running);
  $$('[data-bypass-toggle]').forEach((node) => {
    node.setAttribute('aria-pressed', String(running));
  });

  const bypassStatus = $('[data-bypass-status]');
  if (bypassStatus) {
    const s = state.bypass;
    if (!s) bypassStatus.textContent = '—';
    else if (!s.running) bypassStatus.textContent = s.error || 'выключен';
    else {
      const parts = [`порт ${s.port}`];
      if (s.splits > 0) parts.push(`разрезов ${s.splits}`);
      bypassStatus.textContent = parts.join(' · ');
    }
  }
}

// ---------------------------------------------------------------------------
// now playing
// ---------------------------------------------------------------------------
function renderNow() {
  const track = state.current;
  const stage = $('[data-stage]');
  const empty = $('[data-stage-empty]');
  const content = $('[data-stage-content]');
  if (!stage || !empty || !content) return;

  if (!track) {
    stage.dataset.stage = 'empty';
    empty.hidden = false;
    content.hidden = true;
    return;
  }

  stage.dataset.stage = 'playing';
  empty.hidden = true;
  content.hidden = false;

  const cover = track.cover ? toFileUrl(track.cover) : '';
  const img = $('[data-now-cover]');
  const fallback = $('[data-now-cover-fallback]');
  if (img) {
    if (cover) {
      img.src = cover;
      img.hidden = false;
      if (fallback) fallback.hidden = true;
    } else {
      img.removeAttribute('src');
      img.hidden = true;
      if (fallback) fallback.hidden = false;
    }
  }
  $('[data-now-title]').textContent = track.title || 'Без названия';
  paintArtists($('[data-now-artists]'), track);
  // The service is shown as its real logo, not as a word.
  const source = $('[data-now-source]');
  if (source) {
    const html = sourceMark(track.source);
    if (html) {
      source.hidden = false;
      source.innerHTML = html;
    } else {
      source.hidden = true;
    }
  }

  const likeBtn = $('[data-action="like-track"]');
  if (likeBtn) likeBtn.classList.toggle('is-liked', isLiked(track));

  renderMini();
  renderActiveRows();
}

/**
 * Artist names as individual buttons.
 *
 * A track can credit several artists; each name opens its own page, so clicking
 * «A, B» does not always land on A. Names without an id stay plain text.
 */
function paintArtists(host, track, { className = 'now__artist' } = {}) {
  if (!host) return;
  host.innerHTML = '';
  const trackArtists = Array.isArray(track?.artists) ? track.artists.filter((a) => a && a.name) : [];
  const fallback = track?.artist ? String(track.artist) : '';
  const ids = Array.isArray(track?.artist_ids) ? track.artist_ids : [];

  const list = trackArtists.length
    ? trackArtists
    : fallback
      ? fallback.split(',').map((name, index) => ({ id: ids[index] || null, name: name.trim() }))
      : [];

  if (!list.length) {
    host.textContent = '—';
    return;
  }

  list.forEach((artist, index) => {
    if (index) host.appendChild(document.createTextNode(', '));
    if (!artist.id) {
      host.appendChild(document.createTextNode(artist.name));
      return;
    }
    const button = document.createElement('button');
    button.className = className;
    button.type = 'button';
    button.textContent = artist.name;
    button.title = artist.name;
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      openArtist(artist.id);
    });
    host.appendChild(button);
  });
}

function renderMini() {
  const track = state.current;
  $('[data-mini-title]').textContent = track ? track.title || 'Без названия' : 'Ничего не играет';
  paintArtists($('[data-mini-artists]'), track, { className: 'player__artist-link' });

  const cover = track?.cover ? toFileUrl(track.cover) : '';
  const img = $('[data-mini-cover]');
  const placeholder = $('[data-mini-cover-empty]');
  if (img) {
    if (cover) {
      img.src = cover;
      img.hidden = false;
      if (placeholder) placeholder.hidden = true;
    } else {
      img.removeAttribute('src');
      img.hidden = true;
      if (placeholder) placeholder.hidden = false;
    }
  }

  // The service is its real logo right after the title, not a word.
  const chip = $('[data-mini-source]');
  if (chip) {
    const html = track ? sourceMark(track.source) : '';
    if (track && html) {
      chip.hidden = false;
      chip.className = `player__source player__source--${track.source || ''}`;
      chip.innerHTML = html;
    } else {
      chip.hidden = true;
      chip.innerHTML = '';
    }
  }

  const like = $('.player__like');
  if (like) like.classList.toggle('is-liked', isLiked(track));
}

function renderActiveRows() {
  const key = trackKey(state.current);
  $$('[data-track]').forEach((row) => row.classList.toggle('is-active', row.dataset.track === key));
}

function renderTransport() {
  const name = state.buffering ? 'spinner' : state.playing ? 'pause' : 'play';
  $$('[data-play-icon]').forEach((iconNode) => {
    if (iconNode.dataset.icon !== name) {
      iconNode.dataset.icon = name;
      iconNode.innerHTML = icon(name);
    }
  });
  $$('[data-action="toggle"]').forEach((playBtn) => {
    playBtn.classList.toggle('is-loading', state.buffering);
    playBtn.setAttribute('aria-label', state.playing ? 'Пауза' : 'Играть');
  });
}

function updateTimeline(current, duration) {
  const total = duration || state.current?.duration || 0;
  const ratio = total > 0 ? Math.min(1, current / total) : 0;
  const label = fmtTime(current);
  const totalLabel = fmtTime(total);

  $$('[data-time-current]').forEach((node) => { node.textContent = label; });
  $$('[data-time-total]').forEach((node) => { node.textContent = totalLabel; });
  $$('[data-scale-fill]').forEach((fill) => { fill.style.width = `${ratio * 100}%`; });
  $$('[data-scale-head]').forEach((head) => { head.style.left = `${ratio * 100}%`; });
  $$('[data-seek]').forEach((seek) => {
    if (document.activeElement !== seek) seek.value = String(Math.round(ratio * 1000));
  });
  lyrics.sync(current);
}

// ---------------------------------------------------------------------------
// playback
// ---------------------------------------------------------------------------
async function playTrack(track, queue = null, index = -1) {
  if (!track) return;
  if (queue) {
    state.queue = queue.slice();
    state.queueIndex = index >= 0 ? index : queue.findIndex((t) => sameTrack(t, track));
    saveLocal();
  }

  state.current = track;
  state.buffering = true;
  state.lyrics = null;
  renderNow();
  renderTransport();
  lyrics.render(null);

  try {
    const resolved = await api.post('/api/play/resolve', track);
    state.token = resolved.token;
    await engine.load(api.streamUrl(resolved.token));
    await engine.play();
    state.playing = true;
    state.buffering = false;
    renderTransport();
    if (visualizer?.enabled) visualizer.start();
    updateTimeline(0, track.duration || 0);
    loadLyrics(track);
    syncSystemMedia();
    crossfadeArmed = '';
    armCrossfade();
    // A downloaded stream starts playing from a partial file, so its real
    // duration is unknown until the download finishes. Swap the source in
    // place once it does, without interrupting playback.
    if (resolved.kind === 'hls') watchStreamReady(resolved.token);
  } catch (err) {
    state.buffering = false;
    state.playing = false;
    renderTransport();
    toast(`Не удалось воспроизвести: ${err.message}`, 'error');
  }
}

async function watchStreamReady(token) {
  // Poll until the service has the finished file, then reload the source and
  // return to the same position. This is what gives SoundCloud a real
  // duration and working seek without a hiccup in the music.
  const url = api.streamUrl(token);
  const startedAt = Date.now();
  let attempt = 0;
  while (Date.now() - startedAt < 12 * 60 * 1000) {
    if (state.token !== token) return;            // another track won
    attempt += 1;
    const delay = Math.min(15000, 2000 + attempt * 1000);
    await new Promise((r) => setTimeout(r, delay));
    if (state.token !== token) return;
    let info;
    try {
      info = await api.get(`/api/play/ready/${token}`);
    } catch {
      continue;
    }
    if (!info.ready) continue;

    const wasPlaying = state.playing && !engine.audio.paused;
    const at = engine.audio.currentTime;
    // The partial answer is already cached under the plain URL, so ask for a
    // fresh one to make the browser read the finished file.
    engine.audio.src = `${url}?done=${Date.now()}`;
    engine.audio.load();
    const restore = () => {
      try { engine.audio.currentTime = at; } catch { /* not seekable yet */ }
      if (wasPlaying) engine.play().catch(() => {});
    };
    engine.audio.addEventListener('loadedmetadata', restore, { once: true });
    return;
  }
}

async function toggle() {
  // A restored track has no stream loaded yet, so start it properly
  // instead of asking the audio element to play nothing.
  if (!state.current) {
    const first = state.queue.length ? state.queue[Math.max(0, state.queueIndex)] : state.library[0];
    if (first) playTrack(first, state.queue.length ? state.queue : state.library, 0);
    else toast('Сначала выберите трек');
    return;
  }
  if (!state.token) {
    playTrack(state.current, state.queue.length ? state.queue : null, state.queueIndex);
    return;
  }
  if (engine.audio.paused) {
    try {
      await engine.play();
      state.playing = true;
      if (visualizer?.enabled) visualizer.start();
    } catch (err) {
      toast(`Не удалось запустить: ${err.message}`, 'error');
    }
  } else {
    engine.pause();
    state.playing = false;
  }
  renderTransport();
}

function step(delta, { fromEnd = false } = {}) {
  const queue = state.queue.length ? state.queue : state.library;
  if (!queue.length) return;
  let index = queue.findIndex((t) => sameTrack(t, state.current));
  if (index < 0) index = 0;

  // Repeat-one only loops when the track ended by itself; pressing next
  // must still move to the next track.
  if (fromEnd && state.repeat === 'one') {
    engine.seek(0);
    engine.play().catch(() => {});
    return;
  }

  const last = index + delta >= queue.length;
  const first = index + delta < 0;

  // Shuffle: any move inside the queue goes to a random other track, so next
  // never simply walks the list. Edges still stop the same way below.
  if (state.shuffle && !(fromEnd && state.repeat === 'one')) {
    if (fromEnd && state.repeat === 'off') {
      // Still respect "no repeat": a shuffled queue ends after one full pass.
    }
    if (queue.length > 1) {
      let pick = index;
      // A different track each time; retry a few times rather than shuffle
      // the whole array, which would fight the visible order.
      for (let attempt = 0; attempt < 12 && pick === index; attempt += 1) {
        pick = Math.floor(Math.random() * queue.length);
      }
      playTrack(queue[pick], queue, pick);
      return;
    }
  }

  // Without repeat, the queue stops at its edges instead of wrapping — except
  // for a wave station, which is endless and asks for its next batch instead.
  if (fromEnd && state.repeat === 'off' && last) {
    if (currentQueueSource === 'wave' && waveState.mode && !waveState.exhausted) {
      state.buffering = true;
      renderTransport();
      extendWave(10).then((more) => {
        if (!more.length) {
          state.playing = false;
          state.buffering = false;
          renderTransport();
          return;
        }
        // The new tracks continue the same queue, so playback simply moves on.
        const grown = state.queue.concat(more);
        state.queue = grown;
        playTrack(more[0], grown, queue.length);
      });
      return;
    }
    state.playing = false;
    state.buffering = false;
    renderTransport();
    return;
  }
  if (!fromEnd && state.repeat === 'off' && (last || first)) {
    toast(delta > 0 ? 'Это последний трек' : 'Это первый трек');
    return;
  }

  const next = (index + delta + queue.length) % queue.length;
  playTrack(queue[next], queue, next);
}

// ------------------------------------------------------------- crossfade
// When the track is close to its end, queue the next one and let both
// overlap. The next track's stream is resolved a little early so the
// download delay does not eat the fade.
let crossfadeTimer = null;
let crossfadeArmed = '';

function crossfadeSeconds() {
  const value = Number(state.crossfade ?? settings?.crossfade ?? 0);
  return Number.isFinite(value) ? Math.max(0, Math.min(12, value)) : 0;
}

function armCrossfade() {
  clearInterval(crossfadeTimer);
  crossfadeTimer = null;
  const overlap = crossfadeSeconds();
  if (!overlap || state.repeat === 'one') return;

  crossfadeTimer = setInterval(() => {
    const track = state.current;
    if (!track || !state.playing || engine.fading) return;
    const duration = engine.duration;
    if (!Number.isFinite(duration) || duration <= overlap + 1) return;

    const remaining = duration - engine.currentTime;
    if (remaining > overlap) return;
    if (crossfadeArmed === trackKey(track)) return;   // one attempt per track
    crossfadeArmed = trackKey(track);
    startCrossfade();
  }, 400);
}

async function startCrossfade() {
  const queue = state.queue.length ? state.queue : state.library;
  if (queue.length < 2) return;
  const index = queue.findIndex((t) => sameTrack(t, state.current));
  if (index < 0) return;
  const isLast = index + 1 >= queue.length;
  if (isLast && state.repeat === 'off') return;       // nothing to fade into

  const nextTrack = queue[(index + 1) % queue.length];
  const overlap = crossfadeSeconds();
  const at = engine.currentTime;

  let resolved;
  try {
    resolved = await api.post('/api/play/resolve', nextTrack);
  } catch {
    return;                                            // plain "ended" will handle it
  }
  // The user may have moved on while the stream was resolving.
  if (!sameTrack(state.current, queue[index])) return;

  state.queue = queue;
  state.queueIndex = (index + 1) % queue.length;
  state.current = nextTrack;
  state.token = resolved.token;
  state.lyrics = null;
  crossfadeArmed = '';
  renderNow();
  loadLyrics(nextTrack);

  try {
    await engine.crossfadeTo(api.streamUrl(resolved.token), overlap);
  } catch {
    // Falling back keeps the old track audible; the next ended event moves on.
    return;
  }
  state.playing = true;
  state.buffering = false;
  renderTransport();
  updateTimeline(0, nextTrack.duration || 0);
  syncSystemMedia();
  if (resolved.kind === 'hls') watchStreamReady(resolved.token);
  armCrossfade();
  saveLocal();
}

// Repeat cycles: off -> all -> one -> off.
const REPEAT_ORDER = ['off', 'all', 'one'];
const REPEAT_LABEL = {
  off: 'Повтор выключен',
  all: 'Повтор плейлиста',
  one: 'Повтор трека',
};

function cycleRepeat() {
  const index = REPEAT_ORDER.indexOf(state.repeat);
  state.repeat = REPEAT_ORDER[(index + 1) % REPEAT_ORDER.length];
  applyRepeat();
  saveLocal();
  toast(REPEAT_LABEL[state.repeat]);
}

function applyRepeat() {
  const button = $('[data-action="cycle-repeat"]');
  if (!button) return;
  const mode = state.repeat || 'off';
  button.classList.toggle('is-off', mode === 'off');
  button.classList.toggle('is-on', mode === 'all');
  button.classList.toggle('is-one', mode === 'one');
  button.setAttribute('aria-pressed', String(mode !== 'off'));
  button.setAttribute('aria-label', REPEAT_LABEL[mode]);
  button.title = REPEAT_LABEL[mode];
  const glyph = $('[data-repeat-icon]');
  if (glyph) {
    glyph.innerHTML = icon(mode === 'one' ? 'repeatOne' : 'repeat');
    glyph.dataset.iconRendered = '';
  }
}

/** Shuffle is a plain on/off: the order of the queue is not rewritten, only
 *  which track "next" picks. */
function toggleShuffle() {
  state.shuffle = !state.shuffle;
  applyShuffle();
  saveLocal();
  toast(state.shuffle ? 'Перемешивание включено' : 'Перемешивание выключено');
}

function applyShuffle() {
  $$('[data-action="toggle-shuffle"]').forEach((button) => {
    button.classList.toggle('is-on', Boolean(state.shuffle));
    button.classList.toggle('is-off', !state.shuffle);
    button.setAttribute('aria-pressed', String(Boolean(state.shuffle)));
  });
}

/**
 * Whether the words column is shown at all. With no words for the track the
 * column is removed and the rest of the block centres itself in the window.
 */function setLyricsShown(shown) {
  const now = $('.now');
  if (now) now.classList.toggle('now--no-lyrics', !shown);
}

async function loadLyrics(track) {
  if (!track || settings?.lyricsAuto === false) {
    setLyricsShown(false);
    lyrics.render(null);
    return;
  }
  try {
    const data = await api.get('/api/lyrics', {
      title: track.title,
      artist: track.artist,
      duration: Math.round(track.duration || 0),
      album: track.album || '',
    });
    state.lyrics = data;
    // No lyrics found means no lyrics panel: the player shows only art.
    const hasLyrics = Boolean((data.lines && data.lines.length) || data.plain);
    setLyricsShown(hasLyrics);
    lyrics.render(hasLyrics ? data : null);
  } catch (err) {
    setLyricsShown(false);
    lyrics.render(null);
  }
}

// ---------------------------------------------------------------------------
// library / likes
// ---------------------------------------------------------------------------
async function loadLikes() {
  const host = $('[data-likes-results]');
  if (host) host.innerHTML = '<div class="hint">Загружаю…</div>';
  try {
    const data = await api.get('/api/yandex/likes');
    const tracks = data.tracks || [];
    state.library = tracks;
    notify();
    paintLikes();
  } catch (err) {
    // A broken Yandex session must not hide the tracks saved locally.
    try {
      const local = await api.get('/api/likes');
      state.library = local.tracks || [];
      notify();
      paintLikes();
    } catch {
      if (host) host.innerHTML = `<div class="hint">${escapeHtml(err.message)}</div>`;
    }
  }
}

async function paintLikes() {
  const host = $('[data-likes-results]');
  if (!host) return;
  host.innerHTML = '';
  const count = $('[data-likes-count]');
  if (count) count.textContent = state.library.length ? tracksLabel(state.library.length) : '';
  if (!state.library.length) {
    host.innerHTML = '<div class="hint">Пока пусто</div>';
    return;
  }
  const frag = document.createDocumentFragment();
  state.library.forEach((track, index) => {
    const row = document.createElement('button');
    row.className = 'row';
    row.dataset.track = trackKey(track);
    row.dataset.index = String(index);
    row.innerHTML = `
      <div class="row__cover"><img src="${escapeHtml(toFileUrl(track.cover || ''))}" alt="" loading="lazy" /></div>
      <div class="row__meta">
        <span class="row__title">${escapeHtml(track.title || '')}</span>
        <span class="row__artist">${escapeHtml(track.artist || '')}</span>
      </div>
      <span class="mono row__time">${fmtTime(track.duration || 0)}</span>
    `;
    row.classList.toggle('is-active', sameTrack(track, state.current));
    row.addEventListener('click', () => playTrack(track, state.library, index));
    frag.appendChild(row);
  });
  host.appendChild(frag);
}

// ---------------------------------------------------------------------------
// search
// ---------------------------------------------------------------------------
async function runSearch(text, { push = true, replace = false } = {}) {
  const host = $('[data-search-results]');
  const hint = $('[data-search-hint]');
  if (!host) return;
  if (hint) hint.hidden = true;
  state.query = text || '';
  if (state.view !== 'search') navigate('search', { query: state.query }, { push });
  else navigate('search', { query: state.query }, { push, replace });
  if (!text) {
    host.innerHTML = '<div class="hint">Введите запрос — результаты придут из выбранного источника.</div>';
    return;
  }
  host.innerHTML = '<div class="hint">Ищу…</div>';

  const source = state.searchSource;
  try {
    let tracks = [];
    let artists = [];
    if (source === 'yandex') {
      const data = await api.get('/api/yandex/search', { q: text });
      tracks = data.tracks || [];
      artists = data.artists || [];
    } else {
      const data = await api.get('/api/search', { q: text, source });
      tracks = data.tracks || [];
    }
    state.results = tracks;
    paintSearchArtists(artists);
    paintSearchResults(tracks);
  } catch (err) {
    host.innerHTML = `<div class="hint">${escapeHtml(err.message)}</div>`;
  }
}

/** Artist chips above the track results, each a door into their page. */
function paintSearchArtists(artists) {
  const host = $('[data-search-artists]');
  if (!host) return;
  host.innerHTML = '';
  if (!artists.length) {
    host.hidden = true;
    return;
  }
  host.hidden = false;
  artists.forEach((artist) => {
    const card = document.createElement('button');
    card.className = 'artist-chip';
    card.innerHTML = `
      <span class="artist-chip__av"><img src="${escapeHtml(toFileUrl(artist.cover || ''))}" alt="" loading="lazy" /></span>
      <span class="artist-chip__name">${escapeHtml(artist.name)}</span>
    `;
    card.addEventListener('click', () => openArtist(artist.id));
    host.appendChild(card);
  });
}

/** Load and show one artist: popular tracks, new releases and albums. */
async function openArtist(id, { push = true, mode = null } = {}) {
  if (!id) return;
  state.artistId = id;
  state.artistMode = mode;
  // Opening the artist always starts from the rails; a full-list mode, if any,
  // is applied afterwards by openArtistAll.
  resetArtistLayout();
  navigate('artist', { artistId: id, artistMode: mode }, { push });
  const tracksHost = $('[data-artist-tracks]');
  const recentHost = $('[data-artist-recent]');
  const albumsHost = $('[data-artist-albums]');
  const titleNode = $('[data-artist-title]');
  const coverNode = $('[data-artist-cover]');
  if (tracksHost) tracksHost.innerHTML = '<div class="hint">Загружаю…</div>';
  if (recentHost) recentHost.innerHTML = '';
  if (albumsHost) albumsHost.innerHTML = '';
  if (titleNode) titleNode.textContent = '—';
  if (coverNode) coverNode.removeAttribute('src');

  try {
    const data = await api.get(`/api/artist/${encodeURIComponent(id)}`);
    state.artist = data;
    if (titleNode) titleNode.textContent = data.name || '';
    if (coverNode && data.cover) coverNode.src = toFileUrl(data.cover);

    // The endpoint only carries the popular handful; that is exactly what the
    // rail shows, and the "all tracks" screen fetches the full list separately.
    paintTrackRail(tracksHost, data.tracks || [], 'Треков нет');

    // New releases are already sorted newest-first by the service. Only as
    // many as fit the width are drawn: this rail has no "see all" link, so
    // anything past the visible edge would be unreachable.
    paintCardRail(recentHost, data.recent || [], 'Релизов нет', 'release', { fitOnly: true });

    // Albums: real albums first, biggest first, so the rail reads like a
    // discography rather than the API's arbitrary order.
    const albums = (data.albums || [])
      .slice()
      .sort((a, b) => (b.year || 0) - (a.year || 0))
      .sort((a, b) => (b.track_count || 0) - (a.track_count || 0));
    paintCardRail(albumsHost, albums.slice(0, 12), 'Альбомов нет', 'album');
    requestAnimationFrame(() => refreshRailButtons());

    // A full list needs the data above, so it is applied only once it is here.
    if (mode) openArtistAll(mode, { push: false });
  } catch (error) {
    if (tracksHost) tracksHost.innerHTML = `<div class="hint">${escapeHtml(error.message)}</div>`;
  }
}

/**
 * Popular tracks as square cards inside the horizontal rail.
 *
 * A card is the whole track: cover, title, then the artists. Clicking it plays
 * the track in the context of the same list, so "next" stays inside the rail.
 */
function paintTrackRail(host, tracks, emptyText) {
  if (!host) return;
  host.innerHTML = '';
  if (!tracks.length) {
    host.innerHTML = `<div class="hint">${emptyText}</div>`;
    return;
  }
  tracks.forEach((track, index) => {
    const card = document.createElement('button');
    card.className = 'tcard';
    card.dataset.track = trackKey(track);
    card.innerHTML = `
      <span class="tcard__cover"><img src="${escapeHtml(toFileUrl(track.cover || ''))}" alt="" loading="lazy" /></span>
      <span class="tcard__title">${escapeHtml(track.title || 'Без названия')}</span>
      <span class="tcard__artists">${escapeHtml(track.artist || '')}</span>
    `;
    card.classList.toggle('is-active', sameTrack(track, state.current));
    card.addEventListener('click', () => playTrack(track, tracks, index));
    host.appendChild(card);
  });
}

/**
 * Albums and releases share a card shape: cover, title, then a meta line with
 * the artist(s) and the year, plus "Сингл" when the release is one.
 */
function paintCardRail(host, items, emptyText, mode, options = {}) {
  if (!host) return;
  host.innerHTML = '';
  if (!items.length) {
    host.innerHTML = `<div class="hint">${emptyText}</div>`;
    return;
  }

  // "fitOnly" rails show exactly as many cards as the container can hold, so
  // nothing is hidden behind a scroll that has no visible affordance.
  let shown = items;
  if (options.fitOnly) {
    const width = host.parentElement?.clientWidth || 0;
    const card = 168;
    const gap = 16;
    const fit = width ? Math.max(1, Math.floor((width + gap) / (card + gap))) : items.length;
    shown = items.slice(0, fit);
  }

  shown.forEach((item) => {
    const card = document.createElement('button');
    card.className = 'acard';
    const artists = (item.artists || []).join(', ');
    const isSingle = item.kind === 'single';
    const metaBits = [artists, item.year ? String(item.year) : ''].filter(Boolean);
    const badge = mode === 'album' && isSingle ? '<span class="acard__badge">Сингл</span>' : '';
    card.innerHTML = `
      <span class="acard__cover">
        <img src="${escapeHtml(toFileUrl(item.cover || ''))}" alt="" loading="lazy" />
        ${badge}
      </span>
      <span class="acard__title">${escapeHtml(item.title || '')}</span>
      <span class="acard__meta">${escapeHtml(metaBits.join(' · '))}</span>
    `;
    card.addEventListener('click', () => openAlbum(item));
    host.appendChild(card);
  });
}

/** Show or hide the rail arrows depending on whether there is room to scroll. */
function refreshRailButtons() {
  $$('.rail').forEach((rail) => {
    const viewport = $('[data-rail-scroll]', rail) || rail.querySelector('.rail__viewport');
    const prev = rail.querySelector('[data-rail-prev]');
    const next = rail.querySelector('[data-rail-next]');
    if (!viewport) return;
    const scrollable = viewport.scrollWidth - viewport.clientWidth > 4;
    const maxScroll = viewport.scrollWidth - viewport.clientWidth;
    if (prev) {
      // A couple of pixels of slack: smooth scrolling rarely lands exactly on
      // zero, and an arrow that never appears at the very start reads as broken.
      prev.hidden = !scrollable || viewport.scrollLeft <= 4;
    }
    if (next) {
      next.hidden = !scrollable || viewport.scrollLeft >= maxScroll - 4;
    }
  });
}

/** Horizontal rail: wheel, drag with the mouse, and the two arrow buttons. */
function bindRail(rail) {
  const viewport = rail.querySelector('.rail__viewport');
  if (!viewport || viewport.dataset.bound === '1') return;
  viewport.dataset.bound = '1';

  // Arrows and the wheel both move by whole cards, so the rail never rests
  // with a half card clipped at the edge. Dragging below is the exception: it
  // follows the cursor freely.
  const cardStep = () => {
    const card = viewport.querySelector('.tcard, .acard');
    const width = card ? card.getBoundingClientRect().width : 168;
    const gap = 16;
    return Math.round(width + gap);
  };

  rail.querySelector('[data-rail-prev]')?.addEventListener('click', () => {
    viewport.scrollBy({ left: -cardStep() * 2, behavior: 'smooth' });
  });
  rail.querySelector('[data-rail-next]')?.addEventListener('click', () => {
    viewport.scrollBy({ left: cardStep() * 2, behavior: 'smooth' });
  });

  // A mouse wheel over the rail scrolls it sideways, one whole card per notch,
  // which is what people expect from a row of cards.
  let wheelAccum = 0;
  viewport.addEventListener(
    'wheel',
    (event) => {
      if (viewport.scrollWidth <= viewport.clientWidth) return;
      const raw = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
      if (!raw) return;
      event.preventDefault();
      // Trackpads send many small deltas; accumulate so a light flick still
      // lands on a card boundary instead of inching along.
      wheelAccum += raw;
      const step = cardStep();
      if (Math.abs(wheelAccum) < 40) return;
      const cards = Math.max(1, Math.round(Math.abs(wheelAccum) / 100));
      const shift = Math.sign(wheelAccum) * step * cards;
      wheelAccum = 0;
      viewport.scrollBy({ left: shift, behavior: 'smooth' });
    },
    { passive: false },
  );

  // Drag to scroll. The drag only starts once the pointer has actually moved,
  // so a plain click on a card still reaches the card: capturing the pointer
  // on pointerdown used to swallow every click in the rail.
  let dragging = false;
  let pending = false;
  let startX = 0;
  let startScroll = 0;
  const DRAG_THRESHOLD = 5;

  viewport.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    if (event.target.closest('.rail__arrow')) return;
    if (viewport.scrollWidth <= viewport.clientWidth) return;
    pending = true;
    dragging = false;
    startX = event.clientX;
    startScroll = viewport.scrollLeft;
  });

  viewport.addEventListener('pointermove', (event) => {
    if (!pending) return;
    const dx = event.clientX - startX;
    if (!dragging) {
      // Below the threshold this is still a click, not a drag.
      if (Math.abs(dx) < DRAG_THRESHOLD) return;
      dragging = true;
      viewport.classList.add('is-dragging');
      // Capture only now, when it is certain the gesture is a drag.
      try {
        viewport.setPointerCapture(event.pointerId);
      } catch {
        /* pointer may already be gone */
      }
    }
    // Free movement: the rail follows the cursor one pixel per pixel.
    viewport.scrollLeft = startScroll - dx;
  });

  const endDrag = () => {
    pending = false;
    if (!dragging) return;
    dragging = false;
    viewport.classList.remove('is-dragging');
    // Swallow the click that ends the drag so no card opens, but let the next
    // click through untouched.
    viewport.addEventListener(
      'click',
      (event) => {
        event.stopPropagation();
        event.preventDefault();
      },
      { capture: true, once: true },
    );
  };
  viewport.addEventListener('pointerup', endDrag);
  viewport.addEventListener('pointercancel', endDrag);
  viewport.addEventListener('pointerleave', endDrag);

  viewport.addEventListener('scroll', () => refreshRailButtons(), { passive: true });
}

function paintAlbumGrid(host, albums, emptyText) {
  if (!host) return;
  host.innerHTML = '';
  if (!albums.length) {
    host.innerHTML = `<div class="hint">${emptyText}</div>`;
    return;
  }
  albums.forEach((album) => {
    const card = document.createElement('button');
    card.className = 'album-card';
    card.innerHTML = `
      <span class="album-card__cover"><img src="${escapeHtml(toFileUrl(album.cover || ''))}" alt="" loading="lazy" /></span>
      <span class="album-card__title">${escapeHtml(album.title || '')}</span>
      <span class="album-card__meta">${escapeHtml([album.year, album.track_count ? tracksLabel(album.track_count) : ''].filter(Boolean).join(' · '))}</span>
    `;
    card.addEventListener('click', () => openAlbum(album));
    host.appendChild(card);
  });
}

/** Open one album as a track list in the playlist screen shell. */
async function openAlbum(album) {
  const heading = $('[data-playlist-title]');
  const count = $('[data-playlist-count]');
  const host = $('[data-playlist-tracks]');
  if (heading) heading.textContent = album.title || 'Альбом';
  if (count) count.textContent = album.year ? String(album.year) : '';
  if (host) host.innerHTML = '<div class="hint">Загружаю…</div>';
  goto('playlist');
  try {
    const data = await api.get(`/api/album/${encodeURIComponent(album.id)}/tracks`);
    const tracks = data.tracks || [];
    if (heading) heading.textContent = album.title || 'Альбом';
    if (count) count.textContent = tracksLabel(tracks.length);
    if (!host) return;
    host.innerHTML = '';
    if (!tracks.length) {
      host.innerHTML = '<div class="hint">Альбом пуст</div>';
      return;
    }
    const frag = document.createDocumentFragment();
    tracks.forEach((track, index) => frag.appendChild(buildRow(track, index, tracks)));
    host.appendChild(frag);
    hydrateIcons(host);
  } catch (error) {
    if (host) host.innerHTML = `<div class="hint">${escapeHtml(error.message)}</div>`;
  }
}

/** The artist page shows one of its three lists at a time. */
function selectArtistTab(name) {
  $$('[data-artist-tab]').forEach((tab) => tab.classList.toggle('is-active', tab.dataset.artistTab === name));
  const tracks = $('[data-artist-tracks]');
  const albums = $('[data-artist-albums]');
  const releases = $('[data-artist-releases]');
  if (tracks) tracks.hidden = name !== 'tracks';
  if (albums) albums.hidden = name !== 'albums';
  if (releases) releases.hidden = name !== 'releases';
}

/**
 * The "all tracks / all albums" screens the rails link to.
 *
 * Both reuse the artist page: a small flag switches the body into a full list
 * view, and the back button returns to the rails without a fresh request.
 */
function openArtistAll(kind, { push = true } = {}) {
  const all = state.artist;
  if (!all) return;
  state.artistMode = kind;
  navigate('artist', { artistId: state.artistId, artistMode: kind }, { push });
  const tracksHost = $('[data-artist-tracks]');
  const albumsHost = $('[data-artist-albums]');
  const recentRail = $('.rail[data-rail="recent"]');
  const albumsRail = $('.rail[data-rail="albums"]');
  const popularRail = $('.rail[data-rail="popular"]');
  if (!tracksHost) return;

  if (kind === 'tracks') {
    // Full discography: a plain list, most popular first.
    // The list is the container *inside* the popular rail, so that rail must
    // stay visible — only the other two go away.
    if (popularRail) popularRail.hidden = false;
    if (recentRail) recentRail.hidden = true;
    if (albumsRail) albumsRail.hidden = true;
    setRailTitle(popularRail, 'Все треки');
    tracksHost.className = 'results results--list';
    tracksHost.innerHTML = '<div class="hint">Загружаю…</div>';
    api
      .get(`/api/artist/${encodeURIComponent(state.artistId)}/tracks`)
      .then((data) => {
        const tracks = data.tracks || [];
        tracksHost.innerHTML = '';
        if (!tracks.length) {
          tracksHost.innerHTML = '<div class="hint">Треков нет</div>';
          return;
        }
        const frag = document.createDocumentFragment();
        tracks.forEach((track, index) => frag.appendChild(buildRow(track, index, tracks)));
        tracksHost.appendChild(frag);
        hydrateIcons(tracksHost);
      })
      .catch((error) => {
        tracksHost.innerHTML = `<div class="hint">${escapeHtml(error.message)}</div>`;
      });
    document.body.dataset.artistMode = 'tracks';
    return;
  }

  // Albums: everything, as a grid of the same cards. Same rule as above: the
  // grid lives inside the albums rail, so that rail stays shown.
  if (popularRail) popularRail.hidden = true;
  if (recentRail) recentRail.hidden = true;
  if (albumsRail) albumsRail.hidden = false;
  setRailTitle(albumsRail, 'Все альбомы');
  if (albumsHost) {
    albumsHost.className = 'card-grid';
    albumsHost.innerHTML = '';
    paintCardRailInline(albumsHost, all.albums || [], 'Альбомов нет');
  }
  document.body.dataset.artistMode = 'albums';
}

/** Heading text of one rail, remembered so it can be restored afterwards. */
function setRailTitle(rail, text) {
  const title = rail?.querySelector('.rail__title');
  if (!title) return;
  if (title.dataset.original === undefined) title.dataset.original = title.textContent;
  title.textContent = text || title.dataset.original;
}

/** Same card markup as the rail, laid out by the grid instead of a scroller. */
function paintCardRailInline(host, items, emptyText) {
  if (!host) return;
  if (!items.length) {
    host.innerHTML = `<div class="hint">${emptyText}</div>`;
    return;
  }
  items.forEach((item) => {
    const card = document.createElement('button');
    card.className = 'acard';
    const artists = (item.artists || []).join(', ');
    const metaBits = [artists, item.year ? String(item.year) : ''].filter(Boolean);
    const badge = item.kind === 'single' ? '<span class="acard__badge">Сингл</span>' : '';
    card.innerHTML = `
      <span class="acard__cover">
        <img src="${escapeHtml(toFileUrl(item.cover || ''))}" alt="" loading="lazy" />
        ${badge}
      </span>
      <span class="acard__title">${escapeHtml(item.title || '')}</span>
      <span class="acard__meta">${escapeHtml(metaBits.join(' · '))}</span>
    `;
    card.addEventListener('click', () => openAlbum(item));
    host.appendChild(card);
  });
}

/**
 * Put the artist screen back into its default shape: three rails, no full list.
 *
 * Needed both when leaving a list view and when a fresh artist is opened,
 * because otherwise the classes and hidden flags set by openArtistAll survive
 * into an unrelated navigation (a reload, a back move, another artist).
 */
function resetArtistLayout() {
  delete document.body.dataset.artistMode;
  const tracksHost = $('[data-artist-tracks]');
  const albumsHost = $('[data-artist-albums]');
  if (tracksHost) tracksHost.className = 'rail__track';
  if (albumsHost) albumsHost.className = 'rail__track';
  $$('.rail[data-rail]').forEach((rail) => {
    rail.hidden = false;
    setRailTitle(rail, null);
  });
}

/** Undo openArtistAll: bring the rails back and repaint them. */
function closeArtistAll() {
  resetArtistLayout();
  if (state.artist) {
    paintTrackRail($('[data-artist-tracks]'), state.artist.tracks || [], 'Треков нет');
    paintCardRail($('[data-artist-albums]'), (state.artist.albums || []).slice(0, 12), 'Альбомов нет', 'album');
    requestAnimationFrame(() => refreshRailButtons());
  }
}

/** One track row, shared by search, the wave and any other list. */
function buildRow(track, index, tracks) {
  const row = document.createElement('button');
  row.className = 'row';
  row.dataset.track = trackKey(track);
  row.innerHTML = `
      <div class="row__cover"><img src="${escapeHtml(toFileUrl(track.cover || ''))}" alt="" loading="lazy" /></div>
      <div class="row__meta">
        <span class="row__title">${escapeHtml(track.title || '')}</span>
        <span class="row__artist">${escapeHtml(track.artist || '')}</span>
      </div>
      <span class="row__source" title="${escapeHtml(SOURCE_NAME[track.source] || '')}">${sourceMark(track.source)}</span>
      <span class="mono row__time">${track.duration ? fmtTime(track.duration) : '—'}</span>
      <span class="row__add" data-action="add-to-playlist" role="button" aria-label="В плейлист">${icon('plus')}</span>
    `;
  row.classList.toggle('is-active', sameTrack(track, state.current));
  row.addEventListener('click', (event) => {
    if (event.target.closest('[data-action="add-to-playlist"]')) {
      event.stopPropagation();
      openPlaylistPicker(track);
      return;
    }
    playTrack(track, tracks, index);
  });
  return row;
}

function paintSearchResults(tracks) {
  const host = $('[data-search-results]');
  if (!host) return;
  host.innerHTML = '';
  if (!tracks.length) {
    host.innerHTML = '<div class="hint">Ничего не найдено</div>';
    return;
  }
  const frag = document.createDocumentFragment();
  tracks.forEach((track, index) => frag.appendChild(buildRow(track, index, tracks)));
  host.appendChild(frag);
  hydrateIcons(host);
}

// ---------------------------------------------------------------------------
// playlists
// ---------------------------------------------------------------------------
async function loadPlaylists() {
  try {
    const data = await api.get('/api/playlists');
    state.playlists = data.playlists || [];
    paintPlaylists();
  } catch (err) {
    toast(`Плейлисты не загрузились: ${err.message}`, 'error');
  }
}

async function persistPlaylists() {
  try {
    await api.post('/api/playlists/save', { playlists: state.playlists });
  } catch (err) {
    toast(`Не удалось сохранить плейлист: ${err.message}`, 'error');
  }
}

function paintPlaylists() {
  const list = $('[data-playlist-list]');
  if (list) {
    list.innerHTML = '';
    state.playlists.forEach((playlist) => {
      const row = document.createElement('div');
      row.className = 'playlist-row';
      row.innerHTML = `
        <button class="playlist-row__open" data-action="open-playlist">
          <span class="playlist-row__name">${escapeHtml(playlist.name)}</span>
        </button>
        <span class="playlist-row__actions">
          <button class="iconbtn iconbtn--sm" data-action="rename-playlist" aria-label="Переименовать" title="Переименовать">${icon('text')}</button>
          <button class="iconbtn iconbtn--sm iconbtn--danger" data-action="delete-playlist" aria-label="Удалить" title="Удалить">${icon('trash')}</button>
        </span>
      `;
      row.querySelector('[data-action="open-playlist"]').addEventListener('click', () => openPlaylist(playlist.id));
      row.querySelector('[data-action="rename-playlist"]').addEventListener('click', () => renamePlaylist(playlist.id));
      row.querySelector('[data-action="delete-playlist"]').addEventListener('click', () => removePlaylist(playlist.id));
      list.appendChild(row);
    });
  }

  const host = $('[data-playlists-results]');
  if (host) {
    host.innerHTML = '';
    if (!state.playlists.length) {
      host.innerHTML = '<div class="hint">Плейлистов пока нет</div>';
    } else {
      state.playlists.forEach((playlist) => {
        const card = document.createElement('div');
        card.className = 'pl-card';
        const count = (playlist.tracks || []).length;
        const hasTracks = count > 0;
        card.innerHTML = `
          <button class="pl-card__open" data-action="open-playlist">
            <span class="pl-card__name">${escapeHtml(playlist.name)}</span>
            <span class="pl-card__meta">${tracksLabel(count)}</span>
          </button>
          <div class="pl-card__actions">
            <button class="iconbtn iconbtn--sm" data-action="play-playlist" aria-label="Играть" title="Играть"
              ${hasTracks ? '' : 'disabled'}>${icon('play')}</button>
            <button class="iconbtn iconbtn--sm" data-action="rename-playlist" aria-label="Переименовать" title="Переименовать">${icon('text')}</button>
            <button class="iconbtn iconbtn--sm iconbtn--danger" data-action="delete-playlist" aria-label="Удалить" title="Удалить">${icon('trash')}</button>
          </div>
        `;
        card.querySelector('[data-action="open-playlist"]').addEventListener('click', () => openPlaylist(playlist.id));
        card.querySelector('[data-action="play-playlist"]').addEventListener('click', () => playPlaylist(playlist.id));
        card.querySelector('[data-action="rename-playlist"]').addEventListener('click', () => renamePlaylist(playlist.id));
        card.querySelector('[data-action="delete-playlist"]').addEventListener('click', () => removePlaylist(playlist.id));
        host.appendChild(card);
      });
    }
  }
}

/** The wave tab: four stations grown from the liked artists. */
async function loadWaves() {
  const host = $('[data-wave-list]');
  if (!host) return;
  let waves = [];
  try {
    const data = await api.get('/api/wave/list');
    waves = data.waves || [];
  } catch {
    waves = [];
  }
  if (!waves.length) {
    waves = [
      { id: 'main', title: 'Волна', note: 'Смесь знакомого и нового', tone: 'mix' },
      { id: 'discover', title: 'Незнакомое', note: 'Похожие исполнители, которых у вас ещё не было', tone: 'new' },
      { id: 'deep', title: 'Глубже', note: 'Ваши исполнители, но не те треки, что вы слушаете', tone: 'deep' },
      { id: 'familiar', title: 'Знакомое', note: 'Только то, что вы уже любите', tone: 'known' },
    ];
  }
  host.innerHTML = '';
  waves.forEach((wave) => {
    const card = document.createElement('button');
    card.className = 'wave-card';
    card.dataset.wave = wave.id;
    if (wave.tone) card.dataset.tone = wave.tone;
    card.innerHTML = `
      <span class="wave-card__glow" aria-hidden="true"></span>
      <span class="wave-card__mark">${icon('wave')}</span>
      <span class="wave-card__title">${escapeHtml(wave.title)}</span>
      <span class="wave-card__note">${escapeHtml(wave.note || '')}</span>
      <span class="wave-card__go">${icon('chevronRight')}</span>
    `;
    card.addEventListener('click', () => startWave(wave.id));
    host.appendChild(card);
  });
  hydrateIcons(host);
}

/** The station currently playing, so "more" knows what to continue. */
const waveState = { mode: null, played: [], loading: false, exhausted: false };

/** Start a station and show what it picked. */
async function startWave(mode = 'main') {
  const list = $('[data-wave-list]');
  const result = $('[data-wave-result]');
  const station = $('[data-wave-station]');
  $$('.wave-card').forEach((card) => card.classList.toggle('is-active', card.dataset.wave === mode));
  const active = $(`.wave-card[data-wave="${mode}"]`);
  if (active) active.classList.add('is-loading');
  waveState.mode = mode;
  waveState.played = [];
  waveState.exhausted = false;
  try {
    const data = await api.post('/api/wave/start', { mode });
    const tracks = data.tracks || [];
    if (!tracks.length) {
      toast('Ничего не нашлось — попробуйте другую станцию');
      return;
    }
    waveState.played = tracks.map(trackKey);
    const host = $('[data-wave-results]');
    if (host) {
      host.innerHTML = '';
      const frag = document.createDocumentFragment();
      tracks.forEach((track, index) => frag.appendChild(buildRow(track, index, tracks)));
      host.appendChild(frag);
      hydrateIcons(host);
    }
    if (result) result.hidden = false;
    if (station) {
      const genres = (data.genres || []).slice(0, 2).join(', ');
      station.textContent = genres ? `${data.title} · ${genres}` : data.title;
    }
    if (list) list.hidden = false;
    currentQueueSource = 'wave';
    // A station starts playing straight away; that is what it is for.
    playTrack(tracks[0], tracks, 0);
  } catch (error) {
    toast(`Волна не собралась: ${error.message}`, 'error');
  } finally {
    if (active) active.classList.remove('is-loading');
  }
}

/**
 * Ask the station for its next batch and append it to the queue.
 *
 * A station is endless, so this is what runs when the queue nears its end
 * instead of wrapping back to the first track.
 */
async function extendWave(count = 10) {
  if (!waveState.mode || waveState.exhausted || waveState.loading) return [];
  waveState.loading = true;
  const mode = waveState.mode;
  try {
    const data = await api.post('/api/wave/more', {
      mode,
      played: waveState.played.slice(-200),
      count,
    });
    const tracks = (data.tracks || []).filter((track) => track && track.id);
    if (!tracks.length) {
      waveState.exhausted = true;
      return [];
    }
    waveState.played.push(...tracks.map(trackKey));
    // Keep the guard list from growing without bound over a long session.
    if (waveState.played.length > 400) waveState.played = waveState.played.slice(-400);
    const host = $('[data-wave-results]');
    if (host) {
      const frag = document.createDocumentFragment();
      const offset = state.queue.length;
      tracks.forEach((track, index) => frag.appendChild(buildRow(track, offset + index, tracks)));
      host.appendChild(frag);
      hydrateIcons(host);
    }
    return tracks;
  } catch {
    waveState.exhausted = true;
    return [];
  } finally {
    waveState.loading = false;
  }
}
async function playPlaylist(id) {
  const playlist = state.playlists.find((p) => p.id === id);
  if (!playlist?.tracks.length) return;
  currentQueueSource = id;
  state.queue = playlist.tracks.slice();
  state.queueIndex = 0;
  saveLocal();
  await playTrack(state.queue[0], state.queue, 0);
}

async function renamePlaylist(id) {
  const playlist = state.playlists.find((p) => p.id === id);
  if (!playlist) return;
  const name = await promptText({ title: 'Название плейлиста', value: playlist.name });
  if (!name || name === playlist.name) return;
  playlist.name = name;
  await persistPlaylists();
  paintPlaylists();
  if (currentQueueSource === id) {
    const heading = $('.view[data-view="likes"] .page-title');
    if (heading) heading.textContent = name;
  }
}

/** Open one playlist on its own screen. It used to reuse the likes view and
    relabel it, which is why opening a playlist looked like a jump to
    "Любимое" and lit the wrong nav item. */
function openPlaylist(id, { push = true } = {}) {
  const playlist = state.playlists.find((p) => p.id === id);
  if (!playlist) return;
  state.openPlaylistId = id;
  currentQueueSource = id;
  state.queue = playlist.tracks.slice();
  state.queueIndex = 0;
  saveLocal();
  navigate('playlist', { openPlaylistId: id }, { push });

  const heading = $('[data-playlist-title]');
  if (heading) heading.textContent = playlist.name;
  const count = $('[data-playlist-count]');
  if (count) count.textContent = tracksLabel(playlist.tracks.length);

  const host = $('[data-playlist-tracks]');
  if (host) {
    host.innerHTML = '';
    if (!playlist.tracks.length) {
      host.innerHTML = '<div class="hint">Пока пусто. Добавляйте треки кнопкой «В плейлист».</div>';
    } else {
      const frag = document.createDocumentFragment();
      playlist.tracks.forEach((track, index) => {
        const row = buildRow(track, index, playlist.tracks);
        // Here the trailing action removes the track instead of adding it.
        const trailing = row.querySelector('.row__add');
        if (trailing) {
          trailing.dataset.action = 'remove-from-playlist';
          trailing.setAttribute('aria-label', 'Убрать из плейлиста');
          trailing.innerHTML = icon('x');
        }
        row.addEventListener('click', (event) => {
          if (event.target.closest('[data-action="remove-from-playlist"]')) {
            event.stopPropagation();
            removeFromPlaylist(playlist.id, track);
            return;
          }
          playTrack(track, playlist.tracks, index);
        });
        frag.appendChild(row);
      });
      host.appendChild(frag);
      hydrateIcons(host);
    }
  }

  goto('playlist');
}

async function createPlaylist(name) {
  const playlist = { id: crypto.randomUUID(), name, tracks: [] };
  state.playlists.unshift(playlist);
  await persistPlaylists();
  paintPlaylists();
  return playlist;
}

async function removePlaylist(id) {
  state.playlists = state.playlists.filter((p) => p.id !== id);
  await persistPlaylists();
  paintPlaylists();
  toast('Плейлист удалён');
}

async function addToPlaylist(id, track) {
  const playlist = state.playlists.find((p) => p.id === id);
  if (!playlist) return;
  if (playlist.tracks.some((t) => sameTrack(t, track))) {
    toast('Этот трек уже в плейлисте');
    return;
  }
  playlist.tracks.push({ ...track });
  await persistPlaylists();
  paintPlaylists();
  toast(`Добавлено в «${playlist.name}»`, 'ok');
}

async function removeFromPlaylist(id, track) {
  const playlist = state.playlists.find((p) => p.id === id);
  if (!playlist) return;
  playlist.tracks = playlist.tracks.filter((t) => !sameTrack(t, track));
  await persistPlaylists();
  paintPlaylists();
  openPlaylist(id);
}

function openPlaylistPicker(track) {
  pendingTrackForPlaylist = track;
  const host = $('[data-picker-list]');
  if (host) {
    host.innerHTML = '';
    if (!state.playlists.length) {
      host.innerHTML = '<div class="picker__empty">Плейлистов ещё нет — создайте первый.</div>';
    } else {
      state.playlists.forEach((playlist) => {
        const item = document.createElement('button');
        item.className = 'picker__item';
        item.innerHTML = `<span>${escapeHtml(playlist.name)}</span><span class="mono">${(playlist.tracks || []).length}</span>`;
        item.addEventListener('click', async () => {
          await addToPlaylist(playlist.id, pendingTrackForPlaylist);
          closeModal('picker');
        });
        host.appendChild(item);
      });
    }
  }
  openModal('picker');
}

// ---------------------------------------------------------------------------
// yandex device flow
// ---------------------------------------------------------------------------
async function startYandexLogin() {
  try {
    const data = await api.get('/api/yandex/login/start');
    state.deviceCode = data.device_code;
    const flow = $('[data-device-flow]');
    if (flow) flow.hidden = false;
    $('[data-device-code]').textContent = data.user_code || '—';
    $('[data-device-url]').textContent = (data.verification_url || 'ya.ru/device').replace(/^https?:\/\//, '');
    $('[data-device-state]').textContent = 'Ожидаем подтверждения…';
    $('[data-action="yandex-login"]').hidden = true;

    clearInterval(deviceTimer);
    deviceTimer = setInterval(pollYandexLogin, Math.max(3, data.interval || 5) * 1000);
  } catch (err) {
    toast(`Не удалось начать вход: ${err.message}`, 'error');
  }
}

async function pollYandexLogin() {
  if (!state.deviceCode) return;
  try {
    const data = await api.post('/api/yandex/login/poll', { device_code: state.deviceCode });
    if (data.pending) return;
    clearInterval(deviceTimer);
    deviceTimer = null;
    state.deviceCode = null;
    state.yandex = { signed_in: true, login: data.login, display_name: data.display_name, has_plus: data.has_plus };
    $('[data-device-flow]').hidden = true;
    $('[data-action="yandex-login"]').hidden = true;
    $('[data-action="yandex-logout"]').hidden = false;
    paintYandex();
    renderSources();
    toast(`Вошли как ${data.login || 'пользователь'}`, 'ok');
    loadLikes();
  } catch (err) {
    $('[data-device-state]').textContent = `Ошибка: ${err.message}`;
  }
}

function cancelYandexLogin() {
  clearInterval(deviceTimer);
  deviceTimer = null;
  state.deviceCode = null;
  $('[data-device-flow]').hidden = true;
  $('[data-action="yandex-login"]').hidden = false;
}

function paintYandex() {
  const signed = state.yandex.signed_in;
  const label = $('[data-yandex-state]');
  if (label) {
    label.textContent = signed
      ? `${state.yandex.display_name || state.yandex.login || 'аккаунт'}${state.yandex.has_plus ? ' · Плюс' : ''}`
      : 'Не подключено';
  }
  const loginBtn = $('[data-action="yandex-login"]');
  if (loginBtn) loginBtn.hidden = signed;
  const logoutBtn = $('[data-action="yandex-logout"]');
  if (logoutBtn) logoutBtn.hidden = !signed;
}

// ---------------------------------------------------------------------------
// bypass
// ---------------------------------------------------------------------------
async function refreshStatus() {
  try {
    const data = await api.get('/api/source/status');
    state.sources.yt = Boolean(data.ytdlp);
    state.bypass = data.zapret;
    renderSources();
  } catch {
    /* service may still be warming up */
  }
  // The version shown in Storage comes from the desktop shell, but the UI also
  // runs against the service alone (during development, and in a browser), so
  // the service's own version is the fallback. It is the same build.
  const label = $('[data-app-version]');
  if (label && (!label.textContent || label.textContent === '—')) {
    try {
      const health = await api.get('/api/health');
      if (health?.version) label.textContent = health.version;
    } catch {
      /* leave the dash; the shell will fill it in when it has an answer */
    }
  }
}

async function toggleBypass() {
  const enabled = Boolean(state.bypass?.running);
  try {
    const data = enabled ? await api.post('/api/zapret/stop') : await api.post('/api/zapret/start');
    if (!enabled && data && data.ok === false) {
      toast(data.error || 'Не удалось включить обход', 'error');
    } else {
      toast(enabled ? 'Обход выключен' : 'Обход включён', 'ok');
    }
    queueSettingsSave({ zapretEnabled: !enabled });
    await refreshStatus();
  } catch (err) {
    toast(err.message, 'error');
  }
}

// ---------------------------------------------------------------------------
// keyboard
// ---------------------------------------------------------------------------
function bindKeys() {
  document.addEventListener('keydown', (event) => {
    const typing = /^(INPUT|TEXTAREA)$/.test(event.target.tagName);
    if (event.key === 'Escape') {
      closeAllModals();
      return;
    }
    if (typing) return;
    if (event.code === 'Space') {
      event.preventDefault();
      toggle();
    } else if (event.code === 'ArrowRight' && event.shiftKey) {
      step(1);
    } else if (event.code === 'ArrowLeft' && event.shiftKey) {
      step(-1);
    } else if (event.key === 'f' || event.key === 'F') {
      $('[data-search-input]')?.focus();
      goto('search');
    } else if ((event.ctrlKey || event.metaKey) && event.key === 'ArrowRight') {
      engine.seek(engine.currentTime + 5);
    } else if ((event.ctrlKey || event.metaKey) && event.key === 'ArrowLeft') {
      engine.seek(engine.currentTime - 5);
    }
  });
}

// ---------------------------------------------------------------------------
// wiring
// ---------------------------------------------------------------------------
/** The maximize button shows a "restore" glyph while the window is maximized. */
function paintWindowState(maximized) {
  const button = $('[data-window="maximize"]');
  if (!button) return;
  button.dataset.maximized = String(maximized);
  button.setAttribute('aria-label', maximized ? 'Восстановить' : 'Развернуть');
  const svg = button.querySelector('svg');
  if (svg) {
    svg.innerHTML = maximized
      ? '<rect x="2.2" y="4" width="5.6" height="5.6" rx="1.1" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M4.2 4V3.1A1.1 1.1 0 0 1 5.3 2h3.6A1.1 1.1 0 0 1 10 3.1v3.6A1.1 1.1 0 0 1 8.9 7.8H8" fill="none" stroke="currentColor" stroke-width="1.2"/>'
      : '<rect x="2.8" y="2.8" width="6.4" height="6.4" rx="1.2" fill="none" stroke="currentColor" stroke-width="1.2"/>';
  }
}

function bindUi() {
  $$('[data-window]').forEach((node) => {
    node.addEventListener('click', async () => {
      const maximized = await window.auroraHost?.window(node.dataset.window);
      if (node.dataset.window === 'maximize') paintWindowState(Boolean(maximized));
    });
  });
  // Double-clicking the title bar toggles the window too, like Windows does.
  $('.titlebar__drag')?.addEventListener('dblclick', async () => {
    const maximized = await window.auroraHost?.window('maximize');
    paintWindowState(Boolean(maximized));
  });

  $$('[data-goto]').forEach((node) => {
    node.addEventListener('click', () => {
      if (node.dataset.goto === 'likes') {
        const heading = $('.view[data-view="likes"] .page-title');
        if (heading) heading.textContent = 'Любимое';
        currentQueueSource = 'library';
        state.queue = state.library.slice();
        paintLikes();
      }
      goto(node.dataset.goto);
    });
  });

  $('[data-search-form]')?.addEventListener('submit', (event) => {
    event.preventDefault();
    runSearch($('[data-search-input]').value.trim());
  });
  $('[data-search-input]')?.addEventListener('input', debounce((event) => {
    // Typing updates the URL in place; it must not push one entry per pause.
    if (event.target.value.trim().length >= 2) runSearch(event.target.value.trim(), { push: false, replace: true });
  }, 420));

  $$('[data-search-segs] .seg').forEach((node) => {
    node.addEventListener('click', () => {
      $$('[data-search-segs] .seg').forEach((s) => s.classList.toggle('is-active', s === node));
      state.searchSource = node.dataset.source;
      saveLocal();
      const query = $('[data-search-input]').value.trim();
      if (query) runSearch(query);
    });
  });

  // transport — the bar and the full player both carry these buttons, so
  // every instance gets its own listener.
  $$('[data-action="toggle"]').forEach((node) => node.addEventListener('click', toggle));
  $$('[data-action="next"]').forEach((node) => node.addEventListener('click', () => step(1)));
  $$('[data-action="prev"]').forEach((node) => node.addEventListener('click', () => step(-1)));
  $$('[data-action="cycle-repeat"]').forEach((node) => node.addEventListener('click', cycleRepeat));
  $$('[data-action="toggle-shuffle"]').forEach((node) => node.addEventListener('click', toggleShuffle));
  applyRepeat();
  applyShuffle();
  $('[data-action="refresh-likes"]')?.addEventListener('click', loadLikes);

  // The bar itself opens the full player, like Yandex Music. The overlay
  // button covers the whole footer, so anywhere that is not a control opens it.
  $('.player__open')?.addEventListener('click', () => openNow());
  $('[data-action="close-now"]')?.addEventListener('click', (event) => {
    event.stopPropagation();
    closeNow();
  });

  $('[data-action="back-from-playlist"]')?.addEventListener('click', () => goBack('playlists'));
  $('[data-action="play-open-playlist"]')?.addEventListener('click', () => {
    if (state.openPlaylistId) playPlaylist(state.openPlaylistId);
  });

  // Discord presence
  $$('[data-action="toggle-discord"]').forEach((node) => {
    node.addEventListener('click', () => {
      const enabled = settings?.discordEnabled === false;
      applySettings({ discordEnabled: enabled });
      queueSettingsSave({ discordEnabled: enabled });
      setDiscordEnabled(enabled);
      paintDiscord();
      if (enabled) syncSystemMedia();
    });
  });

  // visualizer settings
  $$('[data-action="toggle-viz"]').forEach((node) => {
    node.addEventListener('click', () => {
      const enabled = settings?.vizEnabled === false;
      applySettings({ vizEnabled: enabled });
      queueSettingsSave({ vizEnabled: enabled });
    });
  });
  $$('[data-viz-color]').forEach((node) => {
    node.addEventListener('click', () => {
      applySettings({ vizColor: node.dataset.vizColor });
      queueSettingsSave({ vizColor: node.dataset.vizColor });
    });
  });
  $$('[data-viz-mode]').forEach((node) => {
    node.addEventListener('click', () => {
      applySettings({ vizMode: node.dataset.vizMode });
      queueSettingsSave({ vizMode: node.dataset.vizMode });
      // Restart so a mode switched while paused still paints its idle state.
      if (visualizer.enabled && engine.audio && !engine.audio.paused) visualizer.start();
    });
  });
  $('[data-viz-custom]')?.addEventListener('input', (event) => {
    applySettings({ vizColor: 'custom', vizCustom: event.target.value });
    queueSettingsSave({ vizColor: 'custom', vizCustom: event.target.value });
  });

  // wave
  $('[data-action="wave-refresh"]')?.addEventListener('click', () => {
    startWave(waveState.mode || 'main');
  });

  // settings section rail
  $$('[data-settings-go]').forEach((tab) => {
    tab.addEventListener('click', () => {
      const section = $(`[data-settings-section="${tab.dataset.settingsGo}"]`);
      if (!section) return;
      section.scrollIntoView({ behavior: 'smooth', block: 'start' });
      $$('[data-settings-go]').forEach((node) => node.classList.toggle('is-active', node === tab));
    });
  });

  // Keep the rail honest while scrolling: the highlighted entry is the section
  // the reader is actually looking at, not the last one clicked.
  const settingsScroll = $('.main') || window;
  const settingsSections = $$('[data-settings-section]');
  if (settingsSections.length) {
    let spyLock = 0;
    const spy = () => {
      if (Date.now() < spyLock) return;
      const target = settingsScroll === window ? 90 : 120;
      let current = settingsSections[0];
      for (const section of settingsSections) {
        if (section.getBoundingClientRect().top - target <= 0) current = section;
      }
      $$('[data-settings-go]').forEach((node) => {
        node.classList.toggle('is-active', node.dataset.settingsGo === current.dataset.settingsSection);
      });
    };
    settingsScroll.addEventListener('scroll', spy, { passive: true });
    // A click sets the highlight immediately; the scroll it causes must not
    // fight it while the smooth animation runs.
    $$('[data-settings-go]').forEach((tab) => {
      tab.addEventListener('click', () => { spyLock = Date.now() + 700; });
    });
  }

  // artist page
  // The tabs are gone; the rails replaced them. The handlers stay wired so a
  // stale cached page cannot break, but nothing calls them any more.
  $$('[data-artist-tab]').forEach((tab) => {
    tab.addEventListener('click', () => selectArtistTab(tab.dataset.artistTab));
  });
  $('[data-action="back-from-artist"]')?.addEventListener('click', () => {
    // Inside the full list the back button returns to the rails first, through
    // history, so the browser's back and this button agree.
    if (document.body.dataset.artistMode) {
      closeArtistAll();
      navigate('artist', { artistId: state.artistId, artistMode: null }, { push: false });
      return;
    }
    goBack('search');
  });
  $('[data-action="artist-all-tracks"]')?.addEventListener('click', () => openArtistAll('tracks'));
  $('[data-action="artist-all-albums"]')?.addEventListener('click', () => openArtistAll('albums'));
  $$('.rail').forEach((rail) => bindRail(rail));

  $$('[data-seek]').forEach((seek) => {
    seek.addEventListener('input', (event) => {
      const total = engine.duration || state.current?.duration || 0;
      const ratio = Number(event.target.value) / 1000;
      engine.seek(ratio * total);
      updateTimeline(ratio * total, total);
    });
  });

  // Volume runs on a 0..200 scale so the slider can be moved in half steps:
  // 200 is full volume, 1 is half a percent. The engine still gets 0..1.
  $('[data-volume]')?.addEventListener('input', (event) => {
    const raw = Number(event.target.value);
    const value = clampVolume(raw) / 200;
    engine.setVolume(value);
    paintVolume();
    queueSettingsSave({ volume: value });
  });

  // Popover with the vertical slider: opens on hover of the speaker, stays
  // open while the pointer is inside it.
  const volumeBox = $('.volume');
  const volumePop = $('[data-volume-pop]');
  if (volumeBox && volumePop) {
    // A short grace period rather than hiding at once: the pointer briefly
    // leaves the box while moving from the button to the panel, and an
    // immediate hide makes the slider impossible to reach.
    let hideTimer = 0;
    const show = () => {
      clearTimeout(hideTimer);
      volumePop.hidden = false;
    };
    const hide = () => {
      clearTimeout(hideTimer);
      hideTimer = setTimeout(() => {
        volumePop.hidden = true;
      }, 220);
    };
    volumeBox.addEventListener('pointerenter', show);
    volumeBox.addEventListener('pointerleave', hide);
    // The panel is inside the box, so entering it must cancel a pending hide.
    volumePop.addEventListener('pointerenter', show);
    volumePop.addEventListener('pointerleave', hide);
    // The slider is a control: clicks inside it must not reach the bar.
    volumePop.addEventListener('click', (event) => event.stopPropagation());
    volumePop.addEventListener('wheel', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const input = $('[data-volume]');
      if (!input) return;
      // Steps of 2 on the 0..200 scale, which is one whole point of loudness.
      const step = event.deltaY > 0 ? -2 : 2;
      const next = clampVolume(Number(input.value) + step);
      input.value = String(next);
      const value = next / 200;
      engine.setVolume(value);
      paintVolume();
      queueSettingsSave({ volume: value });
    }, { passive: false });
  }

  $('[data-action="toggle-mute"]')?.addEventListener('click', () => {
    const next = engine.audio.volume > 0 ? 0 : settings?.volume || 0.8;
    engine.setVolume(next);
    const input = $('[data-volume]');
    if (input) input.value = String(Math.round(next * 200));
    paintVolume();
  });

  // like from player + stage
  $$('[data-action="like-track"]').forEach((node) => {
    node.addEventListener('click', () => toggleLike(state.current));
  });
  $$('[data-action="add-to-playlist"]').forEach((node) => {
    node.addEventListener('click', () => {
      if (state.current) openPlaylistPicker(state.current);
    });
  });

    // eq drawer — the button exists in both the bar and the full player, so
  // every instance needs its own listener.
  $$('[data-action="toggle-eq"]').forEach((node) => node.addEventListener('click', toggleEqDrawer));
  $$('[data-action="toggle-eq-enabled"]').forEach((node) =>
    node.addEventListener('click', toggleEqEnabled)
  );
  $$('[data-eq-presets] .seg').forEach((node) => {
    node.addEventListener('click', () => {
      const name = node.dataset.preset;
      eq.setPreset(name);
      paintEqPresets(name);
      // "Ровно" is the flat curve, which is exactly what bypassed audio
      // sounds like, so choosing it turns the equalizer off.
      if (name === 'flat') setEqEnabled(false);
      else if (!settings?.eqEnabled) setEqEnabled(true);
      queueSettingsSave({ eqGains: eq.gains, eqPreset: name });
    });
  });

  // settings: skin
  $$('[data-skin-cards] .card-opt').forEach((node) => {
    node.addEventListener('click', () => {
      applySettings({ skin: node.dataset.skin });
      queueSettingsSave({ skin: node.dataset.skin });
    });
  });

  // settings: theme
  $$('[data-theme-segs] .seg').forEach((node) => {
    node.addEventListener('click', () => {
      const theme = node.dataset.theme;
      applySettings({ theme });
      queueSettingsSave({ theme });
      // Picking the wallpaper theme with nothing loaded opens the file
      // dialog once; there is only one theme for image, GIF and video.
      if (theme === 'image' && !settings.wallpaper) pickWallpaper();
    });
  });

  // settings: gradient colors
  $$('[data-gradient-color]').forEach((input) => {
    input.addEventListener('input', () => {
      const index = Number(input.dataset.gradientColor);
      const gradient = [...(settings.gradient || ['#1b1a18', '#3a2f24', '#0f1012'])];
      gradient[index] = input.value;
      applySettings({ gradient });
      queueSettingsSave({ gradient });
    });
  });

  // settings: wallpaper dim
  $('[data-wallpaper-dim]')?.addEventListener('input', (event) => {
    const value = Number(event.target.value) / 100;
    applySettings({ wallpaperDim: value });
    queueSettingsSave({ wallpaperDim: value });
  });

  // settings: crossfade
  const crossfadeInput = $('[data-crossfade]');
  if (crossfadeInput) {
    crossfadeInput.addEventListener('input', (event) => {
      const value = Number(event.target.value);
      state.crossfade = value;
      const label = $('[data-crossfade-value]');
      if (label) label.textContent = value > 0 ? `${value} с` : 'выкл';
      queueSettingsSave({ crossfade: value });
      armCrossfade();
    });
  }

  $('[data-action="pick-wallpaper"]')?.addEventListener('click', (event) => {
    // The clear button lives inside the dropzone; it must not open the dialog.
    if (event.target.closest('[data-action="clear-wallpaper"]')) return;
    pickWallpaper();
  });
  $('[data-action="clear-wallpaper"]')?.addEventListener('click', (event) => {
    event.stopPropagation();
    applySettings({ wallpaper: '' });
    queueSettingsSave({ wallpaper: '' });
  });

  // eq presets
  $$('[data-eq-presets] .seg').forEach((node) => {
    node.addEventListener('click', () => {
      const name = node.dataset.preset;
      eq.setPreset(name);
      eq.currentPreset = name;
      paintEqPresets(name);
      queueSettingsSave({ eqGains: eq.gains, eqPreset: name });
    });
  });

  // yandex
  $('[data-action="yandex-login"]')?.addEventListener('click', startYandexLogin);
  $('[data-action="cancel-yandex-login"]')?.addEventListener('click', cancelYandexLogin);
  $('[data-action="open-device-url"]')?.addEventListener('click', () => {
    const url = $('[data-device-url]').textContent;
    window.open(url.startsWith('http') ? url : `https://${url}`, '_blank');
  });
  $('[data-action="yandex-logout"]')?.addEventListener('click', async () => {
    await api.post('/api/yandex/logout');
    state.yandex = { signed_in: false };
    state.library = [];
    paintYandex();
    renderSources();
    paintLikes();
    toast('Вы вышли из Яндекс Музыки');
  });

  // bypass
  $$('[data-action="toggle-bypass"]').forEach((node) => node.addEventListener('click', toggleBypass));

  // youtube toggle
  $('[data-action="toggle-youtube"]')?.addEventListener('click', () => {
    const next = settings.ytEnabled === false;
    applySettings({ ytEnabled: next });
    queueSettingsSave({ ytEnabled: next });
  });

  // playlists
  $$('[data-action="new-playlist"]').forEach((node) => {
    node.addEventListener('click', async () => {
      closeModal('picker');
      const name = await promptText({ title: 'Новый плейлист', placeholder: 'Например, «Дорога»' });
      if (!name) return;
      const playlist = await createPlaylist(name);
      if (pendingTrackForPlaylist) {
        await addToPlaylist(playlist.id, pendingTrackForPlaylist);
        pendingTrackForPlaylist = null;
      }
      goto('playlists');
    });
  });

  // modals
  $$('[data-action="close-modal"]').forEach((node) => {
    node.addEventListener('click', () => closeAllModals());
  });
  document.querySelectorAll('.modal').forEach((modal) => {
    modal.addEventListener('click', (event) => {
      if (event.target === modal) modal.hidden = true;
    });
  });

  // audio events
  engine.on('time', (value) => updateTimeline(value, engine.duration));
  engine.on('duration', (value) => {
    updateTimeline(engine.currentTime, value);
  });
  engine.on('state', (value) => {
    state.playing = value === 'playing';
    state.buffering = value === 'buffering';
    renderTransport();
    syncSystemMedia();
  });
  engine.on('time', () => {
    // Keep the system popup's progress in step, without rebuilding metadata.
    if (state.playing) syncSystemMedia();
  });
  engine.on('ended', () => step(1, { fromEnd: true }));
  engine.on('error', () => {
    state.playing = false;
    state.buffering = false;
    renderTransport();
    toast('Поток не открылся — попробуйте другой трек', 'error');
  });

  bindKeys();
  bindSystemMedia();
}

// Windows shows the current track and routes the hardware keys here.
function bindSystemMedia() {
  bindMediaSession({
    play: () => toggle(),
    pause: () => {
      if (state.playing) toggle();
    },
    prev: () => step(-1),
    next: () => step(1),
    seek: (delta) => engine.seek(engine.currentTime + delta),
    seekTo: (time) => engine.seek(time),
  });
}

function syncSystemMedia() {
  if (!state.current) {
    clearMediaSession();
    clearDiscordPresence();
    return;
  }
  updateMediaSession(state.current, {
    playing: state.playing,
    position: engine.currentTime,
    duration: engine.duration || state.current.duration || 0,
  });
  // Discord shows the same thing the system popup does, including the pause.
  // The duration goes along too: it is what turns the elapsed counter into a
  // progress bar on the card.
  syncDiscordPresence(state.current, {
    playing: state.playing,
    position: engine.currentTime,
    duration: engine.duration || state.current.duration || 0,
  });
}

function toggleLike(track) {
  if (!track) {
    toast('Ничего не играет');
    return;
  }
  const key = trackKey(track);
  if (state.library.some((t) => trackKey(t) === key)) {
    state.library = state.library.filter((t) => trackKey(t) !== key);
    toast('Убрано из лайков');
  } else {
    state.library = [track, ...state.library];
    toast('Добавлено в лайки', 'ok');
  }
  notify();
  renderNow();
  if (state.view === 'likes') paintLikes();
  persistLikes();
}

/** Store the liked list on disk so it survives a restart. */
async function persistLikes() {
  try {
    await api.post('/api/likes', { tracks: state.library });
  } catch (err) {
    toast(`Не удалось сохранить лайки: ${err.message}`, 'error');
  }
}

// The bar button only opens the panel; the switch inside it turns the
// equalizer on and off. Keeping them apart is what makes the toggle work.
function toggleEqDrawer() {
  const drawer = $('[data-eq-drawer]');
  if (!drawer) return;
  drawer.hidden = !drawer.hidden;
  $('[data-action="toggle-eq"]')?.classList.toggle('is-active', !drawer.hidden);
}

function toggleEqEnabled() {
  setEqEnabled(!settings?.eqEnabled);
}

/** Turn the equalizer on or off without touching the preset curve. */
function setEqEnabled(enabled) {
  applySettings({ eqEnabled: enabled });
  queueSettingsSave({ eqEnabled: enabled });
  engine.setEnabled(enabled);
  paintEqEnabled();
}

function paintEqEnabled() {
  const enabled = Boolean(settings?.eqEnabled);
  $$('[data-eq-toggle]').forEach((node) => node.setAttribute('aria-pressed', String(enabled)));
  const stateLabel = $('[data-eq-state]');
  if (stateLabel) stateLabel.textContent = enabled ? 'вкл' : 'выкл';
  const drawer = $('[data-eq-drawer]');
  if (drawer) drawer.dataset.enabled = String(enabled);
  $('[data-action="toggle-eq"]')?.classList.toggle('is-enabled', enabled);
}

function buildAccentSwatches() {
  const host = $('[data-accent-row]');
  const custom = $('[data-accent-custom]');
  if (custom) {
    custom.value = settings?.accent || ACCENTS[0];
    const well = $('.accent-custom__well');
    if (well) well.style.background = custom.value;
    custom.addEventListener('input', (event) => {
      const color = event.target.value;
      if (well) well.style.background = color;
      applySettings({ accent: color });
      queueSettingsSave({ accent: color });
    });
  }
  paintAccent();
}

function paintAccent() {
  const active = settings?.accent || ACCENTS[0];
  const custom = $('[data-accent-custom]');
  if (custom && document.activeElement !== custom) custom.value = active;
  const well = $('.accent-custom__well');
  if (well) well.style.background = active;
}

function paintEqPresets(name) {
  $$('[data-preset]').forEach((node) => node.classList.toggle('is-active', node.dataset.preset === name));
}

/** Volume steps: 0..200, so two slider units are one percent of loudness. */
function clampVolume(raw) {
  const value = Math.round(Number(raw) || 0);
  return Math.min(200, Math.max(0, value));
}

function paintVolume() {
  const iconNode = $('[data-volume-icon]');
  if (iconNode) {
    const muted = engine.audio.volume === 0;
    iconNode.dataset.icon = muted ? 'mute' : 'volume';
    iconNode.innerHTML = icon(muted ? 'mute' : 'volume');
  }
  const slider = $('[data-volume]');
  // The drawn slider follows the same value: 200 is full height. There is no
  // number next to it any more, so nothing else needs updating here.
  if (slider) {
    const percent = (clampVolume(slider.value) / 200) * 100;
    const host = $('.volume__pop');
    if (host) host.style.setProperty('--v', `${percent.toFixed(1)}%`);
  }

  const box = $('.volume');
  if (box) box.classList.toggle('is-muted', engine.audio.volume === 0);
}

async function pickWallpaper() {
  const path = await window.auroraHost?.pickWallpaper();
  if (!path) return;
  const theme = /\.(gif)$/i.test(path) ? 'gif' : /\.(mp4|webm)$/i.test(path) ? 'image' : 'image';
  applySettings({ wallpaper: path, theme });
  queueSettingsSave({ wallpaper: path, theme });
}

// ---------------------------------------------------------------------------
// updates
// ---------------------------------------------------------------------------
// Updates are pushed from the main process, so this only paints the state and
// forwards the two user actions. A build without an update feed reports
// "disabled" and keeps the panel quiet rather than showing an error.
//
// An update is also the only moment the player hides itself: the veil in
// index.html takes over the window while the build downloads and installs, so
// the user is never dropped onto a bare NSIS window mid-track. The restart
// happens only after the installer has finished writing files.

/** Elements of the update veil, resolved once. */
function updateVeil() {
  return {
    veil: $('[data-update-veil]'),
    phase: $('[data-update-phase]'),
    title: $('[data-update-title]'),
    sub: $('[data-update-sub]'),
    art: $('[data-update-cover]'),
    fill: $('[data-update-fill]'),
    percent: $('[data-update-percent]'),
    size: $('[data-update-size]'),
  };
}

/** Show or hide the veil, keeping focus and screen readers in mind. */
function setVeil(open) {
  const { veil } = updateVeil();
  if (!veil) return;
  if (veil.hidden === !open) return;
  veil.hidden = !open;
  document.body.classList.toggle('is-updating', open);
  // The player is decorative while the veil is up; drop keyboard reach into it.
  const shell = $('.app') || $('.shell');
  if (shell) shell.inert = open;
  if (open) veil.setAttribute('aria-busy', 'true');
  else veil.removeAttribute('aria-busy');
}

/**
 * Paint the veil for one update state.
 *
 * The wording is written for the four things a person actually cares about:
 * is it downloading, how much is left, is it installing, and do I have to do
 * anything. Percentages only appear when they are real.
 */
function paintVeil(status, { percent, version } = {}) {
  const parts = updateVeil();
  if (!parts.veil) return;
  const state = status?.state || 'idle';

  // The veil only exists for work in progress and for the final confirmation.
  const visible = ['downloading', 'available', 'installing', 'ready', 'done'].includes(state);
  setVeil(visible);
  if (!visible) return;

  parts.veil.dataset.state = state;
  const covered = Math.max(0, Math.min(100, Math.round(percent ?? status?.percent ?? 0)));
  if (parts.art) parts.art.style.setProperty('--update-progress', String(covered));
  if (parts.fill) parts.fill.style.width = `${covered}%`;
  if (parts.percent) parts.percent.textContent = `${covered}%`;
  if (parts.size) parts.size.textContent = version ? `версия ${version}` : '';

  const copy = {
    available: ['Обновление', 'Готовим загрузку', 'Сейчас начнём скачивать новую версию.'],
    downloading: ['Обновление', 'Скачиваем новую версию', 'Плеер продолжит играть, пока идёт загрузка.'],
    installing: ['Установка', 'Устанавливаем обновление', 'Плеер закроется и вернётся сам — ничего нажимать не нужно.'],
    ready: ['Установка', 'Обновление готово', 'Перезапускаем плеер, чтобы применить новую версию.'],
    done: ['Готово', 'Обновление установлено', 'Всё на месте. Можно слушать дальше.'],
  }[state];
  if (copy) {
    if (parts.phase) parts.phase.textContent = copy[0];
    if (parts.title) parts.title.textContent = copy[1];
    if (parts.sub) parts.sub.textContent = copy[2];
  }

  // The mark changes with the phase: an arrow while work is happening, a tick
  // once there is nothing left to do.
  const mark = parts.veil.querySelector('.updateveil__mark');
  if (mark) {
    const wanted = state === 'done' ? 'check' : 'download';
    if (mark.dataset.mark !== wanted) {
      mark.dataset.mark = wanted;
      mark.innerHTML = icon(wanted);
    }
  }

  // While the installer runs there is no real percentage; showing one would be
  // an invention, so the bar switches to an indeterminate slide.
  if (parts.percent) parts.percent.hidden = state === 'installing';
  if (parts.size) parts.size.hidden = !version;
}

/**
 * Ask the main process to install, then keep the veil up until the window goes
 * away. The installer replaces the app's own files, so the process is expected
 * to exit; if it does not, the veil is released after a while rather than
 * trapping the user in front of a frozen progress bar.
 */
async function installUpdate() {
  const label = $('[data-update-state]');
  const note = $('[data-update-note]');
  const installBtn = $('[data-action="install-update"]');
  if (installBtn) installBtn.disabled = true;
  paintVeil({ state: 'installing', percent: 100 });
  if (label) label.textContent = 'Устанавливаем обновление';
  if (note) note.textContent = 'Плеер перезапустится сам.';

  let ok = false;
  try {
    const reply = await window.auroraHost?.update?.('install');
    ok = Boolean(reply?.ok);
  } catch {
    ok = false;
  }
  if (!ok) {
    // The install call failed, so hand the window back instead of leaving it
    // covered by a veil that will never finish.
    if (label) label.textContent = 'Не удалось установить обновление';
    if (note) note.textContent = 'Попробуйте перезапустить плеер вручную.';
    if (installBtn) installBtn.disabled = false;
    paintVeil({ state: 'idle' });
    toast('Не удалось запустить установку', 'error');
  }
}

function bindUpdates() {
  const label = $('[data-update-state]');
  const note = $('[data-update-note]');
  const bar = $('[data-update-bar]');
  const checkBtn = $('[data-action="check-updates"]');
  const installBtn = $('[data-action="install-update"]');
  if (!label) return;

  const paint = (status) => {
    if (!status) return;
    const map = {
      idle: ['Проверяем обновления', 'Новые версии устанавливаются сами.'],
      checking: ['Проверяем обновления…', 'Это занимает пару секунд.'],
      current: ['Версия актуальна', 'Обновлений нет.'],
      available: ['Найдено обновление', `Версия ${status.version || ''} скачивается.`.trim()],
      downloading: ['Скачиваем обновление', `${status.percent || 0}%`],
      ready: ['Обновление готово', `Версия ${status.version || ''} установится после перезапуска.`.trim()],
      error: ['Не удалось проверить обновления', status.message || 'Проверьте интернет.'],
      unavailable: ['Обновления недоступны', status.message || ''],
      disabled: ['Обновления недоступны в этой сборке', 'Обновляется только установленная версия.'],
    };
    const [title, subtitle] = map[status.state] || ['Обновления', ''];
    label.textContent = title;
    if (note) note.textContent = subtitle;

    const downloading = status.state === 'downloading';
    if (bar) {
      bar.hidden = !downloading;
      const span = bar.firstElementChild;
      if (span) span.style.width = `${status.percent || 0}%`;
    }
    if (installBtn) installBtn.hidden = status.state !== 'ready';
    if (checkBtn) checkBtn.disabled = status.state === 'checking' || status.state === 'downloading';
    paintVeil(status);
  };

  window.auroraHost?.update?.('get').then((reply) => paint(reply?.status)).catch(() => {});

  // An update that has finished downloading installs itself.
  //
  // The brief asked for exactly this: no dialog asking whether to restart, no
  // second window. The download ends, the veil switches to "installing", the
  // installer replaces the files and brings the app back. A short pause lets
  // the card be read before the window closes.
  const veilState = () => $('[data-update-veil]')?.dataset.state;
  let autoInstalling = false;
  const autoInstall = (status) => {
    if (autoInstalling || status?.state !== 'ready') return;
    // Only take over when a download was watched in this session; a version
    // found while the app was starting still waits for a click, because
    // quitting on launch would look like a crash.
    if (!document.body.classList.contains('is-updating')) return;
    autoInstalling = true;
    setTimeout(() => {
      if (veilState() !== 'ready') return;
      installUpdate();
    }, 2600);
  };

  window.auroraHost?.onUpdateStatus?.((status) => {
    paint(status);
    autoInstall(status);
  });

  // First launch after an install: say so, then get out of the way. This is
  // the answer to "did it actually update?" that a progress bar leaves open.
  window.auroraHost
    ?.update?.('installed')
    .then((reply) => {
      if (!reply?.to) return;
      const parts = updateVeil();
      if (!parts.veil) return;
      setVeil(true);
      parts.veil.dataset.state = 'done';
      if (parts.phase) parts.phase.textContent = 'Готово';
      if (parts.title) parts.title.textContent = 'Обновление установлено';
      if (parts.sub) {
        parts.sub.textContent = reply.from
          ? `Aurora ${reply.from} обновилась до ${reply.to}. Можно слушать дальше.`
          : `Версия ${reply.to}. Можно слушать дальше.`;
      }
      if (parts.fill) parts.fill.style.width = '100%';
      if (parts.percent) parts.percent.textContent = '';
      if (parts.size) parts.size.textContent = `версия ${reply.to}`;
      // Nothing to click here: the veil fades on its own.
      setTimeout(() => setVeil(false), 4200);
    })
    .catch(() => {});

  checkBtn?.addEventListener('click', () => {
    label.textContent = 'Проверяем обновления…';
    window.auroraHost?.update?.('check').then((reply) => paint(reply?.status)).catch(() => {});
  });
  installBtn?.addEventListener('click', () => installUpdate());
  $('[data-action="update-later"]')?.addEventListener('click', () => setVeil(false));
}

// ---------------------------------------------------------------------------
// boot
// ---------------------------------------------------------------------------
async function boot() {
  hydrateIcons();
  loadLocal();

  const base =
    window.auroraEnv?.api ||
    new URLSearchParams(location.search).get('api') ||
    `${location.protocol}//${location.host}`;
  api = initApi(base);

  try {
    settings = await api.get('/api/settings');
    state.settings = settings;
  } catch (err) {
    toast('Локальный сервис не отвечает', 'error');
    return;
  }

  applySettings(settings);
  eq.currentPreset = settings.eqPreset || 'flat';
  eq.mount($('[data-equalizer]'));
  eq.mount($('[data-equalizer-mini]'));
  buildAccentSwatches();
  eq.setGains(settings.eqGains || EQ_PRESETS.flat);
  paintEqPresets(settings.eqPreset || 'flat');
  engine.setVolume(settings.volume ?? 0.8);
  const volumeInput = $('[data-volume]');
  if (volumeInput) volumeInput.value = String(Math.round((settings.volume ?? 0.8) * 200));
  engine.setEnabled(Boolean(settings.eqEnabled));
  paintEqEnabled();
  paintVolume();

  // crossfade
  state.crossfade = Number(settings.crossfade ?? 0) || 0;
  const crossfadeInput = $('[data-crossfade]');
  if (crossfadeInput) crossfadeInput.value = String(state.crossfade);
  const crossfadeLabel = $('[data-crossfade-value]');
  if (crossfadeLabel) crossfadeLabel.textContent = state.crossfade > 0 ? `${state.crossfade} с` : 'выкл';

  // yandex status
  try {
    const status = await api.get('/api/yandex/status');
    state.yandex = status;
    paintYandex();
  } catch {
    /* not signed in / service unavailable */
  }

  // Likes live on disk, so they are there on every start, signed in or not.
  await loadLikes();

  await refreshStatus();
  await loadPlaylists();

  const info = await window.auroraHost?.info?.();
  const versionLabel = $('[data-app-version]');
  if (versionLabel && info?.version) versionLabel.textContent = info.version;
  const dataPath = $('[data-data-path]');
  if (dataPath) dataPath.textContent = '%APPDATA%\\Aurora';
  bindUpdates();

  bindUi();
  // The window can already be maximised from the previous session, so the
  // glyph has to be read from the real window rather than assumed.
  window.auroraHost?.window?.('state')?.then?.((maximized) => paintWindowState(Boolean(maximized))).catch?.(() => {});
  renderNow();
  renderTransport();
  paintLikes();

  // Where to start: the URL wins, because it is what a reload and a back/forward
  // move work from. With no URL yet, the last screen from the previous session
  // is used, so closing the app on an artist page reopens that artist.
  bindRouting();
  const hasHash = location.hash && location.hash !== '#/' && location.hash !== '#';
  if (!hasHash) {
    const view = state.view && ROUTES.has(state.view) ? state.view : 'search';
    const hash = routeHash(view, state);
    history.replaceState({ view }, '', hash);
  }
  await restoreRoute();

  const searchSource = $('[data-search-segs] .seg.is-active');
  if (searchSource) searchSource.classList.toggle('is-active', searchSource.dataset.source === state.searchSource);

  // The equalizer panel stays closed on start; being enabled is a separate
  // setting and does not mean the panel should cover the content.
  const eqDrawer = $('[data-eq-drawer]');
  if (eqDrawer) eqDrawer.hidden = true;
  $('[data-action="toggle-eq"]')?.classList.remove('is-active');

  subscribe(() => {
    renderMini();
  });
}

boot().catch((err) => {
  console.error(err);
  toast(`Ошибка запуска: ${err.message}`, 'error');
});

export { engine, eq, playTrack };