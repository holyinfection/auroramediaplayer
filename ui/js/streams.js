// Streams: the local wave, Yandex wave and the home source switcher.

import { $, $$, escapeHtml } from './dom.js';
import { actions } from './actions.js';
import { hydrateIcons, icon } from './icons.js';
import { renderTransport } from './now.js';
import { buildRow } from './rows.js';
import { api, setQueueSource, settings, state, trackKey } from './state.js';
import { plural, toast } from './ui.js';

/** The four stations of the «Поток» tab (SPEC_04 §1.1). */
const WAVE_MODES = ['main', 'unknown', 'deeper', 'familiar'];
/** Values the service accepts for the vibe and language filters. */
const WAVE_FILTER_VALUES = {
  mood: ['any', 'active', 'calm', 'sad'],
  language: ['any', 'ru', 'foreign'],
};
const WAVE_FILTER_DEFAULTS = { mood: 'any', language: 'any', include_soundcloud: false };
/** Old station ids may still arrive from a stored state; map them forward. */
const WAVE_MODE_ALIASES = { discover: 'unknown', deep: 'deeper' };

/** The cards the service names, with a local fallback that keeps the tab usable. */
const WAVE_FALLBACK = [
  { id: 'main', title: 'Стандарт', emoji: '✨', note: 'Смесь знакомого и нового — то, что подходит вам сейчас', tone: 'mix' },
  { id: 'unknown', title: 'Незнакомое', emoji: '🔍', note: 'Похожие исполнители, которых у вас ещё не было', tone: 'new' },
  { id: 'deeper', title: 'Глубже', emoji: '📚', note: 'Ваши исполнители, но не те треки, что вы слушаете', tone: 'deep' },
  { id: 'familiar', title: 'Знакомое', emoji: '❤️', note: 'Только то, что вы уже любите', tone: 'known' },
];

/**
 * The station the listener is on and the tastes shaping it. Transport reads
 * mode/exhausted/loading from here, so those fields are part of the contract.
 */
export const waveState = {
  mode: null, // 'main' | 'unknown' | 'deeper' | 'familiar' | null
  exhausted: false,
  sessionId: null,
  filters: { ...WAVE_FILTER_DEFAULTS },
  // Not in the spec's short shape, but the endpoint for «more» needs them.
  played: [],
  loading: false,
  // The seed of the station: a wave opened from one track or artist keeps it
  // for every later batch, filter change and refresh, so the station stays
  // «by this song» instead of drifting back to the onboarding tastes.
  seed: null, // { seed_track } | { seed_artist }
};

/** Only known filters with known values ever reach waveState. */
function waveFiltersNext(raw) {
  const out = { ...WAVE_FILTER_DEFAULTS };
  if (!raw || typeof raw !== 'object') return out;
  for (const name of ['mood', 'language']) {
    if (WAVE_FILTER_VALUES[name].includes(String(raw[name]))) out[name] = String(raw[name]);
  }
  if ('include_soundcloud' in raw) out.include_soundcloud = Boolean(raw.include_soundcloud);
  return out;
}

/** Bumps on every start: answers for a station the listener already left are dropped. */
let waveStartSeq = 0;
let waveFilterSeq = 0;
/** Bumps on every choice of station or filter, so a slow state read cannot undo it. */
let waveRevision = 0;

