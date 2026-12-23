// One card for search, radio, likes, albums and playlists.
import { actions } from './actions.js';
import { escapeHtml, fmtTime } from './dom.js';
import { toFileUrl } from './fileurl.js';
import { SOURCE_NAME, icon, sourceMark } from './icons.js';
import { api, isLiked, sameTrack, setQueueSource, state, trackKey } from './state.js';
import { isDisliked } from './dislikes.js';
import { toast } from './ui.js';

// Only share public pages, never a resolved (potentially signed) audio URL.
export function trackLink(track) {
  const id = String(track.id || '').trim();
  if (track.source === 'yandex' && id) {
    const [recording, albumId] = id.replace(/^yandex:/, '').split(':');
    const album = track.album_id || track.albums?.[0]?.id || albumId;
    const prefix = album ? '/album/' + encodeURIComponent(album) : '';
    return 'https://music.yandex.ru' + prefix + '/track/' + encodeURIComponent(recording);
  }
  if (track.source === 'youtube' && id) return 'https://www.youtube.com/watch?v=' + encodeURIComponent(id);
  if (track.source === 'soundcloud') {
    const page = track.permalink_url || track.webpage_url || track.url || id;
    if (/^https?:\/\/(?:www\.|m\.)?soundcloud\.com\//i.test(page)) return page;
  }
  return '';
}

async function copyLink(track) {
  try {
    let url = trackLink(track);
    if (!url && track.source === 'soundcloud') {
      const result = await api.get('/api/soundcloud/permalink', { id: track.id });
      url = trackLink({ ...track, permalink_url: result.url });
      if (url) track.permalink_url = url;
    }
    if (!url) return toast('Не удалось найти страницу трека', 'error');
    await navigator.clipboard.writeText(url);
    toast('Ссылка скопирована', 'ok');
  } catch {
    toast('Не удалось скопировать ссылку', 'error');
  }
}

let closeMenu;

export function trackMenuButton(track, remove) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'row__menu';
  button.setAttribute('aria-expanded', 'false');
  button.setAttribute('aria-label', 'Действия с треком «' + (track.title || 'Без названия') + '»');
  button.innerHTML = icon('more');
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    const expanded = button.getAttribute('aria-expanded') === 'true';
    closeMenu?.();
    if (!expanded) closeMenu = openMenu(button, track, remove);
  });
  return button;
}

