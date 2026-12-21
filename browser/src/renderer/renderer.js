'use strict';

const $ = (sel) => document.querySelector(sel);

const state = {
  tabs: [],
  activeId: null,
  user: null,        // { id, username, role, tenantId, tenantName }
  hasProxy: false,
  backendUrl: '',
  grid: { on: false, tiles: [], bar: 40, header: 30, notShown: 0 }
};

// ---------- helpers ----------
function findTab(id) { return state.tabs.find((t) => t.id === id); }
function activeTab() { return findTab(state.activeId); }

function countryColor(cc) {
  if (!cc) return '#6b7280';
  let h = 0;
  for (let i = 0; i < cc.length; i++) h = (h * 31 + cc.charCodeAt(i)) % 360;
  return `hsl(${h}, 62%, 55%)`;
}

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  Object.entries(props).forEach(([k, v]) => {
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  });
  (Array.isArray(children) ? children : [children]).forEach((c) => c && node.appendChild(c));
  return node;
}

// ADMIN = tenant admin (own users + own Aviary). OWNER = above all tenants (Tenants).
const isAdmin = () => Boolean(state.user && state.user.role === 'ADMIN');
const isOwner = () => Boolean(state.user && state.user.role === 'OWNER');
const hasConsole = () => isAdmin() || isOwner();
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// ---------- tab rendering (unchanged behaviour) ----------
function renderTabs() {
  const container = $('#tabs');
  container.innerHTML = '';
  for (const t of state.tabs) {
    const cc = t.location.direct ? null : t.location.country;
    const sub = t.location.direct ? 'Direct' : (t.exitIp && t.exitIp.ip ? `${t.location.label} · ${t.exitIp.ip}` : t.location.label);
    const closeBtn = el('div', { class: 'tab-close', title: 'Close tab', text: '✕',
      onclick: (e) => { e.stopPropagation(); window.api.closeTab(t.id); } });
    const indicator = t.loading
      ? el('div', { class: 'spinner' })
      : el('div', { class: 'dot', style: `background:${countryColor(cc)}` });
    const c = clickerOf(t);
    const badge = c.paused
      ? el('span', { class: 'tab-clk paused', text: '⏸', title: pauseText(c) })
      : (c.running ? el('span', { class: 'tab-clk run', text: String(c.done), title: `Auto-clicking · ${c.done} clicks` }) : null);
    const tabEl = el('div', {
      class: 'tab' + (t.id === state.activeId ? ' active' : '') + (c.paused ? ' clk-paused' : ''),
      title: t.title || t.url,
      // In grid view a tab click opens that tab full-size.
      onclick: () => (state.grid.on ? window.api.grid.open(t.id) : window.api.activateTab(t.id)),
      oncontextmenu: (e) => { e.preventDefault(); window.api.activateTab(t.id); window.api.showTabMenu(t.id, { x: e.clientX, y: e.clientY }); }
    }, [
      indicator,
      el('div', { class: 'tab-main' }, [
        el('div', { class: 'tab-title', text: t.title || 'New Tab' }),
        el('div', { class: 'tab-sub', text: sub })
      ]),
      badge,
      closeBtn
    ]);
    container.appendChild(tabEl);
  }
  $('#empty-hint').classList.toggle('hidden', state.tabs.length > 0);
}

function renderActive() {
  const t = activeTab();
  const addr = $('#address');
  if (t && document.activeElement !== addr) addr.value = t.url === 'about:blank' ? '' : (t.url || '');
  $('#back-btn').disabled = !t || !t.canGoBack;
  $('#forward-btn').disabled = !t || !t.canGoForward;
  const loc = $('#idy-location'), ses = $('#idy-session'), ip = $('#idy-ip'), gg = $('#idy-geo'), fp = $('#idy-fp'), warn = $('#idy-warn');
  if (!t) {
    loc.textContent = '—'; ses.textContent = 'session: —'; ip.textContent = 'IP: —';
    gg.textContent = 'geo: —'; fp.textContent = 'fp: —'; warn.textContent = '';
    renderClickerButton();
    return;
  }
  renderClickerButton();
  if (!$('#clicker-modal').classList.contains('hidden')) refreshClickerUI(t);
  fp.textContent = t.fingerprint ? `fp: ${t.fingerprint.label}` : 'fp: real device';
  loc.textContent = t.location.direct ? '⚠ Direct (no proxy)' : `📍 ${t.location.label}`;
  ses.textContent = 'session: ' + (t.sessionId || '—');
  ip.textContent = (t.exitIp && t.exitIp.ip)
    ? `IP: ${t.exitIp.ip}${t.exitIp.country ? ' (' + t.exitIp.country + ')' : ''}`
    : 'IP: fetching…';
  gg.textContent = t.location.direct
    ? 'geo: device default'
    : (t.location.lat == null ? 'geo: matching exit IP…' : `geo: ${t.location.lat}, ${t.location.lng} · ${t.location.tz || ''}`);
  warn.textContent = t.proxyError ? ('⚠ ' + t.proxyError) : '';
}

function upsertTab(summary) {
  const idx = state.tabs.findIndex((t) => t.id === summary.id);
  if (idx === -1) state.tabs.push(summary);
  else state.tabs[idx] = summary;
  if (summary.active) state.activeId = summary.id;
}

function reportBounds() {
  const r = $('#content-area').getBoundingClientRect();
  window.api.setContentBounds({ x: r.left, y: r.top, width: r.width, height: r.height });
}

// ---------- theme ----------
function applyTheme(theme) {
  const t = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', t);
  try { localStorage.setItem('theme', t); } catch (_e) {}
}
function toggleTheme() {
  applyTheme((document.documentElement.getAttribute('data-theme') || 'light') === 'light' ? 'dark' : 'light');
}
function initTheme() {
  let saved = 'light';
  try { saved = localStorage.getItem('theme') || 'light'; } catch (_e) {}
  applyTheme(saved);
}

// ---------- modals ----------
function openModal(sel) { $(sel).classList.remove('hidden'); window.api.setOverlay(true); }
function closeModal(sel) { $(sel).classList.add('hidden'); window.api.setOverlay(false); }

// ---------- auth / login ----------
function showLogin() {
  state.user = null;
  updateUserChip();
  $('#login-username').value = '';
  $('#login-password').value = '';
  $('#login-error').textContent = '';
  $('#lock-screen').classList.add('hidden');
  $('#login-screen').classList.remove('hidden');
  setTimeout(() => $('#login-username').focus(), 60);
}
function hideLogin() { $('#login-screen').classList.add('hidden'); }

async function submitLogin(e) {
  e.preventDefault();
  const btn = $('#login-submit');
  const u = $('#login-username').value.trim();
  const p = $('#login-password').value;
  if (!u || !p) { $('#login-error').textContent = 'Enter your username and password.'; return; }
  btn.disabled = true; btn.textContent = 'Signing in…';
  const res = await window.api.login(u, p);
  btn.disabled = false; btn.textContent = 'Sign in';
  if (res && res.ok) {
    hideLogin();
    // auth:changed from main will finish wiring; refresh proxy availability.
    await refreshAuth();
  } else {
    $('#login-error').textContent = (res && res.error) || 'Sign in failed.';
    $('#login-password').value = '';
    $('#login-password').focus();
  }
}

function updateUserChip() {
  const chip = $('#user-chip');
  if (state.user) {
    const u = state.user;
    // "alice · user · tenant acme"; skip the tenant when it's just named after the account.
    const tenant = u.tenantName && u.tenantName !== u.username ? ` · tenant ${u.tenantName}` : '';
    chip.textContent = `${u.username} · ${u.role.toLowerCase()}${u.role === 'OWNER' ? '' : tenant}`;
    chip.classList.remove('hidden');
  } else {
    chip.classList.add('hidden');
  }
}

