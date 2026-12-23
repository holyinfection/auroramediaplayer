"""Local storage for Aurora: settings, playlists, credentials.

Credentials are sealed with Windows DPAPI (CryptProtectData), so the file is
only readable by the same Windows user on the same machine. Nothing is ever
uploaded anywhere: the app talks to Yandex / SoundCloud / YouTube / LRCLib
directly from this computer.
"""

from __future__ import annotations

import base64
import ctypes
import json
import math
import os
import secrets
import threading
import time
from ctypes import wintypes
from pathlib import Path
from typing import Any, Dict, List, Optional

APP_NAME = "Aurora"


def data_dir() -> Path:
    base = os.environ.get("APPDATA") or str(Path.home() / "AppData" / "Roaming")
    path = Path(base) / APP_NAME
    path.mkdir(parents=True, exist_ok=True)
    return path


def normalise_like(track: Dict[str, Any]) -> Dict[str, Any]:
    """Copy a liked track; only a literal True keeps the Yandex-import mark.

    Records written before the flag existed simply have no key and therefore
    read as ordinary likes. Anything else (false, a string, a missing key) is
    stored without the key, which is how a manual like clears the mark.
    """
    entry = dict(track)
    if entry.get("imported_from_yandex") is True:
        entry["imported_from_yandex"] = True
    else:
        entry.pop("imported_from_yandex", None)
    return entry


def cache_dir() -> Path:
    path = data_dir() / "cache"
    path.mkdir(parents=True, exist_ok=True)
    return path


def cover_dir() -> Path:
    path = data_dir() / "covers"
    path.mkdir(parents=True, exist_ok=True)
    return path


# --------------------------------------------------------------------------
# Listening history (SPEC_05 §4)
# --------------------------------------------------------------------------
# %APPDATA%\Aurora\history.json holds the last 5000 plays. It is a plain
# {"list": [...]} object so a human can open it, and each record is written by
# the /api/history/add route; the shape lives in SPEC_05 §7.
HISTORY_LIMIT = 5000


def history_path() -> Path:
    return data_dir() / "history.json"


def history_load() -> List[Dict[str, Any]]:
    """Read both legacy arrays and current history files.

    A read failure must not look like a brand new history: the next append
    would otherwise replace an unreadable file and erase previous years.
    """
    try:
        data = json.loads(history_path().read_text("utf-8"))
    except FileNotFoundError:
        return []
    items = data.get("list") if isinstance(data, dict) else data
    if not isinstance(items, list):
        raise ValueError("Invalid history format")
    return [item for item in items if isinstance(item, dict)]


def history_save(items: List[Dict[str, Any]]) -> None:
    path = history_path()
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps({"list": items[-HISTORY_LIMIT:]}, ensure_ascii=False), "utf-8")
    tmp.replace(path)


# --------------------------------------------------------------------------
# DPAPI helpers
# --------------------------------------------------------------------------
class _DataBlob(ctypes.Structure):
    _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_char))]


def _blob(payload: bytes) -> _DataBlob:
    buffer = ctypes.create_string_buffer(payload, len(payload))
    return _DataBlob(len(payload), ctypes.cast(buffer, ctypes.POINTER(ctypes.c_char)))


def dpapi_encrypt(payload: bytes) -> bytes:
    """Return DPAPI ciphertext, or the plaintext with a marker if unavailable."""
    try:
        crypt32 = ctypes.windll.crypt32
        kernel32 = ctypes.windll.kernel32
        blob_in = _blob(payload)
        blob_out = _DataBlob()
        ok = crypt32.CryptProtectData(
            ctypes.byref(blob_in), "Aurora", None, None, None, 0, ctypes.byref(blob_out)
        )
        if not ok:
            raise OSError("CryptProtectData failed")
        try:
            data = ctypes.string_at(blob_out.pbData, blob_out.cbData)
        finally:
            kernel32.LocalFree(blob_out.pbData)
        return b"dpapi:" + data
    except Exception:  # noqa: BLE001 - fall back rather than break the app
        return b"plain:" + payload


