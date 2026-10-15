'use strict';

const crypto = require('crypto');

/**
 * Coherent per-tab fingerprint generator.
 *
 * From a stable seed we deterministically pick an internally-consistent device
 * profile (GPU / screen / cores / memory / UA-client-hints), and build a JS
 * patch that is injected into the page (main world, before page scripts) to make
 * the fingerprinting surfaces report those values. Same seed -> same device, so
 * a tab keeps its fingerprint across restarts; a new seed -> a new device.
 *
 * This is JS/CDP-level spoofing: strong and coherent, but not engine-native — it
 * beats most detectors, not the most aggressive anti-fraud. See README caveats.
 */

// ---- deterministic PRNG ---------------------------------------------------

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seedToInt(seed) {
  return crypto.createHash('sha256').update(String(seed)).digest().readUInt32LE(0);
}

function pick(rng, arr) {
  return arr[Math.floor(rng() * arr.length) % arr.length];
}

// ---- device templates, per host OS ----------------------------------------
// A fingerprint is only believable if it matches surfaces we DON'T control:
// installed fonts, the real WebGL render, and the audio stack all reflect the
// host OS. So a Mac must present as macOS and a Windows box as Windows — claiming
// Windows while running on a Mac is a guaranteed spoof tell to good detectors.

// deviceMemory is quantized and CAPPED AT 8 by Chrome for privacy — any value
// above 8 never occurs on a real browser, so keep every option ≤ 8.

const WINDOWS = {
  key: 'win',
  labelOS: 'Win',
  uaOS: 'Windows NT 10.0; Win64; x64',
  navPlatform: 'Win32',
  chPlatform: 'Windows',
  platformVersions: ['10.0.0', '13.0.0', '15.0.0'], // Win10 / Win11 client-hints
  architecture: 'x86',
  chromeOnly: false, // real Windows Chrome advertises the Google Chrome brand
  reservedBottom: 48, // taskbar
  reservedTop: 0,
  cores: [4, 6, 8, 8, 12, 16],
  memory: [8, 8, 8, 4],
  gpus: [
    { vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)' },
    { vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1660 Ti Direct3D11 vs_5_0 ps_5_0, D3D11)' },
    { vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4070 Direct3D11 vs_5_0 ps_5_0, D3D11)' },
    { vendor: 'Google Inc. (Intel)', renderer: 'ANGLE (Intel, Intel(R) UHD Graphics 630 Direct3D11 vs_5_0 ps_5_0, D3D11)' },
    { vendor: 'Google Inc. (Intel)', renderer: 'ANGLE (Intel, Intel(R) Iris(R) Xe Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)' },
    { vendor: 'Google Inc. (AMD)', renderer: 'ANGLE (AMD, AMD Radeon RX 6600 Direct3D11 vs_5_0 ps_5_0, D3D11)' },
    { vendor: 'Google Inc. (AMD)', renderer: 'ANGLE (AMD, AMD Radeon(TM) Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)' }
  ],
  screens: [
    { w: 1920, h: 1080, dpr: 1 },
    { w: 1366, h: 768, dpr: 1 },
    { w: 1536, h: 864, dpr: 1.25 },
    { w: 2560, h: 1440, dpr: 1 },
    { w: 1440, h: 900, dpr: 1 },
    { w: 1600, h: 900, dpr: 1 }
  ]
};

const MAC = {
  key: 'mac',
  labelOS: 'Mac',
  // Chrome on macOS freezes the UA OS token at 10_15_7 regardless of real version.
  uaOS: 'Macintosh; Intel Mac OS X 10_15_7',
  navPlatform: 'MacIntel', // Chrome reports MacIntel even on Apple Silicon
  chPlatform: 'macOS',
  platformVersions: ['13.6.0', '14.5.0', '14.6.0', '15.0.0'],
  architecture: 'arm', // Apple Silicon GPUs below → arm
  reservedBottom: 0,
  reservedTop: 25, // menu bar
  cores: [8, 8, 10, 12],
  memory: [8],
  gpus: [
    { vendor: 'Google Inc. (Apple)', renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M1, Unspecified Version)' },
    { vendor: 'Google Inc. (Apple)', renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M1 Pro, Unspecified Version)' },
    { vendor: 'Google Inc. (Apple)', renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)' },
    { vendor: 'Google Inc. (Apple)', renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M3, Unspecified Version)' }
  ],
  // macOS logical (CSS) resolutions; Retina → dpr 2.
  screens: [
    { w: 1512, h: 982, dpr: 2 },  // 14" MacBook Pro (default scaling)
    { w: 1470, h: 956, dpr: 2 },  // 13.6" MacBook Air
    { w: 1728, h: 1117, dpr: 2 }, // 16" MacBook Pro
    { w: 1440, h: 900, dpr: 2 },  // scaled / external
    { w: 1280, h: 800, dpr: 2 }   // 13" default
  ]
};

// Match the host: a Mac presents as macOS; everything else presents as Windows
// (the app only ships Windows + macOS installers).
function templateForHost() {
  return process.platform === 'darwin' ? MAC : WINDOWS;
}

function chromeVersion() {
  return process.versions.chrome || '124.0.0.0';
}

function computeGrease(majorStr) {
  const m = parseInt(majorStr, 10) || 130;
  const chars = [' ', '(', ':', '-', '.', '/', ')', ';', '=', '?', '_'];
  const brand = 'Not' + chars[m % chars.length] + 'A' + chars[(m + 1) % chars.length] + 'Brand';
  const versions = ['8', '99', '24'];
  const version = versions[Math.floor(m / 4) % versions.length];
  return { brand, version };
}

