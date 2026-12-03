// Rebuild every image the README header uses.
//
// The art is not hand-drawn: the language badges, the source strip, the download
// button and the language switch are HTML in docs/, and the lockup is currentColor
// SVG produced by scripts/make-lockup.py. Rendering them through the browser keeps
// the README showing the app's own face instead of a lookalike.
//
// Everything is captured with a transparent background so a dark plate does not
// turn into a white box under GitHub's dark theme.
//
// Usage: node scripts/make-readme-art.mjs

import { chromium } from 'playwright';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const IMG = join(REPO, 'docs', 'img');
const fileUrl = (p) => 'file:///' + join(REPO, p).replace(/\\/g, '/');

mkdirSync(IMG, { recursive: true });

// selector -> output file, plus the viewport the page needs to lay out cleanly.
const STRIPS = [
  ['docs/languages.html', '.row', 'languages.png', { width: 900, height: 160 }],
  ['docs/sources.html', '.plate', 'sources.png', { width: 800, height: 200 }],
  ['docs/header-bits.html', '#download', 'btn-download.png', { width: 600, height: 200 }],
  ['docs/header-bits.html', '#langs', 'langs.png', { width: 600, height: 200 }],
];

const browser = await chromium.launch();
try {
  for (const [page, selector, out, viewport] of STRIPS) {
    const tab = await browser.newPage({ viewport, deviceScaleFactor: 2 });
    await tab.goto(fileUrl(page));
    // Without waiting for the font, the system face gets baked into the PNG.
    await tab.evaluate(() => document.fonts.ready);
    const el = await tab.$(selector);
    if (!el) throw new Error(`${selector} not found in ${page}`);
    await el.screenshot({ path: join(IMG, out), omitBackground: true });
    const box = await el.boundingBox();
    console.log(`${out}  ${Math.round(box.width)}x${Math.round(box.height)}`);
    await tab.close();
  }

  // The lockup is SVG with currentColor ink, so each theme needs its own raster.
  for (const tone of ['light', 'dark']) {
    const svg = readFileSync(join(IMG, `lockup-${tone}.svg`), 'utf8');
    const tab = await browser.newPage({
      viewport: { width: 1200, height: 400 },
      deviceScaleFactor: 3,
    });
    await tab.setContent(
      `<!doctype html><body style="margin:0;background:transparent;display:flex;` +
        `align-items:center;justify-content:center;height:400px">${svg}</body>`,
    );
    const el = await tab.$('svg');
    await el.screenshot({ path: join(IMG, `lockup-${tone}.png`), omitBackground: true });
    console.log(`lockup-${tone}.png`);
    await tab.close();
  }
} finally {
  await browser.close();
}