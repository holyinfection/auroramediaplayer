// Dislikes: «Не то» marks, shared by every track row and both player views.
//
// The backend stores timestamps in seconds and returns the active marks wrapped
// in {list}; locally they are kept in ms. Everything is normalised here so the
// UI and the weights always agree with service/store.py + service/wave.py.
// This is a leaf: it never imports playback, views or transport.

import { api } from './state.js';
import { toast } from './ui.js';

export const dislikes = { list: [], updated: 0 };

const DAY_MS = 86400000;
const TTL_DAYS = 21;   // store.DISLIKE_DAYS: the mark is active this long
const FULL_DAYS = 7;   // store.DISLIKE_FULL_DAYS: weight 0 only for this long

/** Ids may arrive as `source:id`; the backend stores and compares the bare last part. */
function bareId(value) {
  if (value === null || value === undefined) return '';
  let raw = value;
  if (typeof raw === 'object') raw = raw.id ?? raw.track_id ?? raw.artist_id ?? '';
  const text = String(raw).trim();
  return text ? text.split(':').pop() : '';
}

/** Backend writes seconds (time.time()), local pushes write ms (Date.now()). */
function toMs(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return 0;
  return number < 1e12 ? number * 1000 : number;
}

function normalize(item) {
  if (!item || typeof item !== 'object') return null;
  const track_id = bareId(item.track_id ?? item.id);
  if (!track_id) return null;
  return {
    ...item,
    track_id,
    artist_id: bareId(item.artist_id ?? item.artistId ?? ''),
    timestamp: toMs(item.timestamp),
  };
}

function ageDays(item, now = Date.now()) {
  if (!item.timestamp) return 0;   // wave.py treats a missing stamp as "just now"
  return Math.max(0, (now - item.timestamp) / DAY_MS);
}

function active(now = Date.now()) {
  return dislikes.list.map(normalize).filter((item) => item && ageDays(item, now) < TTL_DAYS);
}

/** Track ids are stored bare; a track object, its key or a raw id are all accepted. */
function trackIdOf(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') return bareId(value.id ?? value.track_id);
  return bareId(value);
}

/** The artist to record with a dislike / check for the artist weight. */
export function artistIdOf(track) {
  if (!track || typeof track !== 'object') return '';
  const first = (list) => (Array.isArray(list) ? list[0] : list);
  const candidates = [
    track.artist_id,
    track.artistId,
    first(track.artist_ids),
    first(track.artistIds),
  ];
  for (const value of candidates) {
    const id = bareId(value);
    if (id) return id;
  }
  return bareId(first(track.artists));
}

/** The active marks from disk; never throws, a failed read just means "none". */
export async function loadDislikes() {
  try {
    const data = await api.get('/api/dislikes/list');
    const list = Array.isArray(data) ? data : Array.isArray(data?.list) ? data.list : [];
    dislikes.list = list.map(normalize).filter(Boolean);
    dislikes.updated = Date.now();
  } catch {
    dislikes.list = [];
  }
  return dislikes.list;
}

/**
 * Record one dislike. Returns true when the track is now marked (also when it
 * already was — the backend has no per-track remove route, so this is not a
 * toggle-off). Source prefixes are stripped from both ids, like the backend
 * strips the track id on the way in.
 */
export async function addDislike(trackId, artistId = '') {
  const id = trackIdOf(typeof trackId === 'object' ? trackId : { id: trackId });
  if (!id) return false;
  const artist = bareId(artistId);
  if (isDisliked(id)) return true;
  await api.post('/api/dislikes/add', { track_id: id, artist_id: artist });
  if (!isDisliked(id)) {
    dislikes.list.push({ track_id: id, artist_id: artist, timestamp: Date.now(), daysLeft: TTL_DAYS });
  }
  dislikes.updated = Date.now();
  return true;
}

export async function clearDislikes() {
  await api.post('/api/dislikes/clear', {});
  dislikes.list = [];
  dislikes.updated = Date.now();
  toast('Список дизлайков очищен');
  return true;
}

/** True while the mark is younger than the 21-day lifetime. */
export function isDisliked(trackOrId) {
  const id = trackIdOf(trackOrId);
  if (!id) return false;
  const now = Date.now();
  return dislikes.list.some((raw) => {
    const item = normalize(raw);
    return Boolean(item) && item.track_id === id && ageDays(item, now) < TTL_DAYS;
  });
}

/**
 * Same arithmetic as wave.dislike_factor: a track marked less than 7 days ago
 * weighs 0, from 7 to 21 days 0.25; two dislikes of the same artist in 24 h
 * halve the artist's weight. Expired marks are ignored.
 */
export function getDislikeWeight(trackId, artistId) {
  const now = Date.now();
  const track = trackIdOf(trackId);
  const artists = new Set();
  const addArtists = (value) => {
    if (Array.isArray(value)) value.forEach(addArtists);
    else if (value && typeof value === 'object') {
      addArtists(value.id);
      addArtists(value.artist_id);
      addArtists(value.artist_ids);
    } else {
      const id = bareId(value);
      if (id) artists.add(id);
    }
  };
  addArtists(artistId);
  let weight = 1;
  const items = active(now);
  for (const item of items) {
    if (!track || item.track_id !== track) continue;
    if (ageDays(item, now) < FULL_DAYS) return 0;
    weight *= 0.25;
  }
  const recent = items.filter((item) => ageDays(item, now) < 1);
  const penalised = new Set();
  for (const item of recent) {
    const artist = item.artist_id;
    if (!artist || !artists.has(artist) || penalised.has(artist)) continue;
    const count24 = recent.filter((other) => other.artist_id === artist).length;
    if (count24 >= 2) {
      penalised.add(artist);
      weight *= 0.5;
    }
  }
  return weight;
}
