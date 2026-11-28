"""Встроенный обход замедления SoundCloud (DPI).

SoundCloud в РФ режется по TLS/QUIC на уровне провайдера. Лечится это тем
же способом, что и YouTube: локальным desync-фильтром (zapret / winws),
который ломает сигнатуры в первых пакетах соединения, не трогая сам трафик.

Модуль поднимает winws.exe только для доменов SoundCloud, требует прав
администратора (WinDivert — драйвер уровня ядра) и умеет всё погасить.
"""

from __future__ import annotations

import ctypes
import logging
import os
import socket
import subprocess
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

LOG = logging.getLogger("aurora.zapret")

ROOT = Path(os.environ.get("AURORA_ROOT") or Path(__file__).resolve().parent.parent)
VENDOR = ROOT / "vendor" / "zapret" / "zapret-discord-youtube-1.10.4"
WINWS = VENDOR / "bin" / "winws.exe"
LISTS = VENDOR / "lists"

# Домены, которые нужны плееру, поиску и обложкам SoundCloud.
SOUNDCLOUD_HOSTS: List[str] = [
    "soundcloud.com",
    "www.soundcloud.com",
    "m.soundcloud.com",
    "api.soundcloud.com",
    "api-v2.soundcloud.com",
    "api-widget.soundcloud.com",
    "sndcdn.com",
    "i1.sndcdn.com",
    "i2.sndcdn.com",
    "i3.sndcdn.com",
    "i4.sndcdn.com",
    "cf-media.sndcdn.com",
    "cf-hls-media.sndcdn.com",
    "cf-hls-opus-media.sndcdn.com",
    "media-streaming.soundcloud.cloud",
    "playback.media-streaming.soundcloud.cloud",
    "secure.soundcloud.com",
    "soundcloud.cloud",
    "scdn.co",
    "snd.sc",
    "soundcloud.app.goo.gl",
]

# Те же домены, но в формате hostlist zapret (по подстроке, без регэкспов).
def _hostlist_path() -> Path:
    LISTS.mkdir(parents=True, exist_ok=True)
    path = LISTS / "list-soundcloud.txt"
    payload = "\n".join(SOUNDCLOUD_HOSTS) + "\n"
    if not path.exists() or path.read_text("utf-8", errors="ignore") != payload:
        path.write_text(payload, "utf-8")
    return path


def _exclude_path() -> Path:
    LISTS.mkdir(parents=True, exist_ok=True)
    path = LISTS / "list-soundcloud-exclude.txt"
    if not path.exists():
        path.write_text("", "utf-8")
    return path


