// Library: liked tracks and the shared cover fallback handler.

import { $, $$, escapeHtml } from './dom.js';
import { actions } from './actions.js';
import { buildRow } from './rows.js';
import { icon } from './icons.js';
import { api, notify, state, trackKey } from './state.js';
import { toast, tracksLabel } from './ui.js';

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
    host.innerHTML = `
      <div class="search-empty">
        <span class="search-empty__icon">${icon('heart')}</span>
        <span class="search-empty__title">Здесь будут любимые треки</span>
        <span class="search-empty__text">Нажмите на сердце рядом с треком в плеере</span>
        <button class="btn" type="button">Перейти к поиску</button>
      </div>`;
    host.querySelector('button').addEventListener('click', () => actions.navigate('search'));
    return;
  }
  const frag = document.createDocumentFragment();
  state.library.forEach((track, index) => {
    const row = buildRow(track, index, state.library);
    frag.appendChild(row);
  });
  host.appendChild(frag);
}

/**
 * Replace broken cover images with a drawn note instead of the browser's
 * torn-image glyph.
 *
 * SoundCloud artwork sits on hosts that are sometimes unreachable, so a
 * failure here is normal rather than exceptional. One delegated listener
 * catches every image in the app, including rows added later, so no call site
 * has to remember to wire it up.
 */
function bindCoverFallbacks() {
  const mark = (img) => {
    // Reusable player slots handle errors and recovery in paintCover.
    if (img.matches('[data-now-cover], [data-mini-cover], [data-adjacent]')) return;
    const holder = img.closest('[data-cover]');
    if (!holder) {
      // Not every cover sits in a marked container; fall back to the image's
      // own parent so the glyph goes away either way.
      img.style.visibility = 'hidden';
      return;
    }
    holder.classList.add('is-broken');
  };

  // `error` does not bubble, so it is captured on the document.
  document.addEventListener(
    'error',
    (event) => {
      const target = event.target;
      if (target instanceof HTMLImageElement) mark(target);
    },
    true,
  );

  // Images that failed before this ran (the shell renders before scripts
  // finish loading) never fire another error, so sweep the ones already dead.
  $$('img').forEach((img) => {
    if (img.complete && img.naturalWidth === 0 && img.getAttribute('src')) mark(img);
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
    actions.reportLike?.(track, false);
  } else {
    state.library = [track, ...state.library];
    toast('Добавлено в лайки', 'ok');
    actions.reportLike?.(track, true);
  }
  notify();
  actions.renderNow();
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

// Wires this feature's DOM handlers (called once from app.js bindUi).
export function bindLibrary() {
  $('[data-action="refresh-likes"]')?.addEventListener('click', loadLikes);
  // like from player + stage
  $$('[data-action="like-track"]').forEach((node) => {
    node.addEventListener('click', () => toggleLike(state.current));
  });
  $$('[data-action="add-to-playlist"]').forEach((node) => {
    node.addEventListener('click', () => {
      if (state.current) actions.openPlaylistPicker(state.current);
    });
  });
}

export { loadLikes, paintLikes, bindCoverFallbacks, toggleLike, persistLikes };
