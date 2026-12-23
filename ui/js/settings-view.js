// Settings view: persisted settings, theme, wallpaper, visualizer and equalizer controls.

import { $, $$, debounce } from './dom.js';
import { actions } from './actions.js';
import { mediaTypes, uploadMedia } from './artwork.js';
import { setWallpaperUrl } from './fileurl.js';
import { setIcon } from './icons.js';
import { engine, eq, visualizer } from './instances.js';
import { setDiscordEnabled } from './presence.js';
import { api, pendingSettings, setPendingSettings, setSettings, settings, state } from './state.js';
import { toast } from './ui.js';
import { clearImportedLikes } from './import-link.js';

// The visualizer can follow the accent or use a colour of its own. Only the
// accent option tracks the accent setting; the rest are fixed so the listener
// can keep the bars calm while the accent is loud.
const VIZ_COLORS = {
  warm: '#e0a45e',
  cool: '#7aa3c2',
  mono: '#9aa1ab',
};

function vizColor() {
  const choice = settings?.vizColor || 'accent';
  if (choice === 'custom') return settings?.vizCustom || '#e0a45e';
  if (choice === 'accent') return settings?.accent || '#e0a45e';
  return VIZ_COLORS[choice] || settings?.accent || '#e0a45e';
}

function paintDiscord() {
  const enabled = settings?.discordEnabled !== false;
  $$('[data-discord-toggle]').forEach((node) => node.setAttribute('aria-pressed', String(enabled)));
}

function applyVisualizer() {
  const enabled = settings?.vizEnabled !== false;
  const type = settings?.vizType || 'edges';
  const look = settings?.vizLook || 'bars';
  const layout = settings?.vizLayout || 'single';
  const sides = Array.isArray(settings?.vizSides) && settings.vizSides.length
    ? settings.vizSides
    : ['left', 'right'];
  const edgeWidth = settings?.vizEdgeWidth ?? 10;
  const centerSize = settings?.vizCenterSize ?? 42;

  visualizer.configure({
    __color: vizColor(),
    vizEnabled: enabled,
    vizType: type,
    vizLook: look,
    vizLayout: layout,
    vizSides: sides,
    vizEdgeWidth: edgeWidth,
    vizCenterSize: centerSize,
    vizIntensity: settings?.vizIntensity ?? 1,
    vizOpacity: settings?.vizOpacity ?? 1,
    vizFill: settings?.vizFill !== false,
    vizPlayerMini: settings?.vizPlayerMini !== false,
    vizPlayerCover: settings?.vizPlayerCover === true,
  });
  // The strip and the cover canvas only get a size once they are visible, and
  // they were display:none until just now.
  visualizer.resize();
  if (enabled) visualizer.start();

  $$('[data-viz-toggle]').forEach((node) => node.setAttribute('aria-pressed', String(enabled)));
  const stateLabel = $('[data-viz-state]');
  if (stateLabel) stateLabel.textContent = enabled ? 'вкл' : 'выкл';
  $$('[data-viz-color]').forEach((node) => {
    const active = (settings?.vizColor || 'accent') === node.dataset.vizColor;
    node.classList.toggle('is-active', active);
  });
  const custom = $('[data-viz-custom]');
  // The picker owns its colour outright. Falling back to the accent made it
  // move whenever the accent was changed, which read as the preset resetting.
  if (custom) custom.value = settings?.vizCustom || '#e0a45e';

  // Which place the visualizer lives in.
  $$('[data-viz-type]').forEach((node) => {
    const active = node.dataset.vizType === type;
    node.classList.toggle('is-active', active);
    node.setAttribute('aria-checked', String(active));
  });
  // Only the controls that belong to the chosen type are shown. A mini strip
  // has no sides to pick, and a circle has no look.
  $$('[data-viz-only]').forEach((node) => {
    const scope = node.dataset.vizOnly;
    node.hidden = scope === 'look' ? !['mini', 'edges'].includes(type) : scope !== type;
  });

  // Sides: pressed state, plus a count in the middle of the sketch.
  $$('[data-viz-side]').forEach((node) => {
    node.setAttribute('aria-pressed', String(sides.includes(node.dataset.vizSide)));
  });
  const count = $('[data-viz-sides-count]');
  if (count) count.textContent = String(sides.length);

  // Sliders.
  const bind = (selector, value, label, format) => {
    const input = $(selector);
    if (input) input.value = String(value);
    const out = $(label);
    if (out) out.textContent = format(value);
  };
  bind('[data-viz-edge-width]', edgeWidth, '[data-viz-edge-width-value]', (v) => `${v}%`);
  bind('[data-viz-center-size]', centerSize, '[data-viz-center-size-value]', (v) => `${v}%`);
  bind('[data-viz-intensity]', Math.round((settings?.vizIntensity ?? 1) * 100),
    '[data-viz-intensity-value]', (v) => `${v}%`);
  bind('[data-viz-opacity]', Math.round((settings?.vizOpacity ?? 1) * 100),
    '[data-viz-opacity-value]', (v) => `${v}%`);

  // Look, layers and fill: state on the buttons, since they are not inputs.
  $$('[data-viz-look]').forEach((node) => {
    node.setAttribute('aria-checked', String(node.dataset.vizLook === look));
  });
  $$('[data-viz-layout]').forEach((node) => {
    node.setAttribute('aria-checked', String(node.dataset.vizLayout === layout));
  });
  const fill = settings?.vizFill !== false;
  $$('[data-viz-fill]').forEach((node) => {
    node.setAttribute('aria-checked', String((node.dataset.vizFill === '1') === fill));
  });
  const coverToggle = $('[data-viz-player-cover-toggle]');
  if (coverToggle) coverToggle.setAttribute('aria-pressed', String(settings?.vizPlayerCover === true));
  const miniToggle = $('[data-viz-player-mini-toggle]');
  if (miniToggle) miniToggle.setAttribute('aria-pressed', String(settings?.vizPlayerMini !== false));
}

