// Yandex device login and source/bypass status.

import { $, $$ } from './dom.js';
import { paintLikes } from './library.js';
import { paintYandex, queueSettingsSave, renderSources } from './settings-view.js';
import { api, notify, state, trackKey } from './state.js';
import { toast } from './ui.js';

let deviceTimer = null;
let loginAttempt = 0;

// ---------------------------------------------------------------------------
// yandex device flow
// ---------------------------------------------------------------------------
async function startYandexLogin() {
  const attempt = ++loginAttempt;
  $('[data-import-message]').textContent = '';
  try {
    const data = await api.get('/api/yandex/login/start');
    if (attempt !== loginAttempt) return;
    state.deviceCode = data.device_code;
    syncImportPanel();
    const flow = $('[data-device-flow]');
    if (flow) flow.hidden = false;
    $('[data-device-code]').textContent = data.user_code || '—';
    $('[data-device-url]').textContent = (data.verification_url || 'ya.ru/device').replace(/^https?:\/\//, '');
    $('[data-device-state]').textContent = 'Ожидаем подтверждения…';
    $('[data-action="yandex-login"]').hidden = true;

    clearInterval(deviceTimer);
    deviceTimer = setInterval(pollYandexLogin, Math.max(3, data.interval || 5) * 1000);
  } catch (err) {
    if (attempt !== loginAttempt) return;
    $('[data-import-message]').textContent = err.message;
    toast(`Не удалось начать вход: ${err.message}`, 'error');
  }
}

async function pollYandexLogin() {
  const code = state.deviceCode;
  if (!code) return;
  try {
    const data = await api.post('/api/yandex/login/poll', { device_code: state.deviceCode });
    if (code !== state.deviceCode || data.pending) return;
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
    syncImportPanel();
  } catch (err) {
    if (code !== state.deviceCode) return;
    $('[data-device-state]').textContent = `Ошибка: ${err.message}`;
  }
}

function cancelYandexLogin() {
  loginAttempt++;
  clearInterval(deviceTimer);
  deviceTimer = null;
  state.deviceCode = null;
  syncImportPanel();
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
  bindImportPanel();
  $('[data-action="yandex-login"]')?.addEventListener('click', () => {
    hideImportPanel();
    startYandexLogin();
  });
  $('[data-action="cancel-yandex-login"]')?.addEventListener('click', cancelYandexLogin);
  $('[data-action="open-device-url"]')?.addEventListener('click', () => {
    const url = $('[data-device-url]').textContent;
    window.open(url.startsWith('http') ? url : `https://${url}`, '_blank');
  });
  $('[data-action="yandex-logout"]')?.addEventListener('click', async () => {
    await api.post('/api/yandex/logout');
    state.yandex = { signed_in: false };
    document.dispatchEvent(new Event('aurora:yandex-logout'));
    hideImportPanel();
    syncImportPanel();
    paintYandex();
    renderSources();
    paintLikes();
    toast('Вы вышли из Яндекс Музыки');
  });

  // bypass
  $$('[data-action="toggle-bypass"]').forEach((node) => node.addEventListener('click', toggleBypass));
}

export { startYandexLogin, pollYandexLogin, cancelYandexLogin, refreshStatus, toggleBypass };

// Both entry points share one panel and the settings device flow.
let deviceParent;
function syncImportPanel() {
  const signed = Boolean(state.yandex.signed_in);
  $('[data-import-login]').hidden = signed || Boolean(state.deviceCode);
  $('[data-import-options]').hidden = !signed;
  document.dispatchEvent(new Event('aurora:account-change'));
}

export function showImportPanel(host) {
  const panel = $('[data-import-panel]');
  const flow = $('[data-device-flow]');
  deviceParent ??= flow.parentNode;
  host.append(panel);
  $('[data-import-device]').append(flow);
  panel.hidden = false;
  $('[data-import-toggle]').setAttribute('aria-expanded', String(host === $('[data-import-home]')));
  resetPreview();
  syncImportPanel();
}

export function hideImportPanel() {
  const panel = $('[data-import-panel]');
  if (panel.hidden) return;
  panel.hidden = true;
  resetPreview();
  if (!state.yandex.signed_in) cancelYandexLogin();
  deviceParent.append($('[data-device-flow]'));
  $('[data-import-home]').append(panel);
  $('[data-import-toggle]').setAttribute('aria-expanded', 'false');
}

function bindImportPanel() {
  $('[data-import-toggle]').addEventListener('click', () => {
    if ($('[data-import-panel]').hidden) showImportPanel($('[data-import-home]'));
    else hideImportPanel();
  });
  $('[data-import-login]').addEventListener('click', startYandexLogin);
  const periods = $$('[data-import-options] [data-scope]');
  const list = $('[data-import-list]');
  const all = $('[data-import-all]');
  const submit = $('[data-import-submit]');
  const message = $('[data-import-message]');
  let tracks = [];
  let request = 0;
  let saving = false;

  resetPreview = () => {
    request++;
    tracks = [];
    list.replaceChildren();
    $('[data-import-preview]').hidden = true;
    message.textContent = '';
    periods.forEach(button => button.setAttribute('aria-pressed', 'false'));
  };

  function updateSelection() {
    const count = list.querySelectorAll('input:checked').length;
    all.checked = count === tracks.length;
    all.indeterminate = count > 0 && !all.checked;
    submit.disabled = !count || saving;
    submit.textContent = `Добавить выбранные · ${count}`;
  }
  all.addEventListener('change', () => {
    for (const box of list.querySelectorAll('input')) box.checked = all.checked;
    updateSelection();
  });
  list.addEventListener('change', updateSelection);

  for (const button of periods) {
    button.addEventListener('click', async () => {
      resetPreview();
      const seq = request;
      button.setAttribute('aria-pressed', 'true');
      message.textContent = 'Загружаем лайки…';
      try {
        const result = await api.post('/api/yandex/likes/preview', { scope: button.dataset.scope });
        if (seq !== request) return;
        const seen = new Set(state.library.map(trackKey));
        const rows = document.createDocumentFragment();
        for (const track of result.tracks) {
          const key = trackKey(track);
          if (seen.has(key)) continue;
          seen.add(key);
          tracks.push(track);
          const row = document.createElement('label');
          const box = document.createElement('input');
          box.type = 'checkbox';
          box.checked = true;
          row.append(box, `${track.title} — ${track.artist}`);
          rows.append(row);
        }
        list.append(rows);
        message.textContent = tracks.length ? '' : 'В этой подборке новых треков нет.';
        $('[data-import-preview]').hidden = !tracks.length;
        updateSelection();
      } catch (error) {
        if (seq === request) message.textContent = error.message;
      }
    });
  }

  submit.addEventListener('click', async () => {
    if (saving) return;
    const seq = request;
    const seen = new Set(state.library.map(trackKey));
    const selected = tracks.filter((track, i) => list.children[i].firstChild.checked && !seen.has(trackKey(track)))
      .map(track => ({ ...track, imported_from_yandex: true }));
    saving = true;
    submit.disabled = true;
    periods.forEach(button => button.disabled = true);
    try {
      const library = [...state.library, ...selected];
      await api.post('/api/likes', { tracks: library });
      state.library = library;
      notify();
      paintLikes();
      if (seq === request) {
        resetPreview();
        message.textContent = `Добавлено треков: ${selected.length}`;
      }
      document.dispatchEvent(new Event('aurora:taste-change'));
    } catch (error) {
      if (seq === request) message.textContent = error.message;
    } finally {
      saving = false;
      periods.forEach(button => button.disabled = false);
      updateSelection();
    }
  });
}

let resetPreview = () => {};
