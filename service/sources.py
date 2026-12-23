"""SoundCloud and YouTube Music sources via yt-dlp.

Both platforms are reached through yt-dlp, so the app never needs a
developer key of its own: the user's own session cookies / the public web
page is what the extractor uses. Nothing is stored server-side.
"""

from __future__ import annotations

import concurrent.futures
import json
import logging
import os
import re
import threading
import time
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

try:
    import yt_dlp  # type: ignore
except ImportError:  # pragma: no cover
    yt_dlp = None  # type: ignore

try:
    from bypass import bypass
except ImportError:  # pragma: no cover
    bypass = None  # type: ignore

LOG = logging.getLogger("aurora.sources")

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)


def _with_proxy(opts: Dict[str, Any]) -> Dict[str, Any]:
    """Route yt-dlp through our own local proxy when the bypass is on.

    The proxy is passed explicitly to this one process only; nothing else on
    the machine is affected.
    """
    url = bypass.proxy_url() if bypass else ""
    if url:
        opts["proxy"] = url
    return opts


# A browser-shaped TLS handshake, which is what actually gets these sites to
# answer on this network.
#
# Plain requests — yt-dlp's default — are reset during the handshake: measured
# 0 of 6 requests to soundcloud.com and youtube.com got through, while Chromium
# on the same machine loaded both. That is a fingerprint check, not a blocked
# address, so the fix is to present the fingerprint the browser presents.
# curl_cffi does that, and with it 5 of 6 requests succeed. The remaining miss is
# what the retry below is for.
def _impersonate():
    """The browser fingerprint to present, or None when it cannot be used.

    `ImpersonateTarget("chrome")` is only a description, not a promise: whether
    it works depends on curl_cffi being installed and on the target being one
    this yt-dlp build knows. Both are checked by asking a real YoutubeDL to
    validate it, which is what the option does when it is used.
    """
    if not yt_dlp:
        return None
    try:
        from yt_dlp.networking.impersonate import ImpersonateTarget

        target = ImpersonateTarget("chrome")
        # YoutubeDL itself decides whether the target is available; asking it is
        # more reliable than guessing from the object, which has no is_supported.
        with yt_dlp.YoutubeDL({"quiet": True, "no_warnings": True,
                               "impersonate": target}) as probe:
            return target if probe else None
    except Exception as exc:  # noqa: BLE001
        LOG.info("browser fingerprint unavailable: %s", exc)
        return None


IMPERSONATE = _impersonate()


SEARCH_OPTS = {
    "quiet": True,
    "no_warnings": True,
    "extract_flat": True,
    "skip_download": True,
    "socket_timeout": 20,
    "noprogress": True,
    "noplaylist": True,
    # Search results are a playlist of entries. With this on, yt-dlp hands each
    # entry over as it is decoded instead of collecting the whole list first,
    # which is what lets the window fill in row by row.
    "lazy_playlist": True,
}

RESOLVE_OPTS = {
    "quiet": True,
    "no_warnings": True,
    "skip_download": True,
    "noprogress": True,
    "noplaylist": True,
    "socket_timeout": 25,
    "format": "bestaudio/best",
    "extractor_args": {"youtube": {"player_client": ["android", "web"]}},
}

# Both option sets get the browser fingerprint when it is available. Streaming
# needs it as much as search does: the audio endpoint is served from the same
# hosts that reset a plain handshake.
for _opts in (SEARCH_OPTS, RESOLVE_OPTS):
    if IMPERSONATE is not None:
        _opts["impersonate"] = IMPERSONATE

_cache_lock = threading.RLock()
_resolve_cache: Dict[str, Dict[str, Any]] = {}
CACHE_TTL = 8 * 60                 # CDN links live for hours, but a shorter TTL means fresher URLs
# SoundCloud stream credentials are cached for a long time (see _sc_client_id).
_SC_CLIENT_LOCK = threading.Lock()
_sc_client_cache: Dict[str, Any] = {"id": "", "ts": 0.0}
SC_CLIENT_TTL = 18 * 3600
PREFETCH_SEGMENTS = 4               # ~ 4 x 6 s of audio before the first bytes are announced
SEGMENT_WORKERS = 4
SEGMENT_WINDOW = 12                 # segments in flight at most while the rest is pulled


