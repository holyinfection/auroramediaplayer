import json
import sys
import os

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "service"))
import yandex  # noqa: E402

session = yandex.YandexSession()
raw = session._get("/artists/2812")
result = raw.get("result") or {}

albums = result.get("albums") or []
also = result.get("alsoAlbums") or []
print("albums:", len(albums), "alsoAlbums:", len(also))
for bucket, name in ((albums[:3], "albums"), (also[:3], "alsoAlbums")):
    for item in bucket:
        print(name, json.dumps({k: item.get(k) for k in ("id", "title", "year", "type", "trackCount", "genre", "releaseDate", "metaType")}, ensure_ascii=False))

print("--- release fields keys ---")
if also:
    print(sorted(also[0].keys()))

print("--- popular track raw ---")
pop = (result.get("popularTracks") or [])[:1]
for t in pop:
    print(sorted(t.keys()))
    print(json.dumps({k: t.get(k) for k in ("id", "title", "durationMs", "coverUri", "genre")}, ensure_ascii=False))
    print("albums:", json.dumps([{k: a.get(k) for k in ("id", "title", "year", "type", "trackCount")} for a in (t.get("albums") or [])], ensure_ascii=False))
    print("artists:", json.dumps([a.get("name") for a in (t.get("artists") or [])], ensure_ascii=False))
