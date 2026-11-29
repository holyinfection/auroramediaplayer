// The visualizer: three looks for the same analyser tap.
//
// It only reads the spectrum of what is already playing, so it can never
// change what the listener hears.
//
//   bars    two bands of thin columns along the left and right window edges
//   center  one bloom in the middle of the window, like the Yandex player
//   fade    the four window edges lit as continuous gradients, no columns
//
// Drawn on a canvas under everything else (z-index below the shell), sized to
// the window and re-fitted on resize. When nothing plays the drawing settles to
// zero and the canvas empties, so there is no idle glow.

const BARS = 72;          // columns per side, in "bars" mode
const SMOOTH = 0.72;      // how much of the previous frame is kept
const FLOOR = 0.02;       // below this a bar is not drawn at all
const RING_COUNT = 3;     // concentric rings around the centre bloom

export const VIZ_MODES = ['bars', 'center', 'fade'];

function hexToRgb(hex) {
  const clean = String(hex || '').replace('#', '');
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean;
  if (full.length !== 6) return [224, 164, 94];
  const n = Number.parseInt(full, 16);
  if (Number.isNaN(n)) return [224, 164, 94];
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

export class EdgeVisualizer {
  constructor(canvas, engine) {
    this.canvas = canvas;
    this.engine = engine;
    this.ctx = canvas?.getContext?.('2d') || null;
    this.levels = new Float32Array(BARS);
    // Smoothed energy per band, shared by every mode so switching looks
    // continuous instead of jumping.
    this.bass = 0;
    this.mid = 0;
    this.high = 0;
    this.phase = 0;
    this.raf = 0;
    this.running = false;
    this.color = [224, 164, 94];
    this.intensity = 1;
    this.enabled = true;
    this.mode = 'bars';
    this._onResize = () => this.resize();
    if (canvas) {
      this.resize();
      window.addEventListener('resize', this._onResize);
    }
  }

  setColor(hex) {
    this.color = hexToRgb(hex);
  }

  setIntensity(value) {
    this.intensity = Math.max(0, Math.min(1.5, Number(value) || 0));
  }

  setMode(mode) {
    const next = VIZ_MODES.includes(mode) ? mode : 'bars';
    if (next === this.mode) return;
    this.mode = next;
    this.clear();
  }

  setEnabled(on) {
    this.enabled = Boolean(on);
    if (this.canvas) this.canvas.hidden = !this.enabled;
    if (!this.enabled) {
      this.stop();
      this.clear();
    }
  }

  resize() {
    const canvas = this.canvas;
    if (!canvas) return;
    const ratio = window.devicePixelRatio || 1;
    const w = window.innerWidth;
    const h = window.innerHeight;
    canvas.width = Math.round(w * ratio);
    canvas.height = Math.round(h * ratio);
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;
    if (this.ctx) this.ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  }

  clear() {
    const ctx = this.ctx;
    if (!ctx || !this.canvas) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    const ratio = window.devicePixelRatio || 1;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  }

  start() {
    if (this.running || !this.ctx || !this.enabled) return;
    this.running = true;
    this._frame();
  }

  stop() {
    this.running = false;
    cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  _frame() {
    if (!this.running) return;
    this._draw();
    this.raf = requestAnimationFrame(() => this._frame());
  }

  /** Average of a slice of the spectrum, 0..1. */
  static _band(data, from, to) {
    if (!data || !data.length) return 0;
    const start = Math.floor(from * data.length);
    const end = Math.max(start + 1, Math.floor(to * data.length));
    let sum = 0;
    for (let i = start; i < end; i += 1) sum += data[i] || 0;
    return sum / (end - start) / 255;
  }

  _draw() {
    const ctx = this.ctx;
    const canvas = this.canvas;
    if (!ctx || !canvas) return;
    const w = window.innerWidth;
    const h = window.innerHeight;

    const analyser = this.engine?.analyser;
    const data = analyser ? new Uint8Array(analyser.frequencyBinCount) : null;
    if (analyser && data) analyser.getByteFrequencyData(data);

    const quiet = !data || !this.engine?.audio || this.engine.audio.paused;

    // Three bands, smoothed. Even when quiet they decay rather than snap, so
    // the visual does not stop dead when playback pauses.
    const rawBass = quiet ? 0 : EdgeVisualizer._band(data, 0.0, 0.08);
    const rawMid = quiet ? 0 : EdgeVisualizer._band(data, 0.08, 0.4);
    const rawHigh = quiet ? 0 : EdgeVisualizer._band(data, 0.4, 0.85);
    this.bass = this.bass * SMOOTH + rawBass * (1 - SMOOTH);
    this.mid = this.mid * SMOOTH + rawMid * (1 - SMOOTH);
    this.high = this.high * SMOOTH + rawHigh * (1 - SMOOTH);
    this.phase += 0.008 + this.bass * 0.02;

    ctx.clearRect(0, 0, w, h);

    if (this.mode === 'center') this._drawCenter(ctx, w, h, data, quiet);
    else if (this.mode === 'fade') this._drawFade(ctx, w, h);
    else this._drawBars(ctx, w, h, data, quiet);
  }

  // ------------------------------------------------------------- mode: bars
  _drawBars(ctx, w, h, data, quiet) {
    const [r, g, b] = this.color;
    // Bars fill the window height between the title bar and the player, so
    // they read as a band along the edge rather than decoration at the top.
    const top = 76;
    const bottom = h - 108;
    const span = Math.max(80, bottom - top);
    const step = span / BARS;

    for (let side = 0; side < 2; side += 1) {
      for (let i = 0; i < BARS; i += 1) {
        let value = 0;
        if (data) {
          // Low frequencies at the top, highs at the bottom; both edges get
          // the same curve so the two sides mirror each other.
          const bin = Math.floor((i / BARS) * (data.length * 0.55));
          value = (data[bin] || 0) / 255;
        }
        if (quiet) value = 0;
        this.levels[i] = this.levels[i] * SMOOTH + value * (1 - SMOOTH);
        const level = this.levels[i];
        if (level < FLOOR) continue;

        const alpha = Math.min(1, level * 1.45) * 0.7 * this.intensity;
        const length = 10 + level * 78 * this.intensity;
        const y = top + i * step;
        const barH = Math.max(2, Math.min(step - 1.6, 9));
        const x = side === 0 ? 0 : w - length;

        const grad =
          side === 0
            ? ctx.createLinearGradient(0, 0, length, 0)
            : ctx.createLinearGradient(w, 0, w - length, 0);
        grad.addColorStop(0, `rgba(${r}, ${g}, ${b}, ${alpha})`);
        grad.addColorStop(0.55, `rgba(${r}, ${g}, ${b}, ${alpha * 0.5})`);
        grad.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);
        ctx.fillStyle = grad;

        const radius = barH / 2;
        ctx.beginPath();
        if (side === 0) ctx.roundRect(0, y, length, barH, [0, radius, radius, 0]);
        else ctx.roundRect(w - length, y, length, barH, [radius, 0, 0, radius]);
        ctx.fill();
      }
    }
  }

  // ----------------------------------------------------------- mode: center
  _drawCenter(ctx, w, h, data, quiet) {
    const [r, g, b] = this.color;
    const cx = w / 2;
    const cy = h / 2;
    const energy = clamp((this.bass * 0.6 + this.mid * 0.3 + this.high * 0.1) * 2.1, 0, 1);

    // A wide soft bloom behind the middle of the window. It is built from a
    // few stacked radial gradients rather than one so the core stays bright
    // while the falloff reaches the corners.
    const reach = Math.max(w, h) * (0.34 + energy * 0.22) * (0.8 + this.intensity * 0.2);
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';

    const core = ctx.createRadialGradient(cx, cy, 0, cx, cy, reach);
    core.addColorStop(0, `rgba(${r}, ${g}, ${b}, ${0.30 * energy * this.intensity})`);
    core.addColorStop(0.28, `rgba(${r}, ${g}, ${b}, ${0.18 * energy * this.intensity})`);
    core.addColorStop(0.65, `rgba(${r}, ${g}, ${b}, ${0.05 * energy * this.intensity})`);
    core.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);
    ctx.fillStyle = core;
    ctx.fillRect(0, 0, w, h);

    // Concentric rings that swell and thin with the bass, giving the bloom a
    // pulse instead of a flat glow. They are ellipses so they follow the
    // window shape rather than sitting as a perfect circle in the middle.
    for (let i = 0; i < RING_COUNT; i += 1) {
      const t = i / RING_COUNT;
      const drift = (this.phase * (0.6 + t * 0.9)) % 1;
      const radius = (0.16 + t * 0.22 + drift * 0.16 + energy * 0.1) * Math.max(w, h) * 0.62;
      const alpha = (0.055 + energy * 0.10) * (1 - drift) * this.intensity;
      if (alpha <= 0.001) continue;
      ctx.beginPath();
      ctx.ellipse(cx, cy, radius * 1.5, radius * 0.78, 0, 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(${r}, ${g}, ${b}, ${alpha})`;
      ctx.lineWidth = 1 + energy * 2.2;
      ctx.stroke();
    }

    // A horizon: a bright horizontal smear across the centre, which is what
    // makes the Yandex look read as "behind the content" rather than a blob.
    const smear = ctx.createLinearGradient(0, cy - h * 0.1, 0, cy + h * 0.1);
    smear.addColorStop(0, `rgba(${r}, ${g}, ${b}, 0)`);
    smear.addColorStop(0.5, `rgba(${r}, ${g}, ${b}, ${0.16 * energy * this.intensity})`);
    smear.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);
    ctx.fillStyle = smear;
    ctx.fillRect(0, cy - h * 0.1, w, h * 0.2);
    ctx.restore();
  }

  // ------------------------------------------------------------- mode: fade
  _drawFade(ctx, w, h) {
    const [r, g, b] = this.color;
    const k = this.intensity;
    // Each edge gets its own band of the spectrum and its own reach, so the
    // frame breathes asymmetrically instead of pulsing like one block.
    const top = clamp(this.high * 2.2, 0, 1);
    const bottom = clamp(this.bass * 2.2, 0, 1);
    const sides = clamp(this.mid * 2.0, 0, 1);

    ctx.save();
    ctx.globalCompositeOperation = 'lighter';

    // Continuous vertical fade from the top edge: no columns, one gradient.
    const reachTop = h * (0.16 + top * 0.30) * k;
    if (reachTop > 1) {
      const gTop = ctx.createLinearGradient(0, 0, 0, reachTop);
      gTop.addColorStop(0, `rgba(${r}, ${g}, ${b}, ${0.42 * top * k})`);
      gTop.addColorStop(0.35, `rgba(${r}, ${g}, ${b}, ${0.16 * top * k})`);
      gTop.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);
      ctx.fillStyle = gTop;
      ctx.fillRect(0, 0, w, reachTop);
    }

    const reachBottom = h * (0.20 + bottom * 0.34) * k;
    if (reachBottom > 1) {
      const gBottom = ctx.createLinearGradient(0, h, 0, h - reachBottom);
      gBottom.addColorStop(0, `rgba(${r}, ${g}, ${b}, ${0.46 * bottom * k})`);
      gBottom.addColorStop(0.4, `rgba(${r}, ${g}, ${b}, ${0.17 * bottom * k})`);
      gBottom.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);
      ctx.fillStyle = gBottom;
      ctx.fillRect(0, h - reachBottom, w, reachBottom);
    }

    const reachSide = w * (0.10 + sides * 0.20) * k;
    if (reachSide > 1) {
      const gLeft = ctx.createLinearGradient(0, 0, reachSide, 0);
      gLeft.addColorStop(0, `rgba(${r}, ${g}, ${b}, ${0.34 * sides * k})`);
      gLeft.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);
      ctx.fillStyle = gLeft;
      ctx.fillRect(0, 0, reachSide, h);

      const gRight = ctx.createLinearGradient(w, 0, w - reachSide, 0);
      gRight.addColorStop(0, `rgba(${r}, ${g}, ${b}, ${0.34 * sides * k})`);
      gRight.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);
      ctx.fillStyle = gRight;
      ctx.fillRect(w - reachSide, 0, reachSide, h);
    }

    // Corner curls: two diagonal gradients so the frame does not end in four
    // hard lines where the edges meet.
    const corner = Math.min(w, h) * (0.18 + this.mid * 0.16) * k;
    const corners = [
      [0, 0],
      [w, 0],
      [0, h],
      [w, h],
    ];
    for (const [ox, oy] of corners) {
      const grad = ctx.createRadialGradient(ox, oy, 0, ox, oy, corner * 1.6);
      grad.addColorStop(0, `rgba(${r}, ${g}, ${b}, ${0.3 * sides * k})`);
      grad.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(ox, oy, corner * 1.6, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  destroy() {
    this.stop();
    window.removeEventListener('resize', this._onResize);
  }
}