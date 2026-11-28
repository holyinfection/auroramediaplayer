// The window-edge visualizer.
//
// Two thin bands follow the left and right edges of the window and are lit by
// whatever is playing: one bar per frequency slice, drawn as a soft vertical
// column at the edge. It is an analyser tap, not a second audio path, so it
// cannot change what the listener hears.
//
// Drawn on a canvas that sits under everything else (z-index below the shell),
// sized to the window and re-fitted on resize. When nothing plays the bars
// settle to zero and the canvas empties, so there is no idle glow.

const COLS = 72;          // bars per side
const SMOOTH = 0.72;      // how much of the previous frame is kept
const FLOOR = 0.02;       // below this a bar is not drawn at all

function hexToRgb(hex) {
  const clean = String(hex || '').replace('#', '');
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean;
  if (full.length !== 6) return [224, 164, 94];
  const n = Number.parseInt(full, 16);
  if (Number.isNaN(n)) return [224, 164, 94];
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export class EdgeVisualizer {
  constructor(canvas, engine) {
    this.canvas = canvas;
    this.engine = engine;
    this.ctx = canvas?.getContext?.('2d') || null;
    this.levels = new Float32Array(COLS);
    this.raf = 0;
    this.running = false;
    this.color = [224, 164, 94];
    this.intensity = 1;
    this.enabled = true;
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

  setEnabled(on) {
    this.enabled = Boolean(on);
    if (this.canvas) this.canvas.hidden = !this.enabled;
    if (!this.enabled) {
      this.stop();
      this.clear();
    } else if (this.running) {
      // already looping; nothing to restart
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
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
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

  _draw() {
    const ctx = this.ctx;
    const canvas = this.canvas;
    if (!ctx || !canvas) return;
    const w = window.innerWidth;
    const h = window.innerHeight;

    const analyser = this.engine?.analyser;
    const data = analyser ? new Uint8Array(analyser.frequencyBinCount) : null;
    if (analyser && data) analyser.getByteFrequencyData(data);

    ctx.clearRect(0, 0, w, h);

    // Nothing playing: fade every bar out instead of leaving a frozen frame.
    const quiet = !data || !this.engine?.audio || this.engine.audio.paused;

    const [r, g, b] = this.color;
    // Bars fill the window height between the title bar and the player, so
    // they read as a band along the edge rather than decoration at the top.
    const top = 76;
    const bottom = h - 108;
    const span = Math.max(80, bottom - top);
    const step = span / COLS;
    const thickness = Math.max(3, Math.min(9, step - 1.6));

    for (let side = 0; side < 2; side += 1) {
      for (let i = 0; i < COLS; i += 1) {
        let value = 0;
        if (data) {
          // Low frequencies at the top, highs at the bottom; both edges get
          // the same curve so the two sides mirror each other.
          const bin = Math.floor((i / COLS) * (data.length * 0.55));
          value = (data[bin] || 0) / 255;
        }
        if (quiet) value = 0;
        // Smoothed so bars decay instead of flickering.
        this.levels[i] = this.levels[i] * SMOOTH + value * (1 - SMOOTH);
        const level = this.levels[i];
        if (level < FLOOR) continue;

        const alpha = Math.min(1, level * 1.45) * 0.7 * this.intensity;
        const length = 10 + level * 78 * this.intensity;
        const y = top + i * step;
        const barH = Math.max(2, Math.min(step - 1.6, thickness));
        const x = side === 0 ? 0 : w - length;

        // A gradient that dies out toward the middle keeps the edge lit and
        // the page clean.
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
        // Rounded only where the bar ends, so it dissolves into the edge.
        if (side === 0) {
          ctx.roundRect(0, y, length, barH, [0, radius, radius, 0]);
        } else {
          ctx.roundRect(w - length, y, length, barH, [radius, 0, 0, radius]);
        }
        ctx.fill();
      }
    }
  }

  destroy() {
    this.stop();
    window.removeEventListener('resize', this._onResize);
  }
}
