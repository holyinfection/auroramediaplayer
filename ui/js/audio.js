// audio engine: two decks wired through Web Audio so tracks can overlap for
// a crossfade and the equalizer can shape both. Everything is local
// same-origin (127.0.0.1), so the media elements are not tainted and the
// graph stays audible.
//
//   deck.el -> deck.source -> deck.gain -> master -> preamp -> eq... -> out
//
// Only one deck is "active" at a time; the other sits ready for a crossfade.

const BANDS = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];

export const EQ_PRESETS = {
  flat: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  bass: [7, 6, 4.5, 2, 0, -0.5, -1, -1, -0.5, 0.5],
  vocal: [-2, -1.5, -0.5, 1, 3.5, 4.5, 3.5, 1.5, 0, -1],
  rock: [4, 3, 1.5, -0.5, -1, 0.5, 2.5, 4, 4, 3],
  electronic: [5.5, 4.5, 2, 0, -1.5, 1, 2, 3.5, 4.5, 4],
  night: [-1.5, -1, 0, 1, 2, 2.5, 2, 1, 0, -1.5],
};

function makeDeck() {
  const el = new Audio();
  el.preload = 'auto';
  el.crossOrigin = 'anonymous';
  el.volume = 1;               // gain lives in the graph, not the element
  return { el, source: null, gain: null, wired: false };
}

export class AudioEngine {
  constructor() {
    this.decks = [makeDeck(), makeDeck()];
    this.active = 0;
    this.ctx = null;
    this.master = null;
    this.filters = [];
    this.preamp = null;
    this.compressor = null;
    this.pauseGain = null;
    this.autoGain = true;
    this.settings = {};
    this.analyser = null;
    this.gains = [...EQ_PRESETS.flat];
    this.enabled = false;
    this.muted = false;
    this._volume = 0.8;
    this._handlers = {};
    this._fading = false;
    this._fadeTimer = null;
    // Manual pause fade (SPEC_05 §2) is independent of the deck-crossfade
    // gains and is cancelled by a resume, a new load or a crossfade.
    this._pauseFade = null;
    this._pauseToken = 0;
    // One logical load = one (deck, loadId) pair; see emit().
    this._loadId = 0;
    this._endedAccepted = '';
    this.currentTrack = null;

    // exposed for debugging and end-to-end checks
    Object.defineProperty(window, '__audioEl', {
      get: () => this.audio,
      configurable: true,
    });
    window.__engine = this;

    this.bind();
  }

  get audio() {
    return this.decks[this.active].el;
  }

  /** The deck that is not currently playing — the target of a crossfade. */
  get idleDeck() {
    return this.decks[1 - this.active];
  }

  on(event, fn) {
    (this._handlers[event] ||= []).push(fn);
    return () => {
      this._handlers[event] = (this._handlers[event] || []).filter((f) => f !== fn);
    };
  }

  emit(event, payload) {
    // "ended" is accepted once per (deck, loadId): a media element can report
    // the end of the same track more than once, and every extra report would
    // advance the queue by another track. A new load (or a crossfade into the
    // other deck) gets a new pair, so the next track's end is accepted again.
    if (event === 'ended') {
      const key = `${this.active}:${this._loadId}`;
      if (this._endedAccepted === key) return;
      this._endedAccepted = key;
    }
    (this._handlers[event] || []).forEach((fn) => {
      try {
        fn(payload);
      } catch (err) {
        console.error(err);
      }
    });
  }

