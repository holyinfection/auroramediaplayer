// Matrix audit: every skin x theme x view. Checks overflow, contrast and
// element presence. Replaces eyeballing screenshots.

import { chromium } from 'playwright';

const url = process.argv[2] || 'http://127.0.0.1:8801/';
const browser = await chromium.launch({ args: ['--disable-gpu'] });
const page = await browser.newPage({ viewport: { width: 1360, height: 880 } });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e.message)));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

await page.goto(url, { waitUntil: 'networkidle' });
await page.waitForTimeout(700);

const combos = [];
for (const skin of ['standard', 'glass']) {
  for (const theme of ['dark', 'light', 'gradient']) {
    combos.push([skin, theme]);
  }
}
const views = ['now', 'search', 'likes', 'playlists', 'settings'];

const results = [];
for (const [skin, theme] of combos) {
  for (const view of views) {
    const r = await page.evaluate(async ({ skin, theme, view }) => {
      document.body.dataset.skin = skin;
      document.body.dataset.theme = theme;
      document.querySelectorAll('.view').forEach((v) => { v.hidden = v.dataset.view !== view; });
      // theme changes animate colours; measuring mid-transition reports the
      // previous theme's values
      await new Promise((resolve) => setTimeout(resolve, 450));

      // Chromium serialises color-mix() as color(srgb ...), which a plain
      // rgb() regex silently drops and turns into "black background".
      const parse = (c) => {
        if (!c) return null;
        const rgb = c.match(/rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)/);
        if (rgb) return { r: +rgb[1], g: +rgb[2], b: +rgb[3], a: rgb[4] === undefined ? 1 : +rgb[4] };
        const srgb = c.match(/color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\)/);
        if (srgb) {
          return {
            r: +srgb[1] * 255, g: +srgb[2] * 255, b: +srgb[3] * 255,
            a: srgb[4] === undefined ? 1 : +srgb[4],
          };
        }
        if (c === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };
        return null;
      };
      const lum = ({ r, g, b }) => {
        const f = (v) => {
          const s = v / 255;
          return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
        };
        return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
      };
      const blend = (t, b) => ({
        r: t.r * t.a + b.r * (1 - t.a),
        g: t.g * t.a + b.g * (1 - t.a),
        b: t.b * t.a + b.b * (1 - t.a),
        a: 1,
      });
      const bgOf = (node) => {
        const layers = [];
        let el = node;
        while (el) {
          const bg = parse(getComputedStyle(el).backgroundColor);
          if (bg && bg.a > 0.001) {
            layers.push(bg);
            if (bg.a >= 0.999) break;
          }
          el = el.parentElement;
        }
        let base = layers.length && layers[layers.length - 1].a >= 0.999
          ? layers[layers.length - 1]
          : { r: 12, g: 12, b: 12, a: 1 };
        for (let i = layers.length - 2; i >= 0; i -= 1) base = blend(layers[i], base);
        return base;
      };
      const ratio = (a, b) => {
        const la = lum(a), lb = lum(b);
        const hi = Math.max(la, lb), lo = Math.min(la, lb);
        return (hi + 0.05) / (lo + 0.05);
      };

      const samples = [...document.querySelectorAll(
        '.view:not([hidden]) .page-title, .view:not([hidden]) .hint, ' +
        '.sidebar .nav__item, .sidebar .section__label, .player__title, .player__artist, ' +
        '.field__label, .field__hint, .seg, .btn'
      )].filter((n) => {
        const cs = getComputedStyle(n);
        const r = n.getBoundingClientRect();
        return cs.visibility !== 'hidden' && r.width > 0 && r.height > 0;
      }).slice(0, 24);

      const worst = [];
      for (const node of samples) {
        const fg = parse(getComputedStyle(node).color);
        if (!fg) continue;
        const bg = bgOf(node);
        worst.push({
          text: (node.textContent || '').trim().slice(0, 22),
          ratio: Number(ratio(fg, bg).toFixed(2)),
          size: parseFloat(getComputedStyle(node).fontSize),
        });
      }
      worst.sort((a, b) => a.ratio - b.ratio);

      return {
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        overflowBy: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        visibleView: document.querySelector('.view:not([hidden])')?.dataset.view,
        lowest: worst.slice(0, 3),
        count: worst.length,
      };
    }, { skin, theme, view });

    const fails = r.lowest.filter((s) => (s.size >= 18 ? s.ratio < 3 : s.ratio < 4.5));
    results.push({ skin, theme, view, overflow: r.overflowBy, visible: r.visibleView, fails, sample: r.lowest[0] });
  }
}

const problems = results.filter((r) => r.overflow > 0 || r.fails.length || r.visible === undefined);
console.log(JSON.stringify({
  total: results.length,
  problemCount: problems.length,
  problems,
  errors: [...new Set(errors)].slice(0, 10),
}, null, 2));

await browser.close();