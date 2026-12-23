'use strict';

// In-app updates.
//
// electron-updater downloads the next build in the background and asks the
// main process to restart into it. Everything here is optional: a missing
// update feed, an offline machine or a dev run must never disturb playback,
// so every entry point swallows its own errors and the UI only ever sees a
// plain status object.

const { app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

let updater = null;
let status = { state: 'idle', version: null, percent: 0, message: '', bytes: 0, total: 0 };
let broadcast = () => {};

/**
 * Public releases download without any credentials. A token is only needed
 * while the repository is private, and then it is read from a file next to
 * the user's settings rather than baked into the build, so rotating it needs
 * no new release.
 */
function applyUpdateToken() {
  if (process.env.GH_TOKEN) return;
  try {
    const file = path.join(app.getPath('appData'), 'Aurora', 'update-token.txt');
    const token = fs.readFileSync(file, 'utf8').trim();
    if (token) process.env.GH_TOKEN = token;
  } catch {
    /* no token: fine for a public repository */
  }
}

function setStatus(next) {
  status = { ...status, ...next };
  broadcast(status);
}

/**
 * @param {object} options
 * @param {(status: object) => void} options.onStatus called on every change
 */
function initAutoUpdate({ onStatus }) {
  broadcast = typeof onStatus === 'function' ? onStatus : () => {};

  // A dev run has no installer to replace, and an unpacked build has no
  // update metadata next to it.
  if (!app.isPackaged) {
    setStatus({ state: 'disabled', message: 'dev build' });
    return;
  }

  try {
    // Required lazily: a broken package must not stop the app from starting.
    const { autoUpdater } = require('electron-updater');
    updater = autoUpdater;
    if (process.platform === 'win32') updater.installDirectory = path.dirname(app.getPath('exe'));

    // A token is only needed for a private repository; a public one needs none.
    applyUpdateToken();

    // The brief: an update must not arrive unannounced. The main process only
    // discovers it and raises a small notice with an "Обновить" button; the
    // download starts when the listener asks for it, and the player keeps
    // playing until then.
    updater.autoDownload = false;
    // The installer must not start on its own: the player shows its own
    // progress and decides when to hand over. Quitting mid-track to a bare
    // NSIS window is exactly what this rewrite avoids.
    updater.autoInstallOnAppQuit = false;
    // The bundled app is not code-signed, so the publisher check would refuse
    // every legitimate update.
    updater.allowPrerelease = false;
    updater.on('checking-for-update', () => setStatus({ state: 'checking', message: '' }));
    updater.on('update-available', (info) =>
      setStatus({ state: 'available', version: info?.version || null, percent: 0, bytes: 0, total: 0 }),
    );
    updater.on('update-not-available', () => setStatus({ state: 'current', percent: 0 }));
    updater.on('download-progress', (progress) =>
      setStatus({
        state: 'downloading',
        percent: Math.round(progress?.percent || 0),
        bytes: Number(progress?.transferred) || 0,
        total: Number(progress?.total) || 0,
      }),
    );
    updater.on('update-downloaded', (info) =>
      setStatus({ state: 'ready', version: info?.version || null, percent: 100 }),
    );
    updater.on('error', (error) =>
      setStatus({ state: 'error', message: String(error?.message || error).slice(0, 200) }),
    );

    // Wait a little so a launch never competes with the first track for I/O.
    setTimeout(() => check(), 8000);
  } catch (error) {
    setStatus({ state: 'unavailable', message: String(error?.message || error).slice(0, 200) });
  }
}

function check() {
  if (!updater || ['checking', 'downloading', 'ready', 'installing'].includes(status.state)) return status;
  try {
    updater.checkForUpdates().catch((error) =>
      setStatus({ state: 'error', message: String(error?.message || error).slice(0, 200) }),
    );
  } catch (error) {
    setStatus({ state: 'error', message: String(error?.message || error).slice(0, 200) });
  }
  return status;
}

/**
 * Hand over to the installer.
 *
 * The installer is run silently and told to reopen the app, which is the whole
 * point of the veil in the interface: the player hides, its own progress takes
 * the screen, and the new version comes back by itself. Letting NSIS draw its
 * wizard here would put a white Windows dialog on top of the player for the
 * few seconds the files are being replaced.
 *
 * The process exits as soon as NSIS starts, so the renderer only gets a short
 * window to paint the "installing" state; the caller paints it first and waits
 * a beat before calling this.
 */
function quitAndInstall() {
  if (!updater || status.state !== 'ready') return false;
  try {
    if (process.platform === 'win32' && !fs.existsSync(path.join(process.resourcesPath, 'elevate.exe'))) {
      throw new Error('Отсутствует elevate.exe. Установите обновление вручную из релиза Aurora.');
    }
    setStatus({ state: 'installing', percent: 100 });
    rememberInstall();
    updater.quitAndInstall(true, true);
    return status.state === 'installing';
  } catch (error) {
    setStatus({ state: 'error', message: String(error?.message || error).slice(0, 200) });
    return false;
  }
}

/**
 * Note that an install is under way, so the next launch can say so.
 *
 * Without this the app would simply reappear at a new version with no word
 * about it, and "did that work?" is the question a person actually has after
 * watching a progress bar cover their player.
 */
function markerPath() {
  return path.join(app.getPath('appData'), 'Aurora', 'update-pending.json');
}

function rememberInstall() {
  try {
    const file = markerPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ from: app.getVersion(), target: status.version, at: Date.now() }), 'utf8');
  } catch {
    /* a missing marker only costs the confirmation message */
  }
}

/**
 * Read and clear the marker. Returns the previous version when this launch is
 * the first one after an install, and null otherwise.
 */
function consumeInstallMarker() {
  let raw;
  try {
    raw = fs.readFileSync(markerPath(), 'utf8');
  } catch {
    return null;
  }
  try {
    fs.unlinkSync(markerPath());
  } catch {
    /* leave it; the worst case is one repeated confirmation */
  }
  try {
    const data = JSON.parse(raw);
    const from = String(data?.from || '');
    const now = app.getVersion();
    if (data.target && now !== data.target) {
      return { failed: true, from, target: data.target, current: now };
    }
    if (from && from !== now) return { from, to: now };
    return null;
  } catch {
    return null;
  }
}

/**
 * Start downloading the update the last check found.
 *
 * Nothing downloads until this is called, which is what makes the notice in
 * the player a real choice rather than a progress bar that appears on its own.
 */
async function downloadUpdate() {
  if (!updater) return { ok: false, status };
  // Only meaningful once a version has actually been offered.
  if (status.state !== 'available' && status.state !== 'ready') {
    return { ok: false, status };
  }
  if (status.state === 'ready') return { ok: true, status };
  try {
    setStatus({ state: 'downloading', percent: 0, version: status.version });
    await updater.downloadUpdate();
    return { ok: true, status };
  } catch (error) {
    setStatus({ state: 'error', message: String(error?.message || error).slice(0, 200) });
    return { ok: false, status };
  }
}

function getStatus() {
  return status;
}

module.exports = {
  initAutoUpdate,
  check,
  downloadUpdate,
  quitAndInstall,
  getStatus,
  consumeInstallMarker,
};