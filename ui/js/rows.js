// Track rows: one builder shared by search, the wave, artist pages and playlists.
// The builder knows how a row looks and which action a click means; the
// action implementations are registered by app.js through actions.js, so this
// leaf never imports playback or playlists.

import { actions } from './actions.js';
import { escapeHtml, fmtTime } from './dom.js';
import { toFileUrl } from './fileurl.js';
import { SOURCE_NAME, icon, sourceMark } from './icons.js';
import { currentQueueSource, sameTrack, state, trackKey } from './state.js';
import { isDisliked } from './dislikes.js';

/** One track row, shared by search, the wave and any other list. */
function buildRow(track, index, tracks) {
  const row = document.createElement('button');
  row.className = 'row';
  row.dataset.track = trackKey(track);
  row.innerHTML = `
      <div class="row__cover" data-cover><img src="${escapeHtml(toFileUrl(track.cover || ''))}" alt="" loading="lazy" /></div>
      <div class="row__meta">
        <span class="row__title">${escapeHtml(track.title || '')}</span>
        <span class="row__artist">${escapeHtml(track.artist || '')}</span>
      </div>
      <span class="row__source" title="${escapeHtml(SOURCE_NAME[track.source] || '')}">${sourceMark(track.source)}</span>
      <span class="mono row__time">${track.duration ? fmtTime(track.duration) : '—'}</span>
      <span class="row__add" data-action="add-to-playlist" role="button" aria-label="В плейлист">${icon('plus')}</span>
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
    if (event.target.closest('[data-action="add-to-playlist"]')) {
      event.stopPropagation();
      actions.openPlaylistPicker(track);
      return;
    }
    // A station row is part of the endless queue, not a fixed list. Clicking one
    // used to pass just the batch it arrived in, which replaced the queue with
    // three tracks - so "the penultimate track" was really the second of three
    // and the station appeared to restart. Continuing the live queue keeps the
    // station's position and its top-up runway.
    if (currentQueueSource === 'wave' && state.queue.length) {
      const at = state.queue.findIndex((t) => sameTrack(t, track));
      if (at >= 0) {
        actions.playTrack(track, state.queue, at);
        return;
      }
    }
    actions.playTrack(track, tracks, index);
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
  return row;
}

export { buildRow };
