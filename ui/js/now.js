// Now playing: full player, mini player and transport/timeline painting.

import { actions } from './actions.js';
import { $, $$, fmtTime } from './dom.js';
import { setIcon, sourceMark } from './icons.js';
import { engine, lyrics, visualizer } from './instances.js';
import { toFileUrl } from './fileurl.js';
import { currentQueueSource, isLiked, state, trackKey } from './state.js';
import { isDisliked } from './dislikes.js';

// ---------------------------------------------------------------------------
// now playing
// ---------------------------------------------------------------------------
// Measure the visible covers before updating their slots. During rapid skips
// the next move starts at the current interpolated positions.
const coverMotion = new Set();

export function stopCoverMotion() {
  for (const animation of coverMotion) animation.cancel();
  coverMotion.clear();
}

function prepareSlide(key) {
  const center = $('.now__art .artifact__cover');
  if (center.dataset.coverKey === key) return;
  const previous = center.dataset.coverKey;
  center.dataset.coverKey = key;
  const slots = [center, ...$$('[data-adjacent]')];
  const incoming = slots.find(slot => slot !== center && slot.dataset.coverKey === key && !slot.hidden);
  if (!previous || !incoming || !document.querySelector('.is-now .now--no-lyrics')
      || matchMedia('(prefers-reduced-motion: reduce)').matches) {
    stopCoverMotion();
    return;
  }
  const positions = new Map();
  for (const slot of slots) {
    if (slot.hidden) continue;
    const style = getComputedStyle(slot);
    positions.set(slot === center ? previous : slot.dataset.coverKey, {
      rect: slot.getBoundingClientRect(), opacity: style.opacity, filter: style.filter,
    });
  }
  stopCoverMotion();
  return () => {
    for (const slot of slots) {
      if (slot.hidden) continue;
      const old = positions.get(slot.dataset.coverKey);
      const rect = slot.getBoundingClientRect();
      if (!rect.width) continue;
      const start = { opacity: 0 };
      if (old?.rect.width) {
        const dx = old.rect.x + old.rect.width / 2 - rect.x - rect.width / 2;
        const dy = old.rect.y + old.rect.height / 2 - rect.y - rect.height / 2;
        const base = new DOMMatrix(getComputedStyle(slot).transform === 'none'
          ? undefined : getComputedStyle(slot).transform);
        start.transform = base.translate(dx, dy).scale(old.rect.width / rect.width).toString();
        start.opacity = old.opacity;
        start.filter = old.filter;
      }
      const animation = slot.animate([{ ...start, offset: 0 }, {}], {
        duration: 480, easing: 'cubic-bezier(.22,.72,.24,1)',
      });
      coverMotion.add(animation);
      animation.onfinish = () => coverMotion.delete(animation);
    }
  };
}

// Player image elements survive track changes. A failed request must only
// hide its own image, never the next cover loaded into the same slot.
function paintCover(img, track, fallback) {
  if (!img) return;
  const url = toFileUrl(track?.cover || track?.cover_url);
  const show = visible => {
    img.hidden = !visible;
    if (fallback) fallback.hidden = visible;
  };
  if (!url) {
    img.onload = img.onerror = null;
    img.removeAttribute('src');
    show(false);
    return;
  }
  if (img.getAttribute('src') === url) return;
  img.onload = () => {
    if (img.naturalWidth) show(true);
  };
  img.onerror = () => {
    if (img.complete && !img.naturalWidth) show(false);
  };
  img.src = url;
  show(true);
}

export function paintNeighbours() {
  for (const img of $$('[data-adjacent]')) {
    const index = state.queueIndex + Number(img.dataset.adjacent);
    const track = state.queue[index];
    img.dataset.coverKey = trackKey(track);
    paintCover(img, trackKey(track) === trackKey(state.current) ? null : track);
  }
}

