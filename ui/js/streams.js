// Streams: the local wave, Yandex wave and the home source switcher.

import { $, $$ } from './dom.js';
import { actions } from './actions.js';
import { hydrateIcons } from './icons.js';
import { renderActiveRows } from './now.js';
import { buildRow } from './rows.js';
import { api, currentQueueSource, setQueueSource, state, trackKey } from './state.js';
import { notice, toast } from './ui.js';
const greetings = ['Что слушаем сегодня?', 'Какой вайб на сегодня?', 'С чего начнём?',
  'Подберём музыку под настроение?', 'Что включим?', 'Откроем что-то новое?',
  'Вернёмся к любимым трекам?', 'Как звучит твой день?'];
const titles = { tide: 'Поток', wave: 'Волна' };
export const waveState = { mode: 'main', filters: { mood: 'any', language: 'any', soundcloud_share: 20 } };
export const ywaveState = { filters: { diversity: '', mood: '', language: '' } };
const stations = { tide: waveState, wave: ywaveState };
for (const station of Object.values(stations)) {
  Object.assign(station, { tracks: [], loading: false, exclude: [], seed: {} });
}
let source = '';
let committed = '';
let revision = 0;
let ready;
const current = () => stations[source];
const list = kind => $(kind === 'wave' ? '[data-ywave-list]' : '[data-wave-results]');
const other = () => source === 'wave' ? 'tide' : 'wave';

let dismissLogin;
function canStart(kind) {
  if (kind !== 'wave' || state.yandex.signed_in) return true;
  dismissLogin?.();
  dismissLogin = notice({
    title: 'Для Волны нужен вход в Яндекс Музыку',
    action: 'Подключить',
    onAction() {
      dismissLogin();
      actions.navigate('settings');
      $('[data-settings-go="sources"]').click();
      if (!state.deviceCode || !$('[data-import-panel]').hidden) $('[data-yandex-login]').click();
    },
  });
  return false;
}

// The forced share is a request constraint, never a change to the listener’s slider.
function tideOptions(filters) {
  return state.yandex.signed_in ? { filters } :
    { guest: true, filters: { ...filters, soundcloud_share: 100 } };
}

function resetStations() {
  // A pending start or refill from the old account must not repopulate the UI.
  revision++;
  source = committed = '';
  for (const [kind, station] of Object.entries(stations)) {
    Object.assign(station, { tracks: [], loading: false, exclude: [], seed: {},
      sessionId: '', batchId: '', exhausted: false });
    list(kind).replaceChildren();
  }
  options(false);
  $('.station-tabs').hidden = true;
  $('.station-tabs').removeAttribute('aria-busy');
  $('[data-action=wave-refresh]').disabled = false;
  $('.station-feed').hidden = true;
  $('.station-intro').hidden = false;
  loadWaves();
}

export function loadWaves() {
  if (!source) {
    const heading = $('[data-greeting]');
    const choices = greetings.filter(text => text !== heading.textContent);
    heading.textContent = choices[Math.floor(Math.random() * choices.length)];
  }
  ready ??= api.get('/api/wave/state').then(saved => {
    if (revision) return;
    if (['main','unknown','deeper','familiar'].includes(saved.mode)) waveState.mode = saved.mode;
    Object.assign(waveState.filters, saved.filters);
  }).catch(() => {});
}

function options(open) {
  const panel = $('#station-options');
  panel.hidden = !open;
  $('[data-options]').setAttribute('aria-expanded', String(open));
  if (!open) return;
  const draft = { ...current().filters };
  let mode = current().mode;
  panel.replaceChildren();
  function group(label, key, values) {
    const field = document.createElement('fieldset');
    const legend = document.createElement('legend');
    legend.textContent = label;
    field.append(legend);
    for (const [value, name] of Object.entries(values)) {
      const chip = document.createElement('button');
      chip.textContent = name;
      chip.setAttribute('aria-pressed', String((key === 'mode' ? mode : draft[key]) === value));
      chip.onclick = () => {
        if (key === 'mode') mode = value;
        else draft[key] = value;
        for (const item of field.querySelectorAll('button')) item.setAttribute('aria-pressed', String(item === chip));
      };
      field.append(chip);
    }
    panel.append(field);
  }
  if (source === 'tide') {
    group('Характер потока', 'mode', {main:'Стандарт', unknown:'Незнакомое', deeper:'Глубже', familiar:'Знакомое'});
    group('Вайб', 'mood', {any:'Любой', active:'Бодрый', calm:'Спокойный', sad:'Мрачный'});
    group('Язык', 'language', {any:'Любой', ru:'Русский', foreign:'Иностранный'});
    panel.insertAdjacentHTML('beforeend', `<label class="sc-share">Доля SoundCloud
      <input type="range" min="0" max="2" step="1" aria-label="Доля SoundCloud">
      <span><span>Мало · 20%</span><span>Больше · 50%</span><span>Только СК · 100%</span></span></label>`);
    const range = panel.querySelector('input');
    const levels = [20, 50, 100];
    range.disabled = !state.yandex.signed_in;
    range.value = range.disabled ? 2 : Math.max(0, levels.indexOf(Number(draft.soundcloud_share)));
    if (range.disabled) {
      const hint = document.createElement('small');
      hint.textContent = 'Чтобы изменить долю SoundCloud, подключите Яндекс Музыку.';
      range.parentNode.append(hint);
    }
    range.oninput = () => {
      if (!range.disabled) draft.soundcloud_share = levels[range.value];
      range.style.setProperty('--share', range.value * 50 + '%');
      range.setAttribute('aria-valuetext', levels[range.value] + '%');
    };
    range.oninput();
  } else {
    group('Разнообразие', 'diversity', {'':'Обычное', favorite:'Знакомое', discover:'Новое', popular:'Популярное'});
    group('Настроение', 'mood', {'':'Любое', calm:'Спокойное', sad:'Грустное', active:'Активное'});
    group('Язык', 'language', {'':'Любой', russian:'Русский'});
  }
  const apply = document.createElement('button');
  apply.className = 'btn btn--primary';
  apply.textContent = 'Применить';
  apply.onclick = () => start(source, { filters: draft, mode, seed: current().seed });
  panel.append(apply);
}

