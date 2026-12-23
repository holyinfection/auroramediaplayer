// Updates: update veil, install hand-off and update status wiring.

import { $ } from './dom.js';
import { icon } from './icons.js';
import { state } from './state.js';
import { notice, toast } from './ui.js';

// ---------------------------------------------------------------------------
// updates
// ---------------------------------------------------------------------------
// Updates are pushed from the main process, so this only paints the state and
// forwards the two user actions. A build without an update feed reports
// "disabled" and keeps the panel quiet rather than showing an error.
//
// An update is also the only moment the player hides itself: the veil in
// index.html takes over the window while the build downloads and installs, so
// the user is never dropped onto a bare NSIS window mid-track. The restart
// happens only after the installer has finished writing files.

/** Elements of the update veil, resolved once. */
function updateVeil() {
  return {
    veil: $('[data-update-veil]'),
    phase: $('[data-update-phase]'),
    title: $('[data-update-title]'),
    sub: $('[data-update-sub]'),
    art: $('[data-update-cover]'),
    fill: $('[data-update-fill]'),
    percent: $('[data-update-percent]'),
    size: $('[data-update-size]'),
  };
}

/** Show or hide the veil, keeping focus and screen readers in mind. */
function setVeil(open) {
  const { veil } = updateVeil();
  if (!veil) return;
  // `hidden` alone would snap the panel on and off. The class drives a real
  // fade, and `hidden` is cleared first so the transition has a box to run in;
  // on the way out `hidden` is set again only after the fade has finished.
  if (open) {
    if (!veil.hidden && veil.classList.contains('is-visible')) return;
    veil.hidden = false;
    // Force a frame so the browser does not fold the two states together.
    void veil.offsetWidth;
    veil.classList.add('is-visible');
  } else {
    if (veil.hidden && !veil.classList.contains('is-visible')) return;
    veil.classList.remove('is-visible');
    clearTimeout(setVeil._timer);
    setVeil._timer = setTimeout(() => {
      if (!veil.classList.contains('is-visible')) veil.hidden = true;
    }, 380);
  }
  document.body.classList.toggle('is-updating', open);
  // The player is decorative while the veil is up; drop keyboard reach into it.
  const shell = $('.app') || $('.shell');
  if (shell) shell.inert = open;
  if (open) veil.setAttribute('aria-busy', 'true');
  else veil.removeAttribute('aria-busy');
}

/**
 * Paint the veil for one update state.
 *
 * The wording is written for the four things a person actually cares about:
 * is it downloading, how much is left, is it installing, and do I have to do
 * anything. Percentages only appear when they are real.
 */
function paintVeil(status, { percent, version } = {}) {
  const parts = updateVeil();
  if (!parts.veil) return;
  const state = status?.state || 'idle';

  // The veil only exists for work in progress and for the final confirmation.
  // `available` is deliberately not in this list: a version that has merely
  // been found is announced by the corner notice, and covering the player
  // before the listener has agreed to anything would be the very behaviour the
  // brief asked to remove.
  const visible = ['downloading', 'installing', 'ready', 'done'].includes(state);
  setVeil(visible);
  if (!visible) return;

  parts.veil.dataset.state = state;
  const covered = Math.max(0, Math.min(100, Math.round(percent ?? status?.percent ?? 0)));
  if (parts.art) parts.art.style.setProperty('--update-progress', String(covered));
  if (parts.fill) parts.fill.style.width = `${covered}%`;
  if (parts.percent) parts.percent.textContent = `${covered}%`;
  if (parts.size) parts.size.textContent = version ? `версия ${version}` : '';

  const copy = {
    available: ['Обновление', 'Готовим загрузку', 'Сейчас начнём скачивать новую версию.'],
    downloading: ['Обновление', 'Скачиваем новую версию', 'Плеер продолжит играть, пока идёт загрузка.'],
    installing: ['Установка', 'Устанавливаем обновление', 'Подтвердите установку в окне Windows. Aurora откроется автоматически.'],
    ready: ['Установка', 'Обновление готово', 'Перезапускаем плеер, чтобы применить новую версию.'],
    done: ['Готово', 'Обновление установлено', 'Всё на месте. Можно слушать дальше.'],
  }[state];
  if (copy) {
    if (parts.phase) parts.phase.textContent = copy[0];
    if (parts.title) parts.title.textContent = copy[1];
    if (parts.sub) parts.sub.textContent = copy[2];
  }

  // The mark changes with the phase: an arrow while work is happening, a tick
  // once there is nothing left to do.
  const mark = parts.veil.querySelector('.updateveil__mark');
  if (mark) {
    const wanted = state === 'done' ? 'check' : 'download';
    if (mark.dataset.mark !== wanted) {
      mark.dataset.mark = wanted;
      mark.innerHTML = icon(wanted);
    }
  }

  // While the installer runs there is no real percentage; showing one would be
  // an invention, so the bar switches to an indeterminate slide.
  if (parts.percent) parts.percent.hidden = state === 'installing';
  if (parts.size) parts.size.hidden = !version;
}

