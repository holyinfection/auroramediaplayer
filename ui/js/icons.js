// icons: one line set, 16-18px, 1.5 stroke. No emoji anywhere.

const paths = {
  disc: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2.6" fill="currentColor" stroke="none"/>',
  home: '<path d="M4 10.6 12 4l8 6.6"/><path d="M6.4 9.6V19a1.4 1.4 0 0 0 1.4 1.4h8.4A1.4 1.4 0 0 0 17.6 19V9.6"/><path d="M10 20.4v-4.6h4v4.6"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/>',
  heart: '<path d="M12 20s-7.2-4.4-7.2-9.4A4.1 4.1 0 0 1 12 8a4.1 4.1 0 0 1 7.2 2.6C19.2 15.6 12 20 12 20Z"/>',
  list: '<path d="M4 7h16M4 12h16M4 17h10"/>',
  sliders: '<path d="M6 4v6M6 14v6M12 4v10M12 18v2M18 4v2M18 10v10"/><circle cx="6" cy="12" r="1.8"/><circle cx="12" cy="16" r="1.8"/><circle cx="18" cy="8" r="1.8"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  image: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><circle cx="9" cy="10" r="1.6"/><path d="m5 17 4.6-4.6 3.2 3.2 2.6-2.6L20 17"/>',
  refresh: '<path d="M20 12a8 8 0 1 1-2.7-6"/><path d="M20 4v5h-5"/>',
  // Transport: the bar sits on the side the track moves toward.
  prev: '<path d="M6 5v14"/><path d="M19 5.6v12.8L9.4 12 19 5.6Z" fill="currentColor" stroke="none"/>',
  next: '<path d="M18 5v14"/><path d="M5 5.6v12.8L14.6 12 5 5.6Z" fill="currentColor" stroke="none"/>',
  play: '<path d="M8 5.2v13.6L19 12 8 5.2Z" fill="currentColor" stroke="none"/>',
  pause: '<path d="M7.5 5h3v14h-3zM13.5 5h3v14h-3z" fill="currentColor" stroke="none"/>',
  spinner: '<path d="M12 3a9 9 0 1 0 9 9" fill="none"/>',
  volume: '<path d="M4 9.5h3L12 5v14L7 14.5H4z" fill="currentColor" stroke="none"/><path d="M16 9a4.2 4.2 0 0 1 0 6"/><path d="M18.6 6.6a7.6 7.6 0 0 1 0 10.8"/>',
  mute: '<path d="M4 9.5h3L12 5v14L7 14.5H4z" fill="currentColor" stroke="none"/><path d="m16 9.5 4.5 5M20.5 9.5l-4.5 5"/>',
  text: '<path d="M5 6h14M5 12h10M5 18h7"/>',
  edit: '<path d="M4.5 19.5h4L19 9a2.1 2.1 0 0 0-3-3L5.5 16.5l-1 3Z"/><path d="M14.5 7.5l2.8 2.8"/>',
  // Split the heart around the slash so it remains visible when filled.
  thumbDown: '<path class="heart-off" d="M4.6 7.6C1 13 9.5 19 12 20.5L15 18M8 5a5 5 0 0 1 4 2.2C16 2 24 7 17.8 15"/><line x1="4" y1="4" x2="20" y2="20"/>',
  more: '<g fill="currentColor" stroke="none"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></g>',
  link: '<path d="M10 13.8a4.6 4.6 0 0 0 6.5 0l3.2-3.2a4.6 4.6 0 0 0-6.5-6.5l-1.6 1.6M14 10.2a4.6 4.6 0 0 0-6.5 0l-3.2 3.2a4.6 4.6 0 0 0 6.5 6.5l1.6-1.6"/>',
  trash: '<path d="M4.5 7h15M9 7V4.8h6V7M6.5 7l.9 12.2h9.2L17.5 7"/>',
  folder: '<path d="M3.5 7.5A2 2 0 0 1 5.5 5.5h3.2l2 2.4h7.8a2 2 0 0 1 2 2v6.6a2 2 0 0 1-2 2H5.5a2 2 0 0 1-2-2z"/>',
  external: '<path d="M13.5 4.5H20v6.5M20 4.5l-8.4 8.4"/><path d="M18 14v4.2a1.8 1.8 0 0 1-1.8 1.8H5.8A1.8 1.8 0 0 1 4 18.2V7.8A1.8 1.8 0 0 1 5.8 6H10"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  x: '<path d="M6 6l12 12M18 6 6 18"/>',
  // An arrow into a tray: the update action, not a cloud.
  download: '<path d="M12 4v10.5"/><path d="m7.6 10.6 4.4 4.4 4.4-4.4"/><path d="M5 19.5h14"/>',

  // Repeat: arrows that loop. The "one" variant gets a small 1 inside.
  repeat: '<path d="M4 9.2A3.2 3.2 0 0 1 7.2 6H18"/><path d="m15.4 3.4 2.6 2.6-2.6 2.6"/><path d="M20 14.8A3.2 3.2 0 0 1 16.8 18H6"/><path d="m8.6 20.6-2.6-2.6 2.6-2.6"/>',
  repeatOne: '<path d="M4 9.2A3.2 3.2 0 0 1 7.2 6H18"/><path d="m15.4 3.4 2.6 2.6-2.6 2.6"/><path d="M20 14.8A3.2 3.2 0 0 1 16.8 18H6"/><path d="m8.6 20.6-2.6-2.6 2.6-2.6"/><path d="M10.8 10.6 12.5 9.5V15"/>',
  shuffle: '<path d="M17 4.6 20 7.5l-3 2.9"/><path d="M17 13.6l3 2.9-3 2.9"/><path d="M4 7.5h3.4c1.4 0 2.4.8 3.2 2l2.8 5c.8 1.2 1.8 2 3.2 2H20"/><path d="M4 16.5h3.4c1.4 0 2.4-.8 3.2-2"/><path d="M13.4 9.5c.8-1.2 1.8-2 3.2-2H20"/>',

  minimize: '<path d="M5 12h14"/>',
  maximize: '<rect x="5" y="5" width="14" height="14" rx="2"/>',
  restore: '<rect x="4" y="8" width="12" height="12" rx="2"/><path d="M8 8V6a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2"/>',
  stats: '<path d="M5 19v-6m7 6V5m7 14V9"/>',
  wave: '<path d="M3 8q4.5-5 9 0t9 0M3 13q4.5-5 9 0t9 0M3 18q4.5-5 9 0t9 0"/>',
  tide: '<path d="M3 12h1.6M6.4 8.6v6.8M9.4 5.6v12.8M12.4 8.2v7.6M15.4 6.4v11.2M18.4 9.4v5.2M21.4 11v2"/>',
  // A note, used where a cover is missing. Two paths so it reads as a note
  // rather than a blob at 44px.
  note: '<path d="M9 17.5V6.2l8-1.7v11"/><circle cx="6.8" cy="17.6" r="2.4"/><circle cx="14.8" cy="15.8" r="2.4"/>',

  // The bar that opens the full player.
  chevronUp: '<path d="m6 14.5 6-6 6 6"/>',
  chevronDown: '<path d="m6 9.5 6 6 6-6"/>',
  chevronLeft: '<path d="m14.5 6-6 6 6 6"/>',
  chevronRight: '<path d="m9.5 6 6 6-6 6"/>',
};

