// Playlists: list painting, editing and playlist picking.

import { $, $$, escapeHtml } from './dom.js';
import { paintArtwork, editPlaylist, confirmRemoval } from './artwork.js';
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
    return true;
  } catch (err) {
    toast(`Не удалось сохранить плейлист: ${err.message}`, 'error');
    return false;
  }
}

function playlistCard(playlist, style) {
  const row = document.createElement('div');
  row.className = style;
  row.innerHTML = `
    <button class="${style}__open" data-action="open-playlist">
      <span class="pl-art"></span><span class="${style}__name"></span>
    </button>
    <button class="iconbtn iconbtn--sm iconbtn--danger" data-action="delete-playlist" title="Удалить плейлист">${icon('trash')}</button>`;
  paintArtwork($('.pl-art', row), playlist);
  const label = $(`.${style}__name`, row);
  label.textContent = label.title = playlist.name;
  $('button', row).onclick = () => openPlaylist(playlist.id);
  const remove = $('[data-action="delete-playlist"]', row);
  remove.setAttribute('aria-label', `Удалить «${playlist.name}»`);
  remove.onclick = () => removePlaylist(playlist.id);
  return row;
}

function paintPlaylists() {
  const list = $('[data-playlist-list]');
  list?.replaceChildren(...state.playlists.map(item => playlistCard(item, 'playlist-row')));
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
      host.replaceChildren(...state.playlists.map(item => playlistCard(item, 'pl-card')));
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

function renamePlaylist(id) {
  const playlist = state.playlists.find(p => p.id === id);
  if (!playlist) return;
  editPlaylist(playlist, async (name, artwork) => {
    const previous = { name: playlist.name, artwork: playlist.artwork };
    Object.assign(playlist, { name, artwork });
    if (!await persistPlaylists()) {
      Object.assign(playlist, previous);
      return false;
    }
    paintPlaylists();
    if (state.openPlaylistId === id) paintPlaylistHeader(playlist);
    return true;
  });
}

function paintPlaylistHeader(playlist) {
  $('[data-collection-kind]').textContent = 'Плейлист';
  $('[data-playlist-controls]').hidden = false;
  $('[data-action="play-open-playlist"]').disabled = !playlist.tracks.length;
  $('[data-playlist-title]').textContent = playlist.name;
  $('[data-playlist-count]').textContent = tracksLabel(playlist.tracks.length);
  paintArtwork($('[data-playlist-art]'), playlist);
}

/** Open one playlist on its own screen. It used to reuse the likes view and
    relabel it, which is why opening a playlist looked like a jump to
    "Любимое" and lit the wrong nav item. */
function openPlaylist(id, { push = true } = {}) {
  const playlist = state.playlists.find((p) => p.id === id);
  if (!playlist) {
    actions.navigate('playlists', { openPlaylistId: null }, { replace: true });
    return;
  }
  state.openPlaylistId = id;
  saveLocal();
  actions.navigate('playlist', { openPlaylistId: id }, { push });

  paintPlaylistHeader(playlist);
  const host = $('[data-playlist-tracks]');
  if (host) {
    host.innerHTML = '';
    if (!playlist.tracks.length) {
      host.innerHTML = '<div class="hint">Пока пусто. Добавляйте треки кнопкой «В плейлист».</div>';
    } else {
      const frag = document.createDocumentFragment();
      playlist.tracks.forEach((track, index) => {
        const row = buildRow(track, index, playlist.tracks, () => removeFromPlaylist(playlist.id, track));
        frag.appendChild(row);
      });
      host.appendChild(frag);
      hydrateIcons(host);
    }
  }


}

async function createPlaylist(name) {
  const playlist = { id: crypto.randomUUID(), name, tracks: [] };
  state.playlists.unshift(playlist);
  if (!await persistPlaylists()) {
    state.playlists = state.playlists.filter(p => p !== playlist);
    return null;
  }
  paintPlaylists();
  return playlist;
}

async function removePlaylist(id) {
  const item = state.playlists.find(p => p.id === id);
  if (!item || !await confirmRemoval(item.name)) return;
  const previous = state.playlists;
  state.playlists = previous.filter(p => p.id !== id);
  if (!await persistPlaylists()) {
    state.playlists = previous;
    return;
  }
  if (state.openPlaylistId === id) {
    state.openPlaylistId = null;
    $('[data-playlist-art]').replaceChildren();
    $('[data-playlist-tracks]').replaceChildren();
    saveLocal();
    if (state.view === 'playlist') actions.navigate('playlists', {}, { replace: true });
  }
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
  const added = { ...track };
  playlist.tracks.push(added);
  if (!await persistPlaylists()) {
    playlist.tracks = playlist.tracks.filter(t => t !== added);
    return;
  }
  paintPlaylists();
  if (state.view === 'playlist' && state.openPlaylistId === id) openPlaylist(id, { push: false });
  toast(`Добавлено в «${playlist.name}»`, 'ok');
}

async function removeFromPlaylist(id, track) {
  const playlist = state.playlists.find((p) => p.id === id);
  if (!playlist) return;
  const previous = playlist.tracks;
  playlist.tracks = previous.filter(t => !sameTrack(t, track));
  if (!await persistPlaylists()) {
    playlist.tracks = previous;
    return;
  }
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
  const track = $('[data-modal=picker]').hidden ? null : pendingTrackForPlaylist;
  pendingTrackForPlaylist = null;
  closeModal('picker');
  const name = await promptText({ title: 'Новый плейлист', placeholder: 'Например, «Дорога»' });
  if (!name) return;
  const playlist = await createPlaylist(name);
  if (!playlist) return;
  if (track) await addToPlaylist(playlist.id, track);
  actions.goto('playlists');
}

// Wires this feature's DOM handlers (called once from app.js bindUi).
export function bindPlaylists() {
  $('[data-action="back-from-playlist"]')?.addEventListener('click', () => actions.goBack('playlists'));
  $('[data-action="play-open-playlist"]')?.addEventListener('click', () => {
    if (state.openPlaylistId) playPlaylist(state.openPlaylistId);
  });
  $('[data-delete-open]').onclick = () => removePlaylist(state.openPlaylistId);
  $('.view[data-view="playlist"] [data-action="rename-playlist"]')?.addEventListener('click', () => {
    if (state.openPlaylistId) renamePlaylist(state.openPlaylistId);
  });
  // playlists
  $$('[data-action="new-playlist"]').forEach((node) => {
    node.addEventListener('click', () => newPlaylistFromPrompt());
  });
}

export { loadPlaylists, persistPlaylists, paintPlaylists, playPlaylist, renamePlaylist, openPlaylist, createPlaylist, removePlaylist, addToPlaylist, removeFromPlaylist, openPlaylistPicker };
