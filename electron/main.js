'use strict';

const { app, BrowserWindow, shell, dialog, nativeTheme, ipcMain, Menu } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { DiscordRpc } = require('./discord');
const {
  initAutoUpdate,
  check: checkUpdates,
  downloadUpdate,
  quitAndInstall,
  getStatus: updateStatus,
  consumeInstallMarker,
} = require('./updater');

// The Discord application created for Aurora. The ID is public (it is the
// client id, not a secret); Rich Presence needs nothing else.
const DISCORD_CLIENT_ID = '1576107539840630934';
let discord = null;

const ROOT = path.join(__dirname, '..');
// Python cannot read files from inside app.asar, so the service and UI are
// unpacked next to it. In a packaged build they live in app.asar.unpacked.
const APP_ROOT = app.isPackaged
  ? path.join(process.resourcesPath, 'app.asar.unpacked')
  : ROOT;
const isDev = process.env.AURORA_DEV === '1';

// A start-up log, because a packaged window that dies before it is shown
// otherwise leaves nothing behind to read. It lives in the user's temp
// folder, keeps only the most recent run, and never blocks start-up.
const BOOT_LOG = path.join(require('node:os').tmpdir(), 'aurora-boot.log');
// Named import as well, so path building does not have to repeat the require.
const os = require('node:os');
function trace(message) {
  try {
    fs.appendFileSync(BOOT_LOG, `${new Date().toISOString()} ${message}\n`);
  } catch {
    /* logging must never break start-up */
  }
}
trace(`--- boot packaged=${app.isPackaged} root=${APP_ROOT} resources=${process.resourcesPath}`);

// Windows should treat Aurora as a normal per-user app: everything it writes
// goes to the user's own AppData, so it never needs an elevated token.
app.setAppUserModelId('local.aurora.player');

// Audio needs the sandbox off in this build: with it on, the audio service
// starts but the media clock never advances, so nothing is audible. These
// switches must be set before the app is ready.
if (!process.env.AURORA_KEEP_SANDBOX) {
  app.commandLine.appendSwitch('no-sandbox');
}
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
// The GPU sandbox also fails here (error_code=18) and takes the window down.
app.commandLine.appendSwitch('disable-gpu-sandbox');

let mainWindow = null;
let backend = null;
let apiPort = 0;
let quitting = false;

// Packaged builds keep python and ffmpeg beside the app resources, so the
// installed product does not depend on anything already on the machine.
const RESOURCES = app.isPackaged ? process.resourcesPath : path.join(ROOT, 'runtime');

// ---------------------------------------------------------------- python
function resolvePython() {
  // Order matters: the bundled interpreter is what ships with the app, so it
  // must win over anything installed on the machine. Only after that does a
  // system python get a chance, which keeps a source checkout runnable.
  //
  // No absolute path under a particular user's home belongs in this list: it
  // would resolve on the author's computer and nowhere else.
  const candidates = [
    process.env.AURORA_PYTHON,
    path.join(RESOURCES, 'python', 'python.exe'),
    path.join(ROOT, 'runtime', 'python', 'python.exe'),
    path.join(ROOT, 'runtime', 'python.exe'),
    'python',
    'py',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (candidate.includes('\\') || candidate.includes('/')) {
      if (fs.existsSync(candidate)) return candidate;
    } else {
      return candidate;
    }
  }
  return 'python';
}