def _resolve_key(track: Dict[str, Any]) -> str:
    return f"{track.get('source')}:{track.get('id')}:{track.get('url')}"


def invalidate_resolve(track: Dict[str, Any]) -> None:
    """Forget the cached stream URL of a track (CDN answered 403/404/410)."""
    with _cache_lock:
        _resolve_cache.pop(_resolve_key(track), None)


def available() -> bool:
    return yt_dlp is not None


# ---------------------------------------------------------------------------
# search
# ---------------------------------------------------------------------------
def _best_thumbnail(entry: Dict[str, Any]) -> str:
    """Pick a usable cover URL out of a yt-dlp entry.

    yt-dlp does not fill the convenience `thumbnail` field for search results —
    it only lists `thumbnails`, the ranked candidates. SoundCloud puts ten of
    them there (mini/tiny/small/original/...), YouTube puts several. Reading
    `thumbnail` alone therefore always produced an empty cover, which is what
    made every SoundCloud search row show the placeholder.

    The list is ordered smallest-first, so the widest entry is the best cover.
    """
    direct = entry.get("thumbnail")
    if isinstance(direct, str) and direct:
        return direct
    candidates = entry.get("thumbnails") or []
    if not isinstance(candidates, list):
        return ""
    best = ""
    best_width = -1
    for item in candidates:
        if not isinstance(item, dict):
            continue
        url = item.get("url") or ""
        if not url.startswith("http"):
            continue
        width = item.get("width") or 0
        try:
            width = int(width)
        except (TypeError, ValueError):
            width = 0
        if width >= best_width:
            best, best_width = url, width
    return best


def _entry_to_track(entry: Dict[str, Any], source: str) -> Dict[str, Any]:
    if source == "soundcloud":
        page = entry.get("webpage_url") or entry.get("url") or ""
        title = entry.get("title") or "Без названия"
        # Reposts often belong to a label. Prefer publisher credits when
        # available so history and artist discovery refer to the musician.
        credits = entry.get("artists") or []
        if isinstance(credits, str):
            credits = [credits]
        credits = [name for name in credits if isinstance(name, str)]
        genres = entry.get("genres") or []
        if isinstance(genres, str):
            genres = [genres]
        artist = (", ".join(credits) or entry.get("artist") or entry.get("uploader")
                  or entry.get("channel") or "SoundCloud")
        thumb = _best_thumbnail(entry)
        duration = entry.get("duration") or 0
        track_id = str(entry.get("id") or page)
        return {
            "source": "soundcloud",
            "id": track_id,
            "title": title,
            "artist": artist,
            "album": "",
            "genre": entry.get("genre") or (genres[0] if genres else ""),
            "genres": genres,
            "duration": int(duration) if duration else 0,
            "cover": thumb,
            "url": page,
            "explicit": False,
            "available": True,
        }

    # YouTube
    video_id = entry.get("id") or ""
    title = entry.get("title") or "Без названия"
    artist = entry.get("uploader") or entry.get("channel") or "YouTube"
    thumb = _best_thumbnail(entry)
    # A channel result carries a channel id (UC...) instead of a video id and
    # has no audio; yt-dlp reports it through the same path as a video.
    playable = bool(video_id) and not str(video_id).startswith("UC")
    if not playable:
        thumb = ""
    if not thumb and video_id:
        thumb = f"https://i.ytimg.com/vi/{video_id}/mqdefault.jpg"
    duration = entry.get("duration") or 0
    return {
        "source": "youtube",
        "id": video_id,
        "title": title,
        "artist": artist,
        "album": "",
        "duration": int(duration) if duration else 0,
        "cover": thumb,
        "url": f"https://www.youtube.com/watch?v={video_id}" if video_id else "",
        "explicit": False,
        "available": True,
        "playable": playable,
    }


