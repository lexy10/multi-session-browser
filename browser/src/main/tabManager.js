'use strict';

const crypto = require('crypto');
const path = require('path');
const { WebContentsView, session: electronSession, net, ipcMain, powerSaveBlocker } = require('electron');
const geo = require('./geo');
const proxyManager = require('./proxyManager');
const fingerprint = require('./fingerprint');
const store = require('./store');
const remoteConfig = require('./remoteConfig');

// Default session UA must match the host OS: a Mac claiming Windows here (and on
// Direct tabs, which are meant to be the genuine machine) is an easy spoof tell.
const CHROME_UA = (() => {
  const v = process.versions.chrome;
  const os = process.platform === 'darwin'
    ? 'Macintosh; Intel Mac OS X 10_15_7'
    : 'Windows NT 10.0; Win64; x64';
  return `Mozilla/5.0 (${os}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v} Safari/537.36`;
})();
const NEW_TAB_URL = 'https://ipinfo.io/json';
const IP_CHECK_URL = 'https://ipinfo.io/json';

// ---- Auto-clicker picker overlay ------------------------------------------
// A transparent, crosshair-cursor layer shown over a tab so the user can point
// at the on-screen button they want auto-clicked. Loaded as a data URL into a
// throwaway WebContentsView stacked above the tab.
const CLICKER_OVERLAY_PRELOAD = path.join(__dirname, 'clickerOverlayPreload.js');
const CLICKER_OVERLAY_HTML = `<!doctype html><html><head><meta charset="utf-8"><style>
  html,body{margin:0;height:100%;width:100%;overflow:hidden;cursor:crosshair;
    background:rgba(10,12,20,0.12);user-select:none;}
  #banner{position:fixed;top:14px;left:50%;transform:translateX(-50%);
    font:600 13px/1.4 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#fff;
    background:rgba(18,20,30,0.94);padding:9px 15px;border-radius:9px;
    box-shadow:0 6px 20px rgba(0,0,0,.35);pointer-events:none;white-space:nowrap;z-index:2;}
  #banner b{color:#7dd3fc;}
  #sel{position:fixed;display:none;border:2px solid #38bdf8;background:rgba(56,189,248,0.18);
    box-shadow:0 0 0 9999px rgba(10,12,20,0.04);pointer-events:none;z-index:1;border-radius:3px;}
</style></head><body>
  <div id="banner">&#127919; Drag a box, or click two opposite corners &nbsp;&middot;&nbsp; <b>Esc</b> to cancel</div>
  <div id="sel"></div>
</body></html>`;

// Pause the clicker when the brightness AT THE CLICK TARGET drops below this
// fraction of the baseline. Modals dim the game behind them with a dark backdrop;
// sampling the target (not the whole frame) avoids a bright centred modal card
// cancelling out the dimming in a whole-frame average. Real stop-modals (deposit /
// insufficient funds / session expired) use a heavy ~50% black overlay, so the
// sampled luma drops well under this; slot win/bonus animations dim more mildly.
const POPUP_DIM_RATIO = 0.7;

// A dim frame alone is not a modal: slot spins, win-line cycling and bonus
// transitions briefly darken the screen too. Only pause if the screen STAYS dim
// and the spin button never comes back for this long — a real stop-modal persists
// until dismissed, an animation clears within a second or two. Deposit-safety does
// NOT rely on this guard (the clicker only ever clicks the recorded spin + recorded
// Continue popups, never an unknown button), so it can afford to wait and be sure.
const POPUP_CONFIRM_MS = 4000;

// The dim baseline is a running average of CLEAN IDLE frames only (the spin button
// matches its recorded idle snapshot). Sampling only at idle means a single bright
// win flash can't inflate the baseline and make every later frame look "dim" — the
// bug that paused real slots after one spin. Each idle frame nudges it this much.
const BASELINE_EMA = 0.25;

// Minimum gap between popup-detection screen captures. capturePage is the
// clicker's only heavy call, so we throttle it well below a fast click interval.
const DETECT_MIN_MS = 1500;

// How similar a target area must look to its recorded button snapshot (0..1) to
// count as "that button is on screen right now". MATCH_THRESH is used for the
// spin button's idle/working state; ADVANCE_THRESH is stricter because a wrong
// advance click could land on a Deposit / Add-funds button — when unsure we want
// to PAUSE (safe), not click.
const MATCH_THRESH = 0.9;
const ADVANCE_THRESH = 0.92;

// Spin pacing: after clicking spin we wait for the game to return to its idle
// spinner (the spin button matches its recorded snapshot again) before counting
// the random pause and spinning again — rather than clicking on a blind timer.
const CLICK_POLL_MS = 400;      // how often to re-check the game state while resolving
const SPIN_START_MS = 2500;     // max wait for the spin to visibly start (button leaves idle)
const SPIN_RESOLVE_MS = 45000;  // max wait for a spin to finish before giving up (no hang)
const NOREF_RESOLVE_MS = 3500;  // spin target with no snapshot: assume a spin takes ~this long

// Every running tab is inspected the same way, watched or not: a hidden view
// (setVisible(false)) still renders, captures live frames and takes CDP clicks,
// even with the window covered or minimized (backgroundThrottling: false).
// If a capture fails we can't verify the screen, so we never click blind:
// retry briefly, then pause the tab.
const BLIND_RETRY_MS = 1000;
const BLIND_LIMIT = 3;

// Grid view: tabs tiled in the content area. Each tile is the tab's own view
// scaled with setZoomFactor, so the page keeps its full-size CSS layout and the
// recorded click targets (CSS px) stay valid; only captures need scaling.
// Zoom is per-host per-session in Chromium, and every tab has its own session,
// so a tile's zoom never leaks into another tab.
const GRID_MAX = 9;        // tiles shown (3×3); further tabs keep running hidden
const GRID_BAR = 34;       // renderer's grid toolbar strip above the tiles
const GRID_HEADER = 24;    // per-tile header (title, status, buttons) above each view
const GRID_GAP = 6;        // uniform gap between tiles
const GRID_PAD = 4;        // outer padding so tiles nearly reach the window edges
const MIN_ZOOM = 0.25;     // Chromium's minimum zoom factor

// Floating status HUD shown over the active tab while it is clicking.
const CLICKER_HUD_PRELOAD = path.join(__dirname, 'clickerHudPreload.js');
const CLICKER_HUD_HTML = `<!doctype html><html><head><meta charset="utf-8"><style>
  html,body{margin:0;height:100%;width:100%;overflow:hidden;background:transparent;
    font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;user-select:none;}
  #card{position:absolute;inset:0;border-radius:12px;padding:9px 11px;box-sizing:border-box;
    background:rgba(17,20,28,0.95);color:#f1f5f9;box-shadow:0 8px 26px rgba(0,0,0,.4);
    border:1px solid rgba(255,255,255,0.10);display:flex;flex-direction:column;gap:6px;}
  #card.paused{border-color:#f87171;background:rgba(40,16,16,0.96);}
  #top{display:flex;align-items:center;gap:7px;font-size:11px;font-weight:600;letter-spacing:.02em;}
  #dot{width:8px;height:8px;border-radius:50%;background:#34d399;box-shadow:0 0 0 0 rgba(52,211,153,.6);animation:pulse 1.4s infinite;}
  #card.paused #dot{background:#f87171;animation:none;}
  @keyframes pulse{0%{box-shadow:0 0 0 0 rgba(52,211,153,.5);}70%{box-shadow:0 0 0 7px rgba(52,211,153,0);}100%{box-shadow:0 0 0 0 rgba(52,211,153,0);}}
  #count{font-size:17px;font-weight:700;font-variant-numeric:tabular-nums;line-height:1;}
  #sub{font-size:10.5px;color:#94a3b8;margin-top:-2px;}
  #card.paused #sub{color:#fca5a5;}
  #btns{display:flex;gap:6px;margin-top:1px;}
  button{flex:1;border:0;border-radius:7px;padding:5px 0;font-size:11.5px;font-weight:600;cursor:pointer;}
  #stop{background:#ef4444;color:#fff;}
  #resume{background:#38bdf8;color:#06283d;display:none;}
  #card.paused #resume{display:block;}
</style></head><body>
  <div id="card">
    <div id="top"><span id="dot"></span><span id="title">Auto-clicking</span></div>
    <div id="count">0</div>
    <div id="sub">on this tab</div>
    <div id="btns"><button id="resume">Resume</button><button id="stop">Stop</button></div>
  </div>
</body></html>`;

const ALLOWED_PERMISSIONS = ['geolocation', 'fullscreen', 'clipboard-sanitized-write', 'clipboard-read'];

// ---- Data Saver -----------------------------------------------------------
// Residential proxy bandwidth is expensive; block the biggest non-essential
// consumers. Levels: 'off' | 'balanced' | 'aggressive'.
let dataSaver = 'balanced';
function setDataSaverLevel(level) {
  if (['off', 'balanced', 'aggressive'].includes(level)) dataSaver = level;
}
function getDataSaverLevel() { return dataSaver; }

// Tracker blocking disabled — many hardened sites detect a missing ad/analytics
// script as ad-blocker presence and refuse access or hard-challenge the session.
// Data Saver still drops heavy media below; only marketing-tracker blocking is off.
const TRACKER_BLOCKLIST = [];

