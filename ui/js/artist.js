// Artist page: tracks/albums rails, album grid, full-list mode.

import { $, $$, escapeHtml } from './dom.js';
import { bindArtistFavorites, getFavoriteArtist, paintFavoriteButton } from './artist-favorites.js';
import { actions } from './actions.js';
import { paintArtwork } from './artwork.js';
import { toFileUrl } from './fileurl.js';
import { hydrateIcons } from './icons.js';
import { api, sameTrack, setQueueSource, state, trackKey } from './state.js';
import { buildRow, trackMenuButton } from './rows.js';
import { tracksLabel } from './ui.js';

/** Load and show one artist: popular tracks, new releases and albums. */
async function openArtist(id, { push = true, mode = null } = {}) {
  if (!id) return;
  state.artistId = id;
  state.artist = null;
  paintFavoriteButton();
  state.artistMode = mode;
  // Opening the artist always starts from the rails; a full-list mode, if any,
  // is applied afterwards by openArtistAll.
  resetArtistLayout();
  actions.navigate('artist', { artistId: id, artistMode: mode }, { push });
  const tracksHost = $('[data-artist-tracks]');
  const recentHost = $('[data-artist-recent]');
  const albumsHost = $('[data-artist-albums]');
  const titleNode = $('[data-artist-title]');
  const coverNode = $('[data-artist-cover]');
  if (tracksHost) tracksHost.innerHTML = '<div class="hint">Загружаю…</div>';
  if (recentHost) recentHost.innerHTML = '';
  if (albumsHost) albumsHost.innerHTML = '';
  if (titleNode) titleNode.textContent = '—';
  if (coverNode) {
    coverNode.style.visibility = '';
    coverNode.removeAttribute('src');
  }
  const waveBtn = $('[data-action="wave-from-artist"]');
  if (waveBtn) {
    waveBtn.dataset.artistId = '';
    waveBtn.hidden = true;
  }

  try {
    const data = await api.get(`/api/artist/${encodeURIComponent(id)}`);
    if (state.artistId !== id) return;
    state.artist = { ...data, id };
    paintFavoriteButton();
    if (titleNode) titleNode.textContent = data.name || '';
    if (coverNode && data.cover) coverNode.src = toFileUrl(data.cover);
    const heroWave = $('[data-action="wave-from-artist"]');
    if (heroWave) {
      heroWave.dataset.artistId = String(id);
      heroWave.hidden = false;
      heroWave.setAttribute('aria-label', data.name ? `Поток по артисту ${data.name}` : 'Поток по артисту');
    }

    // The endpoint only carries the popular handful; that is exactly what the
    // rail shows, and the "all tracks" screen fetches the full list separately.
    paintTrackRail(tracksHost, data.tracks || [], 'Треков нет');

    // New releases are already sorted newest-first by the service. Only as
    // many as fit the width are drawn: this rail has no "see all" link, so
    // anything past the visible edge would be unreachable.
    paintCardRail(recentHost, data.recent || [], 'Релизов нет', 'release', { fitOnly: true });

    // Albums: real albums first, biggest first, so the rail reads like a
    // discography rather than the API's arbitrary order.
    const albums = (data.albums || [])
      .slice()
      .sort((a, b) => (b.year || 0) - (a.year || 0))
      .sort((a, b) => (b.track_count || 0) - (a.track_count || 0));
    paintCardRail(albumsHost, albums.slice(0, 12), 'Альбомов нет', 'album');
    requestAnimationFrame(() => refreshRailButtons());

    // A full list needs the data above, so it is applied only once it is here.
    if (mode) openArtistAll(mode, { push: false });
  } catch (error) {
    if (state.artistId !== id) return;
    // Keep saved artists accessible offline and after disconnecting Yandex.
    const saved = getFavoriteArtist(id);
    if (saved) {
      state.artist = saved;
      titleNode.textContent = saved.name;
      if (saved.cover) coverNode.src = toFileUrl(saved.cover);
      paintFavoriteButton();
    }
    if (tracksHost) tracksHost.innerHTML = `<div class="hint">${escapeHtml(error.message)}</div>`;
  }
}