  bind() {
    // Idempotent on purpose. The constructor already binds, and the app calls
    // bind() again during boot; without this guard every deck got two identical
    // listeners, so one finished track emitted "ended" twice and the queue
    // advanced two tracks at a time — which is what "skips five tracks" was.
    if (this._bound) return;
    this._bound = true;

    this.decks.forEach((deck, index) => {
      const el = deck.el;
      el.addEventListener('timeupdate', () => {
        if (index === this.active) this.emit('time', el.currentTime);
      });
      el.addEventListener('durationchange', () => {
        if (index === this.active) this.emit('duration', el.duration || 0);
      });
      el.addEventListener('loadedmetadata', () => {
        if (index === this.active) this.emit('duration', el.duration || 0);
      });
      el.addEventListener('ended', () => {
        if (index === this.active && !this._fading) this.emit('ended');
      });
      el.addEventListener('play', () => {
        if (index === this.active) this.emit('state', 'playing');
      });
      el.addEventListener('pause', () => {
        if (index === this.active && !this._fading) this.emit('state', 'paused');
      });
      el.addEventListener('waiting', () => {
        if (index === this.active) this.emit('state', 'buffering');
      });
      el.addEventListener('playing', () => {
        if (index === this.active) this.emit('state', 'playing');
      });
      el.addEventListener('error', () => {
        if (index === this.active) this.emit('error', el.error);
      });
    });
  }

  ensureGraph() {
    if (!this.ctx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new Ctx();
      this.master = this.ctx.createGain();
      this.master.gain.value = this._volume;
      this.preamp = this.ctx.createGain();
      this.preamp.gain.value = 1;
      this.compressor = this.ctx.createDynamicsCompressor();
      this.compressor.threshold.value = -18;
      this.compressor.knee.value = 12;
      this.compressor.ratio.value = 6;
      this.compressor.attack.value = 0.005;
      this.compressor.release.value = 0.12;
      // Sits after master (the listener's volume) so fading it never touches
      // the user's slider; 1 when idle.
      this.pauseGain = this.ctx.createGain();
      this.pauseGain.gain.value = 1;
      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 2048;
      // Leave headroom for peaks. The canvas supplies attack and release.
      this.analyser.minDecibels = -88;
      this.analyser.maxDecibels = -10;
      this.analyser.smoothingTimeConstant = 0.32;
      this.filters = BANDS.map((freq, index) => {
        const filter = this.ctx.createBiquadFilter();
        filter.type = index === 0 ? 'lowshelf' : index === BANDS.length - 1 ? 'highshelf' : 'peaking';
        filter.frequency.value = freq;
        filter.Q.value = 1.1;
        filter.gain.value = 0;
        return filter;
      });

      this.master.connect(this.pauseGain);
      let node = this.pauseGain;
      for (const filter of this.filters) {
        node.connect(filter);
        node = filter;
      }
      node.connect(this.analyser);
      this.analyser.connect(this.ctx.destination);
      this.applyAutoGain(this.autoGain !== false);
      this.applyGains();
    }

    // Each deck needs its own source node, created exactly once.
    this.decks.forEach((deck, index) => {
      if (deck.wired) return;
      deck.source = this.ctx.createMediaElementSource(deck.el);
      deck.gain = this.ctx.createGain();
      deck.gain.gain.value = index === this.active ? 1 : 0;
      deck.source.connect(deck.gain);
      deck.gain.connect(this.master);
      deck.wired = true;
    });

    if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
    return this.ctx;
  }

  /**
   * SPEC_05 §1: "Выравнивать громкость". On: pauseGain → preamp → compressor
   * → filters. Off: pauseGain → filters, so neither the compressor nor the
   * preamp stays in the audible path.
   */
  applyAutoGain(enabled) {
    this.autoGain = enabled !== false;
    if (!this.ctx || !this.pauseGain || !this.preamp || !this.compressor) return;
    this.pauseGain.disconnect();
    this.preamp.disconnect();
    this.compressor.disconnect();
    if (this.autoGain) {
      this.pauseGain.connect(this.preamp);
      this.preamp.connect(this.compressor);
      this.compressor.connect(this.filters[0]);
    } else {
      this.pauseGain.connect(this.filters[0]);
    }
  }

  applyGains() {
    if (!this.filters.length) return;
    const active = this.enabled ? 1 : 0;
    this.filters.forEach((filter, index) => {
      filter.gain.value = this.gains[index] * active;
    });
  }

  setEnabled(enabled) {
    this.enabled = enabled;
    this.ensureGraph();
    this.applyGains();
  }

  setGains(gains) {
    this.gains = gains.slice(0, BANDS.length).map(Number);
    this.ensureGraph();
    this.applyGains();
  }

