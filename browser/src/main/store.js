'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { app, safeStorage } = require('electron');

/**
 * Tiny JSON-file store living in the app's userData directory.
 *
 *   config.json       -> { endpoint, sessionDuration }  (non-secret settings)
 *   credentials.bin   -> Decodo username/password, encrypted with the OS
 *                        keychain via Electron safeStorage when available.
 *   tabs.json         -> persisted tab descriptors so identities survive restart.
 */

function userDataDir() {
  return app.getPath('userData');
}

function filePath(name) {
  return path.join(userDataDir(), name);
}

function readJson(name, fallback) {
  try {
    const raw = fs.readFileSync(filePath(name), 'utf8');
    return JSON.parse(raw);
  } catch (_err) {
    return fallback;
  }
}

function writeJson(name, data) {
  try {
    fs.writeFileSync(filePath(name), JSON.stringify(data, null, 2), 'utf8');
  } catch (err) {
    console.error(`[store] failed to write ${name}:`, err.message);
  }
}

// ---- Settings -------------------------------------------------------------

const DEFAULT_SETTINGS = {
  endpoint: 'gate.decodo.com:7000',
  sessionDuration: 30, // minutes; Decodo allows 1..1440
  dataSaver: 'balanced', // 'off' | 'balanced' | 'aggressive'
  autoCountry: '',
  autoCity: ''
};

function getSettings() {
  return { ...DEFAULT_SETTINGS, ...readJson('config.json', {}) };
}

function saveSettings(patch) {
  const next = { ...getSettings(), ...patch };
  writeJson('config.json', next);
  return next;
}

// ---- Auto-clicker settings ------------------------------------------------
// Global defaults for the per-tab auto-clicker. maxClicks 0 = unlimited.

const DEFAULT_CLICKER = { intervalMinMs: 3000, intervalMaxMs: 5000, maxClicks: 0, sessionMaxClicks: 0 };

function getClickerSettings() {
  const c = readJson('clicker.json', {});
  // Migrate a legacy fixed intervalMs into the new min/max range.
  const legacy = Number.isFinite(c.intervalMs) ? c.intervalMs : null;
  const intervalMinMs = Number.isFinite(c.intervalMinMs) ? c.intervalMinMs : (legacy != null ? legacy : DEFAULT_CLICKER.intervalMinMs);
  const intervalMaxMs = Number.isFinite(c.intervalMaxMs) ? c.intervalMaxMs : (legacy != null ? legacy : DEFAULT_CLICKER.intervalMaxMs);
  const maxClicks = Number.isFinite(c.maxClicks) ? c.maxClicks : DEFAULT_CLICKER.maxClicks;
  const sessionMaxClicks = Number.isFinite(c.sessionMaxClicks) ? c.sessionMaxClicks : DEFAULT_CLICKER.sessionMaxClicks;
  return { intervalMinMs, intervalMaxMs, maxClicks, sessionMaxClicks };
}

function saveClickerSettings(patch) {
  const next = { ...getClickerSettings(), ...(patch || {}) };
  // Floor each bound at 100ms so a typo cannot peg the CPU; keep min <= max.
  let lo = Math.max(100, Math.round(Number(next.intervalMinMs) || DEFAULT_CLICKER.intervalMinMs));
  let hi = Math.max(100, Math.round(Number(next.intervalMaxMs) || DEFAULT_CLICKER.intervalMaxMs));
  if (hi < lo) { const t = lo; lo = hi; hi = t; }
  next.intervalMinMs = lo;
  next.intervalMaxMs = hi;
  next.maxClicks = Math.max(0, Math.round(Number(next.maxClicks) || 0));
  next.sessionMaxClicks = Math.max(0, Math.round(Number(next.sessionMaxClicks) || 0));
  writeJson('clicker.json', next);
  return next;
}

// ---- Credentials (encrypted at rest) --------------------------------------

const CRED_FILE = 'credentials.bin';

function saveCredentials({ username, password }) {
  const payload = JSON.stringify({ username: username || '', password: password || '' });
  const encAvailable = safeStorage.isEncryptionAvailable();
  const buf = encAvailable
    ? safeStorage.encryptString(payload)
    : Buffer.from('PLAIN:' + payload, 'utf8');
  try {
    fs.writeFileSync(filePath(CRED_FILE), buf);
  } catch (err) {
    console.error('[store] failed to write credentials:', err.message);
  }
  return { encrypted: encAvailable };
}

function getCredentials() {
  let buf;
  try {
    buf = fs.readFileSync(filePath(CRED_FILE));
  } catch (_err) {
    return { username: '', password: '' };
  }
  try {
    const asText = buf.toString('utf8');
    if (asText.startsWith('PLAIN:')) {
      return JSON.parse(asText.slice('PLAIN:'.length));
    }
    if (safeStorage.isEncryptionAvailable()) {
      return JSON.parse(safeStorage.decryptString(buf));
    }
  } catch (err) {
    console.error('[store] failed to read credentials:', err.message);
  }
  return { username: '', password: '' };
}

function hasCredentials() {
  const c = getCredentials();
  return Boolean(c.username && c.password);
}

function clearCredentials() {
  try { fs.unlinkSync(filePath(CRED_FILE)); } catch (_e) { /* already gone */ }
  return true;
}

// ---- Local proxy config (standalone mode) ---------------------------------
// Merges non-secret settings (config.json) + encrypted credentials into the
// shape remoteConfig expects, so the browser can run fully offline from the
// backend. saveLocalProxyConfig writes both halves back to local disk.

