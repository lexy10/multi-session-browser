'use strict';

const path = require('path');
const fs = require('fs');
const { app, BrowserWindow, ipcMain, shell, Menu, dialog, nativeImage } = require('electron');
const tabManager = require('./tabManager');
const proxyManager = require('./proxyManager');
const store = require('./store');
const backend = require('./backendClient');
const remoteConfig = require('./remoteConfig');
const realtime = require('./realtime');

app.setName('Multi Proxy Browser');
const ICON_PATH = path.join(__dirname, '..', '..', 'build', 'icon.png');

let mainWindow = null;
let browserStarted = false;
let currentUser = null; // { id, username, role, tenantId, tenantName }
let locked = false;

// Backend mode: accounts log in against the management backend and receive their
// tenant's Decodo settings from it. Set to true for a fully offline build (no
// login, no backend; Decodo config in the local store, Aviary-only console).
const STANDALONE = false;

/** Load the locally-stored Decodo proxy config into the in-memory remoteConfig. */
function applyLocalConfig() {
  const cfg = store.getLocalProxyConfig();
  remoteConfig.set(cfg);
  tabManager.setDataSaver(cfg.dataSaver || 'balanced');
  return cfg;
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 480,
    minHeight: 380,
    backgroundColor: '#f3f5f7',
    title: 'Multi Proxy Browser',
    icon: fs.existsSync(ICON_PATH) ? ICON_PATH : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  tabManager.init(mainWindow, sendToRenderer);
  if (!STANDALONE) tabManager.onNav = (entry) => { backend.recordHistory(entry).catch(() => {}); };
  mainWindow.on('closed', () => { mainWindow = null; });
}

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

// ADMIN = tenant admin (its own users + Aviary); OWNER = above all tenants (tenants).
const isAdmin = () => Boolean(currentUser && currentUser.role === 'ADMIN');
const isOwner = () => Boolean(currentUser && currentUser.role === 'OWNER');
const hasConsole = () => isAdmin() || isOwner();

// ---- Auth / session flow --------------------------------------------------

async function startBrowser() {
  if (browserStarted || locked) return;
  browserStarted = true;
  try {
    // Reclaim cache/storage from closed identities before opening sessions.
    const pruned = store.pruneTabPartitions(store.getTabs().map((t) => t.id));
    if (pruned) console.log('[main] pruned', pruned, 'orphaned tab partitions');
    const restored = await tabManager.restoreTabs();
    // The owner has no tenant and so no proxy: don't open a tab that can't load;
    // it lands in the admin console instead (see renderer).
    if (!restored && !isOwner()) await tabManager.createTab({ locInput: { auto: true } });
    console.log('[main] browser started; tabs =', tabManager.listSummaries().length);
  } catch (e) {
    console.error('[main] startBrowser ERROR:', (e && e.stack) || e);
  }
}

function setLocked(on) {
  locked = Boolean(on);
  tabManager.setOverlayMode(locked);
  sendToRenderer(locked ? 'lock:required' : 'lock:cleared');
}

function connectRealtime() {
  realtime.connect(backend.baseUrl(), backend.getToken(), {
    onLock: () => setLocked(true),
    onUnlock: () => { setLocked(false); ensureStarted(); },
    onLogout: () => doLogout(),
    onSettings: (cfg) => {
      remoteConfig.set(cfg);
      tabManager.setDataSaver(cfg.dataSaver);
      sendToRenderer('settings:changed');
    },
    onUnauthorized: () => doLogout()
  });
}

async function ensureStarted() {
  if (!locked && !browserStarted) await startBrowser();
}

/** Apply everything needed once we hold a valid session for `user`. */
async function applyAuthenticated(user) {
  currentUser = {
    id: user.id,
    username: user.username,
    role: user.role,
    tenantId: user.tenantId || null,
    tenantName: user.tenantName || null
  };
  // Pull the config the browser needs to run: this account's tenant settings.
  try {
    const cfg = await backend.getEffectiveSettings();
    remoteConfig.set(cfg);
    tabManager.setDataSaver(cfg.dataSaver || 'balanced');
    // Only USER accounts can be locked — matches the realtime gateway, so "Lock
    // all" (or an account lock) never strands an admin or the owner.
    locked = user.role === 'USER' && Boolean(user.locked || cfg.globalLock);
  } catch (e) {
    console.error('[main] could not load settings:', e.message);
  }
  connectRealtime();
  buildAppMenu();
  sendToRenderer('auth:changed', { user: currentUser });
  if (locked) setLocked(true);
  else await ensureStarted();
}

