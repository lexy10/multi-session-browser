'use strict';

// Preload for the transparent "pick a click point" overlay view. The overlay
// fills the exact bounds of the tab's content view, so a click's clientX/clientY
// (CSS px from the overlay's top-left) equals the coordinate to replay into the
// tab via webContents.sendInputEvent. We report that point to the main process
// and let it place the auto-clicker target.

const { ipcRenderer } = require('electron');

window.addEventListener('DOMContentLoaded', () => {
  try { window.focus(); } catch (_e) {}

  window.addEventListener('mousedown', (e) => {
    e.preventDefault();
    e.stopPropagation();
    ipcRenderer.send('clicker:picked', { x: Math.round(e.clientX), y: Math.round(e.clientY) });
  }, true);

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') ipcRenderer.send('clicker:pickcancel');
  }, true);
}, { once: true });
