// Playback: queue stepping, stream hand-off, crossfade, repeat/shuffle, lyrics and system media.

import { $, $$ } from './dom.js';
import { actions } from './actions.js';
import { setIcon } from './icons.js';
import { engine, lyrics, visualizer } from './instances.js';
import { bindMediaSession, clearMediaSession, updateMediaSession } from './mediasession.js';
import { renderNow, renderTransport, stopCoverMotion, updateTimeline } from './now.js';
import { clearDiscordPresence, syncDiscordPresence } from './presence.js';
import { api, currentQueueSource, notify, sameTrack, saveLocal, setQueueSource, settings, state, trackKey } from './state.js';
import { armCrossfade, crossfadeSeconds, prefetchStation, setCrossfadeArmed, step } from './transport.js';
import { toast } from './ui.js';
import { addDislike, artistIdOf, isDisliked, removeDislike } from './dislikes.js';
import { beginListening, flushListening, updateListening } from './history.js';

// ---------------------------------------------------------------------------
// playback
// ---------------------------------------------------------------------------
// Queue stepping and the station top-up live in transport.js; the functions
// below start streams, switch tracks and look after the long-lived pieces
// (crossfade run, repeat/shuffle, lyrics, system media).
async function playTrack(track, list = null, index = -1) {
  if (!track) return;
  // A new listen begins below; close the previous session with the furthest
  // point its engine actually reached before state.current changes.
  updateListening(engine.currentTime);
  flushListening();
  // Every attempt gets its own generation. Anything that resolves after a
  // newer attempt started is stale and must stay silent (no toast, no state).
  const generation = ++state.playGeneration;

  const hadQueue = Array.isArray(list) && list.length > 0;
  state.current = track;
  if (hadQueue) {
    state.queue = list.slice();
    state.queueIndex = Number.isInteger(index) && index >= 0 ? index : state.queue.findIndex((t) => sameTrack(t, track));
    saveLocal();
  } else if (Number.isInteger(index) && index >= 0) {
    state.queueIndex = index;
  }
  state.isResolving = true;
  state.lyrics = null;
  state.buffering = true;
  state.playing = false;
  state.token = null;
  state.partialStream = false;
  state.lastDuration = 0;
  notify();
  renderNow();
  renderTransport();
  setLyricsShown(false);
  lyrics.render(null);

  // A station is topped up while there is still something to play, so the
  // listener never hears the request go out.
  if (hadQueue) prefetchStation(state.queue, state.queueIndex);

  let resolved;
  try {
    resolved = await api.post('/api/play/resolve', { track });
  } catch (err) {
    if (generation !== state.playGeneration) return;   // stale attempt — stay silent
    state.isResolving = false;
    state.buffering = false;
    state.playing = false;
    notify();
    renderTransport();
    toast(`Не удалось воспроизвести: ${err.message}`, 'error');
    return;
  }

  // While resolve was in flight the listener may have picked another track.
  if (generation !== state.playGeneration) return;

  state.isResolving = false;
  state.token = resolved?.token || null;
  if (resolved?.track) state.current = resolved.track;
  // The stream resolved: start measuring this listen (SPEC_05 §4.4, §5.1).
  beginListening(state.current, {
    fromPotok: currentQueueSource === 'wave' || currentQueueSource === 'ywave',
  });
  const url = api.streamUrl(state.token);

  try {
    await engine.load(url, { track: state.current });
    if (generation !== state.playGeneration) return;
    await engine.play();
    if (generation !== state.playGeneration) return;
    state.playing = true;
    state.buffering = false;
    notify();
    renderNow();
    renderTransport();
    if (visualizer?.enabled) visualizer.start();
    updateTimeline(0, state.current.duration || 0);
    loadLyrics(state.current);
    syncSystemMedia();
    setCrossfadeArmed('');
    armCrossfade();
    // A downloaded stream starts playing from a partial file, so its real
    // duration is unknown until the download finishes. Swap the source in
    // place once it does, without interrupting playback.
    if (resolved.kind === 'hls') watchStreamReady(state.token, generation);
    prefetchNext();
    reportTrackStart(state.current);
  } catch (err) {
    // Expected race on fast switching: play() rejects with AbortError when a
    // newer load interrupts it. That is normal, not an error to report — and
    // the newer attempt owns the state now, so this one must not touch it.
    if (isAbortError(err)) return;
    if (generation !== state.playGeneration) return;
    state.playing = false;
    state.buffering = false;
    notify();
    renderTransport();
    toast(`Не удалось воспроизвести: ${err.message}`, 'error');
  }
}

