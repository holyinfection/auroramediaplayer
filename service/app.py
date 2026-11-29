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
import time
from pathlib import Path
from typing import Any, Dict, List, Optional
from urllib.parse import parse_qs, urlparse

# The service modules import each other by bare name, so put ourselves on
# sys.path before importing them.
sys.path.insert(0, str(Path(__file__).resolve().parent))

import lyrics as lyrics_mod  # noqa: E402
import media as media_mod  # noqa: E402
import sources  # noqa: E402
import wave  # noqa: E402
import bypass as bypass_mod  # noqa: E402
from store import cache_dir, cover_dir, store  # noqa: E402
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
# static covers (kept locally so the karaoke screen can be offline)
# ---------------------------------------------------------------------------


def cache_cover(url: str) -> str:
    """Download a cover once and return a local path-backed URL."""
    if not url or not url.startswith("http"):
        return url or ""
    import hashlib
    import requests

    digest = hashlib.sha1(url.encode()).hexdigest()
    suffix = Path(urlparse(url).path).suffix or ".jpg"
    target = cover_dir() / f"{digest}{suffix}"
    if not target.exists():
        try:
            resp = requests.get(url, timeout=15, headers={"User-Agent": "Aurora/1.0"})
            if resp.ok and resp.content:
                target.write_bytes(resp.content)
        except Exception:  # noqa: BLE001
            return url
    return f"/media/cover/{target.name}"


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
    return _ok(store.settings)


@route(r"/api/settings/save")
async def save_settings(_match, _query, body):
    patch = _read_json(body)
    saved = store.save_settings(patch)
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
    seen = {f"{t.get('source')}:{t.get('id')}" for t in local}
    merged = list(local)
    for track in yandex_tracks:
        key = f"{track.get('source')}:{track.get('id')}"
        if key not in seen:
            seen.add(key)
            merged.append(track)
    return _ok({"tracks": merged, "local": len(local), "yandex": len(yandex_tracks)})


@route(r"/api/likes")
async def likes(_match, _query, body):
    """Read or replace the locally stored liked tracks."""
    if body:
        payload = _read_json(body)
        tracks = payload.get("tracks")
        if isinstance(tracks, list):
            store.write_likes(tracks)
            return _ok({"tracks": tracks})
    return _ok({"tracks": store.read_likes()})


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


# ---------------------------------------------------------------- the wave
@route(r"/api/wave/list")
async def wave_list(_match, _query, _body):
    """The stations available, so the tab is not hard-coded in the UI."""
    return _ok({"waves": wave.STATIONS})


# A station is built from the artist graph, which costs one small request per
# artist. Three caches keep that from turning into hundreds of calls:
#   _similar_cache   artist id -> [ids], the expensive part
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


def _similar_ids(session: "YandexSession", artist_id: str) -> List[str]:
    """Neighbours of one artist, cached; never raises."""

    def produce() -> List[str]:
        try:
            return [a["id"] for a in session.similar_artists(artist_id)]
        except Exception:  # noqa: BLE001
            return []

    return _cached(_similar_cache, artist_id, _SIMILAR_TTL, produce)


def _artist_pool(session: "YandexSession", artist_id: str, limit: int = 12) -> List[Dict[str, Any]]:
    """Tracks by one artist, cached."""

    def produce() -> List[Dict[str, Any]]:
        try:
            return session.artist_tracks(artist_id, limit=limit)
        except Exception:  # noqa: BLE001
            return []

    return _cached(_track_cache, artist_id, _TRACK_TTL, produce)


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


