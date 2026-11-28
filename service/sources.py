"""SoundCloud and YouTube Music sources via yt-dlp.

Both platforms are reached through yt-dlp, so the app never needs a
developer key of its own: the user's own session cookies / the public web
page is what the extractor uses. Nothing is stored server-side.
"""

from __future__ import annotations

import logging
import threading
import time
from typing import Any, Dict, List, Optional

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


SEARCH_OPTS = {
    "quiet": True,
    "no_warnings": True,
    "extract_flat": True,
    "skip_download": True,
    "socket_timeout": 20,
    "noprogress": True,
    "noplaylist": True,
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

_cache_lock = threading.RLock()
_resolve_cache: Dict[str, Dict[str, Any]] = {}
CACHE_TTL = 25 * 60


def available() -> bool:
    return yt_dlp is not None


# ---------------------------------------------------------------------------
# search
# ---------------------------------------------------------------------------
def _entry_to_track(entry: Dict[str, Any], source: str) -> Dict[str, Any]:
    if source == "soundcloud":
        page = entry.get("webpage_url") or entry.get("url") or ""
        title = entry.get("title") or "Без названия"
        artist = entry.get("uploader") or entry.get("channel") or "SoundCloud"
        thumb = entry.get("thumbnail") or ""
        duration = entry.get("duration") or 0
        track_id = str(entry.get("id") or page)
        return {
            "source": "soundcloud",
            "id": track_id,
            "title": title,
            "artist": artist,
            "album": "",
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
    thumb = entry.get("thumbnail") or ""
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
    }


def search(query: str, source: str, limit: int = 20) -> List[Dict[str, Any]]:
    """Search SoundCloud or YouTube Music."""
    if not yt_dlp:
        raise RuntimeError("yt-dlp не установлен")
    prefix = "scsearch" if source == "soundcloud" else "ytmusicsearch"
    target = f"{prefix}{limit}:{query}"
    opts = _with_proxy(dict(SEARCH_OPTS))
    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(target, download=False)
    except Exception:
        # ytmusicsearch is not always available; fall back to ytsearch
        if prefix == "ytmusicsearch":
            with yt_dlp.YoutubeDL(opts) as ydl:
                info = ydl.extract_info(f"ytsearch{limit}:{query}", download=False)
        else:
            raise
    entries = (info or {}).get("entries") or []
    out = [_entry_to_track(e, source) for e in entries if e]
    return [t for t in out if t.get("id") or t.get("url")]


# ---------------------------------------------------------------------------
# resolve to a playable stream
# ---------------------------------------------------------------------------
def resolve(track: Dict[str, Any]) -> Dict[str, Any]:
    """Return {url, kind, headers, title} where kind is direct|hls."""
    if not yt_dlp:
        raise RuntimeError("yt-dlp не установлен")

    key = f"{track.get('source')}:{track.get('id')}:{track.get('url')}"
    with _cache_lock:
        hit = _resolve_cache.get(key)
        if hit and time.time() - hit["ts"] < CACHE_TTL:
            return hit["value"]

    url = track.get("url") or ""
    if track.get("source") == "youtube" and track.get("id"):
        url = url or f"https://www.youtube.com/watch?v={track['id']}"
    if not url:
        raise RuntimeError("нет ссылки на источник")

    with yt_dlp.YoutubeDL(_with_proxy(dict(RESOLVE_OPTS))) as ydl:
        info = ydl.extract_info(url, download=False)

    if info.get("entries"):
        info = info["entries"][0]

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


def download_audio(track: Dict[str, Any], target: str, timeout: float = 180.0) -> bool:
    """Download a track's audio to `target` as m4a, letting yt-dlp fetch HLS.

    ffmpeg cannot fetch SoundCloud's HLS reliably here (it stalls on the
    playlist), while yt-dlp already knows how to read those manifests and
    respects our local proxy. So HLS sources are downloaded, not remuxed.
    """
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
        "format": "bestaudio[ext=m4a]/bestaudio/best",
        "outtmpl": target,
        "overwrites": True,
        "retries": 3,
        "fragment_retries": 3,
        # SoundCloud HLS is a long list of short fragments; pulling them in
        # parallel turns a 2-minute download into a few seconds.
        "concurrent_fragment_downloads": 16,
        "extractor_args": {"youtube": {"player_client": ["android", "web"]}},
    })
    # Ask yt-dlp to leave the container alone when it already is m4a.
    opts["postprocessors"] = [{
        "key": "FFmpegExtractAudio",
        "preferredcodec": "m4a",
        "preferredquality": "0",
    }]
    with yt_dlp.YoutubeDL(opts) as ydl:
        ydl.download([url])
    return True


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