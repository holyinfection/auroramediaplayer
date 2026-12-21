// First-launch onboarding (SPEC_04 §5): fullscreen borderless flow with marquee artist rows.

import { api, setSettings, state } from './state.js';
import { toast } from './ui.js';

export const onboardingVersion = 1;

const CATEGORIES = [
  { id: 'sk-classic', title: 'СК-классика', artists: ['madk1d', 'тёмный принц', 'onda andar', 'tewiq', 'Kai Angel', 'урал гайсин', 'dabbackwood'] },
  { id: 'ru-hiphop', title: 'Русский хип-хоп', query: 'русский хип-хоп', artists: ['Toxis', 'Big Baby Tape', 'kizaru', 'Friendly Thug 52 Ngg', 'OG Buda'] },
  { id: 'hyperpop', title: 'Гиперпоп', query: 'гиперпоп', artists: ['Пошлая Молли', 'Три дня дождя', 'Кишлак', 'Дора', '2hollis'] },
  { id: 'breakcore', title: 'Брейккор', artists: ['usedcvnt', 'Rory in early 20s', 'SWRSLT', 'hkmori'] },
  { id: 'phonk', title: 'Фонк', artists: ['DVRST', 'INTERWORLD', 'Hensonn', 'Freddie Dredd', 'Kordhell'] },
  { id: 'electronics', title: 'Электроника', artists: ['Crystal Castles', 'plenka', 'DJ Stonik1917', 'Kavinsky', 'Daft Punk'] },
  { id: 'ru-indie', title: 'Ру-инди', artists: ['ssshhhiiittt!', 'Где Фантом?', 'Molchat Doma', 'Буерак', 'Перемотка', 'Пасош'] },
  { id: 'west-indie', title: 'Западный инди', artists: ['Tame Impala', 'Mac DeMarco', 'Steve Lacy', 'Beach House', 'Arctic Monkeys'] },
  { id: 'foreign-rap', title: 'Зарубежный рэп', artists: ['Playboi Carti', 'Travis Scott', 'Kendrick Lamar', '$uicideboy$'] },
];

let open = false;

function commitVersion() {
  try {
    setSettings({ ...(state.settings || {}), onboardingVersion });
  } catch {
    state.settings = { ...(state.settings || {}), onboardingVersion };
  }
}

async function markSeen() {
  if (completed()) return;
  try {
    const saved = await api.post('/api/settings/save', { onboardingVersion });
    const stored = saved && typeof saved === 'object' ? Number(saved.onboardingVersion) : NaN;
    if (Number.isFinite(stored) ? stored >= onboardingVersion : true) commitVersion();
    try {
      globalThis.localStorage?.setItem('onboardingVersion', String(onboardingVersion));
    } catch {
      /* ignore */
    }
  } catch {
    /* ignore */
  }
}

function completed() {
  const value = Number(state.settings?.onboardingVersion ?? 0);
  return Number.isFinite(value) && value >= onboardingVersion;
}

function coverUrl(raw) {
  if (!raw) return '';
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'object') return String(raw.url || raw.uri || raw.src || '');
  return '';
}

function normalizeArtist(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const type = raw.type ?? raw.kind;
  if (type && !/artist|артист/i.test(String(type))) return null;
  const rawId = raw.id ?? raw.artist_id ?? raw.artistId;
  if (rawId === null || rawId === undefined || rawId === '') return null;
  const id = String(rawId).trim();
  if (!id) return null;
  const name = String(raw.name || raw.artist_name || raw.title || id).trim();
  const cover = coverUrl(raw.cover || raw.avatar || raw.image || raw.photo || raw.thumbnail || raw.cover_url || raw.avatar_url);
  return { id, name, cover };
}

function uniq(list) {
  const map = new Map();
  for (const item of list) {
    const artist = normalizeArtist(item);
    if (artist && !map.has(artist.id)) map.set(artist.id, artist);
  }
  return [...map.values()];
}

function extractArtists(data) {
  if (Array.isArray(data)) return uniq(data);
  if (!data || typeof data !== 'object') return [];
  const out = [];
  const take = (value) => {
    if (!value) return;
    if (Array.isArray(value)) out.push(...value);
    else if (typeof value === 'object') {
      if (value.id) out.push(value);
      else {
        if (Array.isArray(value.items)) out.push(...value.items);
        if (Array.isArray(value.artists)) out.push(...value.artists);
        if (Array.isArray(value.results)) out.push(...value.results);
      }
    }
  };
  take(data.artists);
  take(data.items);
  take(data.results);
  take(data.data);
  if (Array.isArray(data.tracks)) {
    for (const track of data.tracks) {
      if (Array.isArray(track?.artists)) out.push(...track.artists);
    }
  }
  return uniq(out);
}

