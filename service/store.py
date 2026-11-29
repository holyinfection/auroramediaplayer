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
import os
import secrets
import threading
from ctypes import wintypes
from pathlib import Path
from typing import Any, Dict, Optional

APP_NAME = "Aurora"


def data_dir() -> Path:
    base = os.environ.get("APPDATA") or str(Path.home() / "AppData" / "Roaming")
    path = Path(base) / APP_NAME
    path.mkdir(parents=True, exist_ok=True)
    return path


def cache_dir() -> Path:
    path = data_dir() / "cache"
    path.mkdir(parents=True, exist_ok=True)
    return path


def cover_dir() -> Path:
    path = data_dir() / "covers"
    path.mkdir(parents=True, exist_ok=True)
    return path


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
    # Edge visualizer. Saved here or the choice is lost on every restart,
    # because save_settings silently drops keys it does not know.
    "vizEnabled": True,
    "vizColor": "accent",        # accent | warm | cool | mono | custom
    "vizCustom": "#e0a45e",
    "vizIntensity": 1,
    "vizMode": "bars",           # bars | center | fade
    # Discord rich presence.
    "discordEnabled": True,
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
    def read_likes(self) -> List[Dict[str, Any]]:
        with self._lock:
            if not self._likes_path.exists():
                return []
            try:
                payload = json.loads(self._likes_path.read_text("utf-8"))
                tracks = payload.get("tracks")
                return tracks if isinstance(tracks, list) else []
            except Exception:  # noqa: BLE001
                return []

    def write_likes(self, tracks: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        with self._lock:
            tmp = self._likes_path.with_suffix(".tmp")
            tmp.write_text(
                json.dumps({"tracks": tracks}, ensure_ascii=False, indent=2), "utf-8"
            )
            tmp.replace(self._likes_path)
            return tracks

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