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
    this.analyser = null;
    this.gains = [...EQ_PRESETS.flat];
    this.enabled = false;
    this.muted = false;
    this._volume = 0.8;
    this._handlers = {};
    this._fading = false;
    this._fadeTimer = null;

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
    (this._handlers[event] || []).forEach((fn) => {
      try {
        fn(payload);
      } catch (err) {
        console.error(err);
      }
    });
  }

  bind() {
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
      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 2048;
      this.analyser.smoothingTimeConstant = 0.82;
      this.filters = BANDS.map((freq, index) => {
        const filter = this.ctx.createBiquadFilter();
        filter.type = index === 0 ? 'lowshelf' : index === BANDS.length - 1 ? 'highshelf' : 'peaking';
        filter.frequency.value = freq;
        filter.Q.value = 1.1;
        filter.gain.value = 0;
        return filter;
      });

      this.master.connect(this.preamp);
      let node = this.preamp;
      for (const filter of this.filters) {
        node.connect(filter);
        node = filter;
      }
      node.connect(this.analyser);
      this.analyser.connect(this.ctx.destination);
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
  async load(url) {
    const deck = this.decks[this.active];
    this._resetDeckGain(deck, 1);
    deck.el.src = url;
    deck.el.load();
  }

  async play() {
    this.ensureGraph();
    return this.audio.play();
  }

  pause() {
    this.audio.pause();
  }

  seek(seconds) {
    if (Number.isFinite(seconds)) this.audio.currentTime = Math.max(0, seconds);
  }

  get currentTime() {
    return this.audio.currentTime || 0;
  }

  get duration() {
    return this.audio.duration || 0;
  }

  stop() {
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
