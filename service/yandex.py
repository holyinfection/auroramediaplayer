"""Yandex Music source: device-flow auth, liked tracks, search, stream URLs.

Every credential stays on this machine: the OAuth token lands in
``<appdata>/creds.json`` and never leaves the process except back to
the renderer over 127.0.0.1.
"""

from __future__ import annotations

import calendar
from datetime import datetime, timezone
import json
import time
import urllib.parse
from typing import Any, Dict, List, Optional

import requests

API = "https://api.music.yandex.net"
OAUTH = "https://oauth.yandex.ru"
# Public client id of the Android Yandex Music app (same one every
# third-party client uses for device flow).
CLIENT_ID = "23cabbbdc6cd418abb4b39c32c41195d"
CLIENT_SECRET = "53bc75238f0c4d08a118e51fe9203300"

# We ask for the same scope the official app uses.
SCOPE = "music-pay-plus music-pay-plus-sb music-pay-bank music-pay-promo-code"


class YandexError(RuntimeError):
    pass


class YandexSession:
    def __init__(self, token: Optional[str] = None) -> None:
        self.token = token
        self.uid: Optional[int] = None
        self._http = requests.Session()
        self._http.headers.update(
            {
                "User-Agent": "Yandex-Music-API",
                "X-Yandex-Music-Client": "YandexMusicAndroid/24023621",
            }
        )

    # ---------------------------------------------------------------- auth
    def start_device_login(self, device_id: str) -> Dict[str, Any]:
        r = self._http.post(
            f"{OAUTH}/device/code",
            data={"client_id": CLIENT_ID, "device_id": device_id},
            timeout=20,
        )
        if r.status_code != 200:
            raise YandexError(f"device/code -> {r.status_code}: {r.text[:200]}")
        data = r.json()
        return {
            "device_code": data["device_code"],
            "user_code": data.get("user_code"),
            "verification_url": data.get("verification_url", "https://ya.ru/device"),
            "interval": data.get("interval", 5),
            "expires_in": data.get("expires_in", 300),
        }

    def poll_device_token(self, device_code: str) -> Optional[Dict[str, Any]]:
        """One poll of the token endpoint. None means 'still waiting'."""
        r = self._http.post(
            f"{OAUTH}/token",
            data={
                "grant_type": "device_code",
                "code": device_code,
                "client_id": CLIENT_ID,
                "client_secret": CLIENT_SECRET,
            },
            timeout=20,
        )
        if r.status_code == 200:
            payload = r.json()
            self.token = payload["access_token"]
            return payload
        body = r.text.lower()
        if "authorization_pending" in body or r.status_code == 400:
            # Yandex answers 400 with authorization_pending while the
            # user has not confirmed yet.
            try:
                err = r.json().get("error", "")
            except Exception:  # noqa: BLE001
                err = ""
            if err in ("authorization_pending", ""):
                return None
            if err == "slow_down":
                return {"slow_down": True}
            raise YandexError(f"token -> {r.status_code}: {r.text[:200]}")
        raise YandexError(f"token -> {r.status_code}: {r.text[:200]}")

    def refresh(self, refresh_token: str) -> Optional[Dict[str, Any]]:
        r = self._http.post(
            f"{OAUTH}/token",
            data={
                "grant_type": "refresh_token",
                "refresh_token": refresh_token,
                "client_id": CLIENT_ID,
                "client_secret": CLIENT_SECRET,
            },
            timeout=20,
        )
        if r.status_code != 200:
            return None
        payload = r.json()
        self.token = payload["access_token"]
        return payload

    # ------------------------------------------------------------- request
    def _get(self, path: str, **params: Any) -> Any:
        if not self.token:
            raise YandexError("not signed in")
        r = self._http.get(
            API + path,
            params=params,
            timeout=25,
            headers={"Authorization": f"OAuth {self.token}"},
        )
        if r.status_code != 200:
            raise YandexError(f"{path} -> {r.status_code}: {r.text[:200]}")
        return r.json()

    def account(self) -> Dict[str, Any]:
        data = self._get("/account/status")
        result = data.get("result", {})
        acc = result.get("account", {}) or {}
        self.uid = acc.get("uid")
        return {
            "uid": acc.get("uid"),
            "login": acc.get("login") or acc.get("display_name"),
            "display_name": acc.get("display_name") or acc.get("full_name"),
            "avatar": (acc.get("avatar_url") or ""),
            "has_plus": bool((result.get("plus") or {}).get("has_plus")),
        }

    # -------------------------------------------------------------- likes
    def liked_tracks(self, limit: Optional[int] = None, *, months: int = 0) -> List[Dict[str, Any]]:
        """Load the user's liked tracks.

        The API now answers with `result.library.tracks`, where each item only
        carries an id and an album id; full metadata has to be fetched
        separately in batches.
        """
        if not self.uid:
            self.account()
        data = self._get(f"/users/{self.uid}/likes/tracks")
        result = data.get("result") or {}
        library = result.get("library") or {}

        # New shape first, then the old one, so either works.
        shorts = library.get("tracks") or []
        if not shorts:
            shorts = result.get("tracks") or []

        ids: List[str] = []
        if months:
            now = datetime.now(timezone.utc)
            year, month = divmod(now.year * 12 + now.month - 1 - months, 12)
            day = min(now.day, calendar.monthrange(year, month + 1)[1])
            cutoff = now.replace(year=year, month=month + 1, day=day)
        for item in shorts:
            if months:
                try:
                    liked = datetime.fromisoformat(str(item.get("timestamp")).replace("Z", "+00:00"))
                except ValueError:
                    continue
                if liked.tzinfo is None:
                    liked = liked.replace(tzinfo=timezone.utc)
                if not cutoff <= liked <= now:
                    continue
            track = item.get("track") or item
            track_id = track.get("id")
            if track_id:
                ids.append(str(track_id))

        if limit:
            ids = ids[:limit]
        if not ids:
            return []

        return self._tracks_by_ids(ids, strict=True)

    def _tracks_by_ids(self, ids: List[str], *, strict=False) -> List[Dict[str, Any]]:
        """Fetch full track metadata in batches of 100, keeping the given order."""
        out: List[Dict[str, Any]] = []
        for start in range(0, len(ids), 100):
            batch = ids[start:start + 100]
            try:
                data = self._get("/tracks", **{"trackIds": ",".join(batch)})
            except YandexError:
                if strict:
                    raise
                continue
            found = data.get("result") or []
            by_id = {str(t.get("id")): t for t in found if t.get("id")}
            for track_id in batch:
                track = by_id.get(track_id)
                if track:
                    out.append(self._track_dict(track))
        return out

    # ------------------------------------------------------------- search
    def search(self, query: str, limit: int = 30) -> List[Dict[str, Any]]:
        data = self._get("/search", text=query, type="track", page=0, nocorrect="false")
        result = (data.get("result") or {})
        tracks = ((result.get("tracks") or {}).get("results")) or []
        out = [self._track_dict(t) for t in tracks[:limit]]
        return out

    @staticmethod
    def _artist_portrait(artist: Dict[str, Any]) -> str:
        cover = artist.get("cover") or {}
        uri = cover.get("uri") if isinstance(cover, dict) else cover
        uri = uri or artist.get("coverUri") or artist.get("ogImage") or ""
        if isinstance(uri, dict):
            uri = uri.get("uri") or ""
        if not isinstance(uri, str) or not uri:
            return ""
        uri = uri.replace("%%", "300x300")
        return uri if uri.startswith(("http://", "https://")) else "https://" + uri.lstrip("/")

    def search_artists(self, query: str, limit: int = 6) -> List[Dict[str, Any]]:
        """Artists matching a query, so search can offer a way into their page."""
        data = self._get("/search", text=query, type="artist", page=0, nocorrect="false")
        result = data.get("result") or {}
        artists = (result.get("artists") or {}).get("results") or []
        out = []
        for artist in artists[:limit]:
            out.append(
                {
                    "kind": "artist",
                    "id": str(artist.get("id")),
                    "name": artist.get("name") or "",
                    "cover": self._artist_portrait(artist),
                    "genres": [g for g in (artist.get("genres") or []) if g],
                }
            )
        return out

    def track(self, track_id: str) -> Optional[Dict[str, Any]]:
        # _get takes keyword params, as _tracks_by_ids above already does.
        # Passing this positionally raised TypeError on every call, which also
        # broke resolving a Yandex share link into a track.
        data = self._get("/tracks", **{"trackIds": track_id})
        result = data.get("result") or []
        if not result:
            return None
        return self._track_dict(result[0])

    # ------------------------------------------------------------- stream
    def stream_url(self, track_id: str) -> Dict[str, Any]:
        data = self._get(f"/tracks/{track_id}/download-info")
        infos = data.get("result") or []

        def score(info: Dict[str, Any]) -> int:
            if info.get("preview"):
                return -1
            try:
                return int(info.get("bitrateInKbps") or 0)
            except (TypeError, ValueError):
                return 0

        infos = sorted(infos, key=score, reverse=True)
        if not infos:
            raise YandexError("no download info for track")

        last_error = ""
        for info in infos:
            url = info.get("downloadInfoUrl")
            if not url:
                continue
            xml = self._http.get(url, timeout=20).text
            host = _tag(xml, "host")
            path = _tag(xml, "path")
            ts = _tag(xml, "ts")
            sig = _tag(xml, "s")
            if not (host and path and sig):
                last_error = "malformed download info xml"
                continue
            import hashlib

            # Yandex signs the path with a fixed salt; stripping the
            # leading slash is part of the scheme.
            sign = hashlib.md5(("XGRlBW9FXlekgbPrRHuSiA" + path[1:] + sig).encode()).hexdigest()
            direct = f"https://{host}/get-mp3/{sign}/{ts}{path}"
            return {
                "url": direct,
                "codec": info.get("codec", "mp3"),
                "bitrate": info.get("bitrateInKbps"),
            }
        raise YandexError(last_error or "could not resolve stream")

    # --------------------------------------------------------------- misc
    @staticmethod
    def _track_dict(track: Dict[str, Any]) -> Dict[str, Any]:
        artists = track.get("artists") or []
        albums = track.get("albums") or []
        artist_names = ", ".join(a.get("name") or "" for a in artists if a.get("name"))
        album = albums[0] if albums else {}
        cover = track.get("coverUri") or album.get("coverUri") or ""
        if cover:
            cover = "https://" + cover.replace("%%", "400x400")
        duration_ms = track.get("durationMs") or 0
        # Genre lives on the album, and sometimes only on the artist; the
        # likes list needs it to build a wave, so carry it on every track.
        genres = album.get("genre") or track.get("genre") or ""
        if not genres:
            for artist in artists:
                if artist.get("genre"):
                    genres = artist["genre"]
                    break
        return {
            "source": "yandex",
            "id": str(track.get("id")),
            "album_id": str(album.get("id")) if album.get("id") else None,
            "artist_ids": [str(a.get("id")) for a in artists if a.get("id")],
            # Names paired with ids, so the interface can link each artist
            # separately instead of opening whichever happens to be first.
            "artists": [
                {"id": str(a.get("id")), "name": a.get("name") or ""}
                for a in artists
                if a.get("id") and a.get("name")
            ],
            "title": track.get("title") or "Без названия",
            "artist": artist_names or "Неизвестен",
            "album": album.get("title") or "",
            "genre": genres or "",
            "duration": round(duration_ms / 1000) if duration_ms else 0,
            "cover": cover,
            "explicit": bool(track.get("explicit")),
            "available": bool(track.get("available", True)),
            "url": None,
        }

    def resolve_share_link(self, link: str) -> Optional[Dict[str, Any]]:
        """Turn a music.yandex.ru album/track link into track dicts."""
        parsed = urllib.parse.urlparse(link)
        parts = [p for p in parsed.path.split("/") if p]
        kind = None
        kind_id = None
        for i, part in enumerate(parts):
            if part in ("album", "track", "playlists"):
                kind = part
                kind_id = parts[i + 1] if i + 1 < len(parts) else None
                break
        if not kind or not kind_id:
            return None
        if kind == "track":
            return self.track(kind_id)
        if kind == "album":
            data = self._get(f"/albums/{kind_id}/with-tracks")
            result = data.get("result") or {}
            volumes = result.get("volumes") or []
            out = [self._track_dict(t) for vol in volumes for t in vol]
            return {"album": result.get("title"), "tracks": out}
        if kind == "playlists":
            owner = parts[-3] if len(parts) >= 4 else None
            if not owner:
                return None
            data = self._get(f"/users/{owner}/playlists/{kind_id}")
            result = data.get("result") or {}
            tracks = ((result.get("tracks") or {}).get("results")) or []
            return {
                "album": result.get("title"),
                "tracks": [self._short_dict(t) for t in tracks],
            }
        return None

    def _short_dict(self, short: Dict[str, Any]) -> Dict[str, Any]:
        track = short.get("track") or {}
        return self._track_dict(track)

    # -------------------------------------------------------------- artists
    def artist(self, artist_id: str) -> Dict[str, Any]:
        """One artist: name, portrait, popular tracks and releases."""
        data = self._get(f"/artists/{artist_id}")
        result = data.get("result") or {}
        artist = result.get("artist") or {}
        cover = artist.get("cover") or {}
        uri = cover.get("uri") or artist.get("ogImage") or ""
        if uri and "%%" in uri:
            uri = "https://" + uri.replace("%%", "600x600")
        elif uri and not uri.startswith("http"):
            uri = "https://" + uri

        # The endpoint calls them popularTracks; the plain key is kept as a
        # fallback because the API has moved fields around before.
        raw_tracks = result.get("popularTracks") or result.get("tracks") or []
        tracks = [self._track_dict(t) for t in raw_tracks if t]

        albums = []
        for item in (result.get("albums") or []) + (result.get("alsoAlbums") or []):
            cover_uri = item.get("coverUri") or ""
            albums.append(
                {
                    "id": str(item.get("id")),
                    "title": item.get("title") or "",
                    "year": item.get("year"),
                    "cover": self._cover(cover_uri, "400x400"),
                    "genre": item.get("genre") or "",
                    "track_count": item.get("trackCount") or 0,
                    "kind": item.get("type") or "album",
                    "artists": [a.get("name") for a in (item.get("artists") or []) if a.get("name")],
                    "release_date": item.get("releaseDate") or "",
                    "likes": item.get("likesCount") or 0,
                }
            )
        # Releases that are not albums (singles, compilations) live separately.
        for item in result.get("alsoAlbums") or []:
            if item.get("type") and item.get("type") != "album":
                if not any(a["id"] == str(item.get("id")) for a in albums):
                    albums.append(
                        {
                            "id": str(item.get("id")),
                            "title": item.get("title") or "",
                            "year": item.get("year"),
                            "cover": self._cover(item.get("coverUri") or "", "400x400"),
                            "genre": item.get("genre") or "",
                            "track_count": item.get("trackCount") or 0,
                            "kind": item.get("type"),
                            "artists": [
                                a.get("name") for a in (item.get("artists") or []) if a.get("name")
                            ],
                            "release_date": item.get("releaseDate") or "",
                            "likes": item.get("likesCount") or 0,
                        }
                    )
        seen_ids = set()
        unique_albums = []
        for album in albums:
            if album["id"] in seen_ids:
                continue
            seen_ids.add(album["id"])
            unique_albums.append(album)

        # "New releases" are the most recent items with a real date, newest
        # first; a plain year is not precise enough to order within a year.
        def release_key(album: Dict[str, Any]) -> str:
            return album.get("release_date") or f"{album.get('year') or 0}-01-01"

        recent = sorted(unique_albums, key=release_key, reverse=True)[:10]

        return {
            "id": str(artist.get("id") or artist_id),
            "name": artist.get("name") or "",
            "cover": uri,
            "genres": [g for g in (artist.get("genres") or []) if g],
            "likes": artist.get("likesCount") or 0,
            "tracks": tracks,
            "albums": unique_albums,
            "recent": recent,
        }

    def similar_artists(self, artist_id: str) -> List[Dict[str, Any]]:
        """Artists Yandex considers close to this one.

        The list arrives unordered with no similarity score, so position is the
        only signal available; the wave weights it by rank. Genres are often
        present here and cost nothing, so they are carried along.
        """
        data = self._get(f"/artists/{artist_id}/similar")
        result = data.get("result") or {}
        items = result.get("similarArtists") or result.get("similar_artists") or []
        out: List[Dict[str, Any]] = []
        for item in items:
            artist = item.get("artist") or item
            artist_id_here = artist.get("id")
            if not artist_id_here:
                continue
            genres = artist.get("genres") or []
            if isinstance(genres, str):
                genres = [genres]
            out.append(
                {
                    "cover": self._artist_portrait(artist),
                    "id": str(artist_id_here),
                    "name": artist.get("name") or "",
                    "genres": [str(g) for g in genres if g],
                }
            )
        return out

    # --------------------------------------------------------- yandex wave
    # "Моя волна" is Yandex's own endless station. It is a *session*, not a
    # playlist: you open one, then pull batches of tracks from it, and each batch
    # is chosen from what you did with the previous one. Feedback is the whole
    # point — a like teaches the station, a skip teaches it harder.
    #
    # The endpoints mirror what the official clients call:
    #   POST /rotor/session/new                        -> session + first batch
    #   POST /rotor/session/{id}/tracks                -> next batch
    #   POST /rotor/session/{id}/feedback              -> like / skip / dislike
    #
    # The station is seeded with `user:onyourwave`, plus optional wave settings.
    # Settings travel as seeds of their own, e.g. `settingDiversity:discover`.

    def _post(self, path: str, payload: Dict[str, Any]) -> Any:
        if not self.token:
            raise YandexError("not signed in")
        r = self._http.post(
            API + path,
            json=payload,
            timeout=25,
            headers={"Authorization": f"OAuth {self.token}"},
        )
        if r.status_code not in (200, 201, 202):
            raise YandexError(f"{path} -> {r.status_code}: {r.text[:200]}")
        if not r.content:
            return {}
        try:
            return r.json()
        except ValueError:
            return {}

    # The exact values the API accepts, verified against the live endpoint by
    # sending each candidate and reading back `acceptedSeeds`:
    #   diversity  discover | popular | favorite    (plus the default, which is
    #              simply not sent — `familiar` and `default` are both ignored)
    #   mood       calm | sad | active               (`happy`, `energetic` are not)
    #   language   russian                           (`ru`, `en` are ignored)
    # Anything the API does not recognise is silently dropped, which is why the
    # pickers below only ever offer values from these lists.
    DIVERSITY = ["discover", "popular", "favorite"]
    MOOD = ["calm", "sad", "active"]
    LANGUAGE = ["russian"]

    @staticmethod
    def wave_settings_seeds(
        diversity: str = "",
        mood: str = "",
        language: str = "",
    ) -> List[str]:
        """Turn the picker values into the seeds the API understands.

        Only non-default values are sent. The default is not "send the word
        default", it is "send nothing" — passing `settingDiversity:default` is
        ignored by the server, so leaving it out is both simpler and correct.
        """
        seeds: List[str] = []
        if diversity in YandexSession.DIVERSITY:
            seeds.append(f"settingDiversity:{diversity}")
        if mood in YandexSession.MOOD:
            seeds.append(f"settingMoodEnergy:{mood}")
        if language in YandexSession.LANGUAGE:
            seeds.append(f"settingLanguage:{language}")
        return seeds

    def wave_start(
        self,
        diversity: str = "",
        mood: str = "",
        language: str = "",
        queue: Optional[List[str]] = None,
        want: int = 3,
        seed_track: str = "",
    ) -> Dict[str, Any]:
        """Open a wave session and return its first `want` tracks.

        `queue` is what the listener has already heard, so the station does not
        hand the same opening track back every time the page is opened.

        The opening batch is filtered against the queue and trimmed to `want`.
        Yandex returns five at a time; the player wants three, and top-ups of
        three, so that a single stale track cannot become a visible gap.
        """
        station = f"track:{seed_track}" if seed_track else "user:onyourwave"
        seeds = [station] + self.wave_settings_seeds(
            diversity, mood, language
        )
        payload: Dict[str, Any] = {
            "seeds": seeds,
            "includeWaveModel": False,
            "interactive": True,
        }
        if queue:
            payload["queue"] = queue[-50:]
        data = self._post("/rotor/session/new", payload)
        batch = self._wave_batch(data.get("result") or {})

        seen = {str(x) for x in (queue or []) if x}
        fresh = []
        for track in batch["tracks"]:
            key = str(track.get("id") or "")
            if key and key not in seen:
                seen.add(key)
                fresh.append(track)
        # If the opening batch was all repeats, ask the same session for more
        # rather than opening on a track the listener just heard.
        if len(fresh) < want and batch.get("session_id"):
            top = self.wave_next(batch["session_id"], queue, None, want - len(fresh), list(seen))
            fresh.extend(top["tracks"])
            batch["batch_id"] = top["batch_id"] or batch["batch_id"]
        batch["tracks"] = fresh[:want]
        return batch

    def wave_next(
        self,
        session_id: str,
        queue: Optional[List[str]] = None,
        feedbacks: Optional[List[Dict[str, Any]]] = None,
        want: int = 3,
        seen: Optional[List[str]] = None,
    ) -> Dict[str, Any]:
        """Pull `want` fresh tracks, retrying when the station repeats itself.

        Yandex does hand back tracks that have already played. Passing the queue
        makes that rare but not impossible, and a duplicate inside one session is
        worse than a slow batch: the player would either show the same song twice
        or skip it and leave a hole in the queue.

        So a duplicate is not filtered out of the batch — the batch is asked for
        again. `seen` is every id this session has produced, and only ids the
        caller did not supply are dropped, so the first tracks are never rejected.
        """
        seen_set = {str(x) for x in (seen or []) + (queue or []) if x}
        collected: List[Dict[str, Any]] = []
        session = session_id
        batch_id = None
        attempts = 0
        # Three rounds is enough: each one returns a fresh handful, and a station
        # that repeats itself three times running is not going to recover.
        while len(collected) < want and attempts < 4:
            attempts += 1
            payload: Dict[str, Any] = {"queue": (queue or [])[-50:]}
            if feedbacks and attempts == 1:
                payload["feedbacks"] = feedbacks
            data = self._post(f"/rotor/session/{session}/tracks", payload)
            result = data.get("result") or {}
            session = result.get("radioSessionId") or result.get("radio_session_id") or session
            batch_id = result.get("batchId") or result.get("batch_id") or batch_id
            for track in self._wave_batch(result)["tracks"]:
                key = str(track.get("id") or "")
                if not key or key in seen_set:
                    continue
                seen_set.add(key)
                collected.append(track)
                if len(collected) >= want:
                    break
        return {
            "session_id": session,
            "batch_id": batch_id,
            "tracks": collected,
            "attempts": attempts,
        }

    def wave_feedback(
        self,
        session_id: str,
        event_type: str,
        track_id: str,
        total_played_seconds: float = 0,
        batch_id: Optional[str] = None,
    ) -> bool:
        """Tell the station what happened to a track.

        `event_type` is one of like / unlike / dislike / undislike / skip /
        trackStarted / trackFinished. Sending these is what makes the wave
        actually personal rather than a random selection.
        """
        event: Dict[str, Any] = {
            "type": event_type,
            "timestamp": time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime()),
            "trackId": str(track_id),
        }
        if event_type in ("skip", "trackFinished", "dislike"):
            event["totalPlayedSeconds"] = round(float(total_played_seconds), 3)
        feedback: Dict[str, Any] = {"event": event}
        if batch_id:
            feedback["batchId"] = batch_id
        try:
            self._post(f"/rotor/session/{session_id}/feedback", feedback)
            return True
        except YandexError:
            return False

    @staticmethod
    def _wave_batch(result: Dict[str, Any]) -> Dict[str, Any]:
        """Flatten a rotor batch into tracks plus the ids needed to continue."""
        sequence = result.get("sequence") or []
        tracks: List[Dict[str, Any]] = []
        for item in sequence:
            # A sequence item is either the track itself or a wrapper with a
            # `track` key, and sometimes carries a `similar` advert we skip.
            track = item.get("track") or item
            if not isinstance(track, dict) or not track.get("id"):
                continue
            if track.get("type") == "ad" or item.get("type") == "ad":
                continue
            tracks.append(YandexSession._track_dict(track))
        return {
            "session_id": result.get("radioSessionId") or result.get("radio_session_id"),
            "batch_id": result.get("batchId") or result.get("batch_id"),
            "tracks": tracks,
            "terminated": bool(result.get("terminated")),
        }

    def artist_tracks(self, artist_id: str, limit: int = 200) -> List[Dict[str, Any]]:
        """Everything published by one artist, most popular first.

        The artist endpoint only returns the popular handful, so this pages
        through the dedicated tracks endpoint until the pages run dry.
        """
        collected: List[Dict[str, Any]] = []
        seen = set()
        page_size = 100
        for page in range(0, max(1, limit // page_size) + 1):
            data = self._get(
                f"/artists/{artist_id}/tracks", page=page, pageSize=page_size
            )
            result = data.get("result") or {}
            items = result.get("tracks") or []
            if not items:
                break
            added = 0
            for item in items:
                track = self._track_dict(item)
                key = track.get("id")
                if not key or key in seen:
                    continue
                seen.add(key)
                collected.append(track)
                added += 1
            if not added or len(items) < page_size:
                break
        return collected[:limit]

    def album_tracks(self, album_id: str) -> List[Dict[str, Any]]:
        """Every track on one album, in album order."""
        data = self._get(f"/albums/{album_id}/with-tracks")
        result = data.get("result") or {}
        volumes = result.get("volumes") or []
        tracks: List[Dict[str, Any]] = []
        for volume in volumes:
            for item in volume or []:
                tracks.append(self._track_dict(item))
        if not tracks:
            fallback = result.get("tracks") or []
            tracks = [self._track_dict(t) for t in fallback]
        return tracks

    @staticmethod
    def _cover(uri: str, size: str = "400x400") -> str:
        if not uri:
            return ""
        if uri.startswith("http"):
            return uri
        return "https://" + uri.replace("%%", size)


def _tag(xml: str, name: str) -> Optional[str]:
    open_tag = f"<{name}>"
    close_tag = f"</{name}>"
    start = xml.find(open_tag)
    if start == -1:
        return None
    start += len(open_tag)
    end = xml.find(close_tag, start)
    if end == -1:
        return None
    return xml[start:end].strip()