def search(query: str, source: str, limit: int = 20) -> List[Dict[str, Any]]:
    """Search SoundCloud or YouTube Music."""
    return list(search_iter(query, source, limit))


def search_iter(query: str, source: str, limit: int = 20):
    """Search, yielding each result as soon as it is decoded.

    yt-dlp's playlist extraction is lazy only if nothing walks the finished
    list first. Reading it through the extractor's own generator, and letting
    each entry be re-thrown through a callback, is what makes a row available
    while the remaining entries are still being fetched.
    """
    if not yt_dlp:
        raise RuntimeError("yt-dlp не установлен")
    # YouTube has no `ytmusicsearch` prefix; yt-dlp rejects it as an invalid
    # URL. `ytsearch` is the extractor that exists, and it returns the same
    # catalogue — the difference was never the source, only the name.
    prefix = "scsearch" if source == "soundcloud" else "ytsearch"
    target = f"{prefix}{limit}:{query}"
    opts = _with_proxy(dict(SEARCH_OPTS))

    def run(spec: str):
        box: List[Dict[str, Any]] = []
        done = threading.Event()
        failure: List[BaseException] = []

        class _Collector(yt_dlp.YoutubeDL):  # type: ignore[misc]
            """Push every entry the moment yt-dlp produces it.

            yt-dlp calls this once for the playlist wrapper and then once per
            track. The first version only looked at ``result["entries"]``, which
            meant it waited for the playlist call — and that call returns only
            after every track has already been extracted, so the whole box was
            filled at the end and nothing streamed. Catching the per-track calls
            is what makes a row available while the rest are still coming.
            """

            def process_ie_result(self, ie_result, *args, **kwargs):  # noqa: D401
                result = super().process_ie_result(ie_result, *args, **kwargs)
                if not isinstance(result, dict):
                    return result

                # A playlist wrapper: its entries are handled by the calls below.
                if result.get("_type") == "playlist":
                    return result

                # A single track.
                if result.get("id") or result.get("url"):
                    try:
                        track = _entry_to_track(result, source)
                    except Exception:  # noqa: BLE001
                        return result
                    if not track.get("playable", True):
                        # A YouTube search can return channels as well as videos.
                        # A channel has no audio and its "thumbnail" is an
                        # avatar, so showing it means a dead row with a wrong
                        # picture — skip it rather than pass it on.
                        return result
                    if track.get("id") or track.get("url"):
                        box.append(track)
                        # Deliberately NOT setting `done` here. It means "the
                        # extractor has finished", not "an entry arrived";
                        # setting it on the first track made the loop below
                        # break immediately after yielding one row.
                return result

        def extract() -> None:
            """Run the extractor off the yielding thread.

            This used to run inline, which quietly defeated the whole point of
            streaming: extract_info blocks until the search finishes, so the
            generator below got its first item only after every result was
            already in, and the UI painted all rows in one go several seconds
            later. SoundCloud is the slow case — its search takes seconds — so
            the list looked frozen and then filled at once. With extraction on
            its own thread the loop yields each entry as it arrives.
            """
            try:
                with _Collector(opts) as ydl:
                    ydl.extract_info(spec, download=False)
            except BaseException as exc:  # noqa: BLE001
                failure.append(exc)
            finally:
                done.set()

        worker = threading.Thread(target=extract, daemon=True)
        worker.start()

        index = 0
        while True:
            while index < len(box):
                yield box[index]
                index += 1
            if done.is_set() and index >= len(box):
                break
            time.sleep(0.03)

        # The extractor's own error has to reach the caller, otherwise a failed
        # search looks like an empty one.
        if failure:
            raise failure[0]

    # A retry is not optional here. Even with the browser fingerprint, roughly
    # one request in six is reset before it finishes, so a single attempt turns
    # into an empty result often enough to look broken. Three attempts bring a
    # search from "sometimes nothing" to "reliably something", and an empty
    # success is only believed after the last one.
    last_error: Optional[BaseException] = None
    for attempt in range(3):
        got = 0
        try:
            for track in run(target):
                got += 1
                yield track
            return
        except Exception as exc:
            last_error = exc
            LOG.warning("search %s attempt %d failed: %s", source, attempt + 1, exc)
            # A half-answer is still an answer: do not throw away rows the user
            # can already see by retrying over them.
            if got:
                return
            time.sleep(0.4 * (attempt + 1))

    if last_error is not None:
        raise last_error

