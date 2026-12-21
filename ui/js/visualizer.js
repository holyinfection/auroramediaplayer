// The visualizer: one analyser tap, three places it can live.
//
//   mini    the player — a strip along the bottom of the mini player, and
//           optionally a wave over the artwork in the full player
//   edges   bands hugging the window edges, on any chosen side
//   center  a circle in the middle of the window, one layer or two
//
// Each type has a look: flat bars, a wave, or a layered wave (a second, softer
// copy drawn behind the first, rotating at its own speed so the two crests never
// line up).
//
// It only reads the spectrum of what is already playing, so it can never change
// what the listener hears. Every surface is a canvas with pointer-events off.
//
// Two rules kept throughout:
//   * the idle motion is a constant. Dragging the reaction slider changes how
//     hard a beat kicks, never how the visualizer drifts in silence — the centre
//     circle drifts 1.5x further than the strip and the edges;
//   * a beat punches up fast and comes back down fast. A slow release reads as a
//     sluggish meter rather than as a hit.

const TAU = Math.PI * 2;

export const VIZ_TYPES = ['mini', 'edges', 'center'];
export const VIZ_LOOKS = ['bars', 'wave', 'layered'];
export const VIZ_SIDES = ['top', 'right', 'bottom', 'left'];

// How much of the previous frame each raw band keeps. High smoothing here and a
// slow envelope together made every hit bleed into the next: the wave never
// visibly returned before the following beat. The envelope below now does the
// smoothing that matters, so the bands can follow the spectrum closely.
const SMOOTH = 0.45;
const FLOOR = 0.012;      // below this a bar is not drawn at all
const IDLE_AMP = 0.16;    // wave height in silence, before the per-type factor
const BARS = 72;
// A beat rises in about 40 ms and is gone in about 130 ms. Both matter: a hit
// that takes a while to arrive feels late, and one that lingers reads as a
// sluggish level meter instead of a punch. Measured on the envelope: peak at
// ~70 ms, back to a sixth of it ~140 ms later.
const ATTACK_S = 0.04;
const RELEASE_S = 0.08;

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function hexToRgb(hex) {
  const clean = String(hex || '').replace('#', '');
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean;
  if (full.length !== 6) return [224, 164, 94];
  const n = Number.parseInt(full, 16);
  if (Number.isNaN(n)) return [224, 164, 94];
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** Mix a colour towards white (t > 0) or black (t < 0). */
function shade(rgb, t) {
  const [r, g, b] = rgb;
  if (t >= 0) {
    return [
      Math.round(r + (255 - r) * t),
      Math.round(g + (255 - g) * t),
      Math.round(b + (255 - b) * t),
    ];
  }
  const k = 1 + t;
  return [Math.round(r * k), Math.round(g * k), Math.round(b * k)];
}

function rgba(rgb, alpha) {
  const [r, g, b] = rgb;
  return `rgba(${r}, ${g}, ${b}, ${clamp(alpha, 0, 1)})`;
}

/** Smooth 0 -> 1 ramp, used to fade a wave out towards a corner. */
function smoothstep(t) {
  const x = clamp(t, 0, 1);
  return x * x * (3 - 2 * x);
}

/** Fade window for the ends of an edge segment (first and last 8 %). */
const EDGE_FADE = 0.08;
function edgeWindow(t) {
  return Math.min(smoothstep(Math.min(1, t / EDGE_FADE)), smoothstep(Math.min(1, (1 - t) / EDGE_FADE)));
}

/**
 * Safe zones the edge visualizer must not paint over: the title bar with the
 * window buttons at the top, and breathing room at the other edges. Values come
 * from tokens.css (--safe-*), so CSS stays the single source of truth.
 */
function safeInsets() {
  const s = getComputedStyle(document.documentElement);
  return {
    top: parseFloat(s.getPropertyValue('--safe-top')) || 44,
    right: parseFloat(s.getPropertyValue('--safe-right')) || 12,
    bottom: parseFloat(s.getPropertyValue('--safe-bottom')) || 12,
    left: parseFloat(s.getPropertyValue('--safe-left')) || 12,
  };
}

export class Visualizer {
  /**
   * @param {{edge?: HTMLCanvasElement, mini?: HTMLCanvasElement, cover?: HTMLCanvasElement}} surfaces
   * @param {object} engine audio engine, read for `analyser` and `audio`
   */
  constructor(surfaces, engine) {
    this.surfaces = surfaces || {};
    this.engine = engine;

    this.levels = new Float32Array(BARS);
    this.bass = 0;
    this.mid = 0;
    this.high = 0;
    this.beat = 0;          // beat envelope: 0 at rest, 1 on a hit
    this.floorRef = 0;      // slow reference: the sustained body of the track
    this.punchRef = 0.02;   // how hard this track hits above that body
    this.phase = 0;
    this._hzPerBin = 0;     // cached width of one FFT bin, in Hz
    this._bins = 0;
    this.spin = 0;          // radians, the whole circle's travel
    this.spinSlow = 0;      // the back layer's own travel

    this.raf = 0;
    this.running = false;
    this.last = 0;
    this._ro = null;
    this._obsBody = null;

    this.color = [224, 164, 94];
    this.intensity = 1;
    this.opacity = 1;
    this.fill = true;
    this.enabled = true;
    this.type = 'edges';
    this.look = 'bars';
    this.layout = 'single';            // center only: single | multi
    this.sides = ['left', 'right'];
    this.edgeWidth = 0.10;             // fraction of the short side
    this.centerSize = 0.42;            // fraction of the short side, radius
    this.playerMini = true;            // player type: strip on the mini player
    this.playerCover = false;          // player type: wave on the full-player art
    this.idleAmp = IDLE_AMP;

    this._onResize = () => this.resize();
    this._onVisibility = () => this._applyVisibility();

    // Canvas sizes change not only on window resize but also when body.is-now /
    // hidden changes the layout. Observe the parent containers, not the window.
    if (typeof ResizeObserver !== 'undefined') {
      this._ro = new ResizeObserver(() => this.resize());
      const parents = [this.surfaces.edge, this.surfaces.mini, this.surfaces.cover]
        .filter(Boolean)
        .map((c) => c.parentElement || c);
      parents.forEach((p) => this._ro.observe(p));
    }
    window.addEventListener('resize', this._onResize);
    document.addEventListener('visibilitychange', this._onVisibility);

    // The full player toggles a class on <body>, not a size of the window:
    // refit (and clear the old frame when visualization is off) on that change.
    if (typeof MutationObserver !== 'undefined') {
      this._obsBody = new MutationObserver(() => {
        this.resize();
        if (!this.enabled) this.clear();
      });
      this._obsBody.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    }

    this.resize();
  }

  // ------------------------------------------------------------- settings
  setColor(hex) { this.color = hexToRgb(hex); }

  setIntensity(value) { this.intensity = clamp(Number(value) || 0, 0, 2); }

  setOpacity(value) { this.opacity = clamp(Number(value) ?? 1, 0, 1); }

  setFill(on) { this.fill = Boolean(on); }

  setType(type) {
    const next = VIZ_TYPES.includes(type) ? type : 'edges';
    if (next === this.type) return;
    this.type = next;
    // The circle drifts half again as far as the strip and the edges. This is a
    // property of the type, not of the reaction slider.
    this.idleAmp = IDLE_AMP * (this.type === 'center' ? 1.5 : 1);
    this._applyVisibility();
    this.clear();
  }

  setLook(look) {
    this.look = VIZ_LOOKS.includes(look) ? look : 'bars';
  }

  setLayout(layout) {
    this.layout = layout === 'multi' ? 'multi' : 'single';
  }

  setSides(sides) {
    const list = Array.isArray(sides) ? sides : String(sides || '').split(',');
    const clean = VIZ_SIDES.filter((side) => list.includes(side));
    this.sides = clean.length ? clean : ['left', 'right'];
  }

  setEdgeWidth(value) {
    // Percent of the short side. Kept small enough that all four sides can be
    // on at once without swallowing the window.
    const pct = clamp(Number(value) || 10, 2, 30);
    this.edgeWidth = pct / 100;
  }

  setCenterSize(value) {
    const pct = clamp(Number(value) || 42, 15, 100);
    this.centerSize = pct / 100;
  }

  /** Player type: which of its two places are switched on. */
  setPlayerMini(on) {
    this.playerMini = Boolean(on);
    this._applyVisibility();
  }

  setPlayerCover(on) {
    this.playerCover = Boolean(on);
    this._applyVisibility();
    document.body.classList.toggle('viz-cover-on', this.type === 'mini' && this.enabled && this.playerCover);
  }

  setEnabled(on) {
    this.enabled = Boolean(on);
    this._applyVisibility();
    if (this.enabled) this.start();
    else {
      this.stop();
      this.clear();
    }
  }

  /** One call from the app, so every setting lands in a single place. */
  configure(settings) {
    const s = settings || {};
    this.setColor(s.__color || '#e0a45e');
    this.setIntensity(s.vizIntensity ?? 1);
    this.setOpacity(s.vizOpacity ?? 1);
    this.setFill(s.vizFill !== false);
    this.setType(s.vizType || 'edges');
    this.setLook(s.vizLook || 'bars');
    this.setLayout(s.vizLayout || 'single');
    this.setSides(s.vizSides || ['left', 'right']);
    this.setEdgeWidth(s.vizEdgeWidth ?? 10);
    this.setCenterSize(s.vizCenterSize ?? 42);
    this.setPlayerMini(s.vizPlayerMini !== false);
    this.setPlayerCover(s.vizPlayerCover === true);
    this.setEnabled(s.vizEnabled !== false);
  }

  /** Which canvases belong to the active type, and the player's two places. */
  _applyVisibility() {
    const { edge, mini, cover } = this.surfaces;
    const on = this.enabled;
    if (edge) edge.hidden = !(on && (this.type === 'edges' || this.type === 'center'));
    if (mini) mini.hidden = !(on && this.type === 'mini' && this.playerMini);
    if (cover) cover.hidden = !(on && this.type === 'mini' && this.playerCover);
    // Scrim under the cover wave only while it is really on screen.
    document.body.classList.toggle('viz-cover-on', on && this.type === 'mini' && this.playerCover);
    // The hidden/visible flip changes the boxes at once; refit the buffers so
    // a canvas that just came back never draws into a stale (or 0x0) buffer.
    this.resize();
  }

  // ---------------------------------------------------------------- canvas
  /**
   * Fit every surface to its real box. A hidden or collapsed container gets a
   * 0x0 buffer, so no stale frame can keep painting over the track metadata
   * after the full player closes (notably with prefers-reduced-motion, where
   * CSS transitions never fire an intermediate resize).
   */
  resize() {
    for (const key of ['edge', 'mini', 'cover']) {
      const c = this.surfaces[key];
      if (!c) continue;
      const rect = c.getBoundingClientRect();
      const visible = rect.width > 2 && rect.height > 2
        && !c.hidden && (c.isConnected === false || getComputedStyle(c).display !== 'none');
      if (!visible) {
        if (c.width !== 0 || c.height !== 0) {
          c.width = 0;
          c.height = 0;
        }
        continue;
      }
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const w = Math.max(1, Math.round(rect.width * dpr));
      const h = Math.max(1, Math.round(rect.height * dpr));
      if (c.width !== w || c.height !== h) {
        c.width = w;
        c.height = h;
        // Never pin the CSS box in inline px: the CSS rules already give each
        // canvas its size (100vw/100vh, 100% strip, 100% cover); the buffer
        // alone follows the measured rect on every resize, and the context
        // transform below is refreshed even when only the pixel ratio moved.
      }
      const ctx = c.getContext('2d');
      if (ctx) ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
  }

  /** Make sure a canvas has a real buffer before drawing into it. */
  _fitted(canvas) {
    if (!canvas || canvas.hidden) return false;
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return false;
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    if (canvas.width !== Math.max(1, Math.round(rect.width * ratio))
      || canvas.height !== Math.max(1, Math.round(rect.height * ratio))) {
      this.resize();
    }
    return canvas.width > 0 && canvas.height > 0;
  }

  clear() {
    for (const key of ['edge', 'mini', 'cover']) {
      const c = this.surfaces[key];
      if (!c || !c.width) continue;
      const ctx = c.getContext('2d');
      if (!ctx) continue;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, c.width, c.height);
      const ratio = Math.min(2, window.devicePixelRatio || 1);
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    }
  }

  start() {
    if (this.running || !this.enabled) return;
    this.running = true;
    this.last = performance.now();
    this._frame();
  }

  stop() {
    this.running = false;
    cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  destroy() {
    this.stop();
    window.removeEventListener('resize', this._onResize);
    this.dispose();
  }

  /** Release every observer and listener; the instance must not be reused. */
  dispose() {
    if (this._ro) this._ro.disconnect();
    if (this._obsBody) this._obsBody.disconnect();
    this._ro = null;
    this._obsBody = null;
    window.removeEventListener('resize', this._onResize);
    document.removeEventListener('visibilitychange', this._onVisibility);
    this.stop();
    this.clear();
    document.body.classList.remove('viz-cover-on');
  }

  // ----------------------------------------------------------------- frame
  _frame() {
    if (!this.running) return;
    const now = performance.now();
    // Capped so a window dragged out of a stall does not jump the wave.
    const dt = Math.min(0.05, Math.max(0, (now - this.last) / 1000));
    this.last = now;
    this._draw(dt, now);
    this.raf = requestAnimationFrame(() => this._frame());
  }

  /**
   * Average of a slice of the spectrum, addressed in hertz.
   *
   * A Web Audio analyser spreads its bins linearly in frequency but the ear does
   * not hear that way: the bottom octave gets a handful of bins and the top
   * three are packed into hundreds. Picking bands as fractions of the bin count
   * therefore put "bass" up to 1.9 kHz — the bass drum shared a band with vocals
   * and snare, and only 3% of "high" carried any real music. Everything here is
   * in hertz now, and the bands are averaged with the width of each bin in mind.
   *
   * @param {Uint8Array} data spectrum from getByteFrequencyData
   * @param {number} from lowest frequency in the band, Hz
   * @param {number} to highest frequency in the band, Hz
   * @param {number} binHz width of one bin in Hz
   */
  static _bandHz(data, from, to, binHz) {
    if (!data || !data.length || !binHz) return 0;
    const start = Math.max(0, Math.floor(from / binHz));
    const end = Math.min(data.length, Math.max(start + 1, Math.ceil(to / binHz)));
    let sum = 0;
    for (let i = start; i < end; i += 1) sum += data[i] || 0;
    return sum / (end - start) / 255;
  }

  /** Hertz per bin for this analyser, recomputed only when it changes. */
  _binHz(analyser) {
    const rate = analyser?.context?.sampleRate || 48000;
    const size = analyser?.fftSize || 2048;
    const binHz = rate / size;
    if (binHz !== this._hzPerBin) {
      this._hzPerBin = binHz;
      this._bins = analyser?.frequencyBinCount || size / 2;
    }
    return binHz;
  }

  /** Spectrum at a position across the edge, 0..1, in hertz. */
  _at(data, u, quiet) {
    if (quiet || !data) return 0;
    const binHz = this._hzPerBin || 23.4;
    // The sweep runs from the kick up to the air band, logarithmically, because
    // a linear sweep across 17 kHz spends most of its length on cymbals while
    // the whole bass section — where the beat lives — is squeezed into the first
    // few percent of the strip.
    const U_MIN_HZ = 30;
    const U_MAX_HZ = 16000;
    const hz = U_MIN_HZ * (U_MAX_HZ / U_MIN_HZ) ** clamp(u, 0, 1);
    const width = hz * 0.28;   // a fraction of the band, so it widens with pitch
    return Visualizer._bandHz(data, hz, hz + width, binHz);
  }

  _draw(dt, now) {
    const analyser = this.engine?.analyser;
    const data = analyser ? new Uint8Array(analyser.frequencyBinCount) : null;
    if (analyser && data) analyser.getByteFrequencyData(data);
    const quiet = !data || !this.engine?.audio || this.engine.audio.paused;
    const binHz = this._binHz(analyser);

    // Three bands in hertz, each covering roughly one register of the music:
    // the kick and the bass line, then the body of the mix, then the air.
    const rawBass = quiet ? 0 : Visualizer._bandHz(data, 30, 160, binHz);
    const rawMid = quiet ? 0 : Visualizer._bandHz(data, 160, 2500, binHz);
    const rawHigh = quiet ? 0 : Visualizer._bandHz(data, 2500, 12000, binHz);
    this.bass = this.bass * SMOOTH + rawBass * (1 - SMOOTH);
    this.mid = this.mid * SMOOTH + rawMid * (1 - SMOOTH);
    this.high = this.high * SMOOTH + rawHigh * (1 - SMOOTH);

    // Bass dominates because that is what a beat is; the body gives the wave its
    // shape; the air only adds shimmer, since it carries little energy.
    const mix = this.bass * 0.66 + this.mid * 0.27 + this.high * 0.07;

    // Transient detection, not level detection.
    //
    // Measured across four tracks of one playlist, the raw mix never dropped
    // below 72% of its own peak on a loudly mastered song: the level barely
    // moves, so a visualizer driven by level sits pinned at maximum and looks
    // frozen. What does move on a beat is the *difference* from the recent
    // floor — the kick pushes the low end up for a moment and it falls back.
    //
    // `floorRef` follows the mix slowly downwards and quickly upwards, so it
    // tracks the sustained body of the track; the excess above it is the punch.
    if (mix > this.floorRef) this.floorRef += (mix - this.floorRef) * 0.02;
    else this.floorRef += (mix - this.floorRef) * 0.12;
    const excess = Math.max(0, mix - this.floorRef * 0.94);

    // Normalise the punch by how hard this track hits, so a compressed master
    // and a dynamic one both read well.
    if (excess > this.punchRef) this.punchRef += (excess - this.punchRef) * 0.3;
    else this.punchRef += (excess - this.punchRef) * 0.01;
    if (this.punchRef < 0.02) this.punchRef = 0.02;
    const raw = clamp((excess / this.punchRef) ** 1.25, 0, 1);
    // Asymmetric envelope. `0.88` smoothing on both sides made every hit bleed
    // into the next one, so the wave looked like it never came back down.
    const rate = raw > this.beat ? 1 - Math.exp(-dt / ATTACK_S) : 1 - Math.exp(-dt / RELEASE_S);
    this.beat += (raw - this.beat) * rate;
    if (this.beat < 0.002) this.beat = 0;
    const e = this.beat;

    // Travel speed barely depends on the music: the water has to keep moving in
    // silence, and a beat should not turn it into a strobe.
    const pace = 0.34 + e * 0.7;
    this.phase += dt * pace;
    this.spin += dt * (0.12 + e * 0.35);
    // The back layer runs at a different rate on purpose, so the two crests
    // drift apart instead of pulsing in lockstep.
    this.spinSlow += dt * (0.29 + e * 0.55);

    if (this.type === 'mini') this._drawPlayer(data, quiet, e);
    else if (this.type === 'center') this._drawCenter(data, quiet, e);
    else this._drawEdges(data, quiet, e);
  }

  // ------------------------------------------------------------- the wave
  /**
   * Height of the wave at u (0..1), returning roughly -1..1.
   *
   * The idle swell is a constant per type and is deliberately *not* multiplied
   * by the reaction slider: that slider is meant to change how hard a beat
   * kicks, and dragging it used to alter the calm motion too.
   *
   * Three sine terms at low frequencies, so the profile is a swell with a long
   * wavelength rather than a row of spikes.
   */
  _wave(u, data, quiet, e, detail = 1) {
    const t = u * TAU;
    const shape =
      Math.sin(t * 1.0 + this.phase * 0.9) * 0.55 +
      Math.sin(t * 2.3 - this.phase * 0.55) * 0.29 +
      Math.sin(t * 3.9 + this.phase * 1.25) * 0.16;
    const local = this._at(data, u, quiet);
    const jitter = local * Math.sin(t * 6.5 + this.phase * 2.2) * 0.22;
    const idle = this.idleAmp * detail;
    // Only this part answers the reaction slider, so at rest the shape is
    // identical at every setting.
    const kick = e * 0.95 * detail * this.intensity;
    return (shape + jitter) * (idle + kick);
  }

  /** The calm travelling profile the bars fall back to in silence. */
  _idle(u) {
    const t = u * TAU;
    return (
      0.55 +
      0.25 * Math.sin(t * 1.4 + this.phase * 0.8) +
      0.2 * Math.sin(t * 2.9 - this.phase * 0.5)
    );
  }

  // ---------------------------------------------------------- type: player
  _drawPlayer(data, quiet, e) {
    if (this.playerMini) this._drawMini(data, quiet, e);
    if (this.playerCover) this._drawCover(data, quiet, e);
  }

  _drawMini(data, quiet, e) {
    const canvas = this.surfaces.mini;
    const ctx = canvas?.getContext?.('2d');
    if (!ctx || !canvas || canvas.hidden) return;
    if (!this._fitted(canvas)) return;
    const rect = canvas.getBoundingClientRect();
    const w = rect.width;
    const h = rect.height;
    if (w < 2 || h < 2) return;
    ctx.clearRect(0, 0, w, h);
    // The trailing argument is the bar count, not a scale. Passing 1 here drew a
    // single bar at the left edge of the strip.
    if (this.look === 'bars') this._bars(ctx, w, h, data, quiet, 'bottom', this._barCount(w));
    else this._waveEdge(ctx, w, h, data, quiet, e, 'bottom');
  }

  // ----------------------------------------------------------- type: edges
  _drawEdges(data, quiet, e) {
    const canvas = this.surfaces.edge;
    const ctx = canvas?.getContext?.('2d');
    if (!ctx || !canvas) return;
    const rect = canvas.getBoundingClientRect();
    const w = rect.width;
    const h = rect.height;
    if (w < 2 || h < 2) return;
    ctx.clearRect(0, 0, w, h);
    // Draw inside the safe rectangle, never over the title bar (window
    // buttons) or the window borders: the bands are laid out relative to it.
    const inset = safeInsets();
    const iw = Math.max(2, w - inset.left - inset.right);
    const ih = Math.max(2, h - inset.top - inset.bottom);
    ctx.save();
    ctx.translate(inset.left, inset.top);
    for (const side of this.sides) {
      const span = side === 'top' || side === 'bottom' ? iw : ih;
      if (this.look === 'bars') this._bars(ctx, iw, ih, data, quiet, side, this._barCount(span));
      else this._waveEdge(ctx, iw, ih, data, quiet, e, side);
    }
    ctx.restore();
  }

  /**
   * How many bars fit across a span without leaving a gap between them.
   *
   * Fixed at 72, a full-width strip got 19 px per bar and drew 5 px of it: the
   * gaps were three times the bars and the strip looked like a dotted line. The
   * count now follows the span, so bars stay about 7 px apart anywhere.
   */
  _barCount(span) {
    return Math.round(clamp(span / 7.5, 20, 220));
  }

  /**
   * How far a side may run before it must stop, so two adjacent edges meet
   * instead of drawing over each other.
   *
   * The corner region belongs to whichever side is thicker perpendicular to it;
   * each side simply stops short of the neighbours. With the taper below the
   * join reads as one continuous L rather than two crossing bands.
   */
  _extent(w, h, side) {
    const thickness = this._thickness(w, h);
    const horizontal = side === 'top' || side === 'bottom';
    const span = horizontal ? w : h;
    // The strip is a standalone band: it has no neighbours, so it must run edge
    // to edge. Reserving corner space there left a visible gap at both ends.
    if (this.type === 'mini' || this._onCover) return { from: 0, to: span, span };
    const before = horizontal
      ? (this.sides.includes('left') ? thickness : 0)
      : (this.sides.includes('top') ? thickness : 0);
    const after = horizontal
      ? (this.sides.includes('right') ? thickness : 0)
      : (this.sides.includes('bottom') ? thickness : 0);
    return { from: before, to: Math.max(before + 1, span - after), span };
  }

  _thickness(w, h) {
    const short = Math.min(w, h);
    const band = clamp(short * this.edgeWidth, 12, short * 0.45);
    // At wide settings the top/right bands would swallow the header and the
    // action buttons; cap the visual thickness while keeping the setting.
    const onFrame = this.type === 'edges' && (this.sides.includes('top') || this.sides.includes('right'));
    if (onFrame && this.edgeWidth > 0.14) return Math.min(band, 56);
    return band;
  }

  /** Bars along one side. */
  _bars(ctx, w, h, data, quiet, side, count = BARS) {
    const base = this.color;
    const horizontal = side === 'top' || side === 'bottom';
    const { from, to } = this._extent(w, h, side);
    const span = Math.max(1, to - from);
    // In the strip the bars point up from the bottom edge, so their length
    // follows the strip's height rather than the edge thickness.
    const strip = this.type === 'mini' || this._onCover;
    const depth = strip ? h : this._thickness(w, h);
    const step = span / count;
    // Most of each slot is bar, a thin sliver is gap. The old `step - 1` left the
    // bars as isolated strokes with a wide empty lane between every pair.
    const barW = Math.max(1.5, Math.min(step * 0.66, strip ? 7 : 11));

    if (this.levels.length < count) this.levels = new Float32Array(count);

    for (let i = 0; i < count; i += 1) {
      const u = i / count;
      const rawLevel = quiet ? 0 : this._at(data, u, quiet);
      this.levels[i] = this.levels[i] * SMOOTH + rawLevel * (1 - SMOOTH);
      const level = this.levels[i];

      // At rest the bars ride the same slow swell as the wave, so the strip is
      // alive instead of a row of identical stubs — and that swell is the same
      // at every reaction setting.
      const idle = this.idleAmp * 2.6 * this._idle(u);
      const kick = level * 2.2 * this.intensity;
      const shown = clamp(idle + kick, 0, 1.6);
      if (shown < FLOOR) continue;
      // Fade the first and last 8 % of a standalone edge segment: with only
      // some sides on, the wave no longer ends in a hard vertical step.
      const window = this.type === 'mini' || this._onCover || this.type === 'center' || !this.sides || this.sides.length === 0
        ? 1
        : edgeWindow(count > 1 ? i / (count - 1) : 0.5);
      if (window <= 0.004) continue;

      const alpha = clamp(0.22 + shown * 0.85, 0, 1) * this.opacity * window;
      if (alpha < 0.004) continue;
      const length = Math.max(3, Math.min(depth, shown * depth)) * (strip ? 1 : 0.35 + 0.65 * window);
      const pos = from + i * step;

      const grad = horizontal
        ? ctx.createLinearGradient(0, side === 'top' ? 0 : h, 0, side === 'top' ? length : h - length)
        : ctx.createLinearGradient(side === 'left' ? 0 : w, 0, side === 'left' ? length : w - length, 0);
      grad.addColorStop(0, rgba(shade(base, 0.45), alpha));
      grad.addColorStop(0.35, rgba(base, alpha * 0.8));
      grad.addColorStop(1, rgba(base, alpha * 0.2));
      ctx.fillStyle = grad;

      ctx.beginPath();
      if (horizontal) {
        const y = side === 'top' ? 0 : h - length;
        ctx.roundRect(pos, y, barW, length, barW / 2);
      } else {
        const x = side === 'left' ? 0 : w - length;
        ctx.roundRect(x, pos, length, barW, barW / 2);
      }
      ctx.fill();
    }
  }

  /**
   * A wave running along one side, optionally filled back to the edge.
   *
   * `layered` draws it twice: a wide, soft copy behind and a crisp copy in
   * front, each with its own phase so the crests do not coincide.
   */
  _waveEdge(ctx, w, h, data, quiet, e, side) {
    if (this.look === 'layered') {
      this._waveOne(ctx, w, h, data, quiet, e, side, {
        alpha: 0.85, detail: 1.55, sharp: false, trail: this.spinSlow,
      });
      this._waveOne(ctx, w, h, data, quiet, e, side, {
        alpha: 1, detail: 1, sharp: true, trail: this.phase,
      });
    } else {
      this._waveOne(ctx, w, h, data, quiet, e, side, {
        alpha: 1, detail: 1, sharp: true, trail: this.phase,
      });
    }
  }

  _waveOne(ctx, w, h, data, quiet, e, side, opts) {
    const base = this.color;
    const horizontal = side === 'top' || side === 'bottom';
    const { from, to } = this._extent(w, h, side);
    const span = Math.max(2, to - from);
    const depth = this._thickness(w, h) * (opts.detail || 1);
    const taper = Math.min(80, span * 0.22);
    // Opacity only dims the ink. Intensity reaches the shape through _wave, so
    // the calm motion stays put when the slider moves.
    const k = this.opacity * opts.alpha;
    if (k < 0.004) return;

    const STEPS = 120;
    const points = [];
    for (let i = 0; i <= STEPS; i += 1) {
      const u = i / STEPS;
      const wave = this._wave(u, data, quiet, e, opts.detail);
      // Fade to the edge at both ends, which is what makes two neighbouring
      // sides join smoothly instead of meeting at a hard step. Edge segments
      // use the fixed 8 % window; the strip keeps its wider taper.
      const strip = this.type === 'mini' || this._onCover;
      const edgeFade = strip
        ? smoothstep((u * span) / taper) * smoothstep(((1 - u) * span) / taper)
        : edgeWindow(u);
      points.push([from + u * span, (0.5 + wave) * depth * edgeFade]);
    }

    ctx.save();
    // No ctx.filter: a filter clips to the path's bounding box, which stripped
    // exactly the soft spill that made the back layer visible.
    ctx.globalCompositeOperation = 'lighter';

    const gradFor = () => {
      const reach = depth * 1.6;
      if (horizontal) {
        const y0 = side === 'top' ? 0 : h;
        const y1 = side === 'top' ? reach : h - reach;
        const g = ctx.createLinearGradient(0, y0, 0, y1);
        g.addColorStop(0, rgba(shade(base, 0.4), 0.9 * k));
        g.addColorStop(0.35, rgba(base, 0.55 * k));
        g.addColorStop(1, rgba(base, 0));
        return g;
      }
      const x0 = side === 'left' ? 0 : w;
      const x1 = side === 'left' ? reach : w - reach;
      const g = ctx.createLinearGradient(x0, 0, x1, 0);
      g.addColorStop(0, rgba(shade(base, 0.4), 0.9 * k));
      g.addColorStop(0.35, rgba(base, 0.55 * k));
      g.addColorStop(1, rgba(base, 0));
      return g;
    };

    if (this.fill) {
      const grad = gradFor();
      ctx.beginPath();
      const edge = horizontal ? (side === 'top' ? 0 : h) : (side === 'left' ? 0 : w);
      if (horizontal) {
        ctx.moveTo(points[0][0], edge);
        for (const [p, reach] of points) ctx.lineTo(p, side === 'top' ? reach : h - reach);
        ctx.lineTo(points[points.length - 1][0], edge);
      } else {
        ctx.moveTo(edge, points[0][0]);
        for (const [p, reach] of points) ctx.lineTo(side === 'left' ? reach : w - reach, p);
        ctx.lineTo(edge, points[points.length - 1][0]);
      }
      ctx.closePath();
      ctx.fillStyle = grad;
      ctx.fill();
    }

    // The crest line: always drawn, because with `fill` off this is the whole
    // visualizer, and with it on this is what gives the wave a defined edge.
    ctx.beginPath();
    points.forEach(([p, reach], i) => {
      const a = horizontal ? p : (side === 'left' ? reach : w - reach);
      const b = horizontal ? (side === 'top' ? reach : h - reach) : p;
      if (i === 0) ctx.moveTo(a, b); else ctx.lineTo(a, b);
    });
    if (opts.sharp) {
      ctx.strokeStyle = rgba(shade(base, 0.55), 0.8 * k);
      ctx.lineWidth = 2.0;
      ctx.lineJoin = 'round';
      ctx.stroke();
    } else {
      // Soft layer: a few wide, faint passes instead of a blur filter, which
      // canvas would clip to the path's box and lose the spill.
      for (const [width, alpha] of [[30, 0.05], [18, 0.09], [9, 0.15]]) {
        ctx.strokeStyle = rgba(shade(base, 0.25), alpha * k);
        ctx.lineWidth = width;
        ctx.lineJoin = 'round';
        ctx.stroke();
      }
    }

    ctx.restore();
  }

  // ---------------------------------------------------------- type: center
  _drawCenter(data, quiet, e) {
    const canvas = this.surfaces.edge;
    const ctx = canvas?.getContext?.('2d');
    if (!ctx || !canvas) return;
    const rect = canvas.getBoundingClientRect();
    const w = rect.width;
    const h = rect.height;
    if (w < 2 || h < 2) return;
    ctx.clearRect(0, 0, w, h);

    const cx = w / 2;
    const cy = h / 2;
    const radius = Math.min(w, h) * this.centerSize * 0.5;

    // The pool behind everything, so the circle has somewhere to sit. Kept tight —
// at 1.9x the radius it washed the whole row list in colour and made the track
// titles harder to read.
    const pool = ctx.createRadialGradient(cx, cy, 0, cx, cy, radius * 1.35);
    pool.addColorStop(0, rgba(shade(this.color, 0.25), (0.07 + e * 0.08) * this.opacity));
    pool.addColorStop(0.6, rgba(this.color, (0.035 + e * 0.05) * this.opacity));
    pool.addColorStop(1, rgba(this.color, 0));
    ctx.fillStyle = pool;
    ctx.fillRect(0, 0, w, h);

    if (this.layout === 'multi') {
      // Behind: softer, wider, blurred, and turning at its own speed so its
      // crests never sit on the front layer's.
      this._ring(ctx, cx, cy, radius * 1.34, data, quiet, e, {
        spin: this.spinSlow, alpha: 0.95, detail: 1.9, sharp: false, k: 1.7,
      });
    }
    this._ring(ctx, cx, cy, radius, data, quiet, e, {
      spin: this.spin, alpha: 1, detail: 1, sharp: true, k: 1,
    });
  }

  _ring(ctx, cx, cy, radius, data, quiet, e, opts) {
    const base = this.color;
    const k = this.opacity * opts.alpha;
    if (k < 0.004) return;
    const STEPS = 200;
    const pts = [];
    for (let i = 0; i <= STEPS; i += 1) {
      const a = (i / STEPS) * TAU;
      // Position around the circle doubles as the position in the spectrum, so
      // lows and highs land on opposite sides of the ring.
      const u = (Math.sin(a + opts.spin) + 1) / 2;
      const wave = this._wave(u, data, quiet, e, opts.detail);
      // `sharp` layers use the raw wave; the soft one is rounded off, which is
      // what gives it a feathered, less defined border.
      const amp = opts.sharp ? wave : Math.tanh(wave * 0.85) * 0.82;
      const r = radius * (1 + amp * 0.36);
      const turn = a + opts.spin * 0.12;
      pts.push([cx + Math.cos(turn) * r, cy + Math.sin(turn) * r]);
    }

    ctx.save();
    ctx.globalCompositeOperation = 'lighter';

    ctx.beginPath();
    pts.forEach(([x, y], i) => { if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y); });
    ctx.closePath();

    if (this.fill) {
      // A real disc, filled to the wave boundary. Density builds towards the rim
      // so the shape reads as a body with an edge rather than a flat wash, and
      // the middle stays light enough that the track list under it is still
      // readable — the canvas sits over translucent glass, not over nothing.
      const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, radius * 1.06);
      if (opts.sharp) {
        g.addColorStop(0, rgba(shade(base, 0.15), 0.1 * k));
        g.addColorStop(0.55, rgba(base, 0.16 * k));
        g.addColorStop(0.88, rgba(base, 0.24 * k));
        g.addColorStop(1, rgba(shade(base, 0.2), 0.08 * k));
      } else {
        g.addColorStop(0, rgba(base, 0.1 * k));
        g.addColorStop(1, rgba(base, 0.02 * k));
      }
      ctx.fillStyle = g;
      ctx.fill();
    } else if (opts.sharp) {
      // Line only: the inside stays empty, which is the whole point of the mode.
      ctx.fillStyle = 'rgba(0, 0, 0, 0)';
      ctx.fill();
    }

    if (opts.sharp) {
      ctx.strokeStyle = rgba(shade(base, 0.6), 0.85 * k);
      ctx.lineWidth = 2.2;
      ctx.lineJoin = 'round';
      ctx.stroke();
    } else {
      // The soft layer is faked with stacked wide strokes instead of a blur
      // filter: each pass is wider and fainter, which spreads the colour outwards
      // the way a glow does.
      for (const [width, alpha] of [[46, 0.05], [28, 0.1], [15, 0.18]]) {
        ctx.strokeStyle = rgba(shade(base, 0.2), alpha * k);
        ctx.lineWidth = width;
        ctx.lineJoin = 'round';
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  // ------------------------------------------------- cover overlay (player)
  /**
   * The player type can also draw on the cover in the full player. It is a
   * separate canvas clipped to the artwork, so it scales with the cover rather
   * than with the window.
   */
  _drawCover(data, quiet, e) {
    const canvas = this.surfaces.cover;
    const ctx = canvas?.getContext?.('2d');
    if (!ctx || !canvas || canvas.hidden) return;
    // The artwork only gets a box when the full player opens, and the buffer was
    // sized while it was still closed. Refit here or the wave lands in a 1x1
    // canvas and never appears.
    if (!this._fitted(canvas)) return;
    const rect = canvas.getBoundingClientRect();
    const w = rect.width;
    const h = rect.height;
    if (w < 2 || h < 2) return;
    ctx.clearRect(0, 0, w, h);
    this._onCover = true;
    try {
      // The artwork is a small box (385 px), so the band thickness that reads
      // well on a 1400 px window is only a few pixels here and the wave nearly
      // vanishes. Scale it to the cover instead of to the window.
      const saved = this.edgeWidth;
      this.edgeWidth = clamp((h * 0.16) / Math.min(w, h), 0.06, 0.22);
      if (this.look === 'bars') this._bars(ctx, w, h, data, quiet, 'bottom', this._barCount(w));
      else this._waveEdge(ctx, w, h, data, quiet, e, 'bottom');
      this.edgeWidth = saved;
    } finally {
      this._onCover = false;
    }
  }
}

// Kept as an alias so an older import cannot break the page.
export { Visualizer as EdgeVisualizer };
