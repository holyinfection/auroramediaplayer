// Station top-up and queue stepping — the transport decisions shared by
// the player and every view that offers next/previous. Kept apart from
// playback.js so list and screen modules can drive it through actions.js
// without importing playback.js back.

import { actions } from './actions.js';
import { engine } from './instances.js';
import { effectiveDuration, paintNeighbours, renderTransport } from './now.js';
import { api, currentQueueSource, sameTrack, settings, state, trackKey } from './state.js';
import { toast } from './ui.js';
import { waveState, ywaveState } from './streams.js';
import { flushListening, updateListening } from './history.js';

/** Leave the current track: close its listen before the next one starts. */
function switchTrack(track, queue, index) {
  updateListening(engine.currentTime);
  flushListening();
  actions.playTrack(track, queue, index);
}

function prefetchStation(queue, index) {
  if (state.repeat !== 'off' || state.shuffle) return;
  const remaining = queue.length - 1 - index;
  // Fire on the penultimate track: one track still to play, so the batch is in
  // hand before the last one ends. This condition was always right; what made
  // it look wrong is that `step()` handed an out-of-date queue to `playTrack`,
  // which wrote it back and dropped the batch, so the station never got past
  // its first three tracks and the top-up seemed to fire "from the beginning".
  if (remaining !== 1) return;
  // A request is already out; the batch it brings back adds the runway itself.
  if (currentQueueSource === 'ywave') {
    if (ywaveState.loading || !ywaveState.sessionId) return;
    actions.ywaveExtend().then((more) => {
      if (!more.length) return;
      // The tracks join the same queue, so the coming transition finds them.
      state.queue = state.queue.concat(more);
      paintNeighbours();
    });
    return;
  }
  if (currentQueueSource === 'wave') {
    if (waveState.loading || !waveState.mode || waveState.exhausted) return;
    actions.extendWave(3).then((more) => {
      if (!more.length) return;
      state.queue = state.queue.concat(more);
      paintNeighbours();
    });
  }
}

function step(delta, { fromEnd = false } = {}) {
  const queue = state.queue.length ? state.queue : state.library;
  if (!queue.length) return;
  let index = queue.findIndex((t) => sameTrack(t, state.current));
  if (index < 0) index = 0;

  // Repeat-one only loops when the track ended by itself; pressing next
  // must still move to the next track.
  if (fromEnd && state.repeat === 'one') {
    // playback.js is the only module allowed to start audio playback.
    actions.restartTrack();
    return;
  }

  const last = index + delta >= queue.length;
  const first = index + delta < 0;

  // Shuffle: any move inside the queue goes to a random other track, so next
  // never simply walks the list. Edges still stop the same way below.
  if (state.shuffle && !(fromEnd && state.repeat === 'one')) {
    if (fromEnd && state.repeat === 'off') {
      // Still respect "no repeat": a shuffled queue ends after one full pass.
    }
    if (queue.length > 1) {
      let pick = index;
      // A different track each time; retry a few times rather than shuffle
      // the whole array, which would fight the visible order.
      for (let attempt = 0; attempt < 12 && pick === index; attempt += 1) {
        pick = Math.floor(Math.random() * queue.length);
      }
      prefetchNextFor(queue, pick);
      if (!fromEnd) actions.reportTrackSkip?.(state.current);
      switchTrack(queue[pick], queue, pick);
      return;
    }
  }

  // Without repeat, the queue stops at its edges instead of wrapping — except
  // for a wave station, which is endless and asks for its next batch instead.
  if (fromEnd && state.repeat === 'off' && last) {
    // Yandex's wave is endless too, but it continues from its own session rather
    // than from a locally built station.
    if (currentQueueSource === 'ywave' && ywaveState.sessionId) {
      state.buffering = true;
      renderTransport();
      actions.ywaveExtend().then((more) => {
        if (!more.length) {
          state.playing = false;
          state.buffering = false;
          renderTransport();
          return;
        }
        const grown = state.queue.concat(more);
        state.queue = grown;
        switchTrack(more[0], grown, queue.length);
      });
      return;
    }
    if (currentQueueSource === 'wave' && waveState.mode && !waveState.exhausted) {
      state.buffering = true;
      renderTransport();
      actions.extendWave(3).then((more) => {
        if (!more.length) {
          state.playing = false;
          state.buffering = false;
          renderTransport();
          return;
        }
        // The new tracks continue the same queue, so playback simply moves on.
        const grown = state.queue.concat(more);
        state.queue = grown;
        switchTrack(more[0], grown, queue.length);
      });
      return;
    }
    state.playing = false;
    state.buffering = false;
    renderTransport();
    return;
  }
  if (!fromEnd && state.repeat === 'off' && (last || first)) {
    toast(delta > 0 ? 'Это последний трек' : 'Это первый трек');
    return;
  }

  const next = (index + delta + queue.length) % queue.length;
  // `queue` is a snapshot taken when this call started, and a top-up may have
  // appended tracks to `state.queue` while it ran. Handing the snapshot to
  // playTrack would write it back over the grown queue, silently dropping the
  // batch that was just fetched - so the station stayed at three tracks forever
  // and every transition looked like it started from the beginning again.
  const live = state.queue.length ? state.queue : queue;
  const at = live.findIndex((t) => sameTrack(t, queue[next]));
  prefetchNextFor(live, at < 0 ? next : at);
  if (!fromEnd) actions.reportTrackSkip?.(state.current);
  switchTrack(queue[next], live, at < 0 ? next : at);
}

/** Give the track after `index` a head start when it is a SoundCloud one. */
function prefetchNextFor(queue, index) {
  const following = queue[index + 1];
  if (!following || following.source !== 'soundcloud') return;
  api.post('/api/prefetch', { track: following }).catch(() => {});
}

let crossfadeTimer = null;
let crossfadeArmed = '';

function crossfadeSeconds() {
  const value = Number(state.crossfade ?? settings?.crossfade ?? 0);
  return Number.isFinite(value) ? Math.max(0, Math.min(12, value)) : 0;
}

function armCrossfade() {
  clearInterval(crossfadeTimer);
  crossfadeTimer = null;
  const overlap = crossfadeSeconds();
  if (!overlap || state.repeat === 'one') return;

  crossfadeTimer = setInterval(async () => {
    const track = state.current;
    if (!track || !state.playing || engine.fading || actions.crossfadeBusy()) return;
    // Partial downloads lie about duration (~10 s): trust the metadata then.
    const duration = state.partialStream
      ? (Number(track.duration) || 0)
      : (Number(effectiveDuration()) || Number(track.duration) || 0);
    if (!Number.isFinite(duration) || duration <= overlap + 1) return;

    const remaining = duration - engine.currentTime;
    if (remaining > overlap) return;

    // The file must be complete: a fade on a half-downloaded fMP4 would start
    // on a fake duration. Wait for the next tick otherwise.
    if (state.token) {
      try {
        const ready = await api.get(`/api/play/ready/${state.token}`);
        if (!ready || !ready.done) return;
      } catch {
        return;
      }
    }

    if (crossfadeArmed === trackKey(track)) return;   // one attempt per track
    crossfadeArmed = trackKey(track);
    actions.startCrossfade();
  }, 400);
}

/** Note which track the timer has already tried to fade out ('' to clear). */
function setCrossfadeArmed(key) {
  crossfadeArmed = key || '';
}

export { prefetchStation, step, crossfadeSeconds, armCrossfade, setCrossfadeArmed, crossfadeTimer, crossfadeArmed };