/** The wave tab: four stations grown from the liked artists. */
export async function loadWaves() {
  const host = $('[data-wave-list]');
  // The service remembers the last station and its filters. A failed request
  // must not block the cards: the defaults below are a usable tab on their own.
  let waves = [];
  const revision = waveRevision;
  try {
    const [saved, listed] = await Promise.all([
      api.get('/api/wave/state'),
      api.get('/api/wave/list').catch(() => null),
    ]);
    // The listener may have picked a station or a filter while the read was
    // in flight; that fresher choice wins over the stored one.
    if (revision === waveRevision) {
      waveState.mode = WAVE_MODES.includes(saved?.mode) ? saved.mode : 'main';
      waveState.sessionId = saved?.sessionId || '';
      // The stored station is resumed with its own seed, if it had one.
      waveState.filters = waveFiltersNext(saved?.filters);
      waveState.seed = saved?.seed || null;
      waveState.exhausted = Boolean(saved?.exhausted);
    }
    waves = Array.isArray(listed?.waves) ? listed.waves : [];
  } catch {
    if (revision === waveRevision) {
      if (!WAVE_MODES.includes(waveState.mode)) waveState.mode = 'main';
      waveState.filters = waveFiltersNext(waveState.filters);
    }
  }
  if (host) {
    if (!waves.length) waves = WAVE_FALLBACK;
    host.innerHTML = '';
    waves.forEach((wave) => {
      const id = WAVE_MODE_ALIASES[wave.id] || wave.id;
      if (!WAVE_MODES.includes(id)) return;
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'wave-card';
      card.dataset.station = id;
      if (wave.tone) card.dataset.tone = wave.tone;
      const mark = wave.emoji
        ? `<span class="wave-card__emoji" aria-hidden="true">${escapeHtml(wave.emoji)}</span>`
        : icon('wave');
      card.innerHTML = `
        <span class="wave-card__glow" aria-hidden="true"></span>
        <span class="wave-card__mark">${mark}</span>
        <span class="wave-card__title">${escapeHtml(wave.title)}</span>
        <span class="wave-card__note">${escapeHtml(wave.note || '')}</span>
        <span class="wave-card__go">${icon('chevronRight')}</span>
      `;
      card.addEventListener('click', () => startWave(id));
      host.appendChild(card);
    });
    hydrateIcons(host);
  }
  paintWaveCards();
}

/** Mark the chosen station, and bring the filter chips in line with the state. */
export function paintWaveCards() {
  $$('[data-station]').forEach((card) => {
    const active = card.dataset.station === waveState.mode;
    card.classList.toggle('is-active', active);
    card.setAttribute('aria-pressed', String(active));
  });
  paintWaveFilters();
}

/** Reflect waveState.filters on the chips inside the «Поток» panel. */
function paintWaveFilters() {
  const filters = waveFiltersNext(waveState.filters);
  $$('[data-wave-filters] [data-filter]').forEach((chip) => {
    const name = chip.dataset.filter;
    let on = false;
    if (name === 'include_soundcloud') on = String(Boolean(filters.include_soundcloud)) === String(chip.dataset.value);
    else if (WAVE_FILTER_VALUES[name]) on = String(filters[name]) === String(chip.dataset.value);
    chip.setAttribute('aria-pressed', String(on));
  });
}