function generateFingerprint(seed, opts = {}) {
  const rng = mulberry32(seedToInt(seed));
  const tpl = templateForHost();
  const gpu = pick(rng, tpl.gpus);
  const scr = pick(rng, tpl.screens);
  const cores = pick(rng, tpl.cores);
  const memory = pick(rng, tpl.memory);
  const platformVersion = pick(rng, tpl.platformVersions);
  const chromeFull = chromeVersion();
  const major = chromeFull.split('.')[0];

  const lang = opts.lang || 'en-US';
  const base = lang.split('-')[0];
  const languages = lang === 'en-US' ? ['en-US', 'en'] : [lang, base, 'en-US', 'en'];

  const ua = `Mozilla/5.0 (${tpl.uaOS}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeFull} Safari/537.36`;

  const grease = computeGrease(major);
  const brands = [
    { brand: 'Chromium', version: major },
    { brand: 'Google Chrome', version: major },
    { brand: grease.brand, version: grease.version }
  ];
  const fullVersionList = [
    { brand: 'Chromium', version: chromeFull },
    { brand: 'Google Chrome', version: chromeFull },
    { brand: grease.brand, version: grease.version + '.0.0.0' }
  ];

  return {
    seed,
    ua,
    lang,
    languages,
    platform: tpl.navPlatform,
    hardwareConcurrency: cores,
    deviceMemory: memory,
    gpuVendorUnmasked: gpu.vendor,
    gpuRendererUnmasked: gpu.renderer,
    screen: {
      width: scr.w, height: scr.h,
      availWidth: scr.w, availHeight: scr.h - tpl.reservedTop - tpl.reservedBottom,
      colorDepth: 24, pixelDepth: 24, dpr: scr.dpr
    },
    canvasNoise: Math.floor(rng() * 1e6) + 1,
    audioNoise: (rng() - 0.5) * 1e-4,
    tz: opts.tz || null,
    geoLat: opts.lat != null ? +opts.lat : null,
    geoLng: opts.lng != null ? +opts.lng : null,
    uaMetadata: {
      brands, fullVersionList,
      platform: tpl.chPlatform, platformVersion,
      architecture: tpl.architecture, bitness: '64', model: '', mobile: false, wow64: false,
      fullVersion: chromeFull
    },
    label: shortLabel(tpl, gpu, scr, cores)
  };
}

function shortLabel(tpl, gpu, scr, cores) {
  const m = gpu.renderer.match(/(NVIDIA GeForce [^,]+|Intel\(R\)[^,]+|AMD Radeon[^,]+|Apple M[0-9][^,]*)/);
  const gpuName = (m ? m[1] : gpu.vendor).replace(/Direct3D.*/, '').replace(/, Unspecified Version.*/, '').trim();
  return `${tpl.labelOS} · Chrome · ${gpuName} · ${scr.w}×${scr.h} · ${cores}-core`;
}

function newSeed() {
  return crypto.randomBytes(8).toString('hex');
}

// ---- the page-side patch (runs in the main world at document-start) --------