async function refreshAuth() {
  const s = await window.api.authState();
  state.user = s.user;
  state.hasProxy = s.hasProxy;
  state.backendUrl = s.backendUrl;
  state.standalone = Boolean(s.standalone);
  updateUserChip();
}

// ---------- admin-lock overlay ----------
function showAdminLock() { $('#lock-screen').classList.remove('hidden'); }
function hideAdminLock() { $('#lock-screen').classList.add('hidden'); }

// ---------- new tab ----------
function updateNoCredsWarn() {
  const direct = $('#nt-direct').checked;
  $('#nt-nocreds-warn').textContent = (!direct && !state.hasProxy)
    ? (isOwner()
        ? '⚠ The owner account has no Aviary of its own — tick “Direct”, or sign in as a tenant account to browse through a proxy.'
        : '⚠ No proxy configured by your admin yet — tick “Direct” to browse without a proxy.')
    : '';
}
function onDirectToggle() { updateNoCredsWarn(); }
function openNewTab() {
  $('#nt-direct').checked = false;
  $('#nt-url').value = '';
  updateNoCredsWarn();
  openModal('#newtab-modal');
  setTimeout(() => $('#nt-url').focus(), 60);
}
async function createNewTab() {
  const location = $('#nt-direct').checked ? { direct: true } : { auto: true };
  const url = $('#nt-url').value.trim() || undefined;
  closeModal('#newtab-modal');
  await window.api.createTab({ location, url });
}

// ---------- admin console (full-page) ----------
const adminState = { section: 'users', page: 1, q: '', pages: 1 };
const auditState = { page: 1, q: '', action: '', tenantId: '', pages: 1 };
// Which tenant the Aviary screen is editing. Tenant admins always edit their own
// (tenantId stays null); the owner opens a specific tenant from the Tenants list.
const aviaryCtx = { tenantId: null, tenantName: '' };
let searchTimer = null;
let searchTimerA = null;
const SECTIONS = ['tenants', 'users', 'settings', 'audit'];

function applyRole() {
  const owner = isOwner();
  $('#admin-btn').classList.toggle('hidden', !hasConsole());
  // Owner: Tenants + Audit (a tenant's Aviary opens from its card). Tenant admin:
  // Users + Aviary + Audit. Standalone: the Aviary only.
  $('#seg-tenants').classList.toggle('hidden', !owner);
  $('#seg-users').classList.toggle('hidden', owner || state.standalone);
  $('#seg-settings').classList.toggle('hidden', owner);
  $('#seg-audit').classList.toggle('hidden', state.standalone);
  $('#atenant').classList.toggle('hidden', !owner);
  $('#admin-mypwd').classList.toggle('hidden', Boolean(state.standalone));
  $('#admin-role-tag').textContent = owner ? 'owner' : 'admin';
  const tn = state.user && state.user.tenantName;
  const chip = $('#admin-tenant-chip');
  chip.textContent = tn ? `Tenant · ${tn}` : '';
  chip.classList.toggle('hidden', owner || !tn || state.standalone);
  if (state.standalone) {
    $('#admin-btn').title = 'Proxy settings';
    $('#admin-btn').textContent = 'Settings';
  }
}

function openAdmin(section = 'users') {
  if (!hasConsole()) return;
  if (state.standalone) section = 'settings'; // only the Aviary is available offline
  else if (isOwner()) section = section === 'audit' ? 'audit' : 'tenants';
  else if (section === 'tenants') section = 'users';
  $('#admin-screen').classList.remove('hidden');
  window.api.setOverlay(true);
  showSection(section);
}
function closeAdmin() {
  $('#admin-screen').classList.add('hidden');
  window.api.setOverlay(false);
}
function showSection(section) {
  adminState.section = section;
  for (const s of SECTIONS) {
    // While the owner edits a tenant's Aviary, keep "Tenants" highlighted.
    const active = section === s || (s === 'tenants' && section === 'settings' && isOwner());
    $('#seg-' + s).classList.toggle('active', active);
    $('#admin-' + s).classList.toggle('hidden', section !== s);
  }
  if (section === 'tenants') loadTenants();
  else if (section === 'users') loadUsers();
  else if (section === 'audit') loadAudit();
  else loadSettings();
}

// -- tenants (owner) --
let tenantsCache = [];
let tenantFilter = '';

async function loadTenants() {
  const r = await window.api.owner.listTenants();
  if (!r.ok) { $('#admin-tenants-error').textContent = r.error || 'Could not load tenants'; return; }
  $('#admin-tenants-error').textContent = '';
  tenantsCache = r.data || [];
  renderTenants();
}

function renderTenants() {
  const all = tenantsCache;
  $('#mt-tenants').textContent = String(all.length);
  $('#mt-accounts').textContent = String(all.reduce((n, t) => n + (t.accountCount || 0), 0));
  $('#mt-aviary').textContent = `${all.filter((t) => t.aviary && t.aviary.configured).length} / ${all.length}`;

  const q = tenantFilter.toLowerCase();
  const list = q
    ? all.filter((t) => t.name.toLowerCase().includes(q) || (t.admins || []).some((a) => a.username.toLowerCase().includes(q)))
    : all;
  const box = $('#tenants-list');
  box.innerHTML = '';
  for (const t of list) box.appendChild(tenantCard(t));
  if (all.length === 0) {
    box.appendChild(el('div', { class: 'empty-state' }, [
      el('div', { class: 'empty-title', text: 'Create your first tenant' }),
      el('div', { class: 'muted', text: 'Each tenant gets its own Aviary and its own users.' })
    ]));
  } else if (list.length === 0) {
    box.appendChild(el('div', { class: 'muted ut-empty', text: 'No tenants match your search.' }));
  }
}

function tenantCard(t) {
  const av = t.aviary || {};
  const route = [av.autoCountry, av.autoCity].filter(Boolean).join(' · ') || 'Any location';
  const created = t.createdAt ? new Date(t.createdAt).toLocaleDateString() : '';
  const head = el('div', { class: 'tc-head' }, [
    el('div', { class: 'tc-avatar', style: `background:${countryColor(t.name)}`, text: (t.name[0] || '?').toUpperCase() }),
    el('div', { class: 'tc-titles' }, [
      el('div', { class: 'tc-name', text: t.name }),
      el('div', { class: 'tc-meta', text: `${plural(t.accountCount || 0, 'account')}${created ? ' · created ' + created : ''}` })
    ]),
    av.globalLock ? el('span', { class: 'pill pill-warn', text: 'Lock-all on' }) : null,
    el('span', { class: 'pill ' + (av.configured ? 'pill-ok' : 'pill-err'), text: av.configured ? 'Aviary set up' : 'Aviary not set up' })
  ]);
  const facts = el('div', { class: 'tc-facts' }, [
    tenantFact('Finch', av.username || '—'),
    tenantFact('Heron', av.endpoint || '—'),
    tenantFact('Route', route)
  ]);
  const admins = el('div', { class: 'tc-admins' }, [
    el('div', { class: 'tc-label', text: 'Admins' }),
    ...(t.admins || []).map((a) => el('div', { class: 'tc-admin' }, [
      el('span', { class: 'tc-admin-name', text: a.username }),
      el('span', { class: 'badge-status ' + (a.active ? 'st-active' : 'st-inactive'), text: a.active ? 'active' : 'disabled' }),
      el('span', { class: 'spacer' }),
      el('button', { class: 'mini-btn', text: 'Password', onclick: () => openPwd(a, { kind: 'tenantAdmin', tenantId: t.id }) }),
      el('button', {
        class: 'mini-btn', text: a.active ? 'Disable' : 'Enable',
        onclick: () => setTenantAdminActive(t, a, !a.active)
      })
    ]))
  ]);
  const actions = el('div', { class: 'tc-actions' }, [
    el('button', { class: 'primary-btn', text: av.configured ? 'Edit Aviary' : 'Set up Aviary', onclick: () => openTenantAviary(t) }),
    el('button', { class: 'ghost-btn', text: '+ Add admin', onclick: () => openAddTenantAdmin(t) }),
    el('button', { class: 'ghost-btn', text: 'Audit log', onclick: () => openTenantAudit(t) })
  ]);
  return el('div', { class: 'tenant-card' }, [head, facts, admins, actions]);
}
function tenantFact(k, v) {
  return el('div', { class: 'tc-fact' }, [el('div', { class: 'tc-label', text: k }), el('div', { class: 'tc-value', text: v })]);
}

