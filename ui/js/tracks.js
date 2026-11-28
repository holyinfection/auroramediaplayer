// track row + results grid rendering, used by search, likes and playlists

import { el, escapeHtml, fmtDuration, sourceLabel } from './dom.js';

export function trackRow(track, context = {}) {
  const active = context.activeKey === `${track.source}:${track.id}`;
  const row = el('div', `row${active ? ' is-active' : ''}`);
  row.dataset.track = `${track.source}:${track.id}`;
  row.innerHTML = `
    <div class="row__cover">
      <img src="${escapeHtml(track.cover || '')}" alt="" loading="lazy" />
      <span class="row__play"><svg viewBox="0 0 12 12" aria-hidden="true"><path d="M3.5 2.2v7.6L9.4 6Z" fill="currentColor"/></svg></span>
    </div>
    <div class="row__meta">
      <span class="row__title">${escapeHtml(track.title || 'Без названия')}</span>
      <span class="row__artist">${escapeHtml(track.artist || '—')}</span>
    </div>
    <span class="chip chip--source">${sourceLabel(track.source)}</span>
    <span class="mono row__time">${fmtDuration(track.duration)}</span>
    <button class="iconbtn row__like ${context.liked ? 'is-on' : ''}" data-action="like-track" aria-label="В лайки">
      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 13.6 2.9 8.5a3.1 3.1 0 0 1 4.4-4.4L8 4.8l.7-.7a3.1 3.1 0 0 1 4.4 4.4Z" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>
    </button>
    <button class="iconbtn row__menu" data-action="add-to-playlist" aria-label="В плейлист">
      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 5h10M3 8h10M3 11h6" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>
    </button>
  `;
  row.dataset.payload = JSON.stringify({ id: track.id, source: track.source });
  return row;
}

export function renderResults(container, tracks, context = {}) {
  if (!container) return;
  container.innerHTML = '';
  if (!tracks.length) {
    container.innerHTML = `<div class="hint">${escapeHtml(context.empty || 'Ничего не найдено.')}</div>`;
    return;
  }
  const frag = document.createDocumentFragment();
  tracks.forEach((track) => frag.appendChild(trackRow(track, context)));
  container.appendChild(frag);
}

/** Find a track object by "source:id" key inside any list. */
export function trackByKey(key, ...lists) {
  for (const list of lists) {
    const found = (list || []).find((t) => `${t.source}:${t.id}` === key);
    if (found) return found;
  }
  return null;
}