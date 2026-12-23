"""Offline regression checks. Run with python tests/test_recommendations.py."""

import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "service"))
import app  # noqa: E402


class Station(app.YandexSession):
    def __init__(self):
        self.payloads = []

    def similar_artists(self, artist_id):
        return [{"id": "2", "name": "Beta"}] if artist_id == "1" else []

    def artist_tracks(self, artist_id, limit):
        return [
            dict(id=str(100 * int(artist_id) + i), source="yandex", title=f"Track {i}",
                 artist_ids=[artist_id], artist="Alpha" if artist_id == "1" else "Beta")
            for i in range(limit)
        ]

    def _post(self, path, payload):
        self.payloads.append(payload)
        ids = [1, 2, 2, 3, 4, 4] if path.endswith("/new") else [2, 3, 4, 5, 6, 7, 8]
        return {"result": {"radioSessionId": "sid", "sequence": [{"id": i} for i in ids]}}


def search(name, source, limit):
    tracks = [dict(artist=name, source=source, id=name + str(i), title=f"Track {i}")
              for i in range(limit)]
    if name == "alpha":
        tracks[0]["title"] = "Alpha x Charlie - Song (feat. Delta)"
    return tracks


class Recommendations(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.session = Station()
        self.enterContext(patch.object(app, "require_yandex", return_value=self.session))
        self.enterContext(patch.object(app.store, "read_likes", return_value=[]))
        self.enterContext(patch.object(app.store, "read_dislikes", return_value=[]))
        self.enterContext(patch.object(app.sources, "search", side_effect=search))
        self.enterContext(patch.dict(app.wave_state))
        for cache in [app._similar_cache, app._sc_search_cache, app._track_cache, app._pool_cache]:
            self.enterContext(patch.dict(cache, clear=True))
        self.taste = [{"id": "1", "name": "Alpha"}]

    async def tracks(self, handler, **payload):
        status, data = await handler(None, None, json.dumps(payload).encode())
        self.assertEqual(status, 200, data)
        return data["tracks"]

    async def test_share_and_exclusions_survive_refill(self):
        for share in [20, 50, 100]:
            with self.subTest(share=share):
                request = dict(filters={"soundcloud_share": share}, count=10, seed_artists=self.taste)
                first = await self.tracks(app.wave_start, **request)
                exclude = list(map(app.wave.track_key, first))
                second = await self.tracks(app.wave_start, exclude=exclude, **request)
                for batch in [first, second]:
                    self.assertEqual(len(batch), 10)
                    self.assertEqual(sum(t["source"] == "soundcloud" for t in batch), share // 10)
                for _ in range(3):
                    played = list(map(app.wave.track_key, second))
                    second.extend(await self.tracks(app.wave_more, played=played, count=3))
                keys = set(map(app.wave.track_key, second))
                self.assertEqual(len(keys), 19)
                self.assertFalse(keys.intersection(exclude))
                self.assertEqual(sum(t["source"] == "soundcloud" for t in second),
                                 (19 * share + 50) // 100)

    async def test_guest_station_ignores_mixed_share_and_external_likes(self):
        likes = [dict(id="1", source=source, artist="Alpha", title="Liked")
                 for source in ("youtube", "yandex")]
        with patch.object(app, "require_yandex", side_effect=app.YandexError("offline")), \
                patch.object(app.store, "read_likes", return_value=likes):
            request = dict(filters={"soundcloud_share": 20}, seed_artists=self.taste)
            first = await self.tracks(app.wave_start, **request)
            self.assertTrue(first)
            refill = await self.tracks(app.wave_more, played=list(map(app.wave.track_key, first)),
                                      filters={"soundcloud_share": 50})
            self.assertTrue(refill)
            self.assertEqual({track["source"] for track in first + refill}, {"soundcloud"})
            status, _ = await app.ywave_start(None, None, b"{}")
            self.assertNotEqual(status, 200)

    async def test_guest_start_after_skipping_onboarding(self):
        with patch.object(app.store, "read_taste_seeds", return_value={}), \
                patch.object(app, "require_yandex") as session:
            app.wave_state["filters"] = dict(app.wave_state["filters"], soundcloud_share=50)
            tracks = await self.tracks(app.wave_start, guest=True, filters={"soundcloud_share": 100})
            self.assertEqual(app.wave_state["filters"]["soundcloud_share"], 50)
            self.assertTrue(tracks)
            self.assertEqual({track["source"] for track in tracks}, {"soundcloud"})
            session.assert_not_called()

    async def test_collaborators_without_graph(self):
        with patch.object(app, "require_yandex", side_effect=app.YandexError("offline")):
            tracks = await self.tracks(app.wave_start, mode="unknown", seed_artists=self.taste,
                                       filters={"soundcloud_share": 100}, count=5)
        self.assertEqual({t["artist"] for t in tracks}, {"charlie", "delta"})

    def test_sc_ranking_filters_and_publisher_metadata(self):
        track = app.sources._entry_to_track({
            "id": "1", "title": "Свет", "uploader": "Label",
            "artists": ["Alpha"], "genres": ["ambient"],
        }, "soundcloud")
        self.assertEqual(track["artist"], "Alpha")
        hits = [track, track, dict(track, id="2", genre="dance"),
                dict(track, id="3", title="Light"), dict(track, id="4"), dict(track, id="5")]
        ranked = app.wave.soundcloud_pool(
            {"alpha": hits}, [{"artist": "Alpha"}], "main", {"mood": "calm", "language": "ru"},
            {"soundcloud:4"}, [{"track_id": "5"}],
        )
        self.assertEqual([t["id"] for t in ranked], ["1"])

    async def test_only_soundcloud_never_falls_back_to_yandex(self):
        payload = dict(seed_artists=self.taste, filters={"soundcloud_share": 100})
        with patch.object(app.sources, "search", return_value=[]):
            status, data = await app.wave_start(None, None, json.dumps(payload).encode())
        self.assertEqual(status, 422)
        self.assertNotIn("tracks", data)

    async def test_public_link_uses_exact_recording(self):
        url = "https://soundcloud.com/artist/recording"
        with patch.object(app.sources, "soundcloud_permalink", return_value=url) as resolve:
            result = await app.sc_permalink(None, {"id": ["soundcloud:123"]}, None)
            self.assertEqual(result, (200, {"url": url}))
            status, _ = await app.sc_permalink(None, {"id": ["unknown"]}, None)
            self.assertEqual(status, 422)
            resolve.assert_called_once_with("123")

    async def test_rotor_excludes_old_ids_and_deduplicates_new_batch(self):
        exclude = ["yandex:1", "yandex:4", "soundcloud:3"]
        tracks = await self.tracks(app.ywave_start, queue=["2"], exclude=exclude,
                                   seed_track={"source": "yandex", "id": "123"})
        self.assertEqual(self.session.payloads[0]["seeds"], ["track:123"])
        ids = [t["id"] for t in tracks]
        self.assertEqual(ids, ["3", "5", "6"])
        more = await self.tracks(app.ywave_next, session_id="sid", seen=ids, queue=["2"], exclude=exclude)
        self.assertEqual([t["id"] for t in more], ["7", "8"])


if __name__ == "__main__":
    unittest.main()
