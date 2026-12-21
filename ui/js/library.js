// Library: liked tracks and the shared cover fallback handler.

import { $, $$, escapeHtml, fmtTime } from './dom.js';
import { actions } from './actions.js';
import { toFileUrl } from './fileurl.js';
import { icon } from './icons.js';
import { api, notify, sameTrack, state, trackKey } from './state.js';
import { toast, tracksLabel } from './ui.js';
import { isDisliked } from './dislikes.js';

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
      <div class="row__cover" data-cover><img src="${escapeHtml(toFileUrl(track.cover || ''))}" alt="" loading="lazy" /></div>
      <div class="row__meta">
        <span class="row__title">${escapeHtml(track.title || '')}</span>
        <span class="row__artist">${escapeHtml(track.artist || '')}</span>
      </div>
      <span class="row__source"></span>
      <span class="mono row__time">${fmtTime(track.duration || 0)}</span>
      <span class="row__add-slot" aria-hidden="true"></span>
      <span class="row__wave" data-action="wave-from-track" role="button" tabindex="0" aria-label="Поток по треку" title="Поток по треку">${icon('wave')}</span>
      <span class="row__dislike" data-action="dislike-track" role="button" tabindex="0" aria-label="Не то" title="Не то">${icon('thumbDown')}</span>
    `;
    row.classList.toggle('is-active', sameTrack(track, state.current));
    row.classList.toggle('is-disliked', isDisliked(track));
    row.addEventListener('click', (event) => {
      if (event.target.closest('[data-action="dislike-track"]')) {
        event.preventDefault();
        event.stopPropagation();
        actions.dislikeTrack(track);
        return;
      }
      if (event.target.closest('[data-action="wave-from-track"]')) {
        event.preventDefault();
        event.stopPropagation();
        actions.waveFromTrack(track);
        return;
      }
      actions.playTrack(track, state.library, index);
    });
    row.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      const action = event.target.closest?.('[data-action="dislike-track"], [data-action="wave-from-track"]');
      if (!action) return;
      event.preventDefault();
      event.stopPropagation();
      if (action.dataset.action === 'dislike-track') actions.dislikeTrack(track);
      else actions.waveFromTrack(track);
    });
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
