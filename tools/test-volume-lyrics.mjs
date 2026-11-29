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
  const label = document.querySelector('[data-volume-value]');
  const slider = document.querySelector('.volume__slider');
  const rail = document.querySelector('.volume__rail');
  const popRect = pop.getBoundingClientRect();
  const railRect = rail.getBoundingClientRect();
  return {
    hidden: pop.hidden,
    label: label.textContent,
    // Vertical means the drawn track is taller than it is wide.
    vertical: railRect.height > railRect.width * 3,
    popW: Math.round(popRect.width),
    popH: Math.round(popRect.height),
  };
});
check('hover reveals the slider', shown.hidden === false);
check('value shown as half of the scale', shown.label === String(Number(slider.value) / 2), `${shown.label} from ${slider.value}`);
check('slider is vertical', shown.vertical === true, JSON.stringify({ w: shown.popW, h: shown.popH }));
check('popover is compact', shown.popW < 80 && shown.popH < 220, `${shown.popW}x${shown.popH}`);

// Wheel over the popover changes the value.
await page.hover('[data-volume-pop]');
await page.waitForTimeout(200);
const before = await page.evaluate(() => Number(document.querySelector('[data-volume]').value));
await page.mouse.wheel(0, -120);
await page.waitForTimeout(600);
const afterUp = await page.evaluate(() => ({ value: Number(document.querySelector('[data-volume]').value), label: document.querySelector('[data-volume-value]').textContent }));
check('wheel raises the volume', afterUp.value > before, `${before} -> ${afterUp.value}`);
await page.mouse.wheel(0, 240);
await page.waitForTimeout(600);
const afterDown = await page.evaluate(() => Number(document.querySelector('[data-volume]').value));
check('wheel lowers the volume', afterDown < afterUp.value, `${afterUp.value} -> ${afterDown}`);
check('label follows the slider', afterUp.label === String(afterUp.value / 2), afterUp.label);

// Half steps: an odd slider value must show one decimal.
const halfStep = await page.evaluate(() => {
  const input = document.querySelector('[data-volume]');
  input.value = '161';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  return document.querySelector('[data-volume-value]').textContent;
});
check('half step shows one decimal', halfStep === '80.5', halfStep);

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

// A line that has been left must be fully filled.
await page.evaluate(() => {
  const el = window.__audioEl;
  if (el) { el.currentTime = Math.min(el.duration || 30, 25); }
});
await page.waitForTimeout(2500);
const fill = await page.evaluate(() => {
  const past = [...document.querySelectorAll('.lyric-line.is-past .lyric-word')];
  if (!past.length) return { checked: 0, allFull: true };
  const values = past.map((w) => w.style.getPropertyValue('--p'));
  return { checked: values.length, allFull: values.every((v) => v === '100%' || v === '100.0%') };
});
check('past lines are fully filled', fill.allFull === true, JSON.stringify(fill));

await page.screenshot({ path: 'shots/review/55-player.png' });
console.log(log.join('\n'));
console.log('\nerrors:', JSON.stringify([...new Set(errors)], null, 1));
await browser.close();
