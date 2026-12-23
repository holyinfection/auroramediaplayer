// First-launch onboarding (SPEC_04 §5): fullscreen borderless flow with marquee artist rows.

import { api, setSettings, state } from './state.js';
import { findArtist, normalizeArtist, portrait, relatedArtists } from './artist-discovery.js';
import { showImportPanel, hideImportPanel } from './auth.js';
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

function commitVersion(waveSeeds = state.waveSeeds) {
  setSettings({ ...state.settings, onboardingVersion, waveSeeds });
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

async function artistsForCategory(category) {
  const names = category.artists || [];
  const related = await relatedArtists(names);
  const byName = new Map(related.map((artist) => [artist.name.toLowerCase(), artist]));
  const keys = new Set([...names.map((name) => name.toLowerCase()), ...byName.keys()]);
  const hits = await Promise.all([...keys].slice(0, 16).map(async (key) => {
    const artist = byName.get(key);
    if (artist?.cover) return artist;
    const match = await findArtist(artist?.name || key);
    return artist && match?.id !== artist.id ? artist : match;
  }));
  return [...new Map(hits.filter(Boolean).map((artist) => [artist.id, artist])).values()];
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
  if (artist.cover) holder.appendChild(portrait(artist));
  return holder;
}

async function maybeShowOnboarding() {
  if (open || completed()) return false;
  if (typeof document === 'undefined' || !document.body) return false;

  const stale = document.querySelector('[data-modal="onboarding"]');
  if (stale) stale.remove();

  const prior = state.waveSeeds || state.settings?.waveSeeds || {};
  const view = {
    step: 0,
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
            <span class="onboarding__dot"></span>
          </div>
        </div>
        <h2 class="onboarding__title" id="onboarding-title">Настроим ваш Поток</h2>
        <p class="onboarding__lead" data-onboarding-lead>Выберите направления — под них соберём волну и подскажем артистов.</p>
      </header>

      <div class="onboarding__body">
        <div class="onboarding__step" data-onboarding-step="0"></div>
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
    document.removeEventListener('aurora:account-change', accountLabels);
    hideImportPanel();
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
  function accountLabels() {
    if (view.step !== 0) return;
    const signed = state.yandex.signed_in;
    titleNode.textContent = signed ? 'Перенести любимые треки?' : 'Подключить Яндекс Музыку?';
    leadNode.textContent = signed
      ? 'Выберите подборку и отметьте нужные треки. Лайки из «Любимого» повторно не добавятся.'
      : 'После входа вы сможете выбрать, какие лайки добавить. Подключить аккаунт можно и позже в настройках.';
    nextBtn.textContent = signed ? 'Далее' : 'Продолжить без Яндекса';
  }
  document.addEventListener('aurora:account-change', accountLabels);

  function renderStep() {
    const account = q('[data-onboarding-step="0"]');
    account.hidden = view.step !== 0;
    skipBtn.hidden = view.step === 0;
    overlay.querySelector('[data-onboarding-step="1"]').hidden = view.step !== 1;
    overlay.querySelector('[data-onboarding-step="2"]').hidden = view.step !== 2;
    backBtn.hidden = view.step === 0;
    nextBtn.textContent = view.step === 1 ? 'Далее' : 'Готово';
    dots.forEach((dot, index) => dot.classList.toggle('is-active', index === view.step));
    if (view.step === 0) {
      countNode.textContent = '';
      showImportPanel(account);
      return;
    }
    hideImportPanel();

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
      artists: [...view.artists.values()].map((artist) => ({ id: artist.id, name: artist.name, cover: artist.cover })),
      genres: CATEGORIES.filter((c) => view.genres.has(c.id)).map((c) => c.title),
      timestamp: Date.now(),
    };

    try {
      const saved = await api.post('/api/settings/save', { waveSeeds: seeds, onboardingVersion });
      commitVersion(saved?.waveSeeds ?? seeds);
      document.dispatchEvent(new Event('aurora:taste-change'));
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
    if (view.step === 0) {
      view.step = 1;
      renderStep();
      return;
    }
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
    view.step -= 1;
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
