// Local listening history and its client half (SPEC_05 §4 and §5).
// The service keeps the last 5000 played tracks in history.json; this module
// measures how long the current track was actually heard and posts the record
// once it crosses the threshold (>25 s or at least half of its duration).
// A session is flushed exactly once: flushing clears `_entry` before awaiting
// the POST, so leaving a track twice (next + new playTrack) cannot duplicate it.

import { escapeHtml } from './dom.js';
import { paintPlaylists, persistPlaylists } from './playlists.js';
import { api, state } from './state.js';
import { toast } from './ui.js';

const MIN_LISTEN_MS = 25000;
const MAX_HISTORY = 5000;
let _entry = null;

function trackKeyOf(track) {
  return `${track?.source || 'yandex'}:${track?.id ?? ''}`;
}

function meetsThreshold(entry) {
  return entry.played_ms >= MIN_LISTEN_MS
    || (entry.duration_ms > 0 && entry.played_ms >= entry.duration_ms * 0.5);
}

/**
 * Start measuring a new listen. Replaces (without logging) any unfinished
 * session: the caller is responsible for flushing before changing tracks.
 */
export function beginListening(track, { fromPotok = false } = {}) {
  if (!track || track.id == null) {
    _entry = null;
    return;
  }
  _entry = {
    track_id: String(track.id),
    title: track.title || '',
    artists: (track.artists || [])
      .filter((a) => a && (a.id != null || a.name))
      .map((a) => ({ id: a.id != null ? String(a.id) : '', name: a.name || '' })),
    genres: Array.isArray(track.genres) ? [...track.genres] : [],
    source: track.source || 'yandex',
    cover_url: track.cover || track.cover_url || '',
    duration_ms: Math.round((Number(track.duration) || 0) * 1000),
    startedAt: Date.now(),
    played_ms: 0,
    from_potok: Boolean(fromPotok),
  };
}

/** Remember the furthest point heard. A seek backwards must not reduce it. */
export function updateListening(currentTime) {
  if (!_entry) return;
  const seconds = Number(currentTime);
  if (!Number.isFinite(seconds) || seconds < 0) return;
  _entry.played_ms = Math.max(_entry.played_ms, Math.round(seconds * 1000));
}

/** Called from the engine's time updates; cheap, so every tick is fine. */
export function trackListeningTime(currentTime) {
  if (!_entry || _entry.flushing) return;
  updateListening(currentTime);
}

/**
 * Post the current session if it lasted long enough. Synchronous callers may
 * ignore the promise. `_entry` is detached first, which makes a second call
 * (Play button, new track, window close) a no-op.
 */
export async function flushListening() {
  if (!_entry) return;
  const entry = _entry;
  _entry = null;
  if (!meetsThreshold(entry)) return;
  try {
    const payload = { ...entry };
    delete payload.startedAt;
    await api.post('/api/history/add', payload);
    window.dispatchEvent(new CustomEvent('aurora:history-changed'));
  } catch {
    // History is optional: a failed write must never interrupt playback.
  }
}

/** Read the newest records (already newest-first from the service). */
export async function loadHistory(limit = 50) {
  try {
    const data = await api.get('/api/history/list', { limit });
    return Array.isArray(data?.list) ? data.list : [];
  } catch {
    return [];
  }
}

/** Clear the local listening history. */
export async function clearHistory() {
  try {
    await api.post('/api/history/clear', {});
    window.dispatchEvent(new CustomEvent('aurora:history-changed'));
    return true;
  } catch {
    return false;
  }
}

/** True when a session is being measured for this track. */
export function isListeningTo(track) {
  return Boolean(_entry && track && _entry.track_id === String(track.id ?? '')
    && _entry.source === (track.source || 'yandex'));
}

export { MIN_LISTEN_MS, MAX_HISTORY, trackKeyOf };

// ---------------------------------------------------------------- history UI
function formatPlayed(ms) {
  const total = Math.max(0, Number(ms) || 0);
  const m = Math.floor(total / 60000);
  const s = Math.round((total % 60000) / 1000);
  return m > 0 ? `${m} мин ${s} с` : `${s} с`;
}

