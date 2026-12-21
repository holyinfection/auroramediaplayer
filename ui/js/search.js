// Search: queries, artists strip and the results list. Track rows come from rows.js.

import { $, $$, debounce, escapeHtml } from './dom.js';
import { hydrateIcons } from './icons.js';
import { toFileUrl } from './fileurl.js';
import { actions } from './actions.js';
import { buildRow } from './rows.js';
import { api, saveLocal, state } from './state.js';

// ---------------------------------------------------------------------------
// search
// ---------------------------------------------------------------------------
// The in-flight search, so a new one can cancel it. Kept next to the search
// code's other module state rather than inside runSearch, which would lose it
// between calls.
let searchAbort = null;

async function runSearch(text, { push = true, replace = false } = {}) {
  const host = $('[data-search-results]');
  const hint = $('[data-search-hint]');
  if (!host) return;
  if (hint) hint.hidden = true;
  state.query = text || '';
  if (state.view !== 'search') actions.navigate('search', { query: state.query }, { push });
  else actions.navigate('search', { query: state.query }, { push, replace });
  if (!text) {
    searchAbort?.abort();
    searchAbort = null;
    host.innerHTML = '<div class="hint">Введите запрос — результаты придут из выбранного источника.</div>';
    return;
  }
  // A streamed search keeps writing for a couple of seconds. Without this, every
  // keystroke started another stream into the SAME list, so rows from an older
  // query were appended after the newer one had already repainted the list —
  // which is what showed the same track twice, and also showed results for a
  // query the user had already replaced.
  searchAbort?.abort();
  const controller = new AbortController();
  searchAbort = controller;
  const signal = controller.signal;

  host.innerHTML = '<div class="hint">Ищу…</div>';

  const source = state.searchSource;
  try {
    if (source === 'yandex') {
      const data = await api.get('/api/yandex/search', { q: text });
      if (signal.aborted) return;
      const tracks = data.tracks || [];
      state.results = tracks;
      paintSearchArtists(data.artists || []);
      paintSearchResults(tracks);
      return;
    }

    // SoundCloud and YouTube answer with a stream, so the rows appear one by
    // one instead of the window sitting on "Ищу…" until the last track.
    const tracks = [];
    const seen = new Set();
    let painted = false;
    await api.stream(
      '/api/search/stream',
      { q: text, source },
      (item) => {
        // A newer search owns the list now; drop this stream's late rows.
        if (signal.aborted) return;
        if (item?.error) throw new Error(item.error);
        const key = item?.id ? `${item.source || source}:${item.id}` : item?.url;
        if (key) {
          if (seen.has(key)) return;   // the same track twice is never wanted
          seen.add(key);
        }
        if (!painted) {
          host.innerHTML = '';
          painted = true;
        }
        tracks.push(item);
        state.results = tracks;
        appendSearchRow(item, tracks);
      },
      { signal },
    );
    if (signal.aborted) return;
    if (!tracks.length) {
      state.results = [];
      paintEmptySearch();
    }
  } catch (err) {
    if (signal.aborted || err?.name === 'AbortError') return;  // superseded, not a failure
    host.innerHTML = `<div class="hint">${escapeHtml(err.message)}</div>`;
  } finally {
    if (searchAbort === controller) searchAbort = null;
  }
}

/**
 * Add one result row to the end of the search list.
 *
 * The rows are built with the same builder the finished list uses, so the last
 * row looks no different from the first; only the timing changes.
 */
function appendSearchRow(track, tracks) {
  const host = $('[data-search-results]');
  if (!host) return;
  const row = buildRow(track, tracks.length - 1, tracks);
  host.appendChild(row);
  hydrateIcons(row);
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
    card.dataset.artistId = String(artist.id ?? '');
    card.innerHTML = `
      <span class="artist-chip__av" data-cover><img src="${escapeHtml(toFileUrl(artist.cover || ''))}" alt="" loading="lazy" /></span>
      <span class="artist-chip__name">${escapeHtml(artist.name)}</span>
    `;
    card.addEventListener('click', () => actions.openArtist(artist.id));
    host.appendChild(card);
  });
}


