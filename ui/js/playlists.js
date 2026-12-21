// Playlists: list painting, editing and playlist picking.

import { $, $$, escapeHtml } from './dom.js';
import { actions } from './actions.js';
import { hydrateIcons, icon } from './icons.js';
import { buildRow } from './rows.js';
import { api, sameTrack, saveLocal, setQueueSource, state } from './state.js';
import { closeModal, openModal, promptText, toast, tracksLabel } from './ui.js';

let pendingTrackForPlaylist = null;

// ---------------------------------------------------------------------------
// playlists
// ---------------------------------------------------------------------------
async function loadPlaylists() {
  try {
    const data = await api.get('/api/playlists');
    state.playlists = data.playlists || [];
    paintPlaylists();
  } catch (err) {
    toast(`Плейлисты не загрузились: ${err.message}`, 'error');
  }
}

async function persistPlaylists() {
  try {
    await api.post('/api/playlists/save', { playlists: state.playlists });
  } catch (err) {
    toast(`Не удалось сохранить плейлист: ${err.message}`, 'error');
  }
}

function paintPlaylists() {
  const list = $('[data-playlist-list]');
  if (list) {
    list.innerHTML = '';
    state.playlists.forEach((playlist) => {
      const row = document.createElement('div');
      row.className = 'playlist-row';
      row.innerHTML = `
        <button class="playlist-row__open" data-action="open-playlist">
          <span class="playlist-row__name">${escapeHtml(playlist.name)}</span>
        </button>
        <span class="playlist-row__actions">
          <button class="iconbtn iconbtn--sm" data-action="rename-playlist" aria-label="Переименовать" title="Переименовать">${icon('edit')}</button>
          <button class="iconbtn iconbtn--sm iconbtn--danger" data-action="delete-playlist" aria-label="Удалить" title="Удалить">${icon('trash')}</button>
        </span>
      `;
      row.querySelector('[data-action="open-playlist"]').addEventListener('click', () => openPlaylist(playlist.id));
      row.querySelector('[data-action="rename-playlist"]').addEventListener('click', () => renamePlaylist(playlist.id));
      row.querySelector('[data-action="delete-playlist"]').addEventListener('click', () => removePlaylist(playlist.id));
      list.appendChild(row);
    });
  }

  const host = $('[data-playlists-results]');
  if (host) {
    host.innerHTML = '';
    if (!state.playlists.length) {
      // SPEC_03 V-13: an empty library offers the two ways out instead of a
      // dead sentence. Both buttons are wired like every other button in this
      // view: the import one is a hook for the link-import feature (SPEC_05).
      host.innerHTML = `
        <div class="empty-state">
          <p class="empty-state__text">Плейлистов пока нет. Создайте первый или перенесите готовый по ссылке.</p>
          <div class="empty-state__actions">
            <button class="btn btn--primary" data-action="new-playlist"><span data-icon="plus"></span><span>Создать плейлист</span></button>
            <button class="btn" data-action="open-import-link"><span data-icon="download"></span><span>Импортировать по ссылке</span></button>
          </div>
        </div>`;
      hydrateIcons(host);
      host.querySelector('[data-action="new-playlist"]')
        ?.addEventListener('click', () => newPlaylistFromPrompt());
    } else {
      state.playlists.forEach((playlist) => {
        const card = document.createElement('div');
        card.className = 'pl-card';
        const count = (playlist.tracks || []).length;
        const hasTracks = count > 0;
        card.innerHTML = `
          <button class="pl-card__open" data-action="open-playlist">
            <span class="pl-card__name">${escapeHtml(playlist.name)}</span>
            <span class="pl-card__meta">${tracksLabel(count)}</span>
          </button>
          <div class="pl-card__actions">
            <button class="iconbtn iconbtn--sm" data-action="play-playlist" aria-label="Играть" title="Играть"
              ${hasTracks ? '' : 'disabled'}>${icon('play')}</button>
            <button class="iconbtn iconbtn--sm" data-action="rename-playlist" aria-label="Переименовать" title="Переименовать">${icon('edit')}</button>
            <button class="iconbtn iconbtn--sm iconbtn--danger" data-action="delete-playlist" aria-label="Удалить" title="Удалить">${icon('trash')}</button>
          </div>
        `;
        card.querySelector('[data-action="open-playlist"]').addEventListener('click', () => openPlaylist(playlist.id));
        card.querySelector('[data-action="play-playlist"]').addEventListener('click', () => playPlaylist(playlist.id));
        card.querySelector('[data-action="rename-playlist"]').addEventListener('click', () => renamePlaylist(playlist.id));
        card.querySelector('[data-action="delete-playlist"]').addEventListener('click', () => removePlaylist(playlist.id));
        host.appendChild(card);
      });
    }
  }
}

async function playPlaylist(id) {
  const playlist = state.playlists.find((p) => p.id === id);
  if (!playlist?.tracks.length) return;
  setQueueSource(id);
  state.queue = playlist.tracks.slice();
  state.queueIndex = 0;
  saveLocal();
  await actions.playTrack(state.queue[0], state.queue, 0);
}

async function renamePlaylist(id) {
  const playlist = state.playlists.find((p) => p.id === id);
  if (!playlist) return;
  const name = await promptText({ title: 'Название плейлиста', value: playlist.name });
  if (!name || name === playlist.name) return;
  playlist.name = name;
  await persistPlaylists();
  paintPlaylists();
  // The open playlist's own heading has to follow the new name at once; the
  // queue source can change while its screen is still on display, so never
  // rely on it to decide whether the heading is the one in front of the user.
  if (state.openPlaylistId === id) {
    const heading = $('[data-playlist-title]');
    if (heading) heading.textContent = name;
  }
  toast('Плейлист переименован');
}