/** AbortError = «play() interrupted by a new load request». Normal, not an error. */
export function isAbortError(err) {
  if (!err) return false;
  if (err.name === 'AbortError') return true;
  return /interrupted by a new load request|interrupted by a call to pause/i.test(String(err.message || ''));
}

/** Repeat-one: play the current stream again from its beginning. */
async function restartTrack() {
  engine.seek(0);
  try {
    await engine.play();
    state.playing = true;
    beginListening(state.current, { fromPotok: ['wave', 'ywave'].includes(currentQueueSource) });
    reportTrackStart(state.current);
  } catch (err) {
    if (!isAbortError(err)) toast(`Не удалось запустить: ${err.message}`, 'error');
  }
}

/**
 * Ask the service to pre-download the next SoundCloud track of the queue at
 * low priority. Fire-and-forget: a failure just means no head start.
 */
function prefetchNext(queue = state.queue, index = state.queueIndex) {
  const next = queue[index + 1];
  if (!next) return;
  if (next.source !== 'soundcloud') return;   // Yandex/YouTube resolve directly
  api.post('/api/prefetch', { track: next }).catch(() => {});
}

function watchStreamReady(token, generation) {
  clearInterval(state.streamWatcher);
  state.streamWatcher = null;
  if (!token) return;
  let finished = false;
  let timer = null;
  // Only this attempt owns the fields it clears: a newer attempt may already
  // have installed its own interval while this callback was awaiting the API.
  const release = () => {
    clearInterval(timer);
    if (state.streamWatcher === timer) state.streamWatcher = null;
  };
  timer = setInterval(async () => {
    if (finished) return;
    if (generation !== state.playGeneration) {
      release();
      return;
    }
    let ready;
    try {
      ready = await api.get(`/api/play/ready/${token}`);
    } catch {
      return;
    }
    if (finished) return;
    if (generation !== state.playGeneration) {
      release();
      return;
    }
    if (ready && ready.error) {
      // The download failed: no swap will ever come. The audio element's own
      // error event reports it; stop polling instead of asking forever.
      finished = true;
      release();
      return;
    }
    if (!ready || !ready.done) {
      // Still downloading: whatever the event reports about duration is not
      // trustworthy until the full file replaces the partial one.
      state.partialStream = true;
      return;
    }
    finished = true;
    release();
    const at = engine.currentTime;
    try {
      // Same track, same logical load: the source is swapped WITHOUT a new
      // load generation, so its eventual "ended" is still accepted once.
      await engine.swapSource(`${api.streamUrl(token)}?done=${Date.now()}`, { restoreTime: at });
    } catch {
      return;
    }
    if (generation !== state.playGeneration) return;
    state.partialStream = false;
    updateTimeline(at, engine.duration);
  }, 1200);
  state.streamWatcher = timer;
}

async function toggle() {
  // A restored track has no stream loaded yet, so start it properly
  // instead of asking the audio element to play nothing.
  if (!state.current) {
    const first = state.queue.length ? state.queue[Math.max(0, state.queueIndex)] : state.library[0];
    if (first) playTrack(first, state.queue.length ? state.queue : state.library, 0);
    else toast('Сначала выберите трек');
    return;
  }
  if (!state.token) {
    playTrack(state.current, state.queue.length ? state.queue : null, state.queueIndex);
    return;
  }
  if (engine.audio.paused) {
    try {
      await engine.play();
      state.playing = true;
      if (visualizer?.enabled) visualizer.start();
    } catch (err) {
      if (isAbortError(err)) return;   // a newer load interrupted this play()
      toast(`Не удалось запустить: ${err.message}`, 'error');
    }
  } else {
    engine.pause();
    state.playing = false;
  }
  renderTransport();
}