/**
 * Popular tracks as square cards inside the horizontal rail.
 *
 * A card is the whole track: cover, title, then the artists. Clicking it plays
 * the track in the context of the same list, so "next" stays inside the rail.
 */
function paintTrackRail(host, tracks, emptyText) {
  if (!host) return;
  host.innerHTML = '';
  if (!tracks.length) {
    host.innerHTML = `<div class="hint">${emptyText}</div>`;
    return;
  }
  tracks.forEach((track, index) => {
    const card = document.createElement('div');
    card.className = 'tcard';
    card.dataset.track = trackKey(track);
    card.innerHTML = `
      <button class="tcard__main" type="button">
        <span class="tcard__cover" data-cover><img src="${escapeHtml(toFileUrl(track.cover || ''))}" alt="" loading="lazy" /></span>
        <span class="tcard__title">${escapeHtml(track.title || 'Без названия')}</span>
        <span class="tcard__artists">${escapeHtml(track.artist || '')}</span>
      </button>
    `;
    card.classList.toggle('is-active', sameTrack(track, state.current));
    card.append(trackMenuButton(track));
    card.querySelector('.tcard__main').addEventListener('click', () => {
      setQueueSource('library');
      actions.playTrack(track, tracks, index);
    });
    host.appendChild(card);
  });
  hydrateIcons(host);
}

/**
 * Albums and releases share a card shape: cover, title, then a meta line with
 * the artist(s) and the year, plus "Сингл" when the release is one.
 */
function paintCardRail(host, items, emptyText, mode, options = {}) {
  if (!host) return;
  host.innerHTML = '';
  if (!items.length) {
    host.innerHTML = `<div class="hint">${emptyText}</div>`;
    return;
  }

  // "fitOnly" rails show exactly as many cards as the container can hold, so
  // nothing is hidden behind a scroll that has no visible affordance.
  let shown = items;
  if (options.fitOnly) {
    const width = host.parentElement?.clientWidth || 0;
    const card = 168;
    const gap = 16;
    const fit = width ? Math.max(1, Math.floor((width + gap) / (card + gap))) : items.length;
    shown = items.slice(0, fit);
  }

  shown.forEach((item) => {
    const card = document.createElement('button');
    card.className = 'acard';
    const artists = (item.artists || []).join(', ');
    const isSingle = item.kind === 'single';
    const metaBits = [artists, item.year ? String(item.year) : ''].filter(Boolean);
    const badge = mode === 'album' && isSingle ? '<span class="acard__badge">Сингл</span>' : '';
    card.innerHTML = `
      <span class="acard__cover" data-cover>
        <img src="${escapeHtml(toFileUrl(item.cover || ''))}" alt="" loading="lazy" />
        ${badge}
      </span>
      <span class="acard__title">${escapeHtml(item.title || '')}</span>
      <span class="acard__meta">${escapeHtml(metaBits.join(' · '))}</span>
    `;
    card.addEventListener('click', () => openAlbum(item));
    host.appendChild(card);
  });
}

/** Show or hide the rail arrows depending on whether there is room to scroll. */
function refreshRailButtons() {
  $$('.rail').forEach((rail) => {
    const viewport = $('[data-rail-scroll]', rail) || rail.querySelector('.rail__viewport');
    const prev = rail.querySelector('[data-rail-prev]');
    const next = rail.querySelector('[data-rail-next]');
    if (!viewport) return;
    const scrollable = viewport.scrollWidth - viewport.clientWidth > 4;
    const maxScroll = viewport.scrollWidth - viewport.clientWidth;
    if (prev) {
      // A couple of pixels of slack: smooth scrolling rarely lands exactly on
      // zero, and an arrow that never appears at the very start reads as broken.
      prev.hidden = !scrollable || viewport.scrollLeft <= 4;
    }
    if (next) {
      next.hidden = !scrollable || viewport.scrollLeft >= maxScroll - 4;
    }
  });
}

