// Volume popover, half steps, wheel control, and the lyric highlight changes.
import { chromium } from 'playwright';

const BASE = 'http://127.0.0.1:5175/?api=' + encodeURIComponent('http://127.0.0.1:8901');
const log = [];
const check = (name, ok, extra = '') => log.push(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1360, height: 880 } });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 200)));

await page.goto(BASE, { waitUntil: 'networkidle' });
await page.waitForTimeout(3000);

// --- volume ---------------------------------------------------------------
const slider = await page.evaluate(() => {
  const input = document.querySelector('[data-volume]');
  return { min: input.min, max: input.max, value: input.value, popHidden: document.querySelector('[data-volume-pop]').hidden };
});
check('slider runs 0..200', slider.min === '0' && slider.max === '200', JSON.stringify(slider));
check('slider is hidden until hover', slider.popHidden === true);

await page.hover('[data-action="toggle-mute"]');
await page.waitForTimeout(400);
const shown = await page.evaluate(() => {
  const pop = document.querySelector('[data-volume-pop]');
  const sliderHost = document.querySelector('.volume__slider');
  const rail = document.querySelector('.volume__rail');
  const popRect = pop.getBoundingClientRect();
  const railRect = rail.getBoundingClientRect();
  const cs = getComputedStyle(pop);
  return {
    hidden: pop.hidden,
    // Vertical means the drawn track is taller than it is wide.
    vertical: railRect.height > railRect.width * 3,
    popW: Math.round(popRect.width),
    popH: Math.round(popRect.height),
    bg: cs.backgroundColor,
    border: cs.borderTopWidth,
    hasLabel: Boolean(document.querySelector('[data-volume-value]')),
    popText: pop.textContent.replace(sliderHost?.textContent || '', '').trim(),
  };
});
check('hover reveals the slider', shown.hidden === false);
check('slider is vertical', shown.vertical === true, JSON.stringify({ w: shown.popW, h: shown.popH }));
check('popover is compact', shown.popW < 80 && shown.popH < 220, `${shown.popW}x${shown.popH}`);
check('popover has no plate', shown.bg === 'rgba(0, 0, 0, 0)' && shown.border === '0px', JSON.stringify({ bg: shown.bg, border: shown.border }));
check('no numeric readout', shown.hasLabel === false && shown.popText === '', JSON.stringify({ hasLabel: shown.hasLabel, text: shown.popText }));

// Wheel over the popover changes the value, one point of loudness per notch.
await page.hover('[data-volume-pop]');
await page.waitForTimeout(200);
const before = await page.evaluate(() => Number(document.querySelector('[data-volume]').value));
await page.mouse.wheel(0, -120);
await page.waitForTimeout(600);
const afterUp = await page.evaluate(() => Number(document.querySelector('[data-volume]').value));
check('wheel raises the volume', afterUp > before, `${before} -> ${afterUp}`);
check('wheel steps by one point', afterUp - before === 2, `${afterUp - before} units`);
await page.mouse.wheel(0, 240);
await page.waitForTimeout(600);
const afterDown = await page.evaluate(() => Number(document.querySelector('[data-volume]').value));
check('wheel lowers the volume', afterDown < afterUp, `${afterUp} -> ${afterDown}`);

// The slider's own granularity is one point of loudness: no half steps.
const granularity = await page.evaluate(() => {
  const input = document.querySelector('[data-volume]');
  return { step: input.step, min: input.min, max: input.max };
});
check('slider step is one point (2 of 200)', granularity.step === '2', JSON.stringify(granularity));

// The fill must track the value, since there is no number to read.
const fillRatio = await page.evaluate(() => {
  const input = document.querySelector('[data-volume]');
  input.value = '100';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  const rail = document.querySelector('.volume__rail').getBoundingClientRect();
  const fill = document.querySelector('.volume__fill').getBoundingClientRect();
  return +(fill.height / rail.height).toFixed(2);
});
check('fill shows half at 100 of 200', Math.abs(fillRatio - 0.5) < 0.03, String(fillRatio));

// Leaving the volume area hides it again.
await page.mouse.move(10, 10);
await page.waitForTimeout(500);
check('leaving hides the slider', (await page.evaluate(() => document.querySelector('[data-volume-pop]').hidden)) === true);