def dpapi_decrypt(payload: bytes) -> bytes:
    if payload.startswith(b"dpapi:"):
        crypt32 = ctypes.windll.crypt32
        kernel32 = ctypes.windll.kernel32
        body = payload[len(b"dpapi:") :]
        blob_in = _blob(body)
        blob_out = _DataBlob()
        ok = crypt32.CryptUnprotectData(
            ctypes.byref(blob_in), None, None, None, None, 0, ctypes.byref(blob_out)
        )
        if not ok:
            raise OSError("CryptUnprotectData failed")
        try:
            return ctypes.string_at(blob_out.pbData, blob_out.cbData)
        finally:
            kernel32.LocalFree(blob_out.pbData)
    if payload.startswith(b"plain:"):
        return payload[len(b"plain:") :]
    return payload


# --------------------------------------------------------------------------
# Store
# --------------------------------------------------------------------------
DEFAULT_SETTINGS: Dict[str, Any] = {
    "skin": "standard",          # standard | glass
    "theme": "dark",             # dark | light | gradient | image | gif
    "wallpaper": "",             # absolute path or data url for image/gif themes
    "wallpaperDim": 0.45,
    "accent": "#e0a45e",
    "gradient": ["#1b1a18", "#3a2f24", "#0f1012"],
    "eqEnabled": False,
    "eqGains": [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    "eqPreset": "flat",
    "volume": 0.8,
    "crossfade": 0,
    "zapretEnabled": False,
    "zapretAuto": True,
    "lyricsAuto": True,
    "scUser": "",
    "ytEnabled": True,
    # Visualizer. Saved here or the choice is lost on every restart, because
    # save_settings silently drops keys it does not know.
    "vizEnabled": True,
    "vizColor": "accent",        # accent | warm | cool | mono | custom
    "vizCustom": "#e0a45e",
    "vizIntensity": 1,           # 0..2, reaction to the music
    "vizOpacity": 1,             # 0..1
    "vizFill": True,             # wave filled back to the edge, or line only
    "vizType": "edges",          # mini (player) | edges | center | ribbon
    "vizLook": "bars",           # bars | wave | layered
    "vizLayout": "single",       # center only: single | multi
    "vizSides": ["left", "right"],
    "vizEdgeWidth": 10,          # percent of the short side
    "vizCenterSize": 42,         # percent of the short side
    # The player type has two independent places: the mini-player strip and the
    # full-player artwork.
    "vizPlayerMini": True,
    "vizPlayerCover": False,
    # Discord rich presence.
    "discordEnabled": True,
    # SPEC_04: taste onboarding. 0 means the wizard has never been finished on
    # this machine; it is raised only when the backend saved the chosen seeds,
    # so localStorage alone can never mark onboarding as done.
    "onboardingVersion": 0,
}


class Store:
    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._settings_path = data_dir() / "settings.json"
        self._playlists_path = data_dir() / "playlists.json"
        self._creds_path = data_dir() / "creds.bin"
        self._likes_path = data_dir() / "likes.json"
        self.settings: Dict[str, Any] = dict(DEFAULT_SETTINGS)
        self._load()

    # ------------------------------------------------------------- settings
    def _load(self) -> None:
        with self._lock:
            if self._settings_path.exists():
                try:
                    raw = json.loads(self._settings_path.read_text("utf-8"))
                    for key, value in raw.items():
                        if key in DEFAULT_SETTINGS or key == "library":
                            self.settings[key] = value
                except Exception:  # noqa: BLE001
                    pass

    def save_settings(self, patch: Dict[str, Any]) -> Dict[str, Any]:
        with self._lock:
            for key, value in patch.items():
                if key in DEFAULT_SETTINGS:
                    self.settings[key] = value
            tmp = self._settings_path.with_suffix(".tmp")
            tmp.write_text(json.dumps(self.settings, ensure_ascii=False, indent=2), "utf-8")
            tmp.replace(self._settings_path)
            return dict(self.settings)

    # ---------------------------------------------------------------- creds
    def read_creds(self) -> Dict[str, Any]:
        with self._lock:
            if not self._creds_path.exists():
                return {}
            try:
                payload = dpapi_decrypt(self._creds_path.read_bytes())
                return json.loads(payload.decode("utf-8"))
            except Exception:  # noqa: BLE001
                return {}

    def write_creds(self, creds: Dict[str, Any]) -> None:
        with self._lock:
            payload = json.dumps(creds, ensure_ascii=False).encode("utf-8")
            self._creds_path.write_bytes(dpapi_encrypt(payload))
            _restrict(self._creds_path)

    # ------------------------------------------------------------ playlists
    def read_playlists(self) -> Dict[str, Any]:
        with self._lock:
            if not self._playlists_path.exists():
                return {"playlists": []}
            try:
                return json.loads(self._playlists_path.read_text("utf-8"))
            except Exception:  # noqa: BLE001
                return {"playlists": []}

    def write_playlists(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        with self._lock:
            tmp = self._playlists_path.with_suffix(".tmp")
            tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), "utf-8")
            tmp.replace(self._playlists_path)
            return payload

    # ---------------------------------------------------------------- likes
    # Tracks liked inside Aurora live here, on this machine only, so they
    # survive a restart even when they are not in the Yandex account.
    #
    # SPEC_05 extra: a track that arrived from the Yandex account carries
    # `imported_from_yandex: True`, so the sources panel can drop exactly those
    # again. Old records have no flag at all and count as manual likes, which
    # keeps the reader and every existing client unchanged.
    def read_likes(self) -> List[Dict[str, Any]]:
        with self._lock:
            if not self._likes_path.exists():
                return []
            try:
                payload = json.loads(self._likes_path.read_text("utf-8"))
                tracks = payload.get("tracks")
                if not isinstance(tracks, list):
                    return []
                return [normalise_like(t) for t in tracks if isinstance(t, dict)]
            except Exception:  # noqa: BLE001
                return []

    def write_likes(self, tracks: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        with self._lock:
            tracks = [normalise_like(t) for t in tracks if isinstance(t, dict)]
            tmp = self._likes_path.with_suffix(".tmp")
            tmp.write_text(
                json.dumps({"tracks": tracks}, ensure_ascii=False, indent=2), "utf-8"
            )
            tmp.replace(self._likes_path)
            return tracks

    def clear_imported_likes(self) -> Dict[str, Any]:
        """Drop only the tracks that came from the Yandex account."""
        with self._lock:
            tracks = self.read_likes()
            kept = [t for t in tracks if not t.get("imported_from_yandex")]
            removed = len(tracks) - len(kept)
            if removed:
                self.write_likes(kept)
            return {"ok": True, "removed": removed, "left": len(kept)}

    # ------------------------------------------------------------- onboarding
    # SPEC_04 §5.4: the artists the listener picked at first launch live in
    # their own file next to settings.json. The format is a list of
    # {"id": "..."} objects (ids or names as the search endpoint returned
    # them) plus a timestamp; unknown keys are kept when the file is rewritten.
    def read_taste_seeds(self) -> Dict[str, Any]:
        with self._lock:
            path = data_dir() / "taste_seeds.json"
            if not path.exists():
                return {"artists": [], "timestamp": 0}
            try:
                payload = json.loads(path.read_text("utf-8"))
            except Exception:  # noqa: BLE001
                return {"artists": [], "timestamp": 0}
            if not isinstance(payload, dict):
                return {"artists": [], "timestamp": 0}
            artists = payload.get("artists")
            if not isinstance(artists, list):
                artists = []
            cleaned: List[Dict[str, Any]] = []
            for item in artists:
                if isinstance(item, dict) and item.get("id"):
                    entry = dict(item)
                    entry["id"] = str(entry["id"])
                    cleaned.append(entry)
                elif isinstance(item, (str, int)) and str(item).strip():
                    cleaned.append({"id": str(item).strip()})
            payload["artists"] = cleaned
            payload.setdefault("timestamp", 0)
            return payload

    def write_taste_seeds(self, seeds: Dict[str, Any]) -> Dict[str, Any]:
        """Persist the chosen seeds; returns the stored payload."""
        artists = seeds.get("artists") if isinstance(seeds, dict) else None
        cleaned: List[Dict[str, Any]] = []
        for item in artists or []:
            if isinstance(item, dict) and item.get("id"):
                entry = dict(item)
                entry["id"] = str(entry["id"])
                if entry.get("name"):
                    entry["name"] = str(entry["name"])
                cleaned.append(entry)
            elif isinstance(item, (str, int)) and str(item).strip():
                cleaned.append({"id": str(item).strip()})
        payload = dict(seeds) if isinstance(seeds, dict) else {}
        payload["artists"] = cleaned
        try:
            payload["timestamp"] = int(seeds.get("timestamp") or time.time())
        except (TypeError, ValueError):
            payload["timestamp"] = int(time.time())
        payload.setdefault("genres", [])
        with self._lock:
            path = data_dir() / "taste_seeds.json"
            tmp = path.with_suffix(".tmp")
            tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), "utf-8")
            tmp.replace(path)
        return payload

    # --------------------------------------------------------------- dislikes
    # A dislike lives for 21 days: full weight (the track is never offered) for
    # the first 7, then a weakening penalty until it expires. `daysLeft` is
    # recomputed on every read from the stored UNIX timestamp.
    DISLIKE_DAYS = 21
    DISLIKE_FULL_DAYS = 7

    @classmethod
    def dislike_days_left(cls, item: Dict[str, Any], now: Optional[float] = None) -> int:
        now = now if now is not None else time.time()
        try:
            stamp = float(item.get("timestamp") or 0)
        except (TypeError, ValueError):
            stamp = 0.0
        age_days = max(0.0, (now - stamp) / 86400.0)
        return max(0, int(math.ceil(cls.DISLIKE_DAYS - age_days)))

    def read_dislikes(self) -> List[Dict[str, Any]]:
        """Active dislikes, newest first; expired entries are dropped."""
        with self._lock:
            path = data_dir() / "dislikes.json"
            if not path.exists():
                return []
            try:
                raw = json.loads(path.read_text("utf-8"))
            except Exception:  # noqa: BLE001
                return []
            items = raw.get("list") if isinstance(raw, dict) else raw
            if not isinstance(items, list):
                return []
            now = time.time()
            out: List[Dict[str, Any]] = []
            for item in items:
                if not isinstance(item, dict) or not item.get("track_id"):
                    continue
                try:
                    stamp = float(item.get("timestamp") or 0)
                except (TypeError, ValueError):
                    stamp = 0.0
                age_days = (now - stamp) / 86400.0
                if age_days >= self.DISLIKE_DAYS:
                    continue
                entry = dict(item)
                entry["track_id"] = str(entry["track_id"])
                entry["artist_id"] = str(entry.get("artist_id") or "")
                entry["timestamp"] = int(stamp) if float(stamp).is_integer() else stamp
                entry["daysLeft"] = self.dislike_days_left(entry, now)
                # 1.0 while the ban is absolute, then linearly down to 0.25.
                expired_full = max(0.0, age_days - self.DISLIKE_FULL_DAYS)
                entry["weight"] = 0.0 if age_days < self.DISLIKE_FULL_DAYS else max(
                    0.25, 1.0 - expired_full / (self.DISLIKE_DAYS - self.DISLIKE_FULL_DAYS) * 0.75
                )
                out.append(entry)
            return out

    def add_dislike(self, track_id: str, artist_id: str = "") -> Dict[str, Any]:
        """Record one dislike; the same track is not added twice."""
        track_id = str(track_id or "").strip()
        if not track_id:
            raise ValueError("track_id required")
        with self._lock:
            items = self.read_dislikes()
            if not any(str(x.get("track_id")) == track_id for x in items):
                items.append(
                    {
                        "track_id": track_id,
                        "artist_id": str(artist_id or ""),
                        "timestamp": time.time(),
                    }
                )
            return self._write_dislikes(items)

    def remove_dislike(self, track_id: str) -> Dict[str, Any]:
        with self._lock:
            items = [item for item in self.read_dislikes() if item["track_id"] != track_id]
            return self._write_dislikes(items)

    def _write_dislikes(self, items: List[Dict[str, Any]]) -> Dict[str, Any]:
        # Persist only the marks. Their age and weight change over time.
        items = [
            {k: v for k, v in item.items() if k not in ("daysLeft", "weight")}
            for item in items
        ]
        path = data_dir() / "dislikes.json"
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps({"list": items}, ensure_ascii=False, indent=2), "utf-8")
        tmp.replace(path)
        return {"ok": True}

    def clear_dislikes(self) -> Dict[str, Any]:
        with self._lock:
            path = data_dir() / "dislikes.json"
            try:
                if path.exists():
                    path.unlink()
            except Exception:  # noqa: BLE001
                pass
            return {"ok": True}

    @staticmethod
    def new_id() -> str:
        return secrets.token_hex(8)


def _restrict(path: Path) -> None:
    """Best-effort: remove inherited ACEs so only the current user reads it."""
    try:
        import subprocess

        subprocess.run(
            ["icacls", str(path), "/inheritance:r", "/grant:r", f"{os.environ.get('USERNAME')}:F"],
            check=False,
            capture_output=True,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except Exception:  # noqa: BLE001
        pass


store = Store()
