// All four views share one read-only analyser and a smoothed log spectrum.
// Audio routing and the gain of the playing track never depend on the canvas.
const TAU = Math.PI * 2;

export const VIZ_TYPES = ['mini', 'edges', 'center', 'ribbon'];
export const VIZ_LOOKS = ['bars', 'wave', 'layered'];
export const VIZ_SIDES = ['top', 'right', 'bottom', 'left'];

const BANDS = 64;
const STRANDS = 11;

// Time constants in seconds, independent of the display refresh rate.
function follow(previous, target, dt, attack = 0.07, release = 0.22) {
  const tau = target > previous ? attack : release;
  return previous + (target - previous) * (1 - Math.exp(-dt / tau));
}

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
   * @param {{edge?: HTMLCanvasElement, ribbon?: HTMLCanvasElement, mini?: HTMLCanvasElement, cover?: HTMLCanvasElement}} surfaces
   * @param {object} engine audio engine, read for `analyser` and `audio`
   */
  constructor(surfaces, engine) {
    this.surfaces = surfaces || {};
    this.engine = engine;

    this.levels = new Float32Array(BANDS);
    this.spectrum = new Uint8Array(0);
    this.bass = 0;
    this.mid = 0;
    this.high = 0;
    this.beat = 0;
    this.average = 0;
    this.phase = 0;
    this.energy = 0;
    this.samples = new Float32Array(0);
    this.loudness = 0;
    this.reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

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

    this._onResize = () => this.resize();
    this._onVisibility = () => this._applyVisibility();

    // Canvas sizes change not only on window resize but also when body.is-now /
    // hidden changes the layout. Observe the parent containers, not the window.
    if (typeof ResizeObserver !== 'undefined') {
      this._ro = new ResizeObserver(() => this.resize());
      const parents = Object.values(this.surfaces)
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
    const { edge, mini, cover, ribbon } = this.surfaces;
    const on = this.enabled;
    if (ribbon) ribbon.hidden = !(on && this.type === 'ribbon');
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
    this.insets = safeInsets();
    this.dirty = true;
    for (const c of Object.values(this.surfaces)) {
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
    this.dirty = true;
    for (const c of Object.values(this.surfaces)) {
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
    this._draw(dt);
    this.raf = requestAnimationFrame(() => this._frame());
  }

  // Sample the spectrum once per frame. Sharing the envelope across surfaces
  // keeps left/right edges in sync and avoids multiplying attack by side count.
  _analyse(dt, analyser, paused) {
    let rms = 0;
    if (!paused) {
      // Measure transients on the same post-EQ signal as the spectrum.
      if (this.samples.length !== analyser.fftSize) this.samples = new Float32Array(analyser.fftSize);
      analyser.getFloatTimeDomainData(this.samples);
      for (const sample of this.samples) rms += sample * sample;
      rms = Math.sqrt(rms / this.samples.length);
      if (this.spectrum.length !== analyser.frequencyBinCount) {
        this.spectrum = new Uint8Array(analyser.frequencyBinCount);
      }
      analyser.getByteFrequencyData(this.spectrum);
    }
    this.loudness = follow(this.loudness, Math.tanh(6 * rms), dt, 0.025, 0.15);
    const bins = this.spectrum;
    const hz = (analyser?.context?.sampleRate || 48000) / (analyser?.fftSize || 2048);
    let peak = 0;
    let bass = 0;
    let mid = 0;
    let high = 0;
    for (let i = 0; i < BANDS; i++) {
      const freq = 32 * 500 ** (i / (BANDS - 1));
      const first = Math.max(1, Math.floor(freq * 0.9 / hz));
      const end = Math.min(bins.length, Math.max(first + 1, Math.ceil(freq * 1.1 / hz)));
      let sum = 0;
      if (!paused) {
        for (let j = first; j < end; j++) sum += bins[j] * bins[j];
      }
      const raw = Math.sqrt(sum / Math.max(1, end - first)) / 255;
      const level = follow(this.levels[i], raw, dt);
      this.levels[i] = level;
      peak = Math.max(peak, level);
      if (i < 16) bass += level / 16;
      else if (i < 44) mid += level / 28;
      else high += level / 20;
    }
    this.bass = bass;
    this.mid = mid;
    this.high = high;
    const level = 0.30 * bass + 0.2 * mid + 0.1 * high + 0.4 * this.loudness;
    this.average = follow(this.average, level, dt, 0.5, 0.8);
    this.beat = follow(this.beat, Math.max(0, level - this.average), dt, 0.045, 0.18);
    this.energy = Math.min(1, level + 0.3 * peak + 1.3 * this.beat);
    if (!this.reducedMotion.matches) this.phase += dt * (0.55 + this.beat * 1.8) * Math.min(1, this.energy * 5);
  }

  _draw(dt) {
    const analyser = this.engine?.analyser;
    const paused = !analyser || !this.engine?.audio || this.engine.audio.paused;
    if (paused && this.energy < 0.002 && !this.dirty) return;
    this._analyse(dt, analyser, paused);
    this.dirty = false;
    const { edge, mini, cover, ribbon } = this.surfaces;
    if (this.type === 'ribbon') this._paint(ribbon, this._ribbon);
    else if (this.type === 'center') this._paint(edge, this._center);
    else if (this.type === 'edges') this._paint(edge, this._edges);
    else {
      if (this.playerMini) this._paint(mini, this._player);
      if (this.playerCover) this._paint(cover, this._player);
    }
  }

  _paint(canvas, draw) {
    if (!this._fitted(canvas)) return;
    const ctx = canvas.getContext('2d');
    const { width, height } = canvas.getBoundingClientRect();
    ctx.clearRect(0, 0, width, height);
    if (!this.opacity) return;
    ctx.save();
    ctx.globalAlpha = this.opacity;
    draw.call(this, ctx, width, height, canvas);
    ctx.restore();
  }

  // Eleven strands trace a broad contour. The separation
  // changes sign at the crossings, folding the ribbon without any FFT spikes.
  _ribbon(ctx, w, h) {
    const t = this.phase;
    const response = Math.tanh(this.energy * this.intensity * 1.6);
    const reach = h * (0.17 + 0.30 * response);
    const steps = Math.ceil(w / 5);
    const ink = ctx.createLinearGradient(0, 0, w, 0);
    const light = document.body.dataset.theme === 'light';
    const color = shade(this.color, light ? -0.22 : 0.24);
    ink.addColorStop(0, rgba(color, 0));
    ink.addColorStop(0.12, rgba(color, 1));
    ink.addColorStop(0.88, rgba(color, 1));
    ink.addColorStop(1, rgba(color, 0));
    ctx.strokeStyle = ink;
    ctx.lineWidth = 1.15;
    ctx.lineJoin = 'round';
    const bass = this.bass * this.intensity;
    const mid = this.mid * this.intensity;
    const air = this.high * this.intensity;
    for (let i = 0; i < STRANDS; i++) {
      const v = 2 * i / (STRANDS - 1) - 1;
      ctx.globalAlpha = this.opacity * (0.35 + 0.44 * response) * (1 - 0.38 * Math.abs(v));
      ctx.beginPath();
      for (let j = 0; j <= steps; j++) {
        const u = j / steps;
        const x = u * TAU;
        const taper = Math.sin(Math.PI * u) ** 0.65;
        const fold = Math.sin(1.65 * x - t + 0.45 * bass + 0.48 * v);
        const spine = 0.40 * Math.sin(2.2 * x + 0.8 * t + v * 0.7 + mid * 0.35)
          + 0.19 * Math.cos(3.1 * x - t * 0.6 + v + air * 0.4);
        const y = h / 2 + reach * taper * (spine + 0.58 * v * fold);
        ctx.lineTo(u * w, y);
      }
      ctx.stroke();
    }
  }

  _center(ctx, w, h) {
    const multi = this.layout === 'multi';
    // Anchor the halo to the artwork, or to the usable content area.
    const art = document.querySelector('.is-now .artifact__cover')?.getBoundingClientRect();
    const rail = document.querySelector('.sidebar')?.getBoundingClientRect().right || 0;
    const floor = document.querySelector('.player')?.offsetHeight || 0;
    const radius = art?.width ? art.width * (0.50 + this.centerSize * 0.4)
      : Math.min(w - rail, h - floor) * this.centerSize * (multi ? 0.53 : 0.64);
    ctx.translate(art?.width ? art.x + art.width / 2 : (w + rail) / 2,
      art?.height ? art.y + art.height / 2 : (h - floor + this.insets.top) / 2);
    const amount = Math.tanh(this.energy * this.intensity);
    for (let layer = multi ? 1 : 0; layer >= 0; layer--) {
      const t = this.phase * (layer ? -0.7 : 1);
      const size = radius * (layer ? 1.14 : 1) * (0.94 + amount * 0.09 + this.beat * 0.14);
      ctx.beginPath();
      // Whole harmonics keep the join smooth through the full rotation.
      for (let i = 0; i < 240; i++) {
        const a = i * TAU / 240;
        const shape = 0.65 * Math.cos(3 * a + t) + 0.35 * Math.sin(5 * a - t);
        const spectrum = this._levelAt((1 - Math.cos(a)) / 2);
        const r = size * (1 + shape * 0.09 * amount + spectrum * 0.12);
        ctx.lineTo(Math.cos(a) * r, Math.sin(a) * r);
      }
      ctx.closePath();
      if (this.fill) {
        ctx.fillStyle = rgba(this.color, layer ? 0.035 : 0.07);
        ctx.fill();
      }
      ctx.strokeStyle = rgba(this.color, (layer ? 0.16 : 0.30) + amount * 0.26);
      ctx.lineWidth = layer ? 1 : 1.6;
      ctx.stroke();
    }
  }

  _player(ctx, w, h, canvas) {
    const mini = canvas === this.surfaces.mini;
    ctx.translate(0, h);
    ctx.scale(1, -1);
    this._band(ctx, w, mini ? h : h * 0.17, mini);
  }

  _edges(ctx, w, h) {
    const { left, right, top } = this.insets;
    const bottom = this.insets.bottom + (document.querySelector('.player')?.offsetHeight || 0);
    ctx.translate(left, top);
    w -= left + right;
    h -= top + bottom;
    const depth = Math.min(w, h) * this.edgeWidth * 0.85;
    // Local x runs along the edge; positive y always points into the window.
    for (const side of this.sides) {
      ctx.save();
      if (side === 'bottom') ctx.transform(1, 0, 0, -1, 0, h);
      if (side === 'left') ctx.transform(0, 1, 1, 0, 0, 0);
      if (side === 'right') ctx.transform(0, 1, -1, 0, w, 0);
      const horizontal = side === 'top' || side === 'bottom';
      this._band(ctx, horizontal ? w : h, depth, false);
      ctx.restore();
    }
  }

  // Interpolate a moving average of nearby frequencies to avoid jagged peaks.
  _levelAt(u) {
    const f = u * (BANDS - 1);
    const i = Math.floor(f);
    const l = this.levels;
    const a = l[Math.max(0, i - 1)] + l[i] * 2 + l[Math.min(BANDS - 1, i + 1)];
    const b = l[i] + l[Math.min(BANDS - 1, i + 1)] * 2 + l[Math.min(BANDS - 1, i + 2)];
    return Math.tanh((a + (b - a) * (f - i)) * this.intensity * 0.42);
  }

  _band(ctx, span, depth, mini) {
    if (span < 2 || depth < 1) return;
    if (this.look === 'bars') {
      const count = Math.max(2, Math.round(span / (mini ? 6 : 9)));
      const step = span / count;
      const width = step * 0.52;
      ctx.fillStyle = rgba(this.color, mini ? 0.84 : 0.52);
      ctx.beginPath();
      for (let i = 0; i < count; i++) {
        const u = i / (count - 1);
        const height = depth * this._levelAt(u) * (0.65 + this.loudness * 0.55) * edgeWindow(u);
        if (height < 0.6) continue;
        ctx.roundRect(step * (i + 0.24), 0, width, height, width / 2);
      }
      ctx.fill();
      return;
    }
    const response = Math.tanh(this.energy * this.intensity * 1.5);
    for (let layer = this.look === 'layered' ? 1 : 0; layer >= 0; layer--) {
      const t = layer ? -this.phase * 0.75 + 1.6 : this.phase;
      const steps = Math.ceil(span / 6);
      ctx.beginPath();
      for (let i = 0; i <= steps; i++) {
        const u = i / steps;
        const a = u * TAU;
        const swell = 0.28 + 0.15 * Math.sin(1.8 * a + t) + 0.1 * Math.cos(3 * a - t)
          + 0.52 * this._levelAt(layer ? 1 - u : u);
        ctx.lineTo(span * u, depth * edgeWindow(u) * swell * (0.12 + 0.88 * response));
      }
      ctx.lineWidth = mini ? 1 : 1.5;
      ctx.strokeStyle = rgba(this.color, layer ? 0.32 : 0.72);
      ctx.stroke();
      if (this.fill) {
        ctx.fillStyle = rgba(this.color, layer ? 0.09 : 0.22);
        ctx.fill();
      }
    }
  }
}

export { Visualizer as EdgeVisualizer };
