'use strict';

// Preload for the transparent "select the area to auto-click" overlay. The
// overlay fills the exact bounds of the tab's content view, so a rectangle's
// clientX/clientY (CSS px from the overlay's top-left) maps straight to the
// coordinates we later replay into the tab via webContents.sendInputEvent.
// The user drags a box; a plain click (no drag) still yields a tiny box, which
// the main process floors to a small area. Esc cancels.

const { ipcRenderer } = require('electron');

window.addEventListener('DOMContentLoaded', () => {
  try { window.focus(); } catch (_e) {}

  const sel = document.getElementById('sel');
  let startX = 0;
  let startY = 0;
  let dragging = false;

  const rectFrom = (x1, y1, x2, y2) => ({
    x: Math.min(x1, x2),
    y: Math.min(y1, y2),
    width: Math.abs(x2 - x1),
    height: Math.abs(y2 - y1)
  });

  const draw = (r) => {
    sel.style.display = 'block';
    sel.style.left = r.x + 'px';
    sel.style.top = r.y + 'px';
    sel.style.width = r.width + 'px';
    sel.style.height = r.height + 'px';
  };

  window.addEventListener('mousedown', (e) => {
    e.preventDefault();
    e.stopPropagation();
    dragging = true;
    startX = e.clientX;
    startY = e.clientY;
    draw({ x: startX, y: startY, width: 0, height: 0 });
  }, true);

  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    draw(rectFrom(startX, startY, e.clientX, e.clientY));
  }, true);

  window.addEventListener('mouseup', (e) => {
    if (!dragging) return;
    dragging = false;
    const r = rectFrom(startX, startY, e.clientX, e.clientY);
    ipcRenderer.send('clicker:picked', {
      x: Math.round(r.x), y: Math.round(r.y),
      width: Math.round(r.width), height: Math.round(r.height)
    });
  }, true);

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') ipcRenderer.send('clicker:pickcancel');
  }, true);
}, { once: true });
