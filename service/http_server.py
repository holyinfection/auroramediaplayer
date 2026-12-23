"""HTTP transport for the Aurora local service.

Only the socket layer lives here: it reads one request, picks a handler and
writes the reply. Route tables and everything that knows about music stay in
``app.py`` and are passed to :func:`serve`.
"""

from __future__ import annotations

import asyncio
import json
from http import HTTPStatus
from typing import Any, Dict
from urllib.parse import parse_qs, urlparse


class Writer:
    """Small wrapper that emits one HTTP/1.1 response on a socket."""

    def __init__(self, writer: asyncio.StreamWriter) -> None:
        self._writer = writer
        self._started = False

    def write_status(self, status: int, headers: Dict[str, str]) -> None:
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

    async def flush(self) -> None:
        """Push what is buffered without closing the connection.

        The response may continue afterwards, so this only awaits ``drain()``;
        ending the socket is the job of :meth:`drain` below.
        """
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


def _dispatch(dispatch, writer):
    """Turn the bundle passed to serve() into one per-connection view."""
    return {**dispatch, "writer": dispatch["writer"](writer)}


async def handle_client(
    reader: asyncio.StreamReader,
    writer: asyncio.StreamWriter,
    dispatch: Dict[str, Any],
) -> None:
    """Serve one connection, dropping the usual browser-abort noise."""
    try:
        await _route_client(reader, writer, dispatch)
    except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError):
        # Browsers drop audio connections all the time (seeking, switching
        # tracks). That is normal traffic, not an error worth logging.
        pass
    finally:
        try:
            writer.close()
        except Exception:  # noqa: BLE001
            pass


async def _route_client(
    reader: asyncio.StreamReader,
    writer: asyncio.StreamWriter,
    dispatch: Dict[str, Any],
) -> None:
    """Read one request and hand it to the matching handler.

    ``dispatch`` is the bundle built by :func:`serve`:

    * ``writer`` — response class (``Writer``);
    * ``log`` — logger for unexpected handler failures;
    * ``media(path, headers, out)`` — static cover files;
    * ``stream(token, headers, out)`` — one audio stream;
    * ``ui(path, out)`` — serve a UI file, returning whether it did;
    * ``stream_routes`` / ``routes`` — ``[(compiled_pattern, handler)]``.
    """
    out = _dispatch(dispatch, writer)["writer"]
    log = dispatch["log"]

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

    if method == "POST" and target == "/api/artwork":
        if headers.get("sec-fetch-site", "same-origin") != "same-origin":
            await out.json(403, {"error": "Загрузка доступна из Aurora"})
        else:
            await out.json(*await dispatch["upload"](reader, length))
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

    if path.startswith(("/media/cover/", "/media/artwork/")):
        await dispatch["media"](path, headers, out)
        await out.drain()
        return

    if path.startswith("/stream/"):
        token = path.split("/", 2)[-1]
        await dispatch["stream"](token, headers, out)
        await out.drain()
        return

    # The UI is served from here too: ES modules over file:// are blocked
    # by CORS, so the window loads http://127.0.0.1:<port>/ instead.
    if await dispatch["ui"](path, out):
        await out.drain()
        return

    for pattern, handler in dispatch["stream_routes"]:
        match = pattern.match(path)
        if not match:
            continue
        try:
            await handler(match, query, body, out=out)
        except Exception as exc:  # noqa: BLE001
            log.exception("stream route %s failed", path)
            try:
                line = (json.dumps({"error": f"{type(exc).__name__}: {exc}"}, ensure_ascii=False) + "\n").encode("utf-8")
                await out.write(f"{len(line):X}\r\n".encode("ascii") + line + b"\r\n")
                await out.write(b"0\r\n\r\n")
            except Exception:  # noqa: BLE001
                pass
        await out.drain()
        return

    for pattern, handler in dispatch["routes"]:
        match = pattern.match(path)
        if not match:
            continue
        try:
            status, payload = await handler(match, query, body)
        except Exception as exc:  # noqa: BLE001
            log.exception("route %s failed", path)
            status, payload = 500, {"error": f"{type(exc).__name__}: {exc}"}
        await out.json(status, payload)
        await out.drain()
        return

    await out.json(404, {"error": "не найдено"})
    await out.drain()


async def serve(
    routes,
    stream_routes,
    *,
    stream,
    media,
    upload,
    ui,
    host: str,
    port: int,
    log,
    backlog: int = 64,
) -> asyncio.Server:
    """Start the HTTP server on ``host:port`` and return it."""
    dispatch = {
        "writer": Writer,
        "log": log,
        "media": media,
        "upload": upload,
        "stream": stream,
        "ui": ui,
        "stream_routes": stream_routes,
        "routes": routes,
    }
    async def client(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        await handle_client(reader, writer, dispatch)

    return await asyncio.start_server(client, host, port, backlog=backlog)