// NEVER block these — anti-bot / CAPTCHA / security / CDN / font vendors.
// Blocking their scripts makes sites treat you as a bot and hard-challenge you.
const NEVER_BLOCK = [
  'recaptcha', 'hcaptcha', 'captcha', 'turnstile',
  'perimeterx', 'px-cloud', 'px-cdn', 'px-client', 'pxchk',
  'human.com', 'humansecurity',
  'datadome', 'kasada',
  'arkoselabs', 'arkose', 'funcaptcha', 'castle.io', 'fingerprint',
  'cloudflare', 'challenges.cloudflare', 'akamai', 'akamaihd',
  'geocomply', 'geo.captcha',
  'sentry.io', 'newrelic', 'nr-data.net',
  'fonts.googleapis.com', 'fonts.gstatic.com',
  'cdn.jsdelivr.net', 'cdnjs.cloudflare.com', 'unpkg.com'
];

// Streaming / heavy video, often fetched as xhr so type alone won't catch it.
const VIDEO_RE = /\.(mp4|m4s|m3u8|ts|webm|mov|flv|mkv|mpd)(\?|$)/i;

function shouldBlock(url, resourceType) {
  if (dataSaver === 'off') return false;
  for (const d of NEVER_BLOCK) if (url.includes(d)) return false; // safety first
  for (const d of TRACKER_BLOCKLIST) if (url.includes(d)) return true;
  if (resourceType === 'media' || VIDEO_RE.test(url)) return true;
  if (dataSaver === 'aggressive' && (resourceType === 'image' || resourceType === 'font')) return true;
  return false;
}

/**
 * Owns every browsing tab. Each tab is an isolated (session, proxy, geolocation)
 * triple rendered by its own WebContentsView.
 */
class TabManager {
  constructor() {
    this.mainWindow = null;
    this.send = () => {};
    this.tabs = new Map();     // id -> tab record
    this.order = [];           // tab ids in strip order
    this.activeId = null;
    // bounds = the page-layout size: the content area in SINGLE view. Every tab's
    // page always lays out at this size (grid tiles just zoom it), so recorded
    // click targets stay valid. It is frozen while the grid is open.
    this.bounds = { x: 0, y: 96, width: 1200, height: 700 };
    // gridArea = the on-screen rectangle the grid may fill. In grid view the tab
    // strip is hidden, so this is taller than `bounds` — that reclaimed space lets
    // the tiles grow and fill the width.
    this.gridArea = { x: 0, y: 96, width: 1200, height: 700 };
    this.gridOn = false;       // grid view (all tabs tiled) vs single active tab
    this._gridLayout = null;   // last computed tiles while gridOn
    this.onNav = null; // set by main: (entry) => record to backend history
  }

  init(mainWindow, sendToRenderer) {
    this.mainWindow = mainWindow;
    this.send = sendToRenderer || (() => {});
    setDataSaverLevel('balanced');

    // Click-point picker overlay reports the chosen coordinate (or a cancel).
    ipcMain.on('clicker:picked', async (_e, pt) => {
      if (!this._pick) return;
      const id = this._pick.id;
      const role = this._pick.role;
      this._teardownPick();
      if (pt && typeof pt.x === 'number' && typeof pt.y === 'number') await this.addClickTarget(id, pt, role);
      this.send('clicker:pickend', { id, picked: true });
    });
    ipcMain.on('clicker:pickcancel', () => {
      const id = this._pick && this._pick.id;
      this._teardownPick();
      if (id != null) this.send('clicker:pickend', { id, picked: false });
    });

    // Floating HUD buttons (Stop / Resume) act on the tab the HUD represents.
    ipcMain.on('clicker:hudstop', () => this.hudStop());
    ipcMain.on('clicker:hudresume', () => this.hudResume());
  }

  setDataSaver(level) {
    // Backend-driven (pushed via settings) or set locally via the menu; not persisted.
    setDataSaverLevel(level);
    return getDataSaverLevel();
  }

  getDataSaver() { return getDataSaverLevel(); }

  // ---- Session / permission plumbing --------------------------------------

  _prepareSession(partition) {
    const ses = electronSession.fromPartition(partition);
    ses.setUserAgent(CHROME_UA);
    ses.setPermissionRequestHandler((_wc, permission, callback) => {
      callback(ALLOWED_PERMISSIONS.includes(permission));
    });
    ses.setPermissionCheckHandler((_wc, permission) => ALLOWED_PERMISSIONS.includes(permission));

    // Fix outgoing headers: Electron's sec-ch-ua is missing "Google Chrome",
    // which anti-bot services (Cloudflare, DataDome, PerimeterX) read as
    // non-Chrome automation. Patch the HTTP-level client hints so they match the
    // JS-level navigator.userAgentData the fingerprint script injects.
    const chromeVer = process.versions.chrome || '124.0.0.0';
    const chromeMajor = chromeVer.split('.')[0];
    const chPlatform = process.platform === 'darwin' ? '"macOS"' : '"Windows"';
    const _gChars = [' ', '(', ':', '-', '.', '/', ')', ';', '=', '?', '_'];
    const _gM = parseInt(chromeMajor, 10) || 130;
    const _greaseBrand = 'Not' + _gChars[_gM % _gChars.length] + 'A' + _gChars[(_gM + 1) % _gChars.length] + 'Brand';
    const _greaseVer = ['8', '99', '24'][Math.floor(_gM / 4) % 3];
    ses.webRequest.onBeforeSendHeaders((details, cb) => {
      const h = details.requestHeaders;
      h['sec-ch-ua'] = `"Chromium";v="${chromeMajor}", "Google Chrome";v="${chromeMajor}", "${_greaseBrand}";v="${_greaseVer}"`;
      h['sec-ch-ua-mobile'] = '?0';
      h['sec-ch-ua-platform'] = chPlatform;
      if (h['sec-ch-ua-full-version-list'] !== undefined) {
        h['sec-ch-ua-full-version-list'] = `"Chromium";v="${chromeVer}", "Google Chrome";v="${chromeVer}", "${_greaseBrand}";v="${_greaseVer}.0.0.0"`;
      }
      if (h['sec-ch-ua-platform-version'] !== undefined) {
        h['sec-ch-ua-platform-version'] = process.platform === 'darwin' ? '"14.5.0"' : '"15.0.0"';
      }
      if (h['sec-ch-ua-arch'] !== undefined) {
        h['sec-ch-ua-arch'] = process.platform === 'darwin' ? '"arm"' : '"x86"';
      }
      if (h['sec-ch-ua-bitness'] !== undefined) {
        h['sec-ch-ua-bitness'] = '"64"';
      }
      if (h['sec-ch-ua-model'] !== undefined) {
        h['sec-ch-ua-model'] = '""';
      }
      if (h['sec-ch-ua-wow64'] !== undefined) {
        h['sec-ch-ua-wow64'] = '?0';
      }
      if (h['User-Agent'] && h['User-Agent'].includes('Electron')) {
        h['User-Agent'] = CHROME_UA;
      }
      cb({ requestHeaders: h });
    });

    // Strip response headers that interfere with anti-bot / embedded content:
    //  - Permissions-Policy / Feature-Policy: blocks geolocation in cross-origin iframes
    //  - Content-Security-Policy: blocks legitimate third-party anti-bot collectors
    ses.webRequest.onHeadersReceived((details, cb) => {
      const h = details.responseHeaders;
      if (h) {
        for (const key of Object.keys(h)) {
          const lk = key.toLowerCase();
          if (lk === 'permissions-policy' || lk === 'feature-policy' ||
              lk === 'content-security-policy' || lk === 'content-security-policy-report-only') {
            delete h[key];
          }
        }
      }
      cb({ responseHeaders: h });
    });

    // Data Saver: drop heavy/non-essential requests to conserve proxy bandwidth.
    ses.webRequest.onBeforeRequest((details, cb) => {
      cb(shouldBlock(details.url, details.resourceType) ? { cancel: true } : {});
    });
    return ses;
  }

  async _applyGeolocation(tab) {
    const loc = tab.location;
    if (!loc || loc.direct || loc.lat == null) return;
    const dbg = tab.view.webContents.debugger;
    try {
      if (!dbg.isAttached()) dbg.attach('1.3');
    } catch (_e) { /* already attached */ }
    try {
      await dbg.sendCommand('Emulation.setGeolocationOverride', {
        latitude: loc.lat,
        longitude: loc.lng,
        accuracy: 40
      });
      if (loc.tz) {
        await dbg.sendCommand('Emulation.setTimezoneOverride', { timezoneId: loc.tz });
      }
      if (loc.lang) {
        try { await dbg.sendCommand('Emulation.setLocaleOverride', { locale: loc.lang }); } catch (_e) {}
      }
    } catch (err) {
      console.error('[geo] override failed:', err.message);
    }
  }

  async _applyFingerprint(tab) {
    const fp = tab.fingerprint;
    if (!fp) return;
    const dbg = tab.view.webContents.debugger;
    try { if (!dbg.isAttached()) dbg.attach('1.3'); } catch (_e) {}
    try {
      // UA + client hints natively, via the engine.
      await dbg.sendCommand('Emulation.setUserAgentOverride', {
        userAgent: fp.ua,
        acceptLanguage: fp.lang,
        platform: fp.platform,
        userAgentMetadata: fp.uaMetadata
      });
      // The main-world patch (canvas/webgl/audio/navigator/screen), added once
      // and re-run by the engine on every document load in this tab.
      if (!tab._fpScriptId) {
        await dbg.sendCommand('Page.enable').catch(() => {});
        const res = await dbg.sendCommand('Page.addScriptToEvaluateOnNewDocument', {
          source: fingerprint.buildPatchScript(fp)
        });
        tab._fpScriptId = res && res.identifier;
      }
    } catch (err) {
      console.error('[fp] apply failed:', err.message);
    }
  }

