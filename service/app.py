"""Aurora local service.

A single asyncio HTTP server that the Electron shell talks to over
127.0.0.1. It owns everything that must not live in the renderer:

* Yandex Music OAuth (device flow) + likes + search + stream URLs
* SoundCloud / YouTube Music through yt-dlp
* Audio proxying with Range support (so Web Audio can read the samples)
* Synced lyrics from LRCLIB
* The built-in SoundCloud DPI bypass (zapret)
* Settings, playlists and DPAPI-sealed credentials on disk

Start with ``python service/app.py --port 12345``.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import logging
import mimetypes
import os
import random
import re
import signal
import sys
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

# The service modules import each other by bare name, so put ourselves on
# sys.path before importing them.
sys.path.insert(0, str(Path(__file__).resolve().parent))

import lyrics as lyrics_mod  # noqa: E402
import media as media_mod  # noqa: E402
import sources  # noqa: E402
import wave  # noqa: E402
import bypass as bypass_mod  # noqa: E402
import http_server  # noqa: E402
from store import (  # noqa: E402
    cache_dir,
    cover_dir,
    HISTORY_LIMIT,
    history_load,
    history_save,
    store,
)
from yandex import YandexError, YandexSession  # noqa: E402

LOG = logging.getLogger("aurora")
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s  %(levelname)-7s %(name)s  %(message)s",
)

HOST = "127.0.0.1"

state: Dict[str, Any] = {
    "yandex": None,       # YandexSession
    "device_id": "",      # stable per install
}

# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------


def _err(message: str, status: int = 400) -> tuple[int, Dict[str, Any]]:
    return status, {"error": message}


def _ok(payload: Any) -> tuple[int, Dict[str, Any]]:
    return 200, payload


def _read_json(body: bytes) -> Dict[str, Any]:
    if not body:
        return {}
    try:
        return json.loads(body.decode("utf-8"))
    except Exception:  # noqa: BLE001
        return {}


# ---------------------------------------------------------------------------
# Yandex session lifecycle
# ---------------------------------------------------------------------------


def yandex_session() -> Optional[YandexSession]:
    session = state.get("yandex")
    if session and session.token:
        return session
    creds = store.read_creds()
    token = creds.get("yandex_access") or ""
    if token:
        session = YandexSession(token)
        state["yandex"] = session
        return session
    return session if isinstance(session, YandexSession) else None


def require_yandex() -> YandexSession:
    session = yandex_session()
    if not session or not session.token:
        raise YandexError("нужно войти в Яндекс Музыку")
    return session


def persist_yandex(payload: Dict[str, Any]) -> None:
    creds = store.read_creds()
    creds["yandex_access"] = payload.get("access_token") or ""
    creds["yandex_refresh"] = payload.get("refresh_token") or ""
    creds["yandex_expires"] = int(time.time()) + int(payload.get("expires_in") or 0)
    store.write_creds(creds)


def restore_yandex() -> None:
    creds = store.read_creds()
    token = creds.get("yandex_access") or ""
    if not token:
        return
    session = YandexSession(token)
    try:
        info = session.account()
        LOG.info("Восстановлена сессия Яндекс Музыки: %s", info.get("login"))
    except YandexError as exc:
        LOG.warning("Токен Яндекс Музыки не работает (%s), пробую refresh", exc)
        refreshed = session.refresh(creds.get("yandex_refresh") or "")
        if refreshed:
            persist_yandex(refreshed)
        else:
            session = None
    if session:
        state["yandex"] = session



# ---------------------------------------------------------------------------
# routing
# ---------------------------------------------------------------------------

ROUTES: List[tuple[re.Pattern, Any]] = []


def route(pattern: str):
    def decorator(fn):
        ROUTES.append((re.compile(f"^{pattern}$"), fn))
        return fn

    return decorator


# ------------------------------------------------------------------ health
def _app_version() -> str:
    """Version from the launcher, falling back to package.json in a dev run."""
    from_env = os.environ.get("AURORA_VERSION")
    if from_env:
        return str(from_env)
    try:
        root = Path(os.environ.get("AURORA_ROOT") or Path(__file__).resolve().parent.parent)
        data = json.loads((root / "package.json").read_text("utf-8"))
        return str(data.get("version") or "0.0.0")
    except Exception:
        return "0.0.0"


APP_VERSION = _app_version()


# --------------------------------------------------------------- ui presence
# The UI reports which screen it is showing so the state can be inspected from
# outside the renderer (a browser tab, a debugging session, an audit). It is
# in-memory only: nothing is written to disk and it is never used to drive the
# interface itself.
_UI_STATE: Dict[str, Any] = {"view": None, "since": None}


@route(r"/api/ui-state")
async def ui_state(_match, _query, body):
    if body:
        try:
            payload = _read_json(body)
        except Exception:
            payload = {}
        view = payload.get("view") if isinstance(payload, dict) else None
        if isinstance(view, str) and view:
            _UI_STATE["view"] = view[:64]
            _UI_STATE["since"] = time.time()
    return _ok(dict(_UI_STATE))


@route(r"/api/health")
async def health(_match, _query, _body):
    return _ok({"ok": True, "version": APP_VERSION})


# --------------------------------------------------------------- settings
@route(r"/api/local-file")
async def local_file(_match, query, _body):
    """Serve a user-picked image/video (wallpaper) to the renderer.

    The page is loaded over http, so it cannot read file:// URLs. Only
    media extensions are allowed, and the service listens on localhost.
    """
    raw = (query.get("path") or [""])[0]
    if not raw:
        return _err("нет пути", 422)
    target = Path(raw).expanduser()
    try:
        target = target.resolve()
    except OSError:
        return _err("плохой путь", 422)

    allowed = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif", ".bmp", ".mp4", ".webm"}
    if target.suffix.lower() not in allowed:
        return _err("тип файла не поддерживается", 415)
    if not target.is_file():
        return _err("файл не найден", 404)

    ctype = {
        ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
        ".webp": "image/webp", ".gif": "image/gif", ".avif": "image/avif",
        ".bmp": "image/bmp", ".mp4": "video/mp4", ".webm": "video/webm",
    }.get(target.suffix.lower(), "application/octet-stream")

    # Base64 keeps this inside the small JSON transport; wallpapers are
    # usually a few megabytes, which is fine for a one-off load.
    import base64

    data = base64.b64encode(target.read_bytes()).decode("ascii")
    return _ok({"name": target.name, "type": ctype, "data": data})


@route(r"/api/settings")
async def get_settings(_match, _query, _body):
    # The listener's taste picks live in taste_seeds.json; the client reads
    # them next to the settings so a reloaded app seeds its wave from them.
    out = dict(store.settings)
    out["waveSeeds"] = store.read_taste_seeds()
    return _ok(out)


@route(r"/api/settings/save")
async def save_settings(_match, _query, body):
    patch = _read_json(body)
    if not isinstance(patch, dict):
        patch = {}
    # SPEC_04 §5.4: the chosen taste seeds have their own file; they must not
    # vanish into the settings whitelist. Accept the common spellings so any
    # client (the onboarding wizard, a test) can save them the same way.
    seeds = patch.pop("waveSeeds", None) or patch.pop("tasteSeeds", None) or patch.pop("taste_seeds", None)
    if seeds is None and ("seed_artists" in patch or "seed_genres" in patch):
        seeds = {
            "artists": patch.pop("seed_artists", []),
            "genres": patch.pop("seed_genres", []),
        }
    if seeds is not None:
        if isinstance(seeds, list):
            seeds = {"artists": seeds}
        if isinstance(seeds, dict):
            store.write_taste_seeds(seeds)
    saved = store.save_settings(patch)
    if seeds is not None:
        # The listener's own selection is echoed so the UI can keep it in
        # memory without another round-trip.
        saved = dict(saved)
        saved["waveSeeds"] = store.read_taste_seeds()
    return _ok(saved)


# ------------------------------------------------------------- playlists
@route(r"/api/playlists")
async def get_playlists(_match, _query, _body):
    return _ok(store.read_playlists())


@route(r"/api/playlists/save")
async def save_playlists(_match, _query, body):
    payload = _read_json(body)
    if "playlists" not in payload:
        return _err("нужен ключ playlists", 422)
    return _ok(store.write_playlists(payload))


# ----------------------------------------------------------------- yandex
@route(r"/api/yandex/status")
async def yandex_status(_match, _query, _body):
    session = yandex_session()
    if not session or not session.token:
        return _ok({"signed_in": False})
    try:
        info = session.account()
        return _ok({"signed_in": True, **info})
    except YandexError as exc:
        return _ok({"signed_in": False, "error": str(exc)})


@route(r"/api/yandex/login/start")
async def yandex_login_start(_match, _query, _body):
    device_id = store.read_creds().get("device_id") or store.new_id()
    creds = store.read_creds()
    creds["device_id"] = device_id
    store.write_creds(creds)
    session = state.get("yandex") or YandexSession()
    state["yandex"] = session
    try:
        start = session.start_device_login(device_id)
    except Exception as exc:  # noqa: BLE001
        return _err(f"не удалось начать вход: {exc}", 502)
    return _ok(start)


@route(r"/api/yandex/login/poll")
async def yandex_login_poll(_match, _query, body):
    payload = _read_json(body)
    device_code = payload.get("device_code") or ""
    if not device_code:
        return _err("нет device_code", 422)
    session = state.get("yandex") or YandexSession()
    state["yandex"] = session
    try:
        token = session.poll_device_token(device_code)
    except Exception as exc:  # noqa: BLE001
        return _err(str(exc), 502)
    if token is None:
        return _ok({"pending": True})
    if token.get("slow_down"):
        return _ok({"pending": True, "slow_down": True})
    persist_yandex(token)
    try:
        info = session.account()
    except YandexError:
        info = {}
    return _ok({"pending": False, "signed_in": True, **info})


@route(r"/api/yandex/logout")
async def yandex_logout(_match, _query, _body):
    creds = store.read_creds()
    creds.pop("yandex_access", None)
    creds.pop("yandex_refresh", None)
    creds.pop("yandex_expires", None)
    store.write_creds(creds)
    state["yandex"] = None
    return _ok({"signed_in": False})


@route(r"/api/yandex/likes")
async def yandex_likes(_match, _query, _body):
    """Merge the Yandex liked list with the tracks liked inside Aurora."""
    local = store.read_likes()
    yandex_tracks: List[Dict[str, Any]] = []
    if store.read_creds().get("yandex_access"):
        try:
            session = require_yandex()
            yandex_tracks = await asyncio.to_thread(session.liked_tracks)
        except Exception:  # noqa: BLE001
            # Offline or expired session: the local list still has to show up.
            yandex_tracks = []

    # Local entries first (newest additions), then Yandex ones not already here.
    # SPEC_05 extra: every track that comes in from the Yandex account is
    # marked as imported, so «Убрать импортированные из ЯМ» can drop exactly
    # those later. A track already liked manually keeps its unmarked record.
    seen = {f"{t.get('source')}:{t.get('id')}" for t in local}
    merged = list(local)
    added_imported = 0
    for track in yandex_tracks:
        key = f"{track.get('source')}:{track.get('id')}"
        if key not in seen:
            seen.add(key)
            imported = dict(track)
            imported["imported_from_yandex"] = True
            merged.append(imported)
            added_imported += 1
    if added_imported:
        # New Yandex arrivals are persisted straight away: the flag has to
        # reach likes.json even if the listener never clicks like again.
        try:
            store.write_likes(merged)
        except Exception:  # noqa: BLE001
            pass
    return _ok({"tracks": merged, "local": len(local), "yandex": len(yandex_tracks)})


@route(r"/api/likes")
async def likes(_match, _query, body):
    """Read or replace the locally stored liked tracks."""
    if body:
        payload = _read_json(body)
        tracks = payload.get("tracks")
        if isinstance(tracks, list):
            # The client posts its whole library, so imported entries it still
            # holds keep their mark; anything else is a manual like and is
            # stored without the flag.
            saved = store.write_likes(tracks)
            return _ok({"tracks": saved})
    return _ok({"tracks": store.read_likes()})


@route(r"/api/likes/clear-imported")
async def likes_clear_imported(_match, _query, _body):
    """Remove only the tracks that came from the Yandex account."""
    result = store.clear_imported_likes()
    return _ok(result)


@route(r"/api/yandex/search")
async def yandex_search(_match, query, _body):
    text = (query.get("q") or [""])[0].strip()
    if not text:
        return _err("пустой запрос", 422)
    try:
        session = require_yandex()
        tracks = await asyncio.to_thread(session.search, text)
        # Artists come along so the UI can offer their page above the tracks.
        try:
            artists = await asyncio.to_thread(session.search_artists, text)
        except Exception:  # noqa: BLE001
            artists = []
        return _ok({"tracks": tracks, "artists": artists})
    except YandexError as exc:
        return _err(str(exc), 401)
    except Exception as exc:  # noqa: BLE001
        return _err(str(exc), 502)


# ------------------------------------------------------- yandex "my wave"
# Our own tide (below) and Yandex's wave are different things: the tide is
# assembled here from the liked tracks, the wave is a rotor session owned by
# Yandex. They live side by side on the same tab, so the routes are separate.


def _ywave_exclusions(payload: Dict[str, Any]) -> List[str]:
    # Rotor accepts bare Yandex ids. Never forward another provider's ids.
    return [key.split(":", 1)[1] for key in payload.get("exclude") or []
            if isinstance(key, str) and key.startswith("yandex:")]


@route(r"/api/ywave/start")
async def ywave_start(_match, query, body):
    """Open a wave session and return its first batch."""
    payload = _read_json(body)
    try:
        session = require_yandex()
        diversity = str(payload.get("diversity") or "")
        mood = str(payload.get("mood") or "")
        language = str(payload.get("language") or "")
        # The listener's recent tracks go in as `queue`, so pressing "start"
        # twice does not replay the same opening.
        queue = [str(x) for x in (payload.get("queue") or []) if x]
        queue = list(dict.fromkeys(_ywave_exclusions(payload) + queue))
        track = payload.get("seed_track") or {}
        seed_id = str(track.get("id") or "") if isinstance(track, dict) else ""
        if track and (not seed_id.isdecimal() or track.get("source") != "yandex"):
            return _err("Нужен трек из Яндекс Музыки", 422)
        batch = await asyncio.to_thread(
            session.wave_start, diversity, mood, language, queue, seed_track=seed_id
        )
        if not batch.get("session_id"):
            return _err("яндекс не выдал сессию волны", 502)
        return _ok(batch)
    except YandexError as exc:
        return _err(str(exc), 401)
    except Exception as exc:  # noqa: BLE001
        return _err(str(exc), 502)


@route(r"/api/ywave/next")
async def ywave_next(_match, query, body):
    """Pull the next batch of a running wave session."""
    payload = _read_json(body)
    session_id = str(payload.get("session_id") or "").strip()
    if not session_id:
        return _err("нет идентификатора сессии", 422)
    try:
        session = require_yandex()
        queue = [str(x) for x in (payload.get("queue") or []) if x]
        # `seen` is everything this session has produced. The service uses it to
        # reject repeats; `queue` is what goes to Yandex so the station does not
        # offer them in the first place.
        seen = _ywave_exclusions(payload) + [str(x) for x in (payload.get("seen") or []) if x]
        want = int(payload.get("want") or 3)
        batch = await asyncio.to_thread(
            session.wave_next, session_id, queue, None, max(1, min(10, want)), seen
        )
        if not batch.get("session_id"):
            # The API answers without a session id when the session expired.
            batch["session_id"] = session_id
        return _ok(batch)
    except YandexError as exc:
        return _err(str(exc), 401)
    except Exception as exc:  # noqa: BLE001
        return _err(str(exc), 502)


@route(r"/api/ywave/feedback")
async def ywave_feedback(_match, query, body):
    """Send one feedback event: like, unlike, dislike, undislike or skip."""
    payload = _read_json(body)
    session_id = str(payload.get("session_id") or "").strip()
    event = str(payload.get("event") or "").strip()
    track_id = str(payload.get("track_id") or "").strip()
    allowed = {
        "like", "unlike", "dislike", "undislike",
        "skip", "trackStarted", "trackFinished",
    }
    if not session_id or not track_id:
        return _err("нужны session_id и track_id", 422)
    if event not in allowed:
        return _err(f"неизвестное событие: {event}", 422)
    try:
        session = require_yandex()
        played = payload.get("total_played_seconds") or 0
        ok = await asyncio.to_thread(
            session.wave_feedback,
            session_id,
            event,
            track_id,
            played,
            str(payload.get("batch_id") or "") or None,
        )
        return _ok({"sent": bool(ok)})
    except YandexError as exc:
        return _err(str(exc), 401)
    except Exception as exc:  # noqa: BLE001
        return _err(str(exc), 502)


# ---------------------------------------------------------------- the tide
@route(r"/api/wave/list")
async def wave_list(_match, _query, _body):
    """The stations available, so the tab is not hard-coded in the UI."""
    return _ok({"waves": wave.STATIONS})


# A station is built from the artist graph, which costs one small request per
# artist. Three caches keep that from turning into hundreds of calls:
#   _similar_cache   artist id -> neighbour metadata, the expensive part
#   _track_cache     artist id -> [tracks], so a rebuild does not refetch
#   _pool_cache      the assembled candidate pool, reused across stations
_SIMILAR_TTL = 30 * 86400
_TRACK_TTL = 6 * 3600
_POOL_TTL = 15 * 60
_similar_cache: Dict[str, Any] = {}
_track_cache: Dict[str, Any] = {}
_pool_cache: Dict[str, Any] = {}


def _cached(bucket: Dict[str, Any], key: str, ttl: int, produce: Any) -> Any:
    now = time.time()
    hit = bucket.get(key)
    if hit and now - hit[0] < ttl:
        return hit[1]
    value = produce()
    bucket[key] = (now, value)
    return value


def _similar_artists(session: "YandexSession", artist_id: str) -> List[Dict[str, Any]]:
    """One graph cache supplies both Yandex ids and SoundCloud search names."""
    try:
        return _cached(_similar_cache, artist_id, _SIMILAR_TTL,
                       lambda: session.similar_artists(artist_id))
    except Exception:  # no negative caching on transient lookup errors
        return []


def _similar_ids(session: "YandexSession", artist_id: str) -> List[str]:
    return [a["id"] for a in _similar_artists(session, artist_id) if a.get("id")]


def _artist_pool(session: "YandexSession", artist_id: str, limit: int = 12) -> List[Dict[str, Any]]:
    """Cache a full catalogue page even if the caller only needs a seed."""
    try:
        tracks = _cached(_track_cache, artist_id, _TRACK_TTL,
                         lambda: session.artist_tracks(artist_id, limit=40))
        return tracks[:limit]
    except Exception:
        return []


async def _wave_pool(session, seeds: List[Dict[str, Any]], limit_artists: int = 26) -> Dict[str, Any]:
    """Assemble candidates from the artist graph, plus the taste profile.

    This is the part that replaced a genre search: instead of looking up the
    words "rock, indie", it walks Yandex's own "similar artists" graph out from
    the artists the listener actually likes, then pulls tracks from the
    neighbours. Genres ride along as metadata and only ever act as a scoring
    term, never as a query.
    """
    profile = wave.taste_profile(seeds)
    seed_artists = profile["artists"]
    top_seeds = [a for a, _ in sorted(seed_artists.items(), key=lambda kv: -kv[1])]
    cache_key = "|".join(sorted(top_seeds[:24]))

    def build() -> Dict[str, Any]:
        affinity = wave.build_affinity(
            seed_artists, lambda aid: _similar_ids(session, aid), second_hop=True
        )
        # Expand the most promising artists first: high affinity, and the seed
        # artists themselves, whose own catalogue is the most reliable source.
        # The seed artists get more tracks because the "deep" and "familiar"
        # stations live entirely on their catalogues.
        ranked = sorted(affinity.items(), key=lambda kv: -kv[1])
        targets: List[str] = []
        for artist_id in top_seeds[:16]:
            if artist_id not in targets:
                targets.append(artist_id)
        for artist_id, value in ranked:
            if len(targets) >= limit_artists:
                break
            if value < 0.08:
                break
            if artist_id not in targets:
                targets.append(artist_id)

        tracks: List[Dict[str, Any]] = []
        seeds_set = set(top_seeds[:16])
        for artist_id in targets:
            # A seed artist's own catalogue is the most valuable material, so
            # pull deeper from it than from a graph neighbour.
            depth = 40 if artist_id in seeds_set else 12
            for track in _artist_pool(session, artist_id, depth):
                tracks.append(track)
        return {
            "affinity": affinity,
            "genres": profile["genres"],
            "top_genres": profile["top_genres"],
            "tracks": tracks,
            "targets": targets,
        }

    pool = await asyncio.to_thread(
        _cached, _pool_cache, cache_key, _POOL_TTL, build
    )
    return pool


# A "Поток" session is our own station, independent from the Yandex wave
# above. Its mode, filters and last session survive a reload of the UI; the
# state is kept per-process because the station is rebuilt on every start.
wave_state: Dict[str, Any] = {
    "mode": "main",
    "sessionId": None,
    "filters": {"mood": "any", "language": "any", "soundcloud_share": 20},
    # SPEC_04 §4: the explicit seed of the station (one track or one artist).
    # It lives as long as the station: top-ups and a filter refresh reuse it.
    "seed": None,
    "updated": 0,
}
_WAVE_MODES = {"main", "unknown", "deeper", "familiar"}
_WAVE_FILTER_KEYS = ("mood", "language")
_WAVE_MOODS = {"any", "active", "calm", "sad"}
_WAVE_LANGUAGES = {"any", "ru", "foreign"}


def _wave_filters_from(raw: Any) -> Dict[str, Any]:
    """Only the known filter keys with known values; everything else ignored."""
    out = dict(wave_state["filters"])
    if not isinstance(raw, dict):
        return out
    for key in _WAVE_FILTER_KEYS:
        if key in raw and str(raw[key]) in (
            _WAVE_MOODS if key == "mood" else _WAVE_LANGUAGES
        ):
            out[key] = str(raw[key])
    if raw.get("soundcloud_share") in (20, 50, 100):
        out["soundcloud_share"] = int(raw["soundcloud_share"])
    return out


def _wave_seed_from(payload: Any) -> Dict[str, Any]:
    """The explicit seed of a station: one track or one artist, never both."""
    if not isinstance(payload, dict):
        return {}
    seed_track = payload.get("seed_track")
    if isinstance(seed_track, dict):
        if seed_track.get("id"):
            return {"seed_track": dict(seed_track)}
    elif isinstance(seed_track, str) and seed_track.strip():
        return {"seed_track": seed_track.strip()}
    seed_artist = payload.get("seed_artist")
    if isinstance(seed_artist, dict):
        aid = seed_artist.get("id") or seed_artist.get("artist_id")
        if aid:
            return {"seed_artist": {"id": str(aid), "name": seed_artist.get("name") or ""}}
    elif seed_artist and str(seed_artist).strip():
        return {"seed_artist": str(seed_artist).strip()}
    return {}


@route(r"/api/wave/state")
async def wave_state_route(_match, _query, _body):
    """The last station mode and filters, for the home screen."""
    return _ok(
        {
            "mode": wave_state["mode"],
            "sessionId": wave_state.get("sessionId") or "",
            "filters": dict(wave_state["filters"]),
            "seed": wave_state.get("seed") or None,
            "exhausted": False,
        }
    )


@route(r"/api/wave/filters")
async def wave_filters(_match, _query, body):
    payload = _read_json(body) if body else {}
    wave_state["filters"] = _wave_filters_from(payload.get("filters") if "filters" in payload else payload)
    wave_state["updated"] = time.time()
    for name in _WAVE_FILTER_KEYS:
        LOG.info("wave filter %s=%s", name, wave_state["filters"].get(name))
    LOG.info("wave filter soundcloud_share=%s", wave_state["filters"]["soundcloud_share"])
    return _ok({"filters": dict(wave_state["filters"])})


# ---------------------------------------------------------------- the stream
# The helpers below are shared by /api/wave/start and /api/wave/more. A station
# is rebuilt from the listener's seeds on every call, then narrowed by the
# station mode, the mood/language filters and the dislike memory.


def _seed_artist_ids(raw: Any) -> List[str]:
    """Accept ['id'], [{'id': 'id'}], or one of those as a bare value."""
    if isinstance(raw, (str, int)):
        raw = [raw]
    if not isinstance(raw, (list, tuple)):
        return []
    out: List[str] = []
    for item in raw:
        if isinstance(item, dict):
            value = item.get("id") or item.get("artist_id")
        else:
            value = item
        text = str(value or "").strip()
        if text and text not in out:
            out.append(text)
    return out


def _wave_genre_seeds(genres: Any) -> List[Dict[str, Any]]:
    if isinstance(genres, str):
        genres = [genres]
    out: List[Dict[str, Any]] = []
    for index, genre in enumerate(genres or []):
        if isinstance(genre, dict):
            genre = genre.get("name") or genre.get("title") or ""
        genre = wave.canonical_genre(genre)
        if genre:
            out.append(
                {
                    "source": "taste",
                    "id": f"genre:{index}:{genre}",
                    "title": genre,
                    "artist": genre,
                    "artist_ids": [],
                    "genre": genre,
                }
            )
    return out


async def _wave_seed_tracks(
    session: Any, payload: Dict[str, Any], likes: List[Dict[str, Any]],
) -> List[Dict[str, Any]]:
    """Build the seed track list for one start request.

    Sources, in order: an explicit track (wave from a track), an explicit
    artist (wave from the artist's page), the artists chosen in onboarding,
    and finally the liked tracks.
    """
    seeds: List[Dict[str, Any]] = []

    seed_track = payload.get("seed_track")
    if isinstance(seed_track, str) and seed_track.strip():
        wanted = seed_track.strip()
        found = next(
            (t for t in likes if str(t.get("id")) == wanted or wave.track_key(t) == wanted),
            None,
        )
        if found is None and session is not None and wanted.removeprefix("yandex:").isdecimal():
            try:
                found = await asyncio.to_thread(session.track, wanted.split(":")[-1])
            except Exception:  # noqa: BLE001
                found = None
        if found:
            seeds.append(dict(found))
    elif isinstance(seed_track, dict) and seed_track.get("id"):
        seeds.append(dict(seed_track))

    if not seeds:
        taste = payload.get("seed_artist") or payload.get("seed_artists")
        if not taste:
            taste = store.read_taste_seeds().get("artists", [])
        if not isinstance(taste, (list, tuple)):
            taste = [taste]
        names = {str(item.get("id")): item.get("name") for item in taste if isinstance(item, dict)}
        for aid in _seed_artist_ids(taste)[:16]:
            name = names.get(aid) or ""
            genre = ""
            if session and not name:
                tracks = await asyncio.to_thread(_artist_pool, session, aid, 1)
                if tracks:
                    name = tracks[0].get("artist") or ""
                    genre = tracks[0].get("genre") or ""
            # Artists are signals, not tracks already heard. Marking their
            # catalogue as seeds excluded their own top songs from every mix.
            if name or session:
                seeds.append({"source": "taste", "id": f"artist:{aid}", "title": "",
                              "artist": name, "artist_ids": [aid], "genre": genre})
        if not seeds:
            seeds = [dict(t) for t in wave.recent_seeds(likes)]

    if seeds:
        seeds.extend(_wave_genre_seeds(payload.get("seed_genres")))
    return seeds


async def _wave_ranked(
    session: Any,
    seeds: List[Dict[str, Any]],
    mode: str,
    filters: Dict[str, Any],
    history: List[Dict[str, Any]],
    heard: set,
) -> tuple:
    """Pool -> drift-adjusted ranking -> dislikes -> filters -> station slice."""
    pool = await _wave_pool(session, seeds)
    affinity = await asyncio.to_thread(
        wave.drift_affinity, pool["affinity"], history, similar=lambda aid: _similar_ids(session, aid)
    )
    ranked = await asyncio.to_thread(
        wave.rank_pool,
        seeds,
        pool["tracks"],
        affinity,
        pool["genres"],
        (),
        heard,
        heard,
    )
    ranked = await asyncio.to_thread(wave.apply_dislike_weights, ranked, store.read_dislikes())
    if isinstance(filters, dict) and (
        str(filters.get("mood") or "any") != "any"
        or str(filters.get("language") or "any") != "any"
    ):
        ranked = [t for t in ranked if wave.track_matches_filters(t, filters)]
    sliced = wave.station_pool(mode, ranked, affinity, seeds, heard)
    return pool, sliced


# Keep search results, not ranked queues. Each batch re-applies the current
# controls, dislike memory, and both generations' exclusion sets.
_sc_search_cache: Dict[str, Any] = {}
_name_cache: Dict[str, Any] = {}


def _lookup_artist_id(session, name: str) -> str:
    """Resolve an SC uploader against the artist graph without fuzzy matches."""
    def find():
        for artist in session.search_artists(name, 5):
            if (artist.get("name") or "").strip().casefold() == name.strip().casefold():
                return str(artist.get("id") or "")
        return ""
    return _cached(_name_cache, name, _TRACK_TTL, find)


async def _soundcloud_candidates(session, seeds, mode, filters, blocked, offset, count):
    names = wave.seed_names(seeds)
    if not names:
        return []
    # Rotate through the chosen artists instead of always using the first like.
    index = offset % len(names)
    names = names[index:] + names[:index]
    anchor = names[0]
    hits = {}

    async def search(name):
        try:
            if len(_sc_search_cache) >= 96 and name not in _sc_search_cache:
                _sc_search_cache.pop(next(iter(_sc_search_cache)))
            hits[name] = await asyncio.to_thread(
                _cached, _sc_search_cache, name, _POOL_TTL,
                lambda: sources.search(name, "soundcloud", 32),
            )
        except Exception as exc:
            LOG.debug("SoundCloud candidate search failed: %s", exc)

    async def neighbours():
        if session is None:
            return []
        try:
            artist_id = next((
                t["artist_ids"][0] for t in seeds if t.get("artist_ids")
                and t.get("source") in ("taste", "yandex")
                and anchor in wave.seed_names([t])
            ), "")
            if not artist_id:
                artist_id = await asyncio.to_thread(_lookup_artist_id, session, anchor)
            if artist_id:
                related = await asyncio.to_thread(_similar_artists, session, str(artist_id))
                return wave.seed_names([{"artists": related}])
        except Exception as exc:
            LOG.debug("No artist graph for SoundCloud name: %s", exc)
        return []

    async def collect():
        if mode in ("familiar", "deeper"):
            await asyncio.gather(*(search(name) for name in names[:3]))
            return
        related, _ = await asyncio.gather(neighbours(), search(anchor))
        related += wave.similar_artist_names(anchor, hits.get(anchor, []))
        fresh = list(dict.fromkeys(name for name in related if name not in names))
        # Keep the first few graph neighbours in rotation on later refills.
        if fresh:
            start = offset % len(fresh)
            fresh = fresh[start:] + fresh[:start]
        queries = fresh[:2] if mode == "unknown" else (fresh[:1] + names[1:3] + fresh[1:2])[:2]
        await asyncio.gather(*(search(name) for name in queries))

    # A slow provider must not block playback of an otherwise complete mix.
    try:
        await asyncio.wait_for(collect(), timeout=12 if filters["soundcloud_share"] == 100 else 5)
    except asyncio.TimeoutError:
        pass
    ranked = wave.soundcloud_pool(hits, seeds, mode, filters, blocked, store.read_dislikes())
    return wave.emit(ranked, count)


async def _wave_batch(session, likes, seeds, mode, filters, history, played, exclude, count):
    """The same provider rules apply to the opening, refresh and every refill."""
    blocked = set(played) | set(exclude)
    heard = {wave.track_key(t) for t in likes}
    share = filters["soundcloud_share"]
    skip = blocked | heard | {wave.track_key(t) for t in seeds}

    async def regular():
        if share == 100:
            return [], {}
        if session is None:
            local = [t for t in likes if t.get("source") != "soundcloud"
                     and wave.track_key(t) not in blocked and wave.track_matches_filters(t, filters)]
            random.shuffle(local)
            return wave.apply_dislike_weights(local, store.read_dislikes())[:count], {}
        graph_seeds = seeds
        if not wave.seed_weights(seeds):
            # A track from another provider may only have an uploader name.
            # Resolve it before asking the Yandex graph for the regular share.
            names = wave.seed_names(seeds)
            if not names:
                return [], {}
            try:
                aid = await asyncio.to_thread(_lookup_artist_id, session, names[0])
            except Exception:
                return [], {}
            if not aid:
                return [], {}
            graph_seeds = [*seeds, {"source": "taste", "id": f"artist:{aid}", "artist_ids": [aid]}]
        pool, ranked = await _wave_ranked(session, graph_seeds, mode, filters, history, heard | blocked)
        chosen = wave.emit(ranked, count, blocked)
        if len(chosen) < count:
            more = await _wave_expand(
                session, pool, graph_seeds, heard, blocked | {wave.track_key(t) for t in chosen},
                count - len(chosen), mode, filters,
            )
            chosen.extend(more)
        return chosen, pool

    (chosen, pool), cloud = await asyncio.gather(
        regular(),
        _soundcloud_candidates(session, seeds, mode, filters, skip, len(played) + len(exclude), count),
    )
    mixed = wave.mix_soundcloud(chosen, cloud, share, count, len(played))
    return mixed, pool


@route(r"/api/wave/feedback")
async def wave_feedback(_match, _query, body):
    """Session feedback for our own station (drives Session Drift)."""
    payload = _read_json(body) if body else {}
    event = str(payload.get("type") or payload.get("event") or "").strip()
    allowed = {"like", "unlike", "dislike", "undislike", "skip", "trackStarted", "trackFinished"}
    if event not in allowed:
        return _err(f"неизвестное событие: {event}", 422)
    track = payload.get("track") if isinstance(payload.get("track"), dict) else {}
    track_id = str(payload.get("track_id") or track.get("id") or "")
    artists = track.get("artist_ids") or []
    if isinstance(artists, str):
        artists = [artists]
    if not artists and track.get("artist_id"):
        artists = [track["artist_id"]]
    wave_state.setdefault("history", []).append(
        {
            "type": event,
            "track_id": track_id,
            "artist_ids": [str(a) for a in artists if a],
            "at": time.time(),
            "track": {"id": track_id, "artist_ids": [str(a) for a in artists if a]},
        }
    )
    wave_state["history"] = wave_state["history"][-120:]
    return _ok({"ok": True, "sessionId": wave_state.get("sessionId") or ""})


@route(r"/api/wave/start")
async def wave_start(_match, _query, body):
    return await _wave_generate(_read_json(body) if body else {}, start=True)


@route(r"/api/wave/more")
async def wave_more(_match, _query, body):
    return await _wave_generate(_read_json(body) if body else {}, start=False)


async def _wave_generate(payload: Dict[str, Any], start: bool):
    mode = wave.normalize_mode(str(payload.get("mode") or ("main" if start else wave_state["mode"])))
    default_count = 3 if start else int(wave.CONFIG["batch"])
    try:
        count = max(1, min(30, int(payload.get("count") or default_count)))
    except (TypeError, ValueError):
        count = default_count
    filters = _wave_filters_from(payload.get("filters"))
    played = [] if start else [str(t) for t in payload.get("played") or [] if t]
    exclude = {str(key) for key in payload.get("exclude") or [] if key}
    if start:
        # A previous, slower request must never overwrite a later station.
        wave_state["pending"] = os.urandom(8).hex()
    revision = wave_state.get("pending")
    seed = _wave_seed_from(payload) or ({} if start else wave_state.get("seed") or {})
    if not start:
        exclude.update(wave_state.get("exclude", set()))
    history = [] if start else list(wave_state.get("history") or [])
    try:
        try:
            session = require_yandex()
        except YandexError:
            session = None
        likes = await _all_likes()
        seed_payload = {**payload, **seed}
        seeds = None if start else wave_state.get("seeds")
        if not seeds or seed != (wave_state.get("seed") or {}):
            seeds = await _wave_seed_tracks(session, seed_payload, likes)
        if not seeds:
            return _err("Выберите исполнителей или добавьте треки в любимое", 422)
        if wave.two_quick_skips(history):
            seeds = wave.shift_seeds(seeds) or seeds
            history = []
            if wave_state.get("pending") == revision:
                wave_state["history"] = []
        tracks, pool = await _wave_batch(
            session, likes, seeds, mode, filters, history, played, exclude, count,
        )
        if wave_state.get("pending") != revision:
            return _err("Подбор заменён новым запросом", 409)
        if start:
            if not tracks:
                return _err("Нет новых треков. Попробуйте изменить настройки подбора.", 422)
            wave_state.update(mode=mode, sessionId=revision, history=[], filters=filters,
                              seed=seed or None, seeds=seeds, exclude=exclude, updated=time.time())
        return _ok({
            "mode": mode,
            "title": wave.title_for(mode),
            "tracks": tracks,
            "genres": pool.get("top_genres", []),
            "seeds": len(seeds),
            "artists": len(pool.get("targets", [])),
            "source": "soundcloud" if filters["soundcloud_share"] == 100 else ("graph" if pool else "local"),
            "sessionId": wave_state["sessionId"],
            "session_id": wave_state["sessionId"],
            "filters": filters,
            "exhausted": not tracks,
        })
    except Exception as exc:  # noqa: BLE001
        return _err(str(exc), 502)


async def _wave_expand(session, pool, seeds, heard, played, want: int, mode, filters) -> List[Dict[str, Any]]:
    """Pull tracks from neighbours that the first pass did not visit."""
    if mode in ("familiar", "deeper"):
        return []  # neighbours never qualify for artist-only modes
    visited = set(pool["targets"])
    extra_targets = [
        artist_id
        for artist_id, value in sorted(pool["affinity"].items(), key=lambda kv: -kv[1])
        if artist_id not in visited and value >= 0.05
    ][:10]
    if not extra_targets:
        return []
    tracks: List[Dict[str, Any]] = []
    for artist_id in extra_targets:
        tracks.extend(await asyncio.to_thread(_artist_pool, session, artist_id, 10))
    if not tracks:
        return []
    ranked = await asyncio.to_thread(
        wave.rank_pool,
        seeds,
        tracks,
        pool["affinity"],
        pool["genres"],
        (),
        set(heard) | set(played),
        heard,
    )
    ranked = wave.apply_dislike_weights(ranked, store.read_dislikes())
    ranked = [t for t in ranked if wave.track_matches_filters(t, filters)]
    sliced = wave.station_pool(mode, ranked, pool["affinity"], seeds, heard)
    return await asyncio.to_thread(wave.emit, sliced, want, played)


async def _all_likes() -> list:
    """Local likes first, then the Yandex library, de-duplicated."""
    local = store.read_likes()
    seen = {wave.track_key(t) for t in local}
    merged = list(local)
    if store.read_creds().get("yandex_access"):
        try:
            session = require_yandex()
            remote = await asyncio.to_thread(session.liked_tracks)
            for track in remote:
                key = wave.track_key(track)
                if key not in seen:
                    seen.add(key)
                    merged.append(track)
        except Exception:  # noqa: BLE001
            pass
    return merged


# --------------------------------------------------------------- artists
@route(r"/api/artist/([^/]+)")
async def artist_page(_match, _query, _body):
    artist_id = _match.group(1)
    try:
        session = require_yandex()
        data = await asyncio.to_thread(session.artist, artist_id)
        return _ok(data)
    except YandexError as exc:
        return _err(str(exc), 401)
    except Exception as exc:  # noqa: BLE001
        return _err(str(exc), 502)


@route(r"/api/artist/([^/]+)/tracks")
async def artist_tracks(_match, _query, _body):
    artist_id = _match.group(1)
    try:
        session = require_yandex()
        tracks = await asyncio.to_thread(session.artist_tracks, artist_id)
        return _ok({"tracks": tracks})
    except YandexError as exc:
        return _err(str(exc), 401)
    except Exception as exc:  # noqa: BLE001
        return _err(str(exc), 502)


@route(r"/api/album/([^/]+)/tracks")
async def album_tracks(_match, _query, _body):
    album_id = _match.group(1)
    try:
        session = require_yandex()
        tracks = await asyncio.to_thread(session.album_tracks, album_id)
        return _ok({"tracks": tracks})
    except YandexError as exc:
        return _err(str(exc), 401)
    except Exception as exc:  # noqa: BLE001
        return _err(str(exc), 502)


# --------------------------------------------------------------- dislikes
@route(r"/api/dislikes/list")
async def dislikes_list(_match, _query, _body):
    """The active dislikes with a freshly recomputed daysLeft."""
    return _ok({"list": store.read_dislikes()})


@route(r"/api/dislikes/add")
async def dislikes_add(_match, _query, body):
    payload = _read_json(body) if body else {}
    if not isinstance(payload, dict):
        payload = {}
    track_id = str(payload.get("track_id") or "").strip()
    artist_id = str(payload.get("artist_id") or "").strip()
    if not track_id:
        return _err("track_id required", 400)
    # Accept both "yandex:123" and "123": the list stores the bare id, as the
    # acceptance check writes one track_id per line.
    track_id = track_id.split(":")[-1]
    try:
        result = store.add_dislike(track_id, artist_id)
    except ValueError:
        return _err("track_id required", 400)
    LOG.info("dislike added %s", track_id)
    return _ok(result)


@route(r"/api/dislikes/remove")
async def dislikes_remove(_match, _query, body):
    payload = _read_json(body) if body else {}
    value = payload.get("track_id") if isinstance(payload, dict) else None
    track_id = str(value or "").split(":")[-1].strip()
    if not track_id:
        return _err("track_id required", 400)
    return _ok(store.remove_dislike(track_id))


@route(r"/api/dislikes/clear")
async def dislikes_clear(_match, _query, _body):
    result = store.clear_dislikes()
    LOG.info("dislikes cleared")
    return _ok(result)


# ------------------------------------------------------- listening history
# The renderer dates new records at the start of playback. Older clients
# and old history files use the moment when the play was saved.
@route(r"/api/history/add")
async def history_add(_match, _query, body):
    data = _read_json(body)
    if not isinstance(data, dict) or not data.get("track_id"):
        return _err("track_id required", 400)
    try:
        played_ms = int(data.get("played_ms") or 0)
        duration_ms = max(0, int(data.get("duration_ms") or 0))
    except (TypeError, ValueError, OverflowError):
        return _err("played_ms and duration_ms must be numbers", 400)
    if played_ms < 25000 and not (duration_ms and played_ms * 2 >= duration_ms):
        return _ok({"logged": False})
    now = int(time.time())
    started = data.get("timestamp")
    if not isinstance(started, int) or not 0 < started <= now:
        started = now
    record = {
        "track_id": str(data["track_id"]),
        "title": data.get("title", ""),
        "artists": data.get("artists") or [],
        "genres": data.get("genres") or [],
        "album": data.get("album") or "",
        "album_id": data.get("album_id"),
        "source": data.get("source") or "yandex",
        "cover_url": data.get("cover_url") or "",
        "duration_ms": duration_ms,
        "played_ms": played_ms,
        "timestamp": started,
        "from_potok": bool(data.get("from_potok", False)),
        "station": data.get("station") if data.get("station") in ("wave", "ywave") else None,
    }
    try:
        items = history_load()
        items.append(record)
        history_save(items)
    except (OSError, ValueError):
        return _err("Не удалось записать историю", 500)
    return _ok({"logged": True, "count": min(len(items), HISTORY_LIMIT)})


@route(r"/api/history/list")
async def history_list(_match, query, _body):
    try:
        limit = int((query.get("limit") or ["100"])[0])
    except (TypeError, ValueError):
        limit = 100
    limit = max(1, min(HISTORY_LIMIT, limit))
    try:
        items = history_load()
    except (OSError, ValueError):
        return _err("Не удалось прочитать историю", 500)
    return _ok({"list": items[-limit:][::-1], "limit": HISTORY_LIMIT})


@route(r"/api/history/clear")
async def history_clear(_match, _query, _body):
    try:
        history_save([])
    except OSError:
        return _err("Не удалось очистить историю", 500)
    return _ok({"ok": True})


# ----------------------------------------------------------- external API
@route(r"/api/soundcloud/permalink")
async def sc_permalink(_match, query, _body):
    track_id = (query.get("id") or [""])[0].split(":")[-1]
    if not track_id.isdecimal():
        return _err("Нет идентификатора SoundCloud", 422)
    try:
        url = await asyncio.to_thread(sources.soundcloud_permalink, track_id)
        return _ok({"url": url})
    except Exception:
        return _err("Не удалось найти страницу SoundCloud", 502)


@route(r"/api/search")
async def unified_search(_match, query, _body):
    text = (query.get("q") or [""])[0].strip()
    source = (query.get("source") or ["soundcloud"])[0]
    kind = (query.get("kind") or query.get("type") or [""])[0].strip().lower()
    expand = (query.get("similar") or [""])[0] == "1"
    limit = int((query.get("limit") or ["24"])[0])
    if not text:
        return _err("пустой запрос", 422)

    if kind == "artist":
        try:
            session = require_yandex()
            if expand:
                # A saved onboarding selection already identifies the artist.
                # Re-searching by name can silently switch to a namesake.
                artist_id = (query.get("artist_id") or [""])[0].strip()
                if artist_id.isdecimal():
                    neighbours = await asyncio.to_thread(session.similar_artists, artist_id)
                    return _ok({"artists": neighbours[:limit]})
                seeds = [s.strip() for s in text.split("|") if s.strip()]
                seen = set()
                out = []
                for name in seeds:
                    if len(out) >= limit:
                        break
                    hits = await asyncio.to_thread(session.search_artists, name, 1)
                    if not hits:
                        continue
                    anchor = hits[0]
                    aid = str(anchor.get("id") or "")
                    if aid and aid not in seen:
                        seen.add(aid)
                        out.append(anchor)
                    if aid:
                        sim = await asyncio.to_thread(session.similar_artists, aid)
                        for item in (sim or [])[:5]:
                            sid = str(item.get("id") or "")
                            if not sid or sid in seen:
                                continue
                            seen.add(sid)
                            out.append(item)
                return _ok({"artists": out[:limit]})

            artists = await asyncio.to_thread(session.search_artists, text, limit)
            return _ok({"artists": artists})
        except Exception as exc:  # noqa: BLE001
            LOG.warning("artist search failed for %r: %s", text, exc)
            return _ok({"artists": []})

    try:
        tracks = await asyncio.to_thread(sources.search, text, source, limit)
        return _ok({"tracks": tracks})
    except Exception as exc:  # noqa: BLE001
        return _err(str(exc), 502)

# ------------------------------------------------------- streaming search
# A search over SoundCloud or YouTube takes seconds, and waiting for the last
# result before showing the first makes the window feel stuck. These routes
# answer with newline-delimited JSON: one object per line, written as soon as a
# track exists, so the list fills in while the rest is still being fetched.
STREAM_ROUTES: List[tuple[re.Pattern, Any]] = []


def stream_route(pattern: str):
    def decorator(fn):
        STREAM_ROUTES.append((re.compile(f"^{pattern}$"), fn))
        return fn

    return decorator


async def _write_ndjson(out: "Writer", items) -> None:
    """Send a chunked NDJSON response, one object per line."""
    out.write_status(
        200,
        {
            "Content-Type": "application/x-ndjson; charset=utf-8",
            "Transfer-Encoding": "chunked",
            "Cache-Control": "no-store",
            "Access-Control-Allow-Origin": "*",
        },
    )
    await out.flush()


async def stream_into(out: "Writer", queue: "asyncio.Queue") -> None:
    """Write queued objects until the producer sends the sentinel None.

    Each object goes out as its own HTTP chunk, so the reader sees a line the
    moment it is produced rather than at the end of the search.
    """
    while True:
        item = await queue.get()
        if item is None:
            break
        line = (json.dumps(item, ensure_ascii=False) + "\n").encode("utf-8")
        await out.write(f"{len(line):X}\r\n".encode("ascii") + line + b"\r\n")
        await out.flush()
    # The terminating chunk is what tells the client the body is complete.
    # An empty write is not enough and leaves the connection hanging.
    await out.write(b"0\r\n\r\n")
    await out.flush()


@stream_route(r"/api/search/stream")
async def search_stream(_match, query, _body, out: "Writer" = None):
    text = (query.get("q") or [""])[0].strip()
    source = (query.get("source") or ["soundcloud"])[0]
    limit = int((query.get("limit") or ["20"])[0])
    if not text:
        await _write_ndjson(out, [])
        await out.write(b"0\r\n\r\n")
        await out.flush()
        return
    queue: asyncio.Queue = asyncio.Queue()

    def producer() -> None:
        try:
            for track in sources.search_iter(text, source, limit):
                asyncio.run_coroutine_threadsafe(queue.put(track), loop)
        except Exception as exc:  # noqa: BLE001
            asyncio.run_coroutine_threadsafe(
                queue.put({"error": f"{type(exc).__name__}: {exc}"}), loop
            )
        finally:
            asyncio.run_coroutine_threadsafe(queue.put(None), loop)

    loop = asyncio.get_running_loop()
    await _write_ndjson(out, [])
    threading.Thread(target=producer, daemon=True).start()
    await stream_into(out, queue)


@route(r"/api/source/status")
async def source_status(_match, _query, _body):
    return _ok(
        {
            "ytdlp": sources.available(),
            "zapret": bypass_mod.bypass.status(),
        }
    )


# ---------------------------------------------------------------- streams
async def _prepare_stream(track: Dict[str, Any]) -> Dict[str, Any]:
    """Resolve a track into a local proxy token."""
    if isinstance(track.get("track"), dict):
        track = track["track"]

    source = str(track.get("source") or "").strip().lower()
    raw_id = str(track.get("id") or "").strip()
    url = str(track.get("url") or "").strip()

    # 1. Яндекс Музыка
    is_yandex_source = source in ("yandex", "ym", "ya", "yandex_music")
    is_yandex_url = "music.yandex." in url or "yandex.ru/album/" in url
    is_yandex_id = (
        raw_id.startswith("yandex:")
        or raw_id.isdigit()
        or (":" in raw_id and all(part.isdigit() for part in raw_id.split(":", 1)))
    )

    if is_yandex_source or is_yandex_url or (not source and not url and is_yandex_id):
        if raw_id.startswith("yandex:"):
            track_id = raw_id.split(":", 1)[1]
        elif ":" in raw_id:
            track_id = raw_id.split(":", 1)[0]
        else:
            track_id = raw_id

        session = require_yandex()
        info = await asyncio.to_thread(session.stream_url, track_id)
        normalized = dict(track, source="yandex", id=track_id)
        token = media_mod.media.put_direct(info["url"], track=normalized)
        return {"token": token, "kind": "direct", "codec": info.get("codec"), "track": normalized}

    # 2. SoundCloud (всегда скачивается в локальный растущий файл, фронтенд ждёт kind="hls")
    if (
        source == "soundcloud"
        or "soundcloud.com" in url
        or raw_id.startswith("soundcloud:")
    ):
        sc_track = dict(track, source="soundcloud")
        token = media_mod.media.put_download(sc_track)
        return {"token": token, "kind": "hls", "codec": "aac", "track": sc_track}

    # 3. YouTube и остальные источники
    info = await asyncio.to_thread(sources.resolve, track)
    if info.get("kind") == "hls":
        token = media_mod.media.put_download(track, headers=info.get("headers"))
        return {"token": token, "kind": "hls", "codec": "aac", "track": track}

    token = media_mod.media.put_direct(
        info["url"], headers=info.get("headers"), track=track
    )
    return {"token": token, "kind": "direct", "codec": "mp4", "track": track}

@route(r"/api/prefetch")
async def prefetch_next(_match, _query, body):
    """Warm the cache for the next track; never blocks on the download."""
    track = _read_json(body).get("track")
    if not isinstance(track, dict) or not track:
        return _err("нет трека", 422)
    try:
        token, cached = await asyncio.to_thread(media_mod.media.prefetch, track)
    except Exception as exc:  # noqa: BLE001
        return _err(f"{type(exc).__name__}: {exc}", 502)
    LOG.info("prefetch start %s", track.get("id"))
    return _ok({"token": token, "cached": bool(cached)})


@route(r"/api/play/ready/([a-f0-9]+)")
async def play_ready(match, _query, _body):
    """Report whether a still-downloading stream has become a full file."""
    entry = media_mod.media.get(match.group(1))
    if not entry:
        return _err("нет потока", 404)
    if entry.kind != "file":
        # Direct streams are ready the moment their token exists.
        return _ok({"done": True, "bytes": 0, "total": 0})
    done = entry.ready.is_set() and not entry.error and bool(entry.file_path and entry.file_path.exists())
    size = entry.file_path.stat().st_size if (entry.file_path and entry.file_path.exists()) else 0
    # total == size while the file grows: the final length is unknown until
    # the download is done, and "done" is what tells the client it is final.
    return _ok({"done": done, "bytes": size, "total": size, "error": entry.error})


@route(r"/api/play/resolve")
async def play_resolve(_match, _query, body):
    track = _read_json(body)
    if not track:
        return _err("нет трека", 422)
    try:
        result = await _prepare_stream(track)
        return _ok(result)
    except YandexError as exc:
        return _err(str(exc), 401)
    except Exception as exc:  # noqa: BLE001
        return _err(f"{type(exc).__name__}: {exc}", 502)


@route(r"/api/play/status")
async def play_status(_match, query, _body):
    token = (query.get("token") or [""])[0]
    entry = media_mod.media.get(token)
    if not entry:
        return _err("нет такого потока", 404)
    if entry.error:
        return _err(entry.error, 502)
    return _ok({"ready": entry.ready.is_set(), "kind": entry.kind})


# ----------------------------------------------------------------- lyrics
@route(r"/api/lyrics")
async def get_lyrics(_match, query, _body):
    title = (query.get("title") or [""])[0]
    artist = (query.get("artist") or [""])[0]
    duration = int((query.get("duration") or ["0"])[0] or 0)
    album = (query.get("album") or [""])[0]
    if not title:
        return _err("нет названия", 422)
    try:
        payload = await asyncio.to_thread(lyrics_mod.fetch, title, artist, duration, album)
        return _ok(payload)
    except Exception as exc:  # noqa: BLE001
        return _err(str(exc), 502)


# ----------------------------------------------------------------- bypass
# The bypass is a local proxy used only by this app; it never installs a
# driver and never touches other programs on the machine.
@route(r"/api/zapret/status")
async def bypass_status(_match, _query, _body):
    return _ok(bypass_mod.bypass.status())


@route(r"/api/zapret/start")
async def bypass_start(_match, _query, _body):
    result = await asyncio.to_thread(bypass_mod.bypass.start)
    return _ok(result)


@route(r"/api/zapret/stop")
async def bypass_stop(_match, _query, _body):
    result = await asyncio.to_thread(bypass_mod.bypass.stop)
    return _ok(result)


@route(r"/api/zapret/probe")
async def bypass_probe(_match, _query, _body):
    """Check whether SoundCloud answers through the bypass."""
    import requests

    proxy = bypass_mod.bypass.proxy_url()
    proxies = {"http": proxy, "https": proxy} if proxy else None
    try:
        resp = await asyncio.to_thread(
            requests.get,
            "https://api-v2.soundcloud.com/",
            timeout=15,
            proxies=proxies,
            headers={"User-Agent": "Mozilla/5.0"},
        )
        return _ok({"ok": True, "status": resp.status_code, "via": "прокси" if proxy else "напрямую"})
    except Exception as exc:  # noqa: BLE001
        return _ok({"ok": False, "error": f"{type(exc).__name__}: {exc}"[:200]})


# --------------------------------------------------------- playlist import
@route(r"/api/import/link")
async def import_link(_match, _query, body):
    payload = _read_json(body)
    link = (payload.get("url") or "").strip()
    if not link:
        return _err("пустая ссылка", 422)
    try:
        if "music.yandex" in link or "music.yandex.ru" in link:
            session = require_yandex()
            data = await asyncio.to_thread(session.resolve_share_link, link)
            if not data:
                return _err("не удалось разобрать ссылку", 422)
            if isinstance(data, dict) and "tracks" in data:
                return _ok({"title": data.get("album"), "tracks": data["tracks"]})
            return _ok({"title": data.get("title"), "tracks": [data]})
        tracks = await asyncio.to_thread(sources.playlist_tracks, link)
        return _ok({"title": "", "tracks": tracks})
    except YandexError as exc:
        return _err(str(exc), 401)
    except Exception as exc:  # noqa: BLE001
        return _err(str(exc), 502)


# ------------------------------------------------------------------ media
async def serve_media(path: str, headers: Dict[str, str], writer) -> None:
    """Stream local cover files. Audio goes through /stream/<token>."""
    name = path.rsplit("/", 1)[-1]
    target = cover_dir() / name
    if not target.exists() or not target.is_file():
        writer.write_status(404, {"Content-Type": "text/plain"})
        await writer.write(b"not found")
        return
    ctype = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
    size = target.stat().st_size
    writer.write_status(
        200,
        {
            "Content-Type": ctype,
            "Content-Length": str(size),
            "Cache-Control": "public, max-age=86400",
        },
    )
    with open(target, "rb") as fh:
        while True:
            chunk = fh.read(128 * 1024)
            if not chunk:
                break
            await writer.write(chunk)


async def serve_ui(path: str, writer) -> bool:
    """Serve index.html / css / js / fonts from the ui folder.

    Returns False only for paths that are not UI files at all, so the router
    can fall through to the API routes. A UI path whose file is missing or
    forbidden has already been answered (plain 404/403) and reports True: the
    caller must not write a second status line on top of that reply.
    """
    root = (Path(__file__).resolve().parent.parent / "ui").resolve()
    relative = "index.html" if path in ("/", "/index.html") else path.lstrip("/")
    target = (root / relative).resolve()

    # Never escape the ui directory.
    if root not in target.parents and target != root:
        writer.write_status(403, {"Content-Type": "text/plain"})
        await writer.write(b"forbidden")
        return True
    if not target.is_file():
        writer.write_status(404, {"Content-Type": "text/plain"})
        await writer.write(b"not found")
        return True

    suffix = target.suffix.lower()
    ctype = {
        ".html": "text/html; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".js": "text/javascript; charset=utf-8",
        ".mjs": "text/javascript; charset=utf-8",
        ".json": "application/json; charset=utf-8",
        ".svg": "image/svg+xml",
        ".woff2": "font/woff2",
        ".woff": "font/woff",
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".webp": "image/webp",
        ".gif": "image/gif",
    }.get(suffix) or mimetypes.guess_type(target.name)[0] or "application/octet-stream"

    data = target.read_bytes()
    writer.write_status(
        200,
        {
            "Content-Type": ctype,
            "Content-Length": str(len(data)),
            "Cache-Control": "no-cache",
            "Access-Control-Allow-Origin": "*",
        },
    )
    await writer.write(data)
    return True


async def serve_stream(token: str, headers: Dict[str, str], writer) -> None:
    """Proxy audio with Range support and permissive CORS.

    The CORS header is what lets the renderer pull the bytes into an
    AudioBuffer / MediaElementSource without tainting it, which the
    equalizer depends on.

    A file that is still downloading is served incrementally: whatever bytes
    are on disk are written out at once, without waiting for a fixed prebuffer.
    Such a reply has no total length (chunked, ``X-Aurora-Partial: 1``) and the
    client trusts the track metadata for its duration.
    """
    entry = media_mod.media.get(token)
    if not entry:
        writer.write_status(404, {"Content-Type": "text/plain"})
        await writer.write(b"not found")
        return

    common = {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges, X-Aurora-Partial, X-Aurora-Duration",
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-store",
    }

    if entry.kind == "file":
        # One reader more, for cleanup(): a file being sent must not disappear.
        with entry.lock:
            entry.refs += 1
        try:
            await _serve_file_entry(entry, headers, writer, common)
        finally:
            with entry.lock:
                entry.refs -= 1
        return

    # direct proxy
    start, end = _parse_range(headers.get("range"), -1)
    resp = await _upstream_direct(entry, headers, start, end)
    if resp is None:
        writer.write_status(502, {"Content-Type": "text/plain", **common})
        await writer.write(b"upstream unavailable")
        return
    status = resp.status_code if resp.status_code in (200, 206) else 502
    out_headers = {
        "Content-Type": resp.headers.get("Content-Type", "audio/mpeg"),
        **common,
    }
    for key in ("Content-Length", "Content-Range"):
        if resp.headers.get(key):
            out_headers[key] = resp.headers[key]
    writer.write_status(status, out_headers)
    try:
        for chunk in resp.iter_content(64 * 1024):
            if chunk:
                await writer.write(chunk)
    except Exception:  # noqa: BLE001
        pass
    finally:
        resp.close()


async def _upstream_direct(entry, headers: Dict[str, str], start: int, end: int):
    """Open the upstream direct stream; on a dead CDN URL re-resolve once."""
    import requests

    async def open_once() -> "requests.Response":
        upstream_headers = dict(entry.headers)
        if start >= 0:
            upstream_headers["Range"] = f"bytes={start}-{'' if end < 0 else end}"
        return await asyncio.to_thread(
            requests.get,
            entry.url,
            headers=upstream_headers,
            stream=True,
            timeout=40,
            allow_redirects=True,
            proxies=media_mod.media._proxies(),
        )

    try:
        resp = await open_once()
    except Exception:  # noqa: BLE001
        return None
    if resp.status_code not in (403, 404, 410) or not entry.track or entry.track.get("source") == "yandex":
        return resp
    # The CDN link in the cache has expired (they are signed and short-lived).
    # Forget it, resolve the track once more and retry with the fresh URL.
    try:
        resp.close()
    except Exception:  # noqa: BLE001
        pass
    try:
        sources.invalidate_resolve(entry.track)
        fresh = await asyncio.to_thread(sources.resolve, entry.track, True)
    except Exception:  # noqa: BLE001
        return None
    if fresh.get("kind") != "direct":
        return None
    entry.url = fresh.get("url") or entry.url
    entry.headers = fresh.get("headers") or entry.headers
    try:
        return await open_once()
    except Exception:  # noqa: BLE001
        return None


async def _serve_file_entry(entry, headers: Dict[str, str], writer, common: Dict[str, str]) -> None:
    """Serve a downloaded file: finished -> Range; still growing -> chunked."""
    path = entry.file_path
    if path is None:
        writer.write_status(502, {"Content-Type": "text/plain", **common})
        await writer.write(b"stream not ready")
        return
    # A finished file is served like any local file: real length and Range
    # support, which is what gives the player a duration and working seek.
    if entry.ready.is_set() and path.exists():
        if entry.error:
            writer.write_status(502, {"Content-Type": "text/plain", **common})
            await writer.write(entry.error.encode("utf-8"))
            return
        await _send_finished_file(entry, path, headers, writer, common)
        return

    # Still downloading: the bytes arrive in the staging file next to the
    # canonical one. Send whatever is there right now, without a fixed prebuffer
    # and without a total length; the client reloads the source when ready.
    part = entry.part_path
    if entry.ready.is_set() and not entry.error and path.exists():
        # The download finished between the checks above and this line.
        await _send_finished_file(entry, path, headers, writer, common)
        return
    # The token is handed out before the first byte exists. Give the download
    # a moment to put its init + first segments on disk instead of failing at
    # once with "not ready": this is the zero-prebuffer wait, not a fixed size.
    deadline = time.time() + 15.0
    while part is not None and not (part.exists() and part.stat().st_size > 0):
        if entry.error or entry.written.is_set() or time.time() >= deadline:
            break
        await asyncio.sleep(0.02)
    if entry.error or part is None or not part.exists():
        writer.write_status(502, {"Content-Type": "text/plain", **common})
        await writer.write(b"stream not ready")
        return
    track = entry.track or {}
    writer.write_status(
        200,
        {
            **common,
            "Content-Type": "audio/mp4",
            "Transfer-Encoding": "chunked",
            "Accept-Ranges": "none",
            "X-Aurora-Partial": "1",
            "X-Aurora-Duration": str(int(track.get("duration") or 0)),
        },
    )
    LOG.info("partial stream start token=%s", entry.token)
    sent = 0
    try:
        with open(part, "rb") as fh:
            idle = 0
            while True:
                chunk = fh.read(64 * 1024)
                if chunk:
                    idle = 0
                    sent += len(chunk)
                    await writer.write(_chunk(chunk))
                    continue
                if entry.error:
                    break
                if entry.written.is_set():
                    # No more staging bytes will come: the download either
                    # failed or moved on to faststart. The remuxed file is a
                    # different byte stream, so this reply ends here and the
                    # client swaps to the canonical file when ready says done.
                    try:
                        remaining = part.stat().st_size
                    except OSError:
                        remaining = sent
                    if sent >= remaining:
                        break
                idle += 1
                if idle > 1200:         # ~24 s without new bytes
                    break
                await asyncio.sleep(0.02)
    except Exception:  # noqa: BLE001
        return
    try:
        await writer.write(b"0\r\n\r\n")
    except Exception:  # noqa: BLE001
        pass


async def _send_finished_file(entry, path, headers: Dict[str, str], writer, common: Dict[str, str]) -> None:
    """A complete local file: real Content-Length and Range support."""
    try:
        total = path.stat().st_size
    except OSError:
        writer.write_status(404, {"Content-Type": "text/plain", **common})
        await writer.write(b"stream file gone")
        return
    start, end = _parse_range(headers.get("range"), total)
    length = max(0, end - start + 1)
    writer.write_status(
        206 if (start > 0 or length < total) else 200,
        {
            "Content-Type": "audio/mp4",
            "Content-Length": str(length),
            "Content-Range": f"bytes {start}-{end}/{total}",
            **common,
        },
    )
    try:
        sent = 0
        with open(path, "rb") as fh:
            fh.seek(start)
            while sent < length:
                chunk = fh.read(min(128 * 1024, length - sent))
                if not chunk:
                    break
                sent += len(chunk)
                await writer.write(chunk)
    except Exception:  # noqa: BLE001
        pass


def _chunk(payload: bytes) -> bytes:
    """Frame bytes for chunked transfer encoding."""
    return b"%x\r\n%s\r\n" % (len(payload), payload)


def _parse_range(value: Optional[str], total: int) -> tuple[int, int]:
    if not value:
        return 0, (total - 1 if total > 0 else -1)
    match = re.match(r"bytes=(\d*)-(\d*)", value)
    if not match:
        return 0, (total - 1 if total > 0 else -1)
    start_raw, end_raw = match.group(1), match.group(2)
    start = int(start_raw) if start_raw else 0
    if end_raw:
        end = int(end_raw)
    else:
        end = (total - 1) if total > 0 else -1
    if total > 0:
        end = min(end, total - 1)
    return start, end



async def _stream_route(path: str, headers: Dict[str, str], out) -> None:
    await serve_stream(path.split("/", 2)[-1], headers, out)


async def _ui_route(path: str, out) -> bool:
    if path == "/" or path.startswith("/css/") or path.startswith("/js/") \
            or path.startswith("/fonts/") or path.startswith("/img/") \
            or path == "/index.html":
        return await serve_ui(path, out)
    return False


async def _media_route(path: str, headers: Dict[str, str], out) -> None:
    await serve_media(path, headers, out)


async def amain(port: int) -> None:
    restore_yandex()
    # Files left by earlier runs are never referenced again: drop those > 24 h.
    try:
        media_mod.media.purge_stale_files(24 * 3600)
    except Exception:  # noqa: BLE001
        pass
    server = await http_server.serve(
        ROUTES,
        STREAM_ROUTES,
        stream=_stream_route,
        media=_media_route,
        ui=_ui_route,
        host=HOST,
        port=port,
        log=LOG,
    )
    LOG.info("сервис слушает http://%s:%d", HOST, port)
    stop = asyncio.Event()

    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, stop.set)
        except NotImplementedError:
            pass

    async def janitor() -> None:
        while not stop.is_set():
            await asyncio.sleep(300)
            media_mod.media.cleanup()

    janitor_task = asyncio.create_task(janitor())

    async with server:
        await stop.wait()
    janitor_task.cancel()


def main() -> None:
    parser = argparse.ArgumentParser(description="Aurora service")
    parser.add_argument("--port", type=int, default=0)
    args = parser.parse_args()
    try:
        asyncio.run(amain(args.port))
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