function openTenantAviary(t) {
  aviaryCtx.tenantId = t.id;
  aviaryCtx.tenantName = t.name;
  showSection('settings');
}
function openTenantAudit(t) {
  auditState.tenantId = t.id;
  auditState.page = 1;
  showSection('audit');
}

async function setTenantAdminActive(t, a, active) {
  if (!active && !confirm(`Disable admin "${a.username}" of ${t.name}? They'll be signed out.`)) return;
  const r = await window.api.owner.updateTenantAdmin(t.id, a.id, { active });
  if (!r.ok) { $('#admin-tenants-error').textContent = r.error; return; }
  await loadTenants();
}

function openNewTenant() {
  $('#nt2-name').value = ''; $('#nt2-admin').value = ''; $('#nt2-password').value = '';
  $('#nt2-open-aviary').checked = true;
  $('#newtenant-error').textContent = '';
  $('#newtenant-modal').classList.remove('hidden');
  setTimeout(() => $('#nt2-name').focus(), 60);
}
function closeNewTenant() { $('#newtenant-modal').classList.add('hidden'); }
async function createTenantFromForm() {
  const name = $('#nt2-name').value.trim();
  const adminUsername = $('#nt2-admin').value.trim();
  const adminPassword = $('#nt2-password').value;
  if (!name || !adminUsername || !adminPassword) { $('#newtenant-error').textContent = 'Fill in all three fields.'; return; }
  if (adminPassword.length < 6) { $('#newtenant-error').textContent = 'Admin password must be at least 6 characters.'; return; }
  const r = await window.api.owner.createTenant({ name, adminUsername, adminPassword });
  if (!r.ok) { $('#newtenant-error').textContent = r.error; return; }
  closeNewTenant();
  if ($('#nt2-open-aviary').checked) openTenantAviary(r.data);
  else await loadTenants();
}

let tadminTarget = null;
function openAddTenantAdmin(t) {
  tadminTarget = t;
  $('#tadmin-title').textContent = `Add an admin to ${t.name}`;
  $('#ta-username').value = ''; $('#ta-password').value = '';
  $('#tadmin-error').textContent = '';
  $('#tadmin-modal').classList.remove('hidden');
  setTimeout(() => $('#ta-username').focus(), 60);
}
function closeAddTenantAdmin() { $('#tadmin-modal').classList.add('hidden'); }
async function createTenantAdminFromForm() {
  const username = $('#ta-username').value.trim();
  const password = $('#ta-password').value;
  if (!username || password.length < 6) { $('#tadmin-error').textContent = 'Enter a username and a password of at least 6 characters.'; return; }
  const r = await window.api.owner.addTenantAdmin(tadminTarget.id, { username, password });
  if (!r.ok) { $('#tadmin-error').textContent = r.error; return; }
  closeAddTenantAdmin();
  await loadTenants();
}

// -- users (paginated + searchable) --
async function loadUsers() {
  const box = $('#users-table');
  const tn = state.user && state.user.tenantName;
  $('#users-scope').textContent = tn
    ? `Accounts in tenant ${tn}. They all browse with this tenant's Aviary.`
    : "Accounts in your tenant. They all browse with your tenant's Aviary.";
  const r = await window.api.admin.listUsers({ page: adminState.page, limit: 25, q: adminState.q });
  if (!r.ok) { $('#admin-users-error').textContent = r.error || 'Could not load users'; return; }
  $('#admin-users-error').textContent = '';
  const { items, total, page, pages } = r.data;
  adminState.pages = pages;
  box.innerHTML = '';
  for (const u of items) {
    const avatar = el('div', { class: 'u-avatar', style: `background:${countryColor(u.username)}`, text: (u.username[0] || '?').toUpperCase() });
    const badges = el('div', { class: 'u-badges' }, [
      el('span', { class: 'badge-role ' + (u.role === 'ADMIN' ? 'role-admin' : 'role-user'), text: u.role.toLowerCase() }),
      el('span', { class: 'badge-status ' + (u.active ? 'st-active' : 'st-inactive'), text: u.active ? 'active' : 'inactive' }),
      u.locked ? el('span', { class: 'badge-status st-locked', text: 'locked' }) : null
    ]);
    const info = el('div', { class: 'u-info' }, [el('div', { class: 'u-name', text: u.username }), badges]);
    const isAdminRow = u.role === 'ADMIN';
    const actions = el('div', { class: 'u-actions' }, [
      el('button', { class: 'mini-btn', text: 'History', onclick: () => openUserHistory(u) }),
      el('button', { class: 'mini-btn', text: 'Password', onclick: () => userAction(u, 'password') }),
      isAdminRow ? null : el('button', { class: 'mini-btn', text: u.locked ? 'Unlock' : 'Lock', onclick: () => userAction(u, u.locked ? 'unlock' : 'lock') }),
      isAdminRow ? null : el('button', { class: 'mini-btn', text: u.active ? 'Disable' : 'Enable', onclick: () => userAction(u, u.active ? 'disable' : 'enable') }),
      isAdminRow ? null : el('button', { class: 'mini-btn danger', text: 'Delete', onclick: () => userAction(u, 'delete') })
    ]);
    box.appendChild(el('div', { class: 'u-item' }, [avatar, info, actions]));
  }
  if (items.length === 0) box.appendChild(el('div', { class: 'muted ut-empty', text: 'No users found.' }));
  $('#upageinfo').textContent = `Page ${page} of ${pages} · ${total} user${total === 1 ? '' : 's'}`;
  $('#uprev').disabled = page <= 1;
  $('#unext').disabled = page >= pages;
}

async function userAction(u, action) {
  let r;
  if (action === 'lock') r = await window.api.admin.updateUser(u.id, { locked: true });
  else if (action === 'unlock') r = await window.api.admin.updateUser(u.id, { locked: false });
  else if (action === 'disable') r = await window.api.admin.updateUser(u.id, { active: false });
  else if (action === 'enable') r = await window.api.admin.updateUser(u.id, { active: true });
  else if (action === 'password') { openPwd(u); return; }
  else if (action === 'delete') {
    if (!confirm(`Delete user "${u.username}"?`)) return;
    r = await window.api.admin.deleteUser(u.id);
  }
  if (r && !r.ok) { $('#admin-users-error').textContent = r.error; return; }
  await loadUsers();
}