class Zapret:
    """Управление процессом winws и его статусом."""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._proc: Optional[subprocess.Popen] = None
        self._started_at = 0.0
        self._last_error = ""
        self._hostlist = _hostlist_path()
        self._exclude = _exclude_path()
        self._profile = "soundcloud"

    # ------------------------------------------------------------- status
    def installed(self) -> bool:
        return WINWS.exists()

    def running(self) -> bool:
        """winws жив? Проверяем по PID и по имени процесса."""
        with self._lock:
            if self._proc is not None and self._proc.poll() is None:
                return True
        try:
            # tasklist prints in the console code page (cp866 on RU Windows),
            # so read raw bytes and decode leniently instead of asking
            # subprocess for text.
            raw = subprocess.run(
                ["tasklist", "/FI", "IMAGENAME eq winws.exe", "/NH"],
                capture_output=True,
                timeout=8,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            ).stdout
            out = raw.decode("utf-8", "replace") + raw.decode("cp866", "replace")
            return "winws.exe" in out.lower()
        except Exception:  # noqa: BLE001
            return False

    def status(self) -> Dict[str, Any]:
        return {
            "installed": self.installed(),
            "running": self.running(),
            "error": self._last_error,
            "profile": self._profile,
            "uptime": round(time.time() - self._started_at) if self._started_at else 0,
            "admin": is_admin(),
        }

    # -------------------------------------------------------------- start
    def _arguments(self) -> List[str]:
        bin_dir = VENDOR / "bin"
        q = str(bin_dir)
        lists = str(self._hostlist)
        excl = str(self._exclude)
        return [
            "--wf-tcp=443,2053,2083,2087,2096,8443,80",
            "--wf-udp=443,50000-50100",
            # QUIC к SoundCloud — глушим фейками, иначе Chromium уйдёт в QUIC мимо фильтра
            "--filter-udp=443",
            f"--hostlist={lists}",
            f"--hostlist-exclude={excl}",
            "--dpi-desync=fake",
            "--dpi-desync-repeats=6",
            f"--dpi-desync-fake-quic={q}\\quic_initial_www_google_com.bin",
            "--new",
            # Основной TLS-фильтр: режем ClientHello на части с перекрытием
            "--filter-tcp=443",
            f"--hostlist={lists}",
            f"--hostlist-exclude={excl}",
            "--dpi-desync=multisplit",
            "--dpi-desync-split-pos=1",
            "--dpi-desync-split-seqovl=681",
            f"--dpi-desync-split-seqovl-pattern={q}\\tls_clienthello_www_google_com.bin",
            "--new",
            # HLS-сегменты отдаются по HTTP/80 — им тоже нужен split
            "--filter-tcp=80",
            f"--hostlist={lists}",
            f"--hostlist-exclude={excl}",
            "--dpi-desync=multisplit",
            "--dpi-desync-split-pos=1",
            "--dpi-desync-split-seqovl=568",
            "--dpi-desync-split-seqovl-pattern=" + f"{q}\\tls_clienthello_4pda_to.bin",
        ]

    def start(self, profile: str = "soundcloud") -> Dict[str, Any]:
        with self._lock:
            if not self.installed():
                self._last_error = "zapret не найден в vendor/"
                return {"ok": False, "error": self._last_error}
            if self.running():
                return {"ok": True, "already": True}
            if not is_admin():
                ok, err = self._start_elevated(profile)
                if not ok:
                    self._last_error = err
                    return {"ok": False, "error": err, "needs_admin": True}
                self._started_at = time.time()
                self._profile = profile
                time.sleep(1.2)
                if self.running():
                    self._last_error = ""
                    return {"ok": True, "elevated": True}
                self._last_error = "winws не запустился после повышения прав"
                return {"ok": False, "error": self._last_error}

            args = [str(WINWS)] + self._arguments()
            try:
                self._proc = subprocess.Popen(
                    args,
                    cwd=str(VENDOR / "bin"),
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                )
            except OSError as exc:
                self._last_error = str(exc)
                return {"ok": False, "error": self._last_error}
            self._started_at = time.time()
            self._profile = profile
            time.sleep(1.2)
            if self.running():
                self._last_error = ""
                return {"ok": True}
            self._last_error = "winws завершился сразу после старта"
            return {"ok": False, "error": self._last_error}

    def _start_elevated(self, profile: str) -> tuple[bool, str]:
        """Запуск через UAC: ShellExecute с глаголом runas."""
        try:
            params = " ".join(f'"{a}"' if " " in a else a for a in self._arguments())
            shell32 = ctypes.windll.shell32
            result = shell32.ShellExecuteW(
                None, "runas", str(WINWS), params, str(VENDOR / "bin"), 0
            )
            # >32 означает успех запуска
            if int(result) > 32:
                return True, ""
            return False, f"UAC отказ (код {int(result)})"
        except Exception as exc:  # noqa: BLE001
            return False, f"{type(exc).__name__}: {exc}"

    # --------------------------------------------------------------- stop
    def stop(self) -> Dict[str, Any]:
        with self._lock:
            stopped = False
            if self._proc is not None and self._proc.poll() is None:
                try:
                    self._proc.terminate()
                    self._proc.wait(timeout=6)
                    stopped = True
                except Exception:  # noqa: BLE001
                    pass
            try:
                subprocess.run(
                    ["taskkill", "/IM", "winws.exe", "/F"],
                    capture_output=True,
                    timeout=10,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                )
                stopped = True
            except Exception:  # noqa: BLE001
                pass
            self._proc = None
            self._started_at = 0.0
            return {"ok": True, "stopped": stopped, "running": self.running()}

    # ---------------------------------------------------------- diagnostics
    def probe(self, hosts: Optional[List[str]] = None) -> Dict[str, Any]:
        """Быстрая проверка: отвечает ли SoundCloud по TLS."""
        hosts = hosts or ["soundcloud.com", "api-v2.soundcloud.com"]
        results = {}
        for host in hosts:
            results[host] = _tls_ok(host)
        return {"ok": all(results.values()), "hosts": results, "running": self.running()}


def _tls_ok(host: str, timeout: float = 5.0) -> bool:
    import ssl

    try:
        ctx = ssl.create_default_context()
        with socket.create_connection((host, 443), timeout=timeout) as raw:
            with ctx.wrap_socket(raw, server_hostname=host) as tls:
                return tls.version() is not None
    except Exception:  # noqa: BLE001
        return False


def is_admin() -> bool:
    try:
        return bool(ctypes.windll.shell32.IsUserAnAdmin())
    except Exception:  # noqa: BLE001
        return False


zapret = Zapret()