/** Horizontal rail: wheel, drag with the mouse, and the two arrow buttons. */
function bindRail(rail) {
  const viewport = rail.querySelector('.rail__viewport');
  if (!viewport || viewport.dataset.bound === '1') return;
  viewport.dataset.bound = '1';

  // Arrows and the wheel both move by whole cards, so the rail never rests
  // with a half card clipped at the edge. Dragging below is the exception: it
  // follows the cursor freely.
  const cardStep = () => {
    const card = viewport.querySelector('.tcard, .acard');
    const width = card ? card.getBoundingClientRect().width : 168;
    const gap = 16;
    return Math.round(width + gap);
  };

  rail.querySelector('[data-rail-prev]')?.addEventListener('click', () => {
    viewport.scrollBy({ left: -cardStep() * 2, behavior: 'smooth' });
  });
  rail.querySelector('[data-rail-next]')?.addEventListener('click', () => {
    viewport.scrollBy({ left: cardStep() * 2, behavior: 'smooth' });
  });

  // A mouse wheel over the rail scrolls it sideways, one whole card per notch,
  // which is what people expect from a row of cards.
  let wheelAccum = 0;
  viewport.addEventListener(
    'wheel',
    (event) => {
      if (viewport.scrollWidth <= viewport.clientWidth) return;
      const raw = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
      if (!raw) return;
      event.preventDefault();
      // Trackpads send many small deltas; accumulate so a light flick still
      // lands on a card boundary instead of inching along.
      wheelAccum += raw;
      const step = cardStep();
      if (Math.abs(wheelAccum) < 40) return;
      const cards = Math.max(1, Math.round(Math.abs(wheelAccum) / 100));
      const shift = Math.sign(wheelAccum) * step * cards;
      wheelAccum = 0;
      viewport.scrollBy({ left: shift, behavior: 'smooth' });
    },
    { passive: false },
  );

  // Drag to scroll. The drag only starts once the pointer has actually moved,
  // so a plain click on a card still reaches the card: capturing the pointer
  // on pointerdown used to swallow every click in the rail.
  let dragging = false;
  let pending = false;
  let startX = 0;
  let startScroll = 0;
  const DRAG_THRESHOLD = 5;

  viewport.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    if (event.target.closest('.rail__arrow')) return;
    if (viewport.scrollWidth <= viewport.clientWidth) return;
    pending = true;
    dragging = false;
    startX = event.clientX;
    startScroll = viewport.scrollLeft;
  });

  viewport.addEventListener('pointermove', (event) => {
    if (!pending) return;
    const dx = event.clientX - startX;
    if (!dragging) {
      // Below the threshold this is still a click, not a drag.
      if (Math.abs(dx) < DRAG_THRESHOLD) return;
      dragging = true;
      viewport.classList.add('is-dragging');
      // Capture only now, when it is certain the gesture is a drag.
      try {
        viewport.setPointerCapture(event.pointerId);
      } catch {
        /* pointer may already be gone */
      }
    }
    // Free movement: the rail follows the cursor one pixel per pixel.
    viewport.scrollLeft = startScroll - dx;
  });

  const endDrag = () => {
    pending = false;
    if (!dragging) return;
    dragging = false;
    viewport.classList.remove('is-dragging');
    // Swallow the click that ends the drag so no card opens, but let the next
    // click through untouched.
    viewport.addEventListener(
      'click',
      (event) => {
        event.stopPropagation();
        event.preventDefault();
      },
      { capture: true, once: true },
    );
  };
  viewport.addEventListener('pointerup', endDrag);
  viewport.addEventListener('pointercancel', endDrag);
  viewport.addEventListener('pointerleave', endDrag);

  viewport.addEventListener('scroll', () => refreshRailButtons(), { passive: true });
}

function paintAlbumGrid(host, albums, emptyText) {
  if (!host) return;
  host.innerHTML = '';
  if (!albums.length) {
    host.innerHTML = `<div class="hint">${emptyText}</div>`;
    return;
  }
  albums.forEach((album) => {
    const card = document.createElement('button');
    card.className = 'album-card';
    card.innerHTML = `
      <span class="album-card__cover" data-cover><img src="${escapeHtml(toFileUrl(album.cover || ''))}" alt="" loading="lazy" /></span>
      <span class="album-card__title">${escapeHtml(album.title || '')}</span>
      <span class="album-card__meta">${escapeHtml([album.year, album.track_count ? tracksLabel(album.track_count) : ''].filter(Boolean).join(' · '))}</span>
    `;
    card.addEventListener('click', () => openAlbum(album));
    host.appendChild(card);
  });
}