@route(r"/api/wave/start")
async def wave_start(_match, _query, body):
    """Build a station from the likes and return the first batch."""
    payload = _read_json(body) if body else {}
    mode = str(payload.get("mode") or "main")
    if mode not in wave.STATION_IDS:
        mode = "main"
    try:
        likes = await _all_likes()
        seeds = wave.recent_seeds(likes)
        if not seeds:
            return _err("для волны нужны любимые треки", 422)

        session = None
        try:
            session = require_yandex()
        except Exception:  # noqa: BLE001
            session = None

        if session is None:
            # Without a Yandex session the graph is unavailable, so fall back to
            # the local library: still no genre search, just the liked tracks.
            tracks = wave.recent_seeds(likes, 60)
            random.shuffle(tracks)
            return _ok(
                {
                    "mode": mode,
                    "title": wave.title_for(mode),
                    "tracks": tracks[: wave.CONFIG["batch"]],
                    "genres": [],
                    "seeds": len(seeds),
                    "source": "local",
                }
            )

        pool = await _wave_pool(session, seeds)
        heard = {wave.track_key(t) for t in likes}
        ranked = await asyncio.to_thread(
            wave.rank_pool,
            seeds,
            pool["tracks"],
            pool["affinity"],
            pool["genres"],
            (),
            heard,
            heard,
        )
        sliced = wave.station_pool(mode, ranked, pool["affinity"], seeds, heard)
        chosen = await asyncio.to_thread(
            wave.emit, sliced, wave.CONFIG["batch"], ()
        )
        if not chosen:
            return _err("волна не собралась", 502)
        return _ok(
            {
                "mode": mode,
                "title": wave.title_for(mode),
                "tracks": chosen,
                "genres": pool["top_genres"],
                "seeds": len(seeds),
                "artists": len(pool["targets"]),
                "source": "graph",
            }
        )
    except Exception as exc:  # noqa: BLE001
        return _err(str(exc), 502)


@route(r"/api/wave/more")
async def wave_more(_match, _query, body):
    """The next batch of a station, for when the queue runs low.

    The caller sends what it has already played so the same track is never
    handed out twice; the station is therefore endless rather than a fixed
    list that loops.
    """
    payload = _read_json(body) if body else {}
    mode = str(payload.get("mode") or "main")
    if mode not in wave.STATION_IDS:
        mode = "main"
    played = [str(t) for t in (payload.get("played") or []) if t]
    count = int(payload.get("count") or wave.CONFIG["batch"])
    count = max(1, min(30, count))
    try:
        likes = await _all_likes()
        seeds = wave.recent_seeds(likes)
        if not seeds:
            return _err("для волны нужны любимые треки", 422)
        session = require_yandex()
        pool = await _wave_pool(session, seeds)
        heard = {wave.track_key(t) for t in likes}
        ranked = await asyncio.to_thread(
            wave.rank_pool,
            seeds,
            pool["tracks"],
            pool["affinity"],
            pool["genres"],
            (),
            heard,
            heard,
        )
        sliced = wave.station_pool(mode, ranked, pool["affinity"], seeds, heard)
        chosen = await asyncio.to_thread(wave.emit, sliced, count, played)

        # Ran dry: widen the graph once before giving up, because a station
        # that stops after thirty tracks is the thing this rewrite removes.
        if len(chosen) < count:
            extra = await _wave_expand(session, pool, seeds, heard, played, count - len(chosen))
            chosen.extend(extra)
        return _ok({"mode": mode, "tracks": chosen, "exhausted": len(chosen) == 0})
    except Exception as exc:  # noqa: BLE001
        return _err(str(exc), 502)


async def _wave_expand(session, pool, seeds, heard, played, want: int) -> List[Dict[str, Any]]:
    """Pull tracks from neighbours that the first pass did not visit."""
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
    return await asyncio.to_thread(wave.emit, ranked, want, played)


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


# ----------------------------------------------------------- external API
@route(r"/api/search")
async def unified_search(_match, query, _body):
    text = (query.get("q") or [""])[0].strip()
    source = (query.get("source") or ["soundcloud"])[0]
    limit = int((query.get("limit") or ["20"])[0])
    if not text:
        return _err("пустой запрос", 422)
    try:
        tracks = await asyncio.to_thread(sources.search, text, source, limit)
        return _ok({"tracks": tracks})
    except Exception as exc:  # noqa: BLE001
        return _err(str(exc), 502)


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
    source = track.get("source") or ""
    if source == "yandex":
        session = require_yandex()
        info = await asyncio.to_thread(session.stream_url, str(track.get("id")))
        token = media_mod.media.put_direct(info["url"])
        return {"token": token, "kind": "direct", "codec": info.get("codec")}

    resolved = await asyncio.to_thread(sources.resolve, track)
    if resolved["kind"] == "hls":
        # ffmpeg stalls on SoundCloud's HLS manifest here, so let yt-dlp
        # download the audio instead of remuxing it.
        download_track = dict(track)
        download_track.setdefault("url", resolved.get("url") or track.get("url"))
        token = media_mod.media.put_download(download_track, resolved["headers"])
    else:
        token = media_mod.media.put_direct(resolved["url"], resolved["headers"])
    return {"token": token, "kind": resolved["kind"]}