async function searchArtists(query, limit) {
  try {
    const data = await api.get('/api/search', { q: query, kind: 'artist', type: 'artist', limit });
    return extractArtists(data);
  } catch {
    return null;
  }
}

async function artistsForCategory(category) {
  const baseNames = [...(category.artists || [])];
  try {
    // 1. Получаем опорных + похожих через бэкенд, но забираем оттуда только уникальные ники
    const data = await api.get('/api/search', {
      q: baseNames.join('|'),
      kind: 'artist',
      type: 'artist',
      similar: '1',
      limit: 20,
    });
    const rawList = extractArtists(data);
    const seenNames = new Set(baseNames.map((n) => n.toLowerCase()));
    for (const item of rawList) {
      const name = String(item?.name || '').trim();
      if (!name || seenNames.has(name.toLowerCase())) continue;
      seenNames.add(name.toLowerCase());
      baseNames.push(name);
    }
  } catch {
    /* если similar упал — просто фетчим базовый список */
  }

  // 2. Весь итоговый список ников (базовые + похожие) параллельно резолвим через обычный поиск за аватарками
  const hits = await Promise.all(
    baseNames.slice(0, 16).map(async (name) => {
      const res = await searchArtists(name, 1);
      return res && res.length ? res[0] : null;
    }),
  );
  return uniq(hits.filter(Boolean));
}


function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function avatarNode(artist) {
  const holder = el('span', 'artist-card__avatar onboarding-artist__avatar');
  const initials = el('span', 'onboarding-artist__initials', (artist.name.trim()[0] || '♪').toUpperCase());
  initials.setAttribute('aria-hidden', 'true');
  holder.appendChild(initials);
  if (artist.cover) {
    const img = document.createElement('img');
    img.alt = '';
    img.loading = 'lazy';
    img.referrerPolicy = 'no-referrer';
    img.src = artist.cover;
    img.addEventListener('error', () => img.remove());
    holder.appendChild(img);
  }
  return holder;
}