  setPreset(name) {
    const preset = EQ_PRESETS[name] || EQ_PRESETS.flat;
    this.setGains(preset);
    return [...preset];
  }

  setVolume(value) {
    this._volume = Math.max(0, Math.min(1, value));
    this.muted = this._volume === 0;
    if (this.master) {
      this.master.gain.setValueAtTime(this._volume, this.ctx.currentTime);
    }
  }

  getVolume() {
    return this._volume;
  }

  /** Load a stream into the active deck, replacing whatever was there. */
  async load(url, { track } = {}) {
    this._loadId += 1; // a new stream earns the right to report its own end
    this._cancelPauseFade(true);
    const deck = this.decks[this.active];
    this.ensureGraph();
    this._resetDeckGain(deck, 1);
    deck.el.src = url;
    deck.el.load();
    this.currentTrack = track || null;
    await new Promise((resolve) => {
      const done = () => {
        deck.el.removeEventListener('loadedmetadata', done);
        deck.el.removeEventListener('error', done);
        resolve();
      };
      deck.el.addEventListener('loadedmetadata', done, { once: true });
      deck.el.addEventListener('error', done, { once: true });
    });
  }

  /**
   * Replace the source of the active deck without starting a new logical load.
   * Used when a partial download has finished: the duration becomes real, but
   * it is still the same track, so the "ended" counter must not be reset.
   */
  swapSource(url, { restoreTime = 0 } = {}) {
    const deck = this.decks[this.active];
    const wasPlaying = !deck.el.paused;
    deck.el.src = url;
    deck.el.load();
    return new Promise((resolve) => {
      const restore = () => {
        try {
          deck.el.currentTime = restoreTime;
        } catch { /* not seekable yet */ }
        if (wasPlaying) this.play().catch(() => {});
        resolve();
      };
      deck.el.addEventListener('loadedmetadata', restore, { once: true });
    });
  }

  async play() {
    this.ensureGraph();
    // Resume: take over whatever is left of a pause fade and ramp back up
    // without a click. A pending pause() will not pause after this call.
    if (!this._fading && this.pauseGain) {
      this._cancelPauseFade(false);
      if (this.settings?.smoothPause !== false) {
        this._rampPauseGain(1, 0.18);
      } else {
        this._restorePauseGain();
      }
    }
    // Resolves/rejects with the element's own promise: an AbortError from a
    // newer load reaches playTrack, which knows it is normal.
    const result = this.audio.play();
    // A rejected play (e.g. AbortError from a newer load) must not leave the
    // manual gain parked at 0 for the next successful start.
    if (result && typeof result.catch === 'function') {
      result.catch(() => {
        if (!this.fading) this._restorePauseGain();
      });
    }
    return result;
  }

  /** Keep the current value of pauseGain and drop any scheduled ramp. */
  _holdPauseGain() {
    if (!this.pauseGain) return null;
    const gain = this.pauseGain.gain;
    const now = this.ctx.currentTime;
    if (typeof gain.cancelAndHoldAtTime === 'function') {
      gain.cancelAndHoldAtTime(now);
    } else {
      gain.setValueAtTime(gain.value, now);
      gain.cancelScheduledValues(now);
    }
    return gain;
  }