function paintStationTitle() {
  const heading = $('[data-home-title]');
  const previous = heading.lastElementChild;
  if (previous?.textContent === titles[source]) return;
  const title = document.createElement('span');
  title.textContent = titles[source];
  heading.replaceChildren(title);
  if (!previous || state.view !== 'wave' || matchMedia('(prefers-reduced-motion: reduce)').matches) return;

  const timing = { duration: 340, easing: 'cubic-bezier(.22,.72,.24,1)' };
  previous.setAttribute('aria-hidden', 'true');
  previous.getAnimations().forEach(animation => animation.cancel());
  heading.prepend(previous);
  previous.animate([{ transform: 'translateY(0)' }, { transform: 'translateY(-100%)' }], timing)
    .onfinish = () => previous.remove();
  title.animate([{ transform: 'translateY(100%)' }, { transform: 'translateY(0)' }], timing);
}

function paintHeader() {
  $('.station-intro').hidden = true;
  $('.station-feed').hidden = false;
  paintStationTitle();
  const swap = $('[data-swap]');
  swap.title = other() === 'wave' ? 'Переключиться на Волну' : 'Переключиться на Поток';
  swap.setAttribute('aria-label', swap.title);
  swap.replaceChildren($(`.station-launch [data-start="${other()}"] svg`).cloneNode(true));
  for (const kind of Object.keys(stations)) list(kind).hidden = kind !== source;
  for (const tab of $$('.station-tabs button')) {
    tab.setAttribute('aria-pressed', String(tab.dataset.start === source));
  }
}

function status(message) {
  const box = $('[data-radio-status]');
  box.hidden = !message;
  box.textContent = message;
}

function appendRows(station, offset) {
  const host = list(source);
  if (!offset) host.replaceChildren();
  const fragment = document.createDocumentFragment();
  for (let i = offset; i < station.tracks.length; i++) {
    fragment.append(buildRow(station.tracks[i], i, station.tracks));
  }
  hydrateIcons(fragment);
  host.append(fragment);
  renderActiveRows();
}

function fresh(data, excluded) {
  const known = new Set(excluded);
  return (data.tracks || []).filter(track => {
    const key = trackKey(track);
    if (!track?.id || known.has(key)) return false;
    if (!state.yandex.signed_in && track.source !== 'soundcloud') return false;
    known.add(key);
    return true;
  });
}