function openAddUser() {
  $('#nu-username').value = ''; $('#nu-password').value = ''; $('#nu-role').value = 'USER';
  $('#adduser-error').textContent = '';
  const tn = state.user && state.user.tenantName;
  $('#adduser-scope').textContent = tn ? `They'll be added to tenant ${tn}.` : '';
  $('#adduser-modal').classList.remove('hidden');
  setTimeout(() => $('#nu-username').focus(), 60);
}
function closeAddUser() { $('#adduser-modal').classList.add('hidden'); }

async function createUserFromForm() {
  const username = $('#nu-username').value.trim();
  const password = $('#nu-password').value;
  const role = $('#nu-role').value;
  if (!username || !password) { $('#adduser-error').textContent = 'Username and password are required.'; return; }
  const r = await window.api.admin.createUser({ username, password, role });
  if (!r.ok) { $('#adduser-error').textContent = r.error; return; }
  closeAddUser();
  adminState.page = 1;
  await loadUsers();
}

// -- set password dialog (Electron has no window.prompt) --
// Whose password is being set: a user of this tenant (tenant admin), or a tenant
// admin of some tenant (owner).
let pwdTarget = null; // { id, kind: 'user' | 'tenantAdmin', tenantId? }
function openPwd(u, ctx = { kind: 'user' }) {
  pwdTarget = { id: u.id, kind: ctx.kind, tenantId: ctx.tenantId };
  $('#pwd-title').textContent = `Set password for ${u.username}`;
  $('#pwd-new').value = '';
  $('#pwd-confirm').value = '';
  $('#pwd-error').textContent = '';
  $('#pwd-modal').classList.remove('hidden');
  setTimeout(() => $('#pwd-new').focus(), 60);
}
function closePwd() { $('#pwd-modal').classList.add('hidden'); }
async function savePwd() {
  const pw = $('#pwd-new').value;
  const cf = $('#pwd-confirm').value;
  if (pw.length < 6) { $('#pwd-error').textContent = 'Password must be at least 6 characters.'; return; }
  if (pw !== cf) { $('#pwd-error').textContent = 'Passwords do not match.'; return; }
  const r = pwdTarget.kind === 'tenantAdmin'
    ? await window.api.owner.updateTenantAdmin(pwdTarget.tenantId, pwdTarget.id, { password: pw })
    : await window.api.admin.updateUser(pwdTarget.id, { password: pw });
  if (r.ok) closePwd();
  else $('#pwd-error').textContent = r.error || 'Could not update password';
}

// -- change OWN password (any signed-in account) --
let myPwdFromConsole = false;
function openMyPwd() {
  if (state.standalone || !state.user) return;
  // Opened over the console the overlay is already on; from browsing we must
  // hide the tab view ourselves — and only then turn it back off on close.
  myPwdFromConsole = !$('#admin-screen').classList.contains('hidden');
  for (const id of ['#mypwd-current', '#mypwd-new', '#mypwd-confirm']) $(id).value = '';
  $('#mypwd-error').textContent = '';
  $('#mypwd-ok').classList.add('hidden');
  $('#mypwd-save').disabled = false;
  $('#mypwd-who').textContent = `Signed in as ${state.user.username}.`;
  $('#mypwd-modal').classList.remove('hidden');
  if (!myPwdFromConsole) window.api.setOverlay(true);
  setTimeout(() => $('#mypwd-current').focus(), 60);
}
function closeMyPwd() {
  $('#mypwd-modal').classList.add('hidden');
  if (!myPwdFromConsole) window.api.setOverlay(false);
}
async function saveMyPwd() {
  const cur = $('#mypwd-current').value;
  const pw = $('#mypwd-new').value;
  const cf = $('#mypwd-confirm').value;
  $('#mypwd-error').textContent = '';
  if (!cur) { $('#mypwd-error').textContent = 'Enter your current password.'; return; }
  if (pw.length < 8) { $('#mypwd-error').textContent = 'New password must be at least 8 characters.'; return; }
  if (pw !== cf) { $('#mypwd-error').textContent = "New passwords don't match."; return; }
  $('#mypwd-save').disabled = true;
  const r = await window.api.changePassword(cur, pw);
  if (!r.ok) {
    $('#mypwd-save').disabled = false;
    $('#mypwd-error').textContent = r.error || 'Could not change your password.';
    return;
  }
  for (const id of ['#mypwd-current', '#mypwd-new', '#mypwd-confirm']) $(id).value = '';
  $('#mypwd-ok').classList.remove('hidden');
  setTimeout(closeMyPwd, 900);
}

// -- proxy settings --
// Shared status pill for Save + Test proxy. state: 'checking' | 'ok' | 'err' | '' (hidden).
function setSetStatus(state, text) {
  const el = $('#set-status');
  el.textContent = '';
  if (!state) { el.className = 'test-status'; el.hidden = true; return; }
  el.hidden = false;
  el.className = 'test-status badge badge-' + state;
  const icon = document.createElement('span');
  icon.className = state === 'checking' ? 'badge-spin' : 'dot2';
  el.appendChild(icon);
  el.appendChild(document.createTextNode(text));
}

const editingOtherTenant = () => isOwner() && Boolean(aviaryCtx.tenantId);

/** Header + status for the tenant whose Aviary is on screen. */
function renderAviaryHead(s) {
  const name = state.standalone
    ? 'this device'
    : (editingOtherTenant() ? aviaryCtx.tenantName : (s.tenantName || (state.user && state.user.tenantName) || ''));
  $('#aviary-tenant').textContent = name;
  $('#aviary-mark').textContent = (name[0] || 'A').toUpperCase();
  $('#aviary-mark').style.background = countryColor(name);
  $('#aviary-scope').textContent = state.standalone
    ? 'Stored on this device only.'
    : `Applies to every account in ${name}${typeof s.accountCount === 'number' ? ' (' + plural(s.accountCount, 'account') + ')' : ''}. Secrets are stored encrypted on the server.`;
  const configured = Boolean(s.username && s.hasPassword);
  const badge = $('#aviary-state');
  badge.className = 'badge ' + (configured ? 'badge-ok' : 'badge-err');
  badge.textContent = configured ? 'Set up' : 'Not set up';
  // A device-local build has no clients to lock.
  $('#set-globallock').closest('.toggle-row').classList.toggle('hidden', state.standalone);
  document.querySelector('#admin-settings .toggle-sub').classList.toggle('hidden', state.standalone);
}