def soundcloud_permalink(track_id: str) -> str:
    """Recover a missing page by exact id, without guessing from a title."""
    with yt_dlp.YoutubeDL(_sc_session()) as ydl:
        return _ensure_sc_url(ydl, {"id": track_id})


def _ensure_sc_url(ydl, track: Dict[str, Any]) -> str:
    """Return track['url'] or recover it via SoundCloud API / search."""
    url = str(track.get("url") or "").strip()
    if url.startswith("http"):
        return url

    raw_id = str(track.get("id") or "").split(":")[-1].strip()
    if raw_id.isdigit():
        try:
            cid = _sc_client_id(ydl)
            if cid:
                api_url = f"https://api-v2.soundcloud.com/tracks/{raw_id}?client_id={cid}"
                resp = _sc_fetch(ydl, api_url)
                if resp.status_code == 200:
                    perma = (resp.json() or {}).get("permalink_url")
                    if perma:
                        track["url"] = perma
                        return perma
        except Exception:  # noqa: BLE001
            pass

    query = f"{track.get('artist') or ''} {track.get('title') or ''}".strip()
    if query:
        for hit in search(query, "soundcloud", limit=1):
            if hit.get("url"):
                track["url"] = hit["url"]
                return hit["url"]

    raise RuntimeError("нет ссылки на источник")


# ---------------------------------------------------------------------------
# resolve to a playable stream
# ---------------------------------------------------------------------------
def resolve(track: Dict[str, Any], force: bool = False) -> Dict[str, Any]:
    """Return {url, kind, headers, title} where kind is direct|hls.

    ``force`` skips (and then replaces) the cached answer — used once when the
    CDN rejects a previously resolved URL with 403/404/410.
    """
    if not yt_dlp:
        raise RuntimeError("yt-dlp не установлен")

    key = _resolve_key(track)
    if not force:
        with _cache_lock:
            hit = _resolve_cache.get(key)
            if hit and time.time() - hit["ts"] < CACHE_TTL:
                return hit["value"]

    url = track.get("url") or ""
    if not url and track.get("source") == "soundcloud":
        with yt_dlp.YoutubeDL(_sc_session()) as ydl:
            url = _ensure_sc_url(ydl, track)    
    if track.get("source") == "youtube" and track.get("id"):
        url = url or f"https://www.youtube.com/watch?v={track['id']}"
    if not url:
        raise RuntimeError("нет ссылки на источник")

    # Streaming gets the same retries as search: the same hosts reset the same
    # fraction of handshakes, and a failed resolve means a track that silently
    # refuses to play.
    info: Dict[str, Any] = {}
    last_error: Optional[BaseException] = None
    for attempt in range(3):
        try:
            with yt_dlp.YoutubeDL(_with_proxy(dict(RESOLVE_OPTS))) as ydl:
                info = ydl.extract_info(url, download=False) or {}
            if info.get("entries"):
                info = info["entries"][0] or {}
            if info.get("url") or info.get("formats"):
                break
            last_error = RuntimeError("источник не вернул поток")
        except Exception as exc:  # noqa: BLE001
            last_error = exc
            LOG.warning("resolve %s attempt %d failed: %s", key, attempt + 1, exc)
            info = {}
            time.sleep(0.4 * (attempt + 1))
    if not info:
        raise last_error or RuntimeError("не удалось получить поток")

    stream = info.get("url") or ""
    if not stream:
        for fmt in info.get("formats") or []:
            if fmt.get("acodec") not in (None, "none") and fmt.get("url"):
                stream = fmt["url"]
                break
    if not stream:
        raise RuntimeError("не удалось получить поток")

    protocol = info.get("protocol") or ""
    headers = dict(info.get("http_headers") or {})
    headers.setdefault("User-Agent", UA)
    kind = "hls" if "m3u8" in protocol or ".m3u8" in stream else "direct"

    value = {
        "url": stream,
        "kind": kind,
        "headers": headers,
        "title": info.get("title"),
        "duration": info.get("duration"),
        "thumb": info.get("thumbnail"),
        "uploader": info.get("uploader") or info.get("channel"),
    }
    with _cache_lock:
        _resolve_cache[key] = {"ts": time.time(), "value": value}
    return value