/**
 * Ask the main process to install, then keep the veil up until the window goes
 * away. The installer replaces the app's own files, so the process is expected
 * to exit; if it does not, the veil is released after a while rather than
 * trapping the user in front of a frozen progress bar.
 */
async function installUpdate() {
  const label = $('[data-update-state]');
  const note = $('[data-update-note]');
  const installBtn = $('[data-action="install-update"]');
  if (installBtn) installBtn.disabled = true;
  paintVeil({ state: 'installing', percent: 100 });
  if (label) label.textContent = 'Устанавливаем обновление';
  if (note) note.textContent = 'Плеер перезапустится сам.';

  let ok = false;
  let reason = '';
  try {
    const reply = await window.auroraHost?.update?.('install');
    ok = Boolean(reply?.ok);
    reason = reply?.status?.message;
  } catch {
    ok = false;
  }
  if (!ok) {
    // The install call failed, so hand the window back instead of leaving it
    // covered by a veil that will never finish.
    if (label) label.textContent = 'Не удалось установить обновление';
    if (note) note.textContent = reason || 'Повторите проверку обновлений.';
    if (installBtn) installBtn.disabled = false;
    paintVeil({ state: 'idle' });
    toast('Не удалось запустить установку', 'error');
  }
}

function bindUpdates() {
  const label = $('[data-update-state]');
  const note = $('[data-update-note]');
  const bar = $('[data-update-bar]');
  const checkBtn = $('[data-action="check-updates"]');
  const installBtn = $('[data-action="install-update"]');
  if (!label) return;

  let phase = 'idle';
  let installing = false;
  const paint = (status) => {
    if (!status) return;
    phase = status.state;
    const map = {
      idle: ['Проверяем обновления', 'Загрузка начнётся после подтверждения.'],
      checking: ['Проверяем обновления…', 'Это занимает пару секунд.'],
      current: ['Версия актуальна', 'Обновлений нет.'],
      available: ['Найдено обновление', `Доступна версия ${status.version || ''}. Нажмите «Обновить».`.trim()],
      downloading: ['Скачиваем обновление', `${status.percent || 0}%`],
      ready: ['Обновление готово', `Версия ${status.version || ''} скачана.`.trim()],
      installing: ['Установка обновления', 'Подтвердите запрос Windows.'],
      error: ['Ошибка обновления', status.message || 'Проверьте интернет.'],
      unavailable: ['Обновления недоступны', status.message || ''],
      disabled: ['Обновления недоступны в этой сборке', 'Обновляется только установленная версия.'],
    };
    const [title, subtitle] = map[status.state] || ['Обновления', ''];
    label.textContent = title;
    if (note) note.textContent = subtitle;

    const downloading = status.state === 'downloading';
    if (bar) {
      bar.hidden = !downloading;
      const span = bar.firstElementChild;
      if (span) span.style.width = `${status.percent || 0}%`;
    }
    if (installBtn) {
      installBtn.hidden = !['available', 'ready'].includes(phase);
      installBtn.disabled = installing;
      installBtn.textContent = phase === 'ready' ? 'Установить и перезапустить' : 'Обновить';
    }
    if (checkBtn) checkBtn.disabled = ['checking', 'downloading', 'ready', 'installing'].includes(phase);
    if (phase !== 'ready' || installing) paintVeil(status);
  };

  let offered;
  let noticeClose;
  async function applyUpdate() {
    if (installing || !['available', 'ready'].includes(phase)) return;
    installing = true;
    noticeClose?.();
    noticeClose = null;
    try {
      if (phase === 'available') {
        paint({ state: 'downloading', percent: 0 });
        const reply = await window.auroraHost.update('download');
        if (!reply?.ok || reply.status?.state !== 'ready') {
          throw new Error(reply?.status?.message || 'Загрузка не завершена');
        }
      }
      // The download promise resolves after electron-updater verifies the
      // installer. Do not rely on the veil being visible or on a timer.
      await installUpdate();
    } catch (error) {
      paint({ state: 'error', message: error.message });
      toast('Не удалось загрузить обновление', 'error');
    } finally {
      installing = false;
      offered = null;
      if (installBtn) installBtn.disabled = false;
    }
  }

  function receive(status) {
    if (!status) return;
    paint(status);
    if (phase !== 'available' || !status.version || offered === status.version) return;
    // The settings button is already an offer. A second one can cover it.
    if (installBtn?.getClientRects().length) {
      noticeClose?.();
      noticeClose = null;
      return;
    }
    offered = status.version;
    noticeClose?.();
    noticeClose = notice({
      title: 'Доступно обновление',
      text: `Версия ${status.version}. После установки Aurora откроется сама.`,
      action: 'Обновить',
      onAction: applyUpdate,
    });
  }
  window.auroraHost?.onUpdateStatus?.(receive);
  window.auroraHost?.update?.('get').then(reply => {
    if (phase === 'idle') receive(reply?.status);
  }).catch(() => {});

  // First launch after an install: say so, then get out of the way. This is
  // the answer to "did it actually update?" that a progress bar leaves open.
  window.auroraHost
    ?.update?.('installed')
    .then((reply) => {
      if (reply?.failed) {
        const message = `Версия ${reply.target} не установлена. Запущена Aurora ${reply.current}. Повторите обновление и подтвердите запрос Windows.`;
        toast(message, 'error');
        if (note) note.textContent = message;
        return;
      }
      if (!reply?.to) return;
      const parts = updateVeil();
      if (!parts.veil) return;
      // Going through paintVeil() keeps the mark, the arc and the bar consistent
      // with every other state; only the copy needs the version numbers.
      paintVeil({ state: 'done', percent: 100 }, { percent: 100, version: reply.to });
      if (parts.sub) {
        parts.sub.textContent = reply.from
          ? `Aurora ${reply.from} обновилась до ${reply.to}. Можно слушать дальше.`
          : `Версия ${reply.to}. Можно слушать дальше.`;
      }
      if (parts.percent) parts.percent.textContent = '';
      if (parts.size) parts.size.textContent = `версия ${reply.to}`;
      // Nothing to click here: the veil fades on its own.
      setTimeout(() => setVeil(false), 4200);
    })
    .catch(() => {});

  checkBtn?.addEventListener('click', () => {
    noticeClose?.();
    noticeClose = null;
    label.textContent = 'Проверяем обновления…';
    window.auroraHost?.update?.('check').then((reply) => paint(reply?.status)).catch(() => {});
  });
  installBtn?.addEventListener('click', applyUpdate);
  $('[data-action="update-later"]')?.addEventListener('click', () => setVeil(false));
}

export { updateVeil, setVeil, paintVeil, installUpdate, bindUpdates };
