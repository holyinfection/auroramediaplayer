// Layout audit against the live Electron window.
// Reads geometry, overflow, contrast and visibility instead of eyeballing.
// usage: node tools/audit.mjs

import { chromium } from 'playwright';

const browser = await chromium.connectOverCDP('http://127.0.0.1:9222');
const pages = browser.contexts().flatMap((c) => c.pages());
const page = pages.find((p) => p.url().includes('127.0.0.1')) || pages[0];

await page.waitForTimeout(1200);

const report = await page.evaluate(() => {
  const out = {};

  // 1. nobody may scroll sideways
  out.overflowX = {
    docScrollWidth: document.documentElement.scrollWidth,
    docClientWidth: document.documentElement.clientWidth,
    mainScrollWidth: document.querySelector('.main')?.scrollWidth,
    mainClientWidth: document.querySelector('.main')?.clientWidth,
  };

  // 2. key regions must exist with real size
  const regions = [
    '.sidebar', '.main', '.player', '.titlebar',
    '[data-stage]', '.deck', '.stage__intro', '.player__center',
  ];
  out.regions = {};
  for (const sel of regions) {
    const node = document.querySelector(sel);
    if (!node) { out.regions[sel] = 'MISSING'; continue; }
    const r = node.getBoundingClientRect();
    out.regions[sel] = {
      w: Math.round(r.width), h: Math.round(r.height),
      x: Math.round(r.x), y: Math.round(r.y),
    };
  }

  // 3. hidden things stay hidden
  out.hidden = {
    modals: [...document.querySelectorAll('.modal')].map((m) => ({
      id: m.dataset.modal, hidden: m.hidden, display: getComputedStyle(m).display,
    })),
    eqDrawer: (() => {
      const n = document.querySelector('[data-eq-drawer]');
      return n ? { hidden: n.hidden, display: getComputedStyle(n).display } : 'MISSING';
    })(),
    lyricsState: (() => {
      const n = document.querySelector('[data-lyrics-state]');
      return n ? { hidden: n.hidden, display: getComputedStyle(n).display } : 'MISSING';
    })(),
    viewsVisible: [...document.querySelectorAll('.view')]
      .filter((v) => !v.hidden).map((v) => v.dataset.view),
  };

  // 4. contrast of main text on its actual background
  const parse = (c) => {
    const m = c.match(/rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?/);
    return m ? { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] } : null;
  };
  const lum = ({ r, g, b }) => {
    const f = (v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const ratio = (a, b) => {
    const la = lum(a), lb = lum(b);
    const hi = Math.max(la, lb), lo = Math.min(la, lb);
    return (hi + 0.05) / (lo + 0.05);
  };
  // Composite rgba layers down the tree until the stack becomes opaque.
  // Treating rgba(...,0.16) as if it were solid gives false contrast hits.
  const blend = (top, bottom) => ({
    r: top.r * top.a + bottom.r * (1 - top.a),
    g: top.g * top.a + bottom.g * (1 - top.a),
    b: top.b * top.a + bottom.b * (1 - top.a),
    a: 1,
  });
  const effectiveBg = (node) => {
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
  const targets = [
    ['stage title', '.stage__title'],
    ['stage lead', '.stage__lead'],
    ['nav item', '.nav__item'],
    ['playlist row', '.playlist-row__name'],
    ['mini title', '[data-mini-title]'],
    ['mini artist', '[data-mini-artist]'],
    ['deck label', '.deck__label'],
    ['meter name', '.meter__name'],
    ['eyebrow', '.stage__eyebrow'],
  ];
  out.contrast = {};
  for (const [name, sel] of targets) {
    const node = document.querySelector(sel);
    if (!node) { out.contrast[name] = 'MISSING'; continue; }
    const cs = getComputedStyle(node);
    const fg = parse(cs.color);
    const bg = effectiveBg(node);
    if (!fg) { out.contrast[name] = 'no color'; continue; }
    out.contrast[name] = {
      ratio: Number(ratio(fg, bg).toFixed(2)),
      color: cs.color,
      bg: `rgb(${bg.r}, ${bg.g}, ${bg.b})`,
      size: cs.fontSize,
    };
  }

  // 5. equalizer must render ten labelled bands
  const bands = [...document.querySelectorAll('[data-equalizer] .eq-band')];
  out.eq = {
    count: bands.length,
    labels: bands.map((b) => b.querySelector('.eq-band__freq')?.textContent),
    fills: bands.map((b) => b.querySelector('.eq-band__fill')?.style.getPropertyValue('--fill')),
  };

  // 6. transport controls hit a sane size
  out.controls = [...document.querySelectorAll('.transport .iconbtn, .playbtn')].map((n) => {
    const r = n.getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height) };
  });

  // 7. anything clipped vertically inside the player bar
  const player = document.querySelector('.player');
  out.playerClips = player ? player.scrollHeight > player.clientHeight + 1 : 'MISSING';

  out.fonts = document.fonts.check('16px Manrope');

  return out;
});

console.log(JSON.stringify(report, null, 2));
await browser.close();