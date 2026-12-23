"""Media resolution and streaming proxy.

Two jobs:

1. Turn a track (yandex / soundcloud / youtube) into something an <audio>
   element can play.
2. Serve that audio from 127.0.0.1 with CORS and Range support, so the
   renderer can pipe it through Web Audio (that is what makes the
   equalizer possible - a cross-origin element would be silent).

SoundCloud only hands out HLS playlists, which Chromium cannot play in an
<audio> tag, so those get remuxed to a local m4a cache file by ffmpeg first.
Everything else is proxied straight through.
"""

from __future__ import annotations

import concurrent.futures
import hashlib
import logging
import os
import re
import shutil
import subprocess
import threading
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, Iterator, Optional

import requests

from store import cache_dir, data_dir

try:
    from bypass import bypass
except ImportError:  # pragma: no cover
    bypass = None  # type: ignore

LOG = logging.getLogger("aurora.media")
# On Windows Electron's Cache and Aurora's cache can share one directory.
_AUDIO_CACHE = re.compile(r"[a-f0-9]{40}(?:\.dl)?\.m4a")


def _find_ffmpeg() -> str:
    """Locate ffmpeg: the bundled copy first, then PATH, then the installer's
    own download location.

    Every candidate is derived from this file's position or from the
    environment, so the player behaves the same on any machine. A path under
    one particular user's home would silently point at nothing for everybody
    else, which is why no literal home path appears here.
    """
    explicit = os.environ.get("AURORA_FFMPEG")
    if explicit and Path(explicit).exists():
        return explicit
    root = Path(os.environ.get("AURORA_ROOT") or Path(__file__).resolve().parent.parent)
    for candidate in (
        root / "runtime" / "ffmpeg" / "ffmpeg.exe",
        root / "runtime" / "ffmpeg" / "ffmpeg",
        root / ".." / "ffmpeg" / "ffmpeg.exe",
    ):
        if candidate.exists():
            return str(candidate)
    found = shutil.which("ffmpeg")
    if found:
        return found
    # Where the installer put it: next to the app's own data, not in a path
    # that only exists on the author's computer.
    local = Path(os.environ.get("LOCALAPPDATA") or (Path.home() / "AppData" / "Local"))
    for candidate in (
        local / "Aurora" / "ffmpeg" / "ffmpeg.exe",
        local / "ffmpeg" / "bin" / "ffmpeg.exe",
    ):
        if candidate.exists():
            return str(candidate)
    return ""


FFMPEG = _find_ffmpeg()
FFMPEG_DIR = str(Path(FFMPEG).parent)


def _noop(*_args, **_kwargs):
    return None

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)


@dataclass
class Entry:
    url: str
    headers: Dict[str, str]
    kind: str = "direct"          # direct | file
    label: str = ""
    created: float = field(default_factory=time.time)
    ready: threading.Event = field(default_factory=threading.Event)
    written: threading.Event = field(default_factory=threading.Event)  # staging file complete
    first_bytes: threading.Event = field(default_factory=threading.Event)  # init+first segments on disk
    file_path: Optional[Path] = None
    part_path: Optional[Path] = None        # staging file while the download grows
    error: str = ""
    track: Optional[Dict[str, Any]] = None   # what to re-resolve if the CDN link dies
    refs: int = 0                            # active readers (serve_stream)
    lock: threading.Lock = field(default_factory=threading.Lock)
    token: str = ""                          # this entry's public token (for logs)


