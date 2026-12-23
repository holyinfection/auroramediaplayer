"""Media storage tests with an isolated Aurora directory."""
import asyncio
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "service"))
import artwork
import media
import store


class ArtworkTests(unittest.TestCase):
    def setUp(self):
        folder = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.dict(os.environ, {"APPDATA": folder}))
        self.store = store.Store()
        self.enterContext(patch.object(artwork, "store", self.store))

    def upload(self, data):
        async def submit():
            reader = asyncio.StreamReader()
            reader.feed_data(data)
            reader.feed_eof()
            return await artwork.upload(reader, len(data))
        return asyncio.run(submit())

    def test_wallpaper_migration_and_shared_artwork(self):
        source = store.data_dir().parent / "legacy.gif"
        data = b"GIF89a" + bytes(400000)
        source.write_bytes(data)
        self.store.save_settings({"theme": "gif", "wallpaper": str(source)})
        asyncio.run(artwork.migrate_wallpaper())
        source.unlink()
        self.assertEqual(self.store.settings["theme"], "image")
        url = self.store.settings["wallpaper"]
        self.assertEqual(self.upload(data), (200, {"url": url}))
        root = artwork.folder()
        self.assertEqual(len(list(root.iterdir())), 1)
        path = root / Path(url).name
        self.assertEqual(path.read_bytes(), data)
        self.store.write_playlists({"playlists": [{"artwork": {"url": url}}]})
        self.store.save_settings({"wallpaper": ""})
        os.utime(path, (0, 0))
        artwork.collect()
        self.assertTrue(path.exists())
        self.store.write_playlists({"playlists": []})
        artwork.collect()
        self.assertFalse(path.exists())

    def test_invalid_upload_does_not_leave_files(self):
        self.assertEqual(self.upload(b"invalid")[0], 400)
        self.assertFalse(list(artwork.folder().iterdir()))

    def test_cache_ownership(self):
        audio = store.cache_dir() / ("a" * 40 + ".dl.m4a")
        unknown = store.cache_dir() / "other"
        for path in (audio, unknown):
            path.write_bytes(b"test")
            os.utime(path, (0, 0))
        media.media.purge_stale_files(3600)
        self.assertFalse(audio.exists())
        self.assertTrue(unknown.exists())


if __name__ == "__main__":
    unittest.main()
