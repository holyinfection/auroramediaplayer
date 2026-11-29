// End-to-end audit of the v1.8.0 brief.
//
// One script per release is easier to read than five ad-hoc ones, and it means
// every item in the brief has a line of output that can be checked off. It
// drives the real UI against the real service; nothing is mocked except the
// audio graph, which cannot play in a headless browser.

import { chromium } from 'playwright';

const BASE = 'http://127.0.0.1:5175/?api=' + encodeURIComponent('http://127.0.0.1:8901');
const fails = [];

function check(name, condition, detail) {
  const ok = Boolean(condition);
  if (!ok) fails.push(name);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
  return ok;
}

const browser = await chromium.launch({ args: ['--disable-gpu'] });
const context = await browser.newContext({ viewport: { width: 1360, height: 880 } });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (error) => errors.push(String(error.message).slice(0, 160)));

const go = async (hash) => {
  await page.goto(BASE + hash, { waitUntil: 'networkidle' });
  await page.waitForTimeout(2200);
};

// ---------------------------------------------------------------- (4) naming
await go('#/likes');
const nav = await page.evaluate(() => [...document.querySelectorAll('.nav__item, .nav a, .nav button')]
  .map((n) => n.textContent.trim()));
check('(4) nav says «Любимое», not «Мне нравится»',
  nav.includes('Любимое') && !nav.some((t) => /Мне нравится/i.test(t)), JSON.stringify(nav));

// --------------------------------------------------------------- (3) the wave
await go('#/wave');
const waveCards = await page.evaluate(() => ({
  count: document.querySelectorAll('.wave-card').length,
  titles: [...document.querySelectorAll('.wave-card__title')].map((n) => n.textContent.trim()),
  tones: [...document.querySelectorAll('.wave-card')].map((n) => n.dataset.tone || ''),
  glows: document.querySelectorAll('.wave-card__glow').length,
  navLabel: [...document.querySelectorAll('.nav__item, .nav a, .nav button')]
    .map((n) => n.textContent.trim()).find((t) => /волн/i.test(t)) || '',
}));
check('(3) station is renamed «Волна»', /^Волна$/m.test(waveCards.navLabel), waveCards.navLabel);
check('(3) four stations render', waveCards.count === 4, JSON.stringify(waveCards.titles));
check('(3) each station has its own tone', new Set(waveCards.tones.filter(Boolean)).size === 4,
  JSON.stringify(waveCards.tones));

// The station must come from the artist graph, not a genre text search.
const waveStart = await page.evaluate(async () => {
  const reply = await fetch('http://127.0.0.1:8901/api/wave/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'main' }),
  });
  return reply.json();
});
check('(3) station is built from the graph, not a search',
  waveStart.source === 'graph', `source=${waveStart.source} artists=${waveStart.artists} seeds=${waveStart.seeds}`);
check('(3) a station returns a full batch', (waveStart.tracks || []).length === 10,
  `${(waveStart.tracks || []).length} tracks`);

// Endless: ask for more with the first batch marked as played.
const firstIds = (waveStart.tracks || []).map((t) => `${t.source}:${t.id}`);
const more = await page.evaluate(async (played) => {
  const reply = await fetch('http://127.0.0.1:8901/api/wave/more', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'main', played, count: 10 }),
  });
  return reply.json();
}, firstIds);
const moreIds = (more.tracks || []).map((t) => `${t.source}:${t.id}`);
check('(3) the station continues past the first batch', moreIds.length === 10,
  `${moreIds.length} more tracks`);
check('(3) the continuation never repeats a played track',
  moreIds.every((id) => !firstIds.includes(id)), `${firstIds.length} played, ${moreIds.length} new`);

// Every station must work, or one of them is an empty promise in the UI.
for (const mode of ['discover', 'deep', 'familiar']) {
  const one = await page.evaluate(async (m) => {
    const reply = await fetch('http://127.0.0.1:8901/api/wave/start', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: m }),
    });
    return reply.json();
  }, mode);
  check(`(3) station «${mode}» fills a batch`, (one.tracks || []).length >= 6,
    `${(one.tracks || []).length} tracks`);
}

// ------------------------------------------------------- (2) the visualizer
await go('#/settings');
const viz = await page.evaluate(() => {
  const cards = [...document.querySelectorAll('[data-viz-mode]')];
  return {
    modes: cards.map((c) => c.dataset.vizMode),
    labels: cards.map((c) => c.querySelector('.viz-mode__title')?.textContent?.trim() || ''),
  };
});
check('(2) three visualizer variants are offered',
  JSON.stringify(viz.modes) === JSON.stringify(['bars', 'center', 'fade']), JSON.stringify(viz.modes));