function openMenu(trigger, track, remove) {
  // A top-layer popover stays outside scroll masks and the scaled card.
  const menu = document.createElement('div');
  menu.className = 'track-menu';
  menu.popover = 'manual';
  menu.setAttribute('role', 'group');
  menu.setAttribute('aria-label', track.title || 'Действия с треком');
  const controller = new AbortController();
  const options = { signal: controller.signal, capture: true };
  function close() {
    if (controller.signal.aborted) return;
    controller.abort();
    closeMenu = null;
    trigger.setAttribute('aria-expanded', 'false');
    menu.remove();
  }
  function item(name, label, action, toggle = false) {
    const button = document.createElement('button');
    button.type = 'button';
    button.innerHTML = icon(name) + '<span>' + label + '</span>';
    button.addEventListener('click', async () => {
      if (!toggle) {
        close();
        trigger.focus({ preventScroll: true });
        action();
        return;
      }
      if (button.getAttribute('aria-busy') === 'true') return;
      button.setAttribute('aria-busy', 'true');
      try {
        await action(track);
        if (!trigger.isConnected) close();
        else refresh();
      } finally {
        button.removeAttribute('aria-busy');
      }
    });
    menu.append(button);
    return button;
  }
  const like = item('heart', 'Нравится', actions.toggleLike, true);
  const dislike = item('thumbDown', 'Не нравится', actions.dislikeTrack, true);
  function refresh() {
    like.setAttribute('aria-pressed', String(isLiked(track)));
    dislike.setAttribute('aria-pressed', String(isDisliked(track)));
  }
  refresh();
  item('wave', 'Поток по треку', () => actions.waveFromTrack(track));
  if (track.source === 'yandex') item('disc', 'Волна по треку', () => actions.waveFromTrack(track, 'wave'));
  item('link', 'Скопировать ссылку', () => copyLink(track));
  item('plus', 'Добавить в плейлист', () => actions.openPlaylistPicker(track));
  if (remove) item('trash', 'Убрать из плейлиста', remove);

  document.body.append(menu);
  trigger.setAttribute('aria-expanded', 'true');
  menu.showPopover();
  const rect = trigger.getBoundingClientRect();
  // Keep the transport clear. On short windows open beside the button.
  const bounds = trigger.closest('.main')?.getBoundingClientRect() || { top: 0, bottom: innerHeight };
  const top = bounds.top + 8;
  const bottom = bounds.bottom - 8;
  menu.style.maxHeight = (bottom - top) + 'px';
  const below = rect.bottom + 4;
  const above = rect.top - 4 - menu.offsetHeight;
  const fitsBelow = below + menu.offsetHeight <= bottom;
  const beside = !fitsBelow && above < top;
  const y = beside ? rect.top + (rect.height - menu.offsetHeight) / 2 : fitsBelow ? below : above;
  const right = beside ? rect.left - 4 : rect.right;
  menu.style.top = Math.max(top, Math.min(y, bottom - menu.offsetHeight)) + 'px';
  menu.style.left = Math.max(8, Math.min(right, innerWidth - 8) - menu.offsetWidth) + 'px';
  like.focus({ preventScroll: true });

  const outside = (event) => {
    if (!menu.contains(event.target) && !trigger.contains(event.target)) close();
  };
  document.addEventListener('pointerdown', outside, options);
  document.addEventListener('focusin', outside, options);
  document.addEventListener('scroll', outside, options);
  document.addEventListener('fullscreenchange', close, options);
  // A station refresh can replace the origin while the popover has focus.
  const observer = new MutationObserver(() => {
    if (!trigger.isConnected || !trigger.getClientRects().length) close();
  });
  observer.observe(trigger.closest('[data-view]') || document.body, {
    childList: true, subtree: true, attributeFilter: ['hidden'],
  });
  controller.signal.addEventListener('abort', () => observer.disconnect());
  window.addEventListener('resize', close, options);
  window.addEventListener('hashchange', close, options);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      trigger.focus({ preventScroll: true });
    } else if (['ArrowDown', 'ArrowUp'].includes(event.key)) {
      event.preventDefault();
      const direction = event.key === 'ArrowDown' ? 1 : -1;
      const buttons = Array.from(menu.children);
      buttons[(buttons.indexOf(document.activeElement) + direction + buttons.length) % buttons.length].focus();
    }
  }, options);
  return close;
}

export function buildRow(track, index, tracks, remove) {
  const row = document.createElement('div');
  row.className = 'row';
  row.dataset.track = trackKey(track);
  row.dataset.index = String(index);
  const url = toFileUrl(track.cover);
  const cover = url ? '<img src="' + escapeHtml(url) + '" alt="" loading="lazy">' : '';
  row.innerHTML = `
    <button class="row__main" type="button">
      <span class="row__cover${cover ? '' : ' is-broken'}" data-cover>${cover}
        <span class="track__eq" aria-hidden="true"><i></i><i></i><i></i></span>
      </span>
      <span class="row__meta">
        <span class="row__title">${escapeHtml(track.title || 'Без названия')}</span>
        <span class="row__artist">${escapeHtml(track.artist || '')}</span>
      </span>
      <span class="mono row__time">${track.duration ? fmtTime(track.duration) : '—'}</span>
      <span class="row__source" title="${escapeHtml(SOURCE_NAME[track.source] || '')}">${sourceMark(track.source)}</span>
    </button>`;
  row.append(trackMenuButton(track, remove));
  row.classList.toggle('is-active', sameTrack(track, state.current));
  row.classList.toggle('is-disliked', isDisliked(track));
  row.addEventListener('click', () => {
    const station = row.closest('[data-wave-results]') ? 'wave' : row.closest('[data-ywave-list]') ? 'ywave' : 'library';
    setQueueSource(row.closest('[data-playlist-tracks]') ? state.openPlaylistId : station);
    actions.playTrack(track, tracks, index);
  });
  return row;
}