  /** Assign a fresh device fingerprint to a tab and reload it. */
  async newFingerprint(id) {
    const tab = this.tabs.get(id);
    if (!tab || tab.location.direct) return this._summary(tab);
    this._haltClicker(tab); // page reloads under a new fingerprint — don't blind-click
    tab.fpSeed = fingerprint.newSeed();
    tab.fingerprint = fingerprint.generateFingerprint(tab.fpSeed, { lang: tab.location.lang });
    const dbg = tab.view.webContents.debugger;
    try {
      if (tab._fpScriptId) {
        await dbg.sendCommand('Page.removeScriptToEvaluateOnNewDocument', { identifier: tab._fpScriptId }).catch(() => {});
        tab._fpScriptId = null;
      }
      await this._applyFingerprint(tab);
      tab.view.webContents.reload();
    } catch (err) {
      console.error('[fp] regenerate failed:', err.message);
    }
    this.send('tab:updated', this._summary(tab));
    this._persist();
    return this._summary(tab);
  }

  // ---- Tab lifecycle ------------------------------------------------------

  /**
   * @param {object} opts
   *   opts.locInput   raw location descriptor from the UI ({key}|{custom}|{direct})
   *   opts.url        initial URL (defaults to an IP-echo page)
   *   opts.id         reuse an id (restore)
   *   opts.sessionId  reuse a Decodo session id (restore -> same sticky IP window)
   *   opts.activate   activate after creating (default true)
   *   opts.deferLoad  create but don't navigate yet (restore)
   */
  async createTab(opts = {}) {
    const id = opts.id || crypto.randomUUID();
    const partition = `persist:tab-${id}`;
    const locInput = opts.locInput || { direct: true };
    // Auto tabs use the admin's central geo target if set (else the account's
    // default pool). Each tab gets a unique session → its own exit IP; variety
    // within a city comes from the per-tab coordinate jitter applied on resolve.
    if (locInput.auto) {
      const rc = remoteConfig.get();
      locInput.decodo = {};
      if (rc.autoCountry) locInput.decodo.country = rc.autoCountry;
      if (rc.autoCity) locInput.decodo.city = rc.autoCity;
    }
    const location = geo.resolveLocation(locInput);
    // Normalize so a scheme-less entry (e.g. "example.com") auto-gets https://,
    // exactly like the address bar. Full URLs pass through unchanged.
    const url = opts.url ? normalizeUrl(opts.url) : NEW_TAB_URL;

    // 1) Session + proxy must be wired before the view loads anything.
    const ses = this._prepareSession(partition);
    if (location.lang) ses.setUserAgent(CHROME_UA, location.lang);

    let proxy = { direct: true };
    let proxyError = null;
    try {
      proxy = await proxyManager.createProxyForTab(location, opts.sessionId);
      if (proxy.direct) {
        await ses.setProxy({ mode: 'direct' });
      } else {
        await ses.setProxy({ proxyRules: proxy.localUrl });
      }
    } catch (err) {
      proxyError = err.message;
      await ses.setProxy({ mode: 'direct' });
    }

    // 2) The view.
    const view = new WebContentsView({
      webPreferences: {
        session: ses,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false
      }
    });

    // Every non-direct tab gets a coherent device fingerprint; Direct tabs stay
    // as the real machine so "Direct" is genuinely normal browsing.
    let fpSeed = null;
    let fpProfile = null;
    if (!location.direct) {
      fpSeed = opts.fpSeed || fingerprint.newSeed();
      fpProfile = fingerprint.generateFingerprint(fpSeed, { lang: location.lang });
    }

    const tab = {
      id,
      partition,
      view,
      session: ses,
      locInput,
      location,
      sessionId: proxy.sessionId || opts.sessionId || null,
      localProxyUrl: proxy.localUrl || null,
      proxyError,
      fpSeed,
      fingerprint: fpProfile,
      title: location.label,
      url,
      loading: false,
      exitIp: null,
      scale: 1, // zoom factor of the view: 1 when shown full-size, <1 as a grid tile
      clicker: { targets: [], running: false, paused: false, pauseReason: null, blind: 0, timer: null, done: 0, max: 0, baseLuma: null, lastSample: 0 }
    };
    this.tabs.set(id, tab);
    this.order.push(id);

    // Prevent WebRTC from leaking the real IP around the proxy — but only when a
    // proxy is actually in use. Direct tabs keep default WebRTC so calls/video work.
    if (!location.direct && !proxyError) {
      try { view.webContents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp'); } catch (_e) {}
    }

    this._wireViewEvents(tab);
    this.mainWindow.contentView.addChildView(view);
    view.setVisible(false);

    // Establish a stable target (about:blank), then attach the debugger and
    // register all overrides while no real content is loaded. The injected
    // fingerprint script + geo/UA overrides then apply at document-start of the
    // real page. Attaching before any document exists throws "target closed".
    await view.webContents.loadURL('about:blank').catch(() => {});
    await this._applyGeolocation(tab);
    await this._applyFingerprint(tab);

    if (opts.deferLoad) {
      tab.pendingUrl = url;
    } else {
      view.webContents.loadURL(url).catch((err) => {
        console.error('[tab] load failed:', err.message);
      });
    }

    this.send('tab:created', this._summary(tab));
    this._persist();

    if (opts.activate !== false) this.activateTab(id);
    return this._summary(tab);
  }

  _wireViewEvents(tab) {
    const wc = tab.view.webContents;
    const push = () => this.send('tab:updated', this._summary(tab));

    wc.on('page-title-updated', (_e, title) => { tab.title = title; push(); });
    wc.on('did-start-loading', () => { tab.loading = true; push(); });
    wc.on('did-stop-loading', () => {
      tab.loading = false;
      push();
      // Auto-populate the exit IP once per identity, so the bar always shows it
      // without needing a manual "Check IP".
      this._autoFetchExitIp(tab);
      // Record the visit to history (once per loaded URL, http/https only).
      try {
        const u = wc.getURL();
        if (this.onNav && /^https?:/i.test(u) && u !== tab._lastHistUrl) {
          tab._lastHistUrl = u;
          this.onNav({ url: u, title: wc.getTitle() || u });
        }
      } catch (_e) {}
    });
    // Zoom is remembered per host, so a navigation to another site resets it.
    // Re-assert the tab's scale or a grid tile would re-layout at tile size.
    wc.on('dom-ready', () => this._setScale(tab, tab.scale));
    wc.on('did-navigate', (_e, url) => {
      this._setScale(tab, tab.scale);
      // Keep the address bar showing the real target, not our internal error page.
      if (!url.startsWith('data:')) tab.url = url;
      this._applyGeolocation(tab);
      push();
      this._persist();
    });
    wc.on('did-navigate-in-page', (_e, url, isMainFrame) => {
      if (isMainFrame && !url.startsWith('data:')) { tab.url = url; push(); this._persist(); }
    });
    wc.on('did-frame-navigate', (_e, _url, _code, _text, isMainFrame) => {
      if (isMainFrame) this._applyGeolocation(tab);
    });
    wc.on('did-fail-load', (_e, errorCode, errorDesc, validatedURL, isMainFrame) => {
      // -3 == ERR_ABORTED (user navigated away / normal); ignore it and subframes.
      if (!isMainFrame || errorCode === -3) return;
      const html = errorPageHtml(errorCode, errorDesc, validatedURL || tab.url);
      wc.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html)).catch(() => {});
    });

