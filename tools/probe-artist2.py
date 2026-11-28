import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "service"))
os.environ.setdefault("AURORA_ROOT", os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

import app as service  # noqa: E402

session = service.require_yandex()
raw = session._get("/artists/2812")
result = raw.get("result") or {}

print("result keys:", sorted(result.keys()))

albums = result.get("albums") or []
also = result.get("alsoAlbums") or []
print("albums:", len(albums), "also:", len(also))

if albums:
    sample = albums[0]
    print("album keys:", sorted(sample.keys()))
    print(json.dumps({k: sample.get(k) for k in ("id", "title", "year", "type", "metaType", "trackCount", "releaseDate")}, ensure_ascii=False))
    print("album artists:", json.dumps([a.get("name") for a in (sample.get("artists") or [])], ensure_ascii=False))
    single_like = [a for a in albums + also if (a.get("trackCount") or 0) <= 1]
    print("albums with <=1 track:", len(single_like))

print("--- types seen ---")
types = {}
for item in albums + also:
    key = (item.get("type"), item.get("metaType"))
    types[key] = types.get(key, 0) + 1
print(types)

print("--- years ---")
years = sorted({a.get("year") for a in albums + also if a.get("year")}, reverse=True)[:6]
print(years)
