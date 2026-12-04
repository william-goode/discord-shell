'use strict';

// Preload for the shell's controls strip only. Discord's page has no preload.

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('shell', {
  toggle: (list) => ipcRenderer.send('controls:toggle', list),
  onState: (callback) => ipcRenderer.on('controls:state', (_event, state) => callback(state)),
});
