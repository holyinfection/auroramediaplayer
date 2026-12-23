"""Managed originals shared by wallpapers and animated playlist portraits."""
import asyncio
import hashlib
import json
from pathlib import Path
import re
import tempfile
import time

from store import data_dir, store

PREFIX = "/media/artwork/"
TYPES = {"png": "image/png", "jpg": "image/jpeg", "gif": "image/gif",
         "webp": "image/webp", "avif": "image/avif", "bmp": "image/bmp",
         "mp4": "video/mp4", "webm": "video/webm"}
NAME = re.compile(r"[0-9a-f]{64}\.(?:" + "|".join(TYPES) + r")")


def folder():
    path = data_dir() / "media"
    path.mkdir(exist_ok=True)
    return path


def extension(head):
    for magic, ext in [(b"\x89PNG\r\n\x1a\n", "png"), (b"\xff\xd8\xff", "jpg"),
                       (b"GIF87a", "gif"), (b"GIF89a", "gif"), (b"BM", "bmp"),
                       (b"\x1aE\xdf\xa3", "webm")]:
        if head.startswith(magic):
            return ext
    if head.startswith(b"RIFF") and head[8:12] == b"WEBP":
        return "webp"
    if head[4:8] == b"ftyp":
        return "avif" if head[8:12] in (b"avif", b"avis") else "mp4"
    raise ValueError("Выберите изображение, GIF, MP4 или WebM")


async def save(read, length):
    if length <= 0:
        raise ValueError("Файл пуст")
    digest = hashlib.sha256()
    head = b""
    tmp = tempfile.NamedTemporaryFile(dir=folder(), suffix=".part", delete=False)
    path = Path(tmp.name)
    try:
        with tmp:
            while length:
                chunk = await read(min(256 * 1024, length))
                if not chunk:
                    raise ValueError("Загрузка прервалась")
                head += chunk[:max(0, 32 - len(head))]
                digest.update(chunk)
                tmp.write(chunk)
                length -= len(chunk)
        name = digest.hexdigest() + "." + extension(head)
        target = path.with_name(name)
        if target.exists():
            target.touch()
        else:
            path.replace(target)
        return PREFIX + name
    finally:
        path.unlink(missing_ok=True)


async def upload(reader, length):
    async def read(size):
        return await asyncio.wait_for(reader.read(size), 30)
    try:
        return 200, {"url": await save(read, length)}
    except (ValueError, asyncio.TimeoutError, OSError) as exc:
        return 400, {"error": str(exc) or "Не удалось загрузить файл"}


async def migrate_wallpaper():
    raw = store.settings.get("wallpaper")
    if not isinstance(raw, str) or not raw or raw.startswith((PREFIX, "http:", "https:", "data:")):
        return
    path = Path(raw)
    if path.suffix.lower().lstrip(".") not in (*TYPES, "jpeg") or not path.is_file():
        return
    with path.open("rb") as src:
        async def read(size):
            return await asyncio.to_thread(src.read, size)
        url = await save(read, path.stat().st_size)
    patch = {"wallpaper": url}
    if store.settings.get("theme") == "gif":
        patch["theme"] = "image"
    store.save_settings(patch)


def collect():
    """Only our own unreferenced files. Allow time between upload and save."""
    root = data_dir() / "media"
    if not root.is_dir():
        return
    try:
        refs = {store.settings.get("wallpaper")}
        playlists = data_dir() / "playlists.json"
        if playlists.exists():
            for item in json.loads(playlists.read_text("utf-8"))["playlists"]:
                refs.add((item.get("artwork") or {}).get("url"))
        for path in root.iterdir():
            if not (NAME.fullmatch(path.name) or re.fullmatch(r"tmp[\w-]+\.part", path.name)):
                continue
            if PREFIX + path.name not in refs and path.stat().st_mtime < time.time() - 3600:
                path.unlink()
    except (ValueError, KeyError, TypeError, AttributeError, OSError):
        return