/** Open one album as a track list in the playlist screen shell. */
async function openAlbum(album) {
  state.openPlaylistId = null;
  $('[data-collection-kind]').textContent = 'Альбом';
  $('[data-playlist-controls]').hidden = true;
  paintArtwork($('[data-playlist-art]'), { tracks: [album] });
  const heading = $('[data-playlist-title]');
  const count = $('[data-playlist-count]');
  const host = $('[data-playlist-tracks]');
  if (heading) heading.textContent = album.title || 'Альбом';
  if (count) count.textContent = album.year ? String(album.year) : '';
  if (host) host.innerHTML = '<div class="hint">Загружаю…</div>';
  actions.goto('playlist');
  try {
    const data = await api.get(`/api/album/${encodeURIComponent(album.id)}/tracks`);
    if (state.openPlaylistId) return;
    const tracks = data.tracks || [];
    if (heading) heading.textContent = album.title || 'Альбом';
    if (count) count.textContent = tracksLabel(tracks.length);
    if (!host) return;
    host.innerHTML = '';
    if (!tracks.length) {
      host.innerHTML = '<div class="hint">Альбом пуст</div>';
      return;
    }
    const frag = document.createDocumentFragment();
    tracks.forEach((track, index) => frag.appendChild(buildRow(track, index, tracks)));
    host.appendChild(frag);
    hydrateIcons(host);
  } catch (error) {
    if (host) host.innerHTML = `<div class="hint">${escapeHtml(error.message)}</div>`;
  }
}

/**
 * The "all tracks / all albums" screens the rails link to.
 *
 * Both reuse the artist page: a small flag switches the body into a full list
 * view, and the back button returns to the rails without a fresh request.
 */
function openArtistAll(kind, { push = true } = {}) {
  const all = state.artist;
  if (!all) return;
  state.artistMode = kind;
  actions.navigate('artist', { artistId: state.artistId, artistMode: kind }, { push });
  const tracksHost = $('[data-artist-tracks]');
  const albumsHost = $('[data-artist-albums]');
  const recentRail = $('.rail[data-rail="recent"]');
  const albumsRail = $('.rail[data-rail="albums"]');
  const popularRail = $('.rail[data-rail="popular"]');
  if (!tracksHost) return;

  if (kind === 'tracks') {
    // Full discography: a plain list, most popular first.
    // The list is the container *inside* the popular rail, so that rail must
    // stay visible — only the other two go away.
    if (popularRail) popularRail.hidden = false;
    if (recentRail) recentRail.hidden = true;
    if (albumsRail) albumsRail.hidden = true;
    setRailTitle(popularRail, 'Все треки');
    tracksHost.className = 'results results--list';
    tracksHost.innerHTML = '<div class="hint">Загружаю…</div>';
    api
      .get(`/api/artist/${encodeURIComponent(state.artistId)}/tracks`)
      .then((data) => {
        const tracks = data.tracks || [];
        tracksHost.innerHTML = '';
        if (!tracks.length) {
          tracksHost.innerHTML = '<div class="hint">Треков нет</div>';
          return;
        }
        const frag = document.createDocumentFragment();
        tracks.forEach((track, index) => frag.appendChild(buildRow(track, index, tracks)));
        tracksHost.appendChild(frag);
        hydrateIcons(tracksHost);
      })
      .catch((error) => {
        tracksHost.innerHTML = `<div class="hint">${escapeHtml(error.message)}</div>`;
      });
    document.body.dataset.artistMode = 'tracks';
    return;
  }

  // Albums: everything, as a grid of the same cards. Same rule as above: the
  // grid lives inside the albums rail, so that rail stays shown.
  if (popularRail) popularRail.hidden = true;
  if (recentRail) recentRail.hidden = true;
  if (albumsRail) albumsRail.hidden = false;
  setRailTitle(albumsRail, 'Все альбомы');
  if (albumsHost) {
    albumsHost.className = 'card-grid';
    albumsHost.innerHTML = '';
    paintCardRailInline(albumsHost, all.albums || [], 'Альбомов нет');
  }
  document.body.dataset.artistMode = 'albums';
}