/**
 * Top up an endless station before the queue actually runs out.
 *
 * Waiting for the last track to end means the listener hears a gap: the request
 * has to go out, come back, and only then does anything play. Starting two
 * tracks early hides that entirely — the batch is already in hand by the time it
 * is needed.
 *
 * Called whenever playback moves, so it runs on every track change rather than
 * only at the end, and it never waits for its own result.
 */

// ------------------------------------------------------------- crossfade
// When the track is close to its end, queue the next one and let both
// overlap. The next track's stream is resolved a little early so the
// download delay does not eat the fade.
// Set for the whole of startCrossfade, from the first line to the last.
// engine.fading only becomes true after the incoming deck has loaded and
// started, so during that await the timer below used to see an idle player and
// begin another fade every 400 ms. Five seconds of overlap meant twelve skips,
// which is exactly the "it jumps six tracks ahead" report.
let crossfadeBusy = false;

/** True while a crossfade is in flight; read by the timer in transport.js. */
function isCrossfadeBusy() {
  return crossfadeBusy;
}

async function startCrossfade() {
  if (crossfadeBusy) return;
  crossfadeBusy = true;
  try {
    await runCrossfade();
  } finally {
    crossfadeBusy = false;
  }
}

async function runCrossfade() {
  const queue = state.queue.length ? state.queue : state.library;
  if (queue.length < 2) return;
  const index = queue.findIndex((t) => sameTrack(t, state.current));
  if (index < 0) return;
  const isLast = index + 1 >= queue.length;
  if (isLast && state.repeat === 'off') return;       // nothing to fade into

  const queueSource = currentQueueSource;
  const nextTrack = queue[(index + 1) % queue.length];
  const overlap = crossfadeSeconds();
  // Duration from the track metadata while the stream is still partial; the
  // media element of an unfinished fMP4 claims ~10 s and would start the fade
  // at the fifth second instead of overlap seconds before the real end.
  const duration = state.partialStream
    ? (Number(state.current?.duration) || 0)
    : (Number(engine.duration) || Number(state.current?.duration) || 0);
  if (engine.currentTime < overlap * 1.5 && duration > overlap * 4) return;

  let resolved;
  try {
    resolved = await api.post('/api/play/resolve', nextTrack);
  } catch {
    return;                                            // plain "ended" will handle it
  }
  // The user may have moved on while the stream was resolving.
  if (currentQueueSource !== queueSource || !sameTrack(state.current, queue[index])) return;

  // How much of the outgoing track was heard has to be sampled before
  // state.current is swapped: after the fade engine.currentTime is the incoming deck's.
  const outgoing = state.current;
  const outgoingInfo = {
    played: Number(engine.currentTime) || 0,
    duration: Number(state.partialStream ? outgoing?.duration : engine.duration)
      || Number(outgoing?.duration) || 0,
  };
  // The crossfade swaps state.current without going through playTrack: close
  // the outgoing listen here, and start the next one once it is audible.
  updateListening(engine.currentTime);
  flushListening();
  const generation = ++state.playGeneration; // a new attempt: old timers are stale now
  state.queue = queue;
  state.queueIndex = (index + 1) % queue.length;
  state.current = nextTrack;
  state.token = resolved.token;
  state.lyrics = null;
  state.partialStream = false;
  state.lastDuration = 0;
  // A crossfade is another way of moving through the queue, so it has to top the
  // station up too. Without this the station only grew on the ordinary path and
  // stalled as soon as crossfade was on, because `step()` never ran.
  prefetchStation(state.queue, state.queueIndex);
  // Keep the guard pointing at the track we are leaving until the fade actually
  // completes, so a late tick cannot start a second one for this boundary.
  setCrossfadeArmed(trackKey(queue[index]));
  renderNow();
  loadLyrics(nextTrack);

  try {
    await engine.crossfadeTo(api.streamUrl(resolved.token), overlap);
  } catch {
    // Falling back keeps the old track audible; the next ended event moves on.
    return;
  }
  if (generation !== state.playGeneration) return;
  state.playing = true;
  state.buffering = false;
  renderTransport();
  updateTimeline(0, nextTrack.duration || 0);
  syncSystemMedia();
  if (resolved.kind === 'hls') watchStreamReady(resolved.token, generation);
  setCrossfadeArmed('');
  armCrossfade();
  prefetchNext();
  // Crossfade stops the outgoing track instead of letting it fire "ended".
  if (generation === state.playGeneration && sameTrack(state.current, nextTrack)) {
    beginListening(nextTrack, {
      fromPotok: currentQueueSource === 'wave' || currentQueueSource === 'ywave',
    });
    reportTrackFinished(outgoing, outgoingInfo);
    reportTrackStart(nextTrack);
  }
  saveLocal();
}