/** Start a station and show what it picked. */
export async function startWave(mode = 'main', options = {}) {
  const wanted = WAVE_MODE_ALIASES[mode] || mode;
  if (!WAVE_MODES.includes(wanted)) return;
  const seq = ++waveStartSeq;
  waveRevision += 1;
  const list = $('[data-wave-list]');
  const result = $('[data-wave-result]');
  const station = $('[data-wave-station]');
  waveState.mode = wanted;
  waveState.exhausted = false;
  waveState.sessionId = '';
  waveState.played = [];
  // Nothing may top up the old station while the new one is being built.
  waveState.loading = true;
  state.buffering = true;
  renderTransport();
  paintWaveCards();
  const active = $(`.wave-card[data-station="${wanted}"]`);
  if (active) active.classList.add('is-loading');
  try {
    const seeds = state.waveSeeds || settings?.waveSeeds || {};
    // Three at a time, with a top-up two tracks early, so a station never
    // stalls waiting for a batch.
    // A wave from one track or artist replaces the default taste seeds: the
    // backend prefers an explicit seed over seed_artists, and sending both
    // would bring the onboarding genres back into a one-song station.
    const seeded = options && typeof options === 'object'
      ? (options.seed_track ? 'seed_track' : options.seed_artist ? 'seed_artist' : '')
      : '';
    waveState.seed = seeded ? { [seeded]: options[seeded] } : null;
    const request = seeded
      ? { mode: wanted, count: 3, [seeded]: options[seeded], filters: waveState.filters }
      : {
          mode: wanted,
          count: 3,
          seed_artists: seeds.artists || [],
          seed_genres: seeds.genres || [],
          filters: waveState.filters,
        };
    const data = await api.post('/api/wave/start', request);
    // A second click already opened another station: this answer is stale.
    if (seq !== waveStartSeq) return;
    waveState.sessionId = data?.sessionId || data?.session_id || '';
    waveState.filters = waveFiltersNext(data?.filters || waveState.filters);
    waveState.exhausted = Boolean(data?.exhausted);
    paintWaveCards();
    const tracks = Array.isArray(data?.tracks) ? data.tracks : [];
    if (!tracks.length) {
      // Nothing to play from this station with these filters: say so instead
      // of leaving transport buffering, and stop the top-up loop asking again.
      waveState.exhausted = true;
      waveState.loading = false;
      state.buffering = false;
      renderTransport();
      toast('Ничего не нашлось — попробуйте другую станцию или другой фильтр');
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
      // Name the station by what actually shaped it: the artist graph. The
      // genre is a weight inside the ranking, not the thing being searched, so
      // putting "rap" in the header would advertise the wrong mechanism.
      const title = data?.title || WAVE_FALLBACK.find((wave) => wave.id === wanted)?.title || 'Поток';
      const artists = Number(data?.artists) || 0;
      station.textContent = artists
        ? `${title} · ${artists} ${plural(artists, 'исполнитель', 'исполнителя', 'исполнителей')}`
        : title;
      // The hint is the shared header's subtitle now. Keep it to one line and
      // show the result again next time the user looks at the tide.
      pendingStationHint = station.textContent;
    }
    if (list) list.hidden = false;
    setQueueSource('wave');
    waveState.loading = false;
    state.buffering = false;
    renderTransport();
    // A station starts playing straight away; that is what it is for.
    actions.playTrack(tracks[0], tracks, 0);
    return data;
  } catch (error) {
    if (seq !== waveStartSeq) return;
    waveState.loading = false;
    state.buffering = false;
    renderTransport();
    toast(`Поток не собрался: ${error?.message || error}`, 'error');
  } finally {
    if (seq === waveStartSeq) {
      waveState.loading = false;
      $$('.wave-card.is-loading').forEach((card) => card.classList.remove('is-loading'));
    }
  }
}

/**
 * Save one vibe/language (or the rare SoundCloud) preference and rebuild the
 * current station with it (SPEC_04 §4.1). Returns true when it was applied.
 */
export async function setWaveFilter(filterName, value) {
  let next;
  if (filterName === 'include_soundcloud') next = Boolean(value);
  else if (WAVE_FILTER_VALUES[filterName]) next = String(value);
  else return false;
  if (WAVE_FILTER_VALUES[filterName] && !WAVE_FILTER_VALUES[filterName].includes(next)) return false;
  const previous = waveFiltersNext(waveState.filters);
  if (previous[filterName] === next) return false;
  const seq = ++waveFilterSeq;
  waveRevision += 1;
  waveState.filters = { ...previous, [filterName]: next };
  paintWaveCards();
  try {
    const data = await api.post('/api/wave/filters', { filters: waveState.filters });
    if (seq !== waveFilterSeq) return false;
    waveState.filters = waveFiltersNext(data?.filters || waveState.filters);
    paintWaveCards();
    // Mood, language and the SoundCloud share are applied when a batch is
    // built, so a changed filter has to reopen the station to be heard.
    // A station opened from a track or an artist keeps its seed.
    await startWave(waveState.mode || 'main', { ...(waveState.seed || {}) });
    return true;
  } catch (error) {
    if (seq !== waveFilterSeq) return false;
    waveState.filters = previous;
    paintWaveCards();
    toast(`Не удалось применить фильтр: ${error?.message || error}`, 'error');
    return false;
  }
}

/** SoundCloud is a rare seasoning of the station: about a tenth of the picks. */
export async function setWaveSoundCloud(enabled) {
  return setWaveFilter('include_soundcloud', Boolean(enabled));
}

/**
 * Ask the station for its next batch and append it to the queue.
 *
 * A station is endless, so this is what runs when the queue nears its end
 * instead of wrapping back to the first track.
 */