    // Every popup / target=_blank opens as a brand-new isolated tab (new IP).
    wc.setWindowOpenHandler(({ url }) => {
      this.createTab({ locInput: tab.locInput, url }).catch((e) => console.error(e));
      return { action: 'deny' };
    });
  }

  activateTab(id) {
    const tab = this.tabs.get(id);
    if (!tab) return;
    this.activeId = id;
    this._loadPending(tab);
    // In grid view this only moves the highlight (and the toolbar) to the tile.
    this._applyLayout();
    this.send('tab:activated', { id });
    this._persist();
  }

  _loadPending(tab) {
    if (!tab || !tab.pendingUrl) return;
    const url = tab.pendingUrl;
    tab.pendingUrl = null;
    tab.view.webContents.loadURL(url).catch((err) => console.error('[tab] deferred load failed:', err.message));
  }

  async closeTab(id) {
    const tab = this.tabs.get(id);
    if (!tab) return;

    this._haltClicker(tab);
    if (this._pick && this._pick.id === id) this._teardownPick();

    this.tabs.delete(id);
    this.order = this.order.filter((t) => t !== id);

    try { this.mainWindow.contentView.removeChildView(tab.view); } catch (_e) {}
    try { if (tab.view.webContents.debugger.isAttached()) tab.view.webContents.debugger.detach(); } catch (_e) {}
    try { tab.view.webContents.close(); } catch (_e) {
      try { tab.view.webContents.destroy(); } catch (_e2) {}
    }
    await proxyManager.closeProxy(tab.localProxyUrl);

    this.send('tab:closed', { id });

    if (this.activeId === id) {
      this.activeId = null;
      const next = this.order[this.order.length - 1];
      if (next) this.activateTab(next);
    }
    if (!this.tabs.size) this.gridOn = false;
    this._applyLayout(); // re-tile the grid / refresh the HUD
    this._persist();
  }

  /** Assign a fresh Decodo session id (new exit IP) to an existing tab. */
  async rotate(id) {
    const tab = this.tabs.get(id);
    if (!tab || tab.location.direct) return this._summary(tab);
    this._haltClicker(tab); // new IP reloads the page — don't blind-click

    const oldLocal = tab.localProxyUrl;
    try {
      const proxy = await proxyManager.createProxyForTab(tab.location, null);
      await tab.session.setProxy({ proxyRules: proxy.localUrl });
      tab.localProxyUrl = proxy.localUrl;
      tab.sessionId = proxy.sessionId;
      tab.proxyError = null;
      await proxyManager.closeProxy(oldLocal);
      tab.exitIp = null;
      tab.view.webContents.reload();
    } catch (err) {
      tab.proxyError = err.message;
    }
    this.send('tab:updated', this._summary(tab));
    this._persist();
    return this._summary(tab);
  }

  /** Convert a tab to Direct (no proxy): drop the proxy + all overrides, reload. */
  async switchToDirect(id) {
    const tab = this.tabs.get(id);
    if (!tab || tab.location.direct) return this._summary(tab);
    this._haltClicker(tab); // page reloads without the proxy — don't blind-click

    const target = tab.url && !tab.url.startsWith('data:') ? tab.url : NEW_TAB_URL;
    try { await tab.session.setProxy({ mode: 'direct' }); } catch (_e) {}
    await proxyManager.closeProxy(tab.localProxyUrl);
    tab.localProxyUrl = null;
    tab.sessionId = null;
    tab.exitIp = null;
    tab.proxyError = null;
    tab.locInput = { direct: true };
    tab.location = geo.resolveLocation(tab.locInput);
    tab.fingerprint = null;

    // Remove the injected overrides so the tab is genuinely the real machine.
    try {
      const dbg = tab.view.webContents.debugger;
      if (dbg.isAttached()) {
        await dbg.sendCommand('Emulation.clearGeolocationOverride').catch(() => {});
        if (tab._fpScriptId) {
          await dbg.sendCommand('Page.removeScriptToEvaluateOnNewDocument', { identifier: tab._fpScriptId }).catch(() => {});
          tab._fpScriptId = null;
        }
        await dbg.sendCommand('Emulation.setUserAgentOverride', { userAgent: CHROME_UA }).catch(() => {});
      }
    } catch (_e) {}
    try { tab.view.webContents.setWebRTCIPHandlingPolicy('default'); } catch (_e) {}

    this.send('tab:updated', this._summary(tab));
    this._persist();
    tab.view.webContents.loadURL(target).catch((e) => console.error('[nav]', e.message));
    return this._summary(tab);
  }

  // ---- Navigation actions -------------------------------------------------

  navigate(id, rawUrl) {
    const tab = this.tabs.get(id);
    if (!tab) return;
    tab.view.webContents.loadURL(normalizeUrl(rawUrl)).catch((e) => console.error('[nav]', e.message));
  }

  goBack(id) { const t = this.tabs.get(id); if (t && t.view.webContents.navigationHistory.canGoBack()) t.view.webContents.navigationHistory.goBack(); }
  goForward(id) { const t = this.tabs.get(id); if (t && t.view.webContents.navigationHistory.canGoForward()) t.view.webContents.navigationHistory.goForward(); }
  reload(id) { const t = this.tabs.get(id); if (t) t.view.webContents.reload(); }

  // ---- Layout -------------------------------------------------------------

  setContentBounds(rect) {
    const r = {
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height)
    };
    this.gridArea = r; // on-screen area for tiles (grows when the tab strip hides)
    // The page-layout size only tracks SINGLE view, so entering grid (which hides
    // the tab strip and enlarges the content area) never reflows the pages and
    // never invalidates recorded click targets.
    if (!this.gridOn) this.bounds = { ...r };
    this._applyLayout(); // re-tile + keep the floating HUD pinned top-right
  }

  /** Hide tab views so renderer-drawn modals are visible on top. */
  setOverlayMode(on) {
    // Remember it even with no tab yet, so a tab activated later stays hidden.
    // Hidden views keep clicking safely (they still render and take input).
    this.overlayOn = Boolean(on);
    this._applyLayout();
  }

  /** Grid view on/off. Returns the layout the renderer should draw. */
  setGrid(on) {
    const want = Boolean(on) && this.tabs.size > 0;
    if (want && this._pick) this._teardownPick();
    this.gridOn = want;
    this._applyLayout();
    return this._gridPayload();
  }

  /** Leave the grid and show one tab full-size. */
  openFromGrid(id) {
    this.gridOn = false;
    if (this.tabs.has(id)) this.activateTab(id);
    else this._applyLayout();
    return this._gridPayload();
  }

  getGrid() { return this._gridPayload(); }

  _gridPayload() {
    const tiles = this.gridOn ? (this._gridLayout || []) : [];
    return {
      on: this.gridOn,
      bar: GRID_BAR,
      header: GRID_HEADER,
      tiles: tiles.map((t) => ({ id: t.id, card: t.card })),
      notShown: this.gridOn ? Math.max(0, this.order.length - GRID_MAX) : 0
    };
  }

  /** Zoom a tab's page; CSS layout stays full-size, only the drawing scales. */
  _setScale(tab, z) {
    const s = z > 0 ? z : 1;
    tab.scale = s;
    const wc = tab.view && tab.view.webContents;
    if (!wc || wc.isDestroyed()) return;
    try { if (Math.abs(wc.getZoomFactor() - s) > 1e-4) wc.setZoomFactor(s); } catch (_e) {}
  }

  /**
   * Tiles for the first GRID_MAX tabs, laid out to fill `gridArea` (the on-screen
   * space, enlarged by hiding the tab strip). Each tile keeps `bounds`' aspect
   * ratio — the single-view page shape — so the page lays out exactly as it did
   * when the targets were recorded; only the drawing is zoomed.
   *
   * The area is divided into equal cells (uniform gaps, edge to edge), and each
   * tile is sized as large as its aspect allows and CENTRED in its cell. The
   * leftover from the aspect lock is therefore spread EVENLY as a thin margin
   * around every tile instead of piling up into one wide band — the tiles are
   * maximised and the spacing is equal. Rects are relative to the gridArea origin.
   */
  _computeGrid() {
    const ids = this.order.slice(0, GRID_MAX);
    const n = ids.length;
    const B = this.bounds;     // page-layout size → tile aspect ratio
    const A = this.gridArea;   // on-screen area to fill
    if (!n || B.width < 50 || B.height < 50 || A.width < 50 || A.height < 50) return [];
    const areaW = A.width - 2 * GRID_PAD;
    const areaH = A.height - GRID_BAR - 2 * GRID_PAD;
    // Pick the column count that makes the tiles (header + aspect-locked view)
    // as large as possible.
    let best = null;
    for (let cols = 1; cols <= n; cols++) {
      const rows = Math.ceil(n / cols);
      const cellW = (areaW - (cols - 1) * GRID_GAP) / cols;
      const cellH = (areaH - (rows - 1) * GRID_GAP) / rows;
      const z = Math.min(cellW / B.width, (cellH - GRID_HEADER) / B.height);
      if (!best || z > best.z + 1e-9) best = { cols, rows, cellW, cellH, z };
    }
    const { cols, rows, cellW, cellH } = best;
    const z = Math.min(1, Math.max(MIN_ZOOM, best.z));
    const vw = Math.max(1, Math.round(B.width * z));
    const scale = vw / B.width; // exact, so the page's CSS width stays = B.width
    const vh = Math.max(1, Math.round(B.height * scale));
    const tileH = GRID_HEADER + vh;
    // Spread the tiles EVENLY across the rows instead of greedily filling each
    // row (which left a lone, awkward tile on the last row for e.g. 7 tabs:
    // 3 + 3 + 1). Balanced gives 7 → 3 + 2 + 2, 8 → 3 + 3 + 2, etc. The fuller
    // rows go on top. Each row is then centred, so short rows stay symmetric.
    const base = Math.floor(n / rows);
    const extra = n % rows; // this many top rows get one more tile
    const rowOf = [];       // row index per tile, and its column within the row
    const colOf = [];
    const countOf = [];     // tiles in each tile's row
    for (let r = 0, idx = 0; r < rows; r++) {
      const cnt = base + (r < extra ? 1 : 0);
      for (let k = 0; k < cnt; k++, idx++) { rowOf[idx] = r; colOf[idx] = k; countOf[idx] = cnt; }
    }
    return ids.map((id, i) => {
      const r = rowOf[i];
      const c = colOf[i];
      const inRow = countOf[i];
      const rowW = inRow * cellW + (inRow - 1) * GRID_GAP;
      const rowOx = GRID_PAD + Math.max(0, (areaW - rowW) / 2); // centre the row
      const cellX = rowOx + c * (cellW + GRID_GAP);
      const cellY = GRID_BAR + GRID_PAD + r * (cellH + GRID_GAP);
      // Centre the tile within its cell → equal margins all around.
      const x = Math.round(cellX + (cellW - vw) / 2);
      const y = Math.round(cellY + (cellH - tileH) / 2);
      return {
        id,
        scale,
        card: { x, y, width: vw, height: tileH },
        view: { x, y: y + GRID_HEADER, width: vw, height: vh }
      };
    });
  }

  /**
   * Single place that decides every tab view's visibility, bounds and zoom:
   * single view (active tab full-size, others hidden) or grid (tiles), and
   * nothing shown while a renderer overlay is up. Hidden views keep the
   * full-size bounds so their pages keep the same layout as when shown.
   */
  _applyLayout() {
    const B = this.bounds;
    const A = this.gridArea; // grid tiles are placed within the (taller) on-screen area
    const tiles = this.gridOn ? this._computeGrid() : null;
    this._gridLayout = tiles;
    const byId = new Map((tiles || []).map((t) => [t.id, t]));
    for (const tab of this.tabs.values()) {
      const tile = byId.get(tab.id);
      try {
        if (tile) {
          this._loadPending(tab);
          this._setScale(tab, tile.scale);
          tab.view.setBounds({ x: A.x + tile.view.x, y: A.y + tile.view.y, width: tile.view.width, height: tile.view.height });
          tab.shown = !this.overlayOn;
          tab.view.setVisible(tab.shown);
        } else {
          this._setScale(tab, 1);
          tab.view.setBounds(B);
          // A renderer screen (admin console, modal, lock) may already be up —
          // e.g. the owner's console opens before restored tabs arrive.
          tab.shown = !tiles && tab.id === this.activeId && !this.overlayOn;
          tab.view.setVisible(tab.shown);
        }
      } catch (_e) { /* view torn down mid-layout */ }
    }
    this.send('grid:layout', this._gridPayload());
    this._refreshHud();
  }

  // ---- Auto-clicker -------------------------------------------------------

  getClickerSettings() { return store.getClickerSettings(); }
  saveClickerSettings(patch) { return store.saveClickerSettings(patch); }

  /** Serializable per-tab clicker state for the renderer (no ref pixels). */
  _clickerState(tab) {
    const c = tab && tab.clicker;
    const targets = (c && c.targets) || [];
    return {
      targets: targets.map((t) => ({ x: t.x, y: t.y, width: t.width, height: t.height, role: t.role })),
      spinCount: targets.filter((t) => t.role === 'spin').length,
      advanceCount: targets.filter((t) => t.role === 'advance').length,
      hasSpin: targets.some((t) => t.role === 'spin'),
      hasTarget: targets.length > 0,
      running: Boolean(c && c.running),
      paused: Boolean(c && c.paused),
      pauseReason: (c && c.paused && c.pauseReason) || null,
      done: c ? c.done : 0,
      max: c ? c.max : 0,
      sessionDone: this._sessionClicks || 0
    };
  }

  /**
   * Show a transparent overlay over the tab so the user can DRAG-select the
   * area to auto-click. The overlay fills the content view's exact bounds, so
   * the captured rect maps straight to coordinates we replay with
   * sendInputEvent — which works for canvas/video games and real DOM alike.
   */
  async startClickPick(id, role = 'spin') {
    const tab = this.tabs.get(id);
    if (!tab) return { ok: false, error: 'no such tab' };
    // Targets are recorded on the full-size page, so picking leaves the grid.
    if (this.gridOn) { this.gridOn = false; this._applyLayout(); }
    if (this.activeId !== id) this.activateTab(id);
    this._teardownPick();
    this._hideHud(); // don't let the HUD sit over the pick overlay

    const overlay = new WebContentsView({
      webPreferences: {
        preload: CLICKER_OVERLAY_PRELOAD,
        contextIsolation: true,
        sandbox: false,
        backgroundThrottling: false
      }
    });
    try { overlay.setBackgroundColor('#00000000'); } catch (_e) {}
    this.mainWindow.contentView.addChildView(overlay); // stacks on top of the tab
    overlay.setBounds(this.bounds);
    overlay.setVisible(true);
    this._pick = { id, overlay, role: role === 'advance' ? 'advance' : 'spin' };
    try {
      await overlay.webContents.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(CLICKER_OVERLAY_HTML));
      overlay.webContents.focus();
    } catch (_e) {
      this._teardownPick();
      return { ok: false, error: 'overlay failed' };
    }
    return { ok: true };
  }

  _teardownPick() {
    if (!this._pick) return;
    const { overlay } = this._pick;
    this._pick = null;
    try { this.mainWindow.contentView.removeChildView(overlay); } catch (_e) {}
    try { overlay.webContents.destroy(); } catch (_e) {}
    this._applyLayout();
  }

  /**
   * Add a drag-selected target and snapshot the button under it. role 'spin'
   * replaces the single primary (clicked every cycle); role 'advance' appends a
   * popup button (bonus / "start another roll" / continue) that is only clicked
   * when its recorded snapshot is actually on screen.
   */
  async addClickTarget(id, rect, role) {
    const tab = this.tabs.get(id);
    if (!tab) return null;
    const b = this.bounds;
    let x = Math.round(rect.x);
    let y = Math.round(rect.y);
    let w = Math.round(rect.width || 0);
    let h = Math.round(rect.height || 0);
    const MIN = 12; // a plain click (no drag) becomes a small area so clicks vary
    if (w < MIN) { x -= Math.floor((MIN - w) / 2); w = MIN; }
    if (h < MIN) { y -= Math.floor((MIN - h) / 2); h = MIN; }
    x = Math.min(Math.max(0, x), Math.max(0, b.width - 1));
    y = Math.min(Math.max(0, y), Math.max(0, b.height - 1));
    w = Math.min(w, Math.max(1, b.width - x));
    h = Math.min(h, Math.max(1, b.height - y));
    const target = { x, y, width: w, height: h, role: role === 'advance' ? 'advance' : 'spin', ref: null };
    target.ref = await this._captureRef(tab, target); // snapshot the button pixels
    if (target.role === 'spin') {
      tab.clicker.targets = tab.clicker.targets.filter((t) => t.role !== 'spin');
      tab.clicker.targets.unshift(target);
    } else {
      tab.clicker.targets.push(target);
    }
    this.send('tab:updated', this._summary(tab));
    return this._summary(tab);
  }

  clearClickTargets(id) {
    const tab = this.tabs.get(id);
    if (!tab) return null;
    this._haltClicker(tab);
    this._updatePowerBlocker();
    tab.clicker.targets = [];
    this.send('tab:updated', this._summary(tab));
    this._refreshHud();
    return this._summary(tab);
  }

  startClicker(id) {
    const tab = this.tabs.get(id);
    if (!tab || !tab.clicker.targets.length) return null;
    const { maxClicks } = store.getClickerSettings();
    tab.clicker.done = 0;
    tab.clicker.max = Math.max(0, maxClicks); // per-tab, 0 = unlimited
    if (!this._anyRunning()) this._sessionClicks = 0; // first clicker of a session
    return this._runClicker(id, true);
  }

  /** Resume after a popup pause: keep the running counts, re-baseline the frame. */
  resumeClicker(id) {
    const tab = this.tabs.get(id);
    if (!tab || !tab.clicker.targets.length) return null;
    return this._runClicker(id, true);
  }

  _anyRunning() {
    for (const t of this.tabs.values()) if (t.clicker && t.clicker.running) return true;
    return false;
  }

  async _runClicker(id, freshBaseline) {
    const tab = this.tabs.get(id);
    if (!tab || !tab.clicker.targets.length) return null;
    this._haltClicker(tab);
    tab.clicker.running = true;
    tab.clicker.paused = false;
    tab.clicker.pauseReason = null;
    tab.clicker.blind = 0;
    // Baseline is established lazily from the brightest idle frame (below).
    if (freshBaseline) tab.clicker.baseLuma = null;
    this._updatePowerBlocker(); // keep the display awake while clicking

    const randDelay = () => {
      const { intervalMinMs, intervalMaxMs } = store.getClickerSettings();
      const lo = Math.max(100, Math.min(intervalMinMs, intervalMaxMs));
      const hi = Math.max(lo, Math.max(intervalMinMs, intervalMaxMs));
      return lo + Math.floor(Math.random() * (hi - lo + 1));
    };
    const scheduleNext = (ms) => { tab.clicker.timer = setTimeout(cycle, ms); };

    const recordClick = () => {
      tab.clicker.done++;
      this._sessionClicks = (this._sessionClicks || 0) + 1;
      this.send('clicker:tick', {
        id, done: tab.clicker.done, max: tab.clicker.max,
        sessionDone: this._sessionClicks, running: true, paused: false
      });
      this._sendHud();
    };
    const reachedLimit = () => {
      const { sessionMaxClicks } = store.getClickerSettings();
      if (tab.clicker.max > 0 && tab.clicker.done >= tab.clicker.max) { this.stopClicker(id); return true; }
      if (sessionMaxClicks > 0 && (this._sessionClicks || 0) >= sessionMaxClicks) { this.stopAllClickers(); return true; }
      return false;
    };
    const firstAdvanceOnScreen = async (t) => {
      for (const adv of t.clicker.targets.filter((x) => x.role === 'advance')) {
        const sim = await this._matchRef(t, adv);
        if (!t.clicker.running) return null;
        if (sim != null && sim >= ADVANCE_THRESH) return adv;
      }
      return null;
    };

    /**
     * After a spin is clicked, wait until the game returns to its idle spinner
     * (the spin button matches its recorded snapshot again), auto-advancing any
     * recorded popup along the way and hard-stopping on an unknown dimming popup.
     * Returns 'ready' | 'paused' | 'stopped'.
     */
    const emaBaseline = (prev, v) => (prev == null ? v : (1 - BASELINE_EMA) * prev + BASELINE_EMA * v);

    const waitForResolve = async () => {
      const spin = tab.clicker.targets.find((x) => x.role === 'spin');
      const start = Date.now();
      let leftIdle = false; // has the spin visibly started (button left its idle look)?
      while (Date.now() - start < SPIN_RESOLVE_MS) {
        await this._sleep(CLICK_POLL_MS);
        const t = this.tabs.get(id);
        if (!t || !t.clicker.running) return 'stopped';

        // 1) A recorded popup (bonus / start-another / continue) on screen → advance it.
        const adv = await firstAdvanceOnScreen(t);
        if (!t.clicker.running) return 'stopped';
        if (adv) {
          await this._clickTarget(t, adv);
          if (!t.clicker.running) return 'stopped';
          recordClick();
          if (reachedLimit()) return 'stopped';
          leftIdle = true; // a popup means we're not resting at the spinner
          continue;
        }

        const luma = await this._sampleLuma(t);
        if (!t.clicker.running) return 'stopped';

        // 2) Spin button state: is it back at its recorded idle look?
        let spinSim = null;
        if (spin && spin.ref) {
          spinSim = await this._matchRef(t, spin);
          if (!t.clicker.running) return 'stopped';
        }
        const atIdle = spinSim != null && spinSim >= MATCH_THRESH;
        if (atIdle) {
          // Clean idle frame: the spin has resolved. Refresh the dim baseline from
          // it (never from a spin/win flash) and, if the spin actually started,
          // we're ready for the next one.
          if (luma != null) t.clicker.baseLuma = emaBaseline(t.clicker.baseLuma, luma);
          if (leftIdle) return 'ready';
        }

        // 3) Dim while the spinner is NOT back → could be a stop-modal, could be a
        //    win/bonus animation. Confirm it persists before pausing; a transient
        //    dim just means keep waiting for the spin to finish.
        if (!atIdle && luma != null && t.clicker.baseLuma != null &&
            luma < t.clicker.baseLuma * POPUP_DIM_RATIO) {
          if (await this._confirmStopModal(t)) { this._pauseClicker(id, 'popup'); return 'paused'; }
          if (!t.clicker.running) return 'stopped';
          leftIdle = true; // the animation that dimmed counts as the spin having started
          continue;
        }

        // 4) Track that the spin visibly started; proceed if it never did.
        if (spin && spin.ref) {
          if (!leftIdle && spinSim != null && spinSim < MATCH_THRESH) leftIdle = true;
          if (!leftIdle && Date.now() - start >= SPIN_START_MS) return 'ready';
        } else if (Date.now() - start >= NOREF_RESOLVE_MS) {
          return 'ready';
        }
      }
      return 'ready'; // timed out waiting — proceed rather than hang
    };

    const cycle = async () => {
      const t = this.tabs.get(id);
      if (!t || !t.clicker.running) return;
      try {
        // Every tab — watched, hidden behind another tab, or a grid tile — must
        // be verifiably at a clean idle spinner before we spin: establish the
        // brightness baseline, advance a known popup if one is sitting there,
        // and hard-stop on an unknown dim popup (deposit / insufficient funds).
        const luma = await this._sampleLuma(t);
        if (!t.clicker.running) return;
        if (luma == null) {
          // Couldn't read the screen, so we can't rule out a popup: no blind click.
          t.clicker.blind = (t.clicker.blind || 0) + 1;
          if (t.clicker.blind >= BLIND_LIMIT) { this._pauseClicker(id, 'blind'); return; }
          scheduleNext(BLIND_RETRY_MS);
          return;
        }
        t.clicker.blind = 0;

        const spin = t.clicker.targets.find((x) => x.role === 'spin');
        // Is the spin button at its recorded idle look right now? (a clean frame)
        let spinSim = null;
        if (spin && spin.ref) {
          spinSim = await this._matchRef(t, spin);
          if (!t.clicker.running) return;
        }
        const atIdle = spinSim == null || spinSim >= MATCH_THRESH; // no snapshot → assume idle
        // Refresh the dim baseline only from clean idle frames, so a bright win
        // flash can never inflate it (which used to make every later frame read as
        // "dim" and pause after a single spin).
        if (atIdle) t.clicker.baseLuma = emaBaseline(t.clicker.baseLuma, luma);

        // A known Continue-style popup sitting on screen → advance it.
        const adv = await firstAdvanceOnScreen(t);
        if (!t.clicker.running) return;
        if (adv) {
          await this._clickTarget(t, adv);
          if (!t.clicker.running) return;
          recordClick();
          if (reachedLimit()) return;
          scheduleNext(CLICK_POLL_MS); // re-check promptly after advancing
          return;
        }

        // Dim and the spinner isn't showing → maybe a stop-modal (deposit /
        // insufficient funds). Confirm it persists before pausing; a lingering
        // animation just needs another moment.
        if (!atIdle && t.clicker.baseLuma != null && luma < t.clicker.baseLuma * POPUP_DIM_RATIO) {
          if (await this._confirmStopModal(t)) { this._pauseClicker(id, 'popup'); return; }
          if (!t.clicker.running) return;
          scheduleNext(CLICK_POLL_MS); // transient → look again shortly
          return;
        }
        // Not idle yet but not dim (mid-animation / reels settling): give it a beat
        // rather than clicking spin into an unsettled screen.
        if (!atIdle) { scheduleNext(CLICK_POLL_MS); return; }

        // Clean idle spinner → click spin, then wait for the game to fully resolve.
        if (spin) {
          await this._clickTarget(t, spin);
          if (!t.clicker.running) return;
          recordClick();
          if (reachedLimit()) return;
          const res = await waitForResolve();
          if (res !== 'ready') return; // paused or stopped — do not schedule another spin
        }
      } catch (err) {
        console.error('[clicker] cycle error (tab ' + id + '):', err && err.message);
      }
      // Human-like pause AFTER the spin has resolved, then go again.
      scheduleNext(randDelay());
    };

    scheduleNext(randDelay()); // first spin after an initial pause, letting the game settle
    this.send('tab:updated', this._summary(tab));
    this._refreshHud();
    return this._summary(tab);
  }

  stopClicker(id) {
    const tab = this.tabs.get(id);
    if (!tab) return null;
    const was = tab.clicker.running || tab.clicker.paused;
    this._haltClicker(tab);
    tab.clicker.paused = false;
    this._updatePowerBlocker();
    if (was) this.send('clicker:tick', { id, done: tab.clicker.done, max: tab.clicker.max, sessionDone: this._sessionClicks || 0, running: false, paused: false });
    this.send('tab:updated', this._summary(tab));
    this._refreshHud();
    return this._summary(tab);
  }

  /** Stop every tab's clicker (used when the session click total is reached). */
  stopAllClickers() {
    for (const id of Array.from(this.tabs.keys())) {
      const t = this.tabs.get(id);
      if (t && (t.clicker.running || t.clicker.paused)) this.stopClicker(id);
    }
    return this.listSummaries();
  }

  /**
   * Start the clicker on every tab that has a spin button set and isn't
   * already clicking (paused tabs stay paused — their popup needs a look).
   */
  startAllClickers() {
    let started = 0;
    for (const id of [...this.order]) {
      const t = this.tabs.get(id);
      const c = t && t.clicker;
      if (!c || c.running || c.paused || !c.targets.some((x) => x.role === 'spin')) continue;
      this.startClicker(id);
      started++;
    }
    return { started };
  }

  /**
   * reason: 'popup' (screen dimmed by a popup we don't recognise — possibly a
   * deposit / insufficient-funds prompt) or 'blind' (the screen couldn't be read).
   */
  _pauseClicker(id, reason = 'popup') {
    const tab = this.tabs.get(id);
    if (!tab) return;
    if (tab.clicker.timer) { clearTimeout(tab.clicker.timer); tab.clicker.timer = null; }
    tab.clicker.running = false;
    tab.clicker.paused = true;
    tab.clicker.pauseReason = reason;
    this._updatePowerBlocker();
    console.log(`[clicker] paused (${reason}) on tab`, id);
    this.send('clicker:tick', { id, done: tab.clicker.done, max: tab.clicker.max, sessionDone: this._sessionClicks || 0, running: false, paused: true, pauseReason: reason });
    this.send('tab:updated', this._summary(tab));
    this._refreshHud();
  }

  /** Clear the timer + running flag without emitting events (internal). */
  _haltClicker(tab) {
    if (tab && tab.clicker && tab.clicker.timer) {
      clearTimeout(tab.clicker.timer);
      tab.clicker.timer = null;
    }
    if (tab && tab.clicker) tab.clicker.running = false;
  }

  _sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

  /** Hold the display awake while any tab is clicking; release when none are. */
  _updatePowerBlocker() {
    const any = this._anyRunning();
    if (any && this._powerBlockerId == null) {
      try { this._powerBlockerId = powerSaveBlocker.start('prevent-display-sleep'); } catch (_e) {}
    } else if (!any && this._powerBlockerId != null) {
      try { powerSaveBlocker.stop(this._powerBlockerId); } catch (_e) {}
      this._powerBlockerId = null;
    }
  }

  /** Click a random point inside a target's area via CDP (reaches OOPIFs). */
  async _clickTarget(tab, target) {
    const wc = tab.view && tab.view.webContents;
    if (!wc || wc.isDestroyed() || !target) return;
    const x = target.x + Math.floor(Math.random() * Math.max(1, target.width));
    const y = target.y + Math.floor(Math.random() * Math.max(1, target.height));
    const dbg = wc.debugger;
    try {
      if (!dbg.isAttached()) dbg.attach('1.3');
      await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, pointerType: 'mouse' });
      await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1, pointerType: 'mouse' });
      await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1, pointerType: 'mouse' });
    } catch (err) {
      try {
        // sendInputEvent takes view (DIP) coordinates, CDP takes CSS px: scale.
        const s = tab.scale || 1;
        const vx = Math.round(x * s);
        const vy = Math.round(y * s);
        wc.sendInputEvent({ type: 'mouseMove', x: vx, y: vy });
        wc.sendInputEvent({ type: 'mouseDown', x: vx, y: vy, button: 'left', clickCount: 1 });
        wc.sendInputEvent({ type: 'mouseUp', x: vx, y: vy, button: 'left', clickCount: 1 });
      } catch (_e2) { /* give up this cycle */ }
    }
  }

  /**
   * Targets are in page CSS px (recorded full-size). CDP clicks use CSS px
   * directly, but capturePage takes view (DIP) coordinates — scale them for a
   * zoomed grid tile.
   */
  _viewRect(tab, r) {
    const s = tab.scale || 1;
    if (s === 1) return { x: r.x, y: r.y, width: r.width, height: r.height };
    return {
      x: Math.floor(r.x * s),
      y: Math.floor(r.y * s),
      width: Math.max(1, Math.round(r.width * s)),
      height: Math.max(1, Math.round(r.height * s))
    };
  }

  // ---- image sampling (popup detection + button matching) -----------------

  /**
   * Interleaved RGB (0–255) pixels of an image resized to w×h.
   * We compare in COLOUR, not grayscale: a green "Continue" and a blue "Add
   * funds / Deposit" button can share the same size, shape and position, so in
   * grayscale they match — and the clicker would hit Deposit. Colour tells them
   * apart (large diff on the B/G channels) and is the core deposit safeguard.
   */
  _rgbOf(img, w, h) {
    const small = img.resize({ width: w, height: h, quality: 'good' });
    const buf = small.getBitmap(); // BGRA
    const out = new Array(w * h * 3);
    let j = 0;
    for (let i = 0; i + 3 < buf.length && j + 2 < out.length; i += 4) {
      out[j++] = buf[i + 2]; // R
      out[j++] = buf[i + 1]; // G
      out[j++] = buf[i];     // B
    }
    return out;
  }

  /** Snapshot a target's button as a small colour template for matching. */
  async _captureRef(tab, rect) {
    const wc = tab.view && tab.view.webContents;
    if (!wc || wc.isDestroyed()) return null;
    try {
      const img = await wc.capturePage(this._viewRect(tab, rect));
      if (img.isEmpty()) return null;
      const size = img.getSize();
      const scale = Math.min(1, 32 / Math.max(size.width, size.height));
      const w = Math.max(4, Math.round(size.width * scale));
      const h = Math.max(4, Math.round(size.height * scale));
      return { w, h, rgb: this._rgbOf(img, w, h) };
    } catch (_e) { return null; }
  }

  /** Similarity (0..1) of a target's current pixels vs its recorded snapshot. */
  async _matchRef(tab, target) {
    const wc = tab.view && tab.view.webContents;
    if (!wc || wc.isDestroyed() || !target.ref || !target.ref.rgb) return null;
    try {
      const img = await wc.capturePage(this._viewRect(tab, target));
      if (img.isEmpty()) return null;
      const g = this._rgbOf(img, target.ref.w, target.ref.h);
      const ref = target.ref.rgb;
      if (g.length !== ref.length || !ref.length) return null;
      let sum = 0;
      for (let i = 0; i < ref.length; i++) sum += Math.abs(g[i] - ref[i]);
      return 1 - (sum / ref.length) / 255;
    } catch (_e) { return null; }
  }

  /**
   * A dim frame on its own is not a stop-modal: a slot spin, win-line cycling or a
   * bonus transition darkens the screen too, briefly. A real stop-modal (deposit /
   * insufficient funds / session expired) keeps the screen dim and the spin button
   * hidden until it is dismissed. Watch for up to POPUP_CONFIRM_MS and only confirm
   * if the screen never brightens back and the spinner never returns. A recorded
   * Continue-style popup is handled by the caller, not here, so it is not a modal.
   * Returns true only when we are sure the game is stuck behind a modal.
   */
  async _confirmStopModal(tab) {
    const spin = tab.clicker && tab.clicker.targets.find((x) => x.role === 'spin');
    const deadline = Date.now() + POPUP_CONFIRM_MS;
    while (Date.now() < deadline) {
      await this._sleep(CLICK_POLL_MS);
      if (!tab.clicker || !tab.clicker.running) return false;
      // A known Continue / bonus button is up → not a stop-modal; let the caller advance it.
      for (const adv of tab.clicker.targets.filter((x) => x.role === 'advance')) {
        const s = await this._matchRef(tab, adv);
        if (!tab.clicker.running) return false;
        if (s != null && s >= ADVANCE_THRESH) return false;
      }
      const luma = await this._sampleLuma(tab);
      if (!tab.clicker.running) return false;
      if (luma == null) continue; // can't see — never confirm a pause from a blind frame
      if (tab.clicker.baseLuma == null || luma >= tab.clicker.baseLuma * POPUP_DIM_RATIO) return false; // brightened → transient
      if (spin && spin.ref) {
        const s = await this._matchRef(tab, spin);
        if (!tab.clicker.running) return false;
        if (s != null && s >= MATCH_THRESH) return false; // spinner returned → spin resolved
      }
    }
    return true; // stayed dim and the spinner stayed gone the whole time → real modal
  }

  /**
   * Average luminance (0–255) around the SPIN target, or null if unavailable.
   * Sampling the target area (not the whole frame) means a bright centred modal
   * card can't offset the dark backdrop that dims the button.
   */
  async _sampleLuma(tab) {
    const wc = tab.view && tab.view.webContents;
    const r = (tab.clicker && tab.clicker.targets.find((t) => t.role === 'spin')) ||
              (tab.clicker && tab.clicker.targets[0]);
    if (!wc || wc.isDestroyed() || !r) return null;
    try {
      const M = 36; // margin around the target so we sample the button + surround
      const b = this.bounds; // page CSS size == the content area (grid tiles keep it)
      const x = Math.max(0, r.x - M);
      const y = Math.max(0, r.y - M);
      const width = Math.max(1, Math.min(r.width + 2 * M, b.width - x));
      const height = Math.max(1, Math.min(r.height + 2 * M, b.height - y));
      const img = await wc.capturePage(this._viewRect(tab, { x, y, width, height }));
      if (img.isEmpty()) return null;
      const small = img.resize({ width: Math.min(40, width), quality: 'good' });
      const buf = small.getBitmap(); // BGRA
      if (!buf || !buf.length) return null;
      let sum = 0;
      let n = 0;
      for (let i = 0; i + 3 < buf.length; i += 4) {
        sum += 0.299 * buf[i + 2] + 0.587 * buf[i + 1] + 0.114 * buf[i];
        n++;
      }
      return n ? sum / n : null;
    } catch (_e) {
      return null; // capture refused (view torn down / timing) — caller won't click blind
    }
  }

  // ---- Auto-clicker HUD (floating status panel over the active tab) --------

  _ensureHud() {
    if (this._hud) return this._hud;
    const hud = new WebContentsView({
      webPreferences: {
        preload: CLICKER_HUD_PRELOAD,
        contextIsolation: true,
        sandbox: false,
        backgroundThrottling: false
      }
    });
    try { hud.setBackgroundColor('#00000000'); } catch (_e) {}
    hud.webContents.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(CLICKER_HUD_HTML)).catch(() => {});
    this._hud = hud;
    this._hudAttached = false;
    return hud;
  }

  /** Reflect the active tab's clicker state in the floating HUD. */
  _refreshHud() {
    const tab = this.tabs.get(this.activeId);
    const c = tab && tab.clicker;
    // Grid tiles carry their own status headers; renderer overlays sit on top.
    if (this._pick || this.gridOn || this.overlayOn || !c || (!c.running && !c.paused)) { this._hideHud(); return; }
    const hud = this._ensureHud();
    this._hudTabId = tab.id;
    if (!this._hudAttached) {
      try { this.mainWindow.contentView.addChildView(hud); } catch (_e) {}
      this._hudAttached = true;
    } else {
      // Keep it on top of any tab views added since.
      try { this.mainWindow.contentView.removeChildView(hud); this.mainWindow.contentView.addChildView(hud); } catch (_e) {}
    }
    const w = 212;
    const h = 92;
    const m = 14;
    const b = this.bounds;
    hud.setBounds({ x: b.x + b.width - w - m, y: b.y + m, width: w, height: h });
    hud.setVisible(true);
    this._sendHud();
  }

  _sendHud() {
    if (!this._hud || !this._hudAttached) return;
    const tab = this.tabs.get(this._hudTabId);
    const c = tab && tab.clicker;
    if (!c) return;
    try {
      this._hud.webContents.send('hud:update', {
        running: Boolean(c.running),
        paused: Boolean(c.paused),
        pauseReason: c.paused ? (c.pauseReason || 'popup') : null,
        done: c.done,
        max: c.max,
        sessionDone: this._sessionClicks || 0,
        label: (tab.location && tab.location.label) || 'Tab'
      });
    } catch (_e) {}
  }

  _hideHud() {
    if (this._hud && this._hudAttached) {
      try { this.mainWindow.contentView.removeChildView(this._hud); } catch (_e) {}
      this._hudAttached = false;
    }
  }

  hudStop() { if (this._hudTabId != null) this.stopClicker(this._hudTabId); }
  hudResume() { if (this._hudTabId != null) this.resumeClicker(this._hudTabId); }

  // ---- Exit IP verification ----------------------------------------------

  /** Fetch the exit IP in the background if we don't already have it. */
  async _autoFetchExitIp(tab) {
    if (!tab || tab.exitIp || tab._fetchingIp) return;
    // Don't probe our own internal error page.
    if ((tab.url || '').startsWith('data:')) return;
    tab._fetchingIp = true;
    try { await this.getExitIp(tab.id); }
    catch (_e) { /* proxy down / offline — Check IP will retry */ }
    finally { tab._fetchingIp = false; }
  }

  async getExitIp(id) {
    const tab = this.tabs.get(id);
    if (!tab) throw new Error('no such tab');
    const info = await fetchJsonViaSession(IP_CHECK_URL, tab.session);
    // ipinfo returns "lat,lng" in `loc`.
    let lat = null;
    let lng = null;
    if (typeof info.loc === 'string' && info.loc.includes(',')) {
      const [la, lo] = info.loc.split(',').map(Number);
      if (!Number.isNaN(la) && !Number.isNaN(lo)) { lat = la; lng = lo; }
    }
    tab.exitIp = {
      ip: info.ip || null,
      city: info.city || null,
      region: info.region || null,
      country: info.country || null,
      timezone: info.timezone || null,
      org: info.org || null,
      lat,
      lng
    };
    // Auto mode: pin the browser geolocation to the real exit IP so the two agree,
    // and relabel the tab with the resolved city/country.
    if (tab.location.auto && lat != null) {
      // IP geo is city-level (a shared centroid); add a stable per-tab offset so
      // each tab sits at a different point around the city, like real GPS.
      // ~±0.045° ≈ a few km spread within the metro area.
      if (!tab._geoJitter) {
        tab._geoJitter = { dLat: (Math.random() - 0.5) * 0.09, dLng: (Math.random() - 0.5) * 0.09 };
      }
      tab.location.lat = +(lat + tab._geoJitter.dLat).toFixed(5);
      tab.location.lng = +(lng + tab._geoJitter.dLng).toFixed(5);
      if (info.timezone) tab.location.tz = info.timezone;
      const place = info.city ? `${info.city}, ${info.country || ''}`.replace(/, $/, '') : (info.country || 'Auto');
      tab.location.label = place;
      await this._applyGeolocation(tab);
    }
    this.send('tab:updated', this._summary(tab));
    return tab.exitIp;
  }

  // ---- Serialization ------------------------------------------------------

  _summary(tab) {
    if (!tab) return null;
    const wc = tab.view.webContents;
    return {
      id: tab.id,
      title: tab.title || tab.location.label,
      url: tab.url,
      loading: tab.loading,
      canGoBack: safe(() => wc.navigationHistory.canGoBack(), false),
      canGoForward: safe(() => wc.navigationHistory.canGoForward(), false),
      location: {
        label: tab.location.label,
        direct: Boolean(tab.location.direct),
        auto: Boolean(tab.location.auto),
        country: tab.location.decodo ? tab.location.decodo.country || null : null,
        lat: tab.location.lat ?? null,
        lng: tab.location.lng ?? null,
        tz: tab.location.tz || null
      },
      sessionId: tab.sessionId,
      proxyError: tab.proxyError,
      exitIp: tab.exitIp,
      fingerprint: tab.fingerprint ? { label: tab.fingerprint.label } : null,
      clicker: this._clickerState(tab),
      active: tab.id === this.activeId
    };
  }

  listSummaries() {
    return this.order.map((id) => this._summary(this.tabs.get(id))).filter(Boolean);
  }

  getSummary(id) {
    return this._summary(this.tabs.get(id));
  }

  /** Open a new tab with the same location identity as an existing one. */
  async duplicate(id) {
    const t = this.tabs.get(id);
    if (!t) return;
    await this.createTab({ locInput: t.locInput, url: t.url });
  }

  async closeOthers(id) {
    for (const other of [...this.order]) {
      if (other !== id) await this.closeTab(other);
    }
  }

  async closeEveryTab() {
    for (const id of [...this.order]) await this.closeTab(id);
  }

  /** Clear one tab's cookies / storage / cache, then reload it. */
  async clearTabData(id) {
    const tab = this.tabs.get(id);
    if (!tab) return;
    try {
      await tab.session.clearStorageData();
      await tab.session.clearCache();
    } catch (err) {
      console.error('[tab] clear data failed:', err.message);
    }
    tab.view.webContents.reload();
  }

  /** Clear caches for open tabs (keeps cookies/logins) and prune dead partitions. */
  async clearCaches() {
    for (const id of [...this.order]) {
      const tab = this.tabs.get(id);
      if (tab) { try { await tab.session.clearCache(); } catch (_e) {} }
    }
    return store.pruneTabPartitions(this.order.slice());
  }

  /** Wipe every tab's stored data and forget all persisted identities. */
  async wipeAllData() {
    for (const id of [...this.order]) {
      const tab = this.tabs.get(id);
      if (!tab) continue;
      try {
        await tab.session.clearStorageData();
        await tab.session.clearCache();
      } catch (_e) {}
    }
    await this.closeEveryTab();
    store.saveTabs([]);
  }

  _persist() {
    const tabs = this.order.map((id) => {
      const t = this.tabs.get(id);
      return {
        id: t.id,
        locInput: t.locInput,
        sessionId: t.sessionId,
        fpSeed: t.fpSeed,
        url: t.url
      };
    });
    store.saveTabs(tabs);
  }

  async restoreTabs() {
    const saved = store.getTabs();
    if (!saved.length) return false;
    for (let i = 0; i < saved.length; i++) {
      const s = saved[i];
      await this.createTab({
        id: s.id,
        locInput: s.locInput,
        sessionId: s.sessionId,
        fpSeed: s.fpSeed,
        url: s.url,
        deferLoad: i !== 0,      // only the first tab loads eagerly
        activate: i === 0
      });
    }
    return true;
  }

  async closeAll() {
    for (const id of [...this.order]) {
      const tab = this.tabs.get(id);
      if (tab) await proxyManager.closeProxy(tab.localProxyUrl);
    }
  }
}