const ACCENTS = ['#e0a45e', '#d98a5c', '#c9a227', '#8fb07a', '#7aa3c2', '#b58ac4', '#c98a8a'];

/** Black or white text for a given background, by perceived brightness. */
function readableInk(color) {
  const hex = String(color || '').replace('#', '');
  if (hex.length !== 6 && hex.length !== 3) return '#000000';
  const full = hex.length === 3 ? hex.split('').map((c) => c + c).join('') : hex;
  const r = parseInt(full.slice(0, 2), 16);
  const g = parseInt(full.slice(2, 4), 16);
  const b = parseInt(full.slice(4, 6), 16);
  if ([r, g, b].some((v) => Number.isNaN(v))) return '#000000';
  // Rec. 601 luma is close enough for the two-value choice made here.
  const luma = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luma > 0.62 ? '#1a1409' : '#ffffff';
}

/** The accent at low opacity, as a plain rgba string for the same reason. */
function accentSoft(color, alpha = 0.16) {
  const hex = String(color || '').replace('#', '');
  const full = hex.length === 3 ? hex.split('').map((c) => c + c).join('') : hex;
  if (full.length !== 6) return `rgba(224, 164, 94, ${alpha})`;
  const r = parseInt(full.slice(0, 2), 16);
  const g = parseInt(full.slice(2, 4), 16);
  const b = parseInt(full.slice(4, 6), 16);
  if ([r, g, b].some((v) => Number.isNaN(v))) return `rgba(224, 164, 94, ${alpha})`;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

const saveSettingsDebounced = debounce(() => flushSettings(), 420);

// ---------------------------------------------------------------------------
// settings
// ---------------------------------------------------------------------------
function queueSettingsSave(patch) {
  Object.assign(pendingSettings, patch);
  saveSettingsDebounced();
}

async function flushSettings() {
  if (!api || !Object.keys(pendingSettings).length) return;
  const patch = pendingSettings;
  setPendingSettings({});
  try {
    setSettings(await api.post('/api/settings/save', patch));
  } catch (err) {
    toast(`Не удалось сохранить настройки: ${err.message}`, 'error');
  }
}

function applySettings(next) {
  setSettings({ ...(settings || {}), ...(next || {}) });
  document.body.dataset.skin = settings.skin || 'standard';
  document.body.dataset.theme = settings.theme || 'dark';

  // The accent has to live on <body>, not <html>: themes such as the wallpaper
  // one declare their own --accent on body, and an inline value on html loses
  // to it for every element inside. The soft tint is derived here for the same
  // reason, since it would otherwise mix against the theme's colour.
  const accentNode = document.body;
  const accent = settings.accent || '#e0a45e';
  accentNode.style.setProperty('--accent', accent);
  // Text sitting on top of the accent has to stay readable for whatever
  // colour the user picks, so the ink is computed from the accent's
  // brightness instead of being a fixed token.
  accentNode.style.setProperty('--accent-ink', readableInk(accent));
  accentNode.style.setProperty('--accent-soft', accentSoft(accent));
  const gradient = settings.gradient || ['#1b1a18', '#3a2f24', '#0f1012'];
  accentNode.style.setProperty('--grad-1', gradient[0]);
  accentNode.style.setProperty('--grad-2', gradient[1]);
  accentNode.style.setProperty('--grad-3', gradient[2]);
  accentNode.style.setProperty('--wallpaper-dim', String(settings.wallpaperDim ?? 0.45));

  applyWallpaper(settings.wallpaper);
  applyVisualizer();
  // SPEC_05 §1–2: the engine reads these at pause/start time, and the gain
  // stage is rewired as soon as the «Выравнивать громкость» switch changes.
  engine.settings = settings;
  engine.applyAutoGain(settings.autoGain !== false);
  setDiscordEnabled(settings.discordEnabled !== false);
  paintDiscord();
  paintSettingsControls();
}


// Test seam for the colour audit: applies an accent and a theme in one go
// without writing to the user's stored settings.
window.__setAccentForTest = (accent, theme) => {
  applySettings({ accent, ...(theme ? { theme } : {}) });
};


let wallpaperRequest = 0;
function applyWallpaper(path) {
  const layer = $('.wallpaper');
  if (!layer) return;
  const token = ++wallpaperRequest;
  const current = layer.querySelector('.wallpaper__media');
  if (current && path && settings.theme === 'image' && current.dataset.path === path) return;
  layer.querySelectorAll('img, video').forEach((node) => node.remove());
  setWallpaperUrl('');
  // The media only belongs to the wallpaper theme. On dark, light or
  // gradient the layer must stay empty, otherwise the old picture keeps
  // showing through.
  const theme = settings.theme || 'dark';
  if (!path || theme !== 'image') return;

  const isVideo = /\.(mp4|webm)$/i.test(path);
  const attach = (src) => {
    if (token !== wallpaperRequest) return;   // a newer wallpaper won
    setWallpaperUrl(src);
    const layerNow = $('.wallpaper');
    if (!layerNow) return;
    layerNow.querySelectorAll('img, video').forEach((node) => node.remove());
    if (isVideo) {
      const video = document.createElement('video');
      video.dataset.path = path;
      video.className = 'wallpaper__media';
      video.src = src;
      video.autoplay = true;
      video.loop = true;
      video.muted = true;
      video.playsInline = true;
      layerNow.prepend(video);
    } else {
      const img = document.createElement('img');
      img.dataset.path = path;
      img.className = 'wallpaper__media';
      img.src = src;
      img.alt = '';
      layerNow.prepend(img);
    }
  };

  if (path.startsWith('/media/artwork/')) return attach(api.base + path);
  if (/^(https?|data):/i.test(path)) {
    attach(path);
    return;
  }
  // Local file: ask the service for a data URL, since http pages cannot
  // read file:// directly.
  api
    .get('/api/local-file', { path })
    .then((data) => attach(`data:${data.type};base64,${data.data}`))
    .catch((err) => toast(`Фон не загрузился: ${err.message}`, 'error'));
}

function paintSettingsControls() {
  const skin = settings.skin || 'standard';
  $$('[data-skin]').forEach((node) => node.classList.toggle('is-active', node.dataset.skin === skin));

  const theme = settings.theme || 'dark';
  $$('[data-theme]').forEach((node) => {
    if (node.dataset.theme) node.classList.toggle('is-active', node.dataset.theme === theme);
  });

  const wallpaperField = $('[data-wallpaper-field]');
  if (wallpaperField) wallpaperField.hidden = theme !== 'image';
  const gradientField = $('[data-gradient-field]');
  if (gradientField) gradientField.hidden = theme !== 'gradient';

  const name = $('[data-wallpaper-name]');
  if (name) name.textContent = settings.wallpaper?.startsWith('/media/artwork/') ? 'Заменить фон' : settings.wallpaper ? settings.wallpaper.split(/[\\/]/).pop() : 'Загрузить фон';
  const clear = $('[data-action="clear-wallpaper"]');
  if (clear) clear.hidden = !settings.wallpaper;

  const dim = $('[data-wallpaper-dim]');
  if (dim) dim.value = String(Math.round((settings.wallpaperDim ?? 0.45) * 100));
  const dimValue = $('[data-wallpaper-dim-value]');
  if (dimValue) dimValue.textContent = `${Math.round((settings.wallpaperDim ?? 0.45) * 100)}%`;

  const gradient = settings.gradient || ['#1b1a18', '#3a2f24', '#0f1012'];
  $$('[data-gradient-color]').forEach((input) => {
    input.value = gradient[Number(input.dataset.gradientColor)] || '#000000';
  });

  $$('[data-preset]').forEach((node) => node.classList.toggle('is-active', node.dataset.preset === settings.eqPreset));
  paintAccent();

  // There are two bypass switches (sidebar + settings), so paint them all.
  $$('[data-bypass-toggle]').forEach((node) => {
    node.setAttribute('aria-pressed', String(Boolean(settings.zapretEnabled)));
  });
  $$('[data-youtube-toggle]').forEach((node) => {
    node.setAttribute('aria-pressed', String(settings.ytEnabled !== false));
  });
}

function renderSources() {
  // A source mark is a lit or unlit icon: green works, grey offline,
  // amber means SoundCloud is going through the system proxy, not ours.
  const scState = state.bypass?.running ? 'ok' : 'direct';
  const rows = {
    yandex: state.yandex.signed_in ? 'ok' : 'off',
    soundcloud: scState,
    youtube: state.sources.yt ? 'ok' : 'off',
  };
  const titles = {
    ok: 'работает',
    off: 'не подключено',
    direct: 'идёт напрямую, без прокси приложения',
  };
  Object.entries(rows).forEach(([key, kind]) => {
    const node = $(`[data-source-row="${key}"]`);
    if (!node) return;
    node.dataset.state = kind;
    const name = { yandex: 'Яндекс Музыка', soundcloud: 'SoundCloud', youtube: 'YouTube Music' }[key];
    node.title = `${name}: ${titles[kind]}`;
    node.setAttribute('aria-label', `${name}: ${titles[kind]}`);
  });

  // The switches must reflect what is actually running, otherwise the UI
  // keeps showing the previous state after a toggle.
  const running = Boolean(state.bypass?.running);
  $$('[data-bypass-toggle]').forEach((node) => {
    node.setAttribute('aria-pressed', String(running));
  });

  const bypassStatus = $('[data-bypass-status]');
  if (bypassStatus) {
    const s = state.bypass;
    if (!s) bypassStatus.textContent = '—';
    else if (!s.running) bypassStatus.textContent = s.error || 'выключен';
    else {
      const parts = [`порт ${s.port}`];
      if (s.splits > 0) parts.push(`разрезов ${s.splits}`);
      bypassStatus.textContent = parts.join(' · ');
    }
  }
}

function paintYandex() {
  const signed = state.yandex.signed_in;
  const label = $('[data-yandex-state]');
  if (label) {
    label.textContent = signed
      ? `${state.yandex.display_name || state.yandex.login || 'аккаунт'}${state.yandex.has_plus ? ' · Плюс' : ''}`
      : 'Не подключено';
  }
  const loginBtn = $('[data-action="yandex-login"]');
  if (loginBtn) loginBtn.hidden = signed;
  const logoutBtn = $('[data-action="yandex-logout"]');
  if (logoutBtn) logoutBtn.hidden = !signed;
}

// The bar button only opens the panel; the switch inside it turns the
// equalizer on and off. Keeping them apart is what makes the toggle work.
function toggleEqDrawer() {
  const drawer = $('[data-eq-drawer]');
  if (!drawer) return;
  drawer.hidden = !drawer.hidden;
  $('[data-action="toggle-eq"]')?.classList.toggle('is-active', !drawer.hidden);
}

function toggleEqEnabled() {
  setEqEnabled(!settings?.eqEnabled);
}

/** Turn the equalizer on or off without touching the preset curve. */
function setEqEnabled(enabled) {
  applySettings({ eqEnabled: enabled });
  queueSettingsSave({ eqEnabled: enabled });
  engine.setEnabled(enabled);
  paintEqEnabled();
}

function paintEqEnabled() {
  const enabled = Boolean(settings?.eqEnabled);
  $$('[data-eq-toggle]').forEach((node) => node.setAttribute('aria-pressed', String(enabled)));
  const stateLabel = $('[data-eq-state]');
  if (stateLabel) stateLabel.textContent = enabled ? 'вкл' : 'выкл';
  const drawer = $('[data-eq-drawer]');
  if (drawer) drawer.dataset.enabled = String(enabled);
  $('[data-action="toggle-eq"]')?.classList.toggle('is-enabled', enabled);
}

function buildAccentSwatches() {
  const host = $('[data-accent-row]');
  const custom = $('[data-accent-custom]');
  if (custom) {
    custom.value = settings?.accent || ACCENTS[0];
    const well = $('.accent-custom__well');
    if (well) well.style.background = custom.value;
    custom.addEventListener('input', (event) => {
      const color = event.target.value;
      if (well) well.style.background = color;
      applySettings({ accent: color });
      queueSettingsSave({ accent: color });
    });
  }
  paintAccent();
}

function paintAccent() {
  const active = settings?.accent || ACCENTS[0];
  const custom = $('[data-accent-custom]');
  if (custom && document.activeElement !== custom) custom.value = active;
  const well = $('.accent-custom__well');
  if (well) well.style.background = active;
}

function paintEqPresets(name) {
  $$('[data-preset]').forEach((node) => node.classList.toggle('is-active', node.dataset.preset === name));
}

/** Volume steps: 0..200, so two slider units are one percent of loudness. */
function clampVolume(raw) {
  const value = Math.round(Number(raw) || 0);
  return Math.min(200, Math.max(0, value));
}

function paintVolume() {
  // The engine's own gain, not `engine.audio.volume`: the audio element is the
  // media, whose volume property is never written — the graph's master gain is
  // what the player actually uses. Reading the element returned 1 every time,
  // so the sliders snapped back to full and mute never showed on the speakers.
  const current = typeof engine.getVolume === 'function' ? engine.getVolume() : engine.audio.volume;
  const muted = current === 0;
  // Every instance, not just the first: the bar and the full player both show a
  // speaker and a slider, and they must always agree.
  $$('[data-volume-icon]').forEach((iconNode) => {
    setIcon(iconNode, muted ? 'mute' : 'volume');
  });

  // The engine is the source of truth, so the sliders follow it rather than
  // each other; a slider that was dragged is therefore never left behind.
  const units = Math.round(current * 200);
  const percent = (clampVolume(units) / 200) * 100;
  $$('[data-volume]').forEach((slider) => {
    slider.value = String(units);
  });
  // Both rails are drawn from one custom property on their own wrapper.
  $$('.volume__pop, .volume--inline').forEach((host) => {
    host.style.setProperty('--v', `${percent.toFixed(1)}%`);
  });

  $$('.volume').forEach((box) => box.classList.toggle('is-muted', muted));
  $$('.now__volume').forEach((box) => box.classList.toggle('is-muted', muted));
}

function pickWallpaper() {
  const picker = document.createElement('input');
  picker.type = 'file';
  picker.accept = mediaTypes;
  picker.onchange = async () => {
    if (!picker.files.length) return;
    try {
      const wallpaper = await uploadMedia(picker.files[0]);
      const patch = { wallpaper, theme: 'image' };
      applySettings(patch);
      queueSettingsSave(patch);
      await flushSettings();
    } catch (err) {
      toast(`Фон не сохранён. ${err.message}`, 'error');
    }
  };
  picker.click();
}

// Wires this feature's DOM handlers (called once from app.js bindUi).
export function bindSettings() {
  // SPEC_05 §3: «Убрать импортированные из ЯМ» in Settings → Sources.
  $$('[data-action="clear-imported-likes"]').forEach((node) => {
    node.addEventListener('click', () => clearImportedLikes());
  });
  // Discord presence
  $$('[data-action="toggle-discord"]').forEach((node) => {
    node.addEventListener('click', () => {
      const enabled = settings?.discordEnabled === false;
      applySettings({ discordEnabled: enabled });
      queueSettingsSave({ discordEnabled: enabled });
      setDiscordEnabled(enabled);
      paintDiscord();
      if (enabled) actions.syncSystemMedia();
    });
  });
  // visualizer settings
  $$('[data-action="toggle-viz"]').forEach((node) => {
    node.addEventListener('click', () => {
      const enabled = settings?.vizEnabled === false;
      applySettings({ vizEnabled: enabled });
      queueSettingsSave({ vizEnabled: enabled });
    });
  });
  $$('[data-viz-color]').forEach((node) => {
    node.addEventListener('click', () => {
      applySettings({ vizColor: node.dataset.vizColor });
      queueSettingsSave({ vizColor: node.dataset.vizColor });
    });
  });
  // Where the visualizer lives: mini strip, window edges, or the centre.
  $$('[data-viz-type]').forEach((node) => {
    node.addEventListener('click', () => {
      const type = node.dataset.vizType;
      applySettings({ vizType: type });
      queueSettingsSave({ vizType: type });
      // A paused track still gets its idle wave, so restart rather than wait for
      // the next play event.
      if (visualizer.enabled) visualizer.start();
    });
  });

  // The player type's two places, each switched on its own.
  $('[data-action="toggle-viz-player-mini"]')?.addEventListener('click', () => {
    const next = settings?.vizPlayerMini === false;
    applySettings({ vizPlayerMini: next });
    queueSettingsSave({ vizPlayerMini: next });
    if (visualizer.enabled) visualizer.start();
  });
  $('[data-action="toggle-viz-player-cover"]')?.addEventListener('click', () => {
    const next = settings?.vizPlayerCover !== true;
    applySettings({ vizPlayerCover: next });
    queueSettingsSave({ vizPlayerCover: next });
    if (visualizer.enabled) visualizer.start();
  });

  // Edge type: any combination of sides. Refusing the last one would leave the
  // visualizer "on" but drawing nothing, which reads as a bug, so the click is
  // ignored when it would empty the set.
  $$('[data-viz-side]').forEach((node) => {
    node.addEventListener('click', () => {
      const side = node.dataset.vizSide;
      const current = Array.isArray(settings?.vizSides) && settings.vizSides.length
        ? settings.vizSides
        : ['left', 'right'];
      const next = current.includes(side)
        ? current.filter((s) => s !== side)
        : [...current, side];
      if (!next.length) return;
      applySettings({ vizSides: next });
      queueSettingsSave({ vizSides: next });
      if (visualizer.enabled) visualizer.start();
    });
  });

  // Look and layers.
  $$('[data-viz-look]').forEach((node) => {
    node.addEventListener('click', () => {
      const look = node.dataset.vizLook;
      applySettings({ vizLook: look });
      queueSettingsSave({ vizLook: look });
      if (visualizer.enabled) visualizer.start();
    });
  });
  $$('[data-viz-layout]').forEach((node) => {
    node.addEventListener('click', () => {
      const layout = node.dataset.vizLayout;
      applySettings({ vizLayout: layout });
      queueSettingsSave({ vizLayout: layout });
      if (visualizer.enabled) visualizer.start();
    });
  });
  $$('[data-viz-fill]').forEach((node) => {
    node.addEventListener('click', () => {
      const fill = node.dataset.vizFill === '1';
      applySettings({ vizFill: fill });
      queueSettingsSave({ vizFill: fill });
      if (visualizer.enabled) visualizer.start();
    });
  });

  // Sliders: the label follows the handle live, the save is debounced.
  const slider = (selector, label, format, key, toValue) => {
    $(selector)?.addEventListener('input', (event) => {
      const value = toValue(event.target.value);
      applySettings({ [key]: value });
      queueSettingsSave({ [key]: value });
      const out = $(label);
      if (out) out.textContent = format(Number(event.target.value));
      if (visualizer.enabled) visualizer.start();
    });
  };
  slider('[data-viz-edge-width]', '[data-viz-edge-width-value]', (v) => `${v}%`,
    'vizEdgeWidth', Number);
  slider('[data-viz-center-size]', '[data-viz-center-size-value]', (v) => `${v}%`,
    'vizCenterSize', Number);
  slider('[data-viz-intensity]', '[data-viz-intensity-value]', (v) => `${v}%`,
    'vizIntensity', (v) => Number(v) / 100);
  slider('[data-viz-opacity]', '[data-viz-opacity-value]', (v) => `${v}%`,
    'vizOpacity', (v) => Number(v) / 100);

  $('[data-viz-custom]')?.addEventListener('input', (event) => {
    applySettings({ vizColor: 'custom', vizCustom: event.target.value });
    queueSettingsSave({ vizColor: 'custom', vizCustom: event.target.value });
  });
  // settings section rail
  $$('[data-settings-go]').forEach((tab) => {
    tab.addEventListener('click', () => {
      const section = $(`[data-settings-section="${tab.dataset.settingsGo}"]`);
      if (!section) return;
      section.scrollIntoView({ behavior: 'smooth', block: 'start' });
      $$('[data-settings-go]').forEach((node) => node.classList.toggle('is-active', node === tab));
    });
  });

  // Keep the rail honest while scrolling: the highlighted entry is the section
  // the reader is actually looking at, not the last one clicked.
  const settingsScroll = $('.main') || window;
  const settingsSections = $$('[data-settings-section]');
  if (settingsSections.length) {
    let spyLock = 0;
    const spy = () => {
      if (Date.now() < spyLock) return;
      const target = settingsScroll === window ? 90 : 120;
      let current = settingsSections[0];
      for (const section of settingsSections) {
        if (section.getBoundingClientRect().top - target <= 0) current = section;
      }
      $$('[data-settings-go]').forEach((node) => {
        node.classList.toggle('is-active', node.dataset.settingsGo === current.dataset.settingsSection);
      });
    };
    settingsScroll.addEventListener('scroll', spy, { passive: true });
    // A click sets the highlight immediately; the scroll it causes must not
    // fight it while the smooth animation runs.
    $$('[data-settings-go]').forEach((tab) => {
      tab.addEventListener('click', () => { spyLock = Date.now() + 700; });
    });
  }
  // Volume runs on a 0..200 scale so the slider can be moved in half steps:
  // 200 is full volume, 1 is half a percent. The engine still gets 0..1.
  // Both the bar and the full player have a slider, so this listens on every
  // instance; paintVolume then writes the value back to all of them so the two
  // never disagree.
  $$('[data-volume]').forEach((node) => {
    node.addEventListener('input', (event) => {
      const raw = Number(event.target.value);
      const value = clampVolume(raw) / 200;
      engine.setVolume(value);
      paintVolume();
      queueSettingsSave({ volume: value });
    });
  });

  // Popover with the vertical slider: opens on hover of the speaker, stays
  // open while the pointer is inside it.
  const volumeBox = $('.volume');
  const volumePop = $('[data-volume-pop]');
  if (volumeBox && volumePop) {
    // A short grace period rather than hiding at once: the pointer briefly
    // leaves the box while moving from the button to the panel, and an
    // immediate hide makes the slider impossible to reach.
    let hideTimer = 0;
    const show = () => {
      clearTimeout(hideTimer);
      volumePop.hidden = false;
    };
    const hide = () => {
      clearTimeout(hideTimer);
      hideTimer = setTimeout(() => {
        volumePop.hidden = true;
      }, 220);
    };
    volumeBox.addEventListener('pointerenter', show);
    volumeBox.addEventListener('pointerleave', hide);
    // The panel is inside the box, so entering it must cancel a pending hide.
    volumePop.addEventListener('pointerenter', show);
    volumePop.addEventListener('pointerleave', hide);
    // The slider is a control: clicks inside it must not reach the bar.
    volumePop.addEventListener('click', (event) => event.stopPropagation());
    volumePop.addEventListener('wheel', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const input = $('[data-volume]');
      if (!input) return;
      // Steps of 2 on the 0..200 scale, which is one whole point of loudness.
      const step = event.deltaY > 0 ? -2 : 2;
      const next = clampVolume(Number(input.value) + step);
      const value = next / 200;
      engine.setVolume(value);
      paintVolume();
      queueSettingsSave({ volume: value });
    }, { passive: false });
  }

  // The speaker exists in the bar and in the full player; both mute.
  $$('[data-action="toggle-mute"]').forEach((node) => {
    node.addEventListener('click', () => {
      const next = engine.audio.volume > 0 ? 0 : settings?.volume || 0.8;
      engine.setVolume(next);
      paintVolume();
    });
  });
    // eq drawer — the button exists in both the bar and the full player, so
  // every instance needs its own listener.
  $$('[data-action="toggle-eq"]').forEach((node) => node.addEventListener('click', toggleEqDrawer));
  $$('[data-action="toggle-eq-enabled"]').forEach((node) =>
    node.addEventListener('click', toggleEqEnabled)
  );
  $$('[data-eq-presets] .seg').forEach((node) => {
    node.addEventListener('click', () => {
      const name = node.dataset.preset;
      eq.setPreset(name);
      eq.currentPreset = name;
      paintEqPresets(name);
      // "Ровно" is the flat curve, which is exactly what bypassed audio
      // sounds like, so choosing it turns the equalizer off.
      if (name === 'flat') setEqEnabled(false);
      else if (!settings?.eqEnabled) setEqEnabled(true);
      queueSettingsSave({ eqGains: eq.gains, eqPreset: name });
    });
  });

  // settings: skin
  $$('[data-skin-cards] .card-opt').forEach((node) => {
    node.addEventListener('click', () => {
      applySettings({ skin: node.dataset.skin });
      queueSettingsSave({ skin: node.dataset.skin });
    });
  });

  // settings: theme
  $$('[data-theme-segs] .seg').forEach((node) => {
    node.addEventListener('click', () => {
      const theme = node.dataset.theme;
      applySettings({ theme });
      queueSettingsSave({ theme });
      // Picking the wallpaper theme with nothing loaded opens the file
      // dialog once; there is only one theme for image, GIF and video.
      if (theme === 'image' && !settings.wallpaper) pickWallpaper();
    });
  });

  // settings: gradient colors
  $$('[data-gradient-color]').forEach((input) => {
    input.addEventListener('input', () => {
      const index = Number(input.dataset.gradientColor);
      const gradient = [...(settings.gradient || ['#1b1a18', '#3a2f24', '#0f1012'])];
      gradient[index] = input.value;
      applySettings({ gradient });
      queueSettingsSave({ gradient });
    });
  });

  // settings: wallpaper dim
  $('[data-wallpaper-dim]')?.addEventListener('input', (event) => {
    const value = Number(event.target.value) / 100;
    applySettings({ wallpaperDim: value });
    queueSettingsSave({ wallpaperDim: value });
  });

  // settings: crossfade
  const crossfadeInput = $('[data-crossfade]');
  if (crossfadeInput) {
    crossfadeInput.addEventListener('input', (event) => {
      const value = Number(event.target.value);
      state.crossfade = value;
      const label = $('[data-crossfade-value]');
      if (label) label.textContent = value > 0 ? `${value} с` : 'выкл';
      queueSettingsSave({ crossfade: value });
      actions.armCrossfade();
    });
  }

  $('[data-action="pick-wallpaper"]')?.addEventListener('click', (event) => {
    // The clear button lives inside the dropzone; it must not open the dialog.
    if (event.target.closest('[data-action="clear-wallpaper"]')) return;
    pickWallpaper();
  });
  $('[data-action="clear-wallpaper"]')?.addEventListener('click', (event) => {
    event.stopPropagation();
    applySettings({ wallpaper: '' });
    queueSettingsSave({ wallpaper: '' });
  });
  // youtube toggle
  $('[data-action="toggle-youtube"]')?.addEventListener('click', () => {
    const next = settings.ytEnabled === false;
    applySettings({ ytEnabled: next });
    queueSettingsSave({ ytEnabled: next });
  });
}

// toFileUrl / wallpaperUrl now live in fileurl.js; re-exported for existing callers.
export { toFileUrl, wallpaperUrl } from './fileurl.js';

export { VIZ_COLORS, vizColor, paintDiscord, applyVisualizer, ACCENTS, readableInk, accentSoft, saveSettingsDebounced, queueSettingsSave, flushSettings, applySettings, wallpaperRequest, applyWallpaper, paintSettingsControls, renderSources, paintYandex, toggleEqDrawer, toggleEqEnabled, setEqEnabled, paintEqEnabled, buildAccentSwatches, paintAccent, paintEqPresets, clampVolume, paintVolume, pickWallpaper };
