"""Встроенный обход замедления SoundCloud — только для этого приложения.

Раньше здесь запускался `winws.exe` (zapret), который работает через драйвер
WinDivert и фильтрует трафик **всей машины**. Это ломало другие программы,
поэтому схема заменена на userspace-туннель:

* приложение поднимает локальный HTTP-прокси на 127.0.0.1;
* через этот прокси ходят ТОЛЬКО наши собственные запросы: yt-dlp, requests
  и ffmpeg, которым прокси передаётся явно;
* для доменов SoundCloud/YouTube первый пакет TLS (ClientHello)
  отправляется разрезанным на несколько TCP-сегментов — именно это и
  обманывает DPI провайдера;
* всё остальное приложение и вся система не затрагиваются: ни драйверов,
  ни прав администратора, ни глобальных фильтров.

Это тот же самый приём (TCP-сегментация ClientHello), но применённый к
одному соединению вместо всего трафика.
"""

from __future__ import annotations

import logging
import socket
import threading
import time
from typing import Any, Dict, List, Optional

LOG = logging.getLogger("aurora.bypass")

# Домены, для которых имеет смысл разрезать рукопожатие.
#
# Список сверен с рабочим zapret-конфигом (list-general-user.txt): у
# SoundCloud трафик идёт не только на soundcloud.com, но и на sndcdn.com
# (обложки и артиворки), а также на несколько cloudfront-раздач, которые
# отдают медиа и превью. Без них в плеере грузился звук, но не грузились
# обложки — ровно то, на что жаловался пользователь.
BYPASS_HOSTS: List[str] = [
    "soundcloud.com",
    "sndcdn.com",
    "soundcloud.cloud",
    "soundcloud.app.goo.gl",
    "scdn.co",
    "scd.rip",
    "snd.sc",
    # Раздачи картинок и медиа SoundCloud.
    "d15wdfb2rw9n2y.cloudfront.net",
    "d1hcxlifzhxzha.cloudfront.net",
    "d1ws1c3tu8ejje.cloudfront.net",
    "d2gff659so2qub.cloudfront.net",
    "d36lkcxq7qra7v.cloudfront.net",
    "dezyktpp25vy8.cloudfront.net",
    "cf-hls-media.sndcdn.com",
    "i1.sndcdn.com",
    "i2.sndcdn.com",
    "i3.sndcdn.com",
    "i4.sndcdn.com",
    "m.sndcdn.com",
    "va.sndcdn.com",
    "wave.sndcdn.com",
    "youtube.com",
    "googlevideo.com",
    "ytimg.com",
    "i.ytimg.com",
    "youtu.be",
    "googleapis.com",
    "gstatic.com",
]

# Пауза между сегментами: слишком маленькая — DPI успевает собрать пакет
# обратно, слишком большая — соединение заметно тормозит.
SPLIT_DELAY = 0.012
# Смещение разреза внутри ClientHello. Ровно 2 байта ломают рукопожатие
# (первый сегмент обрывается на версии TLS), поэтому режем после 5 байт —
# это уже ломает сигнатуру для DPI и остаётся валидным для сервера.
SPLIT_AT = 5
BUFFER = 65536


def _host_matches(host: str) -> bool:
    host = (host or "").lower()
    return any(host == h or host.endswith("." + h) for h in BYPASS_HOSTS)