// ---- helpers --------------------------------------------------------------

function safe(fn, fallback) {
  try { return fn(); } catch (_e) { return fallback; }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

function errorPageHtml(code, desc, url) {
  const safeUrl = escapeHtml(url || '');
  const safeDesc = escapeHtml(desc || 'The page could not be loaded.');
  const hint = /PROXY|TUNNEL|TIMED_OUT|CONNECTION/i.test(desc || '')
    ? 'The connection was refused upstream — most often because the data plan is used up, or the access credentials/session are invalid. Check with your admin, or right-click this tab → “Switch to Direct” to load it on your real connection.'
    : 'Check the address and your connection, then try again.';
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<style>
  :root{color-scheme:light dark}
  body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;
    font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;background:#f3f5f7;color:#1e2733}
  @media (prefers-color-scheme:dark){body{background:#0f1520;color:#e7ecf1}}
  .card{max-width:440px;padding:32px;text-align:center}
  .icon{font-size:44px;margin-bottom:8px}
  h1{font-size:19px;margin:6px 0}
  p{color:#667080;font-size:13px;line-height:1.55}
  code{font-size:12px;word-break:break-all}
  a.retry{display:inline-block;margin-top:16px;padding:9px 18px;border-radius:10px;
    background:#0d9488;color:#fff;text-decoration:none;font-weight:600;font-size:13px}
</style></head><body><div class="card">
  <div class="icon">🌐</div>
  <h1>This page didn’t load</h1>
  <p>${safeDesc} <span style="opacity:.7">(code ${code})</span></p>
  <p><code>${safeUrl}</code></p>
  <p>${hint}</p>
  <a class="retry" href="${safeUrl}">Try again</a>
</div></body></html>`;
}

function normalizeUrl(input) {
  const raw = (input || '').trim();
  if (!raw) return 'about:blank';
  if (/^[a-z]+:\/\//i.test(raw) || raw.startsWith('about:')) return raw;
  // Looks like a domain? go straight there; otherwise search.
  if (/^[^\s]+\.[^\s]{2,}(\/.*)?$/.test(raw)) return `https://${raw}`;
  return `https://www.google.com/search?q=${encodeURIComponent(raw)}`;
}

function fetchJsonViaSession(url, ses) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, arg) => { if (!settled) { settled = true; fn(arg); } };

    const request = net.request({ url, session: ses });
    let body = '';
    const timer = setTimeout(() => {
      try { request.abort(); } catch (_e) {}
      finish(reject, new Error('IP check timed out (is the proxy reachable?)'));
    }, 15000);

    request.on('response', (response) => {
      response.on('data', (chunk) => { body += chunk.toString(); });
      response.on('end', () => {
        clearTimeout(timer);
        try { finish(resolve, JSON.parse(body)); }
        catch (_e) { finish(reject, new Error('Unexpected response from IP service')); }
      });
    });
    request.on('error', (err) => { clearTimeout(timer); finish(reject, err); });
    request.setHeader('accept', 'application/json');
    request.end();
  });
}

module.exports = new TabManager();
