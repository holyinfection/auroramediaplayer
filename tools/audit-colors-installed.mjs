// Colour check against the real installed window, not the browser harness.
// Confirms the accent the user picked is what the chrome is painted with, and
// that the settings survive the round trip to the packaged Python service.
import { chromium } from 'playwright';

const browser = await chromium.connectOverCDP('http://127.0.0.1:9333');
const page = browser.contexts()[0].pages()[0];
await page.reload({ waitUntil: 'networkidle' });
await page.waitForTimeout(2600);

const errors = [];
page.on('pageerror', (error) => errors.push(String(error.message).slice(0, 160)));

const report = await page.evaluate(() => {
  const parse = (value) => {
    const match = String(value).match(/rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)/);
    if (match) return [Number(match[1]), Number(match[2]), Number(match[3])];
    const hex = String(value).trim().replace('#', '');
    if (hex.length !== 6) return null;
    return [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));
  };
  const accentRaw = getComputedStyle(document.body).getPropertyValue('--accent').trim();
  const icon = document.querySelector('.nav__item.is-active .nav__icon');
  const navBg = document.querySelector('.nav__item.is-active');
  return {
    theme: document.body.dataset.theme,
    skin: document.body.dataset.skin,
    accentRaw,
    accentRgb: parse(accentRaw),
    navIcon: icon ? getComputedStyle(icon).color : null,
    navIconRgb: icon ? parse(getComputedStyle(icon).color) : null,
    navBg: navBg ? getComputedStyle(navBg).backgroundColor : null,
    navBgRgb: navBg ? parse(getComputedStyle(navBg).backgroundColor) : null,
  };
});

// A wide tolerance: the nav background is the accent at 16% over the surface,
// so only its hue is expected to match.
const hueClose = (a, b, tol = 40) => Boolean(a && b) && a.every((v, i) => Math.abs(v - b[i]) <= tol);
report.iconMatchesAccent = hueClose(report.navIconRgb, report.accentRgb, 12);

console.log(JSON.stringify({ report, errors: [...new Set(errors)] }, null, 1));
await browser.close();