// ---------------------------------------------------------------------------
// feedback: what the wave learns from listening (SPEC_04 §2.3)
// ---------------------------------------------------------------------------
// transport.step() calls reportTrackSkip just before it moves on. A dislike
// does the same move but is its own event, so it suppresses the skip.
let suppressSkip = false;

function sendFeedback(event, track, playedSeconds = 0) {
  if (!track) return Promise.resolve();
  const played = Number(playedSeconds);
  const seconds = Number.isFinite(played) && played > 0 ? Math.round(played) : 0;
  // Yandex's wave has its own protocol: a session, a batch and seconds played.
  if (currentQueueSource === 'ywave' && typeof actions.ywaveSend === 'function') {
    return Promise.resolve(actions.ywaveSend(event, track, seconds)).catch(() => {});
  }
  // The local tide accepts the generic event as {type, track}. Best effort:
  // a failed request must never break playback or queue stepping.
  try {
    return Promise.resolve(api.post('/api/wave/feedback', { type: event, track })).catch(() => {});
  } catch {
    return Promise.resolve();
  }
}

/** The stream really started playing (not merely selected or resumed from pause). */
export async function reportTrackStart(track) {
  if (!track || !state.current || !sameTrack(state.current, track)) return;
  await sendFeedback('trackStarted', track, 0);
}

/** A real skip: the listener moved on in the first 30 seconds. */
export async function reportTrackSkip(track) {
  if (suppressSkip) return;
  if (!track || !state.current || !sameTrack(state.current, track)) return;
  const played = Number(engine.currentTime);
  if (!Number.isFinite(played) || played < 0 || played >= 30) return;
  await sendFeedback('skip', track, played);
}

/** >85% heard. `info` lets a crossfade pass the outgoing deck's sample. */
export async function reportTrackFinished(track, info = null) {
  if (!track) return;
  const played = Number(info && info.played !== undefined ? info.played : engine.currentTime);
  const rawDuration = info && info.duration !== undefined
    ? info.duration
    : (Number(engine.duration) || Number(track?.duration) || 0);
  const duration = Number(rawDuration);
  if (!Number.isFinite(played) || played < 0 || !Number.isFinite(duration) || duration <= 0) return;
  if (played / duration > 0.85) await sendFeedback('trackFinished', track, played);
}

/** Like / unlike of any track; `liked` is the state after the click. */
export function reportLike(track, liked) {
  if (!track) return;
  sendFeedback(liked ? 'like' : 'unlike', track, 0);
}

/**
 * «Не то»: remember the track on disk, tell the wave and move on when it is
 * the one playing. The skip that this move causes is suppressed above.
 */
export async function dislikeTrack(track = state.current) {
  if (!track) {
    toast('Ничего не играет');
    return false;
  }
  try {
    if (isDisliked(track)) {
      await removeDislike(track);
      sendFeedback('undislike', track, 0);
      actions.renderNow?.();
      toast('Дизлайк снят');
      return false;
    }
    const added = await addDislike(track.id ?? track.track_id ?? track, artistIdOf(track));
    if (!added) {
      toast('Не удалось отметить трек', 'error');
      return false;
    }
  } catch (err) {
    toast(`Не удалось записать дизлайк: ${err?.message || err}`, 'error');
    return false;
  }
  sendFeedback('dislike', track, 0);
  actions.renderNow?.();
  toast('Дизлайк учтён');
  if (state.current && sameTrack(state.current, track)) {
    suppressSkip = true;
    try {
      step(1);
    } finally {
      suppressSkip = false;
    }
  }
  return true;
}

