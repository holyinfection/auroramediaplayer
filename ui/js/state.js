// state store: settings, tracks, playlists, queue. One source of truth.

import { Api } from './api.js';

const STORAGE_KEY = 'aurora.state.v1';

export const state = {
  api: null,
  settings: null,
  yandex: { signed_in: false },
  sources: { yt: true, yandex: false, soundcloud: false },
  library: [],          // liked / saved tracks, mixed sources
  results: [],          // current search results
  playlists: [],
  queue: [],
  queueIndex: -1,
  current: null,        // track object
  lyrics: null,         // { lines, plain, found }
  playing: false,
  buffering: false,
  token: null,          // active stream token
  playGeneration: 0,    // monotonic counter of playback attempts
  isResolving: false,   // true while the current track is being resolved
  streamWatcher: null,  // interval that waits for a partial stream to finish
  partialStream: false, // true while a downloaded stream is still incomplete
  lastDuration: 0,      // last duration shown for the current track, seconds
  currentKeyAtTimeline: '', // track key that lastDuration belongs to
  deviceCode: null,     // pending yandex device flow
  bypass: null,         // zapret status
  searchSource: 'yandex',
  view: 'wave',
  previousView: 'search',
  repeat: 'off',        // off | all | one
  shuffle: false,       // play the queue in random order
  crossfade: 0,         // seconds, 0 disables it
  // Navigation params. These are mirrored into the URL so a reload or a
  // history move lands on the same screen instead of the default one.
  query: '',
  artistId: null,
  artistMode: null,     // null | 'tracks' | 'albums'
  openPlaylistId: null,
};

export const listeners = new Set();

// Shared between modules: the API client and the saved settings. They are
// live bindings, so a module that reads `settings` sees every update made by
// settings-view without holding a copy of its own.
export let api = null;
export let settings = null;
export let pendingSettings = {};
export let currentQueueSource = 'library';

export function setSettings(next) {
  settings = next;
  state.settings = next;
  if (next?.waveSeeds) state.waveSeeds = next.waveSeeds;
}

export function setPendingSettings(next) {
  pendingSettings = next;
}

export function setQueueSource(source) {
  currentQueueSource = source;
}

export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function notify(patch = null) {
  if (patch) Object.assign(state, patch);
  listeners.forEach((fn) => {
    try {
      fn(state);
    } catch (err) {
      console.error(err);
    }
  });
}

export function initApi(base) {
  api = new Api(base);
  state.api = api;
  return api;
}

// ------------------------------------------------------------- persistence
const LOCAL_KEYS = [
  'searchSource',
  'queue',
  'queueIndex',
  'repeat',
  'shuffle',
  // Remembered so a fresh start reopens the last screen. The URL carries the
  // same information for reloads and history moves.
  'view',
  'query',
  'artistId',
  'artistMode',
  'openPlaylistId',
];

export function saveLocal() {
  try {
    const payload = {};
    for (const key of LOCAL_KEYS) payload[key] = state[key];
    localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
  } catch {
    /* storage may be full or blocked */
  }
}

export function loadLocal() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const payload = JSON.parse(raw);
    for (const key of LOCAL_KEYS) {
      if (payload[key] !== undefined) state[key] = payload[key];
    }
  } catch {
    /* ignore corrupt state */
  }
}

// --------------------------------------------------------------- helpers
export function trackKey(track) {
  if (!track) return '';
  return `${track.source}:${track.id}`;
}

export function sameTrack(a, b) {
  return trackKey(a) === trackKey(b) && Boolean(a) && Boolean(b);
}

export function findPlaylist(id) {
  return state.playlists.find((p) => p.id === id) || null;
}

export function isLiked(track) {
  if (!track) return false;
  const key = trackKey(track);
  return state.library.some((item) => trackKey(item) === key);
}