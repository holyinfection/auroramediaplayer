// A full pass over every screen at one viewport, plus a measurement of the
// things that actually look wrong when they are off: heading baselines, card
// gaps, and whether anything overflows its container.
import { chromium } from 'playwright';

const BASE = 'http://127.0.0.1:8901';
const OUT = 'shots/review';

const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
const context = await browser.newContext({ viewport: { width: 1360, height: 880 } });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (error) => errors.push(String(error.message).slice(0, 180)));
page.on('console', (message) => {
  if (message.type() === 'error') errors.push(`console: ${message.text().slice(0, 180)}`);
});

await page.goto(`${BASE}/?api=${encodeURIComponent(BASE)}`, { waitUntil: 'networkidle' });
await page.waitForTimeout(2400);

const shots = [];
async function shot(name) {
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${OUT}/${name}.png` });
  shots.push(name);
}

await shot('01-search-empty');

await page.fill('[data-search-input]', 'Мэйби Бэйби');
await page.press('[data-search-input]', 'Enter');
await page.waitForTimeout(4500);
await shot('02-search-results');

await page.click('[data-goto="likes"]');
await page.waitForTimeout(2200);
await shot('03-likes');

await page.click('[data-goto="wave"]');
await page.waitForTimeout(1200);
await shot('04-wave');
await page.locator('.wave-card').first().click();
await page.waitForTimeout(6000);
await shot('05-wave-playing');

await page.click('[data-goto="playlists"]');
await page.waitForTimeout(900);
await shot('06-playlists');

await page.click('[data-goto="settings"]');
await page.waitForTimeout(900);
await shot('07-settings-top');
await page.evaluate(() => { document.querySelector('.main').scrollTop = 620; });
await shot('08-settings-sound');
await page.evaluate(() => { document.querySelector('.main').scrollTop = 1400; });
await shot('09-settings-sources');

// Glass skin on the same screens.
await page.evaluate(() => { document.querySelector('.main').scrollTop = 0; });
await page.click('[data-skin-cards] [data-skin="glass"]');
await page.waitForTimeout(900);
await shot('10-glass-settings');
await page.click('[data-goto="likes"]');
await page.waitForTimeout(900);
await shot('11-glass-likes');

// The full player, in both skins.
await page.click('[data-action="open-now"]');
await page.waitForTimeout(1600);
await shot('12-glass-now');

// Gear: the equalizer popup should have no header and no switch.
await page.click('[data-action="toggle-eq"]').catch(() => {});
await page.waitForTimeout(700);
await shot('13-eq-popup');
const eqShape = await page.evaluate(() => {
  const drawer = document.querySelector('[data-eq-drawer]');
  if (!drawer) return null;
  return {
    title: Boolean(drawer.querySelector('.eq-drawer__title, [data-eq-state]')),
    toggle: Boolean(drawer.querySelector('[data-eq-toggle]')),
    presets: drawer.querySelectorAll('[data-preset]').length,
    visible: !drawer.hidden,
  };
});
await page.keyboard.press('Escape');
await page.click('[data-action="close-now"]');
await page.waitForTimeout(700);

// Back to the standard skin for the measurements below.
await page.click('[data-goto="settings"]');
await page.waitForTimeout(600);
await page.click('[data-skin-cards] [data-skin="standard"]');
await page.waitForTimeout(600);

const metrics = await page.evaluate(() => {
  const box = (selector) => {
    const node = document.querySelector(selector);
    if (!node) return null;
    const rect = node.getBoundingClientRect();
    return {
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      w: Math.round(rect.width),
      h: Math.round(rect.height),
    };
  };
  // Anything wider than its parent is a layout bug worth naming.
  const overflow = [];
  for (const node of document.querySelectorAll('.view:not([hidden]) *')) {
    if (node.scrollWidth > node.clientWidth + 3 && node.clientWidth > 0) {
      const style = getComputedStyle(node);
      if (style.overflowX === 'visible' && node.children.length) {
        overflow.push(`${node.className || node.tagName}: ${node.scrollWidth} > ${node.clientWidth}`);
      }
    }
  }
  return {
    overflow: overflow.slice(0, 12),
    sidebar: box('.sidebar'),
    player: box('.player'),
    titlebar: box('.titlebar'),
    docScroll: document.documentElement.scrollHeight,
    winH: window.innerHeight,
    winButtons: [...document.querySelectorAll('.winbtn')].map((b) => {
      const r = b.getBoundingClientRect();
      return { action: b.dataset.window, x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width) };
    }),
  };
});

console.log(JSON.stringify({ shots, eqShape, metrics, errors: [...new Set(errors)] }, null, 1));
await browser.close();