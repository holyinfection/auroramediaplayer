// toasts + modals: the small feedback layer

import { $ } from './dom.js';

let toastHost = null;

/** Russian plural picker: plural(5, 'трек', 'трека', 'треков') -> 'треков'. */
export function plural(count, one, few, many) {
  const n = Math.abs(Number(count) || 0) % 100;
  const last = n % 10;
  if (n > 10 && n < 20) return many;
  if (last === 1) return one;
  if (last >= 2 && last <= 4) return few;
  return many;
}

/** "1 трек", "3 трека", "12 треков". */
export function tracksLabel(count) {
  return `${count} ${plural(count, 'трек', 'трека', 'треков')}`;
}

export function toast(message, kind = '') {
  toastHost ||= $('[data-toasts]');
  if (!toastHost) return;
  const node = document.createElement('div');
  node.className = `toast${kind ? ` is-${kind}` : ''}`;
  node.textContent = message;
  toastHost.appendChild(node);
  setTimeout(() => {
    node.style.opacity = '0';
    node.style.transform = 'translateY(4px)';
    setTimeout(() => node.remove(), 220);
  }, kind === 'error' ? 4200 : 2600);
}

export function openModal(name) {
  const modal = $(`[data-modal="${name}"]`);
  if (!modal) return null;
  modal.hidden = false;
  const focusable = modal.querySelector('input, button');
  if (focusable) setTimeout(() => focusable.focus(), 30);
  return modal;
}

export function closeModal(name) {
  const targets = name ? [$(`[data-modal="${name}"]`)] : Array.from(document.querySelectorAll('.modal'));
  targets.forEach((modal) => {
    if (modal) modal.hidden = true;
  });
}

export function closeAllModals() {
  document.querySelectorAll('.modal').forEach((m) => {
    m.hidden = true;
  });
}

/** Ask for one line of text. Resolves with the value or null. */
export function promptText({ title = 'Название', value = '', placeholder = '' } = {}) {
  return new Promise((resolve) => {
    const modal = openModal('prompt');
    if (!modal) {
      resolve(null);
      return;
    }
    const form = modal.querySelector('[data-prompt-form]');
    const heading = modal.querySelector('[data-prompt-title]');
    const input = modal.querySelector('[data-prompt-input]');
    heading.textContent = title;
    input.value = value;
    input.placeholder = placeholder;

    const done = (result) => {
      form.removeEventListener('submit', onSubmit);
      modal.removeEventListener('click', onBackdrop);
      document.removeEventListener('keydown', onKey);
      modal.hidden = true;
      resolve(result);
    };
    const onSubmit = (event) => {
      event.preventDefault();
      done(input.value.trim() || null);
    };
    const onBackdrop = (event) => {
      if (event.target === modal) done(null);
    };
    const onKey = (event) => {
      if (event.key === 'Escape') done(null);
    };

    form.addEventListener('submit', onSubmit);
    modal.addEventListener('click', onBackdrop);
    document.addEventListener('keydown', onKey);
    setTimeout(() => {
      input.focus();
      input.select();
    }, 30);
  });
}