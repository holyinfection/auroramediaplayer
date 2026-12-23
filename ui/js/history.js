// Local listening history and its client half (SPEC_05 §4 and §5).
// The service keeps the last 5000 played tracks in history.json; this module
// measures how long the current track was actually heard and posts the record
// once it crosses the threshold (>25 s or at least half of its duration).
// A session is flushed exactly once: flushing clears `_entry` before awaiting
// the POST, so leaving a track twice (next + new playTrack) cannot duplicate it.

import { escapeHtml } from './dom.js';
import { paintPlaylists, persistPlaylists } from './playlists.js';
import { api, currentQueueSource, state } from './state.js';
import { plural, toast } from './ui.js';
import { icon } from './icons.js';
import { toFileUrl } from './fileurl.js';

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

function artistsOf(track) {
  const artists = Array.isArray(track.artists) ? track.artists : [];
  const names = artists.map((a) => ({
    id: a?.id != null ? String(a.id) : '',
    name: String(typeof a === 'string' ? a : a?.name || '').trim(),
  })).filter((a) => a.name);
  // SoundCloud and YouTube report the uploader in the singular field.
  if (!names.length && track.artist) names.push({ id: '', name: String(track.artist) });
  return names;
}

function genresOf(track) {
  const genres = [track.genres, track.genre].flat().filter((g) => typeof g === 'string');
  return [...new Set(genres.map((g) => g.trim().toLowerCase()).filter(Boolean))];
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
    artists: artistsOf(track),
    genres: genresOf(track),
    album: track.album || '',
    album_id: track.album_id || null,
    source: track.source || 'yandex',
    cover_url: track.cover || track.cover_url || '',
    duration_ms: Math.round((Number(track.duration) || 0) * 1000),
    timestamp: Math.floor(Date.now() / 1000),
    played_ms: 0,
    from_potok: Boolean(fromPotok),
    station: fromPotok && ['wave', 'ywave'].includes(currentQueueSource) ? currentQueueSource : null,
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
    await api.post('/api/history/add', entry);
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
    return null;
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
  const total = Math.round(Math.max(0, Number(ms) || 0) / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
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
  if (ms < 60000) return formatPlayed(ms);
  const totalMin = Math.round((Number(ms) || 0) / 60000);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h && !m) return `${h} ч`;
  return h > 0 ? `${h} ч ${m} мин` : `${m} мин`;
}

function artistNames(item) {
  return artistsOf(item).map((a) => a.name).join(', ');
}

let closeHistory;

function makeHistoryModal(title, action) {
  closeHistory?.();
  const opener = document.activeElement;
  const modal = document.createElement('div');
  modal.className = 'modal history-modal';
  modal.innerHTML = `<div class="modal__card modal__card--wide" role="dialog" aria-modal="true" aria-labelledby="history-heading">
    <div class="history-modal__head">
      <h2 class="modal__title" id="history-heading">${escapeHtml(title)}</h2>
      <button class="iconbtn" type="button" data-action="close-modal" aria-label="Закрыть">${icon('x')}</button>
    </div>
    <div class="history-modal__body" tabindex="0"><div class="hint" role="status">Загружаю…</div></div>
    <div class="modal__actions">${action}
      <button class="btn" type="button" data-action="close-modal">Закрыть</button>
    </div>
  </div>`;
  const close = () => {
    document.removeEventListener('keydown', onKey, true);
    modal.remove();
    closeHistory = null;
    opener?.focus({ preventScroll: true });
  };
  closeHistory = close;
  modal.addEventListener('click', (event) => {
    if (event.target === modal || event.target.closest?.('[data-action="close-modal"]')) close();
  });
  const first = modal.querySelector('button');
  const last = modal.querySelector('.modal__actions [data-action="close-modal"]');
  function onKey(event) {
    if (event.code === 'Space' && modal.contains(event.target)) event.stopPropagation();
    if (event.key === 'Escape') {
      event.stopPropagation();
      close();
    }
    if (event.key === 'Tab' && event.target === (event.shiftKey ? first : last)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    }
  }
  document.addEventListener('keydown', onKey, true);
  document.body.appendChild(modal);
  first.focus({ preventScroll: true });
  return modal;
}

function trackHtml(item) {
  const cover = toFileUrl(item.cover_url);
  const title = escapeHtml(item.title || 'Без названия');
  const artist = escapeHtml(artistNames(item));
  return `<span class="history-row__cover${cover ? '' : ' is-broken'}" data-cover>
    ${cover ? `<img src="${escapeHtml(cover)}" alt="" loading="lazy">` : ''}
    </span>
    <span class="history-row__meta">
      <span class="history-row__title" title="${title}">${title}</span>
      <span class="history-row__artist" title="${artist}">${artist}</span>
    </span>`;
}