export function icon(name) {
  const body = Object.hasOwn(paths, name) ? paths[name] : paths.disc;
  return `<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
}

/** Keep a stateful glyph stable when a surrounding view is hydrated again. */
export function setIcon(node, name) {
  if (!node || !name) return;
  if (node.dataset.icon !== name) node.dataset.icon = name;
  if (node.dataset.iconRendered === name && node.firstElementChild) return;
  node.innerHTML = icon(name);
  node.dataset.iconRendered = name;
}

export function hydrateIcons(root = document) {
  root.querySelectorAll('[data-icon], [data-icon-set]').forEach((node) => {
    setIcon(node, node.dataset.iconSet || node.dataset.icon);
  });
}

export const SOURCE_LABEL = {
  yandex: 'Яндекс Музыка',
  soundcloud: 'SoundCloud',
  youtube: 'YouTube Music',
};

/** Brand marks, the real artwork kept in ui/img. */
const SOURCE_ICON = {
  yandex: 'img/yandex.svg',
  soundcloud: 'img/soundcloud.svg',
  youtube: 'img/youtube.svg',
};

/** Short names, used as tooltips and screen-reader labels for the marks. */
export const SOURCE_NAME = SOURCE_LABEL;

/**
 * A real brand logo as an <img>. The files are already white, so they need no
 * filtering: colour comes from the surrounding text only when we ask for it.
 */
export function sourceMark(source, className = '') {
  const src = SOURCE_ICON[source];
  if (!src) return '';
  const label = SOURCE_LABEL[source] || source;
  return `<img class="source-mark ${className}" src="${src}" alt="${label}" title="${label}" draggable="false" />`;
}