class MediaCache:
    """Token -> stream entry, plus the ffmpeg remux queue for HLS sources."""

    def __init__(self) -> None:
        self._entries: Dict[str, Entry] = {}
        self._by_key: Dict[str, str] = {}      # file cache key -> the token using it
        self._lock = threading.RLock()
        self._http = requests.Session()
        self._http.headers.update({"User-Agent": UA})
        # Prefetch runs here: one low-priority worker, so it never takes the
        # bandwidth away from the track that is actually playing.
        self._prefetch_pool = concurrent.futures.ThreadPoolExecutor(
            max_workers=1, thread_name_prefix="aurora-prefetch")

    # ------------------------------------------------------------- file keys
    @staticmethod
    def _file_key(track: Dict[str, Any]) -> str:
        """Deterministic cache key of a track: sha1(source:id)."""
        ident = f"{track.get('source') or ''}:{track.get('id') or track.get('url') or ''}"
        return hashlib.sha1(ident.encode("utf-8")).hexdigest()

    def _cached_file(self, track: Dict[str, Any]) -> Path:
        return cache_dir() / f"{self._file_key(track)}.m4a"

    # ------------------------------------------------------------- tokens
    def put_direct(self, url: str, headers: Optional[Dict[str, str]] = None,
                   track: Optional[Dict[str, Any]] = None) -> str:
        token = uuid.uuid4().hex
        entry = Entry(url=url, headers=headers or {"User-Agent": UA}, track=track, token=token)
        entry.ready.set()
        with self._lock:
            self._entries[token] = entry
        return token

    def get(self, token: str) -> Optional[Entry]:
        with self._lock:
            return self._entries.get(token)

    def wait_ready(self, entry: Entry, timeout: float = 45.0) -> bool:
        ok = entry.ready.wait(timeout)
        if entry.error:
            raise RuntimeError(entry.error)
        return ok

    def wait_prebuffered(self, entry: Entry, need: int = 512 * 1024, timeout: float = 90.0) -> bool:
        """Wait until enough of the file exists to start playing.

        Downloading a whole track takes a while; playback only needs the
        beginning, so the player starts as soon as the first chunk is on disk
        and the rest keeps streaming in.
        """
        if entry.file_path is None:
            return False
        deadline = time.time() + timeout
        while time.time() < deadline:
            if entry.error:
                raise RuntimeError(entry.error)
            try:
                if entry.file_path.exists() and entry.file_path.stat().st_size >= need:
                    return True
            except OSError:
                pass
            if entry.ready.is_set():
                # Download finished (or failed) - serve whatever we have.
                return entry.file_path.exists() and entry.file_path.stat().st_size > 0
            time.sleep(0.15)
        return entry.file_path.exists() and entry.file_path.stat().st_size > 0

    # -------------------------------------------------------------- remux
    def put_download(self, track: Dict[str, Any], headers: Optional[Dict[str, str]] = None,
                     low_priority: bool = False) -> str:
        """Register a track whose audio must be downloaded (HLS sources).

        The file name is the track's own key, so a prefetch made for the next
        track and the resolve that later asks for the same track share one
        file (and one download). The token stays random.
        """
        key = self._file_key(track)
        path = self._cached_file(track)
        part = path.with_name(path.stem + ".dl" + path.suffix)
        with self._lock:
            existing = self._by_key.get(key)
            current = self._entries.get(existing) if existing else None
            if current is not None and current.file_path == path:
                if not current.ready.is_set():
                    return existing            # already downloading: join it
                if not current.error:
                    return existing            # already complete: reuse it
            # A download is in flight under a token that cleanup may just have
            # removed from _entries: never start a second writer for one file.
            loading = self._by_key.get("loading:" + key)
            if loading and loading in self._entries and not self._entries[loading].ready.is_set():
                return loading
            # Only the canonical file is ever complete: a download grows in a
            # separate ".dl" staging file and the canonical name appears only
            # after the last byte. A leftover staging file from a killed
            # process is discarded and the download starts over.
            on_disk = path.exists() and path.stat().st_size > 1024
            token = uuid.uuid4().hex
            entry = Entry(
                url=track.get("url") or "",
                headers=headers or {"User-Agent": UA},
                kind="file",
                label=str(track.get("id") or ""),
                file_path=path,
                part_path=part,
                track=track,
                token=token,
            )
            if on_disk:
                # Complete file from an earlier run / a prefetch that finished.
                entry.ready.set()
            self._by_key[key] = token
            self._entries[token] = entry
            if not on_disk:
                # Remember that this token owns the (single) active writer.
                self._by_key["loading:" + key] = token
                if low_priority:
                    self._prefetch_pool.submit(self._download, entry)
                else:
                    threading.Thread(target=self._download, args=(entry,), daemon=True).start()
            return token

    def prefetch(self, track: Dict[str, Any]) -> tuple[str, bool]:
        """Warm the cache for a track. Returns (token, was_already_cached)."""
        path = self._cached_file(track)
        token = self.put_download(track, low_priority=True)
        entry = self.get(token)
        # cached == the full file is already on disk (no network needed now).
        cached = bool(entry is not None and entry.ready.is_set() and not entry.error and path.exists())
        return token, cached

    # ------------------------------------------------------------- download
    def _download(self, entry: Entry) -> None:
        """Fetch audio with yt-dlp; it reads SoundCloud's HLS manifests fine."""
        assert entry.file_path is not None
        target = entry.file_path
        part = entry.part_path or target
        track = getattr(entry, "track", None) or {"url": entry.url}
        try:
            from sources import download_audio

            # Bytes arrive in a ".dl" staging file next to the canonical one.
            # serve_stream reads that staging file while it grows; the canonical
            # name appears only after the last byte and the faststart remux, so
            # a half-written file is never adopted as a cache hit.
            for leftover in (part, target.with_suffix(".fs.m4a")):
                try:
                    if leftover.exists():
                        leftover.unlink()
                except OSError:
                    pass
            download_audio(track, str(part), on_first_bytes=entry.first_bytes.set)
            # yt-dlp writes "<stem>.temp.m4a" while working; keep the final one.
            if not part.exists():
                candidates = [
                    p for p in part.parent.glob(f"{part.stem}.*")
                    if p.is_file() and ".temp." not in p.name
                    and ".fs." not in p.name
                    and p.suffix in (".m4a", ".m4b", ".mp4", ".webm", ".opus")
                ]
                if candidates:
                    candidates.sort(key=lambda p: p.stat().st_mtime)
                    candidates[-1].replace(part)
            entry.written.set()         # no more bytes: partial readers may finish
            if not part.exists() or part.stat().st_size < 1024:
                entry.error = "не удалось скачать поток"
                return
            # The downloaded file has its index at the end, so a player cannot
            # tell its duration or seek into it. A quick stream-copy remux
            # moves the header to the front. It is written to a temporary file
            # and only then renamed to the canonical name.
            if not self._faststart(part, target):
                # No ffmpeg (or the remux failed): keep the audio as it is.
                tmp = target.with_suffix(".fs.m4a")
                shutil.copyfile(part, tmp)
                tmp.replace(target)
            try:
                part.unlink()           # readers reopen the canonical file after swap
            except OSError:
                pass                    # still being read; cleanup removes it later
        except Exception as exc:  # noqa: BLE001
            entry.error = f"{type(exc).__name__}: {exc}"[:400]
        finally:
            entry.written.set()
            entry.ready.set()

    @staticmethod
    def _faststart(path: Path, dest: Optional[Path] = None) -> bool:
        """Stream-copy `path` so the mp4 header sits first (seek + duration).

        Writes `dest` (default: same path). Returns True when `dest` now holds
        the faststart copy. Without ffmpeg the source is left untouched after
        a warning; the caller keeps the file as it is.
        """
        dest = dest or path
        if not FFMPEG:
            # No ffmpeg at all: keep the downloaded file as it is. Playing still
            # works; only the header-at-front optimisation is lost.
            LOG.warning("ffmpeg not found: %s left without faststart", path.name)
            return False
        tmp = dest.with_suffix(".fs.m4a")
        cmd = [
            FFMPEG, "-hide_banner", "-loglevel", "error",
            "-i", str(path), "-c", "copy", "-movflags", "+faststart",
            "-y", str(tmp),
        ]
        try:
            proc = subprocess.run(
                cmd, capture_output=True, timeout=180,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            if proc.returncode == 0 and tmp.exists() and tmp.stat().st_size > 1024:
                tmp.replace(dest)
                return True
            if tmp.exists():
                tmp.unlink()
            LOG.warning("faststart failed for %s (exit %s)", path.name, proc.returncode)
        except Exception:  # noqa: BLE001
            LOG.warning("faststart failed for %s", path.name, exc_info=True)
            try:
                if tmp.exists():
                    tmp.unlink()
            except OSError:
                pass
        return False

    # ------------------------------------------------------------- proxy
    @staticmethod
    def _proxies():
        """Proxies dict for this app's own requests, or None.

        Only our HTTP client uses this; the rest of the system is untouched.
        """
        url = bypass.proxy_url() if bypass else ""
        return {"http": url, "https": url} if url else None

    # ------------------------------------------------------------- stream
    def iter_upstream(self, entry: Entry, start: int, end: int) -> Iterator[bytes]:
        """Proxy a byte range from the upstream URL."""
        headers = dict(entry.headers)
        headers["Range"] = f"bytes={start}-{end if end >= 0 else ''}"
        with self._http.get(
            entry.url, headers=headers, stream=True, timeout=40, proxies=self._proxies()
        ) as resp:
            resp.raise_for_status()
            for chunk in resp.iter_content(64 * 1024):
                if chunk:
                    yield chunk

    def size_of(self, entry: Entry) -> Optional[int]:
        try:
            resp = self._http.head(
                entry.url, headers=entry.headers, timeout=15,
                allow_redirects=True, proxies=self._proxies(),
            )
            length = resp.headers.get("Content-Length")
            return int(length) if length else None
        except Exception:  # noqa: BLE001
            return None

    def cleanup(self, max_age: float = 3600, file_max_age: float = 3600) -> None:
        """Forget old streams and delete their files unless someone is reading.

        Tokens older than max_age are forgotten, and any cache file whose last
        modification is older than file_max_age is deleted when nobody reads it
        (also files that no entry refers to any more after a restart).
        """
        now = time.time()
        with self._lock:
            stale = [t for t, e in self._entries.items() if now - e.created > max_age]
        for token in stale:
            with self._lock:
                entry = self._entries.get(token)
                if entry is None:
                    continue
                with entry.lock:
                    if entry.refs > 0 or not entry.ready.is_set():
                        continue              # being read or still downloading
                    self._entries.pop(token, None)
                    self._by_key = {k: v for k, v in self._by_key.items() if v != token}
            if entry.error:
                # A failed download is not a cache file anyone can reuse.
                self._remove_file(entry)
        # Files nobody holds an open entry for (left from a previous run, or
        # finished prefetches of tracks that were never played).
        live = set()
        with self._lock:
            for e in self._entries.values():
                if e.ready.is_set():
                    if not e.error and e.file_path is not None:
                        live.add(e.file_path.name)
                elif e.part_path is not None:
                    live.add(e.part_path.name)   # download still growing
        try:
            for path in cache_dir().iterdir():
                if not _AUDIO_CACHE.fullmatch(path.name) or path.name in live or not path.is_file():
                    continue
                try:
                    if now - path.stat().st_mtime > file_max_age:
                        path.unlink()
                        LOG.info("removed stale cache file %s", path.name)
                except OSError:
                    pass
        except OSError:
            pass

    @staticmethod
    def _remove_file(entry: Entry) -> None:
        path = entry.file_path
        with entry.lock:
            if entry.refs > 0:
                return                  # a reader is still inside it; try next tick
            for candidate in (path, entry.part_path):
                if not candidate or not candidate.exists():
                    continue
                try:
                    candidate.unlink()
                except OSError:
                    LOG.warning("не удалось удалить %s, повтор на следующем тике", candidate)

    def purge_stale_files(self, max_age: float = 24 * 3600) -> None:
        """Delete cache files left over from earlier runs (older than max_age)."""
        cutoff = time.time() - max_age
        try:
            for path in cache_dir().iterdir():
                try:
                    if _AUDIO_CACHE.fullmatch(path.name) and path.is_file() and path.stat().st_mtime < cutoff:
                        path.unlink()
                        LOG.info("removed stale cache file %s", path.name)
                except OSError:
                    pass
        except OSError:
            pass


media = MediaCache()