function formatAgo(timestamp) {
  const diff = Date.now() / 1000 - (Number(timestamp) || 0);
  if (!Number.isFinite(diff) || diff < 60) return 'только что';
  if (diff < 3600) return `${Math.floor(diff / 60)} мин назад`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} ч назад`;
  return `${Math.floor(diff / 86400)} дн назад`;
}

function formatTotal(ms) {
  const totalMin = Math.round((Number(ms) || 0) / 60000);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return h > 0 ? `${h} ч ${m} мин` : `${m} мин`;
}

function artistNames(item) {
  return (item.artists || []).map((a) => a.name).filter(Boolean).join(', ');
}

function closeOwnModal(modal) {
  if (modal?._onKey) document.removeEventListener('keydown', modal._onKey);
  modal?.remove();
}

function makeHistoryModal(title, bodyHtml) {
  const modal = document.createElement('div');
  modal.className = 'modal history-modal';
  modal.innerHTML = `<div class="modal__card modal__card--wide" role="dialog" aria-modal="true">
    <div class="history-modal__head"><h2 class="modal__title">${escapeHtml(title)}</h2>
    <button class="iconbtn" type="button" data-action="close-modal" aria-label="Закрыть">×</button></div>
    <div class="history-modal__body">${bodyHtml}</div>
    <div class="modal__actions"><button class="btn" type="button" data-action="close-modal">Закрыть</button></div>
  </div>`;
  modal.addEventListener('click', (event) => {
    if (event.target === modal || event.target.closest?.('[data-action="close-modal"]')) closeOwnModal(modal);
  });
  modal._onKey = (event) => {
    if (event.key === 'Escape') closeOwnModal(modal);
  };
  document.addEventListener('keydown', modal._onKey);
  document.body.appendChild(modal);
  return modal;
}

function historyRowHtml(item) {
  const cover = item.cover_url
    ? `<img class="history-row__cover" src="${escapeHtml(item.cover_url)}" alt="" loading="lazy" />`
    : '<span class="history-row__cover"></span>';
  const badge = item.from_potok ? '<span class="history-row__badge">Поток</span>' : '';
  return `<div class="history-row">${cover}
    <span class="history-row__meta"><span class="history-row__title">${escapeHtml(item.title || '')}</span>
    <span class="history-row__artist">${escapeHtml(artistNames(item))}</span></span>${badge}
    <span class="history-row__when">${escapeHtml(formatAgo(item.timestamp))}</span>
    <span class="history-row__played mono">${escapeHtml(formatPlayed(item.played_ms))}</span></div>`;
}

export async function openHistory() {
  document.querySelector('.history-modal') && closeOwnModal(document.querySelector('.history-modal'));
  const modal = makeHistoryModal('Недавно играло', `
    <div class="history-modal__toolbar">
      <button class="btn btn--quiet" type="button" data-action="open-recap">Итоги</button>
      <button class="btn btn--quiet" type="button" data-action="clear-history">Очистить</button>
    </div>
    <div class="track-list" data-history-list><div class="hint">Загружаю…</div></div>`);
  const host = modal.querySelector('[data-history-list]');
  const render = async () => {
    const items = await loadHistory(50);
    if (!modal.isConnected) return;
    host.innerHTML = items.length
      ? items.slice(0, 50).map(historyRowHtml).join('')
      : '<div class="hint">Пока ничего не играло.</div>';
  };
  modal.addEventListener('click', async (event) => {
    const button = event.target.closest?.('[data-action]');
    if (!button) return;
    if (button.dataset.action === 'open-recap') {
      closeOwnModal(modal);
      openRecap();
    } else if (button.dataset.action === 'clear-history') {
      button.disabled = true;
      if (await clearHistory()) {
        toast('История очищена');
        await render();
      } else {
        button.disabled = false;
        toast('Не удалось очистить историю', 'error');
      }
    }
  });
  await render();
}

function historyTrack(item) {
  return {
    id: item.track_id,
    title: item.title || '',
    artists: Array.isArray(item.artists) ? item.artists : [],
    genres: Array.isArray(item.genres) ? item.genres : [],
    source: item.source || 'yandex',
    cover: item.cover_url || '',
    duration: item.duration_ms ? Math.round(item.duration_ms / 1000) : (item.duration || 0),
  };
}

export async function openRecap() {
  document.querySelector('.recap-modal') && closeOwnModal(document.querySelector('.recap-modal'));
  const items = await loadHistory(500);
  let totalMs = 0;
  const trackMap = new Map();
  const artistMap = new Map();
  for (const item of items) {
    const played = Number(item.played_ms) || 0;
    totalMs += played;
    const key = `${item.source || 'yandex'}:${item.track_id}`;
    const prev = trackMap.get(key);
    if (prev) prev.played_ms += played;
    else trackMap.set(key, { ...item, played_ms: played });
    for (const artist of item.artists || []) {
      const name = artist.name || String(artist.id || '');
      if (name) artistMap.set(name, (artistMap.get(name) || 0) + 1);
    }
  }
  const topTracks = [...trackMap.values()].sort((a, b) => b.played_ms - a.played_ms).slice(0, 5);
  const topArtists = [...artistMap.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, count]) => ({ name, count }));
  const tracksHtml = topTracks.map((item, i) => `<div class="recap-row">
    <span class="recap-row__rank">${i + 1}</span>
    <span class="recap-row__title">${escapeHtml(item.title || '')}</span>
    <span class="recap-row__artist">${escapeHtml(artistNames(item))}</span>
    <span class="recap-row__meta mono">${escapeHtml(formatPlayed(item.played_ms))}</span></div>`).join('');
  const artistsHtml = topArtists.map((artist, i) => `<div class="recap-row">
    <span class="recap-row__rank">${i + 1}</span>
    <span class="recap-row__title">${escapeHtml(artist.name)}</span>
    <span class="recap-row__meta mono">${artist.count}</span></div>`).join('');
  const modal = makeHistoryModal('Итоги', `
    <div class="recap-modal__total">Всего прослушано: <b>${escapeHtml(formatTotal(totalMs))}</b></div>
    <h3 class="recap-modal__subtitle">Топ-5 треков</h3>
    <div class="recap-modal__list">${tracksHtml || '<div class="hint">Записей пока нет.</div>'}</div>
    <h3 class="recap-modal__subtitle">Топ-5 артистов</h3>
    <div class="recap-modal__list">${artistsHtml || '<div class="hint">Нет данных.</div>'}</div>
    ${topTracks.length ? '<button class="btn btn--primary" type="button" data-action="recap-add-playlist">В плейлист</button>' : ''}`);
  modal.classList.add('recap-modal');
  modal.querySelector('[data-action="recap-add-playlist"]')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    if (button.disabled) return;
    button.disabled = true;
    if (!Array.isArray(state.playlists)) state.playlists = [];
    state.playlists.unshift({
      id: `recap-${Date.now()}`,
      name: 'Итоги recap',
      tracks: topTracks.map(historyTrack),
    });
    await persistPlaylists();
    paintPlaylists();
    toast('Плейлист «Итоги recap» создан', 'ok');
    button.disabled = false;
  });
}
