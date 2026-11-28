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

import os
import shutil
import subprocess
import threading
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Dict, Iterator, Optional

import os

import requests

from store import cache_dir, data_dir

try:
    from bypass import bypass
except ImportError:  # pragma: no cover
    bypass = None  # type: ignore


def _find_ffmpeg() -> str:
    """Locate ffmpeg: the bundled copy first, then PATH, then a local install."""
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
    return r"C:\Users\ataraxia\AppData\Local\ffmpeg\bin\ffmpeg.exe"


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
    file_path: Optional[Path] = None
    error: str = ""


class MediaCache:
    """Token -> stream entry, plus the ffmpeg remux queue for HLS sources."""

    def __init__(self) -> None:
        self._entries: Dict[str, Entry] = {}
        self._lock = threading.RLock()
        self._http = requests.Session()
        self._http.headers.update({"User-Agent": UA})

    # ------------------------------------------------------------- tokens
    def put_direct(self, url: str, headers: Optional[Dict[str, str]] = None) -> str:
        token = uuid.uuid4().hex
        entry = Entry(url=url, headers=headers or {"User-Agent": UA})
        entry.ready.set()
        with self._lock:
            self._entries[token] = entry
        return token

    def put_hls(self, url: str, headers: Optional[Dict[str, str]] = None, label: str = "") -> str:
        """Register an HLS source and start remuxing it to a local file."""
        token = uuid.uuid4().hex
        entry = Entry(
            url=url,
            headers=headers or {"User-Agent": UA},
            kind="file",
            label=label,
            file_path=cache_dir() / f"{token}.m4a",
        )
        with self._lock:
            self._entries[token] = entry
        thread = threading.Thread(target=self._remux, args=(entry,), daemon=True)
        thread.start()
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
    def put_download(self, track: Dict[str, Any], headers: Optional[Dict[str, str]] = None) -> str:
        """Register a track whose audio must be downloaded (HLS sources)."""
        token = uuid.uuid4().hex
        entry = Entry(
            url=track.get("url") or "",
            headers=headers or {"User-Agent": UA},
            kind="file",
            label=str(track.get("id") or ""),
            file_path=cache_dir() / f"{token}.m4a",
        )
        entry.track = track  # type: ignore[attr-defined]
        with self._lock:
            self._entries[token] = entry
        thread = threading.Thread(target=self._download, args=(entry,), daemon=True)
        thread.start()
        return token

    # ------------------------------------------------------------- download
    def _download(self, entry: Entry) -> None:
        """Fetch audio with yt-dlp; it reads SoundCloud's HLS manifests fine."""
        assert entry.file_path is not None
        target = entry.file_path
        track = getattr(entry, "track", None) or {"url": entry.url}
        try:
            from sources import download_audio

            download_audio(track, str(target))
            # yt-dlp writes "<stem>.temp.m4a" while working; keep the final one.
            if not target.exists():
                candidates = [
                    p for p in target.parent.glob(f"{target.stem}*")
                    if p.is_file() and not p.name.endswith(".temp.m4a")
                ]
                if candidates:
                    candidates[0].replace(target)
            if not target.exists() or target.stat().st_size < 1024:
                entry.error = "не удалось скачать поток"
                return
            # The downloaded file has its index at the end, so a player cannot
            # tell its duration or seek into it. A quick stream-copy remux
            # moves the header to the front.
            self._faststart(target)
        except Exception as exc:  # noqa: BLE001
            entry.error = f"{type(exc).__name__}: {exc}"[:400]
        finally:
            entry.ready.set()

    @staticmethod
    def _faststart(path: Path) -> None:
        """Rewrite the mp4 so its header sits first (enables seek+duration)."""
        tmp = path.with_suffix(".fs.m4a")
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
                tmp.replace(path)
            elif tmp.exists():
                tmp.unlink()
        except Exception:  # noqa: BLE001
            try:
                if tmp.exists():
                    tmp.unlink()
            except OSError:
                pass

    def _remux(self, entry: Entry) -> None:
        assert entry.file_path is not None
        target = entry.file_path
        headers = "".join(f"{k}: {v}\r\n" for k, v in entry.headers.items())
        # ffmpeg gets our proxy explicitly; it does not touch system settings.
        proxy = bypass.proxy_url() if bypass else ""
        proxy_args = ["-http_proxy", proxy] if proxy else []
        cmd = [
            FFMPEG,
            "-hide_banner",
            "-loglevel", "error",
            *proxy_args,
            "-user_agent", UA,
            "-headers", headers,
            "-i", entry.url,
            "-vn",
            "-c:a", "copy",
            "-movflags", "+faststart",
            "-y",
            str(target),
        ]
        try:
            proc = subprocess.run(
                cmd,
                capture_output=True,
                timeout=300,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            if proc.returncode != 0 or not target.exists() or target.stat().st_size < 1024:
                # Fall back to re-encoding when copy is not possible
                cmd2 = [
                    FFMPEG, "-hide_banner", "-loglevel", "error",
                    *proxy_args,
                    "-user_agent", UA, "-headers", headers,
                    "-i", entry.url, "-vn", "-c:a", "aac", "-b:a", "192k",
                    "-movflags", "+faststart", "-y", str(target),
                ]
                proc2 = subprocess.run(
                    cmd2,
                    capture_output=True,
                    timeout=300,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                )
                if proc2.returncode != 0 or not target.exists():
                    entry.error = proc2.stderr.decode("utf-8", "replace")[-400:] or "ffmpeg failed"
        except Exception as exc:  # noqa: BLE001
            entry.error = f"{type(exc).__name__}: {exc}"[:400]
        finally:
            entry.ready.set()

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

    def cleanup(self, max_age: float = 3600) -> None:
        now = time.time()
        with self._lock:
            stale = [t for t, e in self._entries.items() if now - e.created > max_age]
            for token in stale:
                entry = self._entries.pop(token)
                if entry.file_path and entry.file_path.exists():
                    try:
                        entry.file_path.unlink()
                    except OSError:
                        pass


media = MediaCache()