// Repeat cycles: off -> all -> one -> off.
const REPEAT_ORDER = ['off', 'all', 'one'];
const REPEAT_LABEL = {
  off: 'Повтор выключен',
  all: 'Повтор плейлиста',
  one: 'Повтор трека',
};

function cycleRepeat() {
  const index = REPEAT_ORDER.indexOf(state.repeat);
  state.repeat = REPEAT_ORDER[(index + 1) % REPEAT_ORDER.length];
  applyRepeat();
  saveLocal();
  toast(REPEAT_LABEL[state.repeat]);
}

function applyRepeat() {
  const mode = state.repeat || 'off';
  $$('[data-action="cycle-repeat"]').forEach((button) => {
    button.classList.toggle('is-off', mode === 'off');
    button.classList.toggle('is-on', mode === 'all');
    button.classList.toggle('is-one', mode === 'one');
    button.setAttribute('aria-pressed', String(mode !== 'off'));
    button.setAttribute('aria-label', REPEAT_LABEL[mode]);
    button.title = REPEAT_LABEL[mode];
    setIcon(button.querySelector('[data-repeat-icon]'), mode === 'one' ? 'repeatOne' : 'repeat');
  });
}

/** Shuffle is a plain on/off: the order of the queue is not rewritten, only
 *  which track "next" picks. */
function toggleShuffle() {
  state.shuffle = !state.shuffle;
  applyShuffle();
  saveLocal();
  toast(state.shuffle ? 'Перемешивание включено' : 'Перемешивание выключено');
}

function applyShuffle() {
  $$('[data-action="toggle-shuffle"]').forEach((button) => {
    button.classList.toggle('is-on', Boolean(state.shuffle));
    button.classList.toggle('is-off', !state.shuffle);
    button.setAttribute('aria-pressed', String(Boolean(state.shuffle)));
  });
}

/**
 * Whether the words column is shown at all. With no words for the track the
 * column is removed and the rest of the block centres itself in the window.
 */
function setLyricsShown(shown) {
  if (shown) stopCoverMotion();
  const now = $('.now');
  if (now) now.classList.toggle('now--no-lyrics', !shown);
}

async function loadLyrics(track) {
  if (!track || settings?.lyricsAuto === false) {
    setLyricsShown(false);
    lyrics.render(null);
    return;
  }
  try {
    const data = await api.get('/api/lyrics', {
      title: track.title,
      artist: track.artist,
      duration: Math.round(track.duration || 0),
      album: track.album || '',
    });
    if (track !== state.current) return;
    state.lyrics = data;
    // No lyrics found means no lyrics panel: the player shows only art.
    const hasLyrics = Boolean((data.lines && data.lines.length) || data.plain);
    setLyricsShown(hasLyrics);
    lyrics.render(hasLyrics ? data : null);
  } catch (err) {
    if (track !== state.current) return;
    setLyricsShown(false);
    lyrics.render(null);
  }
}

// Windows shows the current track and routes the hardware keys here.
function bindSystemMedia() {
  bindMediaSession({
    play: () => toggle(),
    pause: () => {
      if (state.playing) toggle();
    },
    prev: () => step(-1),
    next: () => step(1),
    seek: (delta) => engine.seek(engine.currentTime + delta),
    seekTo: (time) => engine.seek(time),
  });
}

function syncSystemMedia() {
  if (!state.current) {
    clearMediaSession();
    clearDiscordPresence();
    return;
  }
  updateMediaSession(state.current, {
    playing: state.playing,
    position: engine.currentTime,
    duration: engine.duration || state.current.duration || 0,
  });
  // Discord shows the same thing the system popup does, including the pause.
  // The duration goes along too: it is what turns the elapsed counter into a
  // progress bar on the card.
  syncDiscordPresence(state.current, {
    playing: state.playing,
    position: engine.currentTime,
    duration: engine.duration || state.current.duration || 0,
  });
}

