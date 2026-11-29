"""The wave: an endless station grown from what the listener actually likes.

This module is deliberately pure: it never touches the network. Everything it
needs arrives as data — the liked tracks, a similarity lookup for artists, and
a track source. The caller (`app.py`) owns the caching and the fetching.

How the station is built
------------------------
Nothing here ever searches for a genre by name. That was the old behaviour and
it produced stations that sounded like a keyword, not like the listener. The
signals are, in order of weight:

  artist affinity   the liked artists, expanded one hop through Yandex's own
                    "similar artists" graph. An artist that shows up as similar
                    to six of the things you like is genuinely close; one that
                    shows up once is noise. This is collaborative filtering
                    rebuilt from the API's graph, and it is the main signal.
  genre affinity    genre strings carried on albums and artists, matched as
                    metadata. A breadth term: it reaches tracks by artists the
                    graph missed, and keeps the stream coherent.
  popularity        a weak tiebreaker so a real track beats an obscure B-side.

Diversity is applied when a track is *emitted*, not baked into the score, so a
re-scored pool does not produce the same order twice. That is what makes the
station feel alive instead of like a sorted list.

Everything is a function of the arguments, so the same inputs give the same
station: that is what makes the ordering testable.
"""

from __future__ import annotations

import math
import random
import re
import time
from collections import Counter
from typing import Any, Callable, Dict, Iterable, List, Optional, Sequence, Set

# --------------------------------------------------------------- tuning knobs
# Every number that shapes the station lives here, so it can be changed without
# reading the scoring code.
CONFIG: Dict[str, Any] = {
    # relevance weights, they sum to 1.0
    "w_artist": 0.50,
    "w_genre": 0.30,
    "w_popularity": 0.20,
    # how artist affinity is assembled from the similarity graph
    "decay_days": 180,        # taste half-life, in days
    "edge_decay": 0.85,       # similarity loses this much per rank step
    "second_hop": 0.35,       # a friend-of-a-friend counts this much
    "max_rank": 24,           # ignore neighbours past this position
    # modifiers applied after the relevance score
    "familiar": 0.45,         # playing something already liked
    "familiar_quota": 0.30,   # but no more than this share of recent picks
    "repeat_penalty": 0.0,    # played this week: not again
    "explore": 0.12,          # a nudge towards artists barely heard yet
    # diversity at emission time
    "mmr_artist": 0.35,
    "mmr_genre": 0.12,
    "mmr_album": 0.08,
    # pool sizes
    "batch": 10,
    "tracks_per_artist": 8,
}

# Genres arrive with inconsistent spelling on every source. These are folded
# onto one canonical name so the profile does not split "r'n'b" / "rnb".
GENRE_ALIASES: Dict[str, str] = {
    "r'n'b": "r&b",
    "rnb": "r&b",
    "rhythm and blues": "r&b",
    "rhythm & blues": "r&b",
    "hip hop": "hip-hop",
    "hiphop": "hip-hop",
    "alt rock": "alternative",
    "alt-rock": "alternative",
    "alternative rock": "alternative",
    "electronica": "electronic",
    "drum and bass": "drum & bass",
    "dnb": "drum & bass",
    "d&b": "drum & bass",
    "drum'n'bass": "drum & bass",
    "rock-n-roll": "rock & roll",
    "rock'n'roll": "rock & roll",
    "rhythm-n-blues": "r&b",
}


def _norm(text: Any) -> str:
    return re.sub(r"\s+", " ", str(text or "").strip().lower())


def canonical_genre(value: Any) -> str:
    """One spelling per genre, so counts are not split across variants."""
    key = _norm(value)
    return GENRE_ALIASES.get(key, key)


def split_genres(value: Any) -> List[str]:
    """Yandex writes genres as "rock, indie" or as a list; normalise both."""
    if isinstance(value, (list, tuple)):
        parts = value
    else:
        parts = re.split(r"[,/;&]| and ", str(value or ""))
    out: List[str] = []
    for part in parts:
        item = canonical_genre(part)
        if item and item not in out:
            out.append(item)
    return out


def track_key(track: Dict[str, Any]) -> str:
    return f"{track.get('source')}:{track.get('id')}"


def _artist_ids(track: Dict[str, Any]) -> List[str]:
    ids = track.get("artist_ids") or []
    if isinstance(ids, str):
        ids = [ids]
    out = [str(i) for i in ids if i]
    if not out and track.get("artist_id"):
        out = [str(track["artist_id"])]
    return out


