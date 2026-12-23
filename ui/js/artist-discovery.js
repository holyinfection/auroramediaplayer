import { api } from './state.js';

function coverUrl(raw) {
  if (!raw) return '';
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'object') return String(raw.url || raw.uri || raw.src || '');
  return '';
}

export function normalizeArtist(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const type = raw.type ?? raw.kind;
  if (type && !/artist|артист/i.test(String(type))) return null;
  const rawId = raw.id ?? raw.artist_id ?? raw.artistId;
  if (rawId === null || rawId === undefined || rawId === '') return null;
  const id = String(rawId).trim();
  if (!id) return null;
  const name = String(raw.name || raw.artist_name || raw.title || id).trim();
  const cover = coverUrl(raw.cover || raw.avatar || raw.image || raw.photo || raw.thumbnail || raw.cover_url || raw.avatar_url);
  return { id, name, cover };
}

function uniq(list) {
  const map = new Map();
  for (const item of list) {
    const artist = normalizeArtist(item);
    if (artist && !map.has(artist.id)) map.set(artist.id, artist);
  }
  return [...map.values()];
}

function extractArtists(data) {
  if (Array.isArray(data)) return uniq(data);
  if (!data || typeof data !== 'object') return [];
  const out = [];
  const take = (value) => {
    if (!value) return;
    if (Array.isArray(value)) out.push(...value);
    else if (typeof value === 'object') {
      if (value.id) out.push(value);
      else {
        if (Array.isArray(value.items)) out.push(...value.items);
        if (Array.isArray(value.artists)) out.push(...value.artists);
        if (Array.isArray(value.results)) out.push(...value.results);
      }
    }
  };
  take(data.artists);
  take(data.items);
  take(data.results);
  take(data.data);
  if (Array.isArray(data.tracks)) {
    for (const track of data.tracks) {
      if (Array.isArray(track?.artists)) out.push(...track.artists);
    }
  }
  return uniq(out);
}

async function searchArtists(query, limit, extra = {}) {
  try {
    const data = await api.get('/api/search', { q: query, kind: 'artist', type: 'artist', limit, ...extra });
    return extractArtists(data);
  } catch {
    return null;
  }
}

// Onboarding and search resolve the same names. Share in-flight requests
// and successful results, but allow another try after a failed lookup.
const portraits = new Map();

export function findArtist(name) {
  const key = name.trim().toLowerCase();
  if (!portraits.has(key)) {
    const lookup = searchArtists(name, 1).then((hits) => {
      const artist = hits?.[0];
      if (!artist?.cover) portraits.delete(key);
      return artist;
    });
    portraits.set(key, lookup);
  }
  return portraits.get(key);
}

export async function relatedArtists(names, limit = 20, artistId) {
  return (await searchArtists(names.join('|'), limit, { similar: 1, artist_id: artistId })) || [];
}

export function portrait(artist) {
  const img = document.createElement('img');
  img.alt = '';
  img.loading = 'lazy';
  img.referrerPolicy = 'no-referrer';
  img.addEventListener('error', () => img.remove(), { once: true });
  img.src = artist.cover;
  return img;
}