const SEARCH_SOURCES = ['yandex', 'soundcloud', 'youtube'];
const SEARCH_SOURCE_LABEL = { yandex: 'Яндекс Музыку', soundcloud: 'SoundCloud', youtube: 'YouTube Music' };

/** Select a source in the segmented switcher, persist it and, if there is a
 *  query, search it. Shared by the header buttons and by the empty-state
 *  "try another source" action so both stay in step. */
function chooseSearchSource(source) {
  if (!SEARCH_SOURCES.includes(source)) return;
  $$('[data-search-segs] .searchsources__btn').forEach((s) => {
    const on = s.dataset.source === source;
    s.classList.toggle('is-active', on);
    s.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  state.searchSource = source;
  saveLocal();
  const query = ($('[data-search-input]')?.value.trim()) || (state.query || '').trim();
  if (query) runSearch(query);
}

/** Empty result set (SPEC_03 V-13): say so and offer the next source instead
 *  of leaving a dead end. The button picks the next source in the same order
 *  as the header switcher and reruns the current query there. */
function paintEmptySearch() {
  const host = $('[data-search-results]');
  if (!host) return;
  const current = SEARCH_SOURCES.includes(state.searchSource) ? state.searchSource : SEARCH_SOURCES[0];
  const next = SEARCH_SOURCES[(SEARCH_SOURCES.indexOf(current) + 1) % SEARCH_SOURCES.length];
  host.innerHTML = `
    <div class="search-empty">
      <span class="search-empty__icon" data-icon="search"></span>
      <span class="search-empty__title">В этом источнике ничего не нашлось</span>
      <span class="search-empty__text">Попробуйте поискать тот же запрос на другой площадке — она может знать этот трек.</span>
      <button class="btn" data-action="search-next-source" data-search-source="${next}">
        <span data-icon="refresh"></span><span>Попробовать ${SEARCH_SOURCE_LABEL[next]}</span>
      </button>
    </div>`;
  hydrateIcons(host);
  host.querySelector('[data-action="search-next-source"]')?.addEventListener('click', () => {
    chooseSearchSource(next);
  });
}

function paintSearchResults(tracks) {
  const host = $('[data-search-results]');
  if (!host) return;
  host.innerHTML = '';
  if (!tracks.length) {
    paintEmptySearch();
    return;
  }
  const frag = document.createDocumentFragment();
  tracks.forEach((track, index) => frag.appendChild(buildRow(track, index, tracks)));
  host.appendChild(frag);
  hydrateIcons(host);
}

// Wires this feature's DOM handlers (called once from app.js bindUi).
export function bindSearch() {
  $('[data-search-form]')?.addEventListener('submit', (event) => {
    event.preventDefault();
    runSearch($('[data-search-input]').value.trim());
  });
  $('[data-search-input]')?.addEventListener('input', debounce((event) => {
    // Typing updates the URL in place; it must not push one entry per pause.
    if (event.target.value.trim().length >= 2) runSearch(event.target.value.trim(), { push: false, replace: true });
  }, 420));

  // The source switcher is now three brand marks rather than three words, so
  // the selector follows the button class and each button keeps aria-selected
  // in step with what it looks like.
  const sourceButtons = () => $$('[data-search-segs] .searchsources__btn');
  sourceButtons().forEach((node) => {
    node.addEventListener('click', () => chooseSearchSource(node.dataset.source));
  });

  // The suggestion chips under the empty search tab run a real search: they
  // are shortcuts for a first query, not decoration.
  $$('[data-suggest]').forEach((node) => {
    node.addEventListener('click', () => {
      const input = $('[data-search-input]');
      if (input) input.value = node.dataset.suggest;
      runSearch(node.dataset.suggest, { push: true });
    });
  });
}

// buildRow moved to rows.js; still re-exported here so old imports keep working.
export { buildRow } from './rows.js';

export { searchAbort, runSearch, appendSearchRow, paintSearchArtists, paintSearchResults };