def _sc_session():
    """A yt-dlp client, which is the transport that actually reaches SoundCloud.

    Driving curl_cffi directly does not work here: in the same minute that
    yt-dlp's own networking layer answered 4 of 4 requests, a plain curl_cffi
    Session with the same chrome fingerprint answered 0 of 4. yt-dlp sets up more
    than the TLS fingerprint (its cookie jar, its legacy-server fallback and its
    header order), so the download reuses its layer instead of reimplementing it.
    """
    from yt_dlp.networking.impersonate import ImpersonateTarget

    opts: Dict[str, Any] = {"quiet": True, "no_warnings": True, "socket_timeout": 30}
    if IMPERSONATE is not None:
        opts["impersonate"] = ImpersonateTarget(client="chrome")
    return _with_proxy(opts)


class _ScResponse:
    """The little bit of a response the downloader needs."""

    def __init__(self, status: int, body: bytes) -> None:
        self.status_code = status
        self.content = body

    @property
    def text(self) -> str:
        return self.content.decode("utf-8", "replace")

    def json(self) -> Any:
        return json.loads(self.content.decode("utf-8"))


def _sc_fetch(ydl, url: str, tries: int = 5, timeout: float = 30.0) -> _ScResponse:
    """GET through yt-dlp, retrying transport failures.

    A 401/403/404 is a real answer and comes back as-is; anything else is
    retried, because the failures here are transport-level resets.
    """
    from yt_dlp.networking import Request

    last: Any = None
    for attempt in range(tries):
        try:
            resp = ydl.urlopen(Request(url, headers={"User-Agent": UA}))
            try:
                body = resp.read()
            finally:
                resp.close()
            result = _ScResponse(resp.status, body)
            if result.status_code == 200 or result.status_code in (401, 403, 404):
                return result
            last = f"status {result.status_code}"
        except Exception as exc:  # noqa: BLE001 - any transport error is retried
            last = type(exc).__name__
        time.sleep(min(6.0, 0.6 * (attempt + 1)))
    raise RuntimeError(f"SoundCloud не ответил ({last})")


def _parse_sc_client_id(page: str) -> str:
    match = re.search(r'"clientId":"([a-zA-Z0-9]{20,})"', page or "")
    if not match:
        match = re.search(r'client_id["\']?\s*[:=]\s*["\']([a-zA-Z0-9]{20,})', page or "")
    return match.group(1) if match else ""


def _remember_sc_client(client_id: str) -> None:
    if not client_id:
        return
    with _SC_CLIENT_LOCK:
        _sc_client_cache["id"] = client_id
        _sc_client_cache["ts"] = time.time()


