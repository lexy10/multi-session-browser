'use strict';

/**
 * One-time: copy the current Decodo config from the backend into THIS app's
 * local encrypted store, so the standalone build opens prefilled and never has
 * to contact the backend again.
 *
 * Your backend login is read from environment variables, so your password never
 * lands in source, logs, or chat. Run it yourself:
 *
 *   BACKEND_USER='you' BACKEND_PASS='secret' npm run seed:local
 *
 * Optional:
 *   MPB_BACKEND_URL='https://api.example'   override the bundled config.json URL
 *
 * It fetches GET /api/settings/effective (same config the browser used to pull
 * on login) and writes username/password/endpoint/duration/country/city into the
 * local store via the OS keychain (safeStorage), in the app's own userData dir.
 */

const { app } = require('electron');
app.setName('Multi Proxy Browser'); // write to the same userData dir the app uses

function baseUrl() {
  if (process.env.MPB_BACKEND_URL) return process.env.MPB_BACKEND_URL.replace(/\/+$/, '');
  try { return require('../config.json').backendUrl.replace(/\/+$/, ''); }
  catch (_e) { return 'http://localhost:3000'; }
}

app.whenReady().then(async () => {
  const user = process.env.BACKEND_USER;
  const pass = process.env.BACKEND_PASS;
  if (!user || !pass) {
    console.error('✗ Set BACKEND_USER and BACKEND_PASS environment variables first.');
    console.error("  e.g.  BACKEND_USER='me' BACKEND_PASS='secret' npm run seed:local");
    app.exit(1);
    return;
  }
  const API = baseUrl() + '/api';
  try {
    const loginRes = await fetch(API + '/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: user, password: pass })
    });
    if (!loginRes.ok) throw new Error('login failed (HTTP ' + loginRes.status + ')');
    const login = await loginRes.json();
    const token = login.accessToken;
    if (!token) throw new Error('no access token returned');

    const effRes = await fetch(API + '/settings/effective', { headers: { Authorization: 'Bearer ' + token } });
    if (!effRes.ok) throw new Error('settings fetch failed (HTTP ' + effRes.status + ')');
    const eff = await effRes.json();

    const store = require('../src/main/store.js');
    store.saveLocalProxyConfig({
      username: eff.username || '',
      password: eff.password || '',
      endpoint: eff.endpoint || 'gate.decodo.com:7000',
      sessionDuration: eff.sessionDuration || 30,
      autoCountry: eff.autoCountry || '',
      autoCity: eff.autoCity || '',
      dataSaver: eff.dataSaver || 'balanced'
    });

    // Never print the secrets — just confirm what landed.
    console.log('✓ Seeded local Decodo config.');
    console.log('  endpoint       :', eff.endpoint);
    console.log('  username set   :', Boolean(eff.username));
    console.log('  password set   :', Boolean(eff.password));
    console.log('  session (min)  :', eff.sessionDuration);
    console.log('  country / city :', (eff.autoCountry || '(pool)') + ' / ' + (eff.autoCity || '(any)'));
    console.log('  stored in      :', app.getPath('userData'));
    app.quit();
  } catch (e) {
    console.error('✗ Seed failed:', e.message);
    app.exit(1);
  }
});
