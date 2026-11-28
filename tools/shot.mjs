// screenshot harness for the Aurora UI
// usage: node tools/shot.mjs [url] [out.png] [theme] [skin]

import { chromium } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';

const url = process.argv[2] || 'http://127.0.0.1:8801/';
const out = process.argv[3] || 'shot.png';
const theme = process.argv[4] || '';
const skin = process.argv[5] || '';

const browser = await chromium.launch({ args: ['--disable-gpu'] });
const page = await browser.newPage({ viewport: { width: 1360, height: 880 }, deviceScaleFactor: 1 });

const errors = [];
page.on('console', (msg) => {
  if (msg.type() === 'error') errors.push(`console: ${msg.text()}`);
});
page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
page.on('requestfailed', (req) => errors.push(`requestfailed: ${req.url()} ${req.failure()?.errorText}`));

await page.goto(url, { waitUntil: 'networkidle', timeout: 30000 });
await page.waitForTimeout(1200);

if (theme || skin) {
  await page.evaluate(([t, s]) => {
    if (t) document.body.dataset.theme = t;
    if (s) document.body.dataset.skin = s;
  }, [theme, skin]);
  await page.waitForTimeout(350);
}

const title = await page.title();
const bodyTheme = await page.evaluate(() => document.body.dataset.theme);
const bodySkin = await page.evaluate(() => document.body.dataset.skin);

await page.screenshot({ path: out, fullPage: false });
console.log(JSON.stringify({ out, title, bodyTheme, bodySkin, errors: errors.slice(0, 20) }, null, 2));

await browser.close();