def _sc_client_id(ydl, force: bool = False) -> str:
    """client_id SoundCloud из window.__sc_hydration, с кэшем на 18 ч.

    Разбор HTML стоит 200-600 мс и раньше делался на каждый запуск трека —
    это была главная часть задержки старта SoundCloud.
    """
    now = time.time()
    with _SC_CLIENT_LOCK:
        cached = _sc_client_cache["id"]
        if not force and cached and now - _sc_client_cache["ts"] < SC_CLIENT_TTL:
            LOG.info("sc client_id cached for %s", cached[:8])
            return cached

    page = _sc_fetch(ydl, "https://soundcloud.com/")
    client = _parse_sc_client_id(page.text if page.status_code == 200 else "")
    with _SC_CLIENT_LOCK:
        if client:
            _sc_client_cache["id"] = client
            _sc_client_cache["ts"] = now
        LOG.info("sc client_id cached for %s", (_sc_client_cache["id"] or "")[:8])
        return _sc_client_cache["id"]


def _download_soundcloud(track: Dict[str, Any], target: str,
                         cancel: Optional[threading.Event] = None,
                         on_first_bytes: Optional[Callable[[], None]] = None) -> bool:
    """Download a SoundCloud track, retrying the whole sequence a few times.

    A single segment failing somewhere in the middle aborts the file, and on a
    bad minute the route resets often enough that one pass is a coin flip. Each
    pass starts over with a fresh session and the segment requests do their own
    retries, so three passes make the failure rare without making success slow.
    """
    last: Exception | None = None
    for attempt in range(3):
        try:
            return _download_soundcloud_once(track, target, cancel, on_first_bytes)
        except RuntimeError as exc:
            last = exc
            if attempt < 2:
                time.sleep(1.5 * (attempt + 1))
    raise RuntimeError(str(last) if last else "не удалось скачать трек")


def _download_soundcloud_once(
    track: Dict[str, Any],
    target: str,
    cancel: Optional[threading.Event] = None,
    on_first_bytes: Optional[Callable[[], None]] = None,
) -> bool:
    """Download a SoundCloud track without yt-dlp, in priority order.

    The order is deliberately not "all segments in order":
      1. the init segment (moov) — ffmpeg/browsers cannot start without it;
      2. the first PREFETCH_SEGMENTS segments, in parallel (4 workers);
      3. as soon as (1) and (2) are on disk, on_first_bytes() is called so
         /stream/<token> can start serving bytes right away;
      4. the remaining segments are appended in index order, with at most
         SEGMENT_WINDOW in flight.
    The file is always valid up to the last fully written segment: pieces are
    appended in index order, so a reader never sees gaps.
    """
    opts = _sc_session()
    with yt_dlp.YoutubeDL(opts) as ydl:
        return _sc_download_with(ydl, track, target, cancel, on_first_bytes)