async function maybeShowOnboarding() {
  if (open || completed()) return false;
  if (typeof document === 'undefined' || !document.body) return false;

  const stale = document.querySelector('[data-modal="onboarding"]');
  if (stale) stale.remove();

  const prior = state.waveSeeds || state.settings?.waveSeeds || {};
  const view = {
    step: 1,
    genres: new Set(),
    artists: new Map(),
    cache: new Map(),
    saving: false,
    closed: false,
    loadSeq: 0,
  };

  for (const item of Array.isArray(prior.artists) ? prior.artists : []) {
    const artist = normalizeArtist(typeof item === 'string' ? { id: item } : item);
    if (artist) view.artists.set(artist.id, artist);
  }
  const priorGenres = Array.isArray(prior.genres) ? prior.genres.map(String) : [];
  for (const category of CATEGORIES) {
    if (priorGenres.includes(category.title)) view.genres.add(category.id);
  }

  const overlay = document.createElement('div');
  overlay.className = 'modal onboarding-modal';
  overlay.dataset.modal = 'onboarding';
  overlay.innerHTML = `
    <div class="onboarding-modal__veil"></div>
    <section class="onboarding-modal__stage" role="dialog" aria-modal="true" aria-labelledby="onboarding-title">
      <header class="onboarding__head">
        <div class="onboarding__brand">
          <span class="onboarding__eyebrow">AURORA 2.0</span>
          <div class="onboarding__dots" aria-hidden="true">
            <span class="onboarding__dot is-active"></span>
            <span class="onboarding__dot"></span>
          </div>
        </div>
        <h2 class="onboarding__title" id="onboarding-title">Настроим ваш Поток</h2>
        <p class="onboarding__lead" data-onboarding-lead>Выберите направления — под них соберём волну и подскажем артистов.</p>
      </header>

      <div class="onboarding__body">
        <div class="onboarding__step onboarding__step--genres" data-onboarding-step="1">
          <div class="onboarding__genres" role="group" aria-label="Направления" data-onboarding-genres></div>
        </div>

        <div class="onboarding__step onboarding__step--artists" data-onboarding-step="2" hidden>
          <div class="onboarding__rows" data-onboarding-artists></div>
          <p class="onboarding__status" data-onboarding-status role="status" hidden></p>
        </div>
      </div>

      <footer class="onboarding__foot">
        <button type="button" class="btn btn--quiet onboarding__skip" data-onboarding-skip>Пропустить</button>
        <span class="onboarding__count" data-onboarding-count aria-live="polite"></span>
        <span class="onboarding__spacer"></span>
        <button type="button" class="btn btn--quiet" data-onboarding-back hidden>Назад</button>
        <button type="button" class="btn btn--primary" data-onboarding-next>Далее</button>
      </footer>
    </section>
  `;

  const q = (selector) => overlay.querySelector(selector);
  const genresHost = q('[data-onboarding-genres]');
  const artistsHost = q('[data-onboarding-artists]');
  const statusNode = q('[data-onboarding-status]');
  const countNode = q('[data-onboarding-count]');
  const nextBtn = q('[data-onboarding-next]');
  const backBtn = q('[data-onboarding-back]');
  const skipBtn = q('[data-onboarding-skip]');
  const leadNode = q('[data-onboarding-lead]');
  const titleNode = q('#onboarding-title');
  const dots = [...overlay.querySelectorAll('.onboarding__dot')];

  function close() {
    if (view.closed) return;
    view.closed = true;
    open = false;
    view.loadSeq += 1;
    document.removeEventListener('keydown', onKeyDown, true);
    overlay.remove();
  }

  function onKeyDown(event) {
    if (event.key !== 'Escape') return;
    if (view.saving) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (view.closed) return;
    event.preventDefault();
    event.stopPropagation();
    skipAndClose();
  }

  async function skipAndClose() {
    if (view.saving || view.closed) return;
    view.saving = true;
    close();
    await markSeen();
  }

  function updateCount() {
    if (view.step === 1) {
      const n = view.genres.size;
      countNode.textContent = n ? `Выбрано направлений: ${n}` : '';
    } else {
      const n = view.artists.size;
      countNode.textContent = n ? `Выбрано артистов: ${n}` : '';
    }
  }
  function renderStep() {
    overlay.querySelector('[data-onboarding-step="1"]').hidden = view.step !== 1;
    overlay.querySelector('[data-onboarding-step="2"]').hidden = view.step !== 2;
    backBtn.hidden = view.step !== 2;
    nextBtn.textContent = view.step === 1 ? 'Далее' : 'Готово';
    dots.forEach((dot, index) => dot.classList.toggle('is-active', index === view.step - 1));

    if (view.step === 1) {
      titleNode.textContent = 'Что вам по душе?';
      leadNode.textContent = 'Выберите одно или несколько направлений — под них подскажем артистов и соберём Поток.';
    } else {
      titleNode.textContent = 'Кого добавим в Поток?';
      leadNode.textContent = 'Нажмите на любимых исполнителей в подборках ниже — Поток начнётся с них.';
    }
    updateCount();
  }

  // Шаг 1: чипсы направлений
  for (const category of CATEGORIES) {
    const chip = el('button', 'onboarding-chip', category.title);
    chip.type = 'button';
    chip.dataset.genre = category.id;
    const pressed = view.genres.has(category.id);
    chip.setAttribute('aria-pressed', String(pressed));
    chip.classList.toggle('is-selected', pressed);
    chip.addEventListener('click', () => {
      const on = view.genres.has(category.id);
      if (on) view.genres.delete(category.id);
      else view.genres.add(category.id);
      chip.setAttribute('aria-pressed', String(!on));
      chip.classList.toggle('is-selected', !on);
      updateCount();
    });
    genresHost.appendChild(chip);
  }

  // Синхронизация состояния всех дубликатов одного артиста в бегущей строке
  function syncArtistSelection(artistId) {
    const on = view.artists.has(artistId);
    overlay.querySelectorAll(`.onboarding-artist[data-artist-id="${CSS.escape(artistId)}"]`).forEach((node) => {
      node.classList.toggle('is-selected', on);
      node.setAttribute('aria-pressed', String(on));
    });
    updateCount();
  }

  // Карточка артиста для бегущей строки
  function artistCard(artist, isClone = false) {
    const card = el('button', 'onboarding-artist');
    card.type = 'button';
    card.dataset.artistId = artist.id;
    if (isClone) card.setAttribute('aria-hidden', 'true');
    const selected = view.artists.has(artist.id);
    card.setAttribute('aria-pressed', String(selected));
    card.classList.toggle('is-selected', selected);
    card.title = artist.name;

    const avatar = avatarNode(artist);
    avatar.setAttribute('aria-hidden', 'true');
    card.appendChild(avatar);

    const name = el('span', 'onboarding-artist__name', artist.name);
    card.appendChild(name);

    const check = el('span', 'onboarding-artist__check', '✓');
    check.setAttribute('aria-hidden', 'true');
    card.appendChild(check);

    card.addEventListener('click', () => {
      if (view.saving) return;
      if (view.artists.has(artist.id)) view.artists.delete(artist.id);
      else view.artists.set(artist.id, artist);
      syncArtistSelection(artist.id);
    });
    return card;
  }

  function showStatus(text) {
    statusNode.textContent = '';
    statusNode.hidden = !text;
    if (text) statusNode.appendChild(document.createTextNode(text));
  }

  // Шаг 2: 1 выбранный жанр = 1 подписанная бегущая строка (нечётные влево, чётные вправо)
  async function loadArtists() {
    const seq = ++view.loadSeq;
    const chosen = CATEGORIES.filter((c) => view.genres.has(c.id));
    artistsHost.textContent = '';
    showStatus('Подбираем артистов…');
    nextBtn.disabled = true;

    const results = await Promise.all(
      chosen.map(async (category) => {
        if (view.cache.has(category.id)) {
          return { category, list: view.cache.get(category.id) };
        }
        let list = null;
        try {
          list = await artistsForCategory(category);
        } catch {
          list = null;
        }
        if (list !== null) view.cache.set(category.id, list);
        return { category, list };
      }),
    );

    if (view.closed || seq !== view.loadSeq || view.step !== 2) return;
    nextBtn.disabled = false;

    let failed = false;
    const rows = [];
    for (const { category, list } of results) {
      if (list === null) failed = true;
      if (list && list.length) rows.push({ category, list });
    }

    if (!rows.length) {
      showStatus(
        failed
          ? 'Не удалось загрузить артистов. Можно продолжить с выбранными жанрами или попробовать ещё раз.'
          : 'Для этих направлений артисты пока не нашлись. Можно продолжить — Поток учтёт выбранные жанры.',
      );
      if (failed) {
        const retry = el('button', 'btn btn--quiet onboarding__retry', 'Попробовать снова');
        retry.type = 'button';
        statusNode.appendChild(document.createTextNode(' '));
        statusNode.appendChild(retry);
        retry.addEventListener('click', () => loadArtists());
      }
      updateCount();
      return;
    }

    showStatus('');
    const frag = document.createDocumentFragment();

    rows.forEach(({ category, list }, rowIndex) => {
      // rowIndex 0 = 1-я строка (нечётная -> влево), rowIndex 1 = 2-я строка (чётная -> вправо)
      const isEven = (rowIndex + 1) % 2 === 0;
      const row = el('div', `onboarding-row ${isEven ? 'onboarding-row--right' : 'onboarding-row--left'}`);

      const label = el('div', 'onboarding-row__label', category.title);
      row.appendChild(label);

      const viewport = el('div', 'onboarding-row__viewport');
      const track = el('div', 'onboarding-row__track');

      // Повторяем набор, если артистов меньше 8, чтобы лента перекрывала всю ширину экрана
      const baseList = [...list];
      while (baseList.length < 8) baseList.push(...list);

      track.style.setProperty('--marquee-dur', `${Math.max(24, baseList.length * 3.2)}s`);

      for (const artist of baseList) track.appendChild(artistCard(artist, false));
      // Вторая половина для бесшовного зацикливания
      for (const artist of baseList) track.appendChild(artistCard(artist, true));

      viewport.appendChild(track);
      row.appendChild(viewport);
      frag.appendChild(row);
    });

    artistsHost.appendChild(frag);
    updateCount();
  }

  async function finish() {
    if (view.saving) return;
    view.saving = true;
    const previousLabel = nextBtn.textContent;
    nextBtn.disabled = true;
    skipBtn.disabled = true;
    backBtn.disabled = true;
    nextBtn.textContent = 'Сохраняем…';

    const seeds = {
      artists: [...view.artists.values()].map((artist) => ({ id: artist.id, name: artist.name })),
      genres: CATEGORIES.filter((c) => view.genres.has(c.id)).map((c) => c.title),
      timestamp: Date.now(),
    };

    try {
      const saved = await api.post('/api/settings/save', { waveSeeds: seeds, onboardingVersion });
      state.waveSeeds = saved && typeof saved === 'object' && saved.waveSeeds ? saved.waveSeeds : seeds;
      commitVersion();
      try {
        globalThis.localStorage?.setItem('onboardingVersion', String(onboardingVersion));
      } catch {
        /* ignore */
      }
      close();
      toast('Поток настроен — приятного слушания', 'ok');
    } catch (err) {
      if (view.closed) return;
      view.saving = false;
      nextBtn.disabled = false;
      skipBtn.disabled = false;
      backBtn.disabled = false;
      nextBtn.textContent = previousLabel || 'Готово';
      toast(`Не удалось сохранить настройки: ${err?.message || err}`, 'error');
    }
  }

  nextBtn.addEventListener('click', async () => {
    if (view.saving) return;
    if (view.step === 1) {
      if (!view.genres.size) {
        toast('Выберите хотя бы одно направление');
        return;
      }
      view.step = 2;
      renderStep();
      loadArtists();
      return;
    }
    await finish();
  });

  backBtn.addEventListener('click', () => {
    if (view.saving) return;
    view.step = 1;
    view.loadSeq += 1;
    artistsHost.textContent = '';
    showStatus('');
    nextBtn.disabled = false;
    renderStep();
  });

  skipBtn.addEventListener('click', () => finish());
  document.addEventListener('keydown', onKeyDown, true);

  document.body.appendChild(overlay);
  open = true;
  renderStep();
  nextBtn.focus?.();
  return true;
}

export { maybeShowOnboarding };