  _rampPauseGain(target, seconds, token = ++this._pauseToken) {
    if (!this.pauseGain) return Promise.resolve();
    const gain = this._holdPauseGain();
    if (!gain) return Promise.resolve();
    const now = this.ctx.currentTime;
    gain.linearRampToValueAtTime(target, now + seconds);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this._pauseFade?.timer === timer) this._pauseFade = null;
        resolve();
      }, seconds * 1000);
      this._pauseFade = { timer, resolve, token };
    });
  }

  /** Drop a pending fade; optionally jump pauseGain back to 1. */
  _cancelPauseFade(restore = true) {
    this._pauseToken += 1;
    const fade = this._pauseFade;
    this._pauseFade = null;
    if (fade) {
      clearTimeout(fade.timer);
      fade.resolve();
    }
    if (restore) this._restorePauseGain();
  }

  _restorePauseGain() {
    if (!this.pauseGain || !this.ctx) return;
    const gain = this.pauseGain.gain;
    const now = this.ctx.currentTime;
    gain.cancelScheduledValues(now);
    gain.setValueAtTime(1, now);
  }

  async pause() {
    if (!this.audio) return;
    // Crossfade owns the deck gains and must not be disturbed by a manual
    // fade; just pause the element, as SPEC_05 §2 requires.
    if (this.fading) {
      this.audio.pause();
      return;
    }
    if (this.settings?.smoothPause === false) {
      this.audio.pause();
      return;
    }
    if (!this.pauseGain || this.audio.paused) {
      this.audio.pause();
      return;
    }
    const token = ++this._pauseToken;
    await this._rampPauseGain(0, 0.18, token);
    // A resume, load or another pause came in during the 180 ms ramp.
    if (token !== this._pauseToken || this.fading) return;
    this.audio.pause();
    if (this._pauseToken === token) this._restorePauseGain();
  }

  seek(seconds) {
    if (!Number.isFinite(seconds)) return;
    if (this.audio.ended && seconds === 0) this._endedAccepted = '';
    this.audio.currentTime = Math.max(0, seconds);
  }

  get currentTime() {
    return this.audio.currentTime || 0;
  }

  get duration() {
    return this.audio.duration || 0;
  }

  stop() {
    this._cancelPauseFade(true);
    this.audio.pause();
    this.audio.removeAttribute('src');
    this.audio.load();
  }

  // ------------------------------------------------------------- crossfade

  _resetDeckGain(deck, value) {
    if (!deck.gain || !this.ctx) return;
    deck.gain.gain.cancelScheduledValues(this.ctx.currentTime);
    deck.gain.gain.setValueAtTime(value, this.ctx.currentTime);
  }

  _ramp(deck, target, seconds) {
    if (!deck.gain || !this.ctx) return;
    const now = this.ctx.currentTime;
    deck.gain.gain.cancelScheduledValues(now);
    deck.gain.gain.setValueAtTime(deck.gain.gain.value, now);
    deck.gain.gain.linearRampToValueAtTime(target, now + seconds);
  }

  /**
   * Bring the next stream in while the current one is still playing.
   * `seconds` is the overlap; both decks ramp so the change is inaudible.
   */
  async crossfadeTo(url, seconds) {
    this.ensureGraph();
    // A manual pause fade has no business while the decks crossfade.
    this._cancelPauseFade(true);
    const overlap = Math.max(0.5, Math.min(12, Number(seconds) || 0));
    const outgoing = this.decks[this.active];
    const incoming = this.idleDeck;

    // Prepare the incoming deck silently.
    this._resetDeckGain(incoming, 0);
    incoming.el.src = url;
    incoming.el.load();
    try {
      await incoming.el.play();
    } catch (err) {
      this._resetDeckGain(outgoing, 1);
      throw err;
    }

    this._fading = true;
    this._loadId += 1; // the incoming deck starts a fresh logical load
    this.active = this.decks.indexOf(incoming);

    this._ramp(incoming, 1, overlap);
    this._ramp(outgoing, 0, overlap);

    return new Promise((resolve) => {
      clearTimeout(this._fadeTimer);
      this._fadeTimer = setTimeout(() => {
        this._finishCrossfade(outgoing);
        resolve();
      }, overlap * 1000);
    });
  }

  _finishCrossfade(outgoing) {
    this._fading = false;
    try {
      outgoing.el.pause();
      outgoing.el.removeAttribute('src');
      outgoing.el.load();
    } catch {
      /* already gone */
    }
    this._resetDeckGain(outgoing, 0);
    this.emit('state', 'playing');
  }

  /** True while an overlap is in progress, so callers do not start another. */
  get fading() {
    return this._fading;
  }

  levels(buffer) {
    if (!this.analyser) return null;
    this.analyser.getByteFrequencyData(buffer);
    return buffer;
  }
}

export { BANDS };
