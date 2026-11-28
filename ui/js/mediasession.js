// System media integration: Windows shows the track in its media popup and
// sends the hardware play/pause/next keys here. Without this the keyboard
// keys do nothing while Aurora is in the background.

import { icon, SOURCE_LABEL } from './icons.js';

let handlers = null;
let lastKey = '';

function supported() {
  return typeof navigator !== 'undefined' && 'mediaSession' in navigator;
}

/** Wire the hardware keys once. Callbacks are swapped on each track change. */
export function bindMediaSession(callbacks) {
  if (!supported()) return false;
  handlers = callbacks;

  const actions = {
    play: () => handlers?.play(),
    pause: () => handlers?.pause(),
    stop: () => handlers?.pause(),
    previoustrack: () => handlers?.prev(),
    nexttrack: () => handlers?.next(),
    seekbackward: (details) => handlers?.seek(-(details?.seekOffset || 10)),
    seekforward: (details) => handlers?.seek(details?.seekOffset || 10),
    seekto: (details) => handlers?.seekTo(details?.seekTime || 0),
  };

  for (const [action, fn] of Object.entries(actions)) {
    try {
      navigator.mediaSession.setActionHandler(action, fn);
    } catch {
      /* an unsupported action is fine, the rest still work */
    }
  }
  return true;
}

/** Cover art as a data URL, since the popup cannot read local files. */
function artworkFor(track) {
  const cover = track?.cover || '';
  if (!cover) return [];
  const url = cover.startsWith('http') || cover.startsWith('data:') ? cover : `http://127.0.0.1/media/cover/${encodeURIComponent(String(cover).split(/[\\/]/).pop())}`;
  return [
    { src: url, sizes: '96x96', type: 'image/jpeg' },
    { src: url, sizes: '256x256', type: 'image/jpeg' },
  ];
}

/** Push the current track and playback position into the system popup. */
export function updateMediaSession(track, { playing = false, position = 0, duration = 0 } = {}) {
  if (!supported() || !track) return;
  const metadata = {
    title: track.title || 'Без названия',
    artist: track.artist || '',
    album: track.album || SOURCE_LABEL[track.source] || '',
    artwork: artworkFor(track),
  };

  // setMetadata is cheap but not free; only rebuild when the track changes.
  const key = `${track.source}:${track.id}`;
  if (key !== lastKey) {
    try {
      navigator.mediaSession.metadata = new MediaMetadata(metadata);
      lastKey = key;
    } catch {
      /* some builds reject artwork; retry without it */
      try {
        navigator.mediaSession.metadata = new MediaMetadata({ ...metadata, artwork: [] });
        lastKey = key;
      } catch {
        /* give up quietly, keys still work */
      }
    }
  }

  try {
    navigator.mediaSession.playbackState = playing ? 'playing' : 'paused';
  } catch {
    /* ignore */
  }

  if (duration > 0 && Number.isFinite(duration)) {
    try {
      navigator.mediaSession.setPositionState({
        duration,
        position: Math.min(Math.max(0, position), duration),
        playbackRate: 1,
      });
    } catch {
      /* position state is optional */
    }
  }
}

/** Clear the popup when nothing is loaded. */
export function clearMediaSession() {
  if (!supported()) return;
  try {
    navigator.mediaSession.metadata = null;
    navigator.mediaSession.playbackState = 'none';
  } catch {
    /* ignore */
  }
  lastKey = '';
}