def _sc_download_with(ydl, track: Dict[str, Any], target: str,
                      cancel: Optional[threading.Event] = None,
                      on_first_bytes: Optional[Callable[[], None]] = None) -> bool:
    url = _ensure_sc_url(ydl, track)    
    if not url:
        raise RuntimeError("нет ссылки на источник")

    page = _sc_fetch(ydl, url)
    if page.status_code != 200:
        raise RuntimeError(f"страница SoundCloud вернула {page.status_code}")

    match = re.search(r'window\.__sc_hydration\s*=\s*(\[.*?\]);', page.text, re.S)
    if not match:
        raise RuntimeError("не удалось разобрать страницу SoundCloud")
    hydration = json.loads(match.group(1))

    client = next((d.get("data") or {} for d in hydration
                   if d.get("hydratable") == "apiClient"), {})
    client_id = client.get("id") or ""
    if client_id:
        _remember_sc_client(client_id)      # reuse it for the next 18 h
    sound = next((d.get("data") or {} for d in hydration
                  if d.get("hydratable") == "sound"), None)
    if not sound:
        raise RuntimeError("трек не найден на странице")

    transcodings = ((sound.get("media") or {}).get("transcodings") or [])
    hls = [t for t in transcodings if (t.get("format") or {}).get("protocol") == "hls"]
    if not hls:
        raise RuntimeError("нет HLS-потока")

    if not client_id:
        client_id = _sc_client_id(ydl)
    stream_url = hls[0]["url"]
    resolved = _sc_fetch(ydl, stream_url + ("?client_id=" + client_id if client_id else ""))
    if resolved.status_code in (401, 403):
        # The cached id has expired (or the page carried a stale one): refresh
        # it once and ask the API again with the fresh credential.
        fresh = _sc_client_id(ydl, force=True)
        client_id = fresh or client_id
        resolved = _sc_fetch(ydl, stream_url + ("?client_id=" + client_id if client_id else ""))
    if resolved.status_code != 200:
        raise RuntimeError(f"поток не разрешился ({resolved.status_code})")
    try:
        manifest_url = (resolved.json() or {}).get("url")
    except Exception as exc:  # noqa: BLE001
        raise RuntimeError("ответ SoundCloud не является JSON") from exc
    if not manifest_url:
        raise RuntimeError("в ответе нет ссылки на манифест")

    manifest = _sc_fetch(ydl, manifest_url)
    if manifest.status_code != 200:
        raise RuntimeError(f"манифест недоступен ({manifest.status_code})")

    # The segments are relative to the manifest, so the base has to be kept.
    base = manifest_url.rsplit("/", 1)[0]

    def absolute(uri: str) -> str:
        return uri if uri.startswith("http") else base + "/" + uri.lstrip("/")

    init_uri = re.search(r'#EXT-X-MAP:URI="([^"]+)"', manifest.text)
    if not init_uri:
        raise RuntimeError("в манифесте нет init-сегмента")

    segments = [
        absolute(line.strip())
        for line in manifest.text.splitlines()
        if line.strip() and not line.startswith("#")
    ]
    if not segments:
        raise RuntimeError("манифест пуст")

    init_url = absolute(init_uri.group(1))
    init_resp = _sc_fetch(ydl, init_url, tries=6)
    if init_resp.status_code != 200:
        raise RuntimeError(f"init-сегмент недоступен ({init_resp.status_code})")
    init_bytes = init_resp.content

    def cancelled() -> bool:
        return cancel is not None and cancel.is_set()

    def pull(seg_url: str) -> bytes:
        if cancelled():
            raise RuntimeError("загрузка отменена")
        piece = _sc_fetch(ydl, seg_url, tries=6)
        if piece.status_code != 200:
            raise RuntimeError(f"сегмент недоступен ({piece.status_code})")
        return piece.content

    def collect(future: "concurrent.futures.Future[bytes]") -> bytes:
        while True:
            if cancelled():
                future.cancel()
                raise RuntimeError("загрузка отменена")
            try:
                return future.result(timeout=0.3)
            except concurrent.futures.TimeoutError:
                continue

    total = len(segments)
    first = min(PREFETCH_SEGMENTS, total)
    # A pre-sized file: pieces are written strictly in index order, so the
    # file is a valid prefix of the track at every moment (no gaps).
    written = 0
    with open(str(target), "wb") as fh:
        fh.write(init_bytes)
        fh.flush()
        written = len(init_bytes)
        with concurrent.futures.ThreadPoolExecutor(max_workers=SEGMENT_WORKERS,
                                                   thread_name_prefix="aurora-sc") as pool:
            pending = {i: pool.submit(pull, segments[i]) for i in range(first)}
            for index in range(first):
                piece = collect(pending.pop(index))
                fh.write(piece)
                fh.flush()
                written += len(piece)
            # init + the first segments are on disk: the stream may start now.
            if on_first_bytes is not None:
                try:
                    on_first_bytes()
                except Exception:  # noqa: BLE001 - a callback must never break the download
                    LOG.warning("on_first_bytes callback failed", exc_info=True)
            upcoming = first
            for index in range(first, total):
                # Keep the window full without letting the pool grow unbounded.
                while upcoming < total and upcoming - index < SEGMENT_WINDOW:
                    pending[upcoming] = pool.submit(pull, segments[upcoming])
                    upcoming += 1
                piece = collect(pending.pop(index))
                fh.write(piece)
                fh.flush()
                written += len(piece)
            # Every future must finish: collect() already raised on failures.
            for future in pending.values():
                future.result()

    if written < 1024:
        raise RuntimeError("файл получился пустым")
    return True