@route(r"/api/play/ready/([a-f0-9]+)")
async def play_ready(match, _query, _body):
    """Report whether a still-downloading stream has become a full file."""
    entry = media_mod.media.get(match.group(1))
    if not entry:
        return _err("нет потока", 404)
    if entry.kind != "file":
        return _ok({"ready": True, "done": True})
    done = entry.ready.is_set() and bool(entry.file_path and entry.file_path.exists())
    size = entry.file_path.stat().st_size if (entry.file_path and entry.file_path.exists()) else 0
    return _ok({"ready": done, "done": done, "size": size, "error": entry.error})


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


async def serve_ui(path: str, writer) -> None:
    """Serve index.html / css / js / fonts from the ui folder."""
    root = (Path(__file__).resolve().parent.parent / "ui").resolve()
    relative = "index.html" if path in ("/", "/index.html") else path.lstrip("/")
    target = (root / relative).resolve()

    # Never escape the ui directory.
    if root not in target.parents and target != root:
        writer.write_status(403, {"Content-Type": "text/plain"})
        await writer.write(b"forbidden")
        return
    if not target.is_file():
        writer.write_status(404, {"Content-Type": "text/plain"})
        await writer.write(b"not found")
        return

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


async def serve_stream(token: str, headers: Dict[str, str], writer) -> None:
    """Proxy audio with Range support and permissive CORS.

    The CORS header is what lets the renderer pull the bytes into an
    AudioBuffer / MediaElementSource without tainting it, which the
    equalizer depends on.
    """
    entry = media_mod.media.get(token)
    if not entry:
        writer.write_status(404, {"Content-Type": "text/plain"})
        await writer.write(b"not found")
        return

    common = {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges",
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-store",
    }

    if entry.kind == "file":
        # A finished file is served like any local file: real length and Range
        # support, which is what gives the player a duration and working seek.
        if entry.ready.is_set() and entry.file_path and entry.file_path.exists():
            total = entry.file_path.stat().st_size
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
            sent = 0
            with open(entry.file_path, "rb") as fh:
                fh.seek(start)
                while sent < length:
                    chunk = fh.read(min(128 * 1024, length - sent))
                    if not chunk:
                        break
                    sent += len(chunk)
                    await writer.write(chunk)
            return

        ready = await asyncio.to_thread(media_mod.media.wait_prebuffered, entry, 128 * 1024, 75)
        if not ready or entry.file_path is None or not entry.file_path.exists():
            writer.write_status(502, {"Content-Type": "text/plain", **common})
            await writer.write(b"stream not ready")
            return

        # Still downloading: the total size is unknown, so stream what exists
        # as chunked 200. The UI reloads the source once the file is complete.
        writer.write_status(
            200,
            {
                "Content-Type": "audio/mp4",
                "Transfer-Encoding": "chunked",
                "Accept-Ranges": "none",
                **common,
            },
        )
        try:
            with open(entry.file_path, "rb") as fh:
                idle = 0
                while True:
                    chunk = fh.read(128 * 1024)
                    if chunk:
                        idle = 0
                        await writer.write(_chunk(chunk))
                        continue
                    if entry.ready.is_set() and fh.tell() >= entry.file_path.stat().st_size:
                        break           # download done and fully sent
                    idle += 1
                    if idle > 1200:      # ~2 minutes with no new bytes
                        break
                    await asyncio.sleep(0.1)
        except Exception:  # noqa: BLE001
            pass
        await writer.write(b"0\r\n\r\n")
        return

    # direct proxy
    start, end = _parse_range(headers.get("range"), -1)
    try:
        upstream_headers = dict(entry.headers)
        if start >= 0:
            upstream_headers["Range"] = f"bytes={start}-{'' if end < 0 else end}"
        import requests

        resp = await asyncio.to_thread(
            requests.get,
            entry.url,
            headers=upstream_headers,
            stream=True,
            timeout=40,
            allow_redirects=True,
        )
    except Exception as exc:  # noqa: BLE001
        writer.write_status(502, {"Content-Type": "text/plain", **common})
        await writer.write(str(exc).encode())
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


