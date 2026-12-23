// The onboarding picks and the artist library share taste_seeds.json.
import { $, $$, escapeHtml } from './dom.js';
import { actions } from './actions.js';
import { normalizeArtist, portrait } from './artist-discovery.js';
import { icon } from './icons.js';
import { api, setSettings, state } from './state.js';
import { toast } from './ui.js';

let saving = false;

function artists() {
  const unique = new Map();
  for (const item of state.waveSeeds?.artists || []) {
    const artist = normalizeArtist(typeof item === 'object' ? item : { id: item });
    if (artist) unique.set(artist.id, artist);
  }
  return [...unique.values()];
}

export function getFavoriteArtist(id) {
  return artists().find(artist => artist.id === String(id));
}

export function paintFavoriteButton() {
  const button = $('[data-favorite-artist]');
  button.hidden = !state.artist?.id;
  if (button.hidden) return;
  const liked = Boolean(getFavoriteArtist(state.artist.id));
  button.setAttribute('aria-pressed', String(liked));
  button.title = liked ? 'Убрать из любимых артистов' : 'Добавить в любимые артисты';
  button.setAttribute('aria-label', button.title);
  $('[data-favorite-label]', button).textContent = liked ? 'В любимом' : 'В любимые';
}

async function toggleArtist(artist) {
  if (saving || !artist) return;
  const current = artists();
  const liked = current.some(item => item.id === artist.id);
  const waveSeeds = {
    ...state.waveSeeds,
    artists: liked ? current.filter(item => item.id !== artist.id) : [artist, ...current],
    timestamp: Date.now(),
  };
  saving = true;
  $$('.artist-favorite').forEach(button => button.disabled = true);
  try {
    const saved = await api.post('/api/settings/save', { waveSeeds });
    setSettings({ ...state.settings, waveSeeds: saved.waveSeeds ?? waveSeeds });
    document.dispatchEvent(new Event('aurora:taste-change'));
    toast(liked ? 'Артист убран из любимых' : 'Артист добавлен в любимые', 'ok');
  } catch (error) {
    toast(`Не удалось сохранить артистов. ${error.message}`, 'error');
  } finally {
    saving = false;
    $$('.artist-favorite').forEach(button => button.disabled = false);
  }
}

function paintArtists() {
  const host = $('[data-favorite-artists]');
  if (host.hidden) return;
  const list = artists();
  host.replaceChildren();
  if (!list.length) {
    host.innerHTML = `
      <div class="search-empty">
        <span class="search-empty__icon">${icon('heart')}</span>
        <span class="search-empty__title">Здесь будут любимые артисты</span>
        <span class="search-empty__text">Нажмите на сердце на странице исполнителя</span>
        <button class="btn">Перейти к поиску</button>
      </div>`;
    $('button', host).addEventListener('click', () => actions.navigate('search'));
    return;
  }
  const grid = document.createElement('div');
  grid.className = 'favorite-grid';
  for (const artist of list) {
    const item = document.createElement('div');
    item.className = 'favorite-artist';
    item.innerHTML = `
      <button class="favorite-artist__open">
        <span class="favorite-artist__portrait" aria-hidden="true"></span>
        <span class="favorite-artist__name">${escapeHtml(artist.name)}</span>
      </button>
      <button class="artist-favorite" aria-pressed="true" title="Убрать из любимых">${icon('heart')}</button>`;
    const avatar = $('.favorite-artist__portrait', item);
    avatar.textContent = [...artist.name][0]?.toUpperCase() || '•';
    if (artist.cover) avatar.append(portrait(artist));
    const open = $('.favorite-artist__open', item);
    open.title = artist.name;
    open.addEventListener('click', () => actions.openArtist(artist.id));
    const remove = $('.artist-favorite', item);
    remove.setAttribute('aria-label', `Убрать ${artist.name} из любимых`);
    remove.addEventListener('click', () => toggleArtist(artist));
    grid.append(item);
  }
  host.append(grid);
}

export function bindArtistFavorites() {
  const tabs = $$('[data-favorites-tab]');
  for (const tab of tabs) {
    tab.addEventListener('click', () => {
      tabs.forEach(button => {
        button.classList.toggle('is-active', button === tab);
        button.setAttribute('aria-pressed', String(button === tab));
      });
      const showArtists = tab.dataset.favoritesTab === 'artists';
      $('[data-favorite-artists]').hidden = !showArtists;
      $$('[data-likes-results], [data-likes-tools], [data-import-home]').forEach(node => {
        node.hidden = showArtists;
      });
      paintArtists();
    });
  }
  $('[data-favorite-artist]').addEventListener('click', () => toggleArtist(normalizeArtist(state.artist)));
  document.addEventListener('aurora:taste-change', () => {
    paintFavoriteButton();
    paintArtists();
  });
}