async function doLogout() {
  realtime.disconnect();
  try { await tabManager.closeEveryTab(); } catch (_e) {}
  browserStarted = false;
  locked = false;
  currentUser = null;
  remoteConfig.clear();
  backend.clear();
  store.clearToken();
  buildAppMenu();
  sendToRenderer('auth:required');
}

// ---- IPC: auth ------------------------------------------------------------

ipcMain.handle('auth:login', async (_e, { username, password }) => {
  try {
    const user = await backend.login(username, password);
    store.saveToken(backend.getToken());
    await applyAuthenticated(user);
    return { ok: true, user: currentUser, locked };
  } catch (err) {
    backend.clear();
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('auth:logout', async () => { await doLogout(); return { ok: true }; });
ipcMain.handle('auth:changePassword', async (_e, { currentPassword, newPassword }) => {
  if (STANDALONE || !currentUser) return { ok: false, error: 'Not signed in' };
  try { await backend.changePassword(currentPassword, newPassword); return { ok: true }; }
  catch (err) { return { ok: false, error: err.message }; }
});

ipcMain.handle('auth:state', () => ({
  user: currentUser,
  locked,
  standalone: STANDALONE,
  backendUrl: STANDALONE ? '' : backend.baseUrl(),
  hasProxy: remoteConfig.hasCredentials()
}));

// ---- IPC: app state + tabs ------------------------------------------------

ipcMain.handle('app:getState', () => ({
  user: currentUser,
  locked,
  tabs: tabManager.listSummaries(),
  activeId: tabManager.activeId
}));

ipcMain.handle('tabs:create', async (_e, opts) => tabManager.createTab({ locInput: opts.location, url: opts.url }));
ipcMain.handle('tabs:close', (_e, { id }) => tabManager.closeTab(id));
ipcMain.handle('tabs:activate', (_e, { id }) => { tabManager.activateTab(id); });
ipcMain.handle('tabs:navigate', (_e, { id, url }) => { tabManager.navigate(id, url); });
ipcMain.handle('tabs:back', (_e, { id }) => { tabManager.goBack(id); });
ipcMain.handle('tabs:forward', (_e, { id }) => { tabManager.goForward(id); });
ipcMain.handle('tabs:reload', (_e, { id }) => { tabManager.reload(id); });
ipcMain.handle('tabs:rotate', (_e, { id }) => tabManager.rotate(id));
ipcMain.handle('tabs:getExitIp', async (_e, { id }) => {
  try { return { ok: true, info: await tabManager.getExitIp(id) }; }
  catch (err) { return { ok: false, error: err.message }; }
});
ipcMain.handle('tabs:list', () => tabManager.listSummaries());

// ---- auto-clicker ----
ipcMain.handle('clicker:getSettings', () => tabManager.getClickerSettings());
ipcMain.handle('clicker:saveSettings', (_e, patch) => tabManager.saveClickerSettings(patch || {}));
ipcMain.handle('clicker:pick', (_e, { id, role }) => tabManager.startClickPick(id, role));
ipcMain.handle('clicker:start', (_e, { id }) => tabManager.startClicker(id));
ipcMain.handle('clicker:resume', (_e, { id }) => tabManager.resumeClicker(id));
ipcMain.handle('clicker:stop', (_e, { id }) => tabManager.stopClicker(id));
ipcMain.handle('clicker:clearTargets', (_e, { id }) => tabManager.clearClickTargets(id));
ipcMain.handle('clicker:startAll', () => tabManager.startAllClickers());
ipcMain.handle('clicker:stopAll', () => tabManager.stopAllClickers());

// ---- grid view (all tabs tiled) ----
ipcMain.handle('grid:get', () => tabManager.getGrid());
ipcMain.handle('grid:set', (_e, { on }) => tabManager.setGrid(Boolean(on)));
ipcMain.handle('grid:open', (_e, { id }) => tabManager.openFromGrid(id));
ipcMain.on('tabs:setContentBounds', (_e, rect) => tabManager.setContentBounds(rect));
ipcMain.on('ui:openExternal', (_e, url) => { if (/^https?:\/\//i.test(url)) shell.openExternal(url); });
ipcMain.on('ui:setOverlay', (_e, on) => { if (!locked) tabManager.setOverlayMode(Boolean(on)); });

ipcMain.handle('proxy:test', (_e, overrides) => proxyManager.testCredentials(overrides || {}));

// ---- IPC: history ---------------------------------------------------------

function apiCall(fn) {
  return async (_e, ...args) => {
    try { return { ok: true, data: await fn(...args) }; }
    catch (err) { return { ok: false, error: err.message }; }
  };
}

ipcMain.handle('history:mine:list', apiCall((params) => backend.listMyHistory(params)));
ipcMain.handle('history:mine:delete', apiCall(({ id }) => backend.deleteMyHistory(id)));
ipcMain.handle('history:mine:clear', apiCall(() => backend.clearMyHistory()));

// ---- IPC: admin (backend-proxied; backend also enforces the role) ---------

function guarded(allowed, label, fn) {
  return async (_e, ...args) => {
    if (!allowed()) return { ok: false, error: label };
    try { return { ok: true, data: await fn(...args) }; }
    catch (err) { return { ok: false, error: err.message }; }
  };
}
// Tenant-admin endpoints (own users + own Aviary), owner endpoints (tenants), and
// endpoints both consoles use (audit). The backend enforces all of this too.
const adminCall = (fn) => guarded(isAdmin, 'Admin only', fn);
const ownerCall = (fn) => guarded(isOwner, 'Owner only', fn);
const consoleCall = (fn) => guarded(hasConsole, 'Admin only', fn);

ipcMain.handle('admin:users:list', adminCall((params) => backend.listUsers(params)));
ipcMain.handle('admin:users:create', adminCall((dto) => backend.createUser(dto)));
ipcMain.handle('admin:users:update', adminCall(({ id, dto }) => backend.updateUser(id, dto)));
ipcMain.handle('admin:users:delete', adminCall(({ id }) => backend.deleteUser(id)));
ipcMain.handle('admin:settings:get', adminCall(() => {
  if (STANDALONE) {
    const c = store.getLocalProxyConfig();
    return {
      username: c.username,
      hasPassword: Boolean(c.password),
      endpoint: c.endpoint,
      sessionDuration: c.sessionDuration,
      autoCountry: c.autoCountry,
      autoCity: c.autoCity,
      dataSaver: c.dataSaver,
      globalLock: false
    };
  }
  return backend.getSettings();
}));
ipcMain.handle('admin:settings:update', adminCall(async (dto) => {
  if (STANDALONE) {
    store.saveLocalProxyConfig({
      username: dto.decodoUsername,
      password: dto.decodoPassword, // undefined keeps the stored password
      endpoint: dto.endpoint,
      sessionDuration: dto.sessionDuration,
      autoCountry: dto.autoCountry,
      autoCity: dto.autoCity,
      dataSaver: dto.dataSaver
    });
    applyLocalConfig();
    return { ok: true };
  }
  const res = await backend.updateSettings(dto);
  // Reflect the change on this (admin's) client immediately.
  try {
    const cfg = await backend.getEffectiveSettings();
    remoteConfig.set(cfg);
    tabManager.setDataSaver(cfg.dataSaver || 'balanced');
  } catch (_e) {}
  return res;
}));
ipcMain.handle('admin:control:lockUser', adminCall(({ id }) => backend.lockUser(id)));
ipcMain.handle('admin:control:unlockUser', adminCall(({ id }) => backend.unlockUser(id)));
ipcMain.handle('admin:control:lockAll', adminCall(() => backend.lockAll()));
ipcMain.handle('admin:control:unlockAll', adminCall(() => backend.unlockAll()));
ipcMain.handle('admin:control:logoutUser', adminCall(({ id }) => backend.logoutUser(id)));
ipcMain.handle('admin:history:user', adminCall(({ userId, params }) => backend.adminUserHistory(userId, params)));
ipcMain.handle('admin:audit:list', consoleCall((params) => backend.adminAudit(params)));

// ---- IPC: owner (tenants) -------------------------------------------------
ipcMain.handle('owner:tenants:list', ownerCall(() => backend.listTenants()));
ipcMain.handle('owner:tenants:create', ownerCall((dto) => backend.createTenant(dto)));
ipcMain.handle('owner:tenants:getSettings', ownerCall(({ id }) => backend.getTenantSettings(id)));
ipcMain.handle('owner:tenants:updateSettings', ownerCall(({ id, dto }) => backend.updateTenantSettings(id, dto)));
ipcMain.handle('owner:tenants:addAdmin', ownerCall(({ id, dto }) => backend.addTenantAdmin(id, dto)));
ipcMain.handle('owner:tenants:updateAdmin', ownerCall(({ id, userId, dto }) => backend.updateTenantAdmin(id, userId, dto)));

// ---- Native menus ---------------------------------------------------------

function sendMenuAction(action) { sendToRenderer('menu:action', action); }

ipcMain.handle('menu:app', (_e, pos) => {
  const ds = tabManager.getDataSaver();
  const dsItem = (label, level) => ({ label, type: 'radio', checked: ds === level, click: () => tabManager.setDataSaver(level) });
  const items = [
    { label: 'New Tab…', accelerator: 'CmdOrCtrl+T', click: () => sendMenuAction('newTab') },
    ...(STANDALONE ? [] : [{ label: 'History', accelerator: 'CmdOrCtrl+Y', click: () => sendMenuAction('history') }]),
    { type: 'separator' },
    {
      label: `Data Saver: ${ds.charAt(0).toUpperCase() + ds.slice(1)}`,
      submenu: [
        dsItem('Off — load everything', 'off'),
        dsItem('Balanced — block video & trackers (recommended)', 'balanced'),
        dsItem('Aggressive — also block images & fonts', 'aggressive')
      ]
    },
    { label: 'Toggle Light / Dark', click: () => sendMenuAction('toggleTheme') },
    ...(STANDALONE || !currentUser ? [] : [{ label: 'Change Password…', click: () => sendMenuAction('changePassword') }])
  ];
  if (hasConsole()) {
    const target = STANDALONE ? 'settings' : (isOwner() ? 'tenants' : 'users');
    items.push(
      { type: 'separator' },
      { label: STANDALONE ? 'Proxy Settings' : 'Open Admin Console', click: () => sendMenuAction(target) }
    );
  }
  items.push(
    { type: 'separator' },
    { label: 'Close All Tabs', click: () => tabManager.closeEveryTab() },
    { label: 'Clear Caches', click: () => clearCachesWithInfo() },
    { label: 'Wipe All Data…', click: () => wipeAllWithConfirm() },
    ...(STANDALONE ? [] : [
      { type: 'separator' },
      { label: currentUser ? `Log out (${currentUser.username})` : 'Log out', click: () => doLogout() }
    ])
  );
  Menu.buildFromTemplate(items).popup({ window: mainWindow, x: pos && Math.round(pos.x), y: pos && Math.round(pos.y) });
});

async function clearCachesWithInfo() {
  const pruned = await tabManager.clearCaches();
  await dialog.showMessageBox(mainWindow, {
    type: 'info',
    buttons: ['OK'],
    title: 'Caches cleared',
    message: 'Caches cleared. Your logins were kept.',
    detail: pruned ? `Also removed ${pruned} closed-identity partition(s) to free disk space.` : 'No closed identities to remove.'
  });
}

async function wipeAllWithConfirm() {
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    buttons: ['Cancel', 'Wipe everything'],
    defaultId: 0,
    cancelId: 0,
    title: 'Wipe all data',
    message: 'Wipe all identities and browsing data?',
    detail: 'This clears cookies, storage, and cache for every tab and forgets all saved identities. This cannot be undone.'
  });
  if (response === 1) await tabManager.wipeAllData();
}

ipcMain.handle('menu:tab', (_e, { id, pos }) => {
  const summary = tabManager.getSummary(id);
  if (!summary) return;
  const isDirect = summary.location && summary.location.direct;
  Menu.buildFromTemplate([
    { label: 'New IP (rotate)', enabled: !isDirect, click: () => tabManager.rotate(id) },
    { label: 'New Fingerprint', enabled: !isDirect, click: () => tabManager.newFingerprint(id) },
    { label: 'Switch to Direct (no proxy)', enabled: !isDirect, click: () => tabManager.switchToDirect(id) },
    { label: 'Check Exit IP', click: () => tabManager.getExitIp(id).catch(() => {}) },
    { label: 'Reload', click: () => tabManager.reload(id) },
    { type: 'separator' },
    { label: 'Duplicate Tab', click: () => tabManager.duplicate(id) },
    { label: 'Clear Tab Data', click: () => tabManager.clearTabData(id) },
    { type: 'separator' },
    { label: 'Close Tab', click: () => tabManager.closeTab(id) },
    { label: 'Close Other Tabs', click: () => tabManager.closeOthers(id) }
  ]).popup({ window: mainWindow, x: pos && Math.round(pos.x), y: pos && Math.round(pos.y) });
});

function buildAppMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    {
      label: 'File',
      submenu: [
        { label: 'New Tab', accelerator: 'CmdOrCtrl+T', click: () => sendMenuAction('newTab') },
        { label: 'Close Tab', accelerator: 'CmdOrCtrl+W', click: () => tabManager.closeTab(tabManager.activeId) },
        { type: 'separator' },
        ...(STANDALONE ? [] : [{ label: 'Log Out', click: () => doLogout() }, { type: 'separator' }]),
        isMac ? { role: 'close' } : { role: 'quit' }
      ]
    },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { label: 'Reload', accelerator: 'CmdOrCtrl+R', click: () => tabManager.reload(tabManager.activeId) },
        { label: 'Back', accelerator: isMac ? 'Cmd+Left' : 'Alt+Left', click: () => tabManager.goBack(tabManager.activeId) },
        { label: 'Forward', accelerator: isMac ? 'Cmd+Right' : 'Alt+Right', click: () => tabManager.goForward(tabManager.activeId) },
        { type: 'separator' },
        { label: 'Focus Address Bar', accelerator: 'CmdOrCtrl+L', click: () => sendMenuAction('focusAddress') },
        ...(STANDALONE ? [] : [{ label: 'History', accelerator: 'CmdOrCtrl+Y', click: () => sendMenuAction('history') }]),
        { label: 'Toggle Light / Dark', accelerator: 'CmdOrCtrl+D', click: () => sendMenuAction('toggleTheme') },
        { type: 'separator' },
        { role: 'togglefullscreen' }
      ]
    }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---- App lifecycle --------------------------------------------------------

app.whenReady().then(async () => {
  console.log('[main] app ready');
  // In standalone mode there is no login; present a local admin from the start
  // so the renderer never flashes the login screen before did-finish-load.
  if (STANDALONE) currentUser = { id: 'local', username: 'local', role: 'ADMIN' };
  if (process.platform === 'darwin' && app.dock && fs.existsSync(ICON_PATH)) {
    try { app.dock.setIcon(nativeImage.createFromPath(ICON_PATH)); } catch (_e) {}
  }
  buildAppMenu();
  createMainWindow();
  mainWindow.setAutoHideMenuBar(true);
  mainWindow.setMenuBarVisibility(false);

  mainWindow.webContents.once('did-finish-load', async () => {
    console.log('[main] renderer loaded');
    if (STANDALONE) {
      // No backend, no login: load local proxy config and open straight into
      // browsing. A synthetic local admin keeps the Aviary (settings) reachable.
      applyLocalConfig();
      currentUser = { id: 'local', username: 'local', role: 'ADMIN' };
      buildAppMenu();
      sendToRenderer('auth:changed', { user: currentUser });
      await ensureStarted();
      return;
    }
    // Try to resume a saved session; otherwise ask the renderer to show login.
    const saved = store.getToken();
    if (saved) {
      backend.setToken(saved);
      try {
        const user = await backend.me();
        await applyAuthenticated(user);
        return;
      } catch (_e) {
        store.clearToken();
        backend.clear();
      }
    }
    sendToRenderer('auth:required');
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
  });
});

app.on('window-all-closed', async () => {
  realtime.disconnect();
  await tabManager.closeAll();
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', async () => {
  realtime.disconnect();
  await tabManager.closeAll();
});
