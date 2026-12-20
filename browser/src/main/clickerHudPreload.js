'use strict';

// Preload for the floating auto-clicker HUD. Receives state pushes from the
// main process and relays Stop/Resume button presses back. The HUD represents
// whichever tab is currently active and clicking; main tracks which tab that is.

const { ipcRenderer } = require('electron');

window.addEventListener('DOMContentLoaded', () => {
  const card = document.getElementById('card');
  const count = document.getElementById('count');
  const sub = document.getElementById('sub');
  const title = document.getElementById('title');
  const stop = document.getElementById('stop');
  const resume = document.getElementById('resume');

  stop.addEventListener('click', () => ipcRenderer.send('clicker:hudstop'));
  resume.addEventListener('click', () => ipcRenderer.send('clicker:hudresume'));

  ipcRenderer.on('hud:update', (_e, s) => {
    const paused = Boolean(s && s.paused);
    const blind = paused && s.pauseReason === 'blind';
    card.classList.toggle('paused', paused);
    title.textContent = paused ? (blind ? "Paused — can't see game" : 'Paused — popup?') : 'Auto-clicking';
    count.textContent = s && typeof s.done === 'number' ? String(s.done) : '0';
    if (paused) {
      sub.textContent = blind ? 'Screen unreadable — check, then Resume' : 'Check the game, then Resume';
    } else {
      const parts = [];
      if (s && s.max > 0) parts.push(`of ${s.max} this tab`);
      if (s && typeof s.sessionDone === 'number') parts.push(`${s.sessionDone} session`);
      sub.textContent = parts.length ? parts.join(' · ') : (s && s.label ? s.label : 'on this tab');
    }
  });
}, { once: true });