async function loadSettings() {
  // The owner has no Aviary of its own — it always edits a chosen tenant's.
  if (isOwner() && !aviaryCtx.tenantId) { showSection('tenants'); return; }
  $('#aviary-back').classList.toggle('hidden', !editingOtherTenant());
  setSetStatus('');
  const r = editingOtherTenant()
    ? await window.api.owner.getTenantSettings(aviaryCtx.tenantId)
    : await window.api.admin.getSettings();
  if (!r.ok) { setSetStatus('err', r.error || 'Could not load'); return; }
  const s = r.data;
  renderAviaryHead(s);
  $('#set-username').value = s.username || '';
  $('#set-password').value = '';
  $('#set-password').placeholder = s.hasPassword ? '•••••• (unchanged)' : '';
  $('#set-endpoint').value = s.endpoint || 'gate.decodo.com:7000';
  $('#set-duration').value = s.sessionDuration || 30;
  $('#set-country').value = s.autoCountry || '';
  $('#set-city').value = s.autoCity || '';
  $('#set-datasaver').value = s.dataSaver || 'balanced';
  $('#set-globallock').checked = Boolean(s.globalLock);
  setSetStatus('');
}
async function saveAdminSettings() {
  const dto = {
    decodoUsername: $('#set-username').value.trim(),
    endpoint: $('#set-endpoint').value.trim(),
    sessionDuration: parseInt($('#set-duration').value, 10) || 30,
    autoCountry: $('#set-country').value.trim(),
    autoCity: $('#set-city').value.trim(),
    dataSaver: $('#set-datasaver').value,
    globalLock: $('#set-globallock').checked
  };
  const pw = $('#set-password').value;
  if (pw) dto.decodoPassword = pw;
  setSetStatus('checking', 'Saving…');
  const other = editingOtherTenant();
  const r = other
    ? await window.api.owner.updateTenantSettings(aviaryCtx.tenantId, dto)
    : await window.api.admin.updateSettings(dto);
  if (r.ok) {
    if (!other) state.hasProxy = true;
    $('#set-password').value = '';
    if (r.data && 'hasPassword' in r.data) {
      renderAviaryHead(r.data);
      $('#set-password').placeholder = r.data.hasPassword ? '•••••• (unchanged)' : '';
    }
    setSetStatus('ok', other ? `Saved — pushed to ${aviaryCtx.tenantName}` : 'Saved');
  } else setSetStatus('err', r.error || 'Save failed');
}
async function testProxy() {
  // Stored Ravens are never sent to this screen, and a test falls back only to
  // this account's OWN tenant secret — so the owner must type it to test a tenant.
  if (editingOtherTenant() && !$('#set-password').value) {
    setSetStatus('err', `Type Raven to test ${aviaryCtx.tenantName}'s Aviary`);
    return;
  }
  setSetStatus('checking', 'Testing…');
  const res = await window.api.proxyTest({
    username: $('#set-username').value.trim(),
    password: $('#set-password').value,
    endpoint: $('#set-endpoint').value.trim(),
    country: $('#set-country').value.trim()
  });
  if (res && res.ok) {
    setSetStatus('ok', `Valid · ${res.ip}${res.country ? ' · ' + res.country : ''}`);
  } else {
    setSetStatus('err', (res && res.error) || 'Test failed');
  }
}

// ---------- history (full-page) ----------
const histState = { mode: 'mine', userId: null, page: 1, q: '', pages: 1 };
let searchTimerH = null;

function openHistory() {
  if (state.standalone) return; // no backend history in standalone mode
  histState.mode = 'mine'; histState.userId = null; histState.page = 1; histState.q = '';
  $('#history-title').textContent = 'History';
  $('#hclear').classList.remove('hidden');
  $('#hsearch').value = '';
  $('#history-screen').classList.remove('hidden');
  window.api.setOverlay(true);
  loadHistory();
}
function openUserHistory(u) {
  histState.mode = 'admin'; histState.userId = u.id; histState.page = 1; histState.q = '';
  $('#history-title').textContent = `History — ${u.username}`;
  $('#hclear').classList.add('hidden');
  $('#hsearch').value = '';
  $('#history-screen').classList.remove('hidden');
  window.api.setOverlay(true);
  loadHistory();
}
function closeHistory() {
  $('#history-screen').classList.add('hidden');
  // keep the web view hidden if the admin console is still open behind it
  if ($('#admin-screen').classList.contains('hidden')) window.api.setOverlay(false);
}
async function loadHistory() {
  const box = $('#history-list');
  const params = { page: histState.page, limit: 50, q: histState.q };
  const r = histState.mode === 'admin'
    ? await window.api.admin.userHistory(histState.userId, params)
    : await window.api.history.listMine(params);
  box.innerHTML = '';
  if (!r.ok) { box.appendChild(el('div', { class: 'muted ut-empty', text: r.error || 'Could not load history' })); return; }
  const { items, total, page, pages } = r.data;
  histState.pages = pages;
  for (const h of items) {
    const deleted = !!h.deletedAt;
    const meta = el('div', { class: 'h-meta' }, [
      el('span', { class: 'h-time', text: new Date(h.visitedAt).toLocaleString() }),
      deleted ? el('span', { class: 'badge-status st-locked', text: 'deleted' }) : null
    ]);
    const row = el('div', { class: 'u-item h-item' + (deleted ? ' h-deleted' : '') }, [
      el('div', { class: 'h-main' }, [
        el('div', { class: 'h-title', text: h.title || h.url }),
        el('div', { class: 'h-url', text: h.url })
      ]),
      meta,
      histState.mode === 'mine' ? el('button', { class: 'mini-btn danger', text: 'Delete', onclick: () => deleteHist(h.id) }) : null
    ]);
    box.appendChild(row);
  }
  if (items.length === 0) box.appendChild(el('div', { class: 'muted ut-empty', text: 'No history yet.' }));
  $('#hpageinfo').textContent = `Page ${page} of ${pages} · ${total} visit${total === 1 ? '' : 's'}`;
  $('#hprev').disabled = page <= 1;
  $('#hnext').disabled = page >= pages;
}
async function deleteHist(id) {
  const r = await window.api.history.deleteMine(id);
  if (r.ok) loadHistory();
}
async function clearHist() {
  if (!confirm('Clear all your history from your view? (Your admin can still see it.)')) return;
  const r = await window.api.history.clearMine();
  if (r.ok) { histState.page = 1; loadHistory(); }
}

// ---------- audit log (admin) ----------
const AUDIT_LABELS = {
  LOGIN_SUCCESS: 'Login success', LOGIN_FAILURE: 'Login failure',
  USER_CREATE: 'User created', USER_UPDATE: 'User updated', USER_DELETE: 'User deleted',
  SETTINGS_UPDATE: 'Aviary updated', LOCK: 'Lock', UNLOCK: 'Unlock',
  LOCK_ALL: 'Lock all', UNLOCK_ALL: 'Unlock all', FORCE_LOGOUT: 'Force logout',
  TENANT_CREATE: 'Tenant created', ADMIN_CREATE_CLI: 'Account created (CLI)', PASSWORD_RESET_CLI: 'Password reset (CLI)',
  PASSWORD_CHANGE: 'Password changed', PASSWORD_CHANGE_FAILED: 'Password change refused',
  OWNER_CREATE_MIGRATION: 'Owner created (default)'
};
function auditTone(action) {
  if (action === 'LOGIN_SUCCESS' || action === 'TENANT_CREATE') return 'ok';
  if (action === 'LOGIN_FAILURE' || action === 'USER_DELETE' || action === 'PASSWORD_CHANGE_FAILED') return 'err';
  if (action === 'LOCK' || action === 'LOCK_ALL' || action === 'FORCE_LOGOUT') return 'warn';
  return 'neutral';
}
/** Owner: fill the tenant filter from the tenants list (kept in sync with the selection). */
async function syncAuditTenantFilter() {
  if (!isOwner()) return;
  if (!tenantsCache.length) {
    const r = await window.api.owner.listTenants();
    if (r.ok) tenantsCache = r.data || [];
  }
  const sel = $('#atenant');
  sel.innerHTML = '';
  sel.appendChild(el('option', { value: '', text: 'All tenants' }));
  for (const t of tenantsCache) sel.appendChild(el('option', { value: t.id, text: t.name }));
  sel.value = auditState.tenantId || '';
}

