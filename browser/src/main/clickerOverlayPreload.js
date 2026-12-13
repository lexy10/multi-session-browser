'use strict';

// Preload for the transparent "select the area to auto-click" overlay. The
// overlay fills the exact bounds of the tab's content view, so a rectangle's
// clientX/clientY (CSS px from the overlay's top-left) maps straight to the
// coordinates we later replay into the tab via webContents.sendInputEvent.
//
// Two ways to select, so it works even where a single drag gesture doesn't
// register on a heavy page:
//   • Drag a box in one motion, OR
//   • Click one corner, then click the opposite corner.
// Esc cancels.

const { ipcRenderer } = require('electron');

window.addEventListener('DOMContentLoaded', () => {
  try { window.focus(); } catch (_e) {}

  const sel = document.getElementById('sel');
  const banner = document.getElementById('banner');
  let startX = 0;
  let startY = 0;
  let dragging = false;
  let firstCorner = null; // set after the first of a two-click selection

  const rectFrom = (x1, y1, x2, y2) => ({
    x: Math.min(x1, x2), y: Math.min(y1, y2),
    width: Math.abs(x2 - x1), height: Math.abs(y2 - y1)
  });
  const draw = (r) => {
    sel.style.display = 'block';
    sel.style.left = r.x + 'px';
    sel.style.top = r.y + 'px';
    sel.style.width = r.width + 'px';
    sel.style.height = r.height + 'px';
  };
  const send = (r) => ipcRenderer.send('clicker:picked', {
    x: Math.round(r.x), y: Math.round(r.y),
    width: Math.round(r.width), height: Math.round(r.height)
  });

  window.addEventListener('mousedown', (e) => {
    e.preventDefault();
    e.stopPropagation();
    dragging = true;
    startX = e.clientX;
    startY = e.clientY;
    draw(firstCorner ? rectFrom(firstCorner.x, firstCorner.y, startX, startY)
                     : { x: startX, y: startY, width: 0, height: 0 });
  }, true);

  window.addEventListener('mousemove', (e) => {
    if (firstCorner) draw(rectFrom(firstCorner.x, firstCorner.y, e.clientX, e.clientY));
    else if (dragging) draw(rectFrom(startX, startY, e.clientX, e.clientY));
  }, true);

  window.addEventListener('mouseup', (e) => {
    if (!dragging) return;
    dragging = false;
    const moved = Math.hypot(e.clientX - startX, e.clientY - startY);
    if (firstCorner) {
      // Second click of a two-click selection → finish.
      send(rectFrom(firstCorner.x, firstCorner.y, e.clientX, e.clientY));
      firstCorner = null;
    } else if (moved >= 6) {
      // A real drag in one motion → finish.
      send(rectFrom(startX, startY, e.clientX, e.clientY));
    } else {
      // A plain click → treat as the first corner; wait for the opposite one.
      firstCorner = { x: e.clientX, y: e.clientY };
      draw({ x: firstCorner.x - 2, y: firstCorner.y - 2, width: 4, height: 4 });
      if (banner) banner.innerHTML = '&#127919; Now click the opposite corner &nbsp;&middot;&nbsp; <b>Esc</b> to cancel';
    }
  }, true);

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') ipcRenderer.send('clicker:pickcancel');
  }, true);
}, { once: true });