async function extendWave(count = 3) {
  if (!waveState.mode || waveState.exhausted || waveState.loading) return [];
  waveState.loading = true;
  const mode = waveState.mode;
  const startSeq = waveStartSeq;
  try {
    const data = await api.post('/api/wave/more', {
      mode,
      played: waveState.played.slice(-200),
      count,
      // The station's own seed goes with every top-up; the backend remembers
      // it too, so a client that only sends `played` gets the same station.
      ...(waveState.seed || {}),
    });
    // A filter change or another station replaced this session mid-request.
    if (startSeq !== waveStartSeq) return [];
    const known = new Set(waveState.played);
    // The service already avoids what it was told about, but a duplicate here
    // would still cost a queue slot, so it is dropped a second time.
    const tracks = (data.tracks || []).filter(
      (track) => track && track.id && !known.has(trackKey(track)),
    );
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
    if (startSeq === waveStartSeq) waveState.exhausted = true;
    return [];
  } finally {
    // A stale request must not clear the loading flag of its replacement.
    if (startSeq === waveStartSeq) waveState.loading = false;
  }
}
// ------------------------------------------------------------ yandex wave
// Yandex's own endless station. Unlike the tide above, nothing here is scored
// locally: the session lives on Yandex's side, and the only way to shape it is
// to send feedback. That is why every action here reports back.
const ywaveState = {
  sessionId: null,
  batchId: null,
  tracks: [],
  playing: false,
  loading: false,
  started: false,
};

/** Which of the two stations the home tab is showing. */
let homeSource = 'tide';

// Subtitle of the tide tab. A started station temporarily writes its own name
// into the same line; this is what the line goes back to when the user leaves
// that tab and comes back.
const TIDE_HINT = 'бесконечный поток по вашим исполнителям';
const WAVE_HINT = 'персональный поток Яндекса';
let pendingStationHint = '';

/**
 * Show one of the two home stations in the single compact header (V-14):
 * the title and subtitle on the left follow the tab, the switch marks the
 * active tab, and only the active station's action stays in the header —
 * «Обновить подбор» for the tide, «Включить волну» for Yandex's wave.
 */
function paintHomeSource() {
  const isWave = homeSource === 'wave';
  $$('[data-home-source]').forEach((btn) => {
    const active = (btn.dataset.homeSource === 'wave') === isWave;
    btn.setAttribute('aria-selected', String(active));
    // Roving tabindex for the tablist: Tab reaches the active tab only, the
    // arrow keys walk between the two.
    btn.tabIndex = active ? 0 : -1;
  });
  $$('[data-home-panel]').forEach((panel) => {
    panel.hidden = panel.dataset.homePanel !== homeSource;
  });
  const title = $('[data-home-title]');
  if (title) title.textContent = isWave ? 'Моя волна' : 'Поток';
  const hint = $('[data-wave-station]');
  if (hint) hint.textContent = isWave ? WAVE_HINT : (pendingStationHint || TIDE_HINT);
  $$('.home-head__actions [data-action]').forEach((btn) => {
    const action = btn.dataset.action;
    if (action === 'wave-refresh') btn.hidden = isWave;
    else if (action === 'ywave-start') btn.hidden = !isWave;
  });
}

/** The three pickers, read as one settings object. */
function ywaveSettings() {
  return {
    diversity: $('[data-ywave-diversity]')?.value || '',
    mood: $('[data-ywave-mood]')?.value || '',
    language: $('[data-ywave-language]')?.value || '',
  };
}

function ywaveSetState(message, tone = '') {
  const box = $('[data-ywave-state]');
  if (!box) return;
  if (!message) {
    box.hidden = true;
    box.textContent = '';
    box.removeAttribute('data-tone');
    return;
  }
  box.hidden = false;
  box.textContent = message;
  if (tone) box.setAttribute('data-tone', tone);
  else box.removeAttribute('data-tone');
}