async function loadAudit() {
  const box = $('#audit-list');
  await syncAuditTenantFilter();
  const r = await window.api.admin.audit({
    page: auditState.page, limit: 50, q: auditState.q, action: auditState.action,
    tenantId: isOwner() ? auditState.tenantId : ''
  });
  box.innerHTML = '';
  if (!r.ok) { box.appendChild(el('div', { class: 'muted ut-empty', text: r.error || 'Could not load audit log' })); return; }
  const { items, total, page, pages } = r.data;
  auditState.pages = pages;
  const showTenant = isOwner();
  for (const a of items) {
    const row = el('div', { class: 'u-item a-item', title: 'Click for full details', onclick: () => openAuditDetail(a) }, [
      el('span', { class: 'a-badge a-' + auditTone(a.action), text: AUDIT_LABELS[a.action] || a.action }),
      el('div', { class: 'a-main' }, [
        el('div', { class: 'a-detail', text: a.detail || (a.action === 'LOGIN_SUCCESS' ? 'Signed in' : '—') }),
        el('div', { class: 'a-sub', text: `${a.actorName || 'unknown'}${a.ip ? ' · ' + a.ip : ''}` })
      ]),
      showTenant ? el('span', { class: 'pill pill-neutral', text: a.tenantName || 'owner' }) : null,
      el('span', { class: 'a-time', text: new Date(a.createdAt).toLocaleString() })
    ]);
    box.appendChild(row);
  }
  if (items.length === 0) box.appendChild(el('div', { class: 'muted ut-empty', text: 'No audit entries yet.' }));
  $('#apageinfo').textContent = `Page ${page} of ${pages} · ${total} event${total === 1 ? '' : 's'}`;
  $('#aprev').disabled = page <= 1;
  $('#anext').disabled = page >= pages;
}
function auditDetailRow(k, v) {
  if (v === undefined || v === null || v === '') return null;
  return el('div', { class: 'ad-row' }, [
    el('div', { class: 'ad-key', text: k }),
    el('div', { class: 'ad-val', text: String(v) })
  ]);
}
function openAuditDetail(a) {
  const body = $('#audit-detail-body');
  body.innerHTML = '';
  body.appendChild(el('div', { class: 'ad-badge-row' }, [
    el('span', { class: 'a-badge a-' + auditTone(a.action), text: AUDIT_LABELS[a.action] || a.action })
  ]));
  const rows = [
    ['When', new Date(a.createdAt).toLocaleString()],
    ['Tenant', a.tenantName || (isOwner() ? 'owner / system' : '')],
    ['Actor', a.actorName || 'unknown'],
    ['Actor ID', a.actorId],
    ['Target', a.targetType ? (a.targetType + (a.targetId ? ' · ' + a.targetId : '')) : ''],
    ['IP address', a.ip],
    ['Detail', a.detail],
    ['Raw action', a.action],
    ['Event ID', a.id]
  ];
  for (const [k, v] of rows) { const r = auditDetailRow(k, v); if (r) body.appendChild(r); }
  openModal('#audit-modal');
}

// ---------- wiring ----------
// ---------- auto-clicker ----------
let clickerPickPending = false;

async function openClicker() {
  const t = activeTab();
  if (!t) return;
  $('#clicker-tabname').textContent = t.title || t.location.label || 'This tab';
  $('#clicker-error').textContent = '';
  try {
    const s = await window.api.clicker.getSettings();
    $('#clicker-min').value = s.intervalMinMs / 1000;
    $('#clicker-max').value = s.intervalMaxMs / 1000;
    $('#clicker-count').value = s.maxClicks;
    $('#clicker-session').value = s.sessionMaxClicks;
  } catch (_e) {}
  refreshClickerUI(t);
  openModal('#clicker-modal');
}

function closeClicker() { closeModal('#clicker-modal'); }

function clickerOf(t) {
  return (t && t.clicker) || { hasTarget: false, hasSpin: false, advanceCount: 0, running: false, paused: false, done: 0, max: 0, sessionDone: 0 };
}

function refreshClickerUI(t) {
  if (!t) t = activeTab();
  const c = clickerOf(t);
  $('#clicker-spin').textContent = c.hasSpin ? 'Spin button set ✓' : 'Not set';
  $('#clicker-advances').textContent = c.advanceCount
    ? `${c.advanceCount} popup button${c.advanceCount === 1 ? '' : 's'} added`
    : 'None added';
  $('#clicker-clear').disabled = !c.hasTarget;
  const toggle = $('#clicker-toggle');
  toggle.classList.toggle('danger', c.running);
  if (c.running) { toggle.textContent = 'Stop'; toggle.disabled = false; }
  else if (c.paused) { toggle.textContent = 'Resume'; toggle.disabled = false; }
  else { toggle.textContent = 'Start clicking'; toggle.disabled = !c.hasSpin; }
  // Completed-spin totals: visible live and kept after the run stops.
  const last = $('#clicker-lastrun');
  if (last) {
    const done = c.done || 0;
    const session = c.sessionDone || 0;
    if (done > 0 || session > 0) {
      const verb = c.running ? 'So far' : 'Last run';
      last.textContent = `${verb}: ${done} spin${done === 1 ? '' : 's'} this tab · ${session} this session`;
      last.hidden = false;
    } else {
      last.hidden = true;
    }
  }
}

async function saveClickerFromInputs() {
  const minSec = parseFloat($('#clicker-min').value);
  const maxSec = parseFloat($('#clicker-max').value);
  const count = parseInt($('#clicker-count').value, 10);
  const session = parseInt($('#clicker-session').value, 10);
  const patch = {
    intervalMinMs: Math.round((Number.isFinite(minSec) ? minSec : 3) * 1000),
    intervalMaxMs: Math.round((Number.isFinite(maxSec) ? maxSec : 5) * 1000),
    maxClicks: Number.isFinite(count) ? count : 0,
    sessionMaxClicks: Number.isFinite(session) ? session : 0
  };
  try {
    const s = await window.api.clicker.saveSettings(patch);
    $('#clicker-min').value = s.intervalMinMs / 1000;
    $('#clicker-max').value = s.intervalMaxMs / 1000;
    $('#clicker-count').value = s.maxClicks;
    $('#clicker-session').value = s.sessionMaxClicks;
    return s;
  } catch (_e) { return null; }
}

async function pickClickerTarget(role) {
  const t = activeTab();
  if (!t) return;
  await saveClickerFromInputs();   // keep the pace/limit fields the user typed
  clickerPickPending = true;
  closeClicker();                  // reveal the page so the picker overlay sits on top
  await window.api.clicker.pick(t.id, role);
}

async function clearClickerTargets() {
  const t = activeTab();
  if (!t) return;
  await window.api.clicker.clearTargets(t.id);
  refreshClickerUI();
}

async function toggleClicker() {
  const t = activeTab();
  if (!t) return;
  $('#clicker-error').textContent = '';
  const c = clickerOf(t);
  if (c.running) {
    await window.api.clicker.stop(t.id);        // stop; modal stays open
  } else if (c.paused) {
    await window.api.clicker.resume(t.id);
    closeClicker();                             // HUD takes over
  } else {
    if (!c.hasSpin) { $('#clicker-error').textContent = 'Select the spin button first.'; return; }
    await saveClickerFromInputs();
    await window.api.clicker.start(t.id);
    closeClicker();                             // modal goes away; HUD shows progress
  }
}

function renderClickerButton() {
  const btn = $('#clicker-btn');
  const label = $('#clicker-btn-label');
  if (!btn) return;
  const c = clickerOf(activeTab());
  btn.classList.toggle('clicking', c.running);
  btn.classList.toggle('paused', c.paused);
  if (label) {
    label.textContent = c.paused
      ? 'Paused'
      : (c.running
          ? (c.max > 0 ? `Clicking ${c.done}/${c.max}` : `Clicking ${c.done}`)
          : (c.done > 0 ? `Done ${c.done}` : 'Auto-click'));
  }
  // Keep the completed-run totals on hover even after it stops.
  btn.title = c.done > 0
    ? `Last run: ${c.done} spin${c.done === 1 ? '' : 's'} this tab · ${c.sessionDone || c.done} this session`
    : '';
}