function historyRowHtml(item) {
  const station = item.station === 'ywave' ? 'Волна' : 'Поток';
  const badge = item.from_potok ? `<span class="history-row__badge">${station}</span>` : '';
  return `<div class="history-row">${trackHtml(item)}${badge}
    <span class="history-row__when">${formatAgo(item.timestamp)}</span>
    <span class="history-row__played">${formatPlayed(item.played_ms)}</span></div>`;
}

const historyError = '<div class="hint" role="alert">Не удалось загрузить историю. Попробуйте открыть окно ещё раз.</div>';
const emptyHistory = '<div class="hint" role="status">Здесь появятся треки, которые вы послушаете в Aurora.</div>';

export async function openHistory() {
  const modal = makeHistoryModal('Недавно играло', `
    <button class="btn btn--quiet" type="button" data-action="clear-history" disabled>${icon('trash')}Очистить историю</button>
    <button class="btn btn--primary" type="button" data-action="open-recap">${icon('stats')}Итоги</button>`);
  const host = modal.querySelector('.history-modal__body');
  const clear = modal.querySelector('[data-action="clear-history"]');
  const items = await loadHistory(50);
  if (!modal.isConnected) return;
  if (!items) {
    host.innerHTML = historyError;
    return;
  }
  host.innerHTML = items.length
    ? `<div class="track-list" data-history-list>${items.slice(0, 50).map(historyRowHtml).join('')}</div>`
    : emptyHistory;
  clear.disabled = !items.length;
  clear.addEventListener('click', async () => {
    clear.disabled = true;
    if (await clearHistory()) {
      host.innerHTML = emptyHistory;
      toast('История очищена');
    } else {
      clear.disabled = false;
      toast('Не удалось очистить историю', 'error');
    }
  });
}

function historyTrack(item) {
  return {
    id: item.track_id,
    title: item.title || '',
    artists: artistsOf(item),
    artist: artistNames(item),
    album: item.album || '',
    album_id: item.album_id,
    genre: item.genres?.[0] || '',
    url: item.url || '',
    genres: Array.isArray(item.genres) ? item.genres : [],
    source: item.source || 'yandex',
    cover: item.cover_url || '',
    duration: item.duration_ms ? Math.round(item.duration_ms / 1000) : (item.duration || 0),
  };
}

// Only dated plays count. Likes, playlists and the persisted queue can
// supply missing metadata for older records, never additional listens.
function byYear(items) {
  const local = new Map();
  for (const list of [state.library, state.queue, ...state.playlists.map((p) => p.tracks)]) {
    if (!Array.isArray(list)) continue;
    for (const track of list) {
      if (!track?.source || track.id == null) continue;
      const key = trackKeyOf(track);
      if (!local.has(key)) local.set(key, track);
    }
  }
  const years = new Map();
  for (const item of items) {
    const timestamp = Number(item?.timestamp);
    const date = new Date(timestamp * 1000);
    const played = Number(item?.played_ms);
    if (!Number.isFinite(date.getTime()) || timestamp <= 0 || timestamp > Date.now() / 1000
      || !Number.isFinite(played) || played <= 0 || !item.track_id) continue;
    const source = item.source || 'yandex';
    const key = `${source}:${item.track_id}`;
    const track = local.get(key) || {};
    const artists = artistsOf(item);
    const genres = genresOf(item);
    const year = date.getFullYear();
    if (!years.has(year)) years.set(year, []);
    years.get(year).push({
      ...item, date, key, source, played_ms: played,
      title: item.title || track.title,
      artists: artists.length ? artists : artistsOf(track),
      genres: genres.length ? genres : genresOf(track),
      album: item.album || track.album,
      album_id: item.album_id || track.album_id,
      cover_url: item.cover_url || track.cover,
      url: track.url,
      duration_ms: item.duration_ms || (track.duration || 0) * 1000,
    });
  }
  return years;
}

function addPlay(map, key, name, item) {
  if (!map.has(key)) map.set(key, { name, item, count: 0, ms: 0 });
  const stat = map.get(key);
  stat.count++;
  stat.ms += item.played_ms;
}

function ranked(map) {
  return [...map.values()].sort((a, b) => b.count - a.count || b.ms - a.ms);
}

const SERVICES = { yandex: 'Яндекс Музыка', soundcloud: 'SoundCloud', youtube: 'YouTube' };
const WEEKDAYS = ['Понедельник', 'Вторник', 'Среда', 'Четверг', 'Пятница', 'Суббота', 'Воскресенье'];
const MONTHS = ['Янв', 'Фев', 'Мар', 'Апр', 'Май', 'Июн', 'Июл', 'Авг', 'Сен', 'Окт', 'Ноя', 'Дек'];
const calendarDate = new Intl.DateTimeFormat('ru', { month: 'long', day: 'numeric' });
const number = (value) => value.toLocaleString('ru');
const playsLabel = (n) => `${number(n)} ${plural(n, 'прослушивание', 'прослушивания', 'прослушиваний')}`;
const percent = (n, total) => (n / total).toLocaleString('ru', { style: 'percent', maximumFractionDigits: 1 });

