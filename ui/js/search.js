// Search: queries, artists strip and the results list. Track rows come from rows.js.

import { $, $$, escapeHtml } from './dom.js';
import { findArtist, normalizeArtist, portrait, relatedArtists } from './artist-discovery.js';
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
let typingTimer;

async function runSearch(text, { push = true, replace = false } = {}) {
  const host = $('[data-search-results]');
  const hint = $('[data-search-hint]');
  if (!host) return;
  clearTimeout(typingTimer);
  if (hint) hint.hidden = Boolean(text);
  paintSearchArtists([]);
  state.results = [];
  state.query = text || '';
  if (state.view !== 'search') actions.navigate('search', { query: state.query }, { push });
  else actions.navigate('search', { query: state.query }, { push, replace });
  if (!text) {
    searchAbort?.abort();
    searchAbort = null;
    host.replaceChildren();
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
  paintSearchSource(source);
  state.searchSource = source;
  saveLocal();
  const query = $('[data-search-input]').value.trim();
  if (query) runSearch(query);
}

function paintSearchSource(source) {
  $$('[data-search-segs] .searchsources__btn').forEach((s) => {
    const on = s.dataset.source === source;
    s.tabIndex = on ? 0 : -1;
    s.classList.toggle('is-active', on);
    s.setAttribute('aria-selected', on ? 'true' : 'false');
  });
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
      <span class="search-empty__title">Ничего не найдено</span>
      <span class="search-empty__text">Проверьте название или выберите другой источник</span>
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

const DEFAULT_ARTISTS = ['kizaru', 'onda andar', 'morgenshtern', 'платина', 'lil peep', 'sorrow'];

// Render names immediately. A missing photo or an offline catalogue must
// never prevent a search, including searches on the other two services.
function artistShelf(title, artists) {
  const shelf = document.createElement('section');
  const heading = document.createElement('h3');
  heading.textContent = title;
  const grid = document.createElement('div');
  grid.className = 'suggestions__grid';
  for (const artist of artists) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.suggest = artist.name;
    button.title = artist.name;
    const label = document.createElement('span');
    label.textContent = artist.name;
    button.append(label);
    grid.append(button);
    if (artist.cover) button.prepend(portrait(artist));
    else if (state.yandex.signed_in) findArtist(artist.name).then((hit) => {
      if (hit?.cover && button.isConnected) button.prepend(portrait(hit));
    });
  }
  shelf.append(heading, grid);
  return shelf;
}

async function paintSuggestions() {
  const host = $('[data-search-hint]');
  const names = new Set();
  const ids = new Set();
  function take(artist) {
    if (!artist?.name || artist.name === artist.id) return false;
    const key = artist.name.trim().toLowerCase();
    if (names.has(key) || (artist.id && ids.has(artist.id))) return false;
    names.add(key);
    if (artist.id) ids.add(artist.id);
    return true;
  }
  const picked = (state.waveSeeds?.artists || []).map(normalizeArtist).filter(take);
  host.replaceChildren();
  if (picked.length) {
    const shelf = artistShelf('Ваш выбор', picked);
    host.append(shelf);
    // Mix neighbours by rank so the first selected artist cannot fill the row.
    const groups = !state.yandex.signed_in ? [] : await Promise.all(picked.slice(0, 6).map((a) => relatedArtists([a.name], 6, a.id)));
    if (!shelf.isConnected) return;
    const related = [];
    for (let rank = 0; rank < 6 && related.length < 6; rank++) {
      for (const group of groups) {
        if (take(group[rank])) related.push(group[rank]);
        if (related.length === 6) break;
      }
    }
    if (related.length) {
      host.append(artistShelf('Похожие исполнители', related));
      return;
    }
  }
  const defaults = DEFAULT_ARTISTS.map((name) => ({ name })).filter(take);
  if (defaults.length) host.append(artistShelf('Что послушать', defaults));
}

// Wires this feature's DOM handlers (called once from app.js bindUi).
export function bindSearch() {
  const input = $('[data-search-input]');
  $('[data-search-form]').addEventListener('submit', (event) => {
    event.preventDefault();
    runSearch(input.value.trim());
  });
  input.addEventListener('input', () => {
    clearTimeout(typingTimer);
    const query = input.value.trim();
    if (query.length < 2) {
      runSearch('', { push: false });
    } else {
      typingTimer = setTimeout(() => {
        if (state.view === 'search' && input.value.trim() === query) {
          runSearch(query, { push: false, replace: true });
        }
      }, 420);
    }
  });
  $('[data-search-clear]').addEventListener('click', () => {
    input.value = '';
    runSearch('');
    input.focus();
  });

  paintSearchSource(state.searchSource);
  const buttons = $$('[data-search-segs] .searchsources__btn');
  buttons.forEach((node, index) => {
    node.addEventListener('click', () => chooseSearchSource(node.dataset.source));
    node.addEventListener('keydown', (event) => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const offset = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
      if (!offset) return;
      event.preventDefault();
      const next = buttons[(index + offset + buttons.length) % buttons.length];
      next.focus();
      chooseSearchSource(next.dataset.source);
    });
  });

  $('[data-search-hint]').addEventListener('click', (event) => {
    const button = event.target.closest('[data-suggest]');
    if (!button) return;
    input.value = button.dataset.suggest;
    runSearch(input.value);
  });
  document.addEventListener('aurora:taste-change', paintSuggestions);
  paintSuggestions();
}

// buildRow moved to rows.js; still re-exported here so old imports keep working.
export { buildRow } from './rows.js';

export { searchAbort, runSearch, appendSearchRow, paintSearchArtists, paintSearchResults };