// ---------- grid view ----------
function pauseText(c) {
  return c.pauseReason === 'blind'
    ? "Paused — couldn't read the screen. Check the game, then Resume."
    : 'Paused — a popup it doesn\'t recognise (maybe deposit / insufficient funds). Check, then Resume.';
}

function clickerStatus(c) {
  if (c.paused) return { cls: 'paused', text: c.pauseReason === 'blind' ? "Paused · can't see" : 'Paused · popup' };
  if (c.running) return { cls: 'run', text: c.max > 0 ? `Clicking ${c.done}/${c.max}` : `Clicking ${c.done}` };
  if (c.done > 0) return { cls: 'done', text: `Done ${c.done}` };
  if (c.hasSpin) return { cls: 'ready', text: 'Ready' };
  return { cls: 'idle', text: 'Not set up' };
}

function gridBtn(label, cls, title, fn) {
  return el('button', { class: 'gt-btn ' + cls, title, text: label,
    onclick: (e) => { e.stopPropagation(); fn(); } });
}

function renderGrid() {
  const g = state.grid;
  const layer = $('#grid-layer');
  const btn = $('#grid-btn');
  if (btn) {
    btn.classList.toggle('on', g.on);
    btn.title = g.on ? 'Back to one tab at a time' : 'Show every tab at once (grid view)';
    $('#grid-btn-label').textContent = g.on ? 'Single view' : 'Grid';
    btn.disabled = !g.on && state.tabs.length === 0;
  }
  layer.classList.toggle('hidden', !g.on);
  // In grid view, hide the tab strip + identity bar so the grid gets the whole
  // area (and re-report bounds so the tiles grow into the reclaimed space).
  const wasGrid = document.body.classList.contains('grid-on');
  document.body.classList.toggle('grid-on', g.on);
  if (wasGrid !== g.on) reportBounds();
  if (!g.on) return;

  $('#grid-bar').style.height = g.bar + 'px';
  let running = 0, paused = 0, ready = 0;
  for (const t of state.tabs) {
    const c = clickerOf(t);
    if (c.running) running++;
    else if (c.paused) paused++;
    else if (c.hasSpin) ready++;
  }
  const parts = [plural(state.tabs.length, 'tab'), `${running} clicking`];
  if (paused) parts.push(`${paused} paused`);
  if (g.notShown) parts.push(`${g.notShown} not shown (still running)`);
  $('#grid-summary').textContent = parts.join(' · ');
  $('#grid-summary').classList.toggle('has-paused', paused > 0);
  $('#grid-startall').disabled = ready === 0;
  $('#grid-stopall').disabled = running + paused === 0;

  const wrap = $('#grid-tiles');
  wrap.innerHTML = '';
  for (const tile of g.tiles) {
    const t = findTab(tile.id);
    if (!t) continue;
    const c = clickerOf(t);
    const st = clickerStatus(c);
    const cc = t.location.direct ? null : t.location.country;
    const btns = [];
    if (c.paused) {
      btns.push(gridBtn('Resume', 'go', 'Resume clicking (check the game first)', () => window.api.clicker.resume(t.id)));
      btns.push(gridBtn('Stop', 'stop', 'Stop clicking', () => window.api.clicker.stop(t.id)));
    } else if (c.running) {
      btns.push(gridBtn('Stop', 'stop', 'Stop clicking', () => window.api.clicker.stop(t.id)));
    } else if (c.hasSpin) {
      btns.push(gridBtn('Start', 'go', 'Start auto-clicking this tab', () => window.api.clicker.start(t.id)));
    }
    btns.push(gridBtn('⤢', 'ghost', 'Open this tab full-size', () => window.api.grid.open(t.id)));
    btns.push(gridBtn('✕', 'x', 'Close this tab', () => window.api.closeTab(t.id)));
    const head = el('div', { class: 'gt-head', style: `height:${g.header}px`,
      title: c.paused ? pauseText(c) : (t.url || ''),
      onclick: () => window.api.activateTab(t.id),
      ondblclick: () => window.api.grid.open(t.id) }, [
      t.loading ? el('div', { class: 'spinner' }) : el('span', { class: 'dot', style: `background:${countryColor(cc)}` }),
      el('span', { class: 'gt-title', text: t.title || t.location.label || 'Tab' }),
      el('span', { class: 'gt-status ' + st.cls, text: st.text }),
      el('span', { class: 'gt-btns' }, btns)
    ]);
    const card = tile.card;
    wrap.appendChild(el('div', {
      class: 'grid-tile' + (t.id === state.activeId ? ' active' : '') + (c.paused ? ' paused' : '') + (c.running ? ' running' : ''),
      style: `left:${card.x}px;top:${card.y}px;width:${card.width}px;height:${card.height}px`
    }, [head, el('div', { class: 'gt-body' })]));
  }
}

function toggleGrid() {
  return window.api.grid.set(!state.grid.on).then((g) => { if (g) { state.grid = g; renderGrid(); } });
}