def download_audio(track: Dict[str, Any], target: str, timeout: float = 180.0,
                   on_first_bytes: Optional[Callable[[], None]] = None) -> bool:
    """Download a track's audio to `target` as m4a.

    SoundCloud takes a dedicated path (see `_download_soundcloud`): yt-dlp
    resolves it but cannot pull the media through this network. Everything else,
    including YouTube, still goes through yt-dlp, which handles HLS manifests.
    """
    if track.get("source") == "soundcloud":
        return _download_soundcloud(track, target, on_first_bytes=on_first_bytes)

    if not yt_dlp:
        raise RuntimeError("yt-dlp не установлен")

    url = track.get("url") or ""
    if track.get("source") == "youtube" and track.get("id"):
        url = url or f"https://www.youtube.com/watch?v={track['id']}"
    if not url:
        raise RuntimeError("нет ссылки на источник")

    opts = _with_proxy({
        "quiet": True,
        "no_warnings": True,
        "noprogress": True,
        "noplaylist": True,
        "socket_timeout": 25,
        # YouTube no longer always offers an m4a audio track: often only Opus in
        # webm is available. The old "bestaudio[ext=m4a]" filter then matched
        # nothing and the download failed outright. Taking whichever audio is
        # best and letting ffmpeg transcode it to m4a covers both cases.
        "format": "bestaudio/best",
        # The output template needs the extension: without it yt-dlp wrote a file
        # under another name and the caller saw "file not found".
        "outtmpl": target,
        "overwrites": True,
        "retries": 3,
        "fragment_retries": 3,
        # SoundCloud HLS is a long list of short fragments; pulling them in
        # parallel turns a 2-minute download into a few seconds.
        "concurrent_fragment_downloads": 16,
        "extractor_args": {"youtube": {"player_client": ["android", "web"]}},
    })
    # The same browser fingerprint the search path uses. Without it the download
    # is reset during the TLS handshake - which is exactly the failure this was
    # meant to fix, but the option had only been applied to search and resolve,
    # so every SoundCloud track failed at the download step.
    if IMPERSONATE is not None:
        opts["impersonate"] = IMPERSONATE
    # A stream copy is only possible when the source already is AAC. Opus and
    # others have to be re-encoded, which is why the codec is not forced here.
    opts["postprocessors"] = [{
        "key": "FFmpegExtractAudio",
        "preferredcodec": "m4a",
        "preferredquality": "0",
    }]
    with yt_dlp.YoutubeDL(opts) as ydl:
        ydl.download([url])

    # The postprocessor writes <stem>.m4a next to the download; the caller asks
    # for one exact path, so move whichever file appeared into place.
    wanted = Path(target)
    if not wanted.exists():
        for candidate in sorted(wanted.parent.glob(f"{wanted.stem}*")):
            if candidate.is_file() and candidate.suffix in (".m4a", ".m4b", ".mp4", ".webm", ".opus"):
                candidate.replace(wanted)
                break
    return wanted.exists() and wanted.stat().st_size > 1024


def playlist_tracks(url: str, limit: int = 100) -> List[Dict[str, Any]]:
    """Read a public SoundCloud set / YouTube playlist."""
    if not yt_dlp:
        raise RuntimeError("yt-dlp не установлен")
    opts = _with_proxy(dict(SEARCH_OPTS))
    opts["extract_flat"] = "in_playlist"
    opts["noplaylist"] = False
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(url, download=False)
    source = "soundcloud" if "soundcloud" in url else "youtube"
    entries = (info or {}).get("entries") or []
    return [_entry_to_track(e, source) for e in entries[:limit] if e]