class _Conn:
    """Одно соединение через туннель."""

    def __init__(self, client: socket.socket, upstream: socket.socket, host: str, split: bool) -> None:
        self.client = client
        self.upstream = upstream
        self.host = host
        self.split = split
        self.closed = False
        self.bytes_out = 0
        self.bytes_in = 0
        self.owner: Optional["Bypass"] = None
        self.client_gone_early = False

    def close(self) -> None:
        if self.closed:
            return
        self.closed = True
        for sock in (self.client, self.upstream):
            try:
                sock.close()
            except OSError:
                pass

    # --------------------------------------------------------- пересылка
    def _pipe(self, src: socket.socket, dst: socket.socket, first_packet: bool) -> tuple:
        """Forward bytes src -> dst until EOF.

        Returns (bytes_moved, saw_eof). No half-close happens here: the tunnel
        keeps the connection open for pipelining (HLS pulls many segments over
        one TLS session).
        """
        moved = 0
        try:
            while not self.closed:
                chunk = src.recv(BUFFER)
                if not chunk:
                    break

                if first_packet and self.split and dst is self.upstream:
                    self._send_split(dst, chunk)
                else:
                    dst.sendall(chunk)
                first_packet = False
                moved += len(chunk)

                if dst is self.upstream:
                    self.bytes_out += len(chunk)
                else:
                    self.bytes_in += len(chunk)
        except OSError:
            pass
        return moved, False

    def _learn(self) -> None:
        """Tell the proxy whether this handshake survived."""
        if not self.owner:
            return
        # A TLS handshake that dies before the server sent any byte means DPI
        # interference, not a bad URL: remember it and fragment next time.
        if self.bytes_in == 0 and self.bytes_out > 0:
            self.owner.note_handshake_failure(self.host)
        elif self.bytes_in > 0:
            self.owner.note_handshake_ok(self.host)

    def _send_split(self, sock: socket.socket, payload: bytes) -> None:
        """Отправить ClientHello двумя TCP-сегментами.

        Записи TLS не важны: разрезаем первые байты потока так, чтобы DPI
        не увидел целую сигнатуру (тип записи + версия + SNI).
        """
        size = len(payload)
        if size <= SPLIT_AT:
            sock.sendall(payload)
            return

        try:
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except OSError:
            pass

        sock.sendall(payload[:SPLIT_AT])
        time.sleep(SPLIT_DELAY)
        sock.sendall(payload[SPLIT_AT:])

    def run(self) -> None:
        """Shuttle both directions until either side really closes.

        select() lets one TLS session carry many HTTP requests (HLS segments),
        which is what the remuxer needs.
        """
        import select

        up_first = True
        while not self.closed:
            try:
                readable, _, errored = select.select([self.client, self.upstream], [], [self.client, self.upstream], 1.0)
            except OSError:
                break
            if errored:
                break
            if not readable:
                continue

            for sock in readable:
                other = self.upstream if sock is self.client else self.client
                try:
                    chunk = sock.recv(BUFFER)
                except OSError:
                    self.close()
                    return
                if not chunk:
                    # Real EOF: the request is done. Close both sides; for
                    # CONNECT that means the TLS session ended.
                    self.close()
                    self._learn()
                    return
                try:
                    if sock is self.client and up_first and self.split:
                        self._send_split(self.upstream, chunk)
                        up_first = False
                    else:
                        other.sendall(chunk)
                except OSError:
                    self.close()
                    return
                if sock is self.client:
                    self.bytes_out += len(chunk)
                    up_first = False
                else:
                    self.bytes_in += len(chunk)
        self.close()
        self._learn()