function annualStats(items) {
  const tracks = new Map();
  const artists = new Map();
  const albums = new Map();
  const genres = new Map();
  const services = new Map();
  const days = new Map();
  const months = Array(12).fill(0);
  const weekdays = Array(7).fill(0);
  const hours = Array(24).fill(0);
  let total = 0;
  const stations = new Map();
  let tagged = 0;
  for (const item of items) {
    const { date, source } = item;
    total += item.played_ms;
    if (item.from_potok) {
      // Legacy records only have a combined station flag.
      const station = item.station === 'wave' ? 'Поток' : item.station === 'ywave' ? 'Волна' : 'Без уточнения';
      addPlay(stations, station, station, item);
    }
    addPlay(tracks, item.key, item.title, item);
    addPlay(services, source, SERVICES[source] || source, item);
    if (item.album) {
      const albumKey = item.album_id || `${item.album}/${item.artists[0]?.name || ''}`;
      addPlay(albums, `${source}:${albumKey}`, item.album, item);
    }
    const names = new Map(item.artists.map((a) => [a.name.toLowerCase(), a.name]));
    for (const [key, name] of names) addPlay(artists, key, name, item);
    if (item.genres.length) tagged++;
    for (const genre of item.genres) addPlay(genres, genre, genre, item);
    // Calendar days in the local timezone. UTC day numbers avoid DST gaps.
    const day = Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000;
    addPlay(days, day, date, item);
    weekdays[(date.getDay() + 6) % 7]++;
    months[date.getMonth()]++;
    hours[date.getHours()]++;
  }
  let streak = 0;
  let current = 0;
  let previous;
  const dates = [...days.keys()].sort((a, b) => a - b);
  for (const day of dates) {
    current = day === previous + 1 ? current + 1 : 1;
    streak = Math.max(streak, current);
    previous = day;
  }
  return {
    total, count: items.length, stations: ranked(stations), tagged, streak, months, weekdays, hours,
    tracks: [...tracks.values()].sort((a, b) => b.ms - a.ms || b.count - a.count),
    artists: ranked(artists), genres: ranked(genres), services: ranked(services),
    albums: ranked(albums), days: ranked(days),
    start: days.get(dates[0]).name, end: days.get(dates.at(-1)).name,
  };
}

function metric(value, label) {
  return `<div class="recap-stat"><strong>${value}</strong><span>${label}</span></div>`;
}

function section(title, note, html) {
  return `<section><h3 class="recap-modal__subtitle">${title}</h3>
    <p>${note}</p>${html}</section>`;
}

function ranking(stats, tracks = false) {
  return `<div class="recap-modal__list">${stats.slice(0, 5).map((stat, index) => {
    const label = escapeHtml(stat.name || 'Без названия');
    return `<div class="recap-row">
      <span class="recap-row__rank">${index + 1}</span>
      ${tracks ? trackHtml(stat.item) : `<span class="recap-row__title" title="${label}">${label}</span>`}
      <span class="recap-row__meta">${tracks ? formatTotal(stat.ms) : playsLabel(stat.count)}
        <small>${tracks ? playsLabel(stat.count) : formatTotal(stat.ms)}</small>
      </span></div>`;
  }).join('')}</div>`;
}

function shares(rows, count) {
  return rows.map(({ name, count: n, ms }) => `<div class="recap-share">
    <strong>${escapeHtml(name)}</strong><span>${number(n)} · ${formatTotal(ms)}</span>
    <b>${percent(n, count)}</b><meter min="0" max="${count}" value="${n}" aria-label="${escapeHtml(name)}"></meter>
  </div>`).join('');
}

function bars(counts, labels) {
  const max = Math.max(...counts);
  return `<div class="recap-bars">${counts.map((n, i) => {
    const label = labels[i];
    const hint = `${label} · ${playsLabel(n)}`;
    return `<div title="${hint}" aria-label="${hint}" role="img">
      <b>${n ? number(n) : ''}</b>
      <i class="${n ? '' : 'is-empty'}" style="height:${Math.round(n / max * 64)}px"></i>${label}
    </div>`;
  }).join('')}</div>`;
}

