import { api } from './state.js';
import { icon } from './icons.js';
import { toFileUrl } from './fileurl.js';

export const mediaTypes = '.jpg,.jpeg,.png,.gif,.webp,.bmp,.avif,.mp4,.webm';
export async function uploadMedia(file) {
  const response = await fetch(api.base + '/api/artwork', { method: 'POST', body: file });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'Файл не сохранён');
  return result.url;
}

function position(node, { x = 50, y = 50, zoom = 1 }) {
  node.style.objectPosition = node.style.transformOrigin = `${x}% ${y}%`;
  node.style.transform = `scale(${zoom})`;
}

// Only decode video while a thumbnail or the editor is actually visible.
const visibleVideos = new IntersectionObserver(entries => {
  for (const { target, isIntersecting } of entries) {
    if (!target.isConnected) visibleVideos.unobserve(target);
    else if (isIntersecting) target.play().catch(() => {});
    else target.pause();
  }
});

export function paintArtwork(host, playlist, onError) {
  const art = playlist.artwork;
  const fallback = toFileUrl(playlist.tracks?.[0]?.cover);
  const src = art?.url?.startsWith('/media/artwork/') ? api.base + art.url
    : art?.url?.startsWith('blob:') ? art.url : fallback;
  host.innerHTML = icon('disc');
  if (!src) return;
  const video = art?.video || /\.(webm|mp4)$/i.test(src);
  const node = document.createElement(video ? 'video' : 'img');
  if (video) {
    node.muted = node.loop = node.playsInline = true;
    node.preload = 'metadata';
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) visibleVideos.observe(node);
  } else node.alt = '';
  node.draggable = false;
  position(node, art || {});
  node.onerror = () => {
    if (!host.contains(node)) return;
    onError?.();
    if (art && fallback && fallback !== src) paintArtwork(host, { tracks: playlist.tracks });
    else host.innerHTML = icon('disc');
  };
  node.src = src;
  host.replaceChildren(node);
}

function modal(title, content, action) {
  const dialog = document.createElement('dialog');
  dialog.className = 'pl-dialog';
  dialog.setAttribute('aria-label', title);
  dialog.innerHTML = `<form>
    <h2>${title}</h2>${content}
    <p role="alert"></p>
    <footer><button type="button" class="btn btn--quiet" data-cancel>Отмена</button>
    <button class="btn btn--primary" type="submit">${action}</button></footer>
  </form>`;
  dialog.querySelector('[data-cancel]').onclick = () => dialog.close();
  dialog.addEventListener('keydown', event => event.stopPropagation());
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  return dialog;
}

export function confirmRemoval(name) {
  const dialog = modal('Удалить плейлист?', '<p data-warning></p>', 'Удалить');
  dialog.querySelector('[data-warning]').textContent = `«${name}» исчезнет из библиотеки. Треки в «Любимом» останутся.`;
  dialog.querySelector('form').onsubmit = event => {
    event.preventDefault();
    dialog.close('delete');
  };
  dialog.showModal();
  return new Promise(resolve => dialog.addEventListener('close', () => resolve(dialog.returnValue === 'delete')));
}

export function editPlaylist(playlist, save) {
  const dialog = modal('Изменить плейлист', `
    <label>Название<input name="title" type="text" required autofocus></label>
    <div class="pl-editor">
      <div class="pl-art" data-frame></div>
      <div class="pl-tools">
        <input type="file" accept="${mediaTypes}" hidden>
        <button type="button" class="btn" data-pick>Выбрать обложку</button>
        <small>Фото, GIF, MP4 или WebM</small>
        <button type="button" class="btn btn--quiet" data-reset>Убрать обложку</button>
      </div>
    </div>
    <fieldset><legend>Квадратный кадр</legend>
      <label>Масштаб<input name="zoom" type="range" min="1" max="4" step="0.01"></label>
      <label>По горизонтали<input name="x" type="range" min="0" max="100"></label>
      <label>По вертикали<input name="y" type="range" min="0" max="100"></label>
    </fieldset>`, 'Сохранить');
  const q = selector => dialog.querySelector(selector);
  const form = q('form');
  const frame = q('[data-frame]');
  const file = q('input[type=file]');
  const error = q('[role=alert]');
  const title = q('input[name=title]');
  title.value = playlist.name;
  let art = playlist.artwork && { ...playlist.artwork };
  let blob;
  let invalid = false;
  let busy = false;
  function refresh() {
    invalid = false;
    error.textContent = '';
    q('fieldset').hidden = q('[data-reset]').hidden = !art;
    paintArtwork(frame, { ...playlist, artwork: art }, () => {
      if (!art) return;
      invalid = true;
      error.textContent = 'Не удалось открыть обложку. Выберите другой файл.';
    });
    for (const input of dialog.querySelectorAll('input[type=range]')) {
      input.value = art?.[input.name] ?? (input.name === 'zoom' ? 1 : 50);
      input.oninput = () => {
        art[input.name] = input.valueAsNumber;
        position(frame.firstElementChild, art);
      };
    }
  }
  q('[data-pick]').onclick = () => file.click();
  file.onchange = () => {
    if (!file.files.length) return;
    if (blob) URL.revokeObjectURL(blob);
    blob = URL.createObjectURL(file.files[0]);
    art = { url: blob, video: /\.(webm|mp4)$/i.test(file.files[0].name), zoom: 1, x: 50, y: 50 };
    refresh();
  };
  q('[data-reset]').onclick = () => {
    file.value = '';
    art = null;
    refresh();
  };
  dialog.onclose = () => { if (blob) URL.revokeObjectURL(blob); };
  dialog.oncancel = event => { if (busy) event.preventDefault(); };
  form.onsubmit = async event => {
    event.preventDefault();
    if (busy || invalid) return;
    const name = title.value.trim();
    if (!name) { error.textContent = 'Введите название'; return; }
    busy = form.inert = true;
    try {
      if (art && art.url === blob) art.url = await uploadMedia(file.files[0]);
      if (await save(name, art)) dialog.close();
      else error.textContent = 'Изменения не сохранены. Попробуйте ещё раз.';
    } catch (e) { error.textContent = e.message; }
    finally { busy = form.inert = false; }
  };
  refresh();
  dialog.showModal();
}