def _artist_names(track: Dict[str, Any]) -> List[str]:
    artists = track.get("artists") or []
    names = [_norm(a.get("name")) for a in artists if isinstance(a, dict) and a.get("name")]
    if not names and track.get("artist"):
        names = [_norm(part) for part in str(track["artist"]).split(",")]
    return [n for n in names if n]


# ------------------------------------------------------------------ taste
def recent_seeds(likes: Sequence[Dict[str, Any]], limit: int = 400) -> List[Dict[str, Any]]:
    """The liked tracks, newest first. All of them are useful, not just 30."""
    return [t for t in likes if isinstance(t, dict)][:limit]


def seed_weights(
    seeds: Sequence[Dict[str, Any]],
    now: Optional[float] = None,
    likes_at: Optional[Dict[str, float]] = None,
) -> Dict[str, float]:
    """How much each liked artist counts, 0..1, the top one being 1.0.

    Two things matter: how many tracks of that artist are liked, and how
    recently. The count is logarithmic on purpose — an artist with 80 likes
    must not own the whole station — and the age halves every ~125 days.
    """
    now = now or time.time()
    counts: Counter = Counter()
    newest: Dict[str, float] = {}
    for seed in seeds:
        stamp = None
        if likes_at:
            stamp = likes_at.get(track_key(seed))
        for artist_id in _artist_ids(seed):
            counts[artist_id] += 1
            if stamp and (artist_id not in newest or stamp > newest[artist_id]):
                newest[artist_id] = stamp

    decay_days = CONFIG["decay_days"]
    raw: Dict[str, float] = {}
    for artist_id, count in counts.items():
        age_days = 0.0
        if artist_id in newest:
            age_days = max(0.0, (now - newest[artist_id]) / 86400.0)
        raw[artist_id] = math.log1p(count) * math.exp(-age_days / decay_days)

    if not raw:
        return {}
    top = max(raw.values()) or 1.0
    return {k: v / top for k, v in raw.items()}


def genre_profile(seeds: Sequence[Dict[str, Any]], weights: Dict[str, float]) -> Dict[str, float]:
    """Weighted genre counts from the seeds, scaled to 0..1."""
    counts: Counter = Counter()
    for seed in seeds:
        weight = 0.0
        for artist_id in _artist_ids(seed):
            weight = max(weight, weights.get(artist_id, 0.0))
        if weight <= 0:
            weight = 0.35          # a seed we could not weight still says something
        for genre in split_genres(seed.get("genre")):
            counts[genre] += weight
    if not counts:
        return {}
    top = max(counts.values()) or 1.0
    return {k: v / top for k, v in counts.items()}


def taste_profile(
    seeds: Sequence[Dict[str, Any]],
    likes_at: Optional[Dict[str, float]] = None,
) -> Dict[str, Any]:
    weights = seed_weights(seeds, likes_at=likes_at)
    return {
        "artists": weights,
        "genres": genre_profile(seeds, weights),
        # kept for the interface, which shows what the station is made of
        "top_genres": [g for g, _ in sorted(genre_profile(seeds, weights).items(), key=lambda kv: -kv[1])[:6]],
    }


def build_affinity(
    seed_artists: Dict[str, float],
    similar: Callable[[str], Sequence[str]],
    second_hop: bool = True,
) -> Dict[str, float]:
    """Artist id -> affinity 0..1, expanded one hop through the similar graph.

    The similarity endpoint returns an unordered list with no scores, so
    position is the only signal. Aggregating over *all* seeds is what replaces
    the missing score: corroboration from independent seeds compounds, and the
    saturating curve stops one strong seed from dominating.

    `similar` is a caching lookup supplied by the caller; it must never raise.
    """
    evidence: Dict[str, float] = {}
    edge_decay = CONFIG["edge_decay"]
    max_rank = CONFIG["max_rank"]

    for seed_id, weight in seed_artists.items():
        if weight <= 0:
            continue
        evidence[seed_id] = evidence.get(seed_id, 0.0) + weight
        try:
            neighbours = list(similar(seed_id))[:max_rank]
        except Exception:  # noqa: BLE001
            neighbours = []
        for rank, neighbour in enumerate(neighbours):
            if not neighbour or str(neighbour) == seed_id:
                continue
            evidence[str(neighbour)] = (
                evidence.get(str(neighbour), 0.0) + weight * (edge_decay ** rank)
            )

    if second_hop:
        # A single friend-of-a-friend pass, at a discount. Without it the graph
        # only ever reaches artists directly next to the seeds, which makes a
        # small library feel repetitive very quickly.
        first_hop = [n for n in evidence if n not in seed_artists]
        for artist_id in sorted(first_hop, key=lambda a: -evidence.get(a, 0.0))[:12]:
            base = evidence.get(artist_id, 0.0)
            try:
                neighbours = list(similar(artist_id))[:max_rank]
            except Exception:  # noqa: BLE001
                neighbours = []
            for rank, neighbour in enumerate(neighbours):
                key = str(neighbour)
                if not key or key == artist_id:
                    continue
                evidence[key] = evidence.get(key, 0.0) + (
                    base * CONFIG["second_hop"] * (edge_decay ** rank)
                )

    # Saturate: x=1 gives 0.63, x=2 gives 0.86, x=3 gives 0.95.
    return {artist_id: 1.0 - math.exp(-max(0.0, value)) for artist_id, value in evidence.items()}