function annualHtml(s, capped) {
  const peak = (counts) => counts.indexOf(Math.max(...counts));
  const hour = peak(s.hours);
  const weekday = peak(s.weekdays);
  const potok = s.stations.reduce((sum, station) => sum + station.count, 0);
  const start = calendarDate.format(s.start);
  const end = calendarDate.format(s.end);
  const period = start === end ? start : `${start} — ${end}`;
  const best = s.days[0];
  const activity = [
    metric(calendarDate.format(best.name), `${playsLabel(best.count)} за день`),
    metric(WEEKDAYS[weekday], playsLabel(s.weekdays[weekday])),
    metric(`${hour}:00–${hour + 1}:00`, playsLabel(s.hours[hour])),
    metric(`${s.streak} ${plural(s.streak, 'день', 'дня', 'дней')}`, 'Самая длинная серия'),
  ].join('');
  return `<div class="recap-summary">
    <div class="recap-modal__total">
      <strong>${formatTotal(s.total)}</strong>
      <span>${playsLabel(s.count)} · ${period}</span>
    </div>
    ${capped ? '<p class="recap-note">История хранит последние 5 000 прослушиваний. Более ранние записи могли не попасть в итоги.</p>' : ''}
    <div class="recap-stats">
      ${metric(number(s.tracks.length), 'Разных треков')}
      ${metric(number(s.artists.length), 'Исполнителей')}
      ${metric(number(s.days.length), 'Дней с музыкой')}
      ${metric(formatTotal(s.total / s.days.length), 'В среднем за активный день')}
    </div>
  </div>
  <div class="recap-modal__columns">
    ${section('Топ треков', 'По времени прослушивания', ranking(s.tracks, true))}
    ${section('Топ исполнителей', 'По числу прослушиваний', s.artists.length ? ranking(s.artists) : '<div class="hint">Исполнители не указаны</div>')}
  </div>
  ${section('Активность', 'Прослушивания по месяцам', bars(s.months, MONTHS)
    + `<h4 class="recap-peaks">Пики активности</h4><div class="recap-stats">${activity}</div>`)}
  <div class="recap-modal__columns">
    ${section('Сервисы', 'Доля прослушиваний', shares(s.services, s.count)
      + `<p class="recap-note">Поток и Волна · ${playsLabel(potok)} (${percent(potok, s.count)})</p>
        ${s.stations.length > 1 || s.stations[0]?.item.station
          ? `<p class="recap-note">${s.stations.map((station) => `${station.name} · ${number(station.count)}`).join(' / ')}</p>`
          : ''}`)}
    ${section('Любимые жанры', s.tagged
      ? `Жанр указан для ${number(s.tagged)} из ${number(s.count)} прослушиваний`
      : 'В сохранённых записях нет данных о жанрах',
      shares(s.genres.slice(0, 5), s.count))}
  </div>
  ${s.albums.length ? section('Топ альбомов', 'По числу прослушиваний', ranking(s.albums)) : ''}
  <p class="recap-note">Итоги рассчитаны по локальной истории Aurora. В неё попадают треки, которые играли хотя бы 25 секунд или половину длительности. Время может включать перемотку.</p>`;
}

export async function openRecap() {
  const modal = makeHistoryModal('Итоги года', `
    <button class="btn btn--primary" type="button" data-action="recap-add-playlist" hidden>${icon('plus')}Создать плейлист</button>`);
  modal.classList.add('recap-modal');
  const host = modal.querySelector('.history-modal__body');
  const items = await loadHistory(MAX_HISTORY);
  if (!modal.isConnected) return;
  if (!items) {
    host.innerHTML = historyError;
    return;
  }
  const years = byYear(items);
  if (!years.size) {
    host.innerHTML = items.length ? '<div class="hint">Нет записей с датой и временем прослушивания.</div>' : emptyHistory;
    return;
  }
  const select = document.createElement('select');
  select.className = 'recap-year';
  select.setAttribute('aria-label', 'Год прослушивания');
  for (const year of [...years.keys()].sort((a, b) => b - a)) {
    select.add(new Option(String(year), String(year)));
  }
  modal.querySelector('.modal__title').after(select);
  const add = modal.querySelector('[data-action="recap-add-playlist"]');
  let stats;
  function showYear() {
    stats = annualStats(years.get(Number(select.value)));
    host.innerHTML = annualHtml(stats, items.length >= MAX_HISTORY);
    host.scrollTop = 0;
  }
  select.addEventListener('change', showYear);
  showYear();
  add.hidden = false;
  add.addEventListener('click', async () => {
    if (add.disabled) return;
    add.disabled = true;
    if (!Array.isArray(state.playlists)) state.playlists = [];
    const playlist = {
      id: `recap-${Date.now()}`,
      name: `Итоги ${select.value}`,
      tracks: stats.tracks.slice(0, 5).map(({ item }) => historyTrack(item)),
    };
    state.playlists.unshift(playlist);
    if (await persistPlaylists()) {
      paintPlaylists();
      toast(`Плейлист «${playlist.name}» создан`, 'ok');
    } else {
      state.playlists = state.playlists.filter((item) => item !== playlist);
    }
    add.disabled = false;
  });
}
