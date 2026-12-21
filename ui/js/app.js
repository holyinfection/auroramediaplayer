// Aurora renderer. Thin orchestrator: creates the runtime singletons, boots
// the app and wires the feature modules together. Feature code lives in the
// modules imported below; shared state lives in state.js.

import { AudioEngine, EQ_PRESETS } from './audio.js';
import { $, $$ } from './dom.js';
import { EqualizerUI } from './equalizer.js';
import { hydrateIcons } from './icons.js';
import { LyricsView } from './lyrics.js';
import { api, initApi, loadLocal, settings, state, subscribe } from './state.js';
import { closeAllModals, toast } from './ui.js';
import { Visualizer } from './visualizer.js';
import { setInstances } from './instances.js';
import { provideActions } from './actions.js';
import { bindSearch } from './search.js';
import { bindPlayback, bindSystemMedia, dislikeTrack, isCrossfadeBusy, playTrack, reportLike, reportTrackFinished, reportTrackSkip, reportTrackStart, restartTrack, startCrossfade, syncSystemMedia, toggle } from './playback.js';
import { armCrossfade, step } from './transport.js';
import {
  bindLibrary,
  bindCoverFallbacks,
  loadLikes,
  paintLikes,
} from './library.js';
import {
  bindRouterLinks,
  bindRouting,
  goBack,
  goto,
  navigate,
  restoreRoute,
  routeHash,
  ROUTES,
} from './router.js';
import {
  applySettings,
  bindSettings,
  buildAccentSwatches,
  paintEqEnabled,
  paintEqPresets,
  paintVolume,
  paintYandex,
  queueSettingsSave,
} from './settings-view.js';
import { bindStreams, extendWave, waveFromArtist, waveFromTrack, ywaveExtend, ywavePaint, ywaveSend } from './streams.js';
import { bindArtist, openArtist } from './artist.js';
import { bindPlaylists, loadPlaylists, openPlaylistPicker } from './playlists.js';
import { bindAuth, refreshStatus } from './auth.js';
import { bindUpdates } from './updates.js';
import { paintArtists, renderMini, renderNow, renderTransport } from './now.js';
import { loadDislikes } from './dislikes.js';
import { maybeShowOnboarding } from './onboarding.js';
// SPEC_05 §3: self-wiring import-by-link modal (bindImportLink on load).
import './import-link.js';
import { openHistory, openRecap } from './history.js';

// ---------------------------------------------------------------------------
// singletons
// ---------------------------------------------------------------------------
const engine = new AudioEngine();
// The audio elements are created with `new Audio()` and never enter the DOM, so
// no test can reach playback state through querySelector. Exposing the engine
// and the queue gives the checks the same handles the app itself uses.
window.__engine = engine;
window.__state = state;
const visualizer = new Visualizer(
  {
    edge: $('[data-edgeviz]'),
    mini: $('[data-miniviz]'),
    cover: $('[data-coverviz]'),
  },
  engine,
);
// Exposed so the visualizer can be driven from an inspection session: a silent
// player draws nothing, and the types still need to be looked at.
window.__viz = visualizer;
engine.bind();
const lyrics = new LyricsView();
// Exposed like the visualizer, for the same reason: the lyric layout can only
// be checked by driving it with real text.
window.__lyrics = lyrics;
// The artist row is built here, so a test has to be able to run the real
// builder rather than a copy of it that could drift.
window.__paintArtists = (host, track) => paintArtists(host, track);
const eq = new EqualizerUI(engine, () => {
  queueSettingsSave({ eqGains: eq.gains, eqPreset: eq.currentPreset || 'custom' });
});
// Hand the singletons to the modules that use them. They import these as live
// bindings from instances.js, so there is exactly one engine per window.
setInstances({ engine, visualizer, lyrics, eq });

// The views never import playback.js, transport.js or router.js back: those
// modules drive the views, so calling into them directly would close a cycle.
// Their shared entry points are late-bound here through the action hub; the
// crossfade guard is a function because the player mutates it.
provideActions({
  playTrack,
  restartTrack,
  startCrossfade,
  crossfadeBusy: isCrossfadeBusy,
  armCrossfade,
  syncSystemMedia,
  extendWave,
  ywaveExtend,
  ywavePaint,
  ywaveSend,
  openArtist,
  openPlaylistPicker,
  renderNow,
  navigate,
  goto,
  goBack,
  reportTrackStart,
  reportTrackSkip,
  reportTrackFinished,
  reportLike,
  dislikeTrack,
  waveFromTrack,
  waveFromArtist,
  loadDislikes,
  paintLikes,
});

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
// window chrome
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

/** Bind the shell handlers, then hand each feature its own wiring. */
function bindUi() {
  bindCoverFallbacks();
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

  bindSearch();
  bindPlayback();
  bindLibrary();
  bindRouterLinks();
  bindSettings();
  bindStreams();
  bindArtist();
  bindAuth();
  bindPlaylists();
  document.addEventListener('click', (event) => {
    if (event.target.closest?.('[data-action="open-history"]')) openHistory();
  });
  document.addEventListener('click', (event) => {
    if (event.target.closest?.('[data-action="open-recap"]')) openRecap();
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

  bindKeys();
  bindSystemMedia();
}

// ---------------------------------------------------------------------------
// boot
// ---------------------------------------------------------------------------
async function initApp() {
  hydrateIcons();
  loadLocal();

  const base =
    window.auroraEnv?.api ||
    new URLSearchParams(location.search).get('api') ||
    `${location.protocol}//${location.host}`;
  initApi(base);

  try {
    applySettings(await api.get('/api/settings'));
  } catch (err) {
    toast('Локальный сервис не отвечает', 'error');
    return;
  }

  eq.currentPreset = settings.eqPreset || 'flat';
  eq.mount($('[data-equalizer]'));
  eq.mount($('[data-equalizer-mini]'));
  buildAccentSwatches();
  eq.setGains(settings.eqGains || EQ_PRESETS.flat);
  paintEqPresets(settings.eqPreset || 'flat');
  engine.setVolume(settings.volume ?? 0.8);
  // Restore into every slider, then repaint so the icons and fills match the
  // stored value rather than whatever the markup shipped with.
  paintVolume();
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

  // Dislikes first: every track row reads them while it is built, and the
  // player repaints later, so loading them after the first paint would leave
  // «Не то» marks blank until the next render (SPECS/SPEC_04 §2.2).
  await loadDislikes();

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

  // First launch after an update: the wizard reads onboardingVersion from the
  // settings loaded above and raises it on the backend when finished.
  maybeShowOnboarding().catch((err) => console.error('onboarding', err));

  // Restore which source was last used.
  $$('[data-search-segs] .searchsources__btn').forEach((node) => {
    const on = node.dataset.source === state.searchSource;
    node.classList.toggle('is-active', on);
    node.setAttribute('aria-selected', on ? 'true' : 'false');
  });

  // The equalizer panel stays closed on start; being enabled is a separate
  // setting and does not mean the panel should cover the content.
  const eqDrawer = $('[data-eq-drawer]');
  if (eqDrawer) eqDrawer.hidden = true;
  $('[data-action="toggle-eq"]')?.classList.remove('is-active');

  subscribe(() => {
    renderMini();
  });
}

initApp().catch((err) => {
  console.error(err);
  toast(`Ошибка запуска: ${err.message}`, 'error');
});

export { engine, eq, playTrack };