// Commit only a successful batch. A failed refresh keeps the old queue.
async function start(kind, { fullscreen = false, seed = {}, filters, mode } = {}) {
  if (!canStart(kind)) return;
  const previous = committed;
  const firstLaunch = !source;
  const generation = state.playGeneration;
  if (source) current().loading = false;
  const station = stations[kind];
  const seq = ++revision;
  source = kind;
  options(false);
  const tabs = $('.station-tabs');
  tabs.hidden = false;
  $('[data-action=wave-refresh]').disabled = true;
  tabs.setAttribute('aria-busy', 'true');
  const enter = () => {
    paintHeader();
    if (fullscreen && state.view !== 'now') actions.navigate('now');
  };
  if (fullscreen && state.view === 'wave' && firstLaunch && document.startViewTransition &&
      !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    await document.startViewTransition(enter).updateCallbackDone;
  } else enter();
  if (seq !== revision) return;
  station.loading = true;
  status('Подбираем треки…');
  const exclude = station.tracks.map(trackKey);
  const prefs = filters || station.filters;
  const chosen = mode || station.mode;
  const tastes = state.waveSeeds || {};
  const request = kind === 'wave'
    ? { ...prefs, queue: station.tracks.map(t => String(t.id)).slice(-50) }
    : { mode: chosen, count: 10, ...tideOptions(prefs), ...(!Object.keys(seed).length && {
        seed_artists: tastes.artists || [], seed_genres: tastes.genres || [],
      }) };
  try {
    const data = await api.post(kind === 'wave' ? '/api/ywave/start' : '/api/wave/start',
      { ...request, ...seed, exclude });
    if (seq !== revision) return;
    if (generation !== state.playGeneration) {
      source = previous || kind;
      paintHeader();
      status('');
      return;
    }
    const tracks = fresh(data, exclude);
    if (!tracks.length) throw new Error('Нет новых треков. Попробуйте изменить настройки.');
    Object.assign(station, {
      tracks, exclude, seed, filters: prefs, mode: chosen, loading: false,
      exhausted: Boolean(data.exhausted), sessionId: data.session_id || data.sessionId,
      batchId: data.batch_id,
    });
    committed = kind;
    status('');
    appendRows(station, 0);
    setQueueSource(kind === 'wave' ? 'ywave' : 'wave');
    actions.playTrack(tracks[0], tracks, 0);
    return data;
  } catch (error) {
    if (seq !== revision) return;
    if (previous) source = previous;
    paintHeader();
    status(error.message);
    toast(error.message, 'error');
    if (fullscreen && !state.current && state.view === 'now') history.back();
  } finally {
    if (seq === revision) {
      station.loading = false;
      $('[data-action=wave-refresh]').disabled = false;
      tabs.removeAttribute('aria-busy');
      tabs.hidden = !['ywave','wave'].includes(currentQueueSource);
    }
  }
}

async function more(kind, count) {
  const station = stations[kind];
  if (station.loading || station.exhausted || kind !== source) return [];
  if (kind === 'wave' && !state.yandex.signed_in) return [];
  const seq = revision;
  station.loading = true;
  const ids = station.tracks.map(t => String(t.id));
  const params = kind === 'wave'
    ? { session_id: station.sessionId, queue: ids.slice(-50), seen: ids, want: count }
    : { mode: station.mode, played: station.tracks.map(trackKey), count, ...tideOptions(station.filters), ...station.seed };
  try {
    const data = await api.post(kind === 'wave' ? '/api/ywave/next' : '/api/wave/more',
      { ...params, exclude: station.exclude });
    if (seq !== revision || currentQueueSource !== (kind === 'wave' ? 'ywave' : 'wave')) return [];
    const offset = station.tracks.length;
    const tracks = fresh(data, [...station.exclude, ...station.tracks.map(trackKey)]);
    station.exhausted = !tracks.length || Boolean(data.exhausted);
    station.batchId = data.batch_id || station.batchId;
    station.tracks.push(...tracks);
    appendRows(station, offset);
    if (!tracks.length) status('Подбор закончился. Обновите его или измените настройки.');
    return tracks;
  } catch (error) {
    if (seq === revision) status(error.message);
    return [];
  } finally {
    if (seq === revision) station.loading = false;
  }
}
export const extendWave = (count = 3) => more('tide', count);
export const ywaveExtend = () => more('wave', 3);

export function bindStreams() {
  document.addEventListener('aurora:yandex-logout', resetStations);
  document.addEventListener('aurora:account-change', () => {
    if (!state.yandex.signed_in) return;
    dismissLogin?.();
    dismissLogin = null;
    if (source && !$('#station-options').hidden) options(true);
  });
  $('[data-action="wave-from-track"]').onclick = () => waveFromTrack(state.current);
  $('[data-options]').onclick = () => options($('#station-options').hidden);
  document.addEventListener('click', event => {
    if (!$('#station-options').hidden && !event.target.closest('#station-options, [data-options]')) options(false);
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !$('#station-options').hidden) {
      options(false);
      $('[data-options]').focus();
    }
  });
  for (const btn of $$('[data-start]')) btn.onclick = () => {
    const kind = btn.dataset.start;
    if (kind !== source) start(kind, { fullscreen: true });
  };
  $('[data-swap]').onclick = () => start(other());
  $('[data-action="wave-refresh"]').onclick = () => start(source, {seed: current().seed});
}

export function waveFromTrack(track, kind = 'tide') {
  if (!track) return toast('Ничего не играет');
  if (!canStart(kind)) return;
  actions.navigate('wave');
  return start(kind, {seed: {seed_track: track}});
}

export function waveFromArtist(artist) {
  const id = artist?.id ?? artist?.artist_id ?? artist;
  if (!id) return;
  actions.navigate('wave');
  return start('tide', {seed: {seed_artist: { id: String(id).split(':').pop(), name: artist?.name || '' }}});
}

export async function ywaveSend(event, track, playedSeconds = 0) {
  if (!state.yandex.signed_in || !ywaveState.sessionId || !track) return;
  try {
    await api.post('/api/ywave/feedback', {
      session_id: ywaveState.sessionId,
      event,
      track_id: track.id,
      batch_id: ywaveState.batchId,
      total_played_seconds: playedSeconds,
    });
  } catch {
    // Feedback is best effort: losing one event must not break playback.
  }
}