class Bypass:
    """Локальный прокси, который использует только само приложение.

    Разрез ClientHello включается адаптивно: сначала соединение идёт как
    обычно, и только если сервер оборвал рукопожатие, хост запоминается как
    «резать» и следующие соединения к нему уже фрагментируются. Так обход
    не мешает там, где блокировки нет.
    """

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._server: Optional[socket.socket] = None
        self._thread: Optional[threading.Thread] = None
        self._port = 0
        self._started_at = 0.0
        self._last_error = ""
        self._active = 0
        self._total = 0
        self._splits = 0
        # Хосты, для которых доказанно нужен разрез, и счётчик обрывов.
        self._need_split: Dict[str, bool] = {}
        self._fails: Dict[str, int] = {}

    # ------------------------------------------------------------- статус
    @property
    def port(self) -> int:
        return self._port

    def running(self) -> bool:
        with self._lock:
            return self._server is not None

    def installed(self) -> bool:
        # Внешний компонент больше не нужен.
        return True

    def proxy_url(self) -> str:
        """URL прокси для requests / yt-dlp / ffmpeg, либо пустая строка."""
        with self._lock:
            return f"http://127.0.0.1:{self._port}" if self._server else ""

    def status(self) -> Dict[str, Any]:
        with self._lock:
            return {
                "installed": True,
                "running": self._server is not None,
                "error": self._last_error,
                "profile": "приложение" if self._server else "выключен",
                "uptime": round(time.time() - self._started_at) if self._started_at else 0,
                "admin": False,
                "mode": "локальный прокси",
                "port": self._port,
                "connections": self._total,
                "active": self._active,
                "splits": self._splits,
                "splitHosts": sorted(self._need_split),
            }

    # -------------------------------------------------------------- старт
    def start(self) -> Dict[str, Any]:
        with self._lock:
            if self._server:
                return {"ok": True, "port": self._port}
            try:
                server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
                server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                server.bind(("127.0.0.1", 0))
                server.listen(64)
                self._port = server.getsockname()[1]
                self._server = server
                self._started_at = time.time()
                self._last_error = ""
                self._thread = threading.Thread(target=self._accept_loop, args=(server,), daemon=True)
                self._thread.start()
                LOG.info("обход включён: 127.0.0.1:%d (только для приложения)", self._port)
                return {"ok": True, "port": self._port}
            except OSError as exc:
                self._last_error = f"{type(exc).__name__}: {exc}"
                self._server = None
                return {"ok": False, "error": self._last_error}

    def stop(self) -> Dict[str, Any]:
        with self._lock:
            server = self._server
            self._server = None
            self._port = 0
            self._started_at = 0.0
        if server:
            try:
                server.close()
            except OSError:
                pass
        LOG.info("обход выключен")
        return {"ok": True}

    # -------------------------------------------------------------- приём
    def _accept_loop(self, server: socket.socket) -> None:
        while True:
            try:
                client, _addr = server.accept()
            except OSError:
                break
            if self._server is None:
                try:
                    client.close()
                except OSError:
                    pass
                break
            threading.Thread(target=self._handle, args=(client,), daemon=True).start()

    def _handle(self, client: socket.socket) -> None:
        with self._lock:
            self._total += 1
            self._active += 1
        conn: Optional[_Conn] = None
        try:
            client.settimeout(30)
            request = self._read_head(client)
            if not request:
                return
            first_line, rest = request
            parts = first_line.split()
            if len(parts) < 2:
                return
            method, target = parts[0], parts[1]

            if method.upper() == "CONNECT":
                host, port = self._split_hostport(target, 443)
                conn = self._open(client, host, port, leftover=b"")
                if conn is None:
                    self._reply(client, 502, "Bad Gateway")
                    return
                self._reply(client, 200, "Connection Established")
            else:
                # Обычный HTTP через прокси: абсолютный URL в запросе.
                host, port, path = self._parse_absolute(target)
                conn = self._open(client, host, port)
                if conn is None:
                    self._reply(client, 502, "Bad Gateway")
                    return
                rebuilt = f"{method} {path} HTTP/1.1\r\n" + rest.decode("latin-1")
                if not conn.split:
                    conn.upstream.sendall(rebuilt.encode("latin-1"))
                    conn.bytes_out += len(rebuilt)
                else:
                    conn.upstream.sendall(rebuilt.encode("latin-1"))

            # Остаток тела/заголовков, уже прочитанный вместе с шапкой.
            if rest and method.upper() != "CONNECT":
                pass

            conn.run()
        except Exception as exc:  # noqa: BLE001
            self._last_error = f"{type(exc).__name__}: {exc}"
            LOG.debug("ошибка туннеля: %s", exc)
        finally:
            if conn:
                conn.close()
            else:
                try:
                    client.close()
                except OSError:
                    pass
            with self._lock:
                self._active = max(0, self._active - 1)

    # ----------------------------------------------------------- утилиты
    @staticmethod
    def _read_head(sock: socket.socket):
        data = b""
        while b"\r\n\r\n" not in data:
            try:
                chunk = sock.recv(8192)
            except socket.timeout:
                return None
            if not chunk:
                return None
            data += chunk
            if len(data) > 65536:
                return None
        head, _, tail = data.partition(b"\r\n\r\n")
        lines = head.decode("latin-1", "replace").split("\r\n")
        return lines[0], "\r\n".join(lines[1:]) + "\r\n\r\n" + tail.decode("latin-1", "replace")

    @staticmethod
    def _split_hostport(target: str, default_port: int):
        if target.startswith("["):
            host, _, tail = target[1:].partition("]")
            port = int(tail.lstrip(":") or default_port)
            return host, port
        if ":" in target:
            host, _, port = target.rpartition(":")
            try:
                return host, int(port)
            except ValueError:
                return target, default_port
        return target, default_port

    def _parse_absolute(self, target: str):
        if "://" in target:
            scheme, _, remainder = target.partition("://")
            hostpart, slash, path = remainder.partition("/")
            host, port = self._split_hostport(hostpart, 443 if scheme == "https" else 80)
            return host, port, "/" + path
        host, port = self._split_hostport(target, 80)
        return host, port, "/"

    def _open(self, client: socket.socket, host: str, port: int, leftover: bytes = b"") -> Optional[_Conn]:
        """Open the upstream socket and decide whether to fragment.

        A host is only fragmented once a plain handshake to it actually died,
        so the bypass never degrades connections that work fine.
        """
        with self._lock:
            split = self._need_split.get(host, False)
        try:
            upstream = socket.create_connection((host, port), timeout=20)
        except OSError as exc:
            self._last_error = f"не удалось подключиться к {host}: {exc}"
            return None
        upstream.settimeout(60)
        try:
            client.settimeout(60)
        except OSError:
            pass
        if split:
            with self._lock:
                self._splits += 1
        conn = _Conn(client, upstream, host, split)
        conn.owner = self
        return conn

    # ------------------------------------------------------- learn a host
    def note_handshake_failure(self, host: str) -> bool:
        """Record a dead handshake; from the 2nd one, fragment this host."""
        with self._lock:
            count = self._fails.get(host, 0) + 1
            self._fails[host] = count
            if count >= 2 and not self._need_split.get(host):
                self._need_split[host] = True
                LOG.info("хост %s требует разрез ClientHello (обрывов: %d)", host, count)
                return True
        return False

    def note_handshake_ok(self, host: str) -> None:
        with self._lock:
            self._fails.pop(host, None)

    def split_hosts(self) -> List[str]:
        with self._lock:
            return sorted(self._need_split)

    @staticmethod
    def _reply(sock: socket.socket, code: int, text: str) -> None:
        payload = f"HTTP/1.1 {code} {text}\r\nProxy-Agent: Aurora\r\n\r\n".encode("latin-1")
        try:
            sock.sendall(payload)
        except OSError:
            pass


bypass = Bypass()