function getLocalProxyConfig() {
  const s = getSettings();
  const c = getCredentials();
  return {
    endpoint: s.endpoint || 'gate.decodo.com:7000',
    username: c.username || '',
    password: c.password || '',
    sessionDuration: s.sessionDuration || 30,
    dataSaver: s.dataSaver || 'balanced',
    autoCountry: s.autoCountry || '',
    autoCity: s.autoCity || '',
    globalLock: false
  };
}

function saveLocalProxyConfig(dto = {}) {
  const patch = {};
  if (dto.endpoint !== undefined) patch.endpoint = dto.endpoint;
  if (dto.sessionDuration !== undefined) patch.sessionDuration = dto.sessionDuration;
  if (dto.autoCountry !== undefined) patch.autoCountry = dto.autoCountry;
  if (dto.autoCity !== undefined) patch.autoCity = dto.autoCity;
  if (dto.dataSaver !== undefined) patch.dataSaver = dto.dataSaver;
  if (Object.keys(patch).length) saveSettings(patch);
  if (dto.username !== undefined || dto.password !== undefined) {
    const cur = getCredentials();
    saveCredentials({
      username: dto.username !== undefined ? dto.username : cur.username,
      password: dto.password !== undefined ? dto.password : cur.password
    });
  }
  return getLocalProxyConfig();
}

// ---- Session token (backend JWT), encrypted at rest ------------------------

const TOKEN_FILE = 'token.bin';

function saveToken(t) {
  if (!t) return clearToken();
  try {
    const buf = safeStorage.isEncryptionAvailable()
      ? safeStorage.encryptString(t)
      : Buffer.from('PLAIN:' + t, 'utf8');
    fs.writeFileSync(filePath(TOKEN_FILE), buf);
  } catch (err) { console.error('[store] failed to write token:', err.message); }
}

function getToken() {
  let buf;
  try { buf = fs.readFileSync(filePath(TOKEN_FILE)); } catch (_e) { return null; }
  try {
    const asText = buf.toString('utf8');
    if (asText.startsWith('PLAIN:')) return asText.slice('PLAIN:'.length);
    if (safeStorage.isEncryptionAvailable()) return safeStorage.decryptString(buf);
  } catch (err) { console.error('[store] failed to read token:', err.message); }
  return null;
}

function clearToken() {
  try { fs.unlinkSync(filePath(TOKEN_FILE)); } catch (_e) {}
}

// ---- Persisted tabs -------------------------------------------------------

function getTabs() {
  const data = readJson('tabs.json', { tabs: [] });
  return Array.isArray(data.tabs) ? data.tabs : [];
}

function saveTabs(tabs) {
  writeJson('tabs.json', { tabs });
}

/**
 * Delete on-disk session partitions for tabs that no longer exist, reclaiming
 * cache/storage from closed identities. Call at startup before sessions open.
 * `liveIds` are the tab ids to keep (their `tab-<id>` partition folders).
 */
function pruneTabPartitions(liveIds) {
  const dir = path.join(userDataDir(), 'Partitions');
  let entries;
  try { entries = fs.readdirSync(dir); } catch (_e) { return 0; }
  const keep = new Set((liveIds || []).map((id) => 'tab-' + id));
  let removed = 0;
  for (const name of entries) {
    if (name.startsWith('tab-') && !keep.has(name)) {
      try { fs.rmSync(path.join(dir, name), { recursive: true, force: true }); removed++; } catch (_e) {}
    }
  }
  return removed;
}

// ---- App lock (local passcode) --------------------------------------------
// Stores only a salted scrypt hash of the passcode — never the passcode itself.

function getLock() {
  return readJson('lock.json', { enabled: false });
}

function isLockEnabled() {
  return Boolean(getLock().enabled);
}

function setPasscode(passcode) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(passcode), salt, 64).toString('hex');
  writeJson('lock.json', { enabled: true, salt, hash });
  return true;
}

function verifyPasscode(passcode) {
  const lock = getLock();
  if (!lock.enabled || !lock.salt || !lock.hash) return false;
  const candidate = crypto.scryptSync(String(passcode), lock.salt, 64);
  const stored = Buffer.from(lock.hash, 'hex');
  return candidate.length === stored.length && crypto.timingSafeEqual(candidate, stored);
}

function clearLock() {
  writeJson('lock.json', { enabled: false });
  return true;
}

// ---- Cached credential verification ---------------------------------------
// Remembers the last successful check so we don't re-probe on every save/open.
// Keyed to a signature of (username + password + endpoint); when any of those
// change, the signature no longer matches and the cached state is ignored.

function credSig(username, password, endpoint) {
  return crypto.createHash('sha256')
    .update(`${username || ''} ${password || ''} ${endpoint || ''}`)
    .digest('hex');
}

function setVerify(v) { writeJson('verify.json', v || {}); }
function clearVerify() { writeJson('verify.json', {}); }

function verifiedStateForStored() {
  const v = readJson('verify.json', {});
  if (!v || !v.sig) return { verified: false };
  const c = getCredentials();
  const s = getSettings();
  if (v.sig !== credSig(c.username, c.password, s.endpoint)) return { verified: false };
  return { verified: Boolean(v.verified), ip: v.ip || null, country: v.country || null };
}

module.exports = {
  userDataDir,
  getSettings,
  saveSettings,
  getLocalProxyConfig,
  saveLocalProxyConfig,
  getClickerSettings,
  saveClickerSettings,
  saveCredentials,
  getCredentials,
  hasCredentials,
  clearCredentials,
  saveToken,
  getToken,
  clearToken,
  getTabs,
  saveTabs,
  pruneTabPartitions,
  isLockEnabled,
  setPasscode,
  verifyPasscode,
  clearLock,
  credSig,
  setVerify,
  clearVerify,
  verifiedStateForStored
};