/** Draw the batch of tracks the wave handed us. */
function ywavePaint() {
  const host = $('[data-ywave-list]');
  if (!host) return;
  host.innerHTML = '';
  if (!ywaveState.tracks.length) return;
  const frag = document.createDocumentFragment();

  // The strip names the track the wave is on right now. The old three-button
  // feedback plate (like / dislike / skip) was removed in SPEC_03 V-14: the
  // station's own next/prev and the playlist like already cover two of those
  // events, and only one taste signal — dislike — still needs a home here.
  const now = document.createElement('div');
  now.className = 'ywave__now';
  const first = ywaveState.tracks[0];
  now.innerHTML = `
    <span class="ywave__now-mark">
      <span class="ywave__pulse" aria-hidden="true"><i></i><i></i><i></i></span>
    </span>
    <span class="ywave__now-copy">
      <span class="ywave__now-title">${escapeHtml(first.title)}</span>
      <span class="ywave__now-note">${escapeHtml(first.artist)}</span>
    </span>
    <span class="ywave__now-actions">
      <button class="iconbtn iconbtn--sm" data-ywave-dislike aria-pressed="false" aria-label="Не нравится трек" title="Не нравится">
        ${icon('thumbDown')}
      </button>
    </span>`;
  frag.appendChild(now);

  ywaveState.tracks.forEach((track, index) => {
    // The first track is already shown in the strip above, so repeating it as
    // the first row read as a duplicate rather than as a list.
    if (index === 0) return;
    frag.appendChild(buildRow(track, index, ywaveState.tracks));
  });
  host.appendChild(frag);
  hydrateIcons(host);
}

/**
 * The queue the wave endpoint expects: bare numeric ids, most recent last.
 *
 * `trackKey` is not this. It returns "yandex:12345", which is right for
 * comparing tracks on our side and wrong for the API — Yandex does not
 * recognise it, so it silently ignored the whole queue and started handing
 * back tracks that had already played. Measured: 10 duplicates in 35 tracks
 * without a usable queue, 0 with one.
 */
function ywaveQueue() {
  return ywaveState.tracks
    .map((track) => String(track.id || ''))
    .filter(Boolean)
    .slice(-50);
}

/** Open a wave session from scratch with the current pickers. */
async function ywaveStart() {
  if (ywaveState.loading) return;
  ywaveState.loading = true;
  ywaveSetState('Открываю волну…');
  const host = $('[data-ywave-list]');
  if (host) host.innerHTML = '';
  try {
    const settings = ywaveSettings();
    // Tracks already played this session go in as `queue`, so restarting does
    // not open with the same song again.
    const data = await api.post('/api/ywave/start', { ...settings, queue: ywaveQueue() });
    const tracks = data.tracks || [];
    if (!tracks.length) {
      ywaveSetState('Яндекс не вернул ни одного трека. Попробуйте другие настройки.', 'bad');
      return;
    }
    ywaveState.sessionId = data.session_id;
    ywaveState.batchId = data.batch_id;
    ywaveState.tracks = tracks;
    ywaveState.started = true;
    ywaveSetState('');
    ywavePaint();
    setQueueSource('ywave');
    actions.playTrack(tracks[0], tracks, 0);
    // reportTrackStart in playback.js sends trackStarted once the stream really plays.
  } catch (error) {
    const text = String(error.message || '');
    ywaveSetState(
      text.includes('войти') || text.includes('401')
        ? 'Волна требует входа в Яндекс Музыку. Войдите в настройках.'
        : `Волна не открылась: ${text}`,
      'bad',
    );
  } finally {
    ywaveState.loading = false;
  }
}

/**
 * Ask the station for three more tracks.
 *
 * `seen` covers the whole session, so a track already played is never accepted
 * twice even when Yandex offers it again. The service retries on its own side;
 * this is the second guard, and the one that knows what the interface has shown.
 */
async function ywaveExtend() {
  if (!ywaveState.sessionId || ywaveState.loading) return [];
  ywaveState.loading = true;
  try {
    const known = new Set(ywaveState.tracks.map((t) => String(t.id)));
    const data = await api.post('/api/ywave/next', {
      session_id: ywaveState.sessionId,
      queue: ywaveQueue(),
      seen: [...known],
      want: 3,
    });
    const tracks = (data.tracks || []).filter((t) => !known.has(String(t.id)));
    if (!tracks.length) {
      ywaveSetState('Волна закончилась. Нажмите «Включить волну», чтобы начать заново.');
      return [];
    }
    ywaveState.batchId = data.batch_id || ywaveState.batchId;
    ywaveState.tracks = ywaveState.tracks.concat(tracks);
    return tracks;
  } catch (error) {
    ywaveSetState(`Не удалось продолжить волну: ${error.message}`, 'bad');
    return [];
  } finally {
    ywaveState.loading = false;
  }
}

