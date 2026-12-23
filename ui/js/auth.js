// Yandex device login and source/bypass status.

import { $, $$ } from './dom.js';
import { loadLikes, paintLikes } from './library.js';
import { paintYandex, queueSettingsSave, renderSources } from './settings-view.js';
import { api, state } from './state.js';
import { toast } from './ui.js';

let deviceTimer = null;

// ---------------------------------------------------------------------------
// yandex device flow
// ---------------------------------------------------------------------------
async function startYandexLogin() {
  try {
    const data = await api.get('/api/yandex/login/start');
    state.deviceCode = data.device_code;
    const flow = $('[data-device-flow]');
    if (flow) flow.hidden = false;
    $('[data-device-code]').textContent = data.user_code || '—';
    $('[data-device-url]').textContent = (data.verification_url || 'ya.ru/device').replace(/^https?:\/\//, '');
    $('[data-device-state]').textContent = 'Ожидаем подтверждения…';
    $('[data-action="yandex-login"]').hidden = true;

    clearInterval(deviceTimer);
    deviceTimer = setInterval(pollYandexLogin, Math.max(3, data.interval || 5) * 1000);
  } catch (err) {
    toast(`Не удалось начать вход: ${err.message}`, 'error');
  }
}

async function pollYandexLogin() {
  if (!state.deviceCode) return;
  try {
    const data = await api.post('/api/yandex/login/poll', { device_code: state.deviceCode });
    if (data.pending) return;
    clearInterval(deviceTimer);
    deviceTimer = null;
    state.deviceCode = null;
    state.yandex = { signed_in: true, login: data.login, display_name: data.display_name, has_plus: data.has_plus };
    $('[data-device-flow]').hidden = true;
    $('[data-action="yandex-login"]').hidden = true;
    $('[data-action="yandex-logout"]').hidden = false;
    paintYandex();
    renderSources();
    toast(`Вошли как ${data.login || 'пользователь'}`, 'ok');
    document.dispatchEvent(new Event('aurora:taste-change'));
    loadLikes();
  } catch (err) {
    $('[data-device-state]').textContent = `Ошибка: ${err.message}`;
  }
}

function cancelYandexLogin() {
  clearInterval(deviceTimer);
  deviceTimer = null;
  state.deviceCode = null;
  $('[data-device-flow]').hidden = true;
  $('[data-action="yandex-login"]').hidden = false;
}


// ---------------------------------------------------------------------------
// bypass
// ---------------------------------------------------------------------------
async function refreshStatus() {
  try {
    const data = await api.get('/api/source/status');
    state.sources.yt = Boolean(data.ytdlp);
    state.bypass = data.zapret;
    renderSources();
  } catch {
    /* service may still be warming up */
  }
  // The version shown in Storage comes from the desktop shell, but the UI also
  // runs against the service alone (during development, and in a browser), so
  // the service's own version is the fallback. It is the same build.
  const label = $('[data-app-version]');
  if (label && (!label.textContent || label.textContent === '—')) {
    try {
      const health = await api.get('/api/health');
      if (health?.version) label.textContent = health.version;
    } catch {
      /* leave the dash; the shell will fill it in when it has an answer */
    }
  }
}

async function toggleBypass() {
  const enabled = Boolean(state.bypass?.running);
  try {
    const data = enabled ? await api.post('/api/zapret/stop') : await api.post('/api/zapret/start');
    if (!enabled && data && data.ok === false) {
      toast(data.error || 'Не удалось включить обход', 'error');
    } else {
      toast(enabled ? 'Обход выключен' : 'Обход включён', 'ok');
    }
    queueSettingsSave({ zapretEnabled: !enabled });
    await refreshStatus();
  } catch (err) {
    toast(err.message, 'error');
  }
}

// Wires this feature's DOM handlers (called once from app.js bindUi).
export function bindAuth() {
  // yandex
  $('[data-action="yandex-login"]')?.addEventListener('click', startYandexLogin);
  $('[data-action="cancel-yandex-login"]')?.addEventListener('click', cancelYandexLogin);
  $('[data-action="open-device-url"]')?.addEventListener('click', () => {
    const url = $('[data-device-url]').textContent;
    window.open(url.startsWith('http') ? url : `https://${url}`, '_blank');
  });
  $('[data-action="yandex-logout"]')?.addEventListener('click', async () => {
    await api.post('/api/yandex/logout');
    state.yandex = { signed_in: false };
    state.library = [];
    paintYandex();
    renderSources();
    paintLikes();
    toast('Вы вышли из Яндекс Музыки');
  });

  // bypass
  $$('[data-action="toggle-bypass"]').forEach((node) => node.addEventListener('click', toggleBypass));
}

export { startYandexLogin, pollYandexLogin, cancelYandexLogin, refreshStatus, toggleBypass };
