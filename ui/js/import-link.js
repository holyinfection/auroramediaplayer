// SPEC_05 §3 (P-03): import a playlist from a link.
//
// The module owns the import modal markup, the submit flow and the
// «Убрать импортированные из ЯМ» button. Everything is wired once through
// bindImportLink(); the module also binds itself on load so the existing
// [data-action="open-import-link"] buttons work as soon as it is imported.

import { paintLikes } from './library.js';
import { paintPlaylists, persistPlaylists } from './playlists.js';
import { api, notify, state } from './state.js';
import { closeModal, openModal, toast, tracksLabel } from './ui.js';

const MODAL_SELECTOR = '[data-modal="import-link"]';

let bound = false;
let lastTrigger = null;
let clearing = false;

function newId() {
  try {
    return crypto.randomUUID();
  } catch {
    return `import-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  }
}

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function sourceOf(url, result, tracks) {
  if (result.source) return result.source;
  const host = hostOf(url);
  if (host.includes('yandex')) return 'yandex';
  if (host.includes('soundcloud') || host.includes('snd.sc')) return 'soundcloud';
  if (host.includes('youtube') || host === 'youtu.be') return 'youtube';
  return tracks[0]?.source || 'yandex';
}

/**
 * The spec's markup, created once if index.html does not already carry it.
 * Existing static markup (if a later step adds it) wins and is reused.
 */
function ensureImportModal() {
  let modal = document.querySelector(MODAL_SELECTOR);
  if (modal) {
    modal.classList.add('import-modal');
    return modal;
  }
  modal = document.createElement('div');
  modal.className = 'modal import-modal';
  modal.dataset.modal = 'import-link';
  modal.hidden = true;
  modal.innerHTML = [
    '<div class="modal__overlay" data-action="close-modal"></div>',
    '<div class="modal__card" role="dialog" aria-modal="true" aria-labelledby="import-link-title">',
    '  <h2 class="modal__title" id="import-link-title">Импортировать по ссылке</h2>',
    '  <p class="import-modal__hint">Поддерживаются ссылки на плейлисты и альбомы Яндекс Музыки, SoundCloud и YouTube. Для Яндекс Музыки сначала войдите в аккаунт в «Настройки → Источники».</p>',
    '  <form class="import-modal__form" data-import-link-form novalidate>',
    '    <input class="input" type="url" data-import-link-url placeholder="https://music.yandex.ru/album/..." autocomplete="off" spellcheck="false" aria-label="Ссылка на плейлист" />',
    '    <div class="import-modal__progress" data-import-spinner hidden role="status">',
    '      <span class="import-modal__ring" aria-hidden="true"></span><span>Загружаю плейлист…</span>',
    '    </div>',
    '    <p class="import-modal__error" data-import-error role="alert"></p>',
    '    <div class="modal__actions">',
    '      <button class="btn" type="button" data-action="close-modal">Отмена</button>',
    '      <button class="btn btn--primary" type="submit" data-action="do-import">Импортировать</button>',
    '    </div>',
    '  </form>',
    '</div>',
  ].join('\n');
  document.body.appendChild(modal);
  return modal;
}

export function openImportLinkModal(trigger = null) {
  const modal = ensureImportModal();
  lastTrigger = trigger || document.activeElement;
  const form = modal.querySelector('[data-import-link-form]');
  const busy = form?.dataset.busy === '1';
  if (form && !busy) {
    const input = form.querySelector('[data-import-link-url]');
    if (input) input.value = '';
    const errorEl = form.querySelector('[data-import-error]');
    if (errorEl) errorEl.textContent = '';
  }
  openModal('import-link');
  if (form && !busy) form.querySelector('[data-import-link-url]')?.focus();
}

function closeImportLinkModal() {
  closeModal('import-link');
  if (lastTrigger && typeof lastTrigger.focus === 'function' && document.contains(lastTrigger)) {
    lastTrigger.focus();
  }
  lastTrigger = null;
}

/** Import the link the form points at. Returns the created playlist or null. */
export async function submitImportLink(form) {
  if (!form || form.dataset.busy === '1') return null;
  const modal = form.closest(MODAL_SELECTOR);
  const input = form.querySelector('[data-import-link-url]');
  const submitBtn = form.querySelector('[data-action="do-import"]');
  const spinner = form.querySelector('[data-import-spinner]');
  const errorEl = form.querySelector('[data-import-error]');
  const url = (input?.value || '').trim();

  if (errorEl) errorEl.textContent = '';
  if (!url) {
    const message = 'Вставьте ссылку на плейлист';
    if (errorEl) errorEl.textContent = message;
    toast(message, 'error');
    input?.focus();
    return null;
  }
  if (!/^https?:\/\//i.test(url)) {
    const message = 'Ссылка должна начинаться с http:// или https://';
    if (errorEl) errorEl.textContent = message;
    toast(message, 'error');
    input?.focus();
    return null;
  }

  form.dataset.busy = '1';
  form.setAttribute('aria-busy', 'true');
  if (submitBtn) submitBtn.disabled = true;
  if (spinner) spinner.hidden = false;

  try {
    const answer = await api.post('/api/import/link', { url });
    // The service answers { title, tracks }; the spec's example wrapper
    // { playlist: { name, tracks } } is accepted as well.
    const src = answer?.playlist || answer || {};
    const tracks = Array.isArray(src.tracks)
      ? src.tracks
      : (Array.isArray(answer?.tracks) ? answer.tracks : []);
    if (!tracks.length) throw new Error('в ссылке нет треков');

    const name = String(src.name || src.title || answer?.title || '').trim()
      || 'Импортированный плейлист';
    const playlist = {
      id: newId(),
      name,
      tracks,
      source: sourceOf(url, src, tracks),
      importedAt: Date.now(),
    };
    if (!Array.isArray(state.playlists)) state.playlists = [];
    state.playlists.unshift(playlist);
    await persistPlaylists();
    paintPlaylists();
    window.dispatchEvent(new CustomEvent('aurora:playlists-changed'));
    if (input) input.value = '';
    toast(`Импортировано «${name}» — ${tracksLabel(tracks.length)}`, 'ok');
    if (!modal || !modal.hidden) closeImportLinkModal();
    return playlist;
  } catch (err) {
    let reason = err?.message || String(err);
    if (err?.status === 401) {
      reason = 'нужно войти в Яндекс Музыку: «Настройки → Источники → Войти»';
    }
    const message = `Не удалось импортировать: ${reason}`;
    if (errorEl) errorEl.textContent = message;
    // If the listener closed the modal while the request was in flight the
    // inline error would be invisible — repeat it as a toast in that case.
    if (!errorEl || modal?.hidden) toast(message, 'error');
    return null;
  } finally {
    if (form.dataset.busy === '1') {
      delete form.dataset.busy;
      form.removeAttribute('aria-busy');
      if (submitBtn) submitBtn.disabled = false;
      if (spinner) spinner.hidden = true;
    }
  }
}

/** «Убрать импортированные из ЯМ»: drop imported tracks, keep manual likes. */
export async function clearImportedLikes() {
  if (clearing) return null;
  clearing = true;
  const button = document.querySelector('[data-action="clear-imported-likes"]');
  const wasDisabled = Boolean(button?.disabled);
  if (button) {
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
  }
  try {
    const result = await api.post('/api/likes/clear-imported', {});
    const removed = Number(result?.removed) || 0;
    const left = Number(result?.left) || 0;
    // Reload the LOCAL list only. loadLikes() reads /api/yandex/likes, which
    // merges the account again and would immediately re-import the removed
    // tracks; /api/likes reflects exactly what clear-imported left on disk.
    try {
      const data = await api.get('/api/likes');
      state.library = Array.isArray(data?.tracks) ? data.tracks : (Array.isArray(data) ? data : []);
    } catch {
      state.library = state.library.filter((track) => track?.imported_from_yandex !== true);
    }
    notify();
    paintLikes();
    toast(
      removed > 0 ? `Убрано импортированных: ${tracksLabel(removed)}` : 'Импортированных треков нет',
      removed > 0 ? 'ok' : '',
    );
    return { removed, left };
  } catch (err) {
    toast(`Не удалось убрать импортированные треки: ${err?.message || err}`, 'error');
    return null;
  } finally {
    clearing = false;
    if (button && !wasDisabled) button.disabled = false;
    if (button) button.removeAttribute('aria-busy');
  }
}

function onClick(event) {
  const target = event.target?.closest ? event.target : null;
  if (!target) return;
  const opener = target.closest('[data-action="open-import-link"]');
  if (opener) {
    event.preventDefault();
    openImportLinkModal(opener);
    return;
  }
  const clearBtn = target.closest('[data-action="clear-imported-likes"]');
  if (clearBtn) {
    event.preventDefault();
    if (!clearBtn.disabled) clearImportedLikes();
    return;
  }
  const modal = target.closest(MODAL_SELECTOR);
  if (!modal) return;
  if (target.closest('[data-action="close-modal"]')) {
    event.preventDefault();
    closeImportLinkModal();
    return;
  }
  // A click on the dimmed area closes, like on every other modal.
  if (target === modal || target.classList.contains('modal__overlay')) closeImportLinkModal();
}

function onSubmit(event) {
  const form = event.target?.closest?.('[data-import-link-form]');
  if (!form) return;
  event.preventDefault();
  submitImportLink(form);
}

function onKeydown(event) {
  if (event.key !== 'Escape') return;
  const modal = document.querySelector(MODAL_SELECTOR);
  if (modal && !modal.hidden) closeImportLinkModal();
}

export function bindImportLink() {
  if (bound || typeof document === 'undefined' || !document.body) return;
  bound = true;
  document.addEventListener('click', onClick);
  document.addEventListener('submit', onSubmit);
  document.addEventListener('keydown', onKeydown);
  // Create the (hidden) modal up front so the generic .modal handlers that
  // app.js binds later also see it, and so the markup exists before first use.
  ensureImportModal();
}

if (typeof document !== 'undefined' && document.body) bindImportLink();