# ------------------------------------------------------------- candidates
def _popularity(track: Dict[str, Any]) -> float:
    """A weak quality prior, 0..1. Missing data scores as an average track."""
    raw = track.get("popularity") or track.get("likes") or track.get("play_count")
    if raw is None:
        return 0.5
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return 0.5
    if value <= 0:
        return 0.0
    # log scale: the difference between 10 and 1000 matters more than 1e6 vs 1e5
    return min(1.0, math.log1p(value) / math.log1p(1_000_000))


def relevance(
    track: Dict[str, Any],
    affinity: Dict[str, float],
    genres: Dict[str, float],
) -> float:
    """How well one candidate fits the taste, 0..1."""
    artist_score = 0.0
    for artist_id in _artist_ids(track):
        artist_score = max(artist_score, affinity.get(artist_id, 0.0))

    track_genres = split_genres(track.get("genre"))
    genre_score = 0.0
    if track_genres:
        # max, not mean: a track tagged "rock, indie" should score on its
        # strongest match instead of being diluted by the second tag.
        matches = [genres.get(g, 0.0) for g in track_genres]
        genre_score = max(matches)
        extra = sum(1 for m in matches if m > 0.2) - 1
        if extra > 0:
            genre_score = min(1.0, genre_score + 0.10 * extra)

    return (
        CONFIG["w_artist"] * artist_score
        + CONFIG["w_genre"] * genre_score
        + CONFIG["w_popularity"] * _popularity(track)
    )


def _fits_duration(track: Dict[str, Any]) -> bool:
    duration = track.get("duration") or 0
    try:
        duration = float(duration)
    except (TypeError, ValueError):
        return True
    if not duration:
        return True
    return 45 <= duration <= 12 * 60


def rank_pool(
    seeds: Sequence[Dict[str, Any]],
    candidates: Iterable[Dict[str, Any]],
    affinity: Dict[str, float],
    genres: Dict[str, float],
    played: Iterable[str] = (),
    exclude: Iterable[str] = (),
    familiar: Iterable[str] = (),
    rng: Optional[random.Random] = None,
    limit: int = 300,
) -> List[Dict[str, Any]]:
    """Stage 1 and 2: filter the pool, then score everything in it."""
    rnd = rng or random.Random()
    session_played = set(played)
    blocked = session_played | set(exclude) | {track_key(t) for t in seeds}
    known = set(familiar)

    scored: List[Dict[str, Any]] = []
    seen: Set[str] = set()
    for track in candidates:
        if not isinstance(track, dict) or not track.get("id"):
            continue
        key = track_key(track)
        if key in blocked or key in seen:
            continue
        if not _fits_duration(track):
            continue
        seen.add(key)

        track = dict(track)
        score = relevance(track, affinity, genres)
        # Familiarity is a small nudge, not a disqualifier: radio has to play
        # something recognisable now and then. The share is capped later.
        if key in known:
            score *= CONFIG["familiar"]
        # A little jitter keeps two runs of the same station from being
        # identical while leaving the ordering essentially intact.
        track["_score"] = score + rnd.random() * 0.02
        track["_familiar"] = key in known
        scored.append(track)

    scored.sort(key=lambda t: t["_score"], reverse=True)
    return scored[:limit]


def _genre_overlap(a: Iterable[str], b: Iterable[str]) -> float:
    left, right = set(a), set(b)
    if not left or not right:
        return 0.0
    return len(left & right) / len(left | right)


