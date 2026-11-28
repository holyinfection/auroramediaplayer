// Discord Rich Presence for the UI side.
//
// The IPC socket is spoken by the main process; this module only decides what
// the presence should say and throttles the calls, so the same track does not
// get pushed on every timeupdate.
//
// The card is built to match a music player: the track on the first line, the
// artist on the second, the album on the third, cover art on the left and a
// progress bar that runs between the elapsed and total time. Discord renders
// the bar only when both a start and an end timestamp are present.

const SOURCE_LABEL = {
  yandex: 'Яндекс Музыка',
  soundcloud: 'SoundCloud',
  youtube: 'YouTube Music',
};

// Discord rejects very frequent updates; ten seconds is comfortably inside
// what it accepts while still feeling live.
const MIN_INTERVAL = 10000;

// Discord shows this as "Слушает …" rather than "Играет в …", which is what a
// player should say. Older clients ignore it and fall back to Playing.
const ACTIVITY_TYPE_LISTENING = 2;

let lastSignature = '';
let lastSentAt = 0;
let enabled = true;

export function setDiscordEnabled(on) {
  enabled = Boolean(on);
  if (!enabled) clearDiscordPresence();
}

function available() {
  return Boolean(window.auroraHost?.discord);
}

/** The three text slots, cleaned up so empty ones are left out. */
function lines(track, playing) {
  const title = String(track.title || 'Без названия').slice(0, 128);
  const artist = track.artist ? String(track.artist).slice(0, 128) : '';
  const album = track.album ? String(track.album).slice(0, 128) : '';
  if (!playing) {
    return {
      details: title,
      state: [artist, 'Пауза'].filter(Boolean).join(' · '),
    };
  }
  // details is the top line and state renders below it; Discord puts a max of
  // two text lines there, so the album joins the artist on the second line
  // only when there is no room for a third slot of its own.
  return {
    details: title,
    state: album ? `${artist} — ${album}`.slice(0, 128) : artist,
  };
}

/**
 * Build the presence for a track, or clear it when nothing plays.
 *
 * `duration` is required for the progress bar: without it Discord can only
 * count up from the start time.
 */
export function syncDiscordPresence(track, { playing = false, position = 0, duration = 0 } = {}) {
  if (!available() || !enabled) return;
  if (!track) {
    clearDiscordPresence();
    return;
  }

  const signature = `${track.source}:${track.id}:${playing ? 'play' : 'pause'}`;
  const now = Date.now();
  if (signature === lastSignature && now - lastSentAt < MIN_INTERVAL) return;
  lastSignature = signature;
  lastSentAt = now;

  const elapsed = Math.max(0, Math.round(position || 0));
  const total = Math.round(Number(duration) || 0);
  const startedAt = Math.floor(Date.now() / 1000) - elapsed;

  const activity = {
    ...lines(track, playing),
    type: ACTIVITY_TYPE_LISTENING,
    // A start and an end together become the progress bar; a start alone only
    // counts up, which is what the card showed before.
    start: playing ? startedAt : undefined,
    end: playing && total > 0 ? startedAt + total : undefined,
    // The cover is hosted by the source, so it can be passed by URL directly.
    largeImage: track.cover || undefined,
    largeText: track.album || track.artist || 'Aurora',
  };
  window.auroraHost.discord({ activity }).catch(() => {});
}

export function clearDiscordPresence() {
  lastSignature = '';
  lastSentAt = 0;
  if (!available()) return;
  window.auroraHost.discord({ clear: true }).catch(() => {});
}

export { SOURCE_LABEL };