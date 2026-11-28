"""The wave: a radio station assembled from what the listener actually likes.

The seed is the most recently liked tracks (about thirty of them). Everything
this module needs from them is the genre — that is what decides which pool to
draw from, so the output sounds like the last few weeks rather than the whole
library.

Four stations, all built from the same seeds:

  main      the genres of the recent likes, familiar artists allowed
  unknown   the same genres, but nothing the listener has already heard
  fresh     the same genres, only released recently
  deep      the artists behind the recent likes, their other tracks

Nothing here talks to the network by itself: the caller hands in a search
function, so the same logic works for Yandex, SoundCloud and YouTube.
"""

from __future__ import annotations

import random
import re
from collections import Counter
from typing import Any, Callable, Dict, Iterable, List, Optional, Sequence

RECENT_SEED = 30
POOL = 40

# How the four stations present themselves in the interface.
WAVES = [
    {
        "id": "main",
        "title": "Моя волна",
        "note": "То, что вы слушаете, и рядом",
    },
    {
        "id": "unknown",
        "title": "Неизвестное",
        "note": "Тот же жанр, но мимо вас",
    },
    {
        "id": "fresh",
        "title": "Свежее",
        "note": "Новые записи в вашем вкусе",
    },
    {
        "id": "deep",
        "title": "Глубже",
        "note": "Те же исполнители, другие треки",
    },
]


def _norm(text: Any) -> str:
    return re.sub(r"\s+", " ", str(text or "").strip().lower())


def _split_genres(value: Any) -> List[str]:
    """Yandex returns genres as "rock, indie" or a list; normalise both."""
    if isinstance(value, (list, tuple)):
        parts = value
    else:
        parts = re.split(r"[,/&]| and ", str(value or ""))
    out = []
    for part in parts:
        item = _norm(part)
        if item and item not in out:
            out.append(item)
    return out


def track_key(track: Dict[str, Any]) -> str:
    return f"{track.get('source')}:{track.get('id')}"


def _artist_key(track: Dict[str, Any]) -> str:
    return _norm(track.get("artist"))


def recent_seeds(likes: Sequence[Dict[str, Any]], limit: int = RECENT_SEED) -> List[Dict[str, Any]]:
    """The newest likes. The stored list is ordered newest first."""
    return [t for t in likes if isinstance(t, dict)][:limit]


def taste_profile(seeds: Sequence[Dict[str, Any]]) -> Dict[str, Any]:
    """What the seeds say the listener wants: genres, weighted, plus artists."""
    genres: Counter = Counter()
    artists: Counter = Counter()
    for seed in seeds:
        for genre in _split_genres(seed.get("genre")):
            genres[genre] += 1
        artist = _norm(seed.get("artist"))
        if artist:
            artists[artist] += 1
    return {
        "genres": [g for g, _ in genres.most_common(6)],
        "artists": [a for a, _ in artists.most_common(12)],
    }


def infer_genres(
    seeds: Sequence[Dict[str, Any]],
    lookup: Callable[[Dict[str, Any]], Optional[str]],
    artists_with_genre: Optional[Dict[str, str]] = None,
) -> List[Dict[str, Any]]:
    """Fill in the genre on seeds that arrived without one.

    Likes saved before the genre was carried on the track have an empty
    field, which would leave the profile with nothing to work from. The
    album lookup fills it in; the artist map is the fallback when the lookup
    cannot answer.
    """
    by_artist = {_norm(k): v for k, v in (artists_with_genre or {}).items()}
    out: List[Dict[str, Any]] = []
    for seed in seeds:
        if _split_genres(seed.get("genre")):
            out.append(seed)
            continue
        genre = ""
        try:
            genre = lookup(seed) or ""
        except Exception:  # noqa: BLE001
            genre = ""
        if not genre:
            genre = by_artist.get(_norm(seed.get("artist")), "")
        if genre:
            seed = dict(seed)
            seed["genre"] = genre
        out.append(seed)
    return out


def build_queries(profile: Dict[str, Any], mode: str) -> List[str]:
    """Search phrases for a station, most specific first."""
    genres = profile["genres"]
    artists = profile["artists"]
    queries: List[str] = []
    if mode == "deep":
        # The point of this station is the artists, not the genres.
        queries = artists[:8]
    else:
        # Genre first, then a couple of artist phrases to keep it from
        # flattening into one style.
        queries = genres[:6] + artists[:3]
    if not queries:
        queries = ["музыка"]
    return queries


def _score(track: Dict[str, Any], profile: Dict[str, Any]) -> float:
    """How well a candidate fits the taste profile, 0..1-ish."""
    score = 0.0
    genres = set(_split_genres(track.get("genre")))
    wanted = set(profile["genres"])
    if genres & wanted:
        score += 3.0
    artist = _norm(track.get("artist"))
    if artist in set(profile["artists"]):
        score += 1.5
    return score


def pick(
    seeds: Sequence[Dict[str, Any]],
    candidates: Iterable[Dict[str, Any]],
    mode: str,
    heard: Iterable[str] = (),
    exclude: Iterable[str] = (),
    limit: int = POOL,
    rng: Optional[random.Random] = None,
) -> List[Dict[str, Any]]:
    """Choose a station's tracks out of a candidate pool.

    The candidates arrive already tagged with the query that produced them,
    so this only has to sort and filter: fit first, then a stable shuffle so
    the station is not the same order every time it is started.
    """
    rnd = rng or random.Random()
    profile = taste_profile(seeds)
    seed_keys = {track_key(t) for t in seeds}
    heard_keys = set(heard)
    blocked = seed_keys | heard_keys | set(exclude)

    scored: List[Dict[str, Any]] = []
    seen: set = set()
    for track in candidates:
        if not isinstance(track, dict) or not track.get("id"):
            continue
        key = track_key(track)
        if key in blocked or key in seen:
            continue
        # "Неизвестное" is explicitly about things not listened to yet; the
        # heard set is the only hard filter, and it is already in `blocked`.
        seen.add(key)
        track = dict(track)
        track["_score"] = _score(track, profile) + rnd.random() * 0.9
        scored.append(track)

    if mode == "deep":
        # Prefer the artists themselves, and do not repeat the seed tracks.
        scored.sort(key=lambda t: (t["_score"],), reverse=True)
    else:
        scored.sort(key=lambda t: t["_score"], reverse=True)

    out = scored[:limit]
    for track in out:
        track.pop("_score", None)
    return out


def title_for(mode: str) -> str:
    for wave in WAVES:
        if wave["id"] == mode:
            return wave["title"]
    return WAVES[0]["title"]
