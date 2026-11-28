"""Synced lyrics from LRCLIB.

LRCLIB is free, needs no key, and returns LRC with line timestamps, which
is exactly what a karaoke-style highlight needs. We keep a small memory
cache and identify the client as the docs ask.
"""

from __future__ import annotations

import re
import threading
import time
import unicodedata
from typing import Any, Dict, List, Optional, Tuple

import requests

BASE = "https://lrclib.net"
UA = "Aurora Player 1.0 (https://github.com/local/aurora)"

_line_re = re.compile(r"\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]")
_word_re = re.compile(r"<(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?>")

_cache_lock = threading.RLock()
_cache: Dict[str, Dict[str, Any]] = {}
_none_cache: Dict[str, float] = {}
TTL = 30 * 60


def _norm(value: str) -> str:
    value = unicodedata.normalize("NFKD", value or "").lower()
    value = re.sub(r"\((?:feat|ft|prod|remix|remaster)[^)]*\)", " ", value)
    value = re.sub(r"[^\w\s]", " ", value, flags=re.UNICODE)
    return re.sub(r"\s+", " ", value).strip()


def _seconds(minutes: str, seconds: str, frac: Optional[str]) -> float:
    value = int(minutes) * 60 + int(seconds)
    if frac:
        value += int(frac) / (10 ** len(frac))
    return value


def parse_lrc(text: str) -> List[Dict[str, Any]]:
    """Parse LRC into [{time, text, words}] sorted by time.

    Enhanced LRC puts a <mm:ss.xx> stamp before each word; when those exist
    they are kept as real word timings. Lines without them still get a
    "words" list, but with time=None, and the client spreads them across the
    line so the highlight moves word by word either way.
    """
    lines: List[Dict[str, Any]] = []
    for raw in (text or "").splitlines():
        stamps = list(_line_re.finditer(raw))
        if not stamps:
            continue
        body = _line_re.sub("", raw).strip()
        body = body.replace("<br>", " ")

        # Word-level stamps, if this line has any.
        words: List[Dict[str, Any]] = []
        if _word_re.search(body):
            parts = _word_re.split(body)
            # split() with one group yields [text, m, s, frac, text, ...]
            index = 0
            pending = parts[0]
            step = 4
            while index + step <= len(parts):
                minutes, seconds, frac = parts[index + 1], parts[index + 2], parts[index + 3]
                chunk = parts[index + step] if index + step < len(parts) else ""
                text_chunk = f"{pending}{chunk}"
                pending = ""
                for word in text_chunk.split():
                    words.append(
                        {
                            "time": _seconds(minutes, seconds, frac),
                            "text": word,
                        }
                    )
                index += step
            plain = " ".join(w["text"] for w in words)
            body = plain or _word_re.sub("", body).strip()

        for stamp in stamps:
            lines.append(
                {
                    "time": _seconds(stamp.group(1), stamp.group(2), stamp.group(3)),
                    "text": body,
                    "words": [dict(word) for word in words],
                }
            )
    lines.sort(key=lambda item: item["time"])
    # Drop duplicate timestamps (common in LRC files with translation tracks)
    deduped: List[Dict[str, Any]] = []
    for line in lines:
        if deduped and abs(deduped[-1]["time"] - line["time"]) < 0.05:
            if line["text"] and line["text"] not in deduped[-1]["text"]:
                deduped[-1]["text"] += " / " + line["text"]
                deduped[-1]["words"] = []
            continue
        deduped.append(line)
    return deduped


def _score(record: Dict[str, Any], title: str, artist: str, duration: int) -> float:
    score = 0.0
    if _norm(record.get("trackName", "")) == _norm(title):
        score += 5
    elif _norm(title) in _norm(record.get("trackName", "")):
        score += 3
    if artist and _norm(artist) in _norm(record.get("artistName", "")):
        score += 3
    rec_duration = record.get("duration") or 0
    if duration and rec_duration:
        delta = abs(rec_duration - duration)
        if delta <= 2:
            score += 4
        elif delta <= 8:
            score += 2
        elif delta <= 20:
            score += 0.5
        else:
            score -= 2
    if record.get("syncedLyrics"):
        score += 2
    if record.get("instrumental"):
        score -= 5
    return score


def fetch(title: str, artist: str, duration: int = 0, album: str = "") -> Dict[str, Any]:
    """Find best lyrics for a track. Returns {lines, plain, instrumental, source}."""
    key = f"{_norm(title)}|{_norm(artist)}|{duration // 5}"
    now = time.time()
    with _cache_lock:
        cached = _cache.get(key)
        if cached and now - cached["ts"] < TTL:
            return cached["value"]
        if key in _none_cache and now - _none_cache[key] < TTL:
            return {"lines": [], "plain": "", "instrumental": False, "found": False}

    headers = {"User-Agent": UA}
    records: List[Dict[str, Any]] = []

    # Exact lookup first - it is the most precise when duration matches.
    try:
        resp = requests.get(
            f"{BASE}/api/get",
            params={
                "track_name": title,
                "artist_name": artist,
                "album_name": album or None,
                "duration": duration or None,
            },
            headers=headers,
            timeout=15,
        )
        if resp.status_code == 200:
            records.append(resp.json())
    except requests.RequestException:
        pass

    if not records:
        try:
            resp = requests.get(
                f"{BASE}/api/search",
                params={"q": f"{artist} {title}".strip()},
                headers=headers,
                timeout=15,
            )
            if resp.status_code == 200:
                records = resp.json() or []
        except requests.RequestException:
            records = []

    best: Optional[Dict[str, Any]] = None
    best_score = -10.0
    for record in records:
        score = _score(record, title, artist, duration)
        if score > best_score:
            best, best_score = record, score

    if not best or best_score < 2:
        with _cache_lock:
            _none_cache[key] = now
        return {"lines": [], "plain": "", "instrumental": False, "found": False}

    lines = parse_lrc(best.get("syncedLyrics") or "")
    value = {
        "lines": lines,
        "plain": best.get("plainLyrics") or "",
        "instrumental": bool(best.get("instrumental")),
        "found": True,
        "source": "LRCLIB",
        "album": best.get("albumName") or "",
        "duration": best.get("duration") or 0,
    }
    with _cache_lock:
        _cache[key] = {"ts": now, "value": value}
    return value