// --- lyrics ---------------------------------------------------------------
await page.click('[data-search-segs] [data-source="yandex"]');
await page.waitForTimeout(600);
await page.locator('[data-search-input]').first().fill('fire and rain james taylor');
await page.locator('[data-search-input]').first().press('Enter');
await page.waitForTimeout(6000);
await page.locator('[data-search-results] .row').first().click();
await page.waitForTimeout(6000);

const barBox = await page.locator('.player').boundingBox();
await page.mouse.click(barBox.x + 250, barBox.y + 8);
await page.waitForTimeout(6000);

const lyrics = await page.evaluate(() => {
  const lines = [...document.querySelectorAll('.lyric-line')];
  const words = [...document.querySelectorAll('.lyric-word')];
  const active = document.querySelector('.lyric-line.is-active');
  const past = document.querySelector('.lyric-line.is-past');
  return {
    lines: lines.length,
    words: words.length,
    hasDataText: words[0] ? words[0].dataset.text !== undefined : null,
    activeColour: active ? getComputedStyle(active).color : null,
    pastColour: past ? getComputedStyle(past).color : null,
    glowRule: words[0] ? getComputedStyle(words[0], '::after').filter : null,
    lyricsWidth: (() => { const l = document.querySelector('.now__lyrics'); return l ? Math.round(l.getBoundingClientRect().width) : null; })(),
  };
});
check('lyrics rendered', lyrics.lines > 0 && lyrics.words > 0, JSON.stringify({ lines: lyrics.lines, words: lyrics.words }));
check('words carry their text for the glow', lyrics.hasDataText === true);
check('active line is semi-transparent', /\/ ?0\.\d+|rgba\(/.test(lyrics.activeColour || ''), String(lyrics.activeColour));
check('glow is applied to sung words', /blur/.test(lyrics.glowRule || ''), String(lyrics.glowRule));
check('lyrics column got wider', lyrics.lyricsWidth > 500, String(lyrics.lyricsWidth));

// The sweep must finish before the next line starts, so a pause between lines
// is silent instead of being slowly painted through.
const pauseCheck = await page.evaluate(async () => {
  const el = window.__audioEl;
  const lines = [...document.querySelectorAll('.lyric-line')];
  const times = lines.map((l) => Number(l.dataset.time));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  let idx = -1;
  for (let i = 0; i < lines.length - 1; i += 1) {
    if (times[i + 1] - times[i] > 5) { idx = i; break; }
  }
  if (idx < 0) return null;
  const start = times[idx];
  const next = times[idx + 1];
  const line = lines[idx];
  let fullAt = null;
  for (let t = start; t < next; t += 0.2) {
    el.currentTime = t;
    await wait(40);
    const ps = [...line.querySelectorAll('.lyric-word')].map((w) => parseFloat(w.style.getPropertyValue('--p') || '0'));
    if (ps.length && ps.every((v) => v >= 99.5)) { fullAt = t; break; }
  }
  return { gap: +(next - start).toFixed(1), fullAt: fullAt === null ? null : +fullAt.toFixed(1), silence: fullAt === null ? null : +(next - fullAt).toFixed(1) };
});
check('the sweep stops before the pause', pauseCheck !== null && pauseCheck.fullAt !== null, JSON.stringify(pauseCheck));
check('a real silence follows the sweep', pauseCheck !== null && pauseCheck.silence >= 0.4, JSON.stringify(pauseCheck));

// A line that has been left keeps no highlight: it is history, not filled.
await page.evaluate(() => {
  const el = window.__audioEl;
  if (el) { el.currentTime = Math.min(el.duration || 30, 25); }
});
await page.waitForTimeout(2500);
const fill = await page.evaluate(() => {
  const past = [...document.querySelectorAll('.lyric-line.is-past .lyric-word')];
  if (!past.length) return { checked: 0, allCleared: true };
  const values = past.map((w) => w.style.getPropertyValue('--p'));
  const glows = past.map((w) => getComputedStyle(w, '::after').content);
  return {
    checked: values.length,
    allCleared: values.every((v) => v === '0%' || v === ''),
    noGlow: glows.every((g) => g === '""'),
  };
});
check('past lines lose their fill instead of finishing it', fill.allCleared === true, JSON.stringify(fill));
check('past lines carry no glow', fill.noGlow === true, JSON.stringify(fill));

await page.screenshot({ path: 'shots/review/55-player.png' });
console.log(log.join('\n'));
console.log('\nerrors:', JSON.stringify([...new Set(errors)], null, 1));
await browser.close();
