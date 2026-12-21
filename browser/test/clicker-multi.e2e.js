'use strict';
/**
 * End-to-end check of the multi-tab clicker + grid view against the local
 * slot simulator (test/fixtures/slot-sim.html) — no network, no real money.
 *
 *   ./node_modules/.bin/electron test/clicker-multi.e2e.js
 *
 * Drives the real TabManager in a throwaway profile (temp userData). Checks:
 *  1. every tab is its own session (cookies don't cross tabs)
 *  2. single view: 4 tabs click at once (3 hidden), a dialog overlay mid-run,
 *     every tab advances its bonus popups, stops on the insufficient-funds popup,
 *     and NEVER clicks "Add funds"
 *  3. grid view: same run with every tab a scaled tile; layout stays full-size
 *  4. a tab whose screen can't be read never clicks and pauses ("blind")
 *  5. grid layout: tiles don't overlap, fit the area, >9 tabs keep running hidden
 *  6. a transient win animation (bright flash + dim sweep every spin) must NOT
 *     pause the clicker — the bug that stopped FanDuel after one spin
 * Exit code 0 = all passed.
 */
const path = require('path');
const os = require('os');
const fs = require('fs');
const { app, BrowserWindow } = require('electron');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mpb-clicker-e2e-'));
app.setPath('userData', tmp);