def emit(
    pool: Sequence[Dict[str, Any]],
    count: int,
    already: Iterable[str] = (),
    rng: Optional[random.Random] = None,
) -> List[Dict[str, Any]]:
    """Stage 4: pick the next tracks, discouraging repetition as we go.

    Diversity is applied here rather than in the score so that the same pool
    does not always produce the same order; the windows move as tracks are
    emitted, which is what a listener actually experiences.
    """
    rnd = rng or random.Random()
    played = set(already)
    chosen: List[Dict[str, Any]] = []
    recent_artists: List[Set[str]] = []     # id sets of the last few tracks
    recent_genres: List[Set[str]] = []
    recent_albums: List[str] = []
    familiar_share_window: List[bool] = []

    available = [t for t in pool if track_key(t) not in played]
    while available and len(chosen) < count:
        best = None
        best_value = -1e9
        for track in available:
            value = track.get("_score", 0.0)
            artists = set(_artist_ids(track))
            genres = set(split_genres(track.get("genre")))
            album = str(track.get("album_id") or "")

            # Same artist in the last three tracks is the most noticeable
            # failure mode of a homemade station, so it loses almost always.
            if recent_artists and artists & recent_artists[-1]:
                value -= CONFIG["mmr_artist"]
            elif len(recent_artists) >= 3 and any(artists & r for r in recent_artists[-3:]):
                value -= CONFIG["mmr_artist"] * 0.5
            if recent_genres and _genre_overlap(genres, recent_genres[-1]) > 0.6:
                value -= CONFIG["mmr_genre"]
            if album and album in recent_albums[-15:]:
                value -= CONFIG["mmr_album"]

            # Keep familiar tracks to a share of the recent picks.
            if track.get("_familiar"):
                window = familiar_share_window[-10:]
                if window and sum(window) / len(window) >= CONFIG["familiar_quota"]:
                    value -= 0.25

            value += rnd.random() * 0.001     # stable tie-break
            if value > best_value:
                best_value = value
                best = track

        if best is None:
            break
        chosen.append(best)
        available.remove(best)
        recent_artists.append(set(_artist_ids(best)))
        recent_genres.append(set(split_genres(best.get("genre"))))
        recent_artists[:] = recent_artists[-3:]
        recent_genres[:] = recent_genres[-2:]
        album = str(best.get("album_id") or "")
        if album:
            recent_albums.append(album)
        familiar_share_window.append(bool(best.get("_familiar")))

    for track in chosen:
        track.pop("_score", None)
        track.pop("_familiar", None)
    return chosen


# ---------------------------------------------------------------- stations
# The names are what the listener sees; the ids are what the interface sends.
STATIONS = [
    {
        "id": "main",
        "title": "Волна",
        "note": "Смесь знакомого и нового — то, что подходит вам сейчас",
        "tone": "mix",
    },
    {
        "id": "discover",
        "title": "Незнакомое",
        "note": "Похожие исполнители, которых у вас ещё не было",
        "tone": "new",
    },
    {
        "id": "deep",
        "title": "Глубже",
        "note": "Ваши исполнители, но не те треки, что вы слушаете",
        "tone": "deep",
    },
    {
        "id": "familiar",
        "title": "Знакомое",
        "note": "Только то, что вы уже любите",
        "tone": "known",
    },
]

STATION_IDS = {station["id"] for station in STATIONS}

# Kept as an alias so older callers keep working.
WAVES = STATIONS


def station(mode: str) -> Dict[str, Any]:
    for item in STATIONS:
        if item["id"] == mode:
            return item
    return STATIONS[0]


def title_for(mode: str) -> str:
    return station(mode)["title"]


def station_pool(
    mode: str,
    pool: Sequence[Dict[str, Any]],
    affinity: Dict[str, float],
    seeds: Sequence[Dict[str, Any]],
    exclude: Iterable[str] = (),
) -> List[Dict[str, Any]]:
    """Narrow a ranked pool to what one station is allowed to play.

    Each station is a different corner of the same taste, so they share the
    scoring and differ only in which slice of the pool they accept.
    """
    blocked = set(exclude)
    seed_artists = set()
    for seed in seeds:
        seed_artists.update(_artist_ids(seed))

    out: List[Dict[str, Any]] = []
    for track in pool:
        if track_key(track) in blocked:
            continue
        artists = _artist_ids(track)
        affinity_here = max((affinity.get(a, 0.0) for a in artists), default=0.0)
        if mode == "familiar":
            # Only tracks by artists that are actually in the likes.
            if not (set(artists) & seed_artists):
                continue
        elif mode == "discover":
            # Nothing by an artist already liked, and it has to be adjacent.
            if set(artists) & seed_artists:
                continue
            if affinity_here < 0.12:
                continue
        elif mode == "deep":
            # Liked artists only, and the score has to come from the artist.
            if not (set(artists) & seed_artists):
                continue
            if track.get("_score", 0.0) < 0.12:
                continue
        else:
            if affinity_here < 0.05 and track.get("_score", 0.0) < 0.18:
                continue
        out.append(track)
    return out
