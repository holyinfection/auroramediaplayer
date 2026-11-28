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
let status = { state: 'idle', version: null, percent: 0, message: '' };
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

    // A token is only needed for a private repository; a public one needs none.
    applyUpdateToken();

    updater.autoDownload = true;
    updater.autoInstallOnAppQuit = true;
    // The bundled app is not code-signed, so the publisher check would refuse
    // every legitimate update.
    updater.allowPrerelease = false;
    updater.on('checking-for-update', () => setStatus({ state: 'checking', message: '' }));
    updater.on('update-available', (info) =>
      setStatus({ state: 'available', version: info?.version || null, percent: 0 }),
    );
    updater.on('update-not-available', () => setStatus({ state: 'current', percent: 0 }));
    updater.on('download-progress', (progress) =>
      setStatus({ state: 'downloading', percent: Math.round(progress?.percent || 0) }),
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
  if (!updater) return status;
  try {
    updater.checkForUpdates().catch((error) =>
      setStatus({ state: 'error', message: String(error?.message || error).slice(0, 200) }),
    );
  } catch (error) {
    setStatus({ state: 'error', message: String(error?.message || error).slice(0, 200) });
  }
  return status;
}

function quitAndInstall() {
  if (!updater || status.state !== 'ready') return false;
  try {
    // isSilent=false, isForceRunAfter=true: the installer shows its progress
    // and reopens the player when it finishes.
    updater.quitAndInstall(false, true);
    return true;
  } catch {
    return false;
  }
}

function getStatus() {
  return status;
}

module.exports = { initAutoUpdate, check, quitAndInstall, getStatus };