function wire() {
  $('#grid-btn').addEventListener('click', toggleGrid);
  $('#grid-exit').addEventListener('click', toggleGrid);
  $('#grid-startall').addEventListener('click', () => window.api.clicker.startAll());
  $('#grid-stopall').addEventListener('click', () => window.api.clicker.stopAll());
  $('#new-tab-btn').addEventListener('click', openNewTab);
  $('#empty-new-tab').addEventListener('click', openNewTab);
  $('#theme-btn').addEventListener('click', toggleTheme);
  $('#menu-btn').addEventListener('click', (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    window.api.showAppMenu({ x: r.left, y: r.bottom + 2 });
  });

  $('#back-btn').addEventListener('click', () => activeTab() && window.api.back(state.activeId));
  $('#forward-btn').addEventListener('click', () => activeTab() && window.api.forward(state.activeId));
  $('#reload-btn').addEventListener('click', () => activeTab() && window.api.reload(state.activeId));
  $('#rotate-btn').addEventListener('click', () => activeTab() && window.api.rotate(state.activeId));
  $('#checkip-btn').addEventListener('click', async () => {
    const t = activeTab(); if (!t) return;
    $('#idy-ip').textContent = 'IP: checking…';
    const res = await window.api.getExitIp(t.id);
    if (!res.ok) $('#idy-warn').textContent = '⚠ ' + res.error;
  });

  $('#address-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const val = $('#address').value.trim();
    const t = activeTab();
    if (t) window.api.navigate(t.id, val);
    else if (val) window.api.createTab({ location: { auto: true }, url: val });
    $('#address').blur();
  });

  // new tab
  $('#newtab-cancel').addEventListener('click', () => closeModal('#newtab-modal'));
  $('#newtab-create').addEventListener('click', createNewTab);
  $('#nt-direct').addEventListener('change', onDirectToggle);

  // admin console
  $('#admin-btn').addEventListener('click', () => openAdmin('users'));
  $('#admin-back').addEventListener('click', closeAdmin);
  $('#seg-users').addEventListener('click', () => showSection('users'));
  $('#seg-settings').addEventListener('click', () => showSection('settings'));
  $('#seg-audit').addEventListener('click', () => showSection('audit'));
  $('#ureload').addEventListener('click', loadUsers);
  $('#uprev').addEventListener('click', () => { if (adminState.page > 1) { adminState.page--; loadUsers(); } });
  $('#unext').addEventListener('click', () => { if (adminState.page < adminState.pages) { adminState.page++; loadUsers(); } });
  $('#usearch').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { adminState.q = e.target.value.trim(); adminState.page = 1; loadUsers(); }, 250);
  });
  $('#adduser-open').addEventListener('click', openAddUser);
  $('#adduser-cancel').addEventListener('click', closeAddUser);
  $('#nu-create').addEventListener('click', createUserFromForm);
  // tenants (owner)
  $('#seg-tenants').addEventListener('click', () => showSection('tenants'));
  $('#treload').addEventListener('click', loadTenants);
  $('#tsearch').addEventListener('input', (e) => { tenantFilter = e.target.value.trim(); renderTenants(); });
  $('#newtenant-open').addEventListener('click', openNewTenant);
  $('#newtenant-cancel').addEventListener('click', closeNewTenant);
  $('#newtenant-create').addEventListener('click', createTenantFromForm);
  $('#nt2-password').addEventListener('keydown', (e) => { if (e.key === 'Enter') createTenantFromForm(); });
  $('#tadmin-cancel').addEventListener('click', closeAddTenantAdmin);
  $('#tadmin-create').addEventListener('click', createTenantAdminFromForm);
  $('#ta-password').addEventListener('keydown', (e) => { if (e.key === 'Enter') createTenantAdminFromForm(); });
  $('#aviary-back').addEventListener('click', () => showSection('tenants'));
  $('#admin-mypwd').addEventListener('click', openMyPwd);
  $('#mypwd-cancel').addEventListener('click', closeMyPwd);
  $('#mypwd-save').addEventListener('click', saveMyPwd);
  $('#mypwd-confirm').addEventListener('keydown', (e) => { if (e.key === 'Enter') saveMyPwd(); });
  $('#atenant').addEventListener('change', (e) => { auditState.tenantId = e.target.value; auditState.page = 1; loadAudit(); });
  $('#set-test').addEventListener('click', testProxy);
  $('#admin-save').addEventListener('click', saveAdminSettings);
  // audit log
  $('#areload').addEventListener('click', loadAudit);
  $('#aprev').addEventListener('click', () => { if (auditState.page > 1) { auditState.page--; loadAudit(); } });
  $('#anext').addEventListener('click', () => { if (auditState.page < auditState.pages) { auditState.page++; loadAudit(); } });
  $('#afilter').addEventListener('change', (e) => { auditState.action = e.target.value; auditState.page = 1; loadAudit(); });
  $('#audit-detail-close').addEventListener('click', () => closeModal('#audit-modal'));
  $('#asearch').addEventListener('input', (e) => {
    clearTimeout(searchTimerA);
    searchTimerA = setTimeout(() => { auditState.q = e.target.value.trim(); auditState.page = 1; loadAudit(); }, 250);
  });
  $('#pwd-cancel').addEventListener('click', closePwd);
  $('#pwd-save').addEventListener('click', savePwd);
  // history
  $('#history-back').addEventListener('click', closeHistory);
  $('#hclear').addEventListener('click', clearHist);
  $('#hprev').addEventListener('click', () => { if (histState.page > 1) { histState.page--; loadHistory(); } });
  $('#hnext').addEventListener('click', () => { if (histState.page < histState.pages) { histState.page++; loadHistory(); } });
  $('#hsearch').addEventListener('input', (e) => {
    clearTimeout(searchTimerH);
    searchTimerH = setTimeout(() => { histState.q = e.target.value.trim(); histState.page = 1; loadHistory(); }, 250);
  });
  $('#pwd-new').addEventListener('keydown', (e) => { if (e.key === 'Enter') savePwd(); });
  $('#pwd-confirm').addEventListener('keydown', (e) => { if (e.key === 'Enter') savePwd(); });

  // auto-clicker
  $('#clicker-btn').addEventListener('click', openClicker);
  $('#clicker-close').addEventListener('click', closeClicker);
  $('#clicker-pick-spin').addEventListener('click', () => pickClickerTarget('spin'));
  $('#clicker-pick-advance').addEventListener('click', () => pickClickerTarget('advance'));
  $('#clicker-clear').addEventListener('click', clearClickerTargets);
  $('#clicker-toggle').addEventListener('click', toggleClicker);

  // login / lock
  $('#login-form').addEventListener('submit', submitLogin);
  $('#lock-logout').addEventListener('click', () => window.api.logout());

  // events from main
  window.api.on('tab:created', (t) => { upsertTab(t); renderTabs(); renderGrid(); });
  window.api.on('tab:updated', (t) => { upsertTab(t); renderTabs(); renderGrid(); if (t.id === state.activeId) renderActive(); });
  window.api.on('tab:closed', ({ id }) => { state.tabs = state.tabs.filter((t) => t.id !== id); renderTabs(); renderActive(); renderGrid(); });
  window.api.on('tab:activated', ({ id }) => {
    state.activeId = id;
    for (const t of state.tabs) t.active = (t.id === id);
    renderTabs(); renderActive(); renderGrid(); reportBounds();
  });
  window.api.on('grid:layout', (g) => { state.grid = g; renderGrid(); });

  window.api.on('menu:action', (action) => {
    if (action === 'newTab') openNewTab();
    else if (action === 'settings') openAdmin('settings');
    else if (action === 'users') openAdmin('users');
    else if (action === 'tenants') openAdmin('tenants');
    else if (action === 'changePassword') openMyPwd();
    else if (action === 'history') openHistory();
    else if (action === 'toggleTheme') toggleTheme();
    else if (action === 'focusAddress') { const a = $('#address'); a.focus(); a.select(); }
  });

  window.api.on('auth:required', () => {
    state.tabs = []; renderTabs(); renderActive();
    closeAdmin(); applyRole(); showLogin();
  });
  window.api.on('auth:changed', async ({ user }) => {
    state.user = user;
    hideLogin();
    await refreshAuth();
    applyRole();
    // Fresh session: forget console state from any previous account.
    aviaryCtx.tenantId = null; aviaryCtx.tenantName = '';
    auditState.tenantId = ''; tenantsCache = [];
    // The owner has no proxy and so no tabs — land straight in its console.
    if (isOwner()) openAdmin('tenants');
  });
  window.api.on('clicker:tick', ({ id, done, max, sessionDone, running, paused, pauseReason }) => {
    const t = findTab(id);
    if (t) { t.clicker = Object.assign(clickerOf(t), { done, max, sessionDone, running, paused, pauseReason: paused ? (pauseReason || 'popup') : null }); }
    if (id === state.activeId) {
      if (!$('#clicker-modal').classList.contains('hidden')) refreshClickerUI(t);
      renderClickerButton();
    }
    renderTabs(); // per-tab badges: background tabs click too
    renderGrid();
  });
  window.api.on('clicker:pickend', ({ id }) => {
    if (clickerPickPending && id === state.activeId) {
      clickerPickPending = false;
      openClicker();
    }
  });

  window.api.on('lock:required', () => showAdminLock());
  window.api.on('lock:cleared', () => hideAdminLock());
  window.api.on('settings:changed', () => { refreshAuth(); });

  const ro = new ResizeObserver(() => reportBounds());
  ro.observe($('#content-area'));
  window.addEventListener('resize', reportBounds);
}

async function init() {
  initTheme();
  wire();
  await refreshAuth();
  applyRole();
  if (!state.user) {
    showLogin();
  } else {
    hideLogin();
  }
  const s = await window.api.getState();
  state.tabs = s.tabs || [];
  state.activeId = s.activeId;
  if (s.locked) showAdminLock();
  try { state.grid = (await window.api.grid.get()) || state.grid; } catch (_e) {}
  renderTabs();
  renderActive();
  renderGrid();
  reportBounds();
}

window.addEventListener('DOMContentLoaded', init);