/** Open one playlist on its own screen. It used to reuse the likes view and
    relabel it, which is why opening a playlist looked like a jump to
    "Любимое" and lit the wrong nav item. */
function openPlaylist(id, { push = true } = {}) {
  const playlist = state.playlists.find((p) => p.id === id);
  if (!playlist) return;
  state.openPlaylistId = id;
  setQueueSource(id);
  state.queue = playlist.tracks.slice();
  state.queueIndex = 0;
  saveLocal();
  actions.navigate('playlist', { openPlaylistId: id }, { push });

  const heading = $('[data-playlist-title]');
  if (heading) heading.textContent = playlist.name;
  const count = $('[data-playlist-count]');
  if (count) count.textContent = tracksLabel(playlist.tracks.length);

  const host = $('[data-playlist-tracks]');
  if (host) {
    host.innerHTML = '';
    if (!playlist.tracks.length) {
      host.innerHTML = '<div class="hint">Пока пусто. Добавляйте треки кнопкой «В плейлист».</div>';
    } else {
      const frag = document.createDocumentFragment();
      playlist.tracks.forEach((track, index) => {
        const row = buildRow(track, index, playlist.tracks);
        // Here the trailing action removes the track instead of adding it.
        const trailing = row.querySelector('.row__add');
        if (trailing) {
          trailing.dataset.action = 'remove-from-playlist';
          trailing.setAttribute('aria-label', 'Убрать из плейлиста');
          trailing.innerHTML = icon('x');
        }
        row.addEventListener('click', (event) => {
          if (event.target.closest('[data-action="remove-from-playlist"]')) {
            event.stopPropagation();
            removeFromPlaylist(playlist.id, track);
            return;
          }
          actions.playTrack(track, playlist.tracks, index);
        });
        frag.appendChild(row);
      });
      host.appendChild(frag);
      hydrateIcons(host);
    }
  }

  actions.goto('playlist');
}

async function createPlaylist(name) {
  const playlist = { id: crypto.randomUUID(), name, tracks: [] };
  state.playlists.unshift(playlist);
  await persistPlaylists();
  paintPlaylists();
  return playlist;
}

async function removePlaylist(id) {
  state.playlists = state.playlists.filter((p) => p.id !== id);
  await persistPlaylists();
  paintPlaylists();
  toast('Плейлист удалён');
}

async function addToPlaylist(id, track) {
  const playlist = state.playlists.find((p) => p.id === id);
  if (!playlist) return;
  if (playlist.tracks.some((t) => sameTrack(t, track))) {
    toast('Этот трек уже в плейлисте');
    return;
  }
  playlist.tracks.push({ ...track });
  await persistPlaylists();
  paintPlaylists();
  toast(`Добавлено в «${playlist.name}»`, 'ok');
}

async function removeFromPlaylist(id, track) {
  const playlist = state.playlists.find((p) => p.id === id);
  if (!playlist) return;
  playlist.tracks = playlist.tracks.filter((t) => !sameTrack(t, track));
  await persistPlaylists();
  paintPlaylists();
  openPlaylist(id);
}

function openPlaylistPicker(track) {
  pendingTrackForPlaylist = track;
  const host = $('[data-picker-list]');
  if (host) {
    host.innerHTML = '';
    if (!state.playlists.length) {
      host.innerHTML = '<div class="picker__empty">Плейлистов ещё нет — создайте первый.</div>';
    } else {
      state.playlists.forEach((playlist) => {
        const item = document.createElement('button');
        item.className = 'picker__item';
        item.innerHTML = `<span>${escapeHtml(playlist.name)}</span><span class="mono">${(playlist.tracks || []).length}</span>`;
        item.addEventListener('click', async () => {
          await addToPlaylist(playlist.id, pendingTrackForPlaylist);
          closeModal('picker');
        });
        host.appendChild(item);
      });
    }
  }
  openModal('picker');
}

/** The "new playlist" flow, shared by the static header buttons and by the
 *  button in the empty state (which is created later, inside paintPlaylists). */
async function newPlaylistFromPrompt() {
  closeModal('picker');
  const name = await promptText({ title: 'Новый плейлист', placeholder: 'Например, «Дорога»' });
  if (!name) return;
  const playlist = await createPlaylist(name);
  if (pendingTrackForPlaylist) {
    await addToPlaylist(playlist.id, pendingTrackForPlaylist);
    pendingTrackForPlaylist = null;
  }
  actions.goto('playlists');
}

// Wires this feature's DOM handlers (called once from app.js bindUi).
export function bindPlaylists() {
  $('[data-action="back-from-playlist"]')?.addEventListener('click', () => actions.goBack('playlists'));
  $('[data-action="play-open-playlist"]')?.addEventListener('click', () => {
    if (state.openPlaylistId) playPlaylist(state.openPlaylistId);
  });
  // SPEC_03 V-12: renaming from inside the open playlist. The button lives in
  // the static page header; card and sidebar buttons keep their own wiring.
  $('.view[data-view="playlist"] [data-action="rename-playlist"]')?.addEventListener('click', () => {
    if (state.openPlaylistId) renamePlaylist(state.openPlaylistId);
  });
  // playlists
  $$('[data-action="new-playlist"]').forEach((node) => {
    node.addEventListener('click', () => newPlaylistFromPrompt());
  });
}

export { loadPlaylists, persistPlaylists, paintPlaylists, playPlaylist, renamePlaylist, openPlaylist, createPlaylist, removePlaylist, addToPlaylist, removeFromPlaylist, openPlaylistPicker };