/** Heading text of one rail, remembered so it can be restored afterwards. */
function setRailTitle(rail, text) {
  const title = rail?.querySelector('.rail__title');
  if (!title) return;
  if (title.dataset.original === undefined) title.dataset.original = title.textContent;
  title.textContent = text || title.dataset.original;
}

/** Same card markup as the rail, laid out by the grid instead of a scroller. */
function paintCardRailInline(host, items, emptyText) {
  if (!host) return;
  if (!items.length) {
    host.innerHTML = `<div class="hint">${emptyText}</div>`;
    return;
  }
  items.forEach((item) => {
    const card = document.createElement('button');
    card.className = 'acard';
    const artists = (item.artists || []).join(', ');
    const metaBits = [artists, item.year ? String(item.year) : ''].filter(Boolean);
    const badge = item.kind === 'single' ? '<span class="acard__badge">Сингл</span>' : '';
    card.innerHTML = `
      <span class="acard__cover" data-cover>
        <img src="${escapeHtml(toFileUrl(item.cover || ''))}" alt="" loading="lazy" />
        ${badge}
      </span>
      <span class="acard__title">${escapeHtml(item.title || '')}</span>
      <span class="acard__meta">${escapeHtml(metaBits.join(' · '))}</span>
    `;
    card.addEventListener('click', () => openAlbum(item));
    host.appendChild(card);
  });
}

/**
 * Put the artist screen back into its default shape: three rails, no full list.
 *
 * Needed both when leaving a list view and when a fresh artist is opened,
 * because otherwise the classes and hidden flags set by openArtistAll survive
 * into an unrelated navigation (a reload, a back move, another artist).
 */
function resetArtistLayout() {
  delete document.body.dataset.artistMode;
  const heroWave = $('[data-action="wave-from-artist"]');
  if (heroWave) {
    heroWave.dataset.artistId = state.artistId || '';
    heroWave.hidden = !state.artistId;
  }
  const tracksHost = $('[data-artist-tracks]');
  const albumsHost = $('[data-artist-albums]');
  if (tracksHost) tracksHost.className = 'rail__track';
  if (albumsHost) albumsHost.className = 'rail__track';
  $$('.rail[data-rail]').forEach((rail) => {
    rail.hidden = false;
    setRailTitle(rail, null);
  });
}

/** Undo openArtistAll: bring the rails back and repaint them. */
function closeArtistAll() {
  resetArtistLayout();
  if (state.artist) {
    paintTrackRail($('[data-artist-tracks]'), state.artist.tracks || [], 'Треков нет');
    paintCardRail($('[data-artist-albums]'), (state.artist.albums || []).slice(0, 12), 'Альбомов нет', 'album');
    requestAnimationFrame(() => refreshRailButtons());
  }
}

// Wires this feature's DOM handlers (called once from app.js bindUi).
export function bindArtist() {
  bindArtistFavorites();
  $('[data-action="back-from-artist"]')?.addEventListener('click', () => {
    // Inside the full list the back button returns to the rails first, through
    // history, so the browser's back and this button agree.
    if (document.body.dataset.artistMode) {
      closeArtistAll();
      actions.navigate('artist', { artistId: state.artistId, artistMode: null }, { push: false });
      return;
    }
    actions.goBack('search');
  });
  $('[data-action="artist-all-tracks"]')?.addEventListener('click', () => openArtistAll('tracks'));
  $('[data-action="artist-all-albums"]')?.addEventListener('click', () => openArtistAll('albums'));
  $('[data-action="wave-from-artist"]')?.addEventListener('click', (event) => {
    event.preventDefault();
    const id = event.currentTarget.dataset.artistId || state.artistId;
    if (id) actions.waveFromArtist({ id, name: $('[data-artist-title]').textContent });
  });
  $$('.rail').forEach((rail) => bindRail(rail));
}

export { openArtist, paintTrackRail, paintCardRail, refreshRailButtons, bindRail, paintAlbumGrid, openAlbum, openArtistAll, setRailTitle, paintCardRailInline, resetArtistLayout, closeArtistAll };
