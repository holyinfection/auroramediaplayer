"""Offline tests for opt-in Yandex likes previews."""
import asyncio
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "service"))
import app


class Library(app.YandexSession):
    uid = 1

    def __init__(self):
        now = datetime.now(timezone.utc)
        self.items = [
            {"id": i, "timestamp": (now - timedelta(days=i)).isoformat()}
            for i in range(1, 61)
        ] + [{"id": 61}, {"id": 62, "timestamp": "invalid"}]

    def _get(self, path, **params):
        return {"result": {"library": {"tracks": self.items}}}

    def _tracks_by_ids(self, ids, **kwargs):
        return ids


class PreviewTest(unittest.TestCase):
    def preview(self, scope):
        body = json.dumps({"scope": scope}).encode()
        with patch.object(app, "require_yandex", return_value=Library()), \
             patch.object(app.store, "write_likes") as save:
            status, data = asyncio.run(app.yandex_likes_preview(None, {}, body))
            save.assert_not_called()
        self.assertEqual(status, 200)
        return data["tracks"]

    def test_scopes(self):
        for limit in (30, 50):
            self.assertEqual(self.preview(f"last{limit}"), list(map(str, range(1, limit + 1))))
        self.assertIn("20", self.preview("month"))
        self.assertNotIn("40", self.preview("month"))
        self.assertEqual(len(self.preview("halfYear")), 60)
        self.assertEqual(len(self.preview("all")), 62)

    def test_missing_scope_never_fetches(self):
        with patch.object(app, "require_yandex") as session:
            status, _ = asyncio.run(app.yandex_likes_preview(None, {}, b"{}"))
            session.assert_not_called()
        self.assertEqual(status, 422)


if __name__ == "__main__":
    unittest.main()