/** Report one event back to the station. */
async function ywaveSend(event, track, playedSeconds = 0) {
  if (!ywaveState.sessionId || !track) return;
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

// Wires this feature's DOM handlers (called once from app.js bindUi).
export function bindStreams() {
  // wave
  $('[data-action="wave-refresh"]')?.addEventListener('click', () => {
    // Refresh rebuilds the same station: its track/artist seed survives.
    startWave(waveState.mode || 'main', { ...(waveState.seed || {}) });
  });

  // home tab: the tide and Yandex's wave share one header and one page
  $$('[data-home-source]').forEach((btn) => {
    btn.addEventListener('click', () => {
      homeSource = btn.dataset.homeSource === 'wave' ? 'wave' : 'tide';
      paintHomeSource();
    });
    btn.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight'
        && event.key !== 'Home' && event.key !== 'End') return;
      event.preventDefault();
      const tabs = $$('[data-home-source]');
      const index = tabs.indexOf(btn);
      let next = index;
      if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length;
      else if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
      else if (event.key === 'Home') next = 0;
      else next = tabs.length - 1;
      const target = tabs[next];
      if (!target) return;
      homeSource = target.dataset.homeSource === 'wave' ? 'wave' : 'tide';
      paintHomeSource();
      target.focus();
    });
  });
  // Vibe/language chips: remember the choice and rebuild the station with it.
  $('[data-wave-filters]')?.addEventListener('click', (event) => {
    const chip = event.target.closest('[data-filter]');
    if (!chip) return;
    if (chip.dataset.filter === 'include_soundcloud') {
      setWaveSoundCloud(chip.getAttribute('aria-pressed') !== 'true');
      return;
    }
    setWaveFilter(chip.dataset.filter, chip.dataset.value || '');
  });
  // The shared header always starts on the tide's state.
  paintHomeSource();
  paintWaveCards();

  $('[data-action="ywave-start"]')?.addEventListener('click', () => {
    ywaveStart();
  });

  $$('[data-ywave-diversity], [data-ywave-mood], [data-ywave-language]').forEach((select) => {
    select.addEventListener('change', () => {
      // Changing the pickers only takes effect on the next start, so say so
      // rather than silently keeping the old station.
      if (ywaveState.started) ywaveSetState('Настройки применятся при следующем запуске волны.');
    });
  });

  $('[data-ywave-list]')?.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-ywave-dislike]');
    if (!button) return;
    event.preventDefault();
    event.stopPropagation();
    const track = ywaveState.tracks[0];
    if (!track) return;
    const on = button.getAttribute('aria-pressed') === 'true';
    await ywaveSend(on ? 'undislike' : 'dislike', track);
    button.setAttribute('aria-pressed', String(!on));
    button.dataset.on = String(!on);
    toast(on ? 'Убрали отметку' : 'Волна учтёт');
  });
}

/**
 * «Поток по треку»: open the tide and build it around one explicit track.
 * The action hub receives this from rows and the full player.
 */
export async function waveFromTrack(track) {
  if (!track) {
    toast('Ничего не играет');
    return null;
  }
  const seed = typeof track === 'string' ? track : (trackKey(track) || String(track.id ?? ''));
  if (!seed) return null;
  homeSource = 'tide';
  paintHomeSource();
  actions.navigate('wave');
  return startWave(waveState.mode || 'main', { seed_track: seed });
}

/** «Поток по артисту»: build the tide from the artist's own catalogue. */
export async function waveFromArtist(artist) {
  const raw = artist && typeof artist === 'object' ? (artist.id ?? artist.artist_id ?? '') : artist;
  const id = raw === null || raw === undefined ? '' : String(raw).trim().split(':').pop();
  if (!id) return null;
  homeSource = 'tide';
  paintHomeSource();
  actions.navigate('wave');
  return startWave(waveState.mode || 'main', { seed_artist: id });
}

export { extendWave, ywaveState, homeSource, paintHomeSource, ywaveSettings, ywaveSetState, ywavePaint, ywaveQueue, ywaveStart, ywaveExtend, ywaveSend };