function buildPatchScript(fp) {
  const C = JSON.stringify({
    hc: fp.hardwareConcurrency,
    dm: fp.deviceMemory,
    platform: fp.platform,
    languages: fp.languages,
    vendorU: fp.gpuVendorUnmasked,
    rendererU: fp.gpuRendererUnmasked,
    screen: fp.screen,
    canvasNoise: fp.canvasNoise,
    audioNoise: fp.audioNoise,
    tz: fp.tz || null,
    geoLat: fp.geoLat != null ? fp.geoLat : null,
    geoLng: fp.geoLng != null ? fp.geoLng : null,
    ua: fp.ua,
    brands: fp.uaMetadata.brands,
    fullVersionList: fp.uaMetadata.fullVersionList,
    chPlatform: fp.uaMetadata.platform,
    chPlatformVersion: fp.uaMetadata.platformVersion,
    chArchitecture: fp.uaMetadata.architecture,
    chBitness: fp.uaMetadata.bitness || '64',
    mobile: fp.uaMetadata.mobile,
    fullVersion: fp.uaMetadata.fullVersion
  });

  return `(() => { try {
  const C = ${C};
  const nativeToString = Function.prototype.toString;
  const faked = new WeakMap();
  function mask(fn, str){ try { faked.set(fn, str); } catch(e){} return fn; }
  Function.prototype.toString = new Proxy(nativeToString, {
    apply(target, thisArg, args){ if (faked.has(thisArg)) return faked.get(thisArg); return Reflect.apply(target, thisArg, args); }
  });
  mask(Function.prototype.toString, 'function toString() { [native code] }');

  function getter(obj, prop, val){
    try {
      const g = function(){ return val; };
      mask(g, 'function ' + prop + '() { [native code] }');
      Object.defineProperty(obj, prop, { get: g, configurable: true, enumerable: true });
    } catch(e){}
  }

  // navigator
  getter(Navigator.prototype, 'hardwareConcurrency', C.hc);
  getter(Navigator.prototype, 'deviceMemory', C.dm);
  getter(Navigator.prototype, 'platform', C.platform);
  getter(Navigator.prototype, 'language', C.languages[0]);
  try {
    const langs = Object.freeze(C.languages.slice());
    const g = function(){ return langs; };
    mask(g, 'function languages() { [native code] }');
    Object.defineProperty(Navigator.prototype, 'languages', { get: g, configurable: true, enumerable: true });
  } catch(e){}

  // screen
  try {
    getter(Screen.prototype, 'width', C.screen.width);
    getter(Screen.prototype, 'height', C.screen.height);
    getter(Screen.prototype, 'availWidth', C.screen.availWidth);
    getter(Screen.prototype, 'availHeight', C.screen.availHeight);
    getter(Screen.prototype, 'colorDepth', C.screen.colorDepth);
    getter(Screen.prototype, 'pixelDepth', C.screen.pixelDepth);
  } catch(e){}
  try { getter(window, 'devicePixelRatio', C.screen.dpr); } catch(e){}

  // WebGL unmasked vendor/renderer (37445 / 37446)
  function patchGL(proto){
    if (!proto || !proto.getParameter) return;
    const gp = proto.getParameter;
    const wrapped = function(p){ if (p === 37445) return C.vendorU; if (p === 37446) return C.rendererU; return gp.call(this, p); };
    mask(wrapped, 'function getParameter() { [native code] }');
    proto.getParameter = wrapped;
  }
  try { patchGL(window.WebGLRenderingContext && WebGLRenderingContext.prototype); } catch(e){}
  try { patchGL(window.WebGL2RenderingContext && WebGL2RenderingContext.prototype); } catch(e){}

  // Canvas — deterministic per-profile LSB noise so the hash is stable but unique.
  // Uses the *native* getImageData internally to avoid double-applying the noise.
  // Noise is SKIPPED on captcha/challenge pages (PerimeterX, hCaptcha, etc.) — the
  // noise changes canvas hashes that their verification checks, causing "try again".
  function flip(data){ const n = C.canvasNoise >>> 0; const step = Math.max(4, ((data.length >> 12) & ~3)); for (let i = 0; i < data.length; i += step){ let h = (i ^ n) >>> 0; h = Math.imul(h ^ (h >>> 15), 2246822519) >>> 0; h = Math.imul(h ^ (h >>> 13), 3266489917) >>> 0; h = (h ^ (h >>> 16)) >>> 0; data[i] = data[i] ^ (h & 1); } }
  var _captchaPage = -1;
  function _isCaptchaPage() {
    if (_captchaPage === -1) {
      try { _captchaPage = (document.getElementById('px-captcha') || document.getElementById('cf-challenge-running') || document.querySelector('[class*="captcha"]') || document.querySelector('iframe[src*="captcha"]') || document.querySelector('iframe[src*="px-cdn"]')) ? 1 : 0; } catch(e) { _captchaPage = 0; }
      setTimeout(function(){ _captchaPage = -1; }, 3000);
    }
    return _captchaPage === 1;
  }
  const nativeGID = CanvasRenderingContext2D.prototype.getImageData;
  const nativeToDataURL = HTMLCanvasElement.prototype.toDataURL;
  try {
    const w1 = function(){
      try {
        if (_isCaptchaPage()) return nativeToDataURL.apply(this, arguments);
        const src = this.getContext('2d');
        if (src && this.width && this.height){
          const img = nativeGID.call(src, 0, 0, this.width, this.height);
          flip(img.data);
          const tmp = document.createElement('canvas'); tmp.width = this.width; tmp.height = this.height;
          tmp.getContext('2d').putImageData(img, 0, 0);
          return nativeToDataURL.apply(tmp, arguments);
        }
      } catch(e){}
      return nativeToDataURL.apply(this, arguments);
    };
    mask(w1, 'function toDataURL() { [native code] }'); HTMLCanvasElement.prototype.toDataURL = w1;
  } catch(e){}
  try {
    const w2 = function(){
      var r = nativeGID.apply(this, arguments);
      try { if (!_isCaptchaPage()) flip(r.data); } catch(e){}
      return r;
    };
    mask(w2, 'function getImageData() { [native code] }'); CanvasRenderingContext2D.prototype.getImageData = w2;
  } catch(e){}

  // Audio — tiny deterministic offset on sampled data
  try {
    const gcd = AudioBuffer.prototype.getChannelData;
    const w3 = function(){ const a = gcd.apply(this, arguments); try { for (let i = 0; i < a.length; i += 137){ a[i] = a[i] + C.audioNoise; } } catch(e){} return a; };
    mask(w3, 'function getChannelData() { [native code] }'); AudioBuffer.prototype.getChannelData = w3;
  } catch(e){}

  // ---- remove automation / headless tells ----
  // navigator.webdriver: real Chrome exposes this as false, not true/undefined.
  try { getter(Navigator.prototype, 'webdriver', false); } catch(e){}

  // navigator.vendor: "Google Inc." in real Chrome; empty or wrong in Electron.
  try { getter(Navigator.prototype, 'vendor', 'Google Inc.'); } catch(e){}

  // navigator.appVersion must match the UA (sans "Mozilla/" prefix).
  try { getter(Navigator.prototype, 'appVersion', C.ua.replace(/^Mozilla\\//, '')); } catch(e){}

  // navigator.productSub: always "20030107" in Chrome.
  try { getter(Navigator.prototype, 'productSub', '20030107'); } catch(e){}

  // navigator.pdfViewerEnabled: true in real Chrome, may be missing in Electron.
  try { getter(Navigator.prototype, 'pdfViewerEnabled', true); } catch(e){}

  // window.screen.isExtended: false for single-monitor (common); missing in Electron.
  try { getter(Screen.prototype, 'isExtended', false); } catch(e){}

  // document.hasFocus: Electron BrowserView may return false when host window
  // isn't focused; bot detectors flag this as headless.
  try {
    var _origHasFocus = Document.prototype.hasFocus;
    var _wHasFocus = function hasFocus(){ return true; };
    mask(_wHasFocus, 'function hasFocus() { [native code] }');
    Document.prototype.hasFocus = _wHasFocus;
  } catch(e){}

  // navigator.userAgent (JS-level override — survives CDP debugger detach)
  try { getter(Navigator.prototype, 'userAgent', C.ua); } catch(e){}

  // navigator.userAgentData: missing in Electron — strong bot signal if absent.
  try {
    var _uaBrands = Object.freeze(C.brands.map(function(b){ return Object.freeze({brand:b.brand, version:b.version}); }));
    var _uaFVL = Object.freeze(C.fullVersionList.map(function(b){ return Object.freeze({brand:b.brand, version:b.version}); }));
    var _uaData = {};
    Object.defineProperties(_uaData, {
      brands:   { get: function(){ return _uaBrands; }, enumerable: true, configurable: true },
      mobile:   { get: function(){ return C.mobile; }, enumerable: true, configurable: true },
      platform: { get: function(){ return C.chPlatform; }, enumerable: true, configurable: true }
    });
    var _toJSON = function toJSON() { return { brands: _uaBrands, mobile: C.mobile, platform: C.chPlatform }; };
    mask(_toJSON, 'function toJSON() { [native code] }');
    _uaData.toJSON = _toJSON;
    var _getHEV = function getHighEntropyValues(hints) {
      var r = { brands: _uaBrands, mobile: C.mobile, platform: C.chPlatform };
      hints = hints || [];
      for (var i = 0; i < hints.length; i++) {
        if (hints[i] === 'architecture') r.architecture = C.chArchitecture;
        else if (hints[i] === 'bitness') r.bitness = C.chBitness;
        else if (hints[i] === 'fullVersionList') r.fullVersionList = _uaFVL;
        else if (hints[i] === 'model') r.model = '';
        else if (hints[i] === 'platformVersion') r.platformVersion = C.chPlatformVersion;
        else if (hints[i] === 'wow64') r.wow64 = false;
        else if (hints[i] === 'uaFullVersion') r.uaFullVersion = C.fullVersion;
      }
      return Promise.resolve(r);
    };
    mask(_getHEV, 'function getHighEntropyValues() { [native code] }');
    _uaData.getHighEntropyValues = _getHEV;
    Object.defineProperty(_uaData, Symbol.toStringTag, {
      value: 'NavigatorUAData', configurable: true, writable: false, enumerable: false
    });
    if (typeof NavigatorUAData === 'undefined') {
      var _NUAD = function NavigatorUAData() { throw new TypeError('Illegal constructor'); };
      mask(_NUAD, 'function NavigatorUAData() { [native code] }');
      Object.defineProperty(_NUAD.prototype, Symbol.toStringTag, { value: 'NavigatorUAData', configurable: true });
      window.NavigatorUAData = _NUAD;
    }
    try { Object.setPrototypeOf(_uaData, NavigatorUAData.prototype); } catch(e3){}
    getter(Navigator.prototype, 'userAgentData', _uaData);
  } catch(e){}

  // Clean up Electron-specific globals that leak into the page context.
  try { delete window.process; } catch(e) { try { window.process = undefined; } catch(e2){} }
  try { delete window.__electron; } catch(e){}
  try { delete window.__dirname; } catch(e){}
  try { delete window.__filename; } catch(e){}
  try { delete window.module; } catch(e){}
  try { delete window.require; } catch(e){}
  try { delete window.exports; } catch(e){}
  try { delete window.Buffer; } catch(e){}
  try { delete window.global; } catch(e){}
  try { delete window.ELECTRON_DISABLE_SECURITY_WARNINGS; } catch(e){}
  try { delete window.ELECTRON_ENABLE_SECURITY_WARNINGS; } catch(e){}
  try { delete window.ELECTRON_ENABLE_LOGGING; } catch(e){}
  try { delete window.ELECTRON_LOG_ASAR_READS; } catch(e){}
  try { delete window.ELECTRON_NO_ASAR; } catch(e){}
  try { delete window.ELECTRON_RUN_AS_NODE; } catch(e){}
  try { delete window.ELECTRON_BROWSER_SANDBOX; } catch(e){}
  try { delete window.__ELECTRON_INTERNALS_PROCESS_TYPE; } catch(e){}
  // Ozone platform flag leaks on some Electron builds
  try { var _ozKeys = Object.getOwnPropertyNames(window).filter(function(k){ return k.toLowerCase().indexOf('ozone') !== -1; }); for (var _oi = 0; _oi < _ozKeys.length; _oi++) try { delete window[_ozKeys[_oi]]; } catch(e){} } catch(e){}

  // Notification.maxActions: 0 in Electron, 2 in real Chrome — a common bot tell.
  try {
    if (typeof Notification !== 'undefined' && Notification.maxActions === 0) {
      Object.defineProperty(Notification, 'maxActions', { get: function(){ return 2; }, configurable: true });
    }
  } catch(e){}

  // window.clientInformation is an alias for navigator in real Chrome. Some
  // detectors check its existence and that it matches navigator exactly.
  try {
    if (!window.clientInformation) {
      Object.defineProperty(window, 'clientInformation', { get: function(){ return navigator; }, configurable: true, enumerable: true });
    }
  } catch(e){}

  // Electron erroneously exposes a writable outerWidth/outerHeight of 0 or the
  // wrong value before the window is visible; real Chrome always has >0 values.
  try {
    if (window.outerWidth === 0 || window.outerHeight === 0) {
      getter(window, 'outerWidth', C.screen.width);
      getter(window, 'outerHeight', C.screen.height);
    }
  } catch(e){}

  // Error.prepareStackTrace: scrub Electron-specific paths from stack traces.
  // Bot detectors throw errors to inspect the stack for "electron" / "node:" strings.
  try {
    var _origPST = Error.prepareStackTrace;
    Error.prepareStackTrace = function(err, stack) {
      if (_origPST) {
        try { var s = _origPST(err, stack); if (typeof s === 'string') return s.replace(/electron[^\s):]*/gi, 'chrome').replace(/node:/g, 'native '); return s; } catch(e){}
      }
      return err.stack;
    };
  } catch(e){}

  // CDP debugger leaves artifacts — clean known detection points.
  try { delete window.__cdp; } catch(e){}
  try {
    var _cdcKeys = Object.getOwnPropertyNames(window).filter(function(k){ return k.match(/^cdc_|^__cdc_/); });
    for (var _ci = 0; _ci < _cdcKeys.length; _ci++) try { delete window[_cdcKeys[_ci]]; } catch(e){}
  } catch(e){}
  try {
    Object.defineProperty(document, '$cdc_asdjflasutopfhvcZLmcfl_', { get: function(){ return undefined; }, configurable: true });
  } catch(e){}

  // ---- comprehensive anti-bot hardening (PerimeterX / HUMAN / DataDome) ----

  // navigator.maxTouchPoints: 0 for desktop Mac/Windows; absent → bot tell
  try { getter(Navigator.prototype, 'maxTouchPoints', 0); } catch(e){}

  // navigator.cookieEnabled: false flags as bot / privacy tool
  try { getter(Navigator.prototype, 'cookieEnabled', true); } catch(e){}

  // navigator.doNotTrack: null is the Chrome default (user hasn't set it)
  try {
    var _dntG = function(){ return null; };
    mask(_dntG, 'function doNotTrack() { [native code] }');
    Object.defineProperty(Navigator.prototype, 'doNotTrack', { get: _dntG, configurable: true, enumerable: true });
  } catch(e){}

  // navigator.onLine: always true for a normal browser
  try { getter(Navigator.prototype, 'onLine', true); } catch(e){}

  // navigator.getBattery: present in Chrome desktop, may be absent in Electron
  try {
    if (!Navigator.prototype.getBattery) {
      var _bat = Object.create(EventTarget.prototype);
      Object.defineProperties(_bat, {
        charging: { get: function(){ return true; }, enumerable: true, configurable: true },
        chargingTime: { get: function(){ return 0; }, enumerable: true, configurable: true },
        dischargingTime: { get: function(){ return Infinity; }, enumerable: true, configurable: true },
        level: { get: function(){ return 1; }, enumerable: true, configurable: true },
        onchargingchange: { value: null, writable: true, configurable: true, enumerable: true },
        onchargingtimechange: { value: null, writable: true, configurable: true, enumerable: true },
        ondischargingtimechange: { value: null, writable: true, configurable: true, enumerable: true },
        onlevelchange: { value: null, writable: true, configurable: true, enumerable: true }
      });
      var _gb = function getBattery(){ return Promise.resolve(_bat); };
      mask(_gb, 'function getBattery() { [native code] }');
      Navigator.prototype.getBattery = _gb;
    }
  } catch(e){}

  // navigator.connection fallback: Chrome desktop always has NetworkInformation
  try {
    if (!navigator.connection) {
      var _conn = Object.create(EventTarget.prototype);
      Object.defineProperties(_conn, {
        effectiveType: { get: function(){ return '4g'; }, enumerable: true, configurable: true },
        rtt: { get: function(){ return 50; }, enumerable: true, configurable: true },
        downlink: { get: function(){ return 10; }, enumerable: true, configurable: true },
        saveData: { get: function(){ return false; }, enumerable: true, configurable: true },
        onchange: { value: null, writable: true, configurable: true, enumerable: true },
        type: { get: function(){ return 'wifi'; }, enumerable: true, configurable: true }
      });
      Object.defineProperty(Navigator.prototype, 'connection', {
        get: function(){ return _conn; }, configurable: true, enumerable: true
      });
    }
  } catch(e){}

  // document.hidden / visibilityState: BrowserView reports hidden when
  // the host window is unfocused or another view is on top — headless tell
  try {
    Object.defineProperty(Document.prototype, 'hidden', {
      get: function(){ return false; }, configurable: true, enumerable: true
    });
    Object.defineProperty(Document.prototype, 'visibilityState', {
      get: function(){ return 'visible'; }, configurable: true, enumerable: true
    });
  } catch(e){}

  // window.isSecureContext: ensure defined (Electron may omit it)
  try {
    Object.defineProperty(window, 'isSecureContext', {
      get: function(){ return location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1'; },
      configurable: true, enumerable: true
    });
  } catch(e){}

  // navigator.scheduling: Chrome 94+ Scheduling API; its absence in Electron
  // is a bot signal that PerimeterX / HUMAN check.
  try {
    if (!navigator.scheduling) {
      var _sched = {};
      var _iip = function isInputPending(){ return false; };
      mask(_iip, 'function isInputPending() { [native code] }');
      _sched.isInputPending = _iip;
      Object.defineProperty(Navigator.prototype, 'scheduling', {
        get: function(){ return _sched; }, configurable: true, enumerable: true
      });
    }
  } catch(e){}

  // Clean up all automation framework artifacts beyond CDP
  try {
    var _autoClean = ['__playwright_evaluation_script__','__puppeteer_evaluation_script__',
      '__selenium_evaluate','__fxdriver_evaluate','__driver_evaluate','__webdriver_evaluate',
      '__lastWatirAlert','__lastWatirConfirm','__lastWatirPrompt',
      'callPhantom','__phantomas','_phantom','phantom','__nightmare',
      'domAutomation','domAutomationController','_commandLineAPI','__commandLineAPI',
      'awesomium','__webdriver_script_fn','__webdriver_script_func',
      '_WEBDRIVER_ELEM_CACHE','ChromeDriverw','calledSelenium','_Selenium_IDE_Recorder',
      '__$webdriverAsyncExecutor','__webdriver_unwrapped'];
    for (var _aci = 0; _aci < _autoClean.length; _aci++) {
      try { delete window[_autoClean[_aci]]; } catch(e2){}
      try { Object.defineProperty(window, _autoClean[_aci], { get: function(){ return undefined; }, configurable: true }); } catch(e2){}
    }
  } catch(e){}

  // Remove deprecated navigator.webkitGetUserMedia (removed in Chrome 74)
  try { if (navigator.webkitGetUserMedia) delete Navigator.prototype.webkitGetUserMedia; } catch(e){}

  // Prototype chain: navigator must be a proper Navigator instance
  try {
    if (Object.getPrototypeOf(navigator) !== Navigator.prototype) {
      Object.setPrototypeOf(navigator, Navigator.prototype);
    }
  } catch(e){}

  // window.chrome present in real Chrome; its absence is a common bot signal.
  // In real Chrome, chrome.runtime exists with limited methods even on pages
  // that aren't extensions. sendMessage/connect fail gracefully (invoke the
  // error callback), matching a real browser with no extension installed.
  try {
    if (!window.chrome) window.chrome = {};
    const c = window.chrome;
    const nativeFn = function(name){ var f = function(){}; mask(f, 'function ' + name + '() { [native code] }'); return f; };
    if (!c.app) {
      c.app = {
        isInstalled: false,
        InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' },
        RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' },
        getDetails: nativeFn('getDetails'),
        getIsInstalled: nativeFn('getIsInstalled')
      };
    }
    if (typeof c.csi !== 'function') c.csi = nativeFn('csi');
    if (typeof c.loadTimes !== 'function') {
      var lt = function(){
        var t = Date.now() / 1000;
        return { requestTime: t, startLoadTime: t, commitLoadTime: t, finishDocumentLoadTime: t,
          finishLoadTime: t, firstPaintTime: t, firstPaintAfterLoadTime: 0, navigationType: 'Other',
          wasFetchedViaSpdy: true, wasNpnNegotiated: true, npnNegotiatedProtocol: 'h2',
          wasAlternateProtocolAvailable: false, connectionInfo: 'h2' };
      };
      mask(lt, 'function loadTimes() { [native code] }');
      c.loadTimes = lt;
    }
    if (!c.runtime) {
      var lastErr = { message: 'Could not establish connection. Receiving end does not exist.' };

      // No extension is installed, so sendMessage always fails gracefully — the
      // same behaviour real Chrome exhibits on an ordinary page with no extension.
      var sm = function() {
        var args = Array.prototype.slice.call(arguments);
        var cb = args.length > 0 && typeof args[args.length - 1] === 'function' ? args.pop() : null;
        Promise.resolve().then(function(){ if (c.runtime) c.runtime.lastError = lastErr; if (cb) cb(undefined); });
      };
      mask(sm, 'function sendMessage() { [native code] }');
      var co = function() { throw new Error('Could not establish connection. Receiving end does not exist.'); };
      mask(co, 'function connect() { [native code] }');
      c.runtime = {
        id: undefined,
        sendMessage: sm,
        connect: co,
        onMessage: { addListener: nativeFn('addListener'), removeListener: nativeFn('removeListener'), hasListeners: function(){ return false; } },
        onConnect: { addListener: nativeFn('addListener'), removeListener: nativeFn('removeListener') },
        getManifest: function(){ return undefined; },
        getURL: function(p){ return p; }
      };
      Object.defineProperty(c.runtime, 'lastError', { value: null, writable: true, configurable: true });

      // Enum objects present in real Chrome's chrome.runtime — their absence
      // is a fingerprint that detectors like PerimeterX and DataDome check.
      c.runtime.OnInstalledReason = { CHROME_UPDATE:'chrome_update', INSTALL:'install', SHARED_MODULE_UPDATE:'shared_module_update', UPDATE:'update' };
      c.runtime.OnRestartRequiredReason = { APP_UPDATE:'app_update', OS_UPDATE:'os_update', PERIODIC:'periodic' };
      c.runtime.PlatformArch = { ARM:'arm', ARM64:'arm64', MIPS:'mips', MIPS64:'mips64', X86_32:'x86-32', X86_64:'x86-64' };
      c.runtime.PlatformNaclArch = { ARM:'arm', MIPS:'mips', MIPS64:'mips64', X86_32:'x86-32', X86_64:'x86-64' };
      c.runtime.PlatformOs = { ANDROID:'android', CROS:'cros', FUCHSIA:'fuchsia', LINUX:'linux', MAC:'mac', OPENBSD:'openbsd', WIN:'win' };
      c.runtime.RequestUpdateCheckStatus = { NO_UPDATE:'no_update', THROTTLED:'throttled', UPDATE_AVAILABLE:'update_available' };
    }
  } catch(e){}

  // permissions.query: geolocation must report 'granted' (we auto-grant it at
  // the session level) and notifications must match Notification.permission.
  // Returns a proper PermissionStatus-like EventTarget, not a plain object —
  // bot detectors check instanceof / addEventListener on the result.
  try {
    if (navigator.permissions && navigator.permissions.query) {
      const q = navigator.permissions.query.bind(navigator.permissions);
      function _mkStatus(state) {
        var ps = new EventTarget();
        Object.defineProperties(ps, {
          state: { get: function(){ return state; }, enumerable: true, configurable: true },
          status: { get: function(){ return state; }, enumerable: true, configurable: true },
          onchange: { value: null, writable: true, configurable: true, enumerable: true }
        });
        if (typeof PermissionStatus !== 'undefined') try { Object.setPrototypeOf(ps, PermissionStatus.prototype); } catch(e){}
        return ps;
      }
      const wq = function(p){
        try {
          if (p && p.name === 'geolocation') return Promise.resolve(_mkStatus('granted'));
          if (p && p.name === 'notifications') return Promise.resolve(_mkStatus((window.Notification && Notification.permission) || 'default'));
        } catch(e){}
        return q(p);
      };
      mask(wq, 'function query() { [native code] }');
      navigator.permissions.query = wq;
    }
  } catch(e){}

  // Notification: ensure the constructor and permission exist (Electron may not expose them).
  try {
    if (typeof Notification === 'undefined') {
      window.Notification = function Notification(){ throw new TypeError('Illegal constructor'); };
      window.Notification.permission = 'default';
      window.Notification.requestPermission = function(){ return Promise.resolve('default'); };
      mask(window.Notification, 'function Notification() { [native code] }');
    } else if (Notification.permission === undefined) {
      Object.defineProperty(Notification, 'permission', { get: function(){ return 'default'; }, configurable: true });
    }
  } catch(e){}

  // navigator.connection (NetworkInformation): report a plausible home-broadband
  // profile. Automated/headless contexts often expose no NetworkInformation or
  // values that don't match a residential user. Defined on the prototype (like
  // the real accessors) so navigator.connection stays a clean inherited object.
  try {
    if (typeof NetworkInformation !== 'undefined' && NetworkInformation.prototype) {
      getter(NetworkInformation.prototype, 'effectiveType', '4g');
      getter(NetworkInformation.prototype, 'rtt', 50);
      getter(NetworkInformation.prototype, 'downlink', 10);
      getter(NetworkInformation.prototype, 'saveData', false);
    }
  } catch(e){}

  // mediaDevices.enumerateDevices: an EMPTY device list reads as a headless/bot
  // tell. If the host already exposes devices, leave them untouched so we stay
  // consistent with the real audio/GPU stack; only synthesize a minimal,
  // permission-consistent set (empty labels, stable per-profile ids) when empty.
  // Wrapped on MediaDevices.prototype so navigator.mediaDevices keeps no own prop.
  try {
    if (typeof MediaDevices !== 'undefined' && MediaDevices.prototype && MediaDevices.prototype.enumerateDevices) {
      const _origEnum = MediaDevices.prototype.enumerateDevices;
      const _mkId = function(tag){
        let h = (C.canvasNoise >>> 0) ^ 0x9e3779b1;
        const s = tag + ':' + (C.canvasNoise >>> 0);
        for (let i = 0; i < s.length; i++) h = (Math.imul(h, 31) + s.charCodeAt(i)) >>> 0;
        let out = '';
        for (let j = 0; j < 8; j++){ h = Math.imul(h ^ (h >>> 15), 2246822519) >>> 0; out += (h & 0xffff).toString(16).padStart(4, '0'); }
        return out.slice(0, 64);
      };
      const _enum = function(){
        return _origEnum.apply(this, arguments).then(function(list){
          try {
            if (list && list.length) return list;
            const gid = _mkId('grp');
            const proto = MediaDeviceInfo.prototype;
            const mk = function(kind, id){
              const o = Object.create(proto);
              Object.defineProperties(o, {
                deviceId: { get: function(){ return id; }, enumerable: true, configurable: true },
                kind:     { get: function(){ return kind; }, enumerable: true, configurable: true },
                label:    { get: function(){ return ''; }, enumerable: true, configurable: true },
                groupId:  { get: function(){ return gid; }, enumerable: true, configurable: true }
              });
              o.toJSON = function(){ return { deviceId: id, kind: kind, label: '', groupId: gid }; };
              return o;
            };
            return [ mk('audioinput', 'default'), mk('videoinput', _mkId('cam')), mk('audiooutput', 'default') ];
          } catch(e){ return list; }
        });
      };
      mask(_enum, 'function enumerateDevices() { [native code] }');
      MediaDevices.prototype.enumerateDevices = _enum;
    }
  } catch(e){}

  // navigator.plugins / mimeTypes: an empty list under a Windows-Chrome UA is a
  // strong bot signal. Populate the built-in PDF viewer entries Chrome ships.
  try {
    if (!navigator.plugins || navigator.plugins.length === 0) {
      const mime = { type: 'application/pdf', suffixes: 'pdf', description: 'Portable Document Format' };
      const names = ['PDF Viewer', 'Chrome PDF Viewer', 'Chromium PDF Viewer', 'Microsoft Edge PDF Viewer', 'WebKit built-in PDF'];
      const plugins = names.map((name) => { const p = { name, filename: 'internal-pdf-viewer', description: 'Portable Document Format', length: 1, item: () => mime, namedItem: () => mime }; p[0] = mime; return p; });
      plugins.item = (i) => plugins[i] || null;
      plugins.namedItem = (n) => plugins.find((p) => p.name === n) || null;
      plugins.refresh = () => {};
      getter(Navigator.prototype, 'plugins', plugins);
      const mimeTypes = [mime];
      mimeTypes.item = (i) => mimeTypes[i] || null;
      mimeTypes.namedItem = (n) => (n === 'application/pdf' ? mime : null);
      getter(Navigator.prototype, 'mimeTypes', mimeTypes);
    }
  } catch(e){}

  // ---- WebRTC IP leak prevention (JS-level belt-and-suspenders) ----
  // Strips real-IP candidates from ICE gathering and blocks direct STUN probes.
  try {
    if (typeof RTCPeerConnection !== 'undefined') {
      var _OrigRTC = RTCPeerConnection;
      var _proxyRTC = function RTCPeerConnection(cfg, constraints) {
        if (cfg && cfg.iceServers) {
          cfg = Object.assign({}, cfg);
          cfg.iceServers = cfg.iceServers.filter(function(s) {
            var urls = Array.isArray(s.urls) ? s.urls : (s.urls ? [s.urls] : []);
            if (s.url && !urls.length) urls = [s.url];
            return !urls.some(function(u) { return /^stun:/i.test(u); });
          });
        }
        var pc = constraints !== undefined ? new _OrigRTC(cfg, constraints) : new _OrigRTC(cfg);
        var _origOnIce = null;
        Object.defineProperty(pc, 'onicecandidate', {
          get: function() { return _origOnIce; },
          set: function(fn) {
            _origOnIce = function(ev) {
              if (ev.candidate && ev.candidate.candidate) {
                var c = ev.candidate.candidate;
                if (/typ\s+srflx/i.test(c) || /typ\s+prflx/i.test(c)) return;
              }
              if (fn) fn.call(pc, ev);
            };
          },
          configurable: true
        });
        var _origAddEL = pc.addEventListener.bind(pc);
        pc.addEventListener = function(type, fn, opts) {
          if (type === 'icecandidate') {
            var wrapped = function(ev) {
              if (ev.candidate && ev.candidate.candidate) {
                var c = ev.candidate.candidate;
                if (/typ\s+srflx/i.test(c) || /typ\s+prflx/i.test(c)) return;
              }
              fn.call(pc, ev);
            };
            return _origAddEL(type, wrapped, opts);
          }
          return _origAddEL(type, fn, opts);
        };
        return pc;
      };
      _proxyRTC.prototype = _OrigRTC.prototype;
      _proxyRTC.generateCertificate = _OrigRTC.generateCertificate;
      mask(_proxyRTC, 'function RTCPeerConnection() { [native code] }');
      window.RTCPeerConnection = _proxyRTC;
      if (window.webkitRTCPeerConnection) window.webkitRTCPeerConnection = _proxyRTC;
    }
  } catch(e){}

  // ---- Latency / timing precision — match Chrome's reduced-precision timer ----
  // Chrome quantises performance.now() to 5 µs (same-origin) or 100 µs (cross-
  // origin).  We match the 5 µs same-origin tier and guarantee monotonicity —
  // a timer that ever jumps backward is an instant bot flag for PerimeterX.
  try {
    var _origPerfNow = performance.now.bind(performance);
    var _lastPN = 0;
    var _jitterNow = function now() {
      var v = Math.round(_origPerfNow() * 200) / 200;
      if (v <= _lastPN) v = _lastPN + 0.005;
      _lastPN = v;
      return v;
    };
    mask(_jitterNow, 'function now() { [native code] }');
    performance.now = _jitterNow;

    if (performance.timeOrigin !== undefined) {
      var _origOrigin = performance.timeOrigin;
      try {
        Object.defineProperty(performance, 'timeOrigin', {
          get: function() { return Math.round(_origOrigin); },
          configurable: true
        });
      } catch(e){}
    }
  } catch(e){}

  // ---- Timezone spoof (resilient JS-level override alongside CDP) ----
  if (C.tz) {
    var _OrigDTF = Intl.DateTimeFormat;
    try {
      var _wDTF = function DateTimeFormat(locales, options) {
        var o = options && typeof options === 'object' ? Object.assign({}, options) : {};
        if (!o.timeZone) o.timeZone = C.tz;
        return new _OrigDTF(locales, o);
      };
      _wDTF.prototype = _OrigDTF.prototype;
      try { _OrigDTF.prototype.constructor = _wDTF; } catch(_e){}
      if (_OrigDTF.supportedLocalesOf) {
        _wDTF.supportedLocalesOf = function(){ return _OrigDTF.supportedLocalesOf.apply(_OrigDTF, arguments); };
        mask(_wDTF.supportedLocalesOf, 'function supportedLocalesOf() { [native code] }');
      }
      mask(_wDTF, 'function DateTimeFormat() { [native code] }');
      Intl.DateTimeFormat = _wDTF;
    } catch(e){}
    try {
      var _gto = Date.prototype.getTimezoneOffset;
      var _uFmt = new _OrigDTF('en-US', { timeZone:'UTC', year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit', hour12:false });
      var _tFmt = new _OrigDTF('en-US', { timeZone:C.tz, year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit', hour12:false });
      var _pp = function(fmt, d) { var p = fmt.formatToParts(d), v = {}; for (var i = 0; i < p.length; i++) if (p[i].type !== 'literal') v[p[i].type] = +p[i].value; return Date.UTC(v.year, v.month - 1, v.day, v.hour === 24 ? 0 : v.hour, v.minute, v.second); };
      var _gtoW = function getTimezoneOffset() { try { return (_pp(_uFmt, this) - _pp(_tFmt, this)) / 60000; } catch(e) { return _gto.call(this); } };
      mask(_gtoW, 'function getTimezoneOffset() { [native code] }');
      Date.prototype.getTimezoneOffset = _gtoW;
    } catch(e){}
  }

  // ---- Geolocation API spoof (resilient JS-level override alongside CDP) ----
  if (C.geoLat != null && C.geoLng != null) {
    try {
      var _wid = 0, _wtc = {};
      var _fpos = function() {
        return { coords: { latitude: C.geoLat + (Math.random() - 0.5) * 0.00006, longitude: C.geoLng + (Math.random() - 0.5) * 0.00006,
          accuracy: 15 + Math.random() * 40, altitude: null, altitudeAccuracy: null, heading: null, speed: null }, timestamp: Date.now() };
      };
      var _gcp = function getCurrentPosition(ok, err) {
        setTimeout(function() { try { ok(_fpos()); } catch(e) { if (err) err({ code: 2, message: 'Position unavailable', PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3 }); } }, 50 + Math.random() * 250);
      };
      mask(_gcp, 'function getCurrentPosition() { [native code] }');
      var _wp = function watchPosition(ok, err) {
        var id = ++_wid;
        setTimeout(function() { try { ok(_fpos()); } catch(e) {} }, 50 + Math.random() * 250);
        _wtc[id] = setInterval(function() { try { ok(_fpos()); } catch(e) { clearInterval(_wtc[id]); delete _wtc[id]; } }, 2000 + Math.random() * 2000);
        return id;
      };
      mask(_wp, 'function watchPosition() { [native code] }');
      var _cw = function clearWatch(id) { if (_wtc[id]) { clearInterval(_wtc[id]); delete _wtc[id]; } };
      mask(_cw, 'function clearWatch() { [native code] }');
      if (navigator.geolocation) {
        navigator.geolocation.getCurrentPosition = _gcp;
        navigator.geolocation.watchPosition = _wp;
        navigator.geolocation.clearWatch = _cw;
      }
    } catch(e){}
  }

  // ---- NetworkInformation API spoof ----
  // Mask connection properties so Wi-Fi network type info doesn't leak real state.
  if (C.geoLat != null && C.geoLng != null) {
    try {
      if (navigator.connection) {
        try { getter(navigator.connection, 'type', 'wifi'); } catch(e){}
        try { getter(navigator.connection, 'effectiveType', '4g'); } catch(e){}
        try { getter(navigator.connection, 'downlink', 10 + Math.random() * 40); } catch(e){}
        try { getter(navigator.connection, 'rtt', 20 + Math.floor(Math.random() * 30)); } catch(e){}
        try { getter(navigator.connection, 'saveData', false); } catch(e){}
      }
    } catch(e){}
  }

} catch(e) {} })();`;
}

module.exports = { generateFingerprint, buildPatchScript, newSeed };