const SIM = 'file://' + path.join(__dirname, 'fixtures', 'slot-sim.html');
const W = 1200;
const H = 800;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const T0 = Date.now();
const log = (m) => console.log(`[${((Date.now() - T0) / 1000).toFixed(1)}s] ${m}`);
const check = (ok, label, extra) => {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? '  — ' + extra : ''}`);
};

async function waitFor(fn, ms, step = 250) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await sleep(step); }
  return false;
}
const js = (tab, code) => tab.view.webContents.executeJavaScript(code);
const rectOf = (tab, sel) => js(tab, `(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`);

async function main() {
  const tm = require('../src/main/tabManager');
  const store = require('../src/main/store');
  const win = new BrowserWindow({ width: W, height: H, show: true, useContentSize: true });
  await win.loadURL('data:text/html,<body style="background:%23111"></body>');
  const events = [];
  tm.init(win, (ch, payload) => events.push({ ch, payload }));
  tm.setContentBounds({ x: 0, y: 0, width: W, height: H });
  store.saveClickerSettings({ intervalMinMs: 300, intervalMaxMs: 600, maxClicks: 0, sessionMaxClicks: 0 });

  const open = async (q) => {
    log('opening tab');
    const s = await tm.createTab({ locInput: { direct: true }, url: `${SIM}?${q}` });
    const tab = tm.tabs.get(s.id);
    await waitFor(() => js(tab, 'typeof window.__sim === "object"').catch(() => false), 10000);
    await sleep(300);
    return tab;
  };
  // Record targets the way a user does: full-size, single view, active tab.
  const arm = async (tab) => {
    log('arming tab');
    tm.openFromGrid(tab.id);
    await sleep(400);
    const s = await rectOf(tab, '#spin');
    await tm.addClickTarget(tab.id, { x: s.x + 20, y: s.y + 18, width: s.width - 40, height: s.height - 36 }, 'spin');
    await js(tab, "document.querySelector('#dev-bonus').click()");
    await sleep(400);
    const c = await rectOf(tab, '#continue');
    await tm.addClickTarget(tab.id, { x: c.x + 30, y: c.y + 8, width: c.width - 60, height: c.height - 16 }, 'advance');
    await js(tab, "document.querySelector('#dev-hide').click()");
    await sleep(300);
  };
  const resetSim = async (tab, q) => {
    await tab.view.webContents.loadURL(`${SIM}?${q}`);
    await waitFor(() => js(tab, 'typeof window.__sim === "object"').catch(() => false), 10000);
    await sleep(400);
  };
  const sims = (tabs) => Promise.all(tabs.map((t) => js(t, 'JSON.parse(JSON.stringify(window.__sim))')));

  // Expected per tab with balance=B, bonusEvery=3: B spins, floor(B/3) bonus
  // continues, then the insufficient-funds popup → paused, 0 deposit clicks.
  async function runAndCheck(label, tabs, B) {
    log(label + ': running');
    const t0 = Date.now();
    const r = tm.startAllClickers();
    check(r.started === tabs.length, `${label}: start all started ${tabs.length} tabs`, `started ${r.started}`);
    const done = await waitFor(() => tabs.every((t) => t.clicker.paused || !t.clicker.running), 90000, 500);
    const secs = ((Date.now() - t0) / 1000).toFixed(1);
    const st = await sims(tabs);
    check(done, `${label}: every tab finished on its own`, `${secs}s`);
    st.forEach((s, i) => {
      const c = tabs[i].clicker;
      const tag = `${label}: tab ${i + 1}`;
      check(s.depositClicks === 0, `${tag} never clicked "Add funds"`, `deposit clicks ${s.depositClicks}`);
      check(s.spins === B, `${tag} spun the whole balance`, `${s.spins}/${B} spins`);
      check(s.continues === Math.floor(B / 3), `${tag} advanced every bonus popup`, `${s.continues}/${Math.floor(B / 3)}`);
      check(c.paused && c.pauseReason === 'popup' && s.brokeUp, `${tag} paused on the insufficient-funds popup`, `paused=${c.paused} reason=${c.pauseReason} brokeUp=${s.brokeUp}`);
    });
    tm.stopAllClickers();
  }

  // ---------- 1. per-tab sessions ----------
  const q = 'balance=6&bonusEvery=3&spinMs=900';
  const tabs = [];
  for (let i = 0; i < 4; i++) tabs.push(await open(q));
  const sessions = new Set(tabs.map((t) => t.session));
  check(sessions.size === 4, '4 tabs → 4 separate sessions', `${sessions.size} distinct`);
  await tabs[0].session.cookies.set({ url: 'https://example.com', name: 'login', value: 'tab1-only' });
  const leaked = await Promise.all(tabs.slice(1).map((t) => t.session.cookies.get({ url: 'https://example.com' })));
  check(leaked.every((c) => c.length === 0), "tab 1's login cookie is invisible to tabs 2–4");

  // ---------- 2. single view: 3 of 4 tabs hidden, dialog overlay mid-run ----------
  for (const t of tabs) await arm(t);
  tm.activateTab(tabs[0].id);
  const overlayTimer = setTimeout(() => tm.setOverlayMode(true), 4000);   // e.g. a modal opens
  const overlayOff = setTimeout(() => tm.setOverlayMode(false), 9000);
  await runAndCheck('single view', tabs, 6);
  clearTimeout(overlayTimer); clearTimeout(overlayOff); tm.setOverlayMode(false);
  const hiddenDuringRun = tabs.slice(1).every((t) => !t.shown);
  check(hiddenDuringRun, 'single view: tabs 2–4 stayed hidden (not watched) the whole run');

  // ---------- 3. grid view ----------
  for (const t of tabs) await resetSim(t, q);
  const g = tm.setGrid(true);
  await sleep(600);
  check(g.on && g.tiles.length === 4, 'grid: 4 tiles', JSON.stringify(g.tiles.map((t) => t.card)));
  const layouts = await Promise.all(tabs.map((t) => js(t, 'innerWidth + "x" + innerHeight')));
  check(layouts.every((l) => l.startsWith(W + 'x')), 'grid: every tile keeps the full-size page layout', layouts.join(' '));
  check(tabs.every((t) => t.shown && t.scale < 1), 'grid: all tiles visible and scaled', tabs.map((t) => t.scale.toFixed(3)).join(' '));
  // Snapshot match quality at tile scale (thresholds: spin 0.90, advance 0.92).
  const spinSims = await Promise.all(tabs.map((t) => tm._matchRef(t, t.clicker.targets.find((x) => x.role === 'spin'))));
  await js(tabs[0], "document.querySelector('#dev-bonus').click()"); await sleep(400);
  const advSim = await tm._matchRef(tabs[0], tabs[0].clicker.targets.find((x) => x.role === 'advance'));
  await js(tabs[0], "document.querySelector('#dev-broke').click()"); await sleep(400);
  const advOnDeposit = await tm._matchRef(tabs[0], tabs[0].clicker.targets.find((x) => x.role === 'advance'));
  await js(tabs[0], "document.querySelector('#dev-hide').click()"); await sleep(300);
  check(spinSims.every((s) => s >= 0.9), 'grid: idle spin button still recognised at tile scale', spinSims.map((s) => s.toFixed(3)).join(' '));
  check(advSim >= 0.92, 'grid: Continue popup still recognised at tile scale', advSim.toFixed(3));
  check(advOnDeposit < 0.92, 'grid: "Add funds" popup NOT mistaken for Continue', advOnDeposit.toFixed(3));
  const cpu0 = process.cpuUsage();
  const m0 = Date.now();
  await runAndCheck('grid view', tabs, 6);
  const cpu1 = process.cpuUsage(cpu0);
  const mainCpu = ((cpu1.user + cpu1.system) / 1000 / (Date.now() - m0) * 100).toFixed(1);
  const metrics = app.getAppMetrics();
  const rss = metrics.reduce((a, m) => a + (m.memory ? m.memory.workingSetSize : 0), 0);
  console.log(`INFO  grid run: main-process CPU ≈ ${mainCpu}% of one core while 4 tabs clicked; total working set ${(rss / 1024).toFixed(0)} MB across ${metrics.length} processes`);

  // ---------- 4. blind tab never clicks ----------
  tm.setGrid(false);
  for (const t of tabs) await resetSim(t, q);
  const blind = tabs[1];
  const realSample = tm._sampleLuma.bind(tm);
  tm._sampleLuma = async (t) => (t === blind ? null : realSample(t));
  tm.startClicker(blind.id);
  await waitFor(() => blind.clicker.paused, 10000);
  const bs = (await sims([blind]))[0];
  check(blind.clicker.paused && blind.clicker.pauseReason === 'blind', 'unreadable screen → tab pauses as "blind"', `reason=${blind.clicker.pauseReason}`);
  check(bs.spins === 0 && bs.depositClicks === 0 && blind.clicker.done === 0, 'unreadable screen → zero clicks sent', `spins ${bs.spins}, done ${blind.clicker.done}`);
  tm._sampleLuma = realSample;
  tm.stopAllClickers();

  // ---------- 5. grid layout with many tabs ----------
  const extra = [];
  for (let i = 0; i < 7; i++) extra.push(await open(q)); // 11 tabs total
  const g2 = tm.setGrid(true);
  await sleep(500);
  const cards = g2.tiles.map((t) => t.card);
  const overlap = cards.some((a, i) => cards.some((b, j) => i < j && a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height));
  const inside = cards.every((c) => c.x >= 0 && c.y >= g2.bar && c.x + c.width <= W && c.y + c.height <= H);
  check(g2.tiles.length === 9 && g2.notShown === 2, 'grid: 11 tabs → 9 tiles, 2 not shown', `${g2.tiles.length} tiles, ${g2.notShown} not shown`);
  check(!overlap && inside, 'grid: tiles never overlap and fit the content area');
  const offGrid = [...tm.tabs.values()].filter((t) => !g2.tiles.some((x) => x.id === t.id));
  check(offGrid.every((t) => !t.shown && t.scale === 1), 'grid: tabs beyond 9 stay hidden at full size (still clickable)');
  tm.openFromGrid(extra[0].id);
  await sleep(300);
  const back = await js(extra[0], 'innerWidth + "x" + innerHeight');
  check(!tm.gridOn && extra[0].shown && extra[0].scale === 1 && back === `${W}x${H}`, 'open a tile → single view at 100%', back);
  check([...tm.tabs.values()].filter((t) => t.shown).length === 1, 'single view: exactly one tab view visible');

  // ---------- 6. transient win animation must NOT pause (the FanDuel-after-1-spin bug) ----------
  // Every spin plays a win celebration: a bright flash (which used to inflate the
  // dim baseline) then a dim sweep covering the spin button (which used to trip the
  // dim guard) — then it clears. The clicker must ride through all of them and only
  // pause at the real insufficient-funds modal, having spun the whole balance.
  tm.setGrid(false);
  const winTab = tabs[0];
  tm.activateTab(winTab.id);
  await resetSim(winTab, 'balance=5&bonusEvery=0&spinMs=800&winEvery=1&winMs=1500');
  log('win-fx: running');
  tm.startClicker(winTab.id);
  const finished = await waitFor(() => winTab.clicker.paused || !winTab.clicker.running, 90000, 500);
  const ws = (await sims([winTab]))[0];
  check(finished, 'win-fx: tab finished on its own', `spins ${ws.spins}, wins ${ws.wins}`);
  check(ws.wins >= 5, 'win-fx: a win animation played on every spin', `wins ${ws.wins}`);
  check(ws.spins === 5, 'win-fx: rode through every win and spun the whole balance (no false pause)', `${ws.spins}/5 spins`);
  check(ws.depositClicks === 0, 'win-fx: never clicked "Add funds"', `deposit clicks ${ws.depositClicks}`);
  check(winTab.clicker.paused && winTab.clicker.pauseReason === 'popup' && ws.brokeUp,
    'win-fx: paused only at the real insufficient-funds modal', `reason=${winTab.clicker.pauseReason} broke=${ws.brokeUp}`);
  tm.stopClicker(winTab.id);

  console.log(`\n${failures === 0 ? 'ALL PASSED' : failures + ' FAILED'}`);
  for (const id of [...tm.order]) await tm.closeTab(id);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_e) {}
  app.exit(failures === 0 ? 0 : 1);
}

app.whenReady().then(main).catch((err) => {
  console.error('TEST CRASHED:', err && err.stack);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_e) {}
  app.exit(2);
});
