'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('auroraHost', {
  info: () => ipcRenderer.invoke('app:info'),
  pickWallpaper: () => ipcRenderer.invoke('app:pickWallpaper'),
  pickFolder: () => ipcRenderer.invoke('app:pickFolder'),
  window: (action) => ipcRenderer.invoke('app:window', action),
  discord: (payload) => ipcRenderer.invoke('app:discord', payload),
  update: (action) => ipcRenderer.invoke('app:update', action),
  // The main process pushes status changes; the UI never polls.
  onUpdateStatus: (handler) => {
    const listener = (_event, status) => handler(status);
    ipcRenderer.on('app:update-status', listener);
    return () => ipcRenderer.removeListener('app:update-status', listener);
  },
});

contextBridge.exposeInMainWorld('auroraEnv', {
  api:
    new URLSearchParams(location.search).get('api') ||
    `${location.protocol}//${location.host}`,
  dev: new URLSearchParams(location.search).get('dev') === '1',
});