function leaveAccountStation() {
  if (!['wave', 'ywave'].includes(currentQueueSource)) return;
  setQueueSource('library');
  // An SC track can finish without the account. Drop every other provider
  // from its queue, including tracks that shuffle or repeat might revisit.
  if (state.current?.source === 'soundcloud') {
    state.queue = state.queue.filter(track => track.source === 'soundcloud');
    state.queueIndex = state.queue.findIndex(track => sameTrack(state.current, track));
  } else {
    updateListening(engine.currentTime);
    flushListening();
    state.playGeneration++;
    clearInterval(state.streamWatcher);
    engine.stop();
    engine.idleDeck.el.pause();
    Object.assign(state, { current: null, queue: [], queueIndex: -1, token: null,
      playing: false, buffering: false, isResolving: false, partialStream: false, lyrics: null });
    lyrics.render(null);
    setLyricsShown(false);
    updateTimeline(0, 0);
    syncSystemMedia();
    renderTransport();
  }
  saveLocal();
  notify();
  renderNow();
}

export function bindPlayback() {
  document.addEventListener('aurora:yandex-logout', leaveAccountStation);
  // transport — the bar and the full player both carry these buttons, so
  // every instance gets its own listener.
  $$('[data-action="toggle"]').forEach((node) => node.addEventListener('click', toggle));
  $$('[data-action="next"]').forEach((node) => node.addEventListener('click', () => step(1)));
  $$('[data-action="prev"]').forEach((node) => node.addEventListener('click', () => step(-1)));
  $$('[data-action="cycle-repeat"]').forEach((node) => node.addEventListener('click', cycleRepeat));
  $$('[data-action="toggle-shuffle"]').forEach((node) => node.addEventListener('click', toggleShuffle));
  // Static buttons: full player and the mini player. Rows bind themselves.
  $$('.now__actions [data-action="dislike-track"], .player__dislike').forEach((node) => {
    node.addEventListener('click', () => actions.dislikeTrack?.(state.current));
  });
  applyRepeat();
  applyShuffle();
  $$('[data-seek]').forEach((seek) => {
    seek.addEventListener('input', (event) => {
      const total = engine.duration || state.current?.duration || 0;
      const ratio = Number(event.target.value) / 1000;
      engine.seek(ratio * total);
      updateTimeline(ratio * total, total);
    });
  });
  // audio events
  engine.on('time', (value) => updateTimeline(value, engine.duration));
  engine.on('duration', (value) => {
    updateTimeline(engine.currentTime, value);
  });
  engine.on('state', (value) => {
    state.playing = value === 'playing';
    state.buffering = value === 'buffering';
    renderTransport();
    syncSystemMedia();
  });
  engine.on('time', (value) => {
    // SPEC_05 §4.4: remember how far the current track has been heard.
    updateListening(value);
    // Keep the system popup's progress in step, without rebuilding metadata.
    if (state.playing) syncSystemMedia();
  });
  engine.on('ended', () => {
    updateListening(engine.currentTime);
    flushListening();
    const track = state.current;
    reportTrackFinished(track, {
      played: Number(engine.currentTime) || 0,
      duration: Number(engine.duration) || Number(track?.duration) || 0,
    });
    step(1, { fromEnd: true });
  });
  engine.on('error', () => {
    state.playing = false;
    state.buffering = false;
    renderTransport();
    toast('Поток не открылся — попробуйте другой трек', 'error');
  });
}

// Names that used to live here stay importable from this module.
export { prefetchStation, step, crossfadeSeconds, armCrossfade, crossfadeTimer, crossfadeArmed } from './transport.js';

export { playTrack, restartTrack, prefetchNext, watchStreamReady, toggle, crossfadeBusy, isCrossfadeBusy, startCrossfade, runCrossfade, REPEAT_ORDER, REPEAT_LABEL, cycleRepeat, applyRepeat, toggleShuffle, applyShuffle, loadLyrics, bindSystemMedia, syncSystemMedia };