function renderNow() {
  const track = state.current;
  const stage = $('[data-stage]');
  const empty = $('[data-stage-empty]');
  const content = $('[data-stage-content]');
  if (!stage || !empty || !content) return;

  const slide = prepareSlide(trackKey(track));
  paintNeighbours();
  const tabs = $('.station-tabs');
  if (!tabs.hasAttribute('aria-busy')) {
    tabs.hidden = !track || !['wave', 'ywave'].includes(currentQueueSource);
  }
  if (!track) {
    stage.dataset.stage = 'empty';
    empty.hidden = false;
    content.hidden = true;
    return;
  }

  stage.dataset.stage = 'playing';
  empty.hidden = true;
  content.hidden = false;

  paintCover($('[data-now-cover]'), track, $('[data-now-cover-fallback]'));
  $('[data-now-title]').textContent = track.title || 'Без названия';
  paintArtists($('[data-now-artists]'), track);
  // The service is shown as its real logo, not as a word.
  const source = $('[data-now-source]');
  if (source) {
    const html = sourceMark(track.source);
    if (html) {
      source.hidden = false;
      source.innerHTML = html;
    } else {
      source.hidden = true;
    }
  }

  const likeBtn = $('.now__actions [data-action="like-track"]');
  paintTrackLike(likeBtn, track);
  // The full player's «Не то»: painted here and in renderMini/renderActiveRows.
  const dislikeBtn = $('.now__actions [data-action="dislike-track"]');
  if (dislikeBtn) {
    const on = Boolean(track) && isDisliked(track);
    dislikeBtn.classList.toggle('is-disliked', on);
    dislikeBtn.setAttribute('aria-pressed', String(on));
  }

  slide?.();
  renderMini();
  renderActiveRows();
}

/**
 * Artist names as individual buttons.
 *
 * A track can credit several artists; each name opens its own page, so clicking
 * «A, B» does not always land on A. Names without an id stay plain text.
 */
function paintArtists(host, track, { className = 'now__artist' } = {}) {
  if (!host) return;
  host.innerHTML = '';
  const trackArtists = Array.isArray(track?.artists) ? track.artists.filter((a) => a && a.name) : [];
  const fallback = track?.artist ? String(track.artist) : '';
  const ids = Array.isArray(track?.artist_ids) ? track.artist_ids : [];

  const list = trackArtists.length
    ? trackArtists
    : fallback
      ? fallback.split(',').map((name, index) => ({ id: ids[index] || null, name: name.trim() }))
      : [];

  if (!list.length) {
    host.textContent = '—';
    return;
  }

  list.forEach((artist, index) => {
    if (index) {
      // A real ", " with its space kept: the stylesheet gives this element
      // `white-space: pre` so the trailing space survives. A bare text node
      // lost the space to flex trimming and the names ran together, and a
      // margin-only gap would still copy as "Мельница,Хелависа".
      const separator = document.createElement('span');
      separator.className = 'now__sep';
      separator.textContent = ', ';
      separator.setAttribute('aria-hidden', 'true');
      host.appendChild(separator);
    }
    if (!artist.id) {
      const plain = document.createElement('span');
      plain.className = 'now__artist now__artist--plain';
      plain.textContent = artist.name;
      host.appendChild(plain);
      return;
    }
    const button = document.createElement('button');
    button.className = className;
    button.type = 'button';
    button.textContent = artist.name;
    button.title = artist.name;
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      actions.openArtist(artist.id);
    });
    host.appendChild(button);
  });
}

function renderMini() {
  const track = state.current;
  $('[data-mini-title]').textContent = track ? track.title || 'Без названия' : 'Ничего не играет';
  paintArtists($('[data-mini-artists]'), track, { className: 'player__artist-link' });

  paintCover($('[data-mini-cover]'), track, $('[data-mini-cover-empty]'));

  // The service is its real logo right after the title, not a word.
  const chip = $('[data-mini-source]');
  if (chip) {
    const html = track ? sourceMark(track.source) : '';
    if (track && html) {
      chip.hidden = false;
      chip.className = `player__source player__source--${track.source || ''}`;
      chip.innerHTML = html;
    } else {
      chip.hidden = true;
      chip.innerHTML = '';
    }
  }

  paintTrackLike($('.player__like'), track);
  const dislike = $('.player__dislike');
  if (dislike) {
    const on = Boolean(track) && isDisliked(track);
    dislike.classList.toggle('is-disliked', on);
    dislike.setAttribute('aria-pressed', String(on));
    dislike.setAttribute('aria-label', on ? 'Снять дизлайк' : 'Не то');
  }
}