# ------------------------------------------------------------------ server
class Writer:
    def __init__(self, writer: asyncio.StreamWriter) -> None:
        self._writer = writer
        self._started = False

    def write_status(self, status: int, headers: Dict[str, str]) -> None:
        from http import HTTPStatus

        try:
            phrase = HTTPStatus(status).phrase
        except ValueError:
            phrase = "OK"
        lines = [f"HTTP/1.1 {status} {phrase}"]
        has_type = any(k.lower() == "content-type" for k in headers)
        if not has_type:
            headers["Content-Type"] = "application/json; charset=utf-8"
        for key, value in headers.items():
            lines.append(f"{key}: {value}")
        lines.append("Connection: close")
        lines.append("")
        lines.append("")
        self._writer.write("\r\n".join(lines).encode("latin-1"))
        self._started = True

    async def write(self, chunk: bytes) -> None:
        self._writer.write(chunk)
        await self._writer.drain()

    async def json(self, status: int, payload: Any) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.write_status(
            status,
            {
                "Content-Type": "application/json; charset=utf-8",
                "Content-Length": str(len(body)),
                "Access-Control-Allow-Origin": "*",
            },
        )
        await self.write(body)

    async def drain(self) -> None:
        await self._writer.drain()
        self._writer.close()
        try:
            await self._writer.wait_closed()
        except Exception:  # noqa: BLE001
            pass


async def handle_client(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    try:
        await _route_client(reader, writer)
    except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError):
        # Browsers drop audio connections all the time (seeking, switching
        # tracks). That is normal traffic, not an error worth logging.
        pass
    finally:
        try:
            writer.close()
        except Exception:  # noqa: BLE001
            pass


async def _route_client(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    out = Writer(writer)
    try:
        head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=10)
    except Exception:  # noqa: BLE001
        writer.close()
        return

    try:
        text = head.decode("latin-1")
        lines = text.split("\r\n")
        method, target, _version = lines[0].split(" ", 2)
        headers = {}
        for line in lines[1:]:
            if not line or ":" not in line:
                continue
            key, value = line.split(":", 1)
            headers[key.strip().lower()] = value.strip()
        length = int(headers.get("content-length") or 0)
    except Exception:  # noqa: BLE001
        await out.json(400, {"error": "плохой запрос"})
        await out.drain()
        return

    body = b""
    if length:
        try:
            body = await asyncio.wait_for(reader.readexactly(length), timeout=20)
        except Exception:  # noqa: BLE001
            body = b""

    parsed = urlparse(target)
    path = parsed.path
    query = parse_qs(parsed.query)

    if method == "OPTIONS":
        out.write_status(
            204,
            {
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
                "Access-Control-Allow-Headers": "Content-Type, Range",
            },
        )
        await out.drain()
        return

    if path.startswith("/media/cover/"):
        await serve_media(path, headers, out)
        await out.drain()
        return

    if path.startswith("/stream/"):
        token = path.split("/", 2)[-1]
        await serve_stream(token, headers, out)
        await out.drain()
        return

    # The UI is served from here too: ES modules over file:// are blocked
    # by CORS, so the window loads http://127.0.0.1:<port>/ instead.
    if path == "/" or path.startswith("/css/") or path.startswith("/js/") \
            or path.startswith("/fonts/") or path.startswith("/img/") \
            or path == "/index.html":
        await serve_ui(path, out)
        await out.drain()
        return

    for pattern, handler in ROUTES:
        match = pattern.match(path)
        if not match:
            continue
        try:
            status, payload = await handler(match, query, body)
        except Exception as exc:  # noqa: BLE001
            LOG.exception("route %s failed", path)
            status, payload = 500, {"error": f"{type(exc).__name__}: {exc}"}
        await out.json(status, payload)
        await out.drain()
        return

    await out.json(404, {"error": "не найдено"})
    await out.drain()


async def amain(port: int) -> None:
    restore_yandex()
    server = await asyncio.start_server(handle_client, HOST, port, backlog=64)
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