check('(2) each variant is named', viz.labels.every(Boolean), JSON.stringify(viz.labels));

for (const mode of ['center', 'fade', 'bars']) {
  await page.evaluate((m) => document.querySelector(`[data-viz-mode="${m}"]`)?.click(), mode);
  await page.waitForTimeout(600);
  const active = await page.evaluate(() => [...document.querySelectorAll('[data-viz-mode].is-active')]
    .map((c) => c.dataset.vizMode));
  check(`(2) «${mode}» can be selected`, active.includes(mode), JSON.stringify(active));
}

// ------------------------------------------------------ (5, 6) the new tabs
const tabs = await page.evaluate(() => {
  const settings = document.querySelector('.settings');
  const rail = [...document.querySelectorAll('[data-settings-go]')].map((b) => b.textContent.trim());
  const sections = [...document.querySelectorAll('[data-settings-section]')].map((s) => s.dataset.settingsSection);
  return {
    rail, sections,
    columns: settings ? getComputedStyle(settings).gridTemplateColumns : '',
    bodyExists: !!document.querySelector('[data-settings-body]'),
  };
});
check('(6) settings has a navigation rail', tabs.rail.length === 6, JSON.stringify(tabs.rail));
check('(6) every rail entry has a section', tabs.rail.length === tabs.sections.length,
  JSON.stringify(tabs.sections));
check('(6) rail and panels are two columns', /px .*px/.test(tabs.columns), tabs.columns);

// The rail must actually move the page.
await page.evaluate(() => document.querySelector('[data-settings-go="updates"]')?.click());
await page.waitForTimeout(900);
const railActive = await page.evaluate(() =>
  document.querySelector('.settings__tab.is-active')?.textContent?.trim() || '');
check('(6) clicking the rail marks it active', railActive === 'Обновления', railActive);

// ------------------------------------------------------------------ (7) gaps
const gaps = [];
for (const view of ['search', 'wave', 'likes', 'playlists', 'settings']) {
  await go('#/' + view);
  const metrics = await page.evaluate(() => {
    const main = document.querySelector('.main');
    const view = document.querySelector('.view:not([hidden])');
    if (!main || !view) return null;
    const mr = main.getBoundingClientRect();
    const vr = view.getBoundingClientRect();
    const kids = [...view.children].filter((c) => c.offsetParent !== null);
    const gapsBetween = kids.slice(1).map((c, i) =>
      Math.round(c.getBoundingClientRect().top - kids[i].getBoundingClientRect().bottom));
    return {
      leftGap: Math.round(vr.left - mr.left),
      rightGap: Math.round(mr.right - vr.right),
      gapsBetween,
      overflow: document.documentElement.scrollWidth > window.innerWidth,
    };
  });
  gaps.push([view, metrics]);
  check(`(7) ${view}: no horizontal overflow`, metrics && !metrics.overflow);
  check(`(7) ${view}: content starts flush with the column`,
    metrics && metrics.leftGap === 0 && metrics.rightGap === 0,
    JSON.stringify({ l: metrics?.leftGap, r: metrics?.rightGap }));
}
// Every gap between blocks should come from the same spacing scale.
const allGaps = gaps.flatMap(([, m]) => (m?.gapsBetween || []));
check('(7) block gaps come from one scale', allGaps.every((g) => [8, 12, 16, 20, 24, 28].includes(g)),
  JSON.stringify([...new Set(allGaps)]));

// ------------------------------------------------- (8) the update overlay
await go('#/settings');
const veil = await page.evaluate(() => {
  const node = document.querySelector('[data-update-veil]');
  return {
    exists: !!node,
    hidden: node?.hidden,
    hasTitle: !!node?.querySelector('[data-update-title]'),
    hasBar: !!node?.querySelector('[data-update-progress]'),
    hasRing: !!node?.querySelector('.updateveil__ring .arc'),
  };
});
check('(8) the update overlay exists', veil.exists && veil.hasTitle && veil.hasBar && veil.hasRing,
  JSON.stringify(veil));
check('(8) the overlay stays hidden until an update starts', veil.hidden === true);

check('no page errors', errors.length === 0, errors.join(' | '));

console.log(`\n${fails.length ? 'FAILURES: ' + fails.join(', ') : 'ALL CHECKS PASSED'}`);
await browser.close();
process.exit(fails.length ? 1 : 0);