function resolveFfmpeg() {
  // Every candidate comes from the app's own location or the environment, so
  // the same build works on any machine. A hard-coded home directory would
  // only ever resolve on the machine it was written on.
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const candidates = [
    process.env.AURORA_FFMPEG,
    path.join(RESOURCES, 'ffmpeg', 'ffmpeg.exe'),
    path.join(ROOT, 'runtime', 'ffmpeg', 'ffmpeg.exe'),
    // Where the installer downloads it to.
    path.join(local, 'Aurora', 'ffmpeg', 'ffmpeg.exe'),
    path.join(local, 'ffmpeg', 'bin', 'ffmpeg.exe'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return '';
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function resolvePythonPackages() {
  // The interpreter is downloaded by the installer, but the third-party wheels
  // it needs (yt_dlp for YouTube, requests for the rest) are shipped inside
  // app.asar.unpacked, because they are small and must not depend on the
  // network. Python can only import from there if the path is on sys.path.
  const candidates = [
    path.join(APP_ROOT, 'vendor', 'python-packages'),
    path.join(APP_ROOT, 'resources', 'python', 'Lib', 'site-packages'),
  ];
  return candidates.filter((candidate) => fs.existsSync(candidate));
}

function startBackend(port) {
  const python = resolvePython();
  const entry = path.join(APP_ROOT, 'service', 'app.py');
  const packages = resolvePythonPackages();
  const child = spawn(python, [entry, '--port', String(port)], {
    cwd: APP_ROOT,
    windowsHide: true,
    env: {
      ...process.env,
      PYTHONIOENCODING: 'utf-8',
      PYTHONUTF8: '1',
      AURORA_ROOT: APP_ROOT,
      // Third-party packages live beside the app, not beside the interpreter,
      // so their location has to be handed over explicitly.
      ...(packages.length ? { PYTHONPATH: packages.join(path.delimiter) } : {}),
      // In a packaged build package.json sits inside app.asar, which Python
      // cannot read, so the version is passed down from here instead.
      AURORA_VERSION: app.getVersion(),
      AURORA_FFMPEG: resolveFfmpeg(),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  child.stdout.on('data', (chunk) => {
    if (isDev) process.stdout.write(`[backend] ${chunk}`);
  });
  child.stderr.on('data', (chunk) => {
    const text = String(chunk);
    if (isDev || /error|traceback|exception/i.test(text)) {
      process.stderr.write(`[backend] ${text}`);
    }
  });
  child.on('exit', (code) => {
    if (!quitting && code !== 0) {
      dialog.showErrorBox(
        'Aurora: сервис остановлен',
        `Локальный сервис завершился с кодом ${code}.\nЗапустите приложение заново.`
      );
    }
  });
  return child;
}

async function waitForBackend(port, timeoutMs = 40000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (res.ok) return true;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('backend did not start');
}

// ---------------------------------------------------------------- window
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 880,
    minWidth: 1040,
    minHeight: 660,
    show: false,
    backgroundColor: '#0d0e10',
    title: 'Aurora',
    // The installed exe comes from the official Electron archive, so its resource
    // section carries Electron's atom. That is what the taskbar and the window
    // switcher draw, and this window has no title bar to imply otherwise. The
    // icon lives under ui/ because build/ is electron-builder's own folder and
    // never travels inside app.asar.
    icon: path.join(APP_ROOT, 'ui', 'img', 'icon.png'),
    autoHideMenuBar: true,
    // No system frame and no overlay: the window is drawn entirely by the
    // app, so there is exactly one set of controls — the app's own.
    frame: false,
    titleBarStyle: 'hidden',
    titleBarOverlay: false,
    roundedCorners: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
    },
  });

  mainWindow.setMenuBarVisibility(false);
  // UI comes from the local service (http), because ES modules and the
  // web audio graph do not work from file:// origins.
  const url = new URL(`http://127.0.0.1:${apiPort}/`);
  url.searchParams.set('api', `http://127.0.0.1:${apiPort}`);
  url.searchParams.set('dev', isDev ? '1' : '0');
  mainWindow.loadURL(url.toString());

  mainWindow.once('ready-to-show', () => mainWindow.show());

  mainWindow.webContents.setWindowOpenHandler(({ url: target }) => {
    if (/^https?:/i.test(target)) shell.openExternal(target);
    return { action: 'deny' };
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// ---------------------------------------------------------------- ipc
ipcMain.handle('app:info', () => ({
  version: app.getVersion(),
  api: `http://127.0.0.1:${apiPort}`,
  platform: process.platform,
}));

ipcMain.handle('app:pickWallpaper', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Фон приложения',
    properties: ['openFile'],
    filters: [
      { name: 'Изображения и GIF', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif', 'bmp'] },
      { name: 'Видео', extensions: ['mp4', 'webm'] },
    ],
  });
  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths[0];
});

ipcMain.handle('app:pickFolder', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Папка',
    properties: ['openDirectory'],
  });
  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths[0];
});

