// screenshot harness with a scripted interaction
// usage: node tools/shot2.mjs <url> <out.png> <scenario> <theme> <skin>

import { chromium } from 'playwright';

const url = process.argv[2] || 'http://127.0.0.1:8801/';
const out = process.argv[3] || 'shot.png';
const scenario = process.argv[4] || 'now';
const theme = process.argv[5] || 'dark';
const skin = process.argv[6] || 'standard';

const browser = await chromium.launch({ args: ['--disable-gpu'] });
const page = await browser.newPage({ viewport: { width: 1360, height: 880 } });

const errors = [];
page.on('console', (msg) => {
  if (msg.type() === 'error') errors.push(`console: ${msg.text()}`);
});
page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));

await page.goto(url, { waitUntil: 'networkidle' });
await page.waitForTimeout(800);

await page.evaluate(([t, s]) => {
  document.body.dataset.theme = t;
  document.body.dataset.skin = s;
}, [theme, skin]);

const fakeTracks = [
  {
    source: 'yandex', id: '1', title: 'Instant Crush', artist: 'Daft Punk, Julian Casablancas',
    album: 'Random Access Memories', duration: 340,
    cover: 'https://picsum.photos/seed/daft/400/400', available: true,
  },
  {
    source: 'soundcloud', id: '2', title: 'Giá Như Anh Là Em', artist: 'Lệ Quyên',
    album: '', duration: 214, cover: 'https://picsum.photos/seed/lofi/400/400', available: true,
  },
  {
    source: 'youtube', id: '3', title: 'Nightcall', artist: 'Kavinsky',
    album: 'OutRun', duration: 258, cover: 'https://picsum.photos/seed/night/400/400', available: true,
  },
];

if (scenario === 'now' || scenario === 'lyrics') {
  await page.evaluate(([tracks]) => {
    const q = (sel) => {
      const node = document.querySelector(sel);
      if (!node) throw new Error(`missing selector: ${sel}`);
      return node;
    };
    q('[data-stage]').dataset.stage = 'playing';
    q('[data-stage-empty]').hidden = true;
    q('[data-stage-content]').hidden = false;
    const t = tracks[0];
    q('[data-now-cover]').src = t.cover;
    q('[data-now-title]').textContent = t.title;
    q('[data-now-artist]').textContent = t.artist;
    q('[data-now-album]').textContent = t.album;
    q('[data-now-source]').textContent = 'Яндекс Музыка';
    q('[data-mini-title]').textContent = t.title;
    q('[data-mini-artist]').textContent = t.artist;
    q('[data-mini-cover]').src = t.cover;
    q('[data-mini-cover]').hidden = false;
    q('[data-mini-cover-empty]').hidden = true;
    q('[data-mini-source]').textContent = 'Яндекс';
    q('[data-mini-source]').hidden = false;
    q('[data-time-total]').textContent = '5:40';
    q('[data-time-current]').textContent = '1:23';
    q('[data-scale-fill]').style.width = '24%';
    q('[data-scale-head]').style.left = '24%';
    q('[data-scale-head]').style.opacity = '1';
    q('[data-play-icon]').dataset.icon = 'pause';
    q('[data-play-icon]').innerHTML = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8.5 5h3v14h-3zM14 5h3v14h-3z"/></svg>';

    const lines = [
      [0, "I didn't want to be the one to forget"],
      [26, "I thought of everything I'd never regret"],
      [31, 'A little time with you is all that I get'],
      [39, "That's all we need, be together"],
      [47, 'And we will never be alone again'],
      [55, "'Cause it doesn't happen every day"],
    ];
    const body = q('[data-lyrics-body]');
    body.innerHTML = '';
    lines.forEach(([time, text], i) => {
      const node = document.createElement('div');
      node.className = `lyric-line${i === 2 ? ' is-active' : i < 2 ? ' is-past' : ''}`;
      node.textContent = text;
      node.dataset.time = String(time);
      body.appendChild(node);
    });
    q('[data-lyrics-state]').hidden = true;
    q('[data-lyrics-meta]').textContent = 'синхронный';

    const ticks = q('[data-scale-ticks]');
    ticks.innerHTML = '';
    for (let i = 1; i < 12; i += 1) {
      const tick = document.createElement('i');
      tick.style.left = `${(i / 12) * 100}%`;
      if (i % 2 === 0) tick.className = 'is-major';
      ticks.appendChild(tick);
    }
  }, [fakeTracks]);
  await page.waitForTimeout(500);
}

if (scenario === 'search') {
  await page.evaluate(([tracks]) => {
    document.querySelectorAll('.view').forEach((v) => { v.hidden = v.dataset.view !== 'search'; });
    document.querySelectorAll('.nav__item').forEach((n) => n.classList.toggle('is-active', n.dataset.goto === 'search'));
    document.querySelector('[data-search-hint]').hidden = true;
    const host = document.querySelector('[data-search-results]');
    host.innerHTML = '';
    tracks.forEach((t) => {
      const row = document.createElement('button');
      row.className = 'row';
      row.innerHTML = `
        <div class="row__cover"><img src="${t.cover}" alt="" /></div>
        <div class="row__meta">
          <span class="row__title">${t.title}</span>
          <span class="row__artist">${t.artist}</span>
        </div>
        <span class="chip chip--source chip--${t.source}">${t.source === 'yandex' ? 'Яндекс' : t.source === 'soundcloud' ? 'SoundCloud' : 'YouTube'}</span>
        <span class="mono row__time">${Math.floor(t.duration / 60)}:${String(t.duration % 60).padStart(2, '0')}</span>
        <span class="row__add" role="button">+</span>`;
      host.appendChild(row);
    });
  }, [fakeTracks]);
  await page.waitForTimeout(300);
}

if (scenario === 'settings') {
  await page.evaluate(() => {
    document.querySelectorAll('.view').forEach((v) => { v.hidden = v.dataset.view !== 'settings'; });
    document.querySelectorAll('.nav__item').forEach((n) => n.classList.toggle('is-active', n.dataset.goto === 'settings'));
  });
  // mount the equalizer bands
  await page.evaluate(() => {
    document.querySelectorAll('[data-equalizer]').forEach((host) => {
      const freqs = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
      const gains = [3, 2.5, 1, 0, -1, 0.5, 1.5, 2, 2.5, 3];
      host.innerHTML = freqs.map((f, i) => {
        const pct = ((gains[i] + 12) / 24) * 100;
        const label = f >= 1000 ? `${f / 1000}k` : f;
        return `<div class="eq-band">
          <span class="eq-band__value">${gains[i] > 0 ? '+' : ''}${gains[i].toFixed(1)}</span>
          <div class="eq-band__track">
            <span class="eq-band__rail"></span>
            <span class="eq-band__zero"></span>
            <span class="eq-band__fill" style="--fill:${pct}%"></span>
          </div>
          <span class="eq-band__freq">${label}</span>
        </div>`;
      }).join('');
    });
    const swatches = document.querySelector('[data-accent-row]');
    if (swatches && !swatches.children.length) {
      ['#e0a45e', '#d98a5c', '#c9a227', '#8fb07a', '#7aa3c2', '#b58ac4', '#c98a8a'].forEach((c, i) => {
        const b = document.createElement('button');
        b.className = `swatch${i === 0 ? ' is-active' : ''}`;
        b.style.background = c;
        swatches.appendChild(b);
      });
    }
  });
  await page.waitForTimeout(400);
}

await page.screenshot({ path: out, fullPage: false });
console.log(JSON.stringify({ out, scenario, errors: errors.slice(0, 10) }, null, 2));
await browser.close();