function paintTrackLike(button, track) {
  if (!button) return;
  const liked = isLiked(track);
  button.classList.toggle('is-liked', liked);
  button.setAttribute('aria-pressed', String(liked));
  button.title = liked ? 'Убрать из любимого' : 'В любимое';
}

function renderActiveRows() {
  const key = trackKey(state.current);
  $$('[data-track]').forEach((row) => row.classList.toggle('is-active', row.dataset.track === key));
  $$('[data-track]').forEach((row) => {
    const button = row.querySelector?.('[data-action="dislike-track"]');
    const on = isDisliked(row.dataset.track || '');
    row.classList.toggle('is-disliked', on);
    if (!button) return;
    button.setAttribute('aria-pressed', String(on));
    button.classList.toggle('is-disliked', on);
  });
}

function renderTransport() {
  document.body.classList.toggle('is-playing', state.playing && !state.buffering);
  const name = state.buffering ? 'spinner' : state.playing ? 'pause' : 'play';
  $$('[data-play-icon]').forEach((iconNode) => {
    setIcon(iconNode, name);
  });
  $$('[data-action="toggle"]').forEach((playBtn) => {
    playBtn.classList.toggle('is-loading', state.buffering);
    playBtn.setAttribute('aria-label', state.playing ? 'Пауза' : 'Играть');
  });
}

/**
 * Length to show for the current track. A still-downloading fMP4 reports a
 * made-up duration (about ten seconds); the track metadata is stable, so it
 * wins until the full file has been swapped in.
 */
function effectiveDuration() {
  const real = Number(state.current?.duration) || 0;
  const media = Number(engine.duration) || 0;
  if (state.partialStream) {
    if (real > 0) return real;
    return 0;
  }
  return media || real;
}

function updateTimeline(current, duration) {
  const key = trackKey(state.current);
  if (key !== state.currentKeyAtTimeline) {
    state.currentKeyAtTimeline = key;
    state.lastDuration = 0;
  }
  const real = Number(state.current?.duration) || 0;
  let total = Number(duration) || 0;
  if (state.partialStream) {
    // Partial download: only the metadata is trustworthy.
    if (real > 0) total = real;
    else total = Math.max(total, state.lastDuration);
  } else if (!total) {
    total = real;
  }
  // The timeline never shrinks for the same track: a media element can report
  // its fake short duration after a real one has already been shown.
  if (state.lastDuration > 0 && total < state.lastDuration - 2) return;
  // The media duration caught up with the metadata: the stream is complete.
  if (state.partialStream && real > 0) {
    const media = Number(engine.duration) || 0;
    if (media > 0 && Math.abs(media - real) <= 2) state.partialStream = false;
  }
  if (total > 0) state.lastDuration = total;
  const ratio = total > 0 ? Math.min(1, current / total) : 0;
  const label = fmtTime(current);
  const totalLabel = fmtTime(total);

  $$('[data-time-current]').forEach((node) => { node.textContent = label; });
  $$('[data-time-total]').forEach((node) => { node.textContent = totalLabel; });
  $$('[data-scale-fill]').forEach((fill) => { fill.style.width = `${ratio * 100}%`; });
  $$('[data-scale-head]').forEach((head) => { head.style.left = `${ratio * 100}%`; });
  $$('[data-seek]').forEach((seek) => {
    if (document.activeElement !== seek) seek.value = String(Math.round(ratio * 1000));
  });
  lyrics.sync(current);
}

/**
 * Leaving the full player (SPEC_03: the `is-now` class comes off).
 *
 * The cover overlay used to keep its last frame after the body class was gone
 * and, with Windows animations disabled, could draw over the bar's metadata
 * and buttons. Hiding the canvas is CSS's job (`body:not(.is-now) .coverviz`);
 * here we explicitly refit every canvas for its new box and wipe the buffers,
 * so no stale pixels survive even if the animation loop is not running.
 */
function leaveNow() {
  stopCoverMotion();
  if (!visualizer) return;
  visualizer.resize();
  visualizer.clear();
}

export { renderNow, paintArtists, renderMini, renderActiveRows, renderTransport, updateTimeline, effectiveDuration, leaveNow };