// ------------------------------------------------------- discord presence
ipcMain.handle('app:discord', (_event, payload) => {
  if (!discord) return { ok: false, connected: false };
  const activity = payload?.activity;
  if (payload?.clear || !activity) {
    discord.clearActivity();
    trace('presence cleared');
  } else {
    trace(
      `presence ${JSON.stringify({
        type: activity.type,
        details: activity.details,
        state: activity.state,
        start: activity.start,
        end: activity.end,
        large: activity.largeImage,
      })}`,
    );
    discord.sendActivity({
      type: Number(activity.type) || 0,
      details: String(activity.details || '').slice(0, 128) || undefined,
      state: String(activity.state || '').slice(0, 128) || undefined,
      // Both ends are needed for Discord to draw a progress bar instead of a
      // plain elapsed counter.
      timestamps: (() => {
        const start = activity.start ? Math.round(activity.start * 1000) : null;
        const end = activity.end ? Math.round(activity.end * 1000) : null;
        if (!start) return undefined;
        return end && end > start ? { start, end } : { start };
      })(),
      assets: activity.largeImage
        ? {
            large_image: String(activity.largeImage),
            large_text: String(activity.largeText || '').slice(0, 128) || undefined,
          }
        : undefined,
      instance: false,
    });
  }
  return { ok: true, connected: Boolean(discord.connected) };
});

// ---------------------------------------------------------------- updates
ipcMain.handle('app:update', async (_event, action) => {
  if (action === 'install') {
    // The renderer paints the "installing" state first and calls this a moment
    // later, so this process is allowed to exit on the spot.
    return { ok: quitAndInstall(), status: updateStatus() };
  }
  if (action === 'download') return downloadUpdate();
  if (action === 'check') return { ok: true, status: checkUpdates() };
  if (action === 'installed') return { ok: true, ...(consumeInstallMarker() || {}) };
  return { ok: true, status: updateStatus() };
});

ipcMain.handle('app:window', (_event, action) => {
  if (!mainWindow) return false;
  if (action === 'minimize') mainWindow.minimize();
  if (action === 'maximize') {
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  }
  if (action === 'close') mainWindow.close();
  return mainWindow.isMaximized();
});

// ---------------------------------------------------------------- boot
app.whenReady().then(async () => {
  trace('ready');
  nativeTheme.themeSource = 'dark';
  Menu.setApplicationMenu(null);

  // Presence is optional: if Discord is not running this quietly retries in
  // the background and the player is unaffected.
  try {
    discord = new DiscordRpc(DISCORD_CLIENT_ID);
    discord.connect();
    trace('discord rpc started');
  } catch (error) {
    trace(`discord rpc failed: ${error.message}`);
    discord = null;
  }

  // Updates run in the background; the renderer only receives the status.
  try {
    initAutoUpdate({
      onStatus: (status) => {
        trace(`update ${JSON.stringify(status)}`);
        try {
          mainWindow?.webContents.send('app:update-status', status);
        } catch {
          /* window may be gone during a restart */
        }
      },
    });
  } catch (error) {
    trace(`updater failed: ${error.message}`);
  }

  try {
    apiPort = await freePort();
    trace(`free port ${apiPort} python=${resolvePython()}`);
    backend = startBackend(apiPort);
    trace('backend spawned, waiting');
    await waitForBackend(apiPort);
    trace('backend up');
  } catch (err) {
    trace(`backend failed: ${err.message}`);
    dialog.showErrorBox('Aurora', `Не удалось запустить локальный сервис.\n${err.message}`);
    app.quit();
    return;
  }

  createWindow();
  trace('window created');

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  quitting = true;
  try {
    discord?.destroy();
  } catch {
    /* presence is best-effort */
  }
  discord = null;
  if (backend && !backend.killed) {
    try {
      backend.kill();
    } catch {
      /* ignore */
    }
  }
});

process.on('uncaughtException', (err) => {
  trace(`uncaught: ${err && err.stack ? err.stack : err}`);
  if (isDev) console.error(err);
});

process.on('exit', (code) => trace(`exit ${code}`));