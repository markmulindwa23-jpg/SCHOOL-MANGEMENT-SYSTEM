(function () {
'use strict';

/* ---------- helpers ---------- */
const $ = (sel, el = document) => el.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const state = { me: null, csrf: null, school: null, theme: null, fallbackName: 'School Management System', shown: null };
const money = (n) => `${state.school?.currency || 'UGX'} ${Number(n || 0).toLocaleString('en-US')}`;
const day = (s) => String(s || '').slice(0, 10);
const can = (p) => state.me?.type === 'school' && state.me.permissions.includes(p);
const statusName = { pending_approval: 'waiting for approval' };
const statusTag = (s) => {
  const cls = { active: 'ok', trial: 'wait', posted: 'ok', pending: 'wait', pending_approval: 'wait', approved: 'ok', suspended: 'bad', deactivated: 'bad', rejected: 'bad', reversed: 'bad', disabled: 'bad' }[s] || '';
  return `<span class="tag ${cls}">${esc(statusName[s] || s)}</span>`;
};
const methodName = { cash: 'Cash', bank: 'Bank', mtn_momo: 'MTN MoMo', airtel_money: 'Airtel Money', cheque: 'Cheque', other: 'Other' };

// Offline read cache. Data is partitioned by school/user and cleared on sign-out.
const OFFLINE_DB = 'school-management-offline-v1';
const OFFLINE_STORE = 'responses';
const OFFLINE_QUEUE_PREFIX = 'q:';
let offlinePartition = 'public';
let offlineDbPromise = null;
function openOfflineDb() {
  if (offlineDbPromise) return offlineDbPromise;
  offlineDbPromise = new Promise((resolve,reject)=>{
    if(!window.indexedDB || typeof window.indexedDB.open !== 'function') { offlineDbPromise = Promise.resolve(null); return resolve(null); }
    const req=indexedDB.open(OFFLINE_DB,2);
    req.onupgradeneeded=()=>{if(!req.result.objectStoreNames.contains(OFFLINE_STORE))req.result.createObjectStore(OFFLINE_STORE,{keyPath:'key'});};
    req.onsuccess=()=>{const db=req.result;db.onversionchange=()=>{db.close();offlineDbPromise=null;};resolve(db);};
    req.onerror=()=>{offlineDbPromise=null;reject(req.error);};
  });
  return offlineDbPromise;
}
function makeOperationId() {
  return 'op_' + (crypto.randomUUID ? crypto.randomUUID().replace(/-/g,'') : Date.now().toString(36)+Math.random().toString(36).slice(2));
}
async function queueOfflineWrite(method,path,body) {
  const replaySafe = ['/finance/receipts','/finance/expenses','/finance/charges','/school/attendance/bulk'].includes(path) || (path.startsWith('/school/academic/assessments/') && path.endsWith('/marks'));
  if (!state.me || state.me.type !== 'school' || method !== 'POST' || !replaySafe) return null;
  const operationId = body?._operationId || makeOperationId();
  const payload = { ...(body || {}), _operationId: operationId };
  const key = OFFLINE_QUEUE_PREFIX + offlinePartition + ':' + operationId;
  await offlinePut(key, { method, path, body: payload, operationId, queuedAt: Date.now(), partition: offlinePartition });
  document.body.classList.add('offline-mode');
  toast('Saved on this device. This operation will sync automatically when you reconnect.');
  updateConnectionStatus();
  return { queued: true, operationId };
}
async function pendingOfflineWrites() {
  const db=await openOfflineDb();
  if(!db) return [];
  return new Promise((resolve,reject)=>{
    const rows=[], q=db.transaction(OFFLINE_STORE,'readonly').objectStore(OFFLINE_STORE).openCursor();
    q.onsuccess=()=>{const c=q.result;if(!c)return;if(String(c.key).startsWith(OFFLINE_QUEUE_PREFIX+offlinePartition+':'))rows.push({key:c.key,...c.value});c.continue();};
    q.onerror=()=>reject(q.error);q.transaction.oncomplete=()=>resolve(rows.sort((a,b)=>a.queuedAt-b.queuedAt));
  });
}
async function deleteOfflineWrite(key) {
  const db=await openOfflineDb();
  if(!db) return;
  return new Promise((resolve,reject)=>{const tx=db.transaction(OFFLINE_STORE,'readwrite');tx.objectStore(OFFLINE_STORE).delete(key);tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);});
}
let offlineSyncRunning=false;
async function syncOfflineWrites() {
  if(offlineSyncRunning || !navigator.onLine || !state.me || state.me.type!=='school' || !state.csrf) return;
  offlineSyncRunning=true;
  try {
    const queue=await pendingOfflineWrites();
    let synced=0;
    for(const item of queue){
      if(!navigator.onLine || item.partition!==offlinePartition) break;
      try{
        const res=await fetch('/api'+item.path,{method:item.method,credentials:'same-origin',cache:'no-store',headers:{'content-type':'application/json','x-csrf-token':state.csrf,'x-idempotency-key':item.operationId},body:JSON.stringify(item.body)});
        const data=await res.json().catch(()=>({}));
        if(!res.ok){
          // A fee charge may already have been posted before the connection dropped.
          // Its school/student/term/fee-item unique constraint makes this a safe replay outcome.
          if(!(item.path==='/finance/charges' && res.status===409 && data.error==='This fee has already been charged for the term')){
            toast('A saved offline operation needs attention: '+(data.error||'server rejected it'),true);
            break;
          }
        }
        await deleteOfflineWrite(item.key); synced++;
      }catch(_){break;}
    }
    if(synced){await offlineInvalidatePartition();toast(synced+' saved offline operation'+(synced===1?'':'s')+' synchronised.');}
  } finally {offlineSyncRunning=false;updateConnectionStatus();}
}
async function offlineGet(key,maxAge=7*86400000) {
  const db=await openOfflineDb();
  if(!db) return null;
  return new Promise((resolve,reject)=>{
    const q=db.transaction(OFFLINE_STORE,'readonly').objectStore(OFFLINE_STORE).get(key);
    q.onsuccess=()=>{const row=q.result;resolve(row&&Date.now()-row.savedAt<maxAge?row.value:null);};
    q.onerror=()=>reject(q.error);
  });
}
async function offlinePut(key,value) {
  const db=await openOfflineDb();
  if(!db) return;
  return new Promise((resolve,reject)=>{
    const tx=db.transaction(OFFLINE_STORE,'readwrite');
    tx.objectStore(OFFLINE_STORE).put({key,value,savedAt:Date.now()});
    tx.oncomplete=()=>resolve();
    tx.onerror=()=>reject(tx.error);
  });
}
async function offlineInvalidatePartition() {
  try {
    const db=await openOfflineDb();
    if(!db) return;
    await new Promise((resolve,reject)=>{
      const tx=db.transaction(OFFLINE_STORE,'readwrite');
      const store=tx.objectStore(OFFLINE_STORE), req=store.openCursor();
      req.onsuccess=()=>{const cursor=req.result;if(!cursor)return;if(String(cursor.key).startsWith('p:'+offlinePartition+':'))cursor.delete();cursor.continue();};
      tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);
    });
  } catch (_) {}
}
async function offlineClear() {
  // Sign-out clears cached private records but preserves unsent operations.
  // They remain partitioned to the original account and sync only after that user signs back in.
  try{
    const db=await openOfflineDb();
    if(!db) return;
    await new Promise((resolve,reject)=>{
      const tx=db.transaction(OFFLINE_STORE,'readwrite'), store=tx.objectStore(OFFLINE_STORE), req=store.openCursor();
      req.onsuccess=()=>{const c=req.result;if(!c)return;if(!String(c.key).startsWith(OFFLINE_QUEUE_PREFIX))c.delete();c.continue();};
      tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);
    });
  }catch(_){}
}
function offlineKey(path){return 'p:'+offlinePartition+':'+path;}
async function cachedOfflineResponse(path){try{return await offlineGet(offlineKey(path));}catch(_){return null;}}
async function saveOfflineResponse(path,data){try{await offlinePut(offlineKey(path),data);}catch(_){/* storage unavailable or full */}}
let pendingApiRequests = 0;
function setApiBusy(delta) {
  pendingApiRequests = Math.max(0, pendingApiRequests + delta);
  document.body.classList.toggle('api-loading', pendingApiRequests > 0);
  const app = $('#app');
  if (app) app.setAttribute('aria-busy', pendingApiRequests > 0 ? 'true' : 'false');
}
async function api(method, path, body) {
  // Reuse very recent GET results for instant repeat navigation. Any successful
  // write invalidates this user's response cache so the next view is current.
  // Authentication identity must always be verified by the server. Never
  // serve /auth/me from the short-lived UI cache or persist it in IndexedDB.
  const cacheableGet = method === 'GET' && !path.startsWith('/auth/');
  const idempotentWrite = method === 'POST' && ['/finance/receipts','/finance/expenses','/finance/charges'].includes(path);
  if (idempotentWrite) body = { ...(body || {}), _operationId: body?._operationId || makeOperationId() };
  if (cacheableGet && navigator.onLine) {
    try { const recent = await offlineGet(offlineKey(path), 5000); if (recent !== null) return recent; } catch (_) {}
  }
  setApiBusy(1);
  try {
    let res;
    try { res = await fetch('/api' + path, { method, credentials:'same-origin', cache:'no-store', headers:{'content-type':'application/json',...(state.csrf?{'x-csrf-token':state.csrf}:{}),...(idempotentWrite?{'x-idempotency-key':body._operationId}:{})}, body:body?JSON.stringify(body):undefined }); }
    catch(networkError) {
      if(method==='GET'){const cached=await cachedOfflineResponse(path);if(cached!==null){document.body.classList.add('offline-mode');return cached;}}
      if(method!=='GET'){const queued=await queueOfflineWrite(method,path,body);if(queued)return queued;}
      throw new Error(method==='GET'?'Offline: this information has not been saved on this device yet.':'You are offline. This change has NOT been submitted. Reconnect and try again.');
    }
    let data=null;try{data=await res.json();}catch(e){}
    if(res.status===401&&state.me&&!path.includes('/login')){state.me=null;state.csrf=null;location.hash='#/login';}
    if(!res.ok)throw Object.assign(new Error((data&&data.error)||'Request failed'),{status:res.status});
    if(cacheableGet) saveOfflineResponse(path,data).catch(()=>{});
    else await offlineInvalidatePartition();
    return data;
  } finally {
    setApiBusy(-1);
  }
}
function toast(msg, bad) {
  const t = document.createElement('div');
  t.className = 'toast' + (bad ? ' bad' : ''); t.textContent = msg;
  $('#toasts').appendChild(t); setTimeout(() => t.remove(), bad ? 6000 : 3500);
}
const fail = (e) => toast(e.message, true);

function dialog(title, html, { wide = false, onMount } = {}) {
  const scrim = document.createElement('div');
  scrim.className = 'scrim';
  scrim.innerHTML = `<div class="dialog${wide ? ' wide' : ''}" role="dialog" aria-modal="true" aria-label="${esc(title)}"><h2>${esc(title)}</h2>${html}</div>`;
  const close = () => { scrim.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  scrim.addEventListener('mousedown', (e) => { if (e.target === scrim) close(); });
  document.body.appendChild(scrim);
  const first = $('input, select, textarea, button', scrim); if (first) first.focus();
  scrim.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', close));
  if (onMount) onMount(scrim, close);
  return { el: scrim, close };
}
const field = (label, name, attrs = '', hint = '') =>
  `<div class="field"><label for="f-${name}">${esc(label)}</label><input id="f-${name}" name="${name}" ${attrs}>${hint ? `<small>${esc(hint)}</small>` : ''}</div>`;
const select = (label, name, options, attrs = '') =>
  `<div class="field"><label for="f-${name}">${esc(label)}</label><select id="f-${name}" name="${name}" ${attrs}>${options.map((o) => `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join('')}</select></div>`;
const formData = (form) => {
  const data = {};
  // Query named controls directly: this works consistently in browsers and
  // embedded DOM implementations, even when form.elements is incomplete.
  for (const el of Array.from(form?.querySelectorAll('input[name], select[name], textarea[name]') || [])) {
    if (el.disabled || ['button','submit','reset','file'].includes(String(el.type).toLowerCase())) continue;
    if (['checkbox','radio'].includes(String(el.type).toLowerCase())) {
      if (!el.checked) continue;
      if (Object.prototype.hasOwnProperty.call(data, el.name)) data[el.name] = [].concat(data[el.name], el.value);
      else data[el.name] = el.value;
      continue;
    }
    if (el.tagName === 'SELECT' && el.multiple) { data[el.name] = Array.from(el.selectedOptions, option => option.value); continue; }
    data[el.name] = el.value;
  }
  return data;
};
const empty = (title, text) => `<div class="empty"><b>${esc(title)}</b>${esc(text)}</div>`;
function table(cols, rows, foot) {
  return `<div class="table-wrap"><table><thead><tr>${cols.map((c) => `<th class="${c.r ? 'r' : ''}">${esc(c.h)}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody>${foot || ''}</table></div>`;
}

/* ---------- appearance (theme) ---------- */
const DEFAULT_THEME = { name: '', tagline: '', mode: 'light', font: 'system', radius: 'soft', density: 'comfortable',
  // Keep the first paint identical to the platform's official server-side default.
  // This avoids a brief stale navy theme while the public branding request is in flight.
  primary: '#14795a', accent: '#d4782c', sidebar: '#ffffff', splashStyle: 'centered', splashSeconds: 1, splashBg: '#101713', logo: null,
  motto: '', loginTitle: '', loginHighlight: '', loginText: '', website: '', loginImage: null };
const FONT_STACKS = {
  system: '"IBM Plex Sans", "Segoe UI", system-ui, -apple-system, Arial, sans-serif',
  humanist: 'Optima, Candara, "Gill Sans", "Trebuchet MS", sans-serif',
  serif: '"Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif',
  rounded: 'ui-rounded, "Nunito", "Varela Round", "Trebuchet MS", sans-serif',
};
const RADII = { sharp: ['0px', '0px'], soft: ['6px', '10px'], round: ['12px', '18px'] };
const PRESETS = [
  { id: 'corporate-blue', label: 'Corporate Blue', t: { mode: 'light', primary: '#173b63', accent: '#15966b', sidebar: '#ffffff', splashBg: '#102b49' } },
  { id: 'midnight-professional', label: 'Midnight Professional', t: { mode: 'dark', primary: '#3b82f6', accent: '#10b981', sidebar: '#111827', splashBg: '#0b1220' } },
  { id: 'slate-teal', label: 'Slate & Teal', t: { mode: 'light', primary: '#334155', accent: '#0d9488', sidebar: '#ffffff', splashBg: '#263548' } },
  { id: 'indigo-executive', label: 'Indigo Executive', t: { mode: 'light', primary: '#4338ca', accent: '#818cf8', sidebar: '#ffffff', splashBg: '#27245c' } },
  { id: 'emerald-business', label: 'Emerald Business', t: { mode: 'light', primary: '#166534', accent: '#22a06b', sidebar: '#ffffff', splashBg: '#123b30' } },
  { id: 'warm-classic', label: 'Warm Classic', t: { mode: 'light', primary: '#78350f', accent: '#d97706', sidebar: '#ffffff', splashBg: '#4a2d1b' } },
  { id: 'minimalist-silver', label: 'Minimalist Silver', t: { mode: 'light', primary: '#334155', accent: '#64748b', sidebar: '#ffffff', splashBg: '#26313f' } },
  { id: 'royal-purple', label: 'Royal Purple', t: { mode: 'light', primary: '#6b21a8', accent: '#a855f7', sidebar: '#ffffff', splashBg: '#35164f' } },
  { id: 'ocean-cyan', label: 'Ocean Cyan', t: { mode: 'light', primary: '#164e63', accent: '#0891b2', sidebar: '#ffffff', splashBg: '#103b43' } },
  { id: 'graphite-luxury', label: 'Graphite Luxury', t: { mode: 'dark', primary: '#a1a1aa', accent: '#f59e0b', sidebar: '#18181b', splashBg: '#111113' } },
];
const HEXRE = /^#[0-9a-f]{6}$/i;
const rgb = (h) => { const n = parseInt(h.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; };
const toHex = (a) => '#' + a.map((v) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, '0')).join('');
const mix = (a, b, t) => { const x = rgb(a), y = rgb(b); return toHex(x.map((v, i) => v + (y[i] - v) * t)); };
const lum = (h) => { const c = rgb(h).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; };
const contrast = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
const inkOn = (bg) => (contrast(bg, '#ffffff') >= contrast(bg, '#111111') ? '#ffffff' : '#111111');
// Move a colour towards black (light mode) or white (dark mode) until it is readable on bg.
const fit = (c, bg, min, dark) => { let o = c; for (let i = 0; i < 24 && contrast(o, bg) < min; i++) o = mix(o, dark ? '#ffffff' : '#000000', 0.1); return o; };
const col = (v, d) => (typeof v === 'string' && HEXRE.test(v) ? v.toLowerCase() : d);
const pick = (v, list, d) => (list.includes(v) ? v : d);
const safePhoto = (v) => (typeof v === 'string' && v.length < 210000 && /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(v) ? v : null);
const safeSite = (v) => (typeof v === 'string' && /^https?:\/\/[A-Za-z0-9][^\s"'<>\\]{2,190}$/.test(v) ? v : '');
const txt = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');
const safeLogo = (v) => (typeof v === 'string' && /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(v) ? v : null);
const prefersDark = () => !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
const shownName = (t) => (t && t.name) || state.fallbackName || 'School Management System';

function cleanTheme(t) {
  t = t || {};
  const d = DEFAULT_THEME;
  return {
    name: typeof t.name === 'string' ? t.name.slice(0, 60) : '', tagline: typeof t.tagline === 'string' ? t.tagline.slice(0, 120) : '',
    mode: pick(t.mode, ['light', 'dark', 'auto'], d.mode), font: pick(t.font, Object.keys(FONT_STACKS), d.font),
    radius: pick(t.radius, Object.keys(RADII), d.radius), density: pick(t.density, ['compact', 'comfortable'], d.density),
    primary: col(t.primary, d.primary), accent: col(t.accent, d.accent), sidebar: col(t.sidebar, d.sidebar),
    splashStyle: pick(t.splashStyle, ['centered', 'corner', 'bar'], d.splashStyle),
    splashSeconds: pick(Number(t.splashSeconds), [0, 1, 2, 3, 5], d.splashSeconds), splashBg: col(t.splashBg, d.splashBg), logo: safeLogo(t.logo),
    loadingTitle: txt(t.loadingTitle, 80), loadingText: txt(t.loadingText, 160), loadingBg: col(t.loadingBg, '#101713'), loadingAccent: col(t.loadingAccent, '#4cc59a'),
    motto: txt(t.motto, 40), loginTitle: txt(t.loginTitle, 80), loginHighlight: txt(t.loginHighlight, 30), loginText: txt(t.loginText, 160), website: safeSite(t.website), loginImage: safePhoto(t.loginImage),
  };
}
function applyTheme(raw, updateSplash = true) {
  const base = cleanTheme(raw), prefs = getPrefs(), selectedPreset = PRESETS.find((x) => x.id === prefs.preset);
  const t = cleanTheme(selectedPreset ? { ...base, ...selectedPreset.t } : base), root = document.documentElement, set = (k, v) => root.style.setProperty(k, v);
  const mode = prefs.mode || t.mode, dark = mode === 'dark' || (mode === 'auto' && prefersDark()), glass = mode === 'glass';
  const official = t.primary === '#2457a7', navy = t.sidebar === '#142d4e';
  root.dataset.mode = dark ? 'dark' : 'light';
  root.dataset.surface = glass ? 'glass' : 'solid';
  // Exact official palette for the default colours; other colours get a derived, readable equivalent.
  const P = dark
    ? { ink: '#f1f5f9', muted: '#a8b6c9', line: '#2a3a50', panel: '#162338', soft: '#1c2b42', field: '#1c2b42', fieldLine: '#3a4d68', ground: '#0b1220', hover: '#1c2b42', secondary: '#1c2b42',
        ok: '#4fc593', okBg: '#12301f', okLine: '#2f6a47', okInk: '#7fdcb0', danger: '#ef7a7a', badBg: '#3a1c1f', badLine: '#7a3a3e', badInk: '#ff9a9a', warnBg: '#33280f', warnLine: '#6b5420', warnInk: '#f0cf84', infoBg: '#14263f', shadow: '0 1px 2px rgba(0,0,0,.4)' }
    : { ink: '#14201b', muted: '#5b6862', line: '#dfe4e2', panel: '#ffffff', soft: '#f3f5f4', field: '#ffffff', fieldLine: '#dfe4e2', ground: '#f3f5f4', hover: '#eef3f0', secondary: '#e1f0ea',
        ok: '#14795a', okBg: '#e1f0ea', okLine: '#b7d9c9', okInk: '#0e5b43', danger: '#c2402f', badBg: '#fbe9e6', badLine: '#edbcb4', badInk: '#9e3024', warnBg: '#fff4e5', warnLine: '#f0d1a8', warnInk: '#8a5a06', infoBg: '#eaf2fc', shadow: '0 1px 2px rgba(20,45,78,.06), 0 1px 1px rgba(20,45,78,.04)' };
  if (!official) { P.hover = mix(P.panel, t.primary, dark ? 0.2 : 0.1); P.secondary = P.hover; }
  // Dark mode with the colours of another palette: dark surfaces tinted from the menu colour.
  if (dark && !navy) { const b = t.sidebar; P.ground = mix(b, '#000000', 0.35); P.panel = mix(b, '#ffffff', 0.035); P.soft = P.field = P.secondary = P.hover = mix(b, '#ffffff', 0.08); P.line = mix(b, '#ffffff', 0.15); P.fieldLine = mix(b, '#ffffff', 0.25); }
  const action = fit(t.primary, P.panel, 4.5, dark);
  const link = fit(t.primary, P.panel, 4.5, dark);
  const side = dark ? (lum(t.sidebar) < 0.28 ? t.sidebar : mix(t.sidebar, '#101713', 0.78)) : t.sidebar;
  const onSide = inkOn(side), sideIsDark = lum(side) < 0.35;
  const sideMuted = fit(mix(onSide, side, 0.28), side, 4.5, sideIsDark);
  const sideIcon = fit(mix(onSide, side, 0.12), side, 3.2, sideIsDark);
  const navHover = mix(side, t.primary, sideIsDark ? 0.22 : 0.09);
  const navActive = mix(side, t.primary, sideIsDark ? 0.42 : 0.18);
  const onNavActive = fit(onSide, navActive, 4.5, sideIsDark);
  const vars = { '--ink': P.ink, '--muted': P.muted, '--line': P.line, '--panel': P.panel, '--soft': P.soft, '--field': P.field, '--field-line': P.fieldLine, '--ground': P.ground, '--hover': P.hover, '--secondary': P.secondary,
    '--brand': t.primary, '--accent': t.accent, '--action': action, '--action-hover': mix(action, dark ? '#ffffff' : '#000000', dark ? 0.12 : 0.2), '--on-action': inkOn(action), '--link': link,
    '--focus': fit(t.accent, P.ground, 3, dark), '--side': side, '--on-side': onSide,
    '--side-label': sideMuted, '--side-icon': sideIcon,
    '--nav-hover': navHover, '--nav-active': navActive, '--on-nav-active': onNavActive,
    '--ok': P.ok, '--ok-solid': '#16845b', '--ok-bg': P.okBg, '--ok-line': P.okLine, '--ok-ink': P.okInk, '--danger': P.danger, '--danger-solid': '#d64545', '--danger-hover': '#b93a3a',
    '--bad-bg': P.badBg, '--bad-line': P.badLine, '--bad-ink': P.badInk, '--warn': '#d99018', '--warn-bg': P.warnBg, '--warn-line': P.warnLine, '--warn-ink': P.warnInk, '--info': '#2878c7', '--info-bg': P.infoBg,
    '--fig-owe': official ? (dark ? '#e8a73a' : '#c27f0a') : fit(t.accent, P.panel, 3, dark), '--disabled': dark ? '#2f3f56' : '#cbd5e1', '--on-disabled': dark ? '#8193aa' : '#64748b', '--shadow': P.shadow,
    '--radius': RADII[t.radius][0], '--radius-lg': RADII[t.radius][1], '--cell-y': t.density === 'compact' ? '5px' : '9px', '--pad': t.density === 'compact' ? '12px' : '18px', '--font': FONT_STACKS[t.font],
    '--hero-accent': fit(t.accent, '#10151c', 3, true), '--splash-bg': t.splashBg, '--splash-ink': inkOn(t.splashBg), '--splash-accent': fit(t.accent, t.splashBg, 3, lum(t.splashBg) < 0.4), '--splash-secs': t.splashSeconds + 's' };
  for (const k in vars) set(k, vars[k]);
  state.shown = t;
  document.title = shownName(t);
  if (updateSplash) fillSplash(t);
  return t;
}
function fillSplash(t) {
  const s = $('#splash'); if (!s) return;
  s.dataset.style = t.splashStyle;
  s.style.setProperty('--splash-bg', t.splashBg);
  s.style.setProperty('--splash-ink', inkOn(t.splashBg));
  s.style.setProperty('--splash-accent', fit(t.accent, t.splashBg, 3, lum(t.splashBg) < 0.4));
  $('#splash-name', s).textContent = shownName(t);
  $('#splash-tag', s).textContent = t.tagline;
  const img = $('#splash-logo', s);
  img.src = t.logo || 'assets/scholarlink-logo.svg'; img.hidden = false;
}
const logoImg = (cls, fallback = true) => {
  const src = state.shown && state.shown.logo ? state.shown.logo : (fallback ? 'assets/scholarlink-logo.svg' : '');
  return src ? `<img class="${cls}" src="${esc(src)}" alt="Acadex">` : `<span class="${cls} logo-placeholder" aria-label="Acadex">SL</span>`;
};

// Show the splash for `seconds`, and keep it until `ready` settles. A click or key press dismisses it.
function playSplash(seconds, ready) {
  const s = $('#splash'); if (!s) return Promise.resolve();
  if (!seconds) { s.hidden = true; return Promise.resolve(); }
  s.hidden = false; s.classList.remove('out');
  return new Promise((resolve) => {
    let done = false;
    const end = () => {
      if (done) return; done = true;
      s.removeEventListener('click', end); document.removeEventListener('keydown', end);
      s.classList.add('out'); setTimeout(() => { s.hidden = true; s.classList.remove('out'); resolve(); }, 300);
    };
    s.addEventListener('click', end); document.addEventListener('keydown', end);
    Promise.all([new Promise((r) => setTimeout(r, seconds * 1000)), Promise.resolve(ready).catch(() => {})]).then(end);
  });
}
function showSystemLoader(raw) {
  const el = $('#system-loader'); if (!el) return;
  const t = cleanTheme(raw || state.theme || DEFAULT_THEME);
  el.style.setProperty('--loader-bg', t.loadingBg); el.style.setProperty('--loader-accent', t.loadingAccent);
  $('#system-loader-title').textContent = t.loadingTitle || shownName(t);
  $('#system-loader-text').textContent = t.loadingText || 'Preparing your school workspace…';
  const logo = $('#system-loader-logo');
  if (logo) { logo.src = t.logo || 'assets/scholarlink-logo.svg'; logo.hidden = false; }
  el.hidden = false; document.body.classList.add('system-loading');
}
function hideSystemLoader() { const el = $('#system-loader'); if (el) el.hidden = true; document.body.classList.remove('system-loading'); }
function readCache() { try { const c = JSON.parse(localStorage.getItem('sms.theme') || 'null'); return c && c.theme ? c : null; } catch (e) { return null; } }
function setTheme(res, remember, updateSplash = true) {
  state.theme = cleanTheme(res.theme); state.fallbackName = res.fallbackName || 'School Management System';
  applyTheme(state.theme, updateSplash);
  if (remember) { try { localStorage.setItem('sms.theme', JSON.stringify({ theme: state.theme, fallbackName: state.fallbackName })); } catch (e) { /* storage unavailable */ } }
}
async function loadPublicTheme() {
  try {
    // The public splash and login use the platform owner's published look.
    // A late response must never overwrite a signed-in school's own branding.
    const result = await api('GET', '/public/theme');
    if (!state.me) setTheme(result, true, true);
  } catch (e) { /* keep the neutral fallback look */ }
}
if (window.matchMedia) { try { window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { if (state.theme) applyTheme(state.shown || state.theme); }); } catch (e) { /* old browser */ } }

const ICONS = { droplet: 'M12 2.7C9.8 6 6 9.5 6 13.5a6 6 0 0 0 12 0c0-4-3.8-7.5-6-10.8zM9.5 14.5a2.5 2.5 0 0 0 2.5 2.5', grid: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z', users: 'M16 20v-1a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v1M10 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM20 20v-1a3.5 3.5 0 0 0-2.5-3.3M15.5 4.2a3.5 3.5 0 0 1 0 6.6',
  receipt: 'M6 3h12v18l-3-2-3 2-3-2-3 2zM9 8h6M9 12h6', plus: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 8v8M8 12h8', cash: 'M3 7h18v10H3zM12 14.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM6.5 10v4M17.5 10v4',
  list: 'M5 6h14M5 12h14M5 18h9', book: 'M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3zM5 17a3 3 0 0 1 3-3h11', scale: 'M12 4v16M7 20h10M5 8h14M5 8l-3 7h6zM19 8l-3 7h6z',
  shield: 'M12 3l7 3v5c0 5-3 8-7 10-4-2-7-5-7-10V6z', sliders: 'M4 7h10M18 7h2M4 17h2M10 17h10M14 5v4M6 15v4', palette: 'M12 3a9 9 0 1 0 0 18c1.5 0 2-1 2-2s-.7-1.6-.7-2.5.7-1.5 2.2-1.5H18a3 3 0 0 0 3-3 9 9 0 0 0-9-9zM7.5 11.5h.01M10 7.5h.01M15 8h.01',
  school: 'M3 21h18M5 21V9l7-5 7 5v12M10 21v-5h4v5', tag: 'M4 4h8l8 8-8 8-8-8zM8 8h.01', pulse: 'M3 12h4l3-8 4 16 3-8h4', heart: 'M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10z',
  user: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21a8 8 0 0 1 16 0', lock: 'M6 11h12v9H6zM8 11V8a4 4 0 0 1 8 0v3', eye: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
  sun: 'M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6 7 7M17 17l1.4 1.4M5.6 18.4 7 17M17 7l1.4-1.4', moon: 'M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z', auto: 'M12 3a9 9 0 1 0 0 18zM12 3v18',
  pleft: 'M4 5h16v14H4zM9 5v14', pright: 'M4 5h16v14H4zM15 5v14', ptop: 'M4 5h16v14H4zM4 10h16', pbottom: 'M4 5h16v14H4zM4 14h16', chev: 'M7 10l5 5 5-5', out: 'M12 20V8M7 13l5-5 5 5M5 4h14', chart: 'M4 20V10M10 20V4M16 20v-8M22 20H2', globe: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18', bell: 'M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4', help: 'M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 4M12 17h.01M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z' };
const icon = (n) => (ICONS[n] ? `<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="${ICONS[n]}"/></svg>` : '');

/* ---------- personal menu preferences (kept on this device only) ---------- */
function getPrefs() {
  // One-time reset: restore the original full-height left navigation for existing devices.
  // Keep the user's theme choice; only reset saved sidebar layout preferences.
  try {
    if (localStorage.getItem('sms.nav-layout-reset-v4') !== '1') {
      const saved = JSON.parse(localStorage.getItem('sms.prefs') || '{}') || {};
      localStorage.setItem('sms.prefs', JSON.stringify({ ...saved, pos: pick(saved.pos, ['left', 'right', 'top', 'bottom'], 'left'), align: pick(saved.align, ['start', 'middle', 'end'], 'start'), pinned: false, labels: false }));
      localStorage.setItem('sms.nav-layout-reset-v4', '1');
    }
  } catch (e) { /* storage unavailable */ }
  let p = {}; try { p = JSON.parse(localStorage.getItem('sms.prefs') || '{}') || {}; } catch (e) { p = {}; }
  return { pos: pick(p.pos, ['left', 'right', 'top', 'bottom'], 'left'), align: pick(p.align, ['start', 'middle', 'end'], 'middle'), pinned: p.pinned === true, labels: p.labels === true, mode: pick(p.mode, ['light', 'dark', 'glass', 'auto'], null), preset: PRESETS.some((x) => x.id === p.preset) ? p.preset : '' };
}
function setPref(k, v) {
  const p = { ...getPrefs(), [k]: v };
  if (k === 'preset') p.mode = null;
  try { localStorage.setItem('sms.prefs', JSON.stringify(p)); } catch (e) { /* storage unavailable */ }
  applyPrefs();
  if ((k === 'mode' || k === 'preset') && (state.theme || state.shown)) applyTheme(state.theme || state.shown);
}
function applyPrefs() {
  const sh = document.querySelector('.shell'); if (!sh) return;
  const p = getPrefs();
  sh.dataset.pos = p.pos; sh.dataset.align = p.align; sh.dataset.pin = p.pinned ? '1' : '0'; sh.dataset.labels = p.labels ? '1' : '0'; sh.dataset.slim = !p.labels || !p.pinned ? '1' : '0';
}
const effMode = () => getPrefs().mode || (state.shown && state.shown.mode) || 'light';
function modeButtons() {
  const cur = effMode();
  return [['light', 'sun', 'Light'], ['dark', 'moon', 'Dark'], ['glass', 'droplet', 'Glass'], ['auto', 'auto', 'Follow this device']]
    .map(([v, ic, l]) => `<button type="button" class="modebtn" data-pref="mode" data-val="${v}" aria-pressed="${cur === v}" aria-label="${l}" title="${l}">${icon(ic)}</button>`).join('');
}
function menuPanelHtml() {
  const p = getPrefs(), cur = effMode();
  const opt = (g, v, label, ic, on) => `<button type="button" class="opt" data-pref="${g}" data-val="${v}" aria-pressed="${on}">${ic ? icon(ic) : ''}<span>${label}</span></button>`;
  const me = state.me || {}, role = me.type === 'platform' ? 'Platform owner' : me.role || '';
  return `<div class="mp-head profile-card-head">${photoMarkup(me.photoData || me.photo_data, me.name, 'avatar profile-menu-avatar')}<div class="profile-menu-info"><b>${esc(me.name || '')}</b><small>${esc(role)}</small>${me.type === 'school' ? '<button type="button" class="profile-photo-action" id="profile-photo-change">Update profile photo</button>' : ''}</div></div>
    <h4>Appearance</h4><div class="opts four">${[['light', 'Light', 'sun'], ['dark', 'Dark', 'moon'], ['auto', 'Device', 'auto']].map(([v,l,ic]) => opt('mode',v,l,ic,cur===v)).join('')}</div>
    <h4>Navigation</h4>
    <div class="dock-options" role="group" aria-label="Navigation position">
      ${[['left','Left'],['right','Right']].map(([v,l]) => opt('pos',v,l,v==='left'?'pleft':'pright',p.pos===v)).join('')}
    </div>
    <div class="dock-options" role="group" aria-label="Navigation alignment">
      ${[['start','Top'],['middle','Middle'],['end','Bottom']].map(([v,l]) => opt('align',v,l,'',p.align===v)).join('')}
    </div>
    <label class="pref-check"><input type="checkbox" data-pref="labels" ${p.labels?'checked':''}> Show navigation labels</label>
    <label class="pref-check"><input type="checkbox" data-pref="pinned" ${p.pinned?'checked':''}> Keep navigation expanded</label>
    <button type="button" class="btn alt pin-menu-action" id="pin-toggle" aria-pressed="${p.pinned}">${icon('pin')}<span class="lbl">${p.pinned?'Pinned open':'Pin menu open'}</span></button>
    <h4>Colour themes</h4><div class="menu-presets">${PRESETS.map((x) => `<button type="button" class="menu-preset" data-pref="preset" data-val="${x.id}" aria-pressed="${p.preset === x.id}"><span class="menu-preset-swatches"><i style="background:${x.t.sidebar}"></i><i style="background:${x.t.primary}"></i><i style="background:${x.t.accent}"></i></span><span>${esc(x.label)}</span></button>`).join('')}</div>
    <p class="muted mp-note">Your navigation and appearance preferences are saved on this device. School branding and sign-in settings are managed separately.</p>
    <button class="btn alt" id="menu-logout" type="button">Sign out</button>`;
}
function fillMenuPanel() { const el = document.querySelector('#menu-panel'); if (el) el.innerHTML = menuPanelHtml(); }
async function openNotifications() {
  const panel = $('#notice-panel'); if (!panel) return;
  $('#help-panel').hidden = true; panel.hidden = false; panel.innerHTML = '<div class="tool-panel-head"><b>Notifications</b><button type="button" class="icon-close" data-tool-close="notice-panel">×</button></div><p class="muted">Checking items that need attention…</p>';
  const items = [];
  try {
    if (state.me.type === 'platform') {
      const st = await api('GET', '/platform/stats');
      if (st.byStatus?.pending) items.push({ title: 'School applications waiting', detail: `${st.byStatus.pending} school application(s) need review.`, href: '#/schools?status=pending' });
      if (st.expiringWithin14Days) items.push({ title: 'Subscriptions ending soon', detail: `${st.expiringWithin14Days} school subscription(s) end within 14 days.`, href: '#/schools' });
    } else {
      if (can('finance.read')) {
        const ex = await api('GET', '/finance/expenses?status=pending_approval');
        if (ex.pendingCount) items.push({ title: 'Expenses awaiting approval', detail: `${ex.pendingCount} request(s), totalling ${money(ex.pendingMinor)}, are waiting.`, href: '#/expenses?status=pending_approval' });
      }
      if (can('school.manage')) {
        const [cl, tr] = await Promise.all([api('GET', '/school/classes'), api('GET', '/school/academic/terms')]);
        if (!cl.classes.length) items.push({ title: 'School setup incomplete', detail: 'Add classes before admitting and organising students.', href: '#/setup' });
        if (!tr.terms.length) items.push({ title: 'Academic term not set', detail: 'Create an academic year and term to charge fees correctly.', href: '#/setup' });
      }
    }
  } catch (e) { items.push({ title: 'Could not load updates', detail: e.message, href: '' }); }
  let personal=[];
  if(state.me.type==='school'){
    try{personal=(await api('GET','/school/notifications')).notifications||[];}catch(e){items.push({title:'Personal notifications unavailable',detail:e.message,href:'#/announcements'});}
  }
  const actionContent=items.map(x => `<a class="notice-item" href="${x.href || '#'}"><b>${esc(x.title)}</b><span>${esc(x.detail)}</span></a>`).join('');
  const personalContent=personal.map(n=>`<button type="button" class="notice-item" data-notification-id="${n.id}" style="text-align:left;width:100%;background:transparent;border:0"><b>${esc(n.title)}${n.read_at?'':' · New'}</b><span>${esc(n.body||'')} · ${esc(n.created_at)}</span></button>`).join('');
  const content=actionContent+personalContent||'<div class="notice-empty"><b>You are all caught up</b><span>There are no outstanding action items at the moment.</span></div>';
  panel.innerHTML = `<div class="tool-panel-head"><b>Notifications</b><button type="button" class="icon-close" data-tool-close="notice-panel">×</button></div>${content}<p class="muted tool-footnote">School messages are delivered to your account. Refresh to check for updates.</p><button type="button" class="btn alt" id="notice-refresh">Refresh</button>`;
  const dot = $('#notice-dot'); if (dot) dot.hidden = !items.length&&!personal.some(n=>!n.read_at);
  panel.querySelectorAll('[data-notification-id]').forEach(btn=>btn.addEventListener('click',async()=>{try{await api('POST','/school/notifications/'+btn.dataset.notificationId+'/read',{});await openNotifications();}catch(e){toast(e.message,true);}}));
  $('#notice-refresh')?.addEventListener('click', openNotifications);
}
async function openHelp() {
  const panel = $('#help-panel'); if (!panel) return;
  $('#notice-panel').hidden = true; panel.hidden = false;
  const schoolUser = state.me?.type === 'school';
  panel.innerHTML = `<div class="tool-panel-head"><b>Acadex help desk</b><button type="button" class="icon-close" data-tool-close="help-panel">×</button></div>
    <p class="muted">Ask a question or send a request to your school team. You can also contact a colleague directly.</p>
    <form id="help-search"><input name="question" type="search" placeholder="For example: How do I issue a receipt?" aria-label="Ask Acadex for help"><button class="btn" type="submit">Ask</button></form>
    <div class="help-topics"><button type="button" data-help-topic="fees">Fees and receipts</button><button type="button" data-help-topic="cashbook">Cashbook</button><button type="button" data-help-topic="students">Student records</button><button type="button" data-help-topic="staff">Staff accounts</button><button type="button" data-help-topic="theme">Appearance</button></div>
    <div class="help-answer" id="help-answer">Hello ${esc((state.me?.name || '').split(' ')[0] || 'there')}. What would you like help with today?</div>
    ${schoolUser ? `<section class="help-contact-section"><h3>Report a problem</h3><p class="muted">Send a request to your school support team. You can follow its progress here.</p>
      <form id="help-ticket-form" class="help-ticket-form">
        <label>What is the problem about?<select name="category"><option value="technical">System or technical issue</option><option value="account">Account or sign-in</option><option value="finance">Fees or finance</option><option value="students">Student records</option><option value="academics">Classes or academics</option><option value="other">Something else</option></select></label>
        <label>Short subject<input name="subject" maxlength="120" required minlength="4" placeholder="e.g. Receipt is not printing"></label>
        <label>Describe what happened<textarea name="message" rows="3" maxlength="3000" required minlength="10" placeholder="Tell us what you were doing and what went wrong."></textarea></label>
        <button class="btn" type="submit">Send support request</button><p class="err" id="help-ticket-error" role="alert"></p>
      </form><div id="help-tickets" class="help-tickets"><p class="muted">Loading your requests…</p></div></section>
      <section class="help-contact-section"><h3>Talk to a person</h3><p class="muted">Choose a colleague. WhatsApp opens on your device when a phone number is available.</p><div id="help-contacts" class="help-contacts"><p class="muted">Loading your school support contacts…</p></div></section>` : '<p class="muted">School support requests and contacts are available inside a school workspace.</p>'}`;
  if (!schoolUser) return;
  const ticketHost = $('#help-tickets');
  try {
    const { tickets = [] } = await api('GET', '/school/support/tickets');
    if (ticketHost && panel.isConnected) ticketHost.innerHTML = tickets.length ? tickets.map(t => `<article class="help-ticket"><div class="help-ticket-top"><b>#${t.id} · ${esc(t.subject)}</b><span class="tag">${esc(t.status.replace('_',' '))}</span></div><small>${esc(t.category)} · ${esc(t.created_at)}</small><p>${esc(t.message)}</p>${t.staff_response ? `<div class="help-ticket-response"><b>School response${t.responded_by_name ? ' · '+esc(t.responded_by_name) : ''}</b><p>${esc(t.staff_response)}</p></div>` : ''}${state.me.perms?.includes('school.manage') ? `<div class="help-ticket-actions"><select data-ticket-status="${t.id}"><option value="open" ${t.status==='open'?'selected':''}>Open</option><option value="in_progress" ${t.status==='in_progress'?'selected':''}>In progress</option><option value="resolved" ${t.status==='resolved'?'selected':''}>Resolved</option><option value="closed" ${t.status==='closed'?'selected':''}>Closed</option></select><input data-ticket-response="${t.id}" maxlength="2000" placeholder="Optional response to staff"><button class="btn alt" data-ticket-save="${t.id}">Save</button></div>` : ''}</article>`).join('') : '<p class="muted">No support requests yet.</p>';
  } catch (e) { if (ticketHost) ticketHost.innerHTML = '<p class="muted">Your support requests could not be loaded.</p>'; }
  try {
    const { contacts = [] } = await api('GET', '/school/support/contacts');
    const host = $('#help-contacts'); if (!host || !panel.isConnected) return;
    host.innerHTML = contacts.length ? contacts.map(c => {
      const digits = String(c.phone || '').replace(/\\D/g, '');
      const wa = digits ? (digits.startsWith('0') ? '256' + digits.slice(1) : (digits.length === 9 ? '256' + digits : digits)) : '';
      return `<div class="help-contact"><span class="help-contact-avatar">${esc(String(c.full_name || '?').split(/\\s+/).slice(0,2).map(x=>x[0]||'').join('').toUpperCase())}</span><span class="help-contact-meta"><b>${esc(c.full_name)}</b><small>${esc(roleLabel(c.role))} · ${esc(c.phone || 'No phone number recorded')}</small></span>${wa ? `<a class="btn alt help-whatsapp" href="https://wa.me/${esc(wa)}?text=${encodeURIComponent('Hello ' + c.full_name + ', I need help with Acadex.')}" target="_blank" rel="noopener noreferrer">WhatsApp</a>` : ''}</div>`;
    }).join('') : '<p class="muted">No staff support contacts are available yet. Ask your Director to add staff phone numbers.</p>';
  } catch (e) { const host=$('#help-contacts'); if(host)host.innerHTML='<p class="muted">Support contacts could not be loaded. Please try again later.</p>'; }
}
function answerHelp(q) {
  const v = String(q || '').toLowerCase(); let answer = 'Try asking about school sign-in, fees, receipts, the cashbook, student ledgers, themes, navigation or staff accounts.';
  if (/school code|sign.?in|login|link/.test(v)) answer = 'Every school has its own school code. Share the school-specific sign-in link from School setup or the registration confirmation. The link fills in the school code automatically. Staff still use their own username and password.';
  else if (/receipt|payment|pay|overpay/.test(v)) answer = 'To issue a receipt, open New receipt, enter the payer, choose the payment method and cashbook, then add each student and the amount allocated to that student. Allocations must be positive whole amounts and must not exceed the student’s current outstanding balance. A receipt is posted only when the allocation total is valid.';
  else if (/fee|charge|term/.test(v)) answer = 'Open Charge fees, choose the class, academic term and fee item, then enter the fee amount per student. The system skips students already charged for that fee item in that term.';
  else if (/cashbook|cash book|bank book/.test(v)) answer = 'Open Cashbook. Choose Cash, Bank or Mobile Money, set an optional date range and view opening balance, receipts, payments and the running closing balance. Approved expenses appear as payments out.';
  else if (/ledger|student statement|statement/.test(v)) answer = 'Open Students, select a student and view the individual ledger. Charges increase the balance; receipts reduce it. The running balance is calculated from posted entries and reversals remain visible for audit.';
  else if (/theme|appearance|colour|color|dark|light/.test(v)) answer = 'Open Appearance to choose a preset or adjust colours, font, spacing and corners. Changes preview as you edit. Use Preview sign-in page and Preview splash screen before saving. Saved school branding applies to everyone in that school.';
  else if (/navigation|menu|sidebar|top|bottom|left|right/.test(v)) answer = 'Open your profile/menu control at the bottom of the navigation. You can pin the menu to the left, right, top or bottom, choose its alignment, keep it expanded or slim it down, and show or hide labels.';
  else if (/staff|teacher|user|permission|password/.test(v)) answer = 'Directors manage accounts under Staff and access. Create each person with their own username and temporary password, choose the correct role, and review permissions. Users should change temporary passwords at first sign-in.';
  const el = $('#help-answer'); if (el) el.textContent = answer;
}
function markModes() { const cur = effMode(); document.querySelectorAll('.modebtn').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.val === cur))); }

// Split sign-in page: photo and headline on one side, the form on the other.
function splitHtml(t, formHtml, linksHtml) {
  const head = t.loginTitle || 'Sign in to your account', hl = t.loginHighlight, k = hl ? head.indexOf(hl) : -1;
  const h = k < 0 ? esc(head) : `${esc(head.slice(0, k))}<em>${esc(hl)}</em>${esc(head.slice(k + hl.length))}`;
  return `<div id="lgx" class="lx"><section class="lx-art" data-img="${t.loginImage ? 1 : 0}"><div class="lx-show">${t.loginImage ? `<div class="lx-slide on" style="background-image:url('${esc(t.loginImage)}')"></div>` : ''}</div><div class="lx-shade"></div>
    <div class="lx-copy"><p class="lx-eyebrow">${esc(t.motto || 'YOUR SCHOOL, ONE WORKSPACE')}</p><h1>${h}</h1><p class="lx-lead">${esc(t.loginText || 'Manage school records, fees and communication in one secure place.')}</p><div class="lx-dots"><i class="on"></i></div></div></section>
    <section class="lx-pane signin"><div class="lx-themes modes">${modeButtons()}</div><div class="lx-form signin-in">${logoImg('logo')}<h2 class="lx-name">${esc(shownName(t))}</h2><p class="lx-sub">${esc(t.tagline || 'School management system')}</p>${formHtml}${linksHtml}</div></section></div>`;
}
const ifield = (ic, name, ph, attrs = '', extra = '') => `<div class="ifield"><label class="sr" for="f-${name}">${esc(ph)}</label>${icon(ic)}<input id="f-${name}" name="${name}" placeholder="${esc(ph)}" ${attrs}>${extra}</div>`;
const eyeBtn = '<button type="button" class="eye" data-eye aria-label="Show or hide the password" aria-pressed="false">' + '</button>';
const loginFormHtml = () => `<div class="login-intro"><span class="login-kicker">WELCOME BACK</span><h2>Sign in to continue</h2><p>Enter your school code and account details below.</p></div><form id="login" novalidate>
    ${ifield('school', 'schoolCode', 'School code', 'required autocomplete="organization" autocapitalize="characters"')}
    ${ifield('user', 'username', 'Username', 'required autocomplete="username" autocapitalize="none"')}
    ${ifield('lock', 'password', 'Password', 'type="password" required autocomplete="current-password"', eyeBtn.replace('></button>', `>${icon('eye')}</button>`))}
    <label class="check"><input type="checkbox" id="f-remember" name="remember"> <span>Remember me on this device</span></label>
    <button class="btn wide" type="submit">Sign in securely</button><p class="err" id="err" role="alert"></p></form>`;
const legalLinksHtml = () => '<div class="links legal"><a href="#/privacy">Privacy policy</a><a href="#/terms">Terms and conditions</a></div>';
const loginLinksHtml = (t, extra) => `<div class="login-links"><div class="login-links-primary links">${extra}${t.website ? `<a href="${esc(t.website)}" target="_blank" rel="noopener noreferrer">School website</a>` : ''}</div><div class="login-links-legal">${legalLinksHtml()}</div><p class="install-note">Install this system on your phone, tablet or computer using your browser’s Install or Add to Home Screen option.</p></div>`;

/* ---------- app-style navigation: collapsible groups and a sliding glow ---------- */
let navPrev = null;
function navClosed() { try { const v = JSON.parse(localStorage.getItem('sms.navclosed') || '[]'); return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []; } catch (e) { return []; } }
function saveNavClosed(list) { try { localStorage.setItem('sms.navclosed', JSON.stringify(list)); } catch (e) { /* storage unavailable */ } }
function navHtml(items, cur) {
  const closed = navClosed(); let out = '', grp = null;
  const flush = () => {
    if (!grp) return;
    if (grp.links.length <= 1) out += grp.links.join('');
    else { const open = grp.active || !closed.includes(grp.h); out += `<div class="grp${open ? '' : ' closed'}${grp.active ? ' active' : ''}" data-g="${esc(grp.h)}"><button type="button" class="gh" data-grp="${esc(grp.h)}" aria-expanded="${open}"><span class="lbl">${esc(grp.h)}</span>${icon('chev')}</button><div class="gi"><div>${grp.links.join('')}</div></div></div>`; }
    grp = null;
  };
  for (const i of items) {
    if (i.h) { flush(); grp = { h: i.h, links: [], active: false }; continue; }
    const on = cur === i.to || (i.to !== '/' && cur.startsWith(i.to + '/'));
    const l = `<a href="#${i.to}" title="${esc(i.label)}" ${on ? 'aria-current="page"' : ''}>${icon(i.i)}<span class="lbl">${esc(i.label)}</span></a>`;
    if (grp) { grp.links.push(l); if (on) grp.active = true; } else out += l;
  }
  flush();
  return `<span class="nav-ind off" aria-hidden="true"></span>${out}`;
}
function placeNavIndicator(animate) {
  const nav = document.querySelector('.side nav'); if (!nav) return;
  const ind = nav.querySelector('.nav-ind'), a = nav.querySelector('a[aria-current="page"]'); if (!ind) return;
  if (!a || !a.offsetParent || a.closest('.grp.closed') || !a.offsetWidth) { ind.classList.add('off'); return; }
  const to = { x: a.offsetLeft, y: a.offsetTop, w: a.offsetWidth, h: a.offsetHeight };
  if (animate && navPrev && ind.classList.contains('off')) { ind.classList.add('noanim'); ind.style.width = navPrev.w + 'px'; ind.style.height = navPrev.h + 'px'; ind.style.transform = `translate(${navPrev.x}px, ${navPrev.y}px)`; void ind.offsetWidth; ind.classList.remove('noanim'); }
  ind.classList.remove('off');
  ind.style.width = to.w + 'px'; ind.style.height = to.h + 'px'; ind.style.transform = `translate(${to.x}px, ${to.y}px)`;
  navPrev = to;
}
function settleNavIndicator() { const end = Date.now() + 420; const tick = () => { placeNavIndicator(false); if (Date.now() < end) requestAnimationFrame(tick); }; requestAnimationFrame(tick); }

function onUiClick(e) {
  const t = e.target; if (!t || !t.closest) return;
  const pinButton=t.closest('#pin-toggle'); if(pinButton){setPref('pinned', !getPrefs().pinned); syncPin(); fillMenuPanel(); return;}
  const calcKey=t.closest('[data-calc]'); if(calcKey){calcInput(calcKey.dataset.calc);return;}
  const mobileNav = t.closest('#nav-mobile-toggle');
  if (mobileNav) { const nav = document.querySelector('#top-main-nav'); if (nav) { const open = nav.classList.toggle('mobile-open'); mobileNav.setAttribute('aria-expanded', String(open)); mobileNav.setAttribute('aria-label', open ? 'Close navigation' : 'Open navigation'); } return; }
  const sideToggle = t.closest('#side-toggle');
  if (sideToggle) {
    const side = document.querySelector('.shell');
    if (side) {
      side.classList.remove('side-auto-hidden');
      side.classList.toggle('side-collapsed');
      sideToggle.setAttribute('aria-expanded', String(!side.classList.contains('side-collapsed')));
      sideToggle.setAttribute('aria-label', side.classList.contains('side-collapsed') ? 'Expand navigation' : 'Collapse navigation');
      sideToggle.textContent = side.classList.contains('side-collapsed') ? '›' : '‹';
      try { localStorage.setItem('sms.sidecollapsed', side.classList.contains('side-collapsed') ? '1' : '0'); } catch (err) { /* storage unavailable */ }
      requestAnimationFrame(() => placeNavIndicator(false));
    }
    return;
  }
  const gh = t.closest('.gh');
  if (gh) {
    const g = gh.parentElement, shut = !g.classList.contains('closed'); g.classList.toggle('closed', shut); gh.setAttribute('aria-expanded', String(!shut));
    const list = navClosed().filter((x) => x !== gh.dataset.grp); if (shut) list.push(gh.dataset.grp); saveNavClosed(list); settleNavIndicator(); return;
  }
  const notice = t.closest('#notice-open'); if (notice) { openNotifications(); return; }
  const help = t.closest('#help-open'); if (help) { openHelp(); return; }
  const closeTool = t.closest('[data-tool-close]'); if (closeTool) { const p = $('#' + closeTool.dataset.toolClose); if (p) p.hidden = true; return; }
  const pb = t.closest('button[data-pref]');
  if (pb) { setPref(pb.dataset.pref, pb.dataset.val); fillMenuPanel(); markModes(); return; }
  const eye = t.closest('[data-eye]');
  if (eye) { const inp = eye.parentElement.querySelector('input'), show = inp.type === 'password'; inp.type = show ? 'text' : 'password'; eye.setAttribute('aria-pressed', String(show)); return; }
  const profilePhoto = t.closest('#profile-photo-change');
  if (profilePhoto) { const panel = $('#menu-panel'); if (panel) panel.hidden = true; photoDialog('Your profile photo', '/school/users/' + state.me.id + '/photo'); return; }
  const panel = document.querySelector('#menu-panel'), open = t.closest('#menu-open');
  if (open && panel) { panel.hidden = !panel.hidden; open.setAttribute('aria-expanded', String(!panel.hidden)); return; }
  if (panel && !panel.hidden && !t.closest('#menu-panel')) { panel.hidden = true; const o = document.querySelector('#menu-open'); if (o) o.setAttribute('aria-expanded', 'false'); }
}
function initUi() {
  document.addEventListener('click', onUiClick);
  document.addEventListener('submit', async (e) => {
    if (e.target?.id === 'help-search') {
      e.preventDefault(); const question=formData(e.target).question, answer=$('#help-answer');
      if (state.me?.type !== 'school') { answerHelp(question); return; }
      if (answer) answer.textContent='Thinking through that…';
      const submit=e.target.querySelector('button[type="submit"]'); if(submit)submit.disabled=true;
      try { const result=await api('POST','/school/support/assistant',{message:question}); if(answer)answer.textContent=result.answer; }
      catch(ex) { answerHelp(question); if(answer && ex.status!==503) answer.textContent += ' (The AI assistant is unavailable right now; this is the built-in guide.)'; }
      finally { if(submit&&submit.isConnected)submit.disabled=false; }
      return;
    }
    if (e.target?.id === 'help-ticket-form') {
      e.preventDefault(); const form=e.target, err=$('#help-ticket-error');
      const submit=form.querySelector('button[type="submit"]'); if(submit)submit.disabled=true;
      if(err)err.textContent='';
      try { const d=formData(form); await api('POST','/school/support/tickets',d); form.reset(); toast('Your support request has been sent.'); await openHelp(); }
      catch(ex){if(err)err.textContent=ex.message||'Could not send the request.';}
      finally{if(submit&&submit.isConnected)submit.disabled=false;}
    }
  });
  document.addEventListener('click', async (e) => {
    const b=e.target.closest && e.target.closest('[data-ticket-save]');
    if(!b)return;
    const id=b.dataset.ticketSave, status=document.querySelector('[data-ticket-status="'+id+'"]')?.value;
    const response=document.querySelector('[data-ticket-response="'+id+'"]')?.value || '';
    b.disabled=true;
    try{await api('PATCH','/school/support/tickets/'+id,{status,response:response.trim()||null});toast('Support request updated.');await openHelp();}
    catch(ex){toast(ex.message||'Could not update the request.',true);b.disabled=false;}
  });
  document.addEventListener('click', (e) => { const b = e.target.closest && e.target.closest('[data-help-topic]'); if (b) answerHelp(b.dataset.helpTopic); });
  document.addEventListener('change', (e) => { const c = e.target.closest && e.target.closest('input[data-pref]'); if (c) setPref(c.dataset.pref, c.checked); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { const p = document.querySelector('#menu-panel'); if (p && !p.hidden) { p.hidden = true; const o = document.querySelector('#menu-open'); if (o) { o.setAttribute('aria-expanded', 'false'); o.focus(); } } } });
}

/* ---------- navigation ---------- */
const schoolNav = () => [
  { h: 'Overview' }, { to: '/', label: 'Dashboard', i: 'grid' }, { to: '/calculator', label: 'Calculator', i: 'calculator' },
  { h: 'People' }, { to: '/announcements', label: 'Announcements', i: 'megaphone' }, { to: '/exports', label: 'Data exports', p: 'students.read', i: 'download' }, { to: '/calendar', label: 'School calendar', i: 'calendar-days' }, { to: '/students', label: 'Students', p: 'students.read', i: 'users' }, { to: '/attendance', label: 'Daily attendance', p: 'academics.read', i: 'check' }, { to: '/marks', label: 'Marks and assessments', p: 'academics.read', i: 'chart' }, { to: '/reports', label: 'Report cards', p: 'academics.read', i: 'file' }, { to: '/teacher-assignments', label: 'Teaching assignments', p: 'users.manage', i: 'clipboard' }, { to: '/timetable', label: 'Class timetable', p: 'academics.read', i: 'calendar' }, { to: '/library', label: 'Library', p: 'library.read', i: 'book-open' }, { to: '/inventory', label: 'Inventory', p: 'inventory.read', i: 'boxes' }, { to: '/transport', label: 'Transport', p: 'transport.read', i: 'bus' }, { to: '/family', label: 'My children', p: 'portal.family', i: 'heart' },
  { h: 'Fees' }, { to: '/receipts/new', label: 'New receipt', p: 'finance.receipt', i: 'plus' }, { to: '/receipts', label: 'Receipts', p: 'finance.read', i: 'receipt' },
  { to: '/charges', label: 'Charge fees', p: 'finance.journal', i: 'cash' }, { to: '/outstanding', label: 'Outstanding balances', p: 'finance.read', i: 'list' },
  { h: 'Books' }, { to: '/cashbook', label: 'Cashbook', p: 'finance.read', i: 'book' }, { to: '/expenses', label: 'Expenses', p: 'finance.read', i: 'out' }, { to: '/trial-balance', label: 'Trial balance', p: 'finance.read', i: 'scale' }, { to: '/statements', label: 'Financial statements', p: 'finance.read', i: 'chart' },
  { h: 'Administration' }, { to: '/staff', label: 'Staff and access', p: 'users.manage', i: 'shield' }, { to: '/setup', label: 'School setup', p: 'school.manage', i: 'sliders' }, { to: '/appearance', label: 'Appearance', p: 'school.manage', i: 'palette' },
].filter((i) => i.h || !i.p || can(i.p));
const platformNav = () => [
  { to: '/', label: 'Overview', i: 'grid' }, { to: '/calculator', label: 'Calculator', i: 'calculator' }, { to: '/schools', label: 'Schools', i: 'school' }, { to: '/plans', label: 'Plans and prices', i: 'tag' }, { to: '/activity', label: 'Activity log', i: 'pulse' }, { to: '/appearance', label: 'Appearance', i: 'palette' },
];
ICONS.calculator = 'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM7 7h10M7 12h2m3 0h2m3 0h0M7 16h2m3 0h2m3 0h0'; ICONS.pin = 'M12 17v5M9 3h6l-1 7 3 3v2H7v-2l3-3z'; ICONS.search = 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-4-4'; ICONS.more = 'M5 12h.01M12 12h.01M19 12h.01';
/* ---------- phone tab bar and page search ---------- */
function tabBarHtml(items, cur) {
  const links = items.filter((i) => !i.h).slice(0, 4).map((i) => {
    const on = cur === i.to || (i.to !== '/' && cur.startsWith(i.to + '/'));
    return `<a href="#${i.to}" ${on ? 'aria-current="page"' : ''}>${icon(i.i)}<span>${esc(i.label)}</span></a>`;
  }).join('');
  return `<nav class="tabbar" aria-label="Quick links">${links}<button type="button" id="qs-more">${icon('more')}<span>More</span></button></nav>`;
}
function closeSearch() { const o = document.querySelector('#qs'); if (o) o.remove(); }
function openSearch() {
  closeSearch();
  const seen = new Set(), pages = [...document.querySelectorAll('.side nav a')].map((a) => ({ href: a.getAttribute('href'), label: a.textContent.trim(), ic: a.querySelector('svg') ? a.querySelector('svg').outerHTML : '' }))
    .filter((x) => x.href && !seen.has(x.href) && seen.add(x.href));
  const o = document.createElement('div'); o.id = 'qs';
  o.innerHTML = '<div class="qs-box" role="dialog" aria-modal="true" aria-label="Find a page"><input id="qs-in" type="search" placeholder="Find a page" autocomplete="off" aria-label="Find a page"><ul id="qs-list"></ul></div>';
  document.body.appendChild(o);
  const input = o.querySelector('#qs-in'), list = o.querySelector('#qs-list'); let sel = 0, shown = pages;
  const draw = () => {
    const q = input.value.trim().toLowerCase();
    shown = q ? pages.filter((x) => x.label.toLowerCase().includes(q)) : pages; sel = Math.min(sel, Math.max(shown.length - 1, 0));
    list.innerHTML = shown.length ? shown.map((x, n) => `<li><a href="${esc(x.href)}" class="${n === sel ? 'sel' : ''}">${x.ic}<span>${esc(x.label)}</span></a></li>`).join('') : '<li class="none">No page matches that.</li>';
  };
  input.addEventListener('input', () => { sel = 0; draw(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); if (shown.length) { sel = (sel + (e.key === 'ArrowDown' ? 1 : shown.length - 1)) % shown.length; draw(); const a = list.querySelector('a.sel'); if (a && a.scrollIntoView) a.scrollIntoView({ block: 'nearest' }); } }
    else if (e.key === 'Enter' && shown[sel]) { e.preventDefault(); location.hash = shown[sel].href; closeSearch(); }
  });
  o.addEventListener('click', (e) => { if (e.target === o || e.target.closest('#qs-list a')) closeSearch(); });
  draw(); input.focus();
}
document.addEventListener('click', (e) => { if (e.target.closest && e.target.closest('#qs-open, #qs-more')) openSearch(); });
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { closeSearch(); return; }
  if (!document.querySelector('.shell')) return;
  const t = e.target, typing = t && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable);
  if (((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') || (e.key === '/' && !typing && !e.ctrlKey && !e.metaKey)) { e.preventDefault(); openSearch(); }
});

/* ---------- pin button and drag-to-move handle ---------- */
function syncPin() { const b = document.querySelector('#pin-toggle'); if (!b) return; const on = getPrefs().pinned; b.setAttribute('aria-pressed', String(on)); const l = b.querySelector('.lbl'); if (l) l.textContent = on ? 'Pinned open' : 'Pin menu open'; }

document.addEventListener('pointerdown', (e) => {
  const g = e.target.closest && e.target.closest('#side-grip'); if (!g) return;
  e.preventDefault(); g.setPointerCapture(e.pointerId); g.classList.add('drag');
  const up = (ev) => {
    g.classList.remove('drag'); g.removeEventListener('pointerup', up);
    const x = ev.clientX / window.innerWidth, y = ev.clientY / window.innerHeight;
    const pos = x < 0.5 ? 'left' : 'right', f = y;
    setPref('pos', pos); setPref('align', f < 0.33 ? 'start' : f > 0.66 ? 'end' : 'middle'); fillMenuPanel();
  };
  g.addEventListener('pointerup', up);
});
function sparkSvg(vals) {
  const w = 120, h = 32, max = Math.max(1, ...vals), step = vals.length > 1 ? w / (vals.length - 1) : w;
  const pts = vals.map((v, i) => [Math.round(i * step), Math.round(h - 3 - (v / max) * (h - 6))]);
  const line = pts.map((p, i) => (i ? 'L' : 'M') + p[0] + ' ' + p[1]).join(' ');
  return `<svg class="spark" viewBox="0 0 ${w} ${h}" aria-hidden="true"><path d="${line} L${w} ${h} L0 ${h}Z" class="sa"/><path d="${line}" class="sl"/></svg>`;
}

function shell(inner) {
  const platform = state.me.type === 'platform';
  const items = platform ? platformNav() : schoolNav();
  const cur = currentPath();
  const links = navHtml(items, cur);
  $('#app').innerHTML = `<div class="shell reference-shell">
    <div class="offline-notice" id="offline-notice" role="status" hidden>Offline mode: showing previously saved school information. Changes cannot be submitted until you reconnect.</div>
    <header class="reference-topbar" aria-label="System header">
      <div class="org">
        <a class="org-brand" href="#/" aria-label="Go to dashboard">${logoImg('logo', false)}<span class="t"><b>${esc(shownName(state.shown))}</b><small>${esc(platform ? 'Platform workspace' : (state.school?.name || 'School workspace'))}</small></span></a>
      </div>
      <div class="reference-search"><button type="button" id="qs-open" aria-label="Search pages" title="Search pages">${icon('search')}</button><span>Search anything</span><kbd>Ctrl K</kbd></div>
      <button type="button" class="top-mobile-toggle" id="nav-mobile-toggle" aria-expanded="false" aria-controls="top-main-nav" aria-label="Open navigation">☰</button>
      <div class="top-actions">
        <button type="button" class="top-action" id="notice-open" title="Notifications" aria-label="Notifications">${icon('bell')}<span class="notice-dot" id="notice-dot" hidden></span></button>
        <button type="button" class="top-action" id="help-open" title="Help centre" aria-label="Help centre">${icon('help')}</button>
        <button type="button" class="btn alt top-signout" id="logout" title="Sign out of Acadex"><span>Sign out</span></button>
        <button type="button" class="top-user" id="menu-open" aria-haspopup="dialog" aria-expanded="false" title="Account, appearance and sign out">${photoMarkup(state.me.photoData || state.me.photo_data, state.me.name, 'avatar')}<span class="top-user-label"><b>${esc(state.me.name)}</b><small>${esc(platform ? 'Platform owner' : state.me.role)}</small></span><span aria-hidden="true">⌄</span></button>
      </div>
    </header>
    <aside class="side reference-side" aria-label="Main navigation">
      <button type="button" id="side-grip" class="side-grip" aria-label="Drag to move navigation" title="Drag to move navigation">⠿</button>
      <div class="reference-menu-caption">Menu <span aria-hidden="true">⌄</span></div>
      <nav id="top-main-nav" aria-label="Main navigation">${links}</nav>
      <div class="reference-side-foot"><span class="reference-foot-icon">${icon('school')}</span><b>${esc(platform ? 'Platform workspace' : (state.school?.name || 'School workspace'))}</b><small>School management system</small></div>
    </aside>
    <div class="tabbar-wrap">${tabBarHtml(items, cur)}</div><main id="main" tabindex="-1">${inner}<p class="legal-foot"><a href="#/privacy">Privacy policy</a><a href="#/terms">Terms and conditions</a></p></main>
    <div class="menu-panel" id="menu-panel" role="dialog" aria-label="Account and appearance settings" hidden></div>
    <section class="tool-panel" id="notice-panel" role="dialog" aria-label="Notifications" hidden></section>
    <section class="tool-panel help-panel" id="help-panel" role="dialog" aria-label="Help centre" hidden></section>
  </div>`;
  updateConnectionStatus();
  applyPrefs(); fillMenuPanel();
  const nav = $('#top-main-nav');
  if (nav && window.ResizeObserver) new ResizeObserver(() => placeNavIndicator(false)).observe(nav);
  requestAnimationFrame(() => placeNavIndicator(false));
}
async function doLogout(){try{await api('POST','/auth/logout');}catch(e){}await offlineClear();state.me=null;state.csrf=null;state.school=null;offlinePartition='public';document.body.classList.remove('offline-mode');location.hash='#/login';render();}
document.addEventListener('click', (e) => { if (e.target.closest && e.target.closest('#logout, #menu-logout')) doLogout(); });
const currentPath = () => (location.hash.replace(/^#/, '') || '/').split('?')[0];
const query = () => new URLSearchParams((location.hash.split('?')[1]) || '');
const pageHead = (title, sub, actions = '') => `<div class="head"><div><h1>${esc(title)}</h1>${sub ? `<p>${esc(sub)}</p>` : ''}</div><div class="actions">${actions}</div></div>`;

/* ---------- public pages ---------- */
function authPage(title, sub, body, wide) {
  $('#app').innerHTML = `<div class="auth"><div class="box${wide ? ' wide' : ''}">${logoImg('logo')}<h1>${esc(title)}</h1><p class="sub">${esc(sub)}</p>${body}${legalLinksHtml()}</div></div>`;
}
function splitPage(formHtml, linksHtml) {
  const t = state.shown || cleanTheme(DEFAULT_THEME);
  $('#app').innerHTML = splitHtml(t, formHtml, linksHtml);
}
function loginPage() {
  splitPage(loginFormHtml(), loginLinksHtml(state.shown || cleanTheme(DEFAULT_THEME), '<a href="#/forgot">Forgotten password?</a><a href="#/register">Register your school</a><a href="#/platform-login">Platform owner</a>'));
  const user = $('#f-username');
  try {
    const code = $('#f-schoolCode');
    const linkedCode = new URLSearchParams(location.search).get('school');
    const remembered = localStorage.getItem('sms.code');
    if (linkedCode) code.value = linkedCode.toUpperCase(); else if (remembered && !code.value) code.value = remembered;
    const u = localStorage.getItem('sms.user'); if (u) { user.value = u; $('#f-remember').checked = true; }
  } catch (err) { /* storage unavailable */ }
  $('#login').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      // Read the three credential controls explicitly. This avoids browser/FormData
      // edge cases where a synthetic or autofilled submit omits named controls.
      const d = {
        schoolCode: String($('#f-schoolCode')?.value || '').trim().toUpperCase(),
        username: String($('#f-username')?.value || '').trim(),
        password: String($('#f-password')?.value || '')
      };
      const remember = !!$('#f-remember')?.checked;
      if (!d.schoolCode || !d.username || !d.password) throw new Error('Enter your school code, username and password.');
      const r = await api('POST', '/auth/login', d);
      try { localStorage.setItem('sms.code', String(d.schoolCode).trim().toUpperCase()); if (remember) localStorage.setItem('sms.user', String(d.username).trim()); else localStorage.removeItem('sms.user'); } catch (err) { /* storage unavailable */ }
      state.csrf = r.csrfToken;
      await boot(++bootGeneration);
      if (!state.me) { const failure = state.sessionCheckError; throw new Error('Your password was accepted, but the server did not confirm the sign-in session' + (failure?.status ? ' (HTTP ' + failure.status + ')' : '') + (failure?.message ? ': ' + failure.message : '. Please try again.')); }
      // Always open the Director/staff workspace at the dashboard after a successful sign-in.
      // Calling render explicitly also handles the case where the browser hash is already '#/'.
      location.hash = '#/';
      await render();
      if (r.mustChangePassword) changePasswordDialog(true);
    } catch (err) { $('#err').textContent = err.message || 'Sign-in could not be completed. Please try again.'; }
  });
}
function platformLoginPage() {
  splitPage(`<form id="plogin" novalidate>
      ${ifield('user', 'email', 'Email', 'type="email" required autocomplete="username"')}
      ${ifield('lock', 'password', 'Password', 'type="password" required autocomplete="current-password"', eyeBtn.replace('></button>', `>${icon('eye')}</button>`))}
      <button class="btn wide" type="submit">Login</button><p class="err" id="err" role="alert"></p></form>`, '<div class="links"><a href="#/login">Back to school sign in</a></div>');
  $('#plogin').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const credentials = { email: String($('#f-email')?.value || '').trim(), password: String($('#f-password')?.value || '') };
      if (!credentials.email || !credentials.password) throw new Error('Enter your email and password.');
      const r = await api('POST', '/auth/platform/login', credentials);
      state.csrf = r.csrfToken; await boot(++bootGeneration);
      if (!state.me) throw new Error('Your password was accepted, but the sign-in session could not be confirmed. Please refresh and try again.');
      location.hash = '#/'; await render();
    }
    catch (err) { $('#err').textContent = err.message; }
  });
}
function forgotPage() {
  authPage('Forgotten password', 'Passwords are reset by your school.', `<p>Ask your school's Director (or the school office) to reset your password from <b>Staff and access</b>. They will give you a temporary password, and you will choose your own when you sign in.</p><p class="muted">Directors who are locked out can contact the platform owner.</p><div class="links"><a href="#/login">Back to sign in</a></div>`);
}
/* ---------- privacy policy and terms (public pages) ---------- */
// Operator details shown on the privacy and terms pages. When blank, the pages tell people to contact their school office.
const LEGAL = { operator: 'Marcvex', email: 'markmulindwa23@gmail.com', updated: 'December 2026' };
const contactLine = () => (LEGAL.operator || LEGAL.email
  ? `<p>The system is run by ${esc(LEGAL.operator || 'the platform operator')}${LEGAL.email ? `. You can write to <a href="mailto:${esc(LEGAL.email)}">${esc(LEGAL.email)}</a>` : ''}.</p>`
  : '<p>For anything in this page, contact your school office first. They can pass it on to the people who run the system.</p>');
const LEGAL_PAGES = {
  privacy: { title: 'Privacy policy', body: () => `
    <p class="muted">Last updated ${esc(LEGAL.updated)}</p>
    <h2>Who this covers</h2>
    <p>This system is used by schools to keep student, parent, fee and accounting records. This page explains what is stored, who can see it and what your choices are. It applies to school staff, parents and students who have a login, and to people who check a receipt.</p>
    <h2>Who is responsible for the data</h2>
    <p>Each school decides what to record about its own students, parents and staff, and is responsible for that information. The people who run the system keep it running and look after the sign-in and security records described below.</p>
    ${contactLine()}
    <h2>What is stored</h2>
    <ul>
      <li><b>School registration:</b> school name, district, phone, email and the plan chosen.</li>
      <li><b>Accounts:</b> name, username, phone, email and role. Passwords are stored only as a one-way scrambled value, so nobody can read your password, including us.</li>
      <li><b>School records:</b> whatever the school enters, such as student and parent details, classes, fee charges, receipts, payments, expenses and accounting entries.</li>
      <li><b>Activity log:</b> who did what and when, with the IP address it came from. This protects the school if a record is questioned.</li>
      <li><b>Sign-in sessions:</b> a cookie that keeps you signed in for up to 12 hours. It is removed when you sign out.</li>
      <li><b>Attempt counters:</b> failed sign-ins and form submissions are counted by IP address to stop guessing and abuse. These are deleted after a day.</li>
    </ul>
    <h2>What is stored on your device</h2>
    <p>Your browser keeps the last school code you used and, only if you tick "remember me", your username. It also keeps your appearance and menu choices. This stays on your device and is used only to save you typing. Clearing your browser data removes it.</p>
    <h2>Who can see it</h2>
    <ul>
      <li>Staff of a school see only that school's records, and only what their role allows.</li>
      <li>A parent or student login sees only their own family's information.</li>
      <li>One school can never see another school's records.</li>
      <li>The people who run the system can see registration details and activity logs. They do not browse school records as part of normal work.</li>
      <li>Anyone holding a receipt's verification code or link can check it. That page shows only the school name, receipt number, amount, date and whether the receipt is still valid. It does not show a student's name.</li>
    </ul>
    <p>We do not sell personal information, show advertising or run analytics or tracking tools.</p>
    <h2>Where it is kept</h2>
    <p>The system runs on Cloudflare, which stores and processes the data on its servers. Those servers may be outside Uganda.</p>
    <h2>How long records are kept</h2>
    <p>Records stay while the school uses the system. Receipts, journals, transactions and the activity log cannot be deleted from inside the system. This is deliberate, so that accounting records stay complete. A wrong receipt is reversed, not erased.</p>
    <h2>Children's information</h2>
    <p>Student records are entered by the school, which is responsible for having the right to hold them and for telling parents and guardians what is recorded.</p>
    <h2>Your rights</h2>
    <p>Under the Data Protection and Privacy Act, 2019 of Uganda you can ask to see the personal information held about you, ask for mistakes to be corrected, and object to how it is used. Start with your school, since it holds your records. If you are not satisfied, you can complain to the Personal Data Protection Office.</p>
    <h2>Changes</h2>
    <p>If this page changes in a way that matters, the date at the top will change and schools will be told.</p>` },
  terms: { title: 'Terms and conditions', body: () => `
    <p class="muted">Last updated ${esc(LEGAL.updated)}</p>
    <h2>Using the system</h2>
    <p>The system is for schools that have registered and been approved, and for the staff, parents and students those schools give logins to. By signing in you agree to these terms. If you are using it for a school, you confirm you are allowed to act for that school.</p>
    ${contactLine()}
    <h2>Accounts and passwords</h2>
    <ul>
      <li>Keep your password private and do not share your login. You are responsible for what is done with it.</li>
      <li>A school's Director decides who gets a login and what role they have, and should remove access when someone leaves.</li>
      <li>After 5 wrong passwords an account is locked for 15 minutes.</li>
    </ul>
    <h2>What the school is responsible for</h2>
    <ul>
      <li>Entering accurate records and keeping them up to date.</li>
      <li>Having the right to hold the information it enters, including information about children, and following the law that applies to it.</li>
      <li>Its own accounting, audit and tax duties. The system helps you keep records. It does not replace an accountant, an auditor or your legal obligations.</li>
    </ul>
    <h2>What you must not do</h2>
    <ul>
      <li>Try to open another school's records or an account that is not yours.</li>
      <li>Upload or enter anything unlawful, or that harms others.</li>
      <li>Interfere with the system, test its security without permission, or overload it.</li>
    </ul>
    <h2>Records and corrections</h2>
    <p>Receipts, journals and transactions cannot be edited or deleted. A mistake is corrected by reversing the entry and recording it again, and every step is logged.</p>
    <h2>Plans, payment and limits</h2>
    <p>Each school uses the plan it chose, and the plan sets limits such as the number of users or students. Fees, where a plan has one, are the amount shown when the school registers or as agreed with the operator in writing.</p>
    <h2>Suspension and ending use</h2>
    <p>A school's access can be suspended if it breaks these terms, does not pay a fee that is due, or puts the system or other schools at risk. A school can stop using the system at any time. If it does, it can ask us about getting a copy of its records.</p>
    <h2>Availability</h2>
    <p>We work to keep the system running, but cannot promise it will never be interrupted or free of errors. Keep your own paper or exported copies of anything you cannot afford to lose.</p>
    <h2>Limits on our responsibility</h2>
    <p>To the extent the law allows, we are not responsible for losses that come from wrong information entered by a school, from a shared or stolen password, or from the system being unavailable. Nothing here removes a right you have under the law that cannot be removed.</p>
    <h2>Privacy</h2>
    <p>How personal information is handled is explained in the <a href="#/privacy">privacy policy</a>.</p>
    <h2>Law and changes</h2>
    <p>These terms follow the laws of Uganda. If they change in a way that matters, the date at the top will change and schools will be told. Using the system after that means you accept the new terms.</p>` },
};
function legalPage(kind) {
  const p = LEGAL_PAGES[kind];
  document.title = p.title;
  const schoolName = shownName(state.shown || cleanTheme(DEFAULT_THEME));
  $('#app').innerHTML = `<div class="auth legal-page"><header class="legal-header"><a class="legal-brand" href="#/" aria-label="Back to sign in">${logoImg('logo')}<span><b>${esc(schoolName)}</b><small>School management system</small></span></a><a class="legal-back" href="#/login">Back to sign in</a></header><main class="box legal-doc"><div class="legal-heading"><p class="legal-kicker">SCHOOL INFORMATION</p><h1>${esc(p.title)}</h1><p class="legal-updated">Last updated: ${esc(LEGAL.updated)}</p></div><div class="legal-content">${p.body()}</div><footer class="legal-footer"><p>Questions about this page? Contact the school office or the platform operator.</p>${contactLine()}<div class="legal-footer-links">${legalLinksHtml()}</div><a class="legal-back-bottom" href="#/login">Return to sign in</a></footer></main></div>`;
  try { window.scrollTo(0, 0); } catch (e) { /* scrolling is unavailable in some embedded browsers */ }
}

async function registerPage() {
  let plans = []; try { plans = (await api('GET', '/public/plans')).plans; } catch (e) { /* show form anyway */ }
  authPage('Register your school', 'We review every application. You can sign in as soon as it is approved.', `
    <form id="reg" novalidate>
      <div class="grid">${field('School name', 'schoolName', 'required')}${field('District', 'district')}
        ${field('School phone', 'phone', 'type="tel"')}${field('School email', 'email', 'type="email"')}</div>
      ${select('Plan', 'planCode', plans.length ? plans.map((p) => ({ value: p.code, label: `${p.name}${p.price_minor ? ' (' + p.currency + ' ' + p.price_minor.toLocaleString('en-US') + ')' : ''}` })) : [{ value: 'trial', label: 'Free trial' }])}
      <h3>Director account</h3>
      <div class="grid">${field('Full name', 'directorName', 'required')}${field('Username', 'directorUsername', 'required autocapitalize="none"', 'Letters, numbers, dot, dash')}
        ${field('Password', 'directorPassword', 'type="password" required autocomplete="new-password"', 'At least 10 characters with letters and numbers')}</div>
      <button class="btn" type="submit">Submit application</button><p class="err" id="err" role="alert"></p>
    </form><div class="links"><a href="#/login">Already registered? Sign in</a></div>`, true);
  $('#reg').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const r = await api('POST', '/public/register-school', formData(e.target));
      authPage('Application received', r.message, `<p>Your school code is:</p><div class="code-out">${esc(r.schoolCode)}</div><p>Share this permanent sign-in link with your staff. It opens the login page with your school code already filled in.</p><div class="school-link"><a href="${esc(r.schoolUrl)}" target="_blank" rel="noopener noreferrer">${esc(r.schoolUrl)}</a><button class="btn alt" id="copy-school-link" type="button">Copy school link</button></div><p class="muted">Keep the code and link safe. The platform owner must approve your application before anyone can sign in.</p><a class="btn" href="${esc(r.schoolUrl)}">Go to your school sign in</a>`);
      $('#copy-school-link')?.addEventListener('click', async () => { try { await navigator.clipboard.writeText(r.schoolUrl); toast('School link copied'); } catch (e) { toast('Copy is unavailable. Select the link instead.', true); } });
    } catch (err) { $('#err').textContent = err.message; }
  });
}
async function verifyPage(code) {
  let body;
  try {
    const r = await api('GET', '/public/receipts/verify/' + encodeURIComponent(code));
    const x = r.receipt;
    body = `<p><b>This receipt is genuine.</b></p><div class="panel"><p>${esc(x.school)}</p><p>Receipt ${esc(x.receipt_no)}</p><p>Date ${esc(x.received_on)}</p><p>Amount ${esc(Number(x.total_minor).toLocaleString('en-US'))}</p><p>Status ${esc(x.status)}</p></div>`;
  } catch (e) { body = '<p><b>No receipt matches this code.</b> Check the code printed on the receipt and try again.</p>'; }
  authPage('Receipt check', 'Confirms a receipt was issued by the school.', body + '<div class="links"><a href="#/login">Sign in</a></div>');
}

/* ---------- shared dialogs ---------- */
function changePasswordDialog(forced) {
  dialog('Change password', `<form id="cp">${forced ? '<p>You must choose a new password before continuing.</p>' : ''}
    <div class="grid">${field('Current password', 'currentPassword', 'type="password" required')}${field('New password', 'newPassword', 'type="password" required autocomplete="new-password"', 'At least 10 characters with letters and numbers')}</div>
    <p class="err" id="cperr" role="alert"></p><div class="foot">${forced ? '' : '<button type="button" class="btn alt" data-close>Cancel</button>'}<button class="btn" type="submit">Save password</button></div></form>`,
    { onMount: (el, close) => $('#cp', el).addEventListener('submit', async (e) => {
      e.preventDefault();
      try { await api('POST', '/auth/change-password', formData(e.target)); close(); toast('Password changed'); } catch (err) { $('#cperr', el).textContent = err.message; }
    }) });
}
async function receiptDialog(no) {
  try {
    const [{ receipt: r, allocations }, prof] = await Promise.all([api('GET', '/finance/receipts/' + encodeURIComponent(no)), state.school ? { school: state.school } : api('GET', '/school/profile')]);
    const s = prof.school, cur = s.currency || 'UGX';
    const doc = `<div class="receipt-doc">
      <header><div><b>${esc(s.name)}</b><span class="muted">${esc([s.address, s.district, s.phone].filter(Boolean).join(', '))}</span></div>
      <div class="no"><span class="muted">Receipt</span><b>${esc(r.receipt_no)}</b></div></header>
      ${r.status === 'reversed' ? '<div class="stamp">Reversed</div>' : ''}
      <div class="meta"><div><span>Received from</span>${esc(r.payer_name)}</div><div><span>Date</span>${esc(r.received_on)}</div>
        <div><span>Payment method</span>${esc(methodName[r.method] || r.method)}</div><div><span>Reference</span>${esc(r.reference || 'None')}</div></div>
      ${table([{ h: 'Admission no.' }, { h: 'Student' }, { h: 'Amount paid', r: 1 }],
        allocations.map((a) => `<tr><td>${esc(a.admission_no)}</td><td>${esc(a.first_name)} ${esc(a.last_name)}</td><td class="r">${esc(cur)} ${a.amount_minor.toLocaleString('en-US')}</td></tr>`),
        `<tfoot class="total"><tr><td colspan="2">Total received</td><td class="r">${esc(cur)} ${r.total_minor.toLocaleString('en-US')}</td></tr></tfoot>`)}
      <footer>Verify this receipt at ${esc(location.origin)}/#/verify/${esc(r.verify_code)}<br>Verification code ${esc(r.verify_code)}</footer></div>`;
    dialog('Receipt ' + r.receipt_no, `${doc}<div class="foot"><button class="btn alt" data-close>Close</button><button class="btn" id="print">Print receipt</button></div>`,
      { wide: true, onMount: (el) => $('#print', el).addEventListener('click', () => { $('#print-root').innerHTML = doc; window.print(); }) });
  } catch (e) { fail(e); }
}

/* ---------- school pages ---------- */
function dashHead(termText) {
  const h = new Date().getHours(), hello = h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
  const acts = [['/receipts/new', 'New receipt', 'finance.receipt', 'receipt'], ['/expenses', 'New payment', 'finance.read', 'cash'], ['/staff', 'New account', 'users.manage', 'users'], ['/charges', 'Bill a class', 'finance.journal', 'book']]
    .filter((x) => can(x[2])).map((x, n) => `<a class="btn${n ? ' alt' : ''}" href="#${x[0]}">${icon(x[3])}${esc(x[1])}</a>`).join('');
  const sub = [state.school?.name, termText].filter(Boolean).join(' - ');
  return `<div class="head dash-head"><div><div class="eyebrow">${can('finance.read') ? 'School finance office' : 'School office'}</div><h1>${esc(hello)}, ${esc(String(state.me.name || ''))}</h1><p>${esc(sub)}</p></div><div class="date muted">${esc(new Date().toISOString().slice(0, 10))}</div></div>${acts ? `<div class="dash-actions">${acts}</div>` : ''}`;
}
const monLabel = (m) => new Date(m + '-01T00:00:00Z').toLocaleString('en', { month: 'short', timeZone: 'UTC' });
const shortMoney = (v) => v >= 1e6 ? (v / 1e6).toFixed(v % 1e6 ? 1 : 0) + 'M' : v >= 1e3 ? (v / 1e3).toFixed(0) + 'K' : String(v);
function inexSvg(ms) {
  const W = 640, H = 230, L = 46, R = 14, T = 14, B = 30, max = Math.max(1, ...ms.flatMap((m) => [m.incomeMinor, m.expenseMinor])), p = 10 ** Math.floor(Math.log10(max));
  const top = [1, 1.5, 2, 3, 4, 5, 6, 8, 10].map((m) => m * p).find((v) => v >= max), n = ms.length;
  const x = (k) => L + (n > 1 ? k * (W - L - R) / (n - 1) : (W - L - R) / 2), y = (v) => T + (H - T - B) * (1 - v / top);
  const path = (key) => ms.map((m, k) => (k ? 'L' : 'M') + x(k).toFixed(1) + ' ' + y(m[key]).toFixed(1)).join(' ');
  const grid = [0, 1, 2, 3].map((k) => { const v = top * k / 3; return `<line x1="${L}" x2="${W - R}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}" class="gl"/><text x="${L - 8}" y="${(y(v) + 4).toFixed(1)}" text-anchor="end">${shortMoney(Math.round(v))}</text>`; }).join('');
  const lab = ms.map((m, k) => `<text x="${x(k).toFixed(1)}" y="${H - 8}" text-anchor="middle">${monLabel(m.month)}</text>`).join('');
  const dots = ms.map((m, k) => `<circle cx="${x(k).toFixed(1)}" cy="${y(m.incomeMinor).toFixed(1)}" r="3.5" class="di"><title>${esc(monLabel(m.month))}: income ${esc(money(m.incomeMinor))}, expenses ${esc(money(m.expenseMinor))}</title></circle>`).join('');
  return `<svg class="inex" viewBox="0 0 ${W} ${H}" role="img" aria-label="Income and expenditure by month">${grid}<path d="${path('incomeMinor')} L${x(n - 1).toFixed(1)} ${y(0)} L${x(0).toFixed(1)} ${y(0)}Z" class="ai"/><path d="${path('incomeMinor')}" class="li"/><path d="${path('expenseMinor')}" class="le"/>${dots}${lab}</svg>`;
}
function inexPanel(ms) {
  return `<section class="panel inex-panel"><div class="section-head"><div><h2>Income and expenditure</h2><p class="muted">Money received against money paid out, by month.</p></div><div class="seg" role="group" aria-label="Chart range"><button type="button" class="seg-b on" data-range="6" aria-pressed="true">6 months</button><button type="button" class="seg-b" data-range="12" aria-pressed="false">12 months</button></div></div><div id="inex-chart">${inexSvg(ms.slice(-6))}</div><p class="legend"><span class="ln inc"></span>Income received <span class="ln exp"></span>Expenses paid</p></section>`;
}
function donutPanel(s) {
  const billed = s.totalBilledMinor || 0, got = Math.min(s.totalCollectedMinor || 0, billed), rate = billed ? Math.round(got / billed * 100) : 0, C = 2 * Math.PI * 60;
  if (!billed) return '';
  return `<section class="panel donut-panel"><h2>Fee collection</h2><p class="muted">Share of billed fees collected</p><div class="donut-row"><svg viewBox="0 0 160 160" class="donut" role="img" aria-label="${rate}% of billed fees collected"><circle cx="80" cy="80" r="60" class="dt"/><circle cx="80" cy="80" r="60" class="dc" stroke-dasharray="${(C * rate / 100).toFixed(1)} ${C.toFixed(1)}" transform="rotate(-90 80 80)"/><text x="80" y="82" text-anchor="middle" class="dn">${rate}%</text><text x="80" y="102" text-anchor="middle" class="ds">collected</text></svg><ul class="dleg"><li><i class="sq inc"></i>Collected <b>${esc(money(got))}</b> <small>${rate}%</small></li><li><i class="sq exp"></i>Outstanding <b>${esc(money(billed - got))}</b> <small>${100 - rate}%</small></li></ul></div></section>`;
}
function kpiHtml(s, ms) {
  const billed = s.totalBilledMinor || 0, got = s.totalCollectedMinor || 0, k = ms && ms.length ? ms.length - 1 : -1;
  const cur = k >= 0 ? ms[k].incomeMinor : 0, prev = k > 0 ? ms[k - 1].incomeMinor : 0, spent = k >= 0 ? ms[k].expenseMinor : 0;
  const pct = prev > 0 ? Math.round((cur - prev) / prev * 100) : null;
  const delta = pct === null ? 'No income last month' : `<b class="${pct < 0 ? 'bad' : 'good'}">${pct}%</b> vs last month`;
  const card = (l, v, sub, cls = '', extra = '') => `<div class="kpi"><span>${l}</span><b class="${cls}">${v}</b><small>${sub}</small>${extra}</div>`;
  return `<div class="kpis">${card('Total fees billed', esc(money(billed)), 'Charged to all students')}${card('Fees collected', esc(money(got)), delta, 'good', ms && ms.some((m) => m.incomeMinor) ? sparkSvg(ms.map((m) => m.incomeMinor)) : '')}${card('Outstanding fees', esc(money(s.outstandingMinor)), `${s.studentsOwing} accounts owing`, 'owe')}${card('School expenses', esc(money(spent)), spent ? 'Paid out this month' : 'No activity this month')}${card('Collection rate', billed ? (got / billed * 100).toFixed(1) + '%' : '0%', 'of billed fees collected')}</div>`;
}

async function dashboard() {
  let facts = '', recent = '', setup = '', chart = '', analytics = '', sparkMonths = null, donut = '', dashData = null;
  const q = query();
  const [classes, terms] = await Promise.all([
    can('students.read') ? api('GET', '/school/classes').catch(() => ({ classes: [{}] })) : { classes: [{}] },
    can('academics.read') ? api('GET', '/school/academic/terms').catch(() => ({ terms: [{}] })) : { terms: [{}] },
  ]);
  const todo = [];
  if (!classes.classes.length) todo.push('Add your classes under School setup.');
  if (!terms.terms.length) todo.push('Add the academic year and its terms under School setup.');
  if (todo.length && can('school.manage')) setup = `<div class="notice"><b>Finish setting up your school</b><ul>${todo.map((t) => '<li>'+esc(t)+'</li>').join('')}</ul></div>`;
  if (can('finance.read')) {
    const s = await api('GET', '/finance/summary');
    facts = '';
    try {
      const params = new URLSearchParams();
      for (const k of ['classId','yearId','termId']) if (q.get(k)) params.set(k,q.get(k));
      const d = dashData = await api('GET','/finance/reports/dashboard'+(params.toString()?'?'+params:''));
      const opt = (items, value, label) => items.map(x=>'<option value="'+esc(x[value])+'">'+esc(label(x))+'</option>').join('');
      const months = d.collections, maxCollection = Math.max(1,...months.map(x=>x.amountMinor));
      const maxBalance = Math.max(1,...d.balances.map(x=>x.amountMinor));
      const maxEnrol = Math.max(1,...d.enrolments.map(x=>x.count));
      const bars = (items,max,key,format) => items.map(x=>'<div class="mcol"><div class="bars"><i class="bar graph-bar" data-h="'+Math.round(Number(x[key])/max*100)+'" title="'+esc(format(x))+'"></i></div><span>'+esc(x.month.slice(5))+'</span><small>'+esc(x.month.slice(0,4))+'</small></div>').join('');
      const balanceBars = d.balances.map(x=>'<div class="dash-rank"><div><span>'+esc(x.label)+'</span><b>'+esc(money(x.amountMinor))+'</b></div><div class="dash-track"><i style="width:'+Math.round(x.amountMinor/maxBalance*100)+'%"></i></div></div>').join('');
      analytics = '<section class="panel dashboard-analytics"><div class="section-head"><div><h2>School performance insights</h2><p class="muted">Live summaries from your school records.</p></div><span class="tag">Updated from records</span></div>'+
        '<form class="toolbar graph-filters" id="graph-filter">'+
        '<div class="field"><label for="graph-year">Academic year</label><select id="graph-year" name="yearId"><option value="">All available years</option>'+opt(d.filters.years,'id',x=>x.name)+'</select></div>'+
        '<div class="field"><label for="graph-term">Term</label><select id="graph-term" name="termId"><option value="">All terms in year</option>'+opt(d.filters.terms,'id',x=>x.name+' · '+(d.filters.years.find(y=>y.id===x.academic_year_id)?.name||''))+'</select></div>'+
        '<div class="field"><label for="graph-class">Class</label><select id="graph-class" name="classId"><option value="">All classes</option>'+opt(d.filters.classes,'id',x=>x.name+(x.stream?' '+x.stream:''))+'</select></div>'+
        '<div class="graph-filter-actions"><button class="btn" type="submit">Apply filters</button><a class="btn alt" href="#/">Reset</a></div></form>'+
        '<p class="muted graph-range">Showing '+esc(d.range.from)+' to '+esc(d.range.to)+(d.selected.termId?' · Selected term':d.selected.yearId?' · Selected academic year':' · Recent six months')+'</p>'+
        '<div class="graph-grid">'+
        '<article class="graph-card"><h3>Fee collection trend</h3><p class="muted">Allocated payments received, by month.</p>'+(months.some(x=>x.amountMinor)?'<div class="chartbars graph-chart" role="img" aria-label="Fee collection by month">'+bars(months,maxCollection,'amountMinor',x=>money(x.amountMinor))+'</div>':empty('No fee collections in this period','Posted receipt allocations will appear here.'))+'</article>'+
        '<article class="graph-card"><h3>Outstanding balances by class</h3><p class="muted">Active learners’ balances, grouped by class.</p>'+(d.balances.some(x=>x.amountMinor>0)?'<div class="dash-ranks">'+balanceBars+'</div>':empty('No outstanding balances','Class balances will appear here when fees are charged.'))+'</article>'+
        '<article class="graph-card"><h3>Student enrolment trend</h3><p class="muted">New admissions, by month.</p>'+(d.enrolments.some(x=>x.count)?'<div class="chartbars graph-chart" role="img" aria-label="Student enrolments by month">'+bars(d.enrolments,maxEnrol,'count',x=>x.count+' admissions')+'</div>':empty('No admissions in this period','New student admissions will appear here.'))+'</article></div></section>';
    } catch (e) { analytics = '<section class="panel"><h2>School performance insights</h2><p class="err">'+esc(e.message)+'</p></section>'; }
    try { const mm = (await api('GET', '/finance/reports/monthly?months=12')).months; sparkMonths = mm; chart = inexPanel(mm); } catch (e) { chart = ''; }
    facts = kpiHtml(s, sparkMonths); donut = donutPanel(s);
    recent = '<section class="panel dashboard-recent"><div class="section-head"><h2>Latest receipts</h2><a href="#/receipts">View all</a></div>' + (s.recent.length ? table([{ h: 'Receipt' }, { h: 'Received from' }, { h: 'Date' }, { h: 'Amount', r: 1 }, { h: 'Status' }],
      s.recent.map((r) => '<tr><td><a href="#/receipts" data-receipt="'+esc(r.receipt_no)+'">'+esc(r.receipt_no)+'</a></td><td>'+esc(r.payer_name)+'</td><td>'+esc(r.received_on)+'</td><td class="r">'+money(r.total_minor)+'</td><td>'+statusTag(r.status)+'</td></tr>'))
      : empty('No receipts yet', can('finance.receipt') ? 'Issue the first receipt from New receipt.' : 'Receipts will appear here once the bursar issues them.')) + '</section>';
  } else facts = '<div class="panel"><p>Welcome, '+esc(state.me.name)+'. Use the menu to open your work.</p></div>';
const curTerm = (terms.terms || []).find((t) => t.is_current) || (terms.terms || [])[0]; const termText = curTerm && curTerm.name ? curTerm.name + (curTerm.starts_on ? ' ' + String(curTerm.starts_on).slice(0, 4) : '') : '';
  shell(dashHead(termText) + setup + facts + (chart || donut ? '<div class="dash-main">' + chart + donut + '</div>' : '') + analytics + (recent ? '<div class="dashboard-grid">' + recent + '</div>' : ''));
  document.querySelectorAll('[data-range]').forEach((bt) => bt.addEventListener('click', () => { const n = Number(bt.dataset.range); document.querySelectorAll('[data-range]').forEach((o) => { o.classList.toggle('on', o === bt); o.setAttribute('aria-pressed', String(o === bt)); }); const c = $('#inex-chart'); if (c && sparkMonths) c.innerHTML = inexSvg(sparkMonths.slice(-n)); }));
  document.querySelectorAll('.bar[data-h]').forEach((b) => b.style.setProperty('height', Math.max(Number(b.dataset.h), b.dataset.h === '0' ? 0 : 3) + '%'));
  document.querySelectorAll('[data-receipt]').forEach((a) => a.addEventListener('click', (e) => { e.preventDefault(); receiptDialog(a.dataset.receipt); }));
  const filter = $('#graph-filter');
  if (filter) {
    const d = dashData;
    $('#graph-year').value = q.get('yearId') || d.selected.yearId || '';
    $('#graph-term').value = q.get('termId') || '';
    $('#graph-class').value = q.get('classId') || '';
    $('#graph-year').addEventListener('change', () => { const y=$('#graph-year').value; $('#graph-term').value=''; Array.from($('#graph-term').options).forEach(o=>{ if(!o.value){o.hidden=false;return;} const t=dummyTerms.get(o.value); o.hidden=!!(y&&t&&String(t.academic_year_id)!==String(y)); }); });
    const dummyTerms = new Map(d.filters.terms.map(t=>[String(t.id),t]));
    // Hide terms that do not belong to the selected academic year.
    filter.addEventListener('submit', e => { e.preventDefault(); const p=new URLSearchParams(new FormData(filter)); const clean=new URLSearchParams(); for(const k of ['yearId','termId','classId']) if(p.get(k)) clean.set(k,p.get(k)); location.hash='#/'+(clean.toString()?'?'+clean.toString():''); });
  }
}
function studentQuery(q) {
  const p = new URLSearchParams();
  if (q.get('q')) p.set('q', q.get('q'));
  if (q.get('classId')) p.set('classId', q.get('classId'));
  if (q.get('status')) p.set('status', q.get('status'));
  return p.toString();
}
async function studentsPage() {
  const q = query();
  const [{ classes }, { students }] = await Promise.all([api('GET', '/school/classes'),
    api('GET', '/school/students?' + studentQuery(q))]);
  const rows = students.map((s) => `<tr><td>${esc(s.admission_no)}</td><td><span class="person-cell">${photoMarkup(s.photo_data, s.first_name + ' ' + s.last_name, 'person-thumb')}<a href="#/students/${s.id}">${esc(s.last_name)}, ${esc(s.first_name)}</a></span></td><td>${esc(s.class_name || 'Not placed')}</td><td>${statusTag(s.status)}</td></tr>`);
  shell(pageHead('Students', `${students.length} shown`, can('students.write') ? '<button class="btn" id="admit">Admit student</button>' : '') + `
    <form class="toolbar" id="filter">${field('Search', 'q', `type="search" value="${esc(q.get('q') || '')}" placeholder="Name or admission number"`)}
      ${select('Class', 'classId', [{ value: '', label: 'All classes' }, ...classes.map((c) => ({ value: c.id, label: c.name + (c.stream ? ' ' + c.stream : '') }))])}
      <div><button class="btn alt" type="submit">Apply filter</button></div></form>` +
    (rows.length ? table([{ h: 'Admission no.' }, { h: 'Name' }, { h: 'Class' }, { h: 'Status' }], rows)
      : `<div class="panel">${empty('No students found', can('students.write') ? 'Admit a student, or change the filter.' : 'Change the filter to see more students.')}</div>`));
  $('#f-classId').value = q.get('classId') || '';
  $('#filter').addEventListener('submit', (e) => { e.preventDefault(); const d = formData(e.target); const p = new URLSearchParams(); if (d.q) p.set('q', d.q); if (d.classId) p.set('classId', d.classId); location.hash = '#/students' + (p.toString() ? '?' + p : ''); });
  const btn = $('#admit'); if (btn) btn.addEventListener('click', () => admitDialog(classes));
}
function admitDialog(classes) {
  dialog('Admit student', `<form id="ad"><div class="grid">${field('First name', 'firstName', 'required')}${field('Last name', 'lastName', 'required')}
    ${select('Gender', 'gender', [{ value: '', label: 'Not stated' }, { value: 'F', label: 'Female' }, { value: 'M', label: 'Male' }])}${field('Date of birth', 'dateOfBirth', 'type="date"')}
    ${select('Class', 'classId', [{ value: '', label: 'Place later' }, ...classes.map((c) => ({ value: c.id, label: c.name + (c.stream ? ' ' + c.stream : '') }))])}
    ${field('Admission number', 'admissionNo', '', 'Leave empty to number automatically')}</div><div class="field"><label for="ad-photo">Student photo (optional)</label><input id="ad-photo" type="file" accept="image/jpeg,image/png,image/webp"><small>Choose a clear face photo. It is resized before saving.</small></div>
    <h3>Parent or guardian</h3><div class="grid">${field('Full name', 'parentName')}${field('Phone', 'parentPhone', 'type="tel"')}${field('Relationship', 'relationship', '', 'For example Mother')}</div>
    <p class="err" id="aderr" role="alert"></p><div class="foot"><button type="button" class="btn alt" data-close>Cancel</button><button class="btn" type="submit">Admit student</button></div></form>`,
    { onMount: (el, close) => $('#ad', el).addEventListener('submit', async (e) => {
      e.preventDefault(); const d = formData(e.target);
      try {
        const r = await api('POST', '/school/students', { firstName: d.firstName, lastName: d.lastName, gender: d.gender || undefined, dateOfBirth: d.dateOfBirth || undefined, classId: d.classId || undefined, admissionNo: d.admissionNo || undefined });
        const photo = $('#ad-photo', el)?.files?.[0]; if (photo) { try { await uploadPhoto(photo, '/school/students/' + r.id + '/photo'); } catch (photoErr) { toast('Student admitted, but the photo could not be saved: ' + photoErr.message, true); } }
        if (d.parentName) await api('POST', `/school/students/${r.id}/parents`, { fullName: d.parentName, phone: d.parentPhone || undefined, relationship: d.relationship || undefined, isPrimary: true });
        close(); toast(`Admitted with number ${r.admissionNo}`); location.hash = '#/students/' + r.id;
      } catch (err) { $('#aderr', el).textContent = err.message; }
    }) });
}

async function readProfilePhoto(file) { return shrinkLogo(file, 480, 'image/jpeg', 145000); }
function photoMarkup(data, name, cls = 'profile-photo') {
  const initials = String(name || '?').trim().split(/\s+/).slice(0,2).map(x => x.charAt(0)).join('').toUpperCase();
  return data ? '<img class="'+cls+'" src="'+esc(data)+'" alt="'+esc(name || 'Profile photo')+'" loading="lazy">' : '<span class="'+cls+' profile-photo-fallback" aria-label="'+esc(name || 'No photo')+'">'+esc(initials || '?')+'</span>';
}
async function uploadPhoto(file, endpoint) { const photoData = file ? await readProfilePhoto(file) : null; await api('PUT', endpoint, { photoData }); }
function photoDialog(title, endpoint) {
  dialog(title, '<form id="photo-form"><div class="field"><label for="photo-file">Choose photo</label><input id="photo-file" type="file" accept="image/jpeg,image/png,image/webp" required><small>JPG, PNG or WebP. The image is resized before it is saved.</small></div><p class="err" id="photo-error" role="alert"></p><div class="foot"><button type="button" class="btn alt" data-close>Cancel</button><button class="btn" type="submit">Save photo</button></div></form>', { onMount: (el, close) => $('#photo-form', el).addEventListener('submit', async (e) => { e.preventDefault(); const file = $('#photo-file', el).files[0]; if (!file) return; try { await uploadPhoto(file, endpoint); close(); toast('Photo saved'); render(); } catch (err) { $('#photo-error', el).textContent = err.message; } }) });
}
async function studentPage(id) {
  const { student: s, parents } = await api('GET', '/school/students/' + id);
  let ledger = null; if (can('finance.read')) ledger = await api('GET', '/finance/students/' + id + '/ledger');
  const lrows = ledger ? ledger.entries.map((e) => `<tr><td>${day(e.created_at)}</td><td>${esc(e.entry_type)}</td><td>${esc(e.description || '')}</td><td class="r">${e.amount_minor > 0 ? Number(e.amount_minor).toLocaleString('en-US') : ''}</td><td class="r">${e.amount_minor < 0 ? Number(-e.amount_minor).toLocaleString('en-US') : ''}</td><td class="r">${Number(e.running_balance_minor).toLocaleString('en-US')}</td></tr>`) : [];
  const ledgerDebits = ledger ? ledger.entries.reduce((n, e) => n + Math.max(0, Number(e.amount_minor)), 0) : 0;
  const ledgerCredits = ledger ? ledger.entries.reduce((n, e) => n + Math.max(0, -Number(e.amount_minor)), 0) : 0;
  shell(pageHead(`${s.first_name} ${s.last_name}`, `Admission number ${s.admission_no}`,
    `<a class="btn alt" href="#/students">All students</a>${can('finance.receipt') ? `<a class="btn" href="#/receipts/new?student=${s.id}">Record payment</a>` : ''}${can('finance.journal') ? '<button class="btn alt" id="charge">Charge a fee</button>' : ''}${ledger ? '<button class="btn alt" id="ledger-csv" type="button">Export ledger</button><button class="btn alt" id="ledger-print" type="button">Print ledger</button>' : ''}`) +
    `<div class="panel student-profile"><div class="student-profile-head">${photoMarkup(s.photo_data, s.first_name + ' ' + s.last_name, 'profile-photo-large')}<div><h2>Details</h2><p class="muted">Student profile</p></div>${can('students.write') ? '<button class="btn alt" id="student-photo-change" type="button">Change photo</button>' : ''}</div><p>Status ${statusTag(s.status)}</p><p>Date of birth ${esc(s.date_of_birth || 'Not recorded')}</p>
      <p>Parents or guardians: ${parents.length ? parents.map((p) => `${esc(p.full_name)}${p.relationship ? ' (' + esc(p.relationship) + ')' : ''}${p.phone ? ' ' + esc(p.phone) : ''}`).join('; ') : 'None recorded'}</p></div>` +
    (ledger ? `<h2>Fee ledger · Student statement</h2><div class="ledger-summary"><div><small>Total debits / charges</small><b>${money(ledgerDebits)}</b></div><div><small>Total credits / payments</small><b>${money(ledgerCredits)}</b></div><div><small>Outstanding balance</small><b>${money(ledger.balanceMinor)}</b></div></div>` + (lrows.length ? table([{ h: 'Date' }, { h: 'Entry type' }, { h: 'Particulars / reference' }, { h: 'Debit', r: 1 }, { h: 'Credit', r: 1 }, { h: 'Running balance', r: 1 }], lrows,
      `<tfoot><tr><td colspan="5">Balance carried forward</td><td class="r">${money(ledger.balanceMinor)}</td></tr></tfoot>`) : `<div class="panel">${empty('No fee entries yet', 'Charge a fee to start this ledger.')}</div>`) : ''));
  const photoBtn = $('#student-photo-change'); if (photoBtn) photoBtn.addEventListener('click', () => photoDialog('Student photo', '/school/students/' + s.id + '/photo'));
  const b = $('#charge'); if (b) b.addEventListener('click', () => chargeDialog(s.id));
  $('#ledger-csv')?.addEventListener('click', () => { const lines = [['Date','Entry type','Particulars','Debit','Credit','Running balance'], ...ledger.entries.map(e => [day(e.created_at),e.entry_type,e.description || '',e.amount_minor > 0 ? e.amount_minor : '',e.amount_minor < 0 ? -e.amount_minor : '',e.running_balance_minor])]; const csv = lines.map(row => row.map(v => '"' + String(v ?? '').replace(/"/g,'""') + '"').join(',')).join('\r\n'); const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' })); const a = document.createElement('a'); a.href = url; a.download = 'student-ledger-' + s.admission_no + '.csv'; a.click(); URL.revokeObjectURL(url); });
  $('#ledger-print')?.addEventListener('click', () => { const wrap = $('.table-wrap'); $('#print-root').innerHTML = `<div class="receipt-doc"><h2>${esc(state.school?.name || '')}</h2><h3>Student fee ledger</h3><p>${esc(s.first_name)} ${esc(s.last_name)} · ${esc(s.admission_no)}</p><p>Debits: ${money(ledgerDebits)} · Credits: ${money(ledgerCredits)} · Balance: ${money(ledger.balanceMinor)}</p>${wrap?.outerHTML || ''}</div>`; window.print(); });
}
async function chargeDialog(studentId) {
  const [{ terms }, { feeItems }] = await Promise.all([api('GET', '/school/academic/terms'), api('GET', '/school/fee-items')]);
  if (!terms.length) return toast('Add an academic term under School setup first', true);
  dialog('Charge a fee', `<form id="cf"><div class="grid">${select('Term', 'termId', terms.map((t) => ({ value: t.id, label: `${t.year} ${t.name}` })))}${select('Fee', 'feeItemId', feeItems.map((f) => ({ value: f.id, label: f.name })))}
    ${field('Amount', 'amount', 'type="number" min="1" step="1" required')}${field('Description', 'description', '', 'Optional')}</div>
    <p class="err" id="cferr" role="alert"></p><div class="foot"><button type="button" class="btn alt" data-close>Cancel</button><button class="btn" type="submit">Charge fee</button></div></form>`,
    { onMount: (el, close) => $('#cf', el).addEventListener('submit', async (e) => {
      e.preventDefault(); const d = formData(e.target);
      try { await api('POST', '/finance/charges', { studentId, termId: +d.termId, feeItemId: +d.feeItemId, amountMinor: +d.amount, description: d.description || undefined }); close(); toast('Fee charged'); render(); }
      catch (err) { $('#cferr', el).textContent = err.message; }
    }) });
}

async function receiptsPage() {
  const { receipts } = await api('GET', '/finance/receipts');
  shell(pageHead('Receipts', `${receipts.length} most recent`, can('finance.receipt') ? '<a class="btn" href="#/receipts/new">New receipt</a>' : '') +
    (receipts.length ? table([{ h: 'Receipt' }, { h: 'Date' }, { h: 'Received from' }, { h: 'Method' }, { h: 'Amount', r: 1 }, { h: 'Status' }, { h: '' }],
      receipts.map((r) => `<tr><td>${esc(r.receipt_no)}</td><td>${esc(r.received_on)}</td><td>${esc(r.payer_name)}</td><td>${esc(methodName[r.method] || r.method)}</td><td class="r">${money(r.total_minor)}</td><td>${statusTag(r.status)}</td>
        <td><button class="btn alt" data-view="${esc(r.receipt_no)}">View</button> ${can('finance.approve') && r.status === 'posted' ? `<button class="btn danger" data-rev="${esc(r.receipt_no)}">Reverse</button>` : ''}</td></tr>`))
      : `<div class="panel">${empty('No receipts yet', 'Receipts you issue will be listed here.')}</div>`));
  document.querySelectorAll('[data-view]').forEach((b) => b.addEventListener('click', () => receiptDialog(b.dataset.view)));
  document.querySelectorAll('[data-rev]').forEach((b) => b.addEventListener('click', () => reverseDialog(b.dataset.rev)));
}
function reverseDialog(no) {
  dialog('Reverse receipt ' + no, `<form id="rv"><p>Reversing keeps the receipt on record and returns the amounts to each student's balance. This cannot be undone.</p>
    ${field('Reason', 'reason', 'required minlength="5"', 'Shown in the audit log')}<p class="err" id="rverr" role="alert"></p>
    <div class="foot"><button type="button" class="btn alt" data-close>Keep receipt</button><button class="btn danger" type="submit">Reverse receipt</button></div></form>`,
    { onMount: (el, close) => $('#rv', el).addEventListener('submit', async (e) => {
      e.preventDefault();
      try { await api('POST', `/finance/receipts/${encodeURIComponent(no)}/reverse`, { reason: formData(e.target).reason }); close(); toast('Receipt reversed'); render(); }
      catch (err) { $('#rverr', el).textContent = err.message; }
    }) });
}

async function newReceiptPage() {
  const { cashbooks } = await api('GET', '/finance/cashbooks');
  const rows = new Map(); // studentId -> {name, adm, balance}
  shell(pageHead('New receipt', 'One payment can cover several children. Each child is credited separately.') + `
    <form id="rc"><div class="panel"><div class="grid">${field('Received from', 'payerName', 'required')}
      ${select('Payment method', 'method', Object.entries(methodName).map(([value, label]) => ({ value, label })))}
      ${select('Paid into', 'cashbookId', cashbooks.map((c) => ({ value: c.id, label: c.name })))}
      ${field('Reference', 'reference', '', 'Bank slip or mobile money transaction number')}</div></div>
      <div class="panel"><h2>Students paid for</h2><div class="field">${`<label for="f-find">Find a student</label><input id="f-find" type="search" autocomplete="off" placeholder="Type a name or admission number">`}<div id="found" class="results" hidden></div></div>
      <div id="allocwrap"></div>
      <div class="remaining" aria-live="polite"><div><span>Receipt total</span><b id="tot">0</b></div></div>
      <p class="err" id="rcerr" role="alert"></p><div class="actions"><button class="btn" type="submit" id="issue">Issue receipt</button></div></div></form>`);
  const renderRows = () => {
    $('#allocwrap').innerHTML = rows.size ? table([{ h: 'Admission no.' }, { h: 'Student' }, { h: 'Owes now', r: 1 }, { h: 'Amount paid', r: 1 }, { h: '' }],
      [...rows.entries()].map(([id, r]) => `<tr class="alloc"><td>${esc(r.adm)}</td><td>${esc(r.name)}</td><td class="r">${Number(r.balance).toLocaleString('en-US')}</td>
        <td><input type="number" min="1" step="1" data-amt="${id}" value="${r.amount || ''}" aria-label="Amount for ${esc(r.name)}"></td><td><button type="button" class="btn alt" data-rm="${id}">Remove</button></td></tr>`))
      : empty('No students added', 'Search above and pick each student this payment is for.');
    $('#allocwrap').querySelectorAll('[data-amt]').forEach((i) => i.addEventListener('input', () => { rows.get(+i.dataset.amt).amount = +i.value; total(); }));
    $('#allocwrap').querySelectorAll('[data-rm]').forEach((b) => b.addEventListener('click', () => { rows.delete(+b.dataset.rm); renderRows(); total(); }));
  };
  const total = () => { $('#tot').textContent = money([...rows.values()].reduce((t, r) => t + (r.amount || 0), 0)); };
  const add = async (s) => {
    if (rows.has(s.id)) return;
    let balance = 0; try { balance = (await api('GET', `/finance/students/${s.id}/ledger`)).balanceMinor; } catch (e) { /* ignore */ }
    rows.set(s.id, { name: `${s.first_name} ${s.last_name}`, adm: s.admission_no, balance, amount: balance > 0 ? balance : 0 }); renderRows(); total();
  };
  let timer;
  $('#f-find').addEventListener('input', (e) => {
    clearTimeout(timer); const v = e.target.value.trim(); const box = $('#found');
    if (v.length < 2) { box.hidden = true; return; }
    timer = setTimeout(async () => {
      const { students } = await api('GET', '/school/students?q=' + encodeURIComponent(v)).catch(() => ({ students: [] }));
      box.hidden = false;
      box.innerHTML = students.length ? students.slice(0, 12).map((s) => `<button type="button" data-id="${s.id}">${esc(s.admission_no)}  ${esc(s.first_name)} ${esc(s.last_name)}${s.class_name ? ', ' + esc(s.class_name) : ''}</button>`).join('') : '<div class="empty">No student matches.</div>';
      box.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => { add(students.find((s) => s.id === +b.dataset.id)); box.hidden = true; $('#f-find').value = ''; }));
    }, 250);
  });
  renderRows();
  const pre = query().get('student');
  if (pre) { const { student } = await api('GET', '/school/students/' + pre).catch(() => ({})); if (student) add(student); }
  $('#rc').addEventListener('submit', async (e) => {
    e.preventDefault();
    const d = formData(e.target), allocations = [...rows.entries()].map(([id, r]) => ({ studentId: id, amountMinor: r.amount }));
    if (!allocations.length || allocations.some((a) => !Number.isInteger(a.amountMinor) || a.amountMinor <= 0)) { $('#rcerr').textContent = 'Add at least one student and enter a whole amount for each.'; return; }
    $('#issue').disabled = true;
    try {
      const r = await api('POST', '/finance/receipts', { payerName: d.payerName, method: d.method, cashbookId: +d.cashbookId, reference: d.reference || undefined, allocations });
      toast(`Receipt ${r.receiptNo} issued`); location.hash = '#/receipts'; await render(); receiptDialog(r.receiptNo);
    } catch (err) { $('#rcerr').textContent = err.message; $('#issue').disabled = false; }
  });
}

async function chargesPage() {
  const [{ classes }, { terms }, { feeItems }] = await Promise.all([api('GET', '/school/classes'), api('GET', '/school/academic/terms'), api('GET', '/school/fee-items')]);
  const ready = classes.length && terms.length;
  shell(pageHead('Charge fees', 'Charge a whole class for a term. Students already charged for that term are skipped.') +
    (ready ? `<form class="panel" id="bc"><div class="grid">${select('Class', 'classId', classes.map((c) => ({ value: c.id, label: c.name + (c.stream ? ' ' + c.stream : '') })))}
      ${select('Term', 'termId', terms.map((t) => ({ value: t.id, label: `${t.year} ${t.name}` })))}${select('Fee', 'feeItemId', feeItems.map((f) => ({ value: f.id, label: f.name })))}
      ${field('Amount per student', 'amount', 'type="number" min="1" step="1" required')}${field('Description', 'description', '', 'Optional, for example Term 1 tuition')}</div>
      <p class="err" id="bcerr" role="alert"></p><button class="btn" type="submit">Charge class</button></form>`
      : `<div class="panel">${empty('Setup needed', 'Add at least one class and one academic term under School setup before charging fees.')}</div>`));
  const f = $('#bc'); if (!f) return;
  f.addEventListener('submit', async (e) => {
    e.preventDefault(); const d = formData(e.target);
    try { const r = await api('POST', '/finance/charges/bulk', { classId: +d.classId, termId: +d.termId, feeItemId: +d.feeItemId, amountMinor: +d.amount, description: d.description || undefined }); toast(`Charged ${r.charged} students, skipped ${r.skipped}`); $('#bcerr').textContent = ''; }
    catch (err) { $('#bcerr').textContent = err.message; }
  });
}
async function outstandingPage() {
  const q = query().get('classId') || '';
  const [{ classes }, o] = await Promise.all([api('GET', '/school/classes'), api('GET', '/finance/outstanding' + (q ? '?classId=' + q : ''))]);
  shell(pageHead('Outstanding balances', `${o.students.length} students owe ${money(o.totalMinor)}`, '<button class="btn alt" id="pr">Print list</button>') +
    `<form class="toolbar" id="of">${select('Class', 'classId', [{ value: '', label: 'All classes' }, ...classes.map((c) => ({ value: c.id, label: c.name + (c.stream ? ' ' + c.stream : '') }))])}<div><button class="btn alt" type="submit">Apply filter</button></div></form>` +
    (o.students.length ? table([{ h: 'Admission no.' }, { h: 'Student' }, { h: 'Class' }, { h: 'Balance', r: 1 }],
      o.students.map((s) => `<tr><td>${esc(s.admission_no)}</td><td><a href="#/students/${s.id}">${esc(s.last_name)}, ${esc(s.first_name)}</a></td><td>${esc(s.class_name || '')}</td><td class="r">${money(s.balance_minor)}</td></tr>`),
      `<tfoot><tr><td colspan="3">Total outstanding</td><td class="r">${money(o.totalMinor)}</td></tr></tfoot>`)
      : `<div class="panel">${empty('Nothing outstanding', 'Every student with charges has paid in full.')}</div>`));
  $('#f-classId').value = q;
  $('#of').addEventListener('submit', (e) => { e.preventDefault(); const c = formData(e.target).classId; location.hash = '#/outstanding' + (c ? '?classId=' + c : ''); });
  $('#pr').addEventListener('click', () => { $('#print-root').innerHTML = `<div class="receipt-doc"><h2>${esc(state.school.name)}: outstanding balances</h2>${$('.table-wrap')?.outerHTML || ''}</div>`; window.print(); });
}
async function cashbookPage() {
  const { cashbooks } = await api('GET', '/finance/cashbooks');
  const q = query(), id = q.get('id') || (cashbooks[0] && cashbooks[0].id);
  const from = q.get('from') || '', to = q.get('to') || '';
  const qs = new URLSearchParams({ ...(from ? { from } : {}), ...(to ? { to } : {}) });
  const cb = id ? await api('GET', '/finance/cashbook/' + id + (qs.size ? '?' + qs : '')) : { entries: [], balanceMinor: 0, openingBalanceMinor: 0, totalInMinor: 0, totalOutMinor: 0 };
  const cur = state.school?.currency || 'UGX', fmt = (v) => Number(v || 0).toLocaleString('en-US');
  const rows = cb.entries.map((e) => `<tr><td>${esc(e.txn_date)}</td><td>${esc(e.description)}</td><td>${e.direction === 'in' ? 'Receipt' : 'Payment'}</td><td class="r">${e.direction === 'in' ? fmt(e.amount_minor) : '—'}</td><td class="r">${e.direction === 'out' ? fmt(e.amount_minor) : '—'}</td><td class="r">${fmt(e.balance_minor)}</td></tr>`);
  shell(pageHead('Cashbook', 'A chronological cash record showing opening balance, receipts, payments and the running closing balance.',
    '<button class="btn alt" id="cb-print" type="button">Print statement</button>') +
    `<form class="toolbar" id="cbf">${select('Cashbook', 'id', cashbooks.map((c) => ({ value: c.id, label: c.name })))}${field('From', 'from', `type="date" value="${esc(from)}"`)}${field('To', 'to', `type="date" value="${esc(to)}"`)}<div><button class="btn" type="submit">Show statement</button></div></form>
    <div class="cashbook-summary"><div><small>Opening balance</small><b>${esc(cur)} ${fmt(cb.openingBalanceMinor)}</b></div><div><small>Total received</small><b class="good">${esc(cur)} ${fmt(cb.totalInMinor)}</b></div><div><small>Total paid out</small><b class="owe">${esc(cur)} ${fmt(cb.totalOutMinor)}</b></div><div><small>Closing balance</small><b>${esc(cur)} ${fmt(cb.balanceMinor)}</b></div></div>` +
    (rows.length ? table([{ h: 'Date' }, { h: 'Particulars' }, { h: 'Type' }, { h: 'Receipts', r: 1 }, { h: 'Payments', r: 1 }, { h: 'Balance', r: 1 }],
      rows, `<tfoot><tr><td colspan="5">Closing balance</td><td class="r">${fmt(cb.balanceMinor)}</td></tr></tfoot>`)
      : `<div class="panel">${empty('No entries in this period', 'Receipts and approved payments will appear here in date order.')}</div>`));
  if (id) $('#f-id').value = id;
  $('#cbf').addEventListener('submit', (e) => { e.preventDefault(); const d = formData(e.target), p = new URLSearchParams(); if (d.id) p.set('id', d.id); if (d.from) p.set('from', d.from); if (d.to) p.set('to', d.to); location.hash = '#/cashbook?' + p; });
  $('#cb-print').addEventListener('click', () => { $('#print-root').innerHTML = `<div class="receipt-doc"><h2>${esc(state.school?.name || '')}</h2><h3>${esc(cashbooks.find(x => String(x.id) === String(id))?.name || 'Cashbook')} statement</h3><p>Period: ${esc(from || 'Beginning')} to ${esc(to || 'Today')}</p><p>Opening: ${esc(cur)} ${fmt(cb.openingBalanceMinor)} · Receipts: ${esc(cur)} ${fmt(cb.totalInMinor)} · Payments: ${esc(cur)} ${fmt(cb.totalOutMinor)} · Closing: ${esc(cur)} ${fmt(cb.balanceMinor)}</p>${$('.table-wrap')?.outerHTML || ''}</div>`; window.print(); });
}

async function trialBalancePage() {
  const t = await api('GET', '/finance/trial-balance');
  const n = (v) => (v ? Number(v).toLocaleString('en-US') : '');
  shell(pageHead('Trial balance', t.balanced ? 'Debits equal credits.' : 'Debits and credits do not match. Contact support.') +
    table([{ h: 'Code' }, { h: 'Account' }, { h: 'Type' }, { h: 'Debits', r: 1 }, { h: 'Credits', r: 1 }],
      t.accounts.map((a) => `<tr><td>${esc(a.code)}</td><td>${esc(a.name)}</td><td>${esc(a.type)}</td><td class="r">${n(a.debits)}</td><td class="r">${n(a.credits)}</td></tr>`),
      `<tfoot><tr><td colspan="3">Totals</td><td class="r">${n(t.totalDebits) || '0'}</td><td class="r">${n(t.totalCredits) || '0'}</td></tr></tfoot>`));
}

async function setupPage() {
  const [{ school }, { classes }, { terms }] = await Promise.all([api('GET', '/school/profile'), api('GET', '/school/classes'), api('GET', '/school/academic/terms')]);
  shell(pageHead('School setup', 'Your school profile, classes and terms.') + `
    <form class="panel" id="pf"><h2>School profile</h2><div class="grid">${field('School name', 'name', `required value="${esc(school.name)}"`)}${field('Phone', 'phone', `value="${esc(school.phone || '')}"`)}
      ${field('Email', 'email', `type="email" value="${esc(school.email || '')}"`)}${field('Address', 'address', `value="${esc(school.address || '')}"`)}${field('District', 'district', `value="${esc(school.district || '')}"`)}
      ${field('Currency code', 'currency', `maxlength="3" value="${esc(school.currency)}"`, 'UGX unless you collect in another currency')}</div>
      <p class="err" id="pferr" role="alert"></p><button class="btn" type="submit">Save profile</button></form>
    <div class="panel school-link-panel"><h2>Your school's sign-in link</h2><p class="muted">Share this link with your staff. It opens the shared platform with this school's code already entered.</p><div class="school-link"><code>${esc(location.origin + '/?school=' + encodeURIComponent(school.school_code) + '#/login')}</code><button class="btn alt" id="copy-workspace-link" type="button">Copy link</button></div><p class="muted">School code: <b>${esc(school.school_code)}</b></p></div>
    <div class="panel"><h2>Classes</h2>${classes.length ? table([{ h: 'Class' }, { h: 'Stream' }], classes.map((c) => `<tr><td>${esc(c.name)}</td><td>${esc(c.stream || '')}</td></tr>`)) : empty('No classes yet', 'Add Baby class, Middle, Top, P1 and so on.')}
      <form id="cf2" class="toolbar">${field('Class name', 'name', 'required')}${field('Stream', 'stream', '', 'Optional')}${field('Order', 'levelOrder', 'type="number" min="0" value="0"', 'Lower numbers list first')}<div><button class="btn" type="submit">Add class</button></div></form></div>
    <div class="panel"><h2>Academic years and terms</h2>${terms.length ? table([{ h: 'Year' }, { h: 'Term' }, { h: 'Starts' }, { h: 'Ends' }], terms.map((t) => `<tr><td>${esc(t.year)}</td><td>${esc(t.name)}</td><td>${esc(t.starts_on)}</td><td>${esc(t.ends_on)}</td></tr>`)) : empty('No terms yet', 'Create the year first, then add its terms.')}
      <form id="yf" class="toolbar">${field('Year name', 'name', 'required placeholder="2026"')}${field('Starts', 'startsOn', 'type="date" required')}${field('Ends', 'endsOn', 'type="date" required')}<div><button class="btn" type="submit">Add year</button></div></form>
      <form id="tf" class="toolbar">${field('Year', 'academicYearId', 'type="number" required placeholder="Year id"', 'Shown after you add a year')}${field('Term name', 'name', 'required placeholder="Term 1"')}${field('Starts', 'startsOn', 'type="date" required')}${field('Ends', 'endsOn', 'type="date" required')}<div><button class="btn" type="submit">Add term</button></div></form></div>`);
  const hook = (id, fn) => $(id).addEventListener('submit', async (e) => { e.preventDefault(); try { await fn(formData(e.target)); render(); } catch (err) { fail(err); } });
  hook('#pf', async (d) => { await api('PATCH', '/school/profile', d); state.school = (await api('GET', '/school/profile')).school; toast('Profile saved'); });
  hook('#cf2', async (d) => { await api('POST', '/school/classes', { ...d, levelOrder: +d.levelOrder }); toast('Class added'); });
  hook('#yf', async (d) => { const r = await api('POST', '/school/academic/years', { ...d, isCurrent: true }); toast(`Year added. Its id is ${r.id}. Use it when adding terms.`); });
  hook('#tf', async (d) => { await api('POST', '/school/academic/terms', { ...d, academicYearId: +d.academicYearId, isCurrent: true }); toast('Term added'); });
  $('#copy-workspace-link')?.addEventListener('click', async () => { const link = location.origin + '/?school=' + encodeURIComponent(school.school_code) + '#/login'; try { await navigator.clipboard.writeText(link); toast('School sign-in link copied'); } catch (e) { toast('Copy is unavailable. Select the link instead.', true); } });
}

/* ---------- appearance page (Director, and platform owner for the platform default) ---------- */
function shrinkLogo(file, maxSide = 256, mime = 'image/webp', maxChars = 115000) {
  return new Promise((resolve, reject) => {
    if (!file || !/^image\/(png|jpeg|webp)$/.test(file.type)) return reject(new Error('Choose a PNG, JPEG or WebP image'));
    const url = URL.createObjectURL(file), img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      let scale = Math.min(1, maxSide / Math.max(img.width, img.height));
      let out = '';
      // WebP keeps transparent logos transparent and supports real quality compression.
      // Reduce dimensions as well as quality so the result always fits the server limit.
      for (let pass = 0; pass < 7; pass++) {
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(img.width * scale));
        c.height = Math.max(1, Math.round(img.height * scale));
        const ctx = c.getContext('2d');
        if (!ctx) return reject(new Error('Your browser could not prepare this image'));
        ctx.drawImage(img, 0, 0, c.width, c.height);
        for (let q = 0.9; q >= 0.45; q -= 0.1) {
          out = c.toDataURL(mime, q);
          if (out.length <= maxChars) return resolve(out);
        }
        // Some browsers do not encode WebP and silently return PNG; retry smaller.
        scale *= 0.78;
      }
      reject(new Error('This image is still too large. Choose a smaller or simpler picture.'));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('That image could not be read. Try another PNG, JPEG or WebP file.')); };
    img.src = url;
  });
}
async function appearancePage() {
  const platform = state.me.type === 'platform', base = platform ? '/platform/theme' : '/school/theme';
  const cur = await api('GET', base);
  const saved = cleanTheme(cur.theme);
  let draft = { ...saved };
  const opts = (list) => list.map(([value, label]) => ({ value, label }));
  shell(pageHead('Appearance', platform ? 'The look of the splash screen, the sign-in pages and your owner screens.' : 'Change how the splash screen, sign-in page and every screen look for everyone in your school. Changes show here as you make them and apply to everyone once saved.',
    '<button class="btn alt" id="splashprev" type="button">Preview splash screen</button><button class="btn alt" id="loadingprev" type="button">Preview loading screen</button>') + `
    <form id="ap"><div class="panel"><h2>Ready-made looks</h2><div class="presets">${PRESETS.map((p) => `<button type="button" class="preset" data-preset="${p.id}"><span class="sw"><i data-c="${p.t.sidebar}"></i><i data-c="${p.t.primary}"></i><i data-c="${p.t.accent}"></i></span>${esc(p.label)}</button>`).join('')}</div></div>
    <div class="panel"><h2>Names and splash screen</h2><div class="grid">
      ${field('System name', 'name', `maxlength="60" value="${esc(saved.name)}" placeholder="${esc(state.fallbackName)}"`, 'Shown on the splash screen, the menu and the browser tab. Empty uses the school name.')}
      ${field('Tagline', 'tagline', `maxlength="120" value="${esc(saved.tagline)}"`, 'A short line under the name on the splash screen')}
      ${select('Splash layout', 'splashStyle', opts([['centered', 'Centred'], ['corner', 'Large, bottom left'], ['bar', 'Centred with progress bar']]))}
      ${select('Splash screen shows for', 'splashSeconds', opts([[0, 'Do not show'], [1, '1 second'], [2, '2 seconds'], [3, '3 seconds'], [5, '5 seconds']]))}
      ${field('Splash background', 'splashBg', 'type="color"')}
    </div>
    <div class="panel"><h2>System loading screen</h2><p class="muted">Shown while the school dashboard is preparing after sign-in. The school Director controls this screen.</p><div class="grid">
      ${field('Loading screen title', 'loadingTitle', `maxlength="80" value="${esc(saved.loadingTitle)}"`, 'Empty uses the school name')}
      ${field('Loading message', 'loadingText', `maxlength="160" value="${esc(saved.loadingText)}" placeholder="Preparing your school workspace…"`)}
      ${field('Loading background', 'loadingBg', 'type="color"')}
      ${field('Loading accent', 'loadingAccent', 'type="color"')}
    </div><p class="muted">The school logo above is reused on the loading screen.</p></div>
    <div class="field"><label for="f-logofile">Logo</label><div class="logo-row"><span id="logoprev"></span><input id="f-logofile" type="file" accept="image/png,image/jpeg,image/webp" style="width:auto"><button type="button" class="btn alt" id="logoclear">Remove logo</button></div><small>PNG, JPEG or WebP. It is resized to fit. Shown on the splash screen, sign-in pages and the menu.</small></div></div>
    <div class="panel"><h2>Sign-in page</h2><div class="grid">
      ${field('Motto', 'motto', `maxlength="40" value="${esc(saved.motto)}"`, 'Small line above the headline, for example your school motto')}
      ${field('Headline', 'loginTitle', `maxlength="80" value="${esc(saved.loginTitle)}" placeholder="Sign in to your account"`)}
      ${field('Highlighted words', 'loginHighlight', `maxlength="30" value="${esc(saved.loginHighlight)}"`, 'Words from the headline shown in the accent colour')}
      ${field('Welcome text', 'loginText', `maxlength="160" value="${esc(saved.loginText)}"`)}
      ${field('School website', 'website', `type="url" maxlength="200" value="${esc(saved.website)}" placeholder="https://"`, 'Adds a School website link to the sign-in page')}
    </div>
    <div class="field"><label for="f-loginfile">Sign-in photo</label><div class="logo-row"><span id="photoprev"></span><input id="f-loginfile" type="file" accept="image/png,image/jpeg,image/webp" style="width:auto"><button type="button" class="btn alt" id="photoclear">Remove photo</button><button type="button" class="btn alt" id="loginprev">Preview sign-in page</button></div><small>A wide photo of your school works best. It is resized and compressed automatically.</small></div></div>
    <div class="panel"><h2>Colours and style</h2><div class="grid">
      ${field('Main colour', 'primary', 'type="color"', 'Buttons and links')}${field('Accent colour', 'accent', 'type="color"', 'Highlights and focus marks')}${field('Menu colour', 'sidebar', 'type="color"')}
      ${select('Light or dark', 'mode', opts([['light', 'Light'], ['dark', 'Dark'], ['auto', 'Follow the device']]))}
      ${select('Text style', 'font', opts([['system', 'Clean sans-serif'], ['humanist', 'Friendly humanist'], ['serif', 'Classic serif'], ['rounded', 'Soft rounded']]))}
      ${select('Corners', 'radius', opts([['sharp', 'Square'], ['soft', 'Slightly rounded'], ['round', 'Round']]))}
      ${select('Spacing', 'density', opts([['comfortable', 'Comfortable'], ['compact', 'Compact, more on screen']]))}
    </div><p class="muted">Text colours are chosen automatically so everything stays readable on the colours you pick.</p></div>
    <div class="panel theme-preview"><h2>Live theme preview</h2><p class="muted">This sample updates as you change the settings above.</p><div class="theme-preview-layout"><aside><b id="theme-preview-name">School workspace</b><span>Overview</span><span class="active">Dashboard</span><span>Students</span><span>Fees and accounts</span></aside><section><div class="theme-preview-head"><div><b>Good morning</b><small>School office dashboard</small></div><span class="tag ok">Active</span></div><div class="theme-preview-cards"><div><small>Collected today</small><b>UGX 850,000</b></div><div><small>Outstanding</small><b>UGX 1,250,000</b></div></div><button type="button" class="btn">Primary action</button> <button type="button" class="btn alt">Secondary</button></section></div></div>
    <p class="err" id="aperr" role="alert"></p>
    <div class="actions"><button class="btn" type="submit" id="apsave">Save appearance</button><button class="btn danger" type="button" id="apreset">Reset to default</button></div></form>`);
  const form = $('#ap');
  document.querySelectorAll('.preset .sw i').forEach((i) => i.style.setProperty('background', i.dataset.c));
  const sync = () => {
    for (const k of ['name', 'tagline', 'splashStyle', 'splashSeconds', 'splashBg', 'loadingTitle', 'loadingText', 'loadingBg', 'loadingAccent', 'primary', 'accent', 'sidebar', 'mode', 'font', 'radius', 'density']) { const el = $('#f-' + k); if (el) el.value = String(draft[k]); }
    $('#logoprev').innerHTML = draft.logo ? `<img class="logo" src="${esc(draft.logo)}" alt="Current logo">` : '<span class="muted">No logo</span>';
    $('#logoclear').disabled = !draft.logo;
    for (const k of ['motto', 'loginTitle', 'loginHighlight', 'loginText', 'website']) { const el = $('#f-' + k); if (el) el.value = String(draft[k]); }
    $('#photoprev').innerHTML = draft.loginImage ? `<img class="logo" src="${esc(draft.loginImage)}" alt="Current sign-in photo">` : '<span class="muted">No photo</span>';
    $('#photoclear').disabled = !draft.loginImage;
  };
  const preview = () => { applyTheme(draft); const o = $('.org-brand b'); if (o) o.textContent = shownName(state.shown); const p = $('#theme-preview-name'); if (p) p.textContent = shownName(draft); };
  sync();
  form.addEventListener('input', (e) => {
    const n = e.target.name; if (!n || !(n in draft)) return;
    draft[n] = n === 'splashSeconds' ? Number(e.target.value) : e.target.value; draft = cleanTheme(draft); preview();
  });
  document.querySelectorAll('[data-preset]').forEach((b) => b.addEventListener('click', () => {
    const p = PRESETS.find((x) => x.id === b.dataset.preset); draft = cleanTheme({ ...draft, ...p.t }); sync(); preview();
  }));
  $('#f-logofile').addEventListener('change', async (e) => {
    const f = e.target.files[0]; if (!f) return;
    try { draft.logo = await shrinkLogo(f, 256, 'image/webp', 115000); sync(); preview(); $('#aperr').textContent = ''; } catch (err) { $('#aperr').textContent = err.message; }
  });
  $('#logoclear').addEventListener('click', () => { draft.logo = null; sync(); preview(); });
  $('#f-loginfile').addEventListener('change', async (e) => {
    const f = e.target.files[0]; if (!f) return;
    try { draft.loginImage = await shrinkLogo(f, 1280, 'image/jpeg', 195000); sync(); $('#aperr').textContent = ''; } catch (err) { $('#aperr').textContent = err.message; }
  });
  $('#photoclear').addEventListener('click', () => { draft.loginImage = null; sync(); });
  $('#loginprev').addEventListener('click', () => {
    const o = document.createElement('div'); o.className = 'login-preview';
    o.innerHTML = `<button type="button" class="btn pv-close">Close preview</button>${splitHtml(cleanTheme(draft), loginFormHtml(), loginLinksHtml(cleanTheme(draft), '<a href="#/register">Register your school</a>'))}`;
    o.addEventListener('submit', (ev) => ev.preventDefault());
    o.querySelector('.pv-close').addEventListener('click', () => o.remove());
    document.body.appendChild(o);
  });
  $('#splashprev').addEventListener('click', () => { fillSplash(draft); playSplash(draft.splashSeconds || 2); });
  $('#loadingprev').addEventListener('click', () => { showSystemLoader(draft); window.setTimeout(hideSystemLoader, 2200); });
  form.addEventListener('submit', async (e) => {
    e.preventDefault(); const saveBtn = $('#apsave'), errBox = $('#aperr'); saveBtn.disabled = true;
    try { setTheme(await api('PUT', base, draft), true); toast('Appearance saved'); render(); }
    catch (err) { errBox.textContent = err.message; }
    saveBtn.disabled = false;
  });
  $('#apreset').addEventListener('click', async () => {
    if (!confirm('Put every appearance setting back to the default?')) return;
    try { setTheme(await api('DELETE', base), true); toast('Appearance reset'); render(); } catch (err) { fail(err); }
  });
}

const ROLE_RANK = { director: 100, headteacher: 80, deputy: 70, bursar: 50, secretary: 50, teacher: 40,
  librarian: 35, storekeeper: 34, accountant: 33, transport_officer: 32, school_nurse: 31, support_staff: 30, parent: 10, student: 10 };
const ROLE_INFO = { director: 'Full control of the school, including accounts and appearance', headteacher: 'Students, academics and a view of finance', deputy: 'Same as a headteacher',
  bursar: 'Fees, receipts, cashbook and books', teacher: 'Marks and attendance',
  librarian: 'Library catalogue, book issues and returns only', storekeeper: 'Inventory items and stock movements only',
  accountant: 'Read-only access to financial records and reports', transport_officer: 'School routes, vehicles and student transport only',
  school_nurse: 'Read-only access to basic student records', support_staff: 'No default access to confidential school records; the Director can grant specific permissions',
  secretary: 'Admissions and announcements', parent: 'Sees the fee balances of their own children only', student: 'Sees their own records only' };
const ROLE_LABELS = { deputy: 'Deputy Headteacher', librarian: 'Librarian', storekeeper: 'Storekeeper', accountant: 'Accountant',
  transport_officer: 'Transport Officer', school_nurse: 'School Nurse / Matron', support_staff: 'Support Staff' };
const roleLabel = (r) => ROLE_LABELS[r] || r.charAt(0).toUpperCase() + r.slice(1);
const assignableRoles = () => Object.keys(ROLE_RANK).filter((r) => state.me.role === 'director' || ROLE_RANK[r] < ROLE_RANK[state.me.role]);
const canManageUser = (u) => u.id !== state.me.id && (state.me.role === 'director' || ROLE_RANK[u.role] < ROLE_RANK[state.me.role]);
function genPassword() {
  const L = 'abcdefghjkmnpqrstuvwxyz', D = '23456789', pick1 = (s, n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (x) => s[x % s.length]).join('');
  return pick1(L, 5) + pick1(D, 3) + pick1(L, 4);
}
const suggestUsername = (name) => String(name || '').toLowerCase().trim().replace(/\s+/g, '.').replace(/[^a-z0-9._-]/g, '').slice(0, 30);
const passwordField = (label, hint) => `<div class="field"><label for="f-password">${esc(label)}</label><div class="pwrow"><input id="f-password" name="password" type="text" required autocomplete="new-password" autocapitalize="none" spellcheck="false"><button type="button" class="btn alt" id="genpw">Generate</button></div><small>${esc(hint)}</small></div>`;
function credentialsDialog(title, username, password, schoolCode) {
  const code = schoolCode || state.school?.school_code || '';
  const schoolUrl = `${location.origin}/?school=${encodeURIComponent(code)}#/login`;
  const text = `School sign-in link: ${schoolUrl}\nSchool code: ${code}\nUsername: ${username}\nTemporary password: ${password}`;
  dialog(title, `<p>Give these sign-in details to the person privately. The password is shown only now, and they will be asked to choose their own the first time they sign in.</p>
    <dl class="creds"><div><dt>School sign-in link</dt><dd><a href="${esc(schoolUrl)}" target="_blank" rel="noopener noreferrer">Open school sign in</a></dd></div><div><dt>School code</dt><dd>${esc(code)}</dd></div><div><dt>Username</dt><dd>${esc(username)}</dd></div><div><dt>Temporary password</dt><dd>${esc(password)}</dd></div></dl>
    <div class="foot"><button class="btn alt" id="copycreds" type="button">Copy details</button><button class="btn" data-close>Done</button></div>`,
    { onMount: (el) => $('#copycreds', el).addEventListener('click', async () => { try { await navigator.clipboard.writeText(text); toast('Copied'); } catch (e) { toast('Copy is not available here. Select the text instead.', true); } }) });
}
function parentPicker(el) {
  const box = $('#parentbox', el), q = $('#f-parentq', el), list = $('#parentlist', el), hid = $('#f-parentId', el), chosen = $('#parentchosen', el);
  let timer = null;
  q.addEventListener('input', () => {
    clearTimeout(timer);
    if (q.value.trim().length < 2) { list.innerHTML = ''; return; }
    timer = setTimeout(async () => {
      try {
        const { parents } = await api('GET', '/school/parents?q=' + encodeURIComponent(q.value.trim()));
        list.innerHTML = parents.length ? parents.map((p) => `<button type="button" data-pid="${p.id}" data-pn="${esc(p.full_name)}" ${p.user_id ? 'disabled' : ''}>${esc(p.full_name)}${p.phone ? ' · ' + esc(p.phone) : ''}${p.children ? ' · ' + esc(p.children) : ''}${p.user_id ? ' (already has a login)' : ''}</button>`).join('') : '<div class="empty">No parent records match.</div>';
        list.querySelectorAll('[data-pid]').forEach((b) => b.addEventListener('click', () => { hid.value = b.dataset.pid; chosen.textContent = 'Linked to ' + b.dataset.pn; list.innerHTML = ''; q.value = ''; }));
      } catch (e) { list.innerHTML = ''; }
    }, 250);
  });
  return box;
}
async function staffPage() {
  const { users } = await api('GET', '/school/users');
  const rows = users.map((u) => {
    const mine = u.id === state.me.id, manage = canManageUser(u);
    const acts = (mine || manage ? `<button class="btn alt" data-edit="${u.id}">Edit</button> <button class="btn alt" data-photo="${u.id}" data-name="${esc(u.full_name)}">Photo</button> ` : '')
      + (manage ? `<button class="btn alt" data-perm="${u.id}" data-name="${esc(u.full_name)}">Permissions</button> <button class="btn alt" data-reset="${u.id}" data-name="${esc(u.full_name)}" data-user="${esc(u.username)}">Reset password</button> <button class="btn ${u.status === 'active' ? 'danger' : 'alt'}" data-st="${u.id}" data-to="${u.status === 'active' ? 'disabled' : 'active'}">${u.status === 'active' ? 'Disable' : 'Enable'}</button>` : '');
    return `<tr data-role="${esc(u.role)}" data-find="${esc((u.full_name + ' ' + u.username + ' ' + (u.phone || '') + ' ' + (u.email || '')).toLowerCase())}"><td><span class="person-cell">${photoMarkup(u.photo_data, u.full_name, 'person-thumb')}${esc(u.full_name)}</span>${mine ? ' <span class="tag">you</span>' : ''}${u.must_change_password ? ' <span class="tag wait">new password needed</span>' : ''}</td><td>${esc(u.username)}</td><td>${esc(roleLabel(u.role))}</td><td>${esc(u.phone || u.email || '')}</td><td>${statusTag(u.status)}</td><td>${acts}</td></tr>`;
  });
  shell(pageHead('Staff and access', 'Create sign-in accounts for staff, parents and students, and decide what each person can do.', '<button class="btn" id="nu">Add user</button>') +
    `<div class="toolbar"><div class="field"><label for="ufind">Find a person</label><input id="ufind" type="search" placeholder="Name, username or phone"></div>
      ${select('Role', 'urole', [{ value: '', label: 'All roles' }, ...Object.keys(ROLE_RANK).map((r) => ({ value: r, label: roleLabel(r) }))])}</div>` +
    table([{ h: 'Name' }, { h: 'Username' }, { h: 'Role' }, { h: 'Contact' }, { h: 'Status' }, { h: '' }], rows) + '<p class="muted spaced" id="ucount"></p>');
  const filter = () => {
    const f = $('#ufind').value.trim().toLowerCase(), r = $('#f-urole').value; let n = 0;
    document.querySelectorAll('tbody tr[data-role]').forEach((tr) => { const show = (!r || tr.dataset.role === r) && (!f || tr.dataset.find.includes(f)); tr.hidden = !show; if (show) n++; });
    $('#ucount').textContent = `${n} of ${users.length} accounts shown`;
  };
  $('#ufind').addEventListener('input', filter); $('#f-urole').addEventListener('change', filter); filter();

  $('#nu').addEventListener('click', () => {
    const roles = assignableRoles();
    dialog('Add user', `<form id="uf"><div class="grid">${field('Full name', 'fullName', 'required autocomplete="off"')}${field('Username', 'username', 'required autocapitalize="none" autocomplete="off"', 'Letters, numbers, dots and dashes. Filled in from the name.')}
      ${select('Role', 'role', roles.map((r) => ({ value: r, label: roleLabel(r) })))}${field('Phone', 'phone', 'type="tel"')}${field('Email', 'email', 'type="email"')}</div>
      <div class="new-user-photo"><span id="new-user-photo-preview" class="profile-photo profile-photo-fallback">?</span><div><b>Profile photo</b><small class="muted">Optional. Add a clear photo so colleagues can recognise this person.</small><input id="new-user-photo" type="file" accept="image/jpeg,image/png,image/webp"></div></div>
      <p class="muted" id="roleinfo"></p>
      <div id="parentbox" hidden><div class="field"><label for="f-parentq">Link to a parent record (optional)</label><input id="f-parentq" type="search" autocomplete="off" placeholder="Search by parent name or phone"><input type="hidden" id="f-parentId" name="parentId"><small id="parentchosen">The parent will then see the fee balances of that record's children.</small></div><div class="results" id="parentlist"></div></div>
      ${passwordField('Temporary password', 'At least 10 characters with letters and numbers. They must change it when they first sign in.')}
      <p class="err" id="uferr" role="alert"></p><div class="foot"><button type="button" class="btn alt" data-close>Cancel</button><button class="btn" type="submit">Create user</button></div></form>`,
      { onMount: (el, close) => {
        const info = () => { const r = $('#f-role', el).value; $('#roleinfo', el).textContent = ROLE_INFO[r] || ''; $('#parentbox', el).hidden = r !== 'parent'; };
        $('#f-role', el).addEventListener('change', info); info(); parentPicker(el);
        $('#f-fullName', el).addEventListener('blur', () => { const u = $('#f-username', el); if (!u.value) u.value = suggestUsername($('#f-fullName', el).value); });
        $('#genpw', el).addEventListener('click', () => { $('#f-password', el).value = genPassword(); });
        $('#new-user-photo', el).addEventListener('change', async (ev) => { const file = ev.target.files[0]; if (!file) return; try { const data = await readProfilePhoto(file); $('#new-user-photo-preview', el).outerHTML = '<img id="new-user-photo-preview" class="profile-photo" src="' + esc(data) + '" alt="Profile photo preview">'; el.dataset.newPhoto = data; } catch (err) { $('#uferr', el).textContent = err.message; ev.target.value = ''; } });
        $('#uf', el).addEventListener('submit', async (e) => {
          e.preventDefault(); const d = formData(e.target); if (d.role !== 'parent' || !d.parentId) delete d.parentId;
          try { const created = await api('POST', '/school/users', d); if (el.dataset.newPhoto) { try { await api('PUT', '/school/users/' + created.id + '/photo', { photoData: el.dataset.newPhoto }); } catch (photoErr) { toast('Account created, but the photo could not be saved: ' + photoErr.message, true); } } close(); render(); credentialsDialog('Account created', d.username.trim().toLowerCase(), d.password); } catch (err) { $('#uferr', el).textContent = err.message; }
        });
      } });
  });
  document.querySelectorAll('[data-photo]').forEach((b) => b.addEventListener('click', () => photoDialog('Photo for ' + b.dataset.name, '/school/users/' + b.dataset.photo + '/photo')));
  document.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => {
    const u = users.find((x) => x.id === Number(b.dataset.edit)), self = u.id === state.me.id, roles = assignableRoles();
    dialog('Edit ' + u.full_name, `<form id="ef"><div class="grid">${field('Full name', 'fullName', `required value="${esc(u.full_name)}"`)}${field('Phone', 'phone', `type="tel" value="${esc(u.phone || '')}"`)}${field('Email', 'email', `type="email" value="${esc(u.email || '')}"`)}
      ${select('Role', 'role', (roles.includes(u.role) ? roles : [u.role, ...roles]).map((r) => ({ value: r, label: roleLabel(r) })), self ? 'disabled' : '')}</div>
      ${self ? '<p class="muted">You cannot change your own role.</p>' : ''}<p class="err" id="eferr" role="alert"></p><div class="foot"><button type="button" class="btn alt" data-close>Cancel</button><button class="btn" type="submit">Save changes</button></div></form>`,
      { onMount: (el, close) => { $('#f-role', el).value = u.role; $('#ef', el).addEventListener('submit', async (e) => {
        e.preventDefault(); const d = formData(e.target); if (self) delete d.role;
        try { await api('PATCH', `/school/users/${u.id}`, d); close(); toast('Changes saved'); render(); } catch (err) { $('#eferr', el).textContent = err.message; }
      }); } });
  }));
  document.querySelectorAll('[data-reset]').forEach((b) => b.addEventListener('click', () => {
    dialog('Reset password for ' + b.dataset.name, `<form id="rf"><p>Set a new temporary password. They will be signed out everywhere and must choose their own at next sign-in.</p>${passwordField('New temporary password', 'At least 10 characters with letters and numbers.')}
      <p class="err" id="rferr" role="alert"></p><div class="foot"><button type="button" class="btn alt" data-close>Cancel</button><button class="btn" type="submit">Reset password</button></div></form>`,
      { onMount: (el, close) => { $('#f-password', el).value = genPassword(); $('#genpw', el).addEventListener('click', () => { $('#f-password', el).value = genPassword(); });
        $('#rf', el).addEventListener('submit', async (e) => { e.preventDefault(); const p = $('#f-password', el).value;
          try { await api('POST', `/school/users/${b.dataset.reset}/reset-password`, { password: p }); close(); render(); credentialsDialog('Password reset', b.dataset.user, p); } catch (err) { $('#rferr', el).textContent = err.message; } }); } });
  }));
  document.querySelectorAll('[data-st]').forEach((b) => b.addEventListener('click', async () => { try { await api('POST', `/school/users/${b.dataset.st}/status`, { status: b.dataset.to }); toast(b.dataset.to === 'disabled' ? 'User disabled' : 'User enabled'); render(); } catch (e) { fail(e); } }));
  document.querySelectorAll('[data-perm]').forEach((b) => b.addEventListener('click', async () => {
    try {
      const [all, cur] = await Promise.all([api('GET', '/school/permissions'), api('GET', `/school/users/${b.dataset.perm}/permissions`)]);
      const has = new Set(cur.permissions), mine = new Set(all.mine);
      dialog('Permissions for ' + b.dataset.name, `<form id="pm"><p>You can only grant permissions you hold yourself.</p>${all.permissions.map((p) => `<div><label><input type="checkbox" name="${esc(p.code)}" ${has.has(p.code) ? 'checked' : ''} ${mine.has(p.code) ? '' : 'disabled'}> ${esc(p.description)}</label></div>`).join('')}
        <div class="foot"><button type="button" class="btn alt" data-close>Cancel</button><button class="btn" type="submit">Save permissions</button></div></form>`,
        { onMount: (el, close) => $('#pm', el).addEventListener('submit', async (e) => {
          e.preventDefault();
          const checked = new Set([...e.target.querySelectorAll('input:checked')].map((i) => i.name));
          const grant = [...checked].filter((c) => !has.has(c)), revoke = [...has].filter((c) => !checked.has(c) && mine.has(c));
          try { await api('PUT', `/school/users/${b.dataset.perm}/permissions`, { grant, revoke }); close(); toast('Permissions saved'); } catch (err) { fail(err); }
        }) });
    } catch (e) { fail(e); }
  }));
}

async function familyPage() {
  const { children } = await api('GET', '/school/family/children');
  shell(pageHead('My children', 'View linked children, fee balances and published school reports.') +
    (children.length ? table([{ h: 'Admission no.' }, { h: 'Name' }, { h: 'Class' }, { h: 'Balance owed', r: 1 }, { h: 'Records' }],
      children.map((c) => `<tr><td>${esc(c.admission_no)}</td><td>${esc(c.first_name)} ${esc(c.last_name)}</td><td>${esc(c.class_name || '')}</td><td class="r">${money(c.balance_minor)}</td><td><button class="btn alt" data-l="${c.id}" data-n="${esc(c.first_name)}">Fee ledger</button> <button class="btn alt" data-report-child="${c.id}" data-n="${esc(c.first_name)}">Report cards</button> <button class="btn alt" data-receipts-child="${c.id}" data-n="${esc(c.first_name)}">Receipts</button></td></tr>`))
      : `<div class="panel">${empty('No children linked', 'Ask the school office to link your account to your children.')}</div>`));
  document.querySelectorAll('[data-l]').forEach((b) => b.addEventListener('click', async () => {
    try {
      const l = await api('GET', `/school/family/children/${b.dataset.l}/ledger`);
      dialog(b.dataset.n + ': fee ledger', table([{ h: 'Date' }, { h: 'Description' }, { h: 'Amount', r: 1 }, { h: 'Balance', r: 1 }], l.entries.map((e) => `<tr><td>${day(e.created_at)}</td><td>${esc(e.description || e.entry_type)}</td><td class="r">${Number(e.amount_minor).toLocaleString('en-US')}</td><td class="r">${Number(e.running_balance_minor).toLocaleString('en-US')}</td></tr>`),
        `<tfoot><tr><td colspan="3">Balance owed</td><td class="r">${money(l.balanceMinor)}</td></tr></tfoot>`) + '<div class="foot"><button class="btn" data-close>Close</button></div>', { wide: true });
    } catch (e) { fail(e); }
  }));
  document.querySelectorAll('[data-receipts-child]').forEach((b) => b.addEventListener('click', async () => {
    try {
      const {receipts}=await api('GET',`/school/family/children/${b.dataset.receiptsChild}/receipts`);
      const html=receipts.length?table([{h:'Date'},{h:'Receipt'},{h:'Payment method'},{h:'Allocated to child',r:1},{h:''}],receipts.map(r=>'<tr><td>'+esc(day(r.received_on))+'</td><td>'+esc(r.receipt_no)+'</td><td>'+esc(r.method.replace(/_/g,' '))+'</td><td class="r">'+money(r.allocated_minor)+'</td><td><a href="#/verify/'+encodeURIComponent(r.verify_code)+'">View receipt</a></td></tr>')):'<p class="muted">No posted receipts are linked to this child yet.</p>';
      dialog(b.dataset.n+': payment receipts',html+'<div class="foot"><button class="btn" data-close>Close</button></div>',{wide:true});
    }catch(e){fail(e);}
  }));
  document.querySelectorAll('[data-report-child]').forEach((b) => b.addEventListener('click', async () => {
    try {
      const {reportCards}=await api('GET',`/school/family/children/${b.dataset.reportChild}/report-cards`);
      const html=reportCards.length?reportCards.map(r=>`<section class="panel"><h3>${esc(r.year_name)} · ${esc(r.term_name)}</h3><p><b>Overall:</b> ${esc(r.summary.overallAverage===null?'Not graded':r.summary.overallAverage+'%')} · <b>Grade:</b> ${esc(r.summary.overallGrade||'—')}</p>${table([{h:'Subject'},{h:'Average',r:1},{h:'Grade'},{h:'Remark'}],r.summary.subjects.map(s=>`<tr><td>${esc(s.subjectName)}</td><td class="r">${esc(s.average+'%')}</td><td>${esc(s.grade)}</td><td>${esc(s.remark)}</td></tr>`))}<p>${esc(r.teacher_comment||'')}</p><p>${esc(r.head_comment||'')}</p></section>`).join(''):'<p class="muted">No report cards have been published yet.</p>';
      dialog(b.dataset.n+': published report cards',html+'<div class="foot"><button class="btn" data-close>Close</button></div>',{wide:true});
    }catch(e){fail(e);}
  }));
}

/* ---------- platform pages ---------- */
async function platformOverview() {
  const s = await api('GET', '/platform/stats'), by = s.byStatus || {};
  shell(pageHead('Overview', 'All schools on the platform.') + `<dl class="facts"><div><dt>Registered schools</dt><dd>${s.totalSchools}</dd></div><div><dt>Active</dt><dd>${by.active || 0}</dd></div><div><dt>On trial</dt><dd>${by.trial || 0}</dd></div>
    <div><dt>Awaiting approval</dt><dd>${by.pending || 0}</dd></div><div><dt>Suspended</dt><dd>${by.suspended || 0}</dd></div></dl>
    <dl class="facts"><div><dt>Subscription revenue</dt><dd>${money(s.subscriptionRevenueMinor)}</dd></div><div><dt>Unverified payments</dt><dd>${money(s.outstandingPaymentsMinor)}</dd></div>
    <div><dt>New schools in 30 days</dt><dd>${s.newSchools30d}</dd></div><div><dt>Subscriptions ending within 14 days</dt><dd>${s.expiringWithin14d}</dd></div></dl>
    <div class="panel"><p>Database status: ${esc(s.health.database)}. ${by.pending ? `<a href="#/schools?status=pending">Review ${by.pending} pending application${by.pending > 1 ? 's' : ''}</a>` : 'No applications are waiting.'}</p></div>`);
}
async function schoolsPage() {
  const q = query(), status = q.get('status') || '', text = q.get('q') || '';
  const { schools } = await api('GET', '/platform/schools?' + new URLSearchParams({ ...(status ? { status } : {}), ...(text ? { q: text } : {}) }));
  shell(pageHead('Schools', `${schools.length} shown`) + `<form class="toolbar" id="sf">${field('Search', 'q', `type="search" value="${esc(text)}" placeholder="Name or code"`)}
    ${select('Status', 'status', [{ value: '', label: 'All' }, ...['pending', 'trial', 'active', 'suspended', 'deactivated', 'rejected'].map((v) => ({ value: v, label: v }))])}<div><button class="btn alt" type="submit">Apply filter</button></div></form>` +
    (schools.length ? table([{ h: 'Code' }, { h: 'School' }, { h: 'District' }, { h: 'Status' }, { h: 'Students', r: 1 }, { h: 'Users', r: 1 }, { h: 'Paid until' }, { h: '' }],
      schools.map((s) => `<tr><td>${esc(s.school_code)}</td><td>${esc(s.name)}</td><td>${esc(s.district || '')}</td><td>${statusTag(s.status)}</td><td class="r">${s.students}</td><td class="r">${s.users}</td><td>${esc(s.expires_on || '')}</td>
        <td>${s.status === 'pending' ? `<button class="btn" data-ap="${s.id}" data-n="${esc(s.name)}">Approve</button> <button class="btn danger" data-act="reject" data-id="${s.id}">Reject</button>` : ''}
        ${['trial', 'active'].includes(s.status) ? `<button class="btn alt" data-pay="${s.id}" data-n="${esc(s.name)}">Record payment</button> <button class="btn danger" data-act="suspend" data-id="${s.id}">Suspend</button>` : ''}
        ${['suspended', 'deactivated'].includes(s.status) ? `<button class="btn alt" data-act="reactivate" data-id="${s.id}">Reactivate</button>` : ''}
        ${['trial', 'active', 'suspended'].includes(s.status) ? `<button class="btn alt" data-dir="${s.id}" data-n="${esc(s.name)}" data-code="${esc(s.school_code)}">Directors</button>` : ''}</td></tr>`))
      : `<div class="panel">${empty('No schools match', 'Change the filter, or wait for new registrations.')}</div>`));
  $('#f-status').value = status;
  $('#sf').addEventListener('submit', (e) => { e.preventDefault(); const d = formData(e.target); const p = new URLSearchParams(); if (d.q) p.set('q', d.q); if (d.status) p.set('status', d.status); location.hash = '#/schools' + (p.toString() ? '?' + p : ''); });
  document.querySelectorAll('[data-act]').forEach((b) => b.addEventListener('click', async () => {
    if (!confirm(`${b.dataset.act} this school?`)) return;
    try { await api('POST', `/platform/schools/${b.dataset.id}/${b.dataset.act}`); toast('Done'); render(); } catch (e) { fail(e); }
  }));
  document.querySelectorAll('[data-ap]').forEach((b) => b.addEventListener('click', async () => {
    const { plans } = await api('GET', '/platform/plans');
    dialog('Approve ' + b.dataset.n, `<form id="ap">${select('Plan', 'planCode', plans.filter((p) => p.is_active).map((p) => ({ value: p.code, label: p.name })))}<p class="err" id="aperr" role="alert"></p>
      <div class="foot"><button type="button" class="btn alt" data-close>Cancel</button><button class="btn" type="submit">Approve school</button></div></form>`,
      { onMount: (el, close) => $('#ap', el).addEventListener('submit', async (e) => { e.preventDefault(); try { await api('POST', `/platform/schools/${b.dataset.ap}/approve`, formData(e.target)); close(); toast('School approved'); render(); } catch (err) { $('#aperr', el).textContent = err.message; } }) });
  }));
  document.querySelectorAll('[data-dir]').forEach((b) => b.addEventListener('click', async () => {
    try {
      const { directors } = await api('GET', `/platform/schools/${b.dataset.dir}/directors`);
      dialog('Directors of ' + b.dataset.n, `<p>Use this when a school's Director is locked out or has forgotten the password. They must choose a new one at next sign-in.</p>${table([{ h: 'Name' }, { h: 'Username' }, { h: 'Status' }, { h: '' }],
        directors.map((d) => `<tr><td>${esc(d.full_name)}</td><td>${esc(d.username)}</td><td>${statusTag(d.status)}${d.locked ? ' <span class="tag bad">locked</span>' : ''}</td><td><button class="btn alt" data-rd="${d.id}" data-user="${esc(d.username)}">Reset password</button></td></tr>`))}
        <div class="foot"><button class="btn" data-close>Close</button></div>`, { onMount: (el, close) => el.querySelectorAll('[data-rd]').forEach((r) => r.addEventListener('click', async () => {
          const pw = genPassword();
          if (!confirm(`Reset the password for ${r.dataset.user}? They will be signed out everywhere.`)) return;
          try { await api('POST', `/platform/schools/${b.dataset.dir}/directors/${r.dataset.rd}/reset-password`, { password: pw }); close(); credentialsDialog('Password reset', r.dataset.user, pw, b.dataset.code); } catch (err) { fail(err); }
        })) });
    } catch (e) { fail(e); }
  }));
  document.querySelectorAll('[data-pay]').forEach((b) => b.addEventListener('click', () => {
    dialog('Record payment: ' + b.dataset.n, `<form id="sp"><div class="grid">${field('Amount', 'amount', 'type="number" min="1" step="1" required')}${select('Method', 'method', Object.entries(methodName).map(([value, label]) => ({ value, label })))}${field('Reference', 'reference')}</div>
      <p>Recording a payment extends the subscription by one billing period.</p><p class="err" id="sperr" role="alert"></p><div class="foot"><button type="button" class="btn alt" data-close>Cancel</button><button class="btn" type="submit">Record payment</button></div></form>`,
      { onMount: (el, close) => $('#sp', el).addEventListener('submit', async (e) => { e.preventDefault(); const d = formData(e.target); try { await api('POST', `/platform/schools/${b.dataset.pay}/payments`, { amountMinor: +d.amount, method: d.method, reference: d.reference || undefined }); close(); toast('Payment recorded'); render(); } catch (err) { $('#sperr', el).textContent = err.message; } }) });
  }));
}
async function plansPage() {
  const { plans } = await api('GET', '/platform/plans');
  shell(pageHead('Plans and prices', 'Prices are stored in whole currency units and can be changed at any time.') +
    table([{ h: 'Plan' }, { h: 'Billing' }, { h: 'Price', r: 1 }, { h: 'Student limit', r: 1 }, { h: 'Staff limit', r: 1 }, { h: 'Active' }, { h: '' }],
      plans.map((p) => `<tr><td>${esc(p.name)}</td><td>${esc(p.billing_period)}</td><td><input type="number" min="0" step="1" value="${p.price_minor}" data-price="${p.id}" aria-label="Price for ${esc(p.name)}"></td>
        <td class="r">${p.max_students ?? 'No limit'}</td><td class="r">${p.max_staff ?? 'No limit'}</td><td>${p.is_active ? 'Yes' : 'No'}</td><td><button class="btn alt" data-save="${p.id}">Save price</button> <button class="btn alt" data-tog="${p.id}" data-on="${p.is_active ? 0 : 1}">${p.is_active ? 'Retire' : 'Restore'}</button></td></tr>`)) +
    `<form class="panel spaced" id="np"><h2>New plan</h2><div class="grid">${field('Code', 'code', 'required', 'Short and unique, for example pro_year')}${field('Name', 'name', 'required')}
      ${select('Billing', 'billingPeriod', ['monthly', 'termly', 'annual', 'trial'].map((v) => ({ value: v, label: v })))}${field('Price', 'priceMinor', 'type="number" min="0" step="1" required')}
      ${field('Student limit', 'maxStudents', 'type="number" min="1"', 'Empty means no limit')}${field('Staff limit', 'maxStaff', 'type="number" min="1"')}</div><button class="btn" type="submit">Create plan</button></form>`);
  document.querySelectorAll('[data-save]').forEach((b) => b.addEventListener('click', async () => { try { await api('PATCH', '/platform/plans/' + b.dataset.save, { priceMinor: +$(`[data-price="${b.dataset.save}"]`).value }); toast('Price saved'); } catch (e) { fail(e); } }));
  document.querySelectorAll('[data-tog]').forEach((b) => b.addEventListener('click', async () => { try { await api('PATCH', '/platform/plans/' + b.dataset.tog, { isActive: +b.dataset.on }); render(); } catch (e) { fail(e); } }));
  $('#np').addEventListener('submit', async (e) => {
    e.preventDefault(); const d = formData(e.target);
    try { await api('POST', '/platform/plans', { code: d.code, name: d.name, billingPeriod: d.billingPeriod, priceMinor: +d.priceMinor, maxStudents: d.maxStudents ? +d.maxStudents : null, maxStaff: d.maxStaff ? +d.maxStaff : null }); toast('Plan created'); render(); } catch (err) { fail(err); }
  });
}
async function activityPage() {
  const { logs } = await api('GET', '/platform/audit');
  shell(pageHead('Activity log', 'The 200 most recent actions across the platform.') + (logs.length ? table([{ h: 'Time' }, { h: 'Who' }, { h: 'Action' }, { h: 'School' }, { h: 'Item' }],
    logs.map((l) => `<tr><td>${esc(l.created_at)}</td><td>${esc(l.actor_type)} ${esc(l.actor_id ?? '')}</td><td>${esc(l.action)}</td><td>${esc(l.school_id ?? '')}</td><td>${esc(l.entity || '')} ${esc(l.entity_id || '')}</td></tr>`)) : `<div class="panel">${empty('No activity yet', 'Actions will be recorded here.')}</div>`));
}

/* ---------- router ---------- */

/* ---------- expenses and statements ---------- */
const wholeMoney = (v) => parseInt(String(v || '').replace(/[^\d]/g, ''), 10) || 0;
const todayStr = () => new Date().toISOString().slice(0, 10);
async function expensesPage() {
  const status = query().get('status') || '';
  const [{ expenses, pendingCount, pendingMinor }, accs, cbs] = await Promise.all([
    api('GET', '/finance/expenses' + (status ? '?status=' + encodeURIComponent(status) : '')),
    can('finance.journal') ? api('GET', '/finance/accounts') : { accounts: [] }, can('finance.journal') ? api('GET', '/finance/cashbooks') : { cashbooks: [] }]);
  const tabs = [['', 'All'], ['pending_approval', 'Waiting for approval'], ['approved', 'Approved'], ['rejected', 'Rejected'], ['reversed', 'Reversed']]
    .map(([v, l]) => `<a class="btn ${status === v ? '' : 'alt'}" href="#/expenses${v ? '?status=' + v : ''}">${esc(l)}</a>`).join(' ');
  const rows = expenses.map((e) => `<tr><td>${esc(e.expense_date)}</td><td>${esc(e.payee)}</td><td>${esc(e.description)}${e.decision_note ? `<br><small class="muted">Note: ${esc(e.decision_note)}</small>` : ''}</td><td>${esc(e.account_name)}</td><td>${esc(e.cashbook_name)}</td>
    <td class="r">${Number(e.amount_minor).toLocaleString('en-US')}</td><td>${esc(e.requested_by_name || '')}</td><td>${statusTag(e.status)}</td>
    <td>${e.status === 'pending_approval' && can('finance.approve') ? `<button class="btn" data-ap="${e.id}">Approve</button> <button class="btn danger" data-rj="${e.id}">Reject</button>` : ''}${e.status === 'approved' && can('finance.approve') ? `<button class="btn alt" data-rv="${e.id}">Reverse</button>` : ''}</td></tr>`);
  shell(pageHead('Expenses', 'Money paid out. A request is only posted to the books once someone with approval rights approves it.', can('finance.journal') ? '<button class="btn" id="ne">New expense</button>' : '') +
    `<dl class="facts"><div><dt>Waiting for approval</dt><dd class="owe">${pendingCount}</dd></div><div><dt>Value waiting</dt><dd>${money(pendingMinor)}</dd></div></dl><div class="actions spaced-b">${tabs}</div>` +
    (rows.length ? table([{ h: 'Date' }, { h: 'Paid to' }, { h: 'What for' }, { h: 'Account' }, { h: 'Paid from' }, { h: 'Amount', r: 1 }, { h: 'Requested by' }, { h: 'Status' }, { h: '' }], rows)
      : `<div class="panel">${empty('No expenses here', can('finance.journal') ? 'Use New expense to record money the school needs to pay out.' : 'Expenses will appear here once the bursar records them.')}</div>`));
  const ask = (title, label, path, id, done) => dialog(title, `<form id="rf"><div class="field"><label for="f-reason">${esc(label)}</label><input id="f-reason" name="reason" required minlength="5" maxlength="300" autocomplete="off"></div><p class="err" id="rferr" role="alert"></p><div class="foot"><button type="button" class="btn alt" data-close>Cancel</button><button class="btn" type="submit">Confirm</button></div></form>`,
    { onMount: (el, close) => $('#rf', el).addEventListener('submit', async (ev) => { ev.preventDefault(); try { await api('POST', `/finance/expenses/${id}/${path}`, formData(ev.target)); close(); toast(done); render(); } catch (err) { $('#rferr', el).textContent = err.message; } }) });
  document.querySelectorAll('[data-ap]').forEach((b) => b.addEventListener('click', async () => { b.disabled = true; try { const r = await api('POST', `/finance/expenses/${b.dataset.ap}/approve`); toast('Approved and posted as ' + r.journalNo); render(); } catch (e) { b.disabled = false; fail(e); } }));
  document.querySelectorAll('[data-rj]').forEach((b) => b.addEventListener('click', () => ask('Reject this expense', 'Reason (the requester will see it)', 'reject', b.dataset.rj, 'Expense rejected')));
  document.querySelectorAll('[data-rv]').forEach((b) => b.addEventListener('click', () => ask('Reverse this expense', 'Reason for the reversal', 'reverse', b.dataset.rv, 'Expense reversed')));
  const ne = $('#ne');
  if (ne) ne.addEventListener('click', () => {
    const exp = accs.accounts.filter((x) => x.type === 'expense');
    dialog('New expense', `<form id="xf"><div class="grid">${field('Paid to', 'payee', 'required maxlength="120" autocomplete="off"')}${field('What it is for', 'description', 'required maxlength="300" autocomplete="off"')}
      ${select('Expense account', 'expenseAccountId', exp.map((x) => ({ value: x.id, label: `${x.code} ${x.name}` })))}${select('Paid from', 'cashbookId', cbs.cashbooks.map((x) => ({ value: x.id, label: x.name })))}
      ${field('Amount', 'amount', 'required inputmode="numeric" autocomplete="off"', state.school?.currency || 'UGX')}${field('Date', 'expenseDate', `type="date" value="${todayStr()}"`)}</div>
      <p class="muted">${can('finance.approve') ? 'You can approve this yourself afterwards if the school allows it.' : 'It will be sent for approval.'}</p><p class="err" id="xferr" role="alert"></p>
      <div class="foot"><button type="button" class="btn alt" data-close>Cancel</button><button class="btn" type="submit">Send request</button></div></form>`,
      { onMount: (el, close) => $('#xf', el).addEventListener('submit', async (ev) => {
        ev.preventDefault(); const d = formData(ev.target);
        try { await api('POST', '/finance/expenses', { payee: d.payee, description: d.description, expenseAccountId: Number(d.expenseAccountId), cashbookId: Number(d.cashbookId), amountMinor: wholeMoney(d.amount), expenseDate: d.expenseDate }); close(); toast('Expense recorded'); render(); }
        catch (err) { $('#xferr', el).textContent = err.message; }
      }) });
  });
}
const stmtRows = (list) => list.map((r) => `<tr><td>${esc(r.code)}</td><td>${esc(r.name)}</td><td class="r">${Number(r.amountMinor).toLocaleString('en-US')}</td></tr>`).join('') || '<tr><td colspan="3" class="muted">Nothing in this period</td></tr>';
const stmtTotal = (label, v) => `<tr class="total"><td colspan="2"><b>${esc(label)}</b></td><td class="r"><b>${Number(v).toLocaleString('en-US')}</b></td></tr>`;
async function statementsPage() {
  const q = query(), to = q.get('to') || todayStr(), from = q.get('from') || to.slice(0, 4) + '-01-01';
  let ie, bs;
  try { [ie, bs] = await Promise.all([api('GET', `/finance/reports/income-expenditure?from=${from}&to=${to}`), api('GET', `/finance/reports/balance-sheet?asOf=${to}`)]); }
  catch (e) { shell(pageHead('Financial statements', 'Income and expenditure, and the balance sheet.') + `<div class="panel"><p class="err">${esc(e.message)}</p></div>`); return; }
  const body = `<h2>Income and expenditure, ${esc(from)} to ${esc(to)}</h2><div class="table-wrap"><table><thead><tr><th>Code</th><th>Account</th><th class="r">${esc(state.school?.currency || 'UGX')}</th></tr></thead><tbody>
      <tr><td colspan="3"><b>Income</b></td></tr>${stmtRows(ie.income)}${stmtTotal('Total income', ie.totalIncomeMinor)}
      <tr><td colspan="3"><b>Expenditure</b></td></tr>${stmtRows(ie.expenses)}${stmtTotal('Total expenditure', ie.totalExpenseMinor)}
      ${stmtTotal(ie.surplusMinor >= 0 ? 'Surplus for the period' : 'Deficit for the period', ie.surplusMinor)}</tbody></table></div>
    <h2 class="spaced">Balance sheet as at ${esc(bs.asOf)}</h2><div class="table-wrap"><table><thead><tr><th>Code</th><th>Account</th><th class="r">${esc(state.school?.currency || 'UGX')}</th></tr></thead><tbody>
      <tr><td colspan="3"><b>Assets</b></td></tr>${stmtRows(bs.assets)}${stmtTotal('Total assets', bs.totalAssetsMinor)}
      <tr><td colspan="3"><b>Liabilities</b></td></tr>${stmtRows(bs.liabilities)}${stmtTotal('Total liabilities', bs.totalLiabilitiesMinor)}
      <tr><td colspan="3"><b>Equity</b></td></tr>${stmtRows(bs.equity)}<tr><td></td><td>Surplus to date</td><td class="r">${Number(bs.surplusMinor).toLocaleString('en-US')}</td></tr>${stmtTotal('Total equity', bs.totalEquityMinor)}</tbody></table></div>
    <p class="${bs.balanced ? 'muted' : 'err'} spaced">${bs.balanced ? 'The books balance: assets equal liabilities plus equity.' : 'The books do not balance. Contact support.'}</p>`;
  shell(pageHead('Financial statements', 'Worked out from posted entries only. Reversals are already netted off.', '<button class="btn alt" id="pr" type="button">Print</button>') +
    `<form class="toolbar" id="sf">${field('From', 'from', `type="date" value="${esc(from)}"`)}${field('To (and balance sheet date)', 'to', `type="date" value="${esc(to)}"`)}<div><button class="btn" type="submit">Show</button></div></form><div id="stmts">${body}</div>`);
  $('#sf').addEventListener('submit', (e) => { e.preventDefault(); const d = formData(e.target); location.hash = `#/statements?from=${d.from}&to=${d.to}`; });
  $('#pr').addEventListener('click', () => { $('#print-root').innerHTML = `<div class="receipt-doc"><h2>${esc(shownName(state.shown))}: financial statements</h2>${$('#stmts').innerHTML}</div>`; window.print(); });
}
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function monthlyPanel(months) {
  const max = Math.max(1, ...months.flatMap((m) => [m.incomeMinor, m.expenseMinor]));
  if (months.every((m) => !m.incomeMinor && !m.expenseMinor)) return `<div class="panel"><h2>Income and expenditure</h2>${empty('Nothing posted yet', 'Money received and paid out will show here month by month.')}</div>`;
  return `<div class="panel"><h2>Income and expenditure</h2><p class="muted">Money received against money paid out, by month.</p><div class="chartbars" role="img" aria-label="Income and expenditure for the last ${months.length} months">${months.map((m) =>
    `<div class="mcol"><div class="bars"><i class="bar inc" data-h="${Math.round(m.incomeMinor / max * 100)}" title="Income ${esc(money(m.incomeMinor))}"></i><i class="bar exp" data-h="${Math.round(m.expenseMinor / max * 100)}" title="Expenditure ${esc(money(m.expenseMinor))}"></i></div><span>${MONTHS[Number(m.month.slice(5)) - 1]}</span></div>`).join('')}</div>
    <p class="legend"><span class="sq inc"></span>Income <span class="sq exp"></span>Expenditure</p></div>`;
}


/* ---------- Simple built-in calculator ---------- */
let calcState = { display: '0', stored: null, op: null, fresh: true };
function calculatorPage() {
  calcState = { display: '0', stored: null, op: null, fresh: true };
  const keys = [
    ['AC','clear','utility'], ['±','sign','utility'], ['%','percent','utility'], ['÷','op:÷','operator'],
    ['7','digit:7',''], ['8','digit:8',''], ['9','digit:9',''], ['×','op:×','operator'],
    ['4','digit:4',''], ['5','digit:5',''], ['6','digit:6',''], ['−','op:−','operator'],
    ['1','digit:1',''], ['2','digit:2',''], ['3','digit:3',''], ['+','op:+','operator'],
    ['⌫','back','utility'], ['0','digit:0','zero'], ['.','decimal',''], ['=','equals','equals']
  ];
  shell(pageHead('Calculator', 'A simple calculator for everyday school and office calculations.') +
    '<section class="panel calc-panel"><div class="calc-display" id="calc-display" aria-live="polite" aria-label="Calculator display">0</div><div class="calc-grid">' +
    keys.map(([label, action, cls]) => '<button type="button" class="calc-key '+cls+'" data-calc="'+action+'" aria-label="'+(label==='⌫'?'Backspace':label)+'">'+label+'</button>').join('') +
    '</div><p class="muted calc-hint">Use the buttons or your keyboard. Calculations are performed on this device.</p></section>');
}
function calcInput(action) {
  const c = calcState;
  const show = () => { const el = document.querySelector('#calc-display'); if (el) el.textContent = c.display; };
  if (action.startsWith('digit:')) {
    const d = action.slice(6);
    c.display = c.fresh || c.display === '0' ? d : (c.display.length < 16 ? c.display + d : c.display);
    c.fresh = false;
  } else if (action === 'decimal') {
    if (c.fresh) { c.display = '0.'; c.fresh = false; }
    else if (!c.display.includes('.')) c.display += '.';
  } else if (action === 'clear') {
    c.display = '0'; c.stored = null; c.op = null; c.fresh = true;
  } else if (action === 'back') {
    if (!c.fresh) c.display = c.display.length > 1 ? c.display.slice(0,-1) : '0';
    if (c.display === '-') c.display = '0';
  } else if (action === 'sign') {
    if (c.display !== '0') c.display = c.display.startsWith('-') ? c.display.slice(1) : '-'+c.display;
  } else if (action === 'percent') {
    c.display = String(Number(c.display) / 100); c.fresh = true;
  } else if (action.startsWith('op:')) {
    c.stored = Number(c.display); c.op = action.slice(3); c.fresh = true;
  } else if (action === 'equals' && c.op && c.stored !== null) {
    const a = c.stored, b = Number(c.display);
    let result = c.op === '+' ? a+b : c.op === '−' ? a-b : c.op === '×' ? a*b : b === 0 ? NaN : a/b;
    c.display = Number.isFinite(result) ? String(Number(result.toPrecision(12))) : 'Error';
    c.stored = null; c.op = null; c.fresh = true;
  }
  show();
}
async function attendancePage() {
  const classes = (await api('GET', '/school/classes')).classes || [];
  const q = query(), selectedClass = q.get('classId') || String(classes[0]?.id || '');
  const day = q.get('day') || todayStr();
  const options = classes.map(c => `<option value="${c.id}" ${String(c.id)===selectedClass?'selected':''}>${esc(c.name)}${c.stream?' · '+esc(c.stream):''}</option>`).join('');
  shell(pageHead('Daily attendance', 'Record and review each class register by date.') +
    (classes.length ? `<form class="toolbar panel" id="attendance-filter">
      <div class="field"><label for="attendance-class">Class</label><select id="attendance-class" name="classId" required>${options}</select></div>
      <div class="field"><label for="attendance-day">Date</label><input id="attendance-day" name="day" type="date" value="${esc(day)}" required></div>
      <div><button class="btn" type="submit">Load register</button></div>
    </form><div id="attendance-register" class="panel"><p class="muted">Loading register…</p></div>`
    : `<div class="panel">${empty('No classes yet', 'Create classes in School setup before recording attendance.')}</div>`));
  if (!classes.length) return;
  const load = async () => {
    const classId = $('#attendance-class').value, date = $('#attendance-day').value;
    if (!date) return;
    location.hash = `#/attendance?classId=${encodeURIComponent(classId)}&day=${encodeURIComponent(date)}`;
    const host = $('#attendance-register');
    host.innerHTML = '<p class="muted">Loading register…</p>';
    try {
      const data = await api('GET', `/school/attendance?classId=${encodeURIComponent(classId)}&day=${encodeURIComponent(date)}`);
      if (!data.students.length) { host.innerHTML = `<p class="muted">${esc(data.class.name)} has no active students for this register.</p>`; return; }
      host.innerHTML = `<div class="head"><div><h2>${esc(data.class.name)}${data.class.stream?' · '+esc(data.class.stream):''}</h2><p class="muted">${esc(date)} · ${data.students.length} students</p></div><span class="tag">${data.students.filter(x=>x.status).length} marked</span></div>
        <form id="attendance-form"><div class="table-wrap"><table><thead><tr><th>Admission no.</th><th>Student</th><th>Attendance</th></tr></thead><tbody>${data.students.map(st=>`<tr><td>${esc(st.admission_no)}</td><td>${esc([st.first_name,st.other_names,st.last_name].filter(Boolean).join(' '))}</td><td><select data-attendance-student="${st.id}" aria-label="Attendance for ${esc(st.first_name)} ${esc(st.last_name)}" ${can('attendance.write')?'':'disabled'}>
          ${[['','Not marked'],['present','Present'],['absent','Absent'],['late','Late'],['excused','Excused']].map(([v,l])=>`<option value="${v}" ${(st.status||'')===v?'selected':''}>${l}</option>`).join('')}
        </select></td></tr>`).join('')}</tbody></table></div>
        ${can('attendance.write')?'<div class="actions spaced"><button class="btn" type="submit">Save attendance</button></div>':'<p class="muted spaced">You have read-only access to this register.</p>'}
        <p class="err" id="attendance-error" role="alert"></p></form>`;
      const form = $('#attendance-form');
      if (form && can('attendance.write')) form.addEventListener('submit', async e => {
        e.preventDefault();
        const records = [...form.querySelectorAll('[data-attendance-student]')].filter(x=>x.value).map(x=>({studentId:Number(x.dataset.attendanceStudent),status:x.value}));
        if (!records.length) { $('#attendance-error').textContent='Choose an attendance status for at least one student.'; return; }
        const button=form.querySelector('button[type="submit"]'); button.disabled=true;
        try { const result=await api('POST','/school/attendance/bulk',{classId:Number(classId),day:date,records}); if(result.queued) toast('Attendance saved on this device and will sync when you reconnect.'); else { toast(`Saved attendance for ${result.saved} students.`); await loadRegisterOnly(); } }
        catch(err) { $('#attendance-error').textContent=err.message; }
        finally { button.disabled=false; }
      });
    } catch (err) { host.innerHTML=`<p class="err" role="alert">${esc(err.message)}</p>`; }
  };
  const loadRegisterOnly = async () => {
    const data = await api('GET', `/school/attendance?classId=${encodeURIComponent($('#attendance-class').value)}&day=${encodeURIComponent($('#attendance-day').value)}`);
    const selects = [...document.querySelectorAll('[data-attendance-student]')];
    for (const select of selects) {
      const row=data.students.find(x=>String(x.id)===select.dataset.attendanceStudent);
      if (row) select.value=row.status || '';
    }
  };
  $('#attendance-filter').addEventListener('submit', e => { e.preventDefault(); load(); });
  await load();
}
async function marksPage() {
  const [{ classes }, { terms }, { subjects }, { assessments }] = await Promise.all([
    api('GET','/school/classes'), api('GET','/school/academic/terms'),
    api('GET','/school/academic/subjects'), api('GET','/school/academic/assessments')
  ]);
  const q=query(), classId=q.get('classId')||String(classes[0]?.id||''), termId=q.get('termId')||String(terms.find(t=>t.is_current)?.id||terms[0]?.id||'');
  const selected=assessments.find(a=>String(a.id)===q.get('assessmentId')) || assessments.find(a=>String(a.class_id)===classId&&String(a.term_id)===termId) || assessments[0];
  const options=(rows, val, label, current)=>rows.map(x=>'<option value="'+esc(x[val])+'" '+(String(x[val])===String(current)?'selected':'')+'>'+esc(label(x))+'</option>').join('');
  shell(pageHead('Marks and assessments','Create class assessments, enter scores and review saved marks.')+
    '<div class="panel"><form id="marks-filter" class="toolbar">'+
    '<div class="field"><label for="marks-class">Class</label><select id="marks-class" name="classId">'+options(classes,'id',x=>x.name+(x.stream?' · '+x.stream:''),classId)+'</select></div>'+
    '<div class="field"><label for="marks-term">Academic term</label><select id="marks-term" name="termId">'+options(terms,'id',x=>x.year+' · '+x.name,termId)+'</select></div>'+
    '<div class="field"><label for="marks-assessment">Assessment</label><select id="marks-assessment" name="assessmentId">'+options(assessments.filter(a=>String(a.class_id)===classId&&String(a.term_id)===termId),'id',x=>x.subject_name+' · '+x.name,selected?.id||'')+'</select></div>'+
    '<div><button class="btn" type="submit">Load marks</button></div></form></div>'+
    (can('marks.write')?'<section class="panel"><h2>Create assessment</h2><form id="assessment-create" class="grid">'+
      '<div class="field"><label>Assessment name</label><input name="name" required maxlength="100" placeholder="Mid-term test"></div>'+
      '<div class="field"><label>Subject</label><select name="subjectId" required>'+options(subjects,'id',x=>x.name,subjects[0]?.id)+'</select></div>'+
      '<div class="field"><label>Maximum score</label><input name="maxScore" type="number" min="1" max="10000" step="0.5" value="100" required></div>'+
      '<div class="field"><label>Weight</label><input name="weight" type="number" min="0.1" max="100" step="0.1" value="1" required></div>'+
      '<button class="btn" type="submit">Create assessment</button><p class="err" id="assessment-error" role="alert"></p></form></section>':'')+
    '<section class="panel" id="marks-workspace"><p class="muted">Loading marks…</p></section>');
  const filter=$('#marks-filter'), classSel=$('#marks-class'), termSel=$('#marks-term'), assessSel=$('#marks-assessment');
  const refreshAssessments=async()=>{
    const fresh=(await api('GET','/school/academic/assessments?classId='+encodeURIComponent(classSel.value)+'&termId='+encodeURIComponent(termSel.value))).assessments;
    assessSel.innerHTML=options(fresh,'id',x=>x.subject_name+' · '+x.name,fresh[0]?.id||'');
    return fresh;
  };
  classSel.addEventListener('change',refreshAssessments); termSel.addEventListener('change',refreshAssessments);
  filter.addEventListener('submit',e=>{e.preventDefault();location.hash='#/marks?classId='+encodeURIComponent(classSel.value)+'&termId='+encodeURIComponent(termSel.value)+'&assessmentId='+encodeURIComponent(assessSel.value);});
  const create=$('#assessment-create');
  if(create) create.addEventListener('submit',async e=>{
    e.preventDefault(); const d=Object.fromEntries(new FormData(create).entries());
    try { const a=await api('POST','/school/academic/assessments',{...d,classId:Number(classSel.value),termId:Number(termSel.value),subjectId:Number(d.subjectId),maxScore:Number(d.maxScore),weight:Number(d.weight)}); toast('Assessment created.'); location.hash='#/marks?classId='+classSel.value+'&termId='+termSel.value+'&assessmentId='+a.id; }
    catch(err){$('#assessment-error').textContent=err.message;}
  });
  const load=async()=>{
    const id=assessSel.value||selected?.id, host=$('#marks-workspace');
    if(!id){host.innerHTML='<p class="muted">No assessment exists for this class and term. Create one above first.</p>';return;}
    try{
      const data=await api('GET','/school/academic/assessments/'+encodeURIComponent(id)+'/marks');
      host.innerHTML='<div class="head"><div><h2>'+esc(data.assessment.name)+'</h2><p class="muted">'+esc(data.assessment.max_score)+' maximum marks · '+data.students.length+' students</p></div></div>'+
        (data.students.length?'<form id="marks-form"><div class="table-wrap"><table><thead><tr><th>Admission no.</th><th>Student</th><th>Score / '+esc(data.assessment.max_score)+'</th></tr></thead><tbody>'+
        data.students.map(s=>'<tr><td>'+esc(s.admission_no)+'</td><td>'+esc(s.first_name+' '+s.last_name)+'</td><td><input type="number" min="0" max="'+esc(data.assessment.max_score)+'" step="0.5" data-mark-student="'+s.id+'" value="'+(s.score===null?'':esc(s.score))+'" '+(can('marks.write')?'':'disabled')+' aria-label="Score for '+esc(s.first_name+' '+s.last_name)+'"></td></tr>').join('')+
        '</tbody></table></div>'+(can('marks.write')?'<div class="actions spaced"><button class="btn" type="submit">Save marks</button></div>':'<p class="muted">Read-only marks access.</p>')+'<p class="err" id="marks-error" role="alert"></p></form>':'<p class="muted">No active students in this class.</p>');
      $('#marks-form')?.addEventListener('submit',async ev=>{
        ev.preventDefault();const records=[...host.querySelectorAll('[data-mark-student]')].filter(x=>x.value!=='').map(x=>({studentId:Number(x.dataset.markStudent),score:Number(x.value)}));
        if(!records.length){$('#marks-error').textContent='Enter at least one score.';return;}
        const btn=host.querySelector('button[type=submit]');btn.disabled=true;
        try{const r=await api('POST','/school/academic/assessments/'+encodeURIComponent(id)+'/marks',{records});if(r.queued)toast('Marks saved on this device and will sync when you reconnect.');else toast('Saved marks for '+r.saved+' students.');}
        catch(err){$('#marks-error').textContent=err.message;}finally{btn.disabled=false;}
      });
    }catch(err){host.innerHTML='<p class="err" role="alert">'+esc(err.message)+'</p>';}
  };
  await load();
}
async function reportCardsPage() {
  const [{classes},{terms},{scales}]=await Promise.all([
    api('GET','/school/classes'),api('GET','/school/academic/terms'),api('GET','/school/academic/grading-scales')
  ]);
  const q=query(), classId=q.get('classId')||String(classes[0]?.id||''), termId=q.get('termId')||String(terms.find(t=>t.is_current)?.id||terms[0]?.id||'');
  const opts=(rows,value,label,current)=>rows.map(x=>'<option value="'+esc(x[value])+'" '+(String(x[value])===String(current)?'selected':'')+'>'+esc(label(x))+'</option>').join('');
  shell(pageHead('Report cards','Generate term results, review comments and publish reports to the parent portal.')+
    '<section class="panel"><form id="reports-filter" class="toolbar">'+
    '<div class="field"><label>Class</label><select id="report-class">'+opts(classes,'id',x=>x.name+(x.stream?' · '+x.stream:''),classId)+'</select></div>'+
    '<div class="field"><label>Term</label><select id="report-term">'+opts(terms,'id',x=>x.year+' · '+x.name,termId)+'</select></div>'+
    (can('reports.publish')?'<div class="field"><label>Grading scale</label><select id="report-scale">'+opts(scales,'id',x=>x.name,scales[0]?.id)+'</select></div><button class="btn" type="submit">Generate report cards</button>':'')+
    '</form><p class="muted">Reports use the weighted assessment scores recorded for each subject. Check your grading scale before publishing.</p><p class="err" id="report-error" role="alert"></p></section>'+
    (can('school.manage')?'<section class="panel"><h2>Create a grading scale</h2><p class="muted">Set your school’s own grade boundaries. The suggested labels can be changed.</p><form id="grade-scale" class="grid">'+
      '<div class="field"><label>Scale name</label><input name="name" required maxlength="80" placeholder="School term scale"></div>'+
      '<div class="field"><label>Grade A minimum</label><input name="aMin" type="number" min="0" max="100" step="0.01" value="80" required></div>'+
      '<div class="field"><label>Grade B minimum</label><input name="bMin" type="number" min="0" max="100" step="0.01" value="70" required></div>'+
      '<div class="field"><label>Grade C minimum</label><input name="cMin" type="number" min="0" max="100" step="0.01" value="60" required></div>'+
      '<div class="field"><label>Grade D minimum</label><input name="dMin" type="number" min="0" max="100" step="0.01" value="50" required></div>'+
      '<button class="btn alt" type="submit">Save grading scale</button><p class="err" id="scale-error" role="alert"></p></form></section>':'')+
    '<section class="panel" id="report-list"><p class="muted">Loading report cards…</p></section>');
  const load=async()=>{
    const c=$('#report-class').value,t=$('#report-term').value;
    const host=$('#report-list');
    try{
      const data=await api('GET','/school/academic/report-cards?classId='+encodeURIComponent(c)+'&termId='+encodeURIComponent(t));
      host.innerHTML='<h2>'+esc(data.term.name)+' · Report cards</h2>'+
      (data.reportCards.length?'<div class="table-wrap"><table><thead><tr><th>Admission no.</th><th>Student</th><th>Average</th><th>Grade</th><th>Status</th><th>Action</th></tr></thead><tbody>'+
      data.reportCards.map(r=>'<tr><td>'+esc(r.admission_no)+'</td><td>'+esc(r.first_name+' '+r.last_name)+'</td><td>'+(r.summary.overallAverage===null?'—':esc(r.summary.overallAverage+'%'))+'</td><td>'+esc(r.summary.overallGrade||'—')+'</td><td>'+(r.published?'<span class="tag ok">Published</span>':'<span class="tag">Draft</span>')+'</td><td>'+(can('reports.publish')&&!r.published?'<button class="btn alt" type="button" data-publish-report="'+r.id+'">Publish</button>':'')+'</td></tr>').join('')+
      '</tbody></table></div>':'<p class="muted">No report cards generated for this class and term yet.</p>');
      host.querySelectorAll('[data-publish-report]').forEach(btn=>btn.addEventListener('click',async()=>{
        btn.disabled=true;try{await api('POST','/school/academic/report-cards/'+btn.dataset.publishReport+'/publish',{});toast('Report card published to the parent portal.');await load();}catch(err){btn.disabled=false;$('#report-error').textContent=err.message;}
      }));
    }catch(err){host.innerHTML='<p class="err">'+esc(err.message)+'</p>';}
  };
  $('#reports-filter').addEventListener('submit',async e=>{
    e.preventDefault();
    if(!can('reports.publish')) return;
    try{await api('POST','/school/academic/report-cards/generate',{classId:Number($('#report-class').value),termId:Number($('#report-term').value),scaleId:Number($('#report-scale').value)});toast('Report cards generated as drafts. Review before publishing.');await load();}
    catch(err){$('#report-error').textContent=err.message;}
  });
  const scaleForm=$('#grade-scale');
  if(scaleForm) scaleForm.addEventListener('submit',async e=>{
    e.preventDefault();const d=Object.fromEntries(new FormData(scaleForm).entries()), a=Number(d.aMin),b=Number(d.bMin),c=Number(d.cMin),v=Number(d.dMin);
    try{
      if(!(a>b&&b>c&&c>v&&v>0)) throw new Error('Set descending grade boundaries above zero.');
      const bands=[{minScore:a,maxScore:100,grade:'A'},{minScore:b,maxScore:Number((a-0.01).toFixed(2)),grade:'B'},{minScore:c,maxScore:Number((b-0.01).toFixed(2)),grade:'C'},{minScore:v,maxScore:Number((c-0.01).toFixed(2)),grade:'D'},{minScore:0,maxScore:Number((v-0.01).toFixed(2)),grade:'E'}];
      await api('POST','/school/academic/grading-scales',{name:d.name,bands});toast('Grading scale saved.');location.hash='#/reports?classId='+$('#report-class').value+'&termId='+$('#report-term').value;
    }catch(err){$('#scale-error').textContent=err.message;}
  });
  await load();
}
async function teacherAssignmentsPage() {
  const [{users},{classes},{subjects},{assignments}]=await Promise.all([
    api('GET','/school/users'),api('GET','/school/classes'),api('GET','/school/academic/subjects'),api('GET','/school/teacher-assignments')
  ]);
  const teachers=users.filter(u=>u.role==='teacher'&&u.status==='active');
  const options=(rows,val,label)=>rows.map(x=>'<option value="'+esc(x[val])+'">'+esc(label(x))+'</option>').join('');
  shell(pageHead('Teaching assignments','Assign teachers to their classes and subjects. These assignments control their attendance and marks access.')+
    (teachers.length&&classes.length?'<section class="panel"><h2>New assignment</h2><form id="teacher-assignment" class="grid">'+
      '<div class="field"><label>Teacher</label><select name="teacherUserId" required>'+options(teachers,'id',x=>x.full_name)+'</select></div>'+
      '<div class="field"><label>Class</label><select name="classId" required>'+options(classes,'id',x=>x.name+(x.stream?' · '+x.stream:''))+'</select></div>'+
      '<div class="field"><label>Subject</label><select name="subjectId"><option value="">Class teacher / all-subject attendance</option>'+options(subjects,'id',x=>x.name)+'</select></div>'+
      '<label class="check"><input type="checkbox" name="isClassTeacher"> Class teacher</label>'+
      '<button class="btn" type="submit">Save assignment</button><p class="err" id="assignment-error" role="alert"></p></form></section>':'<section class="panel"><p class="muted">Create an active teacher account and at least one class before assigning teaching duties.</p></section>')+
    '<section class="panel" id="assignment-list"><h2>Current assignments</h2>'+
    (assignments.length?table([{h:'Teacher'},{h:'Class'},{h:'Subject'},{h:'Role'},{h:''}],assignments.map(a=>'<tr><td>'+esc(a.teacher_name)+'</td><td>'+esc(a.class_name+(a.stream?' · '+a.stream:''))+'</td><td>'+esc(a.subject_name||'All subjects')+'</td><td>'+(a.is_class_teacher?'Class teacher':'Subject teacher')+'</td><td><button class="btn danger" type="button" data-remove-assignment="'+a.id+'">Remove</button></td></tr>')):'<p class="muted">No teacher assignments yet.</p>')+'</section>');
  $('#teacher-assignment')?.addEventListener('submit',async e=>{
    e.preventDefault();const d=formData(e.target);
    try{await api('POST','/school/teacher-assignments',{...d,teacherUserId:Number(d.teacherUserId),classId:Number(d.classId),subjectId:d.subjectId||null,isClassTeacher:!!e.target.querySelector('[name=isClassTeacher]').checked});toast('Teacher assignment saved.');render();}
    catch(err){$('#assignment-error').textContent=err.message;}
  });
  document.querySelectorAll('[data-remove-assignment]').forEach(btn=>btn.addEventListener('click',async()=>{
    if(!confirm('Remove this teacher assignment?'))return;
    try{await api('DELETE','/school/teacher-assignments/'+btn.dataset.removeAssignment);toast('Assignment removed.');render();}
    catch(err){fail(err);}
  }));
}
async function timetablePage() {
  const [{classes},{subjects},{entries}] = await Promise.all([
    api('GET','/school/classes'),api('GET','/school/academic/subjects'),api('GET','/school/timetable')
  ]);
  const users = can('timetable.manage') ? (await api('GET','/school/users')).users || [] : [];
  const teachers = users.filter(u=>u.role==='teacher'&&u.status==='active');
  const days=['','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'];
  const opts=(rows,val,label)=>rows.map(x=>'<option value="'+esc(x[val])+'">'+esc(label(x))+'</option>').join('');
  const form = can('timetable.manage') && classes.length && subjects.length
    ? '<section class="panel"><h2>Add a lesson</h2><form id="timetable-form" class="grid">'+
      '<div class="field"><label>Class</label><select name="classId" required>'+opts(classes,'id',x=>x.name+(x.stream?' · '+x.stream:''))+'</select></div>'+
      '<div class="field"><label>Subject</label><select name="subjectId" required>'+opts(subjects,'id',x=>x.name)+'</select></div>'+
      '<div class="field"><label>Teacher</label><select name="teacherUserId"><option value="">Not assigned</option>'+opts(teachers,'id',x=>x.full_name)+'</select></div>'+
      '<div class="field"><label>Day</label><select name="weekday" required>'+days.slice(1).map((d,i)=>'<option value="'+(i+1)+'">'+d+'</option>').join('')+'</select></div>'+
      '<div class="field"><label>Starts</label><input name="startsAt" type="time" required></div>'+
      '<div class="field"><label>Ends</label><input name="endsAt" type="time" required></div>'+
      '<div class="field"><label>Room</label><input name="room" maxlength="80" placeholder="e.g. Room 4"></div>'+
      '<button class="btn" type="submit">Save lesson</button><p class="err" id="timetable-error" role="alert"></p></form></section>'
    : '';
  const rows = entries.map(e=>'<tr><td>'+days[e.weekday]+'</td><td>'+esc(e.starts_at)+'–'+esc(e.ends_at)+'</td><td>'+esc(e.class_name+(e.stream?' · '+e.stream:''))+'</td><td>'+esc(e.subject_name)+'</td><td>'+esc(e.teacher_name||'Unassigned')+'</td><td>'+esc(e.room||'—')+'</td>'+(can('timetable.manage')?'<td><button class="btn danger small" data-timetable-delete="'+e.id+'">Remove</button></td>':'')+'</tr>').join('');
  shell(pageHead('Class timetable','Weekly lesson schedules, with class and teacher clash protection.')+
    form+'<section class="panel"><h2>Weekly timetable</h2>'+
    (entries.length?table([{h:'Day'},{h:'Time'},{h:'Class'},{h:'Subject'},{h:'Teacher'},{h:'Room'},...(can('timetable.manage')?[{h:''}]:[])],rows):empty('No lessons scheduled','Add lessons to build the weekly timetable.'))+'</section>');
  const formEl=$('#timetable-form');
  if(formEl) formEl.addEventListener('submit',async e=>{
    e.preventDefault();const b=Object.fromEntries(new FormData(formEl).entries());
    try{await api('POST','/school/timetable',b);toast('Lesson saved');await timetablePage();}
    catch(err){const el=$('#timetable-error');if(el)el.textContent=err.message;else fail(err);}
  });
  document.querySelectorAll('[data-timetable-delete]').forEach(btn=>btn.addEventListener('click',async()=>{
    if(!confirm('Remove this lesson from the timetable?'))return;
    try{await api('DELETE','/school/timetable/'+btn.dataset.timetableDelete);toast('Lesson removed');await timetablePage();}catch(e){fail(e);}
  }));
}
async function libraryPage() {
  const [{books},{loans}] = await Promise.all([api('GET','/school/library/books'),api('GET','/school/library/loans')]);
  const students=can('students.read')?(await api('GET','/school/students')).students||[]:[];
  const options=(rows,val,label)=>rows.map(x=>'<option value="'+esc(x[val])+'">'+esc(label(x))+'</option>').join('');
  const form=can('library.manage')?'<section class="panel"><h2>Add a book</h2><form id="library-book" class="grid"><div class="field"><label>Title</label><input name="title" required maxlength="160"></div><div class="field"><label>Author</label><input name="author" maxlength="120"></div><div class="field"><label>ISBN</label><input name="isbn" maxlength="40"></div><div class="field"><label>Category</label><input name="category" maxlength="80"></div><div class="field"><label>Copies</label><input name="totalCopies" type="number" min="1" value="1" required></div><button class="btn">Add book</button></form></section>'+
    (students.length?'<section class="panel"><h2>Issue a book</h2><form id="library-loan" class="grid"><div class="field"><label>Book</label><select name="bookId" required>'+options(books.filter(b=>b.available_copies>0),'id',b=>b.title+' ('+b.available_copies+' available)')+'</select></div><div class="field"><label>Student</label><select name="studentId" required>'+options(students,'id',s=>s.first_name+' '+s.last_name+' · '+s.admission_no)+'</select></div><div class="field"><label>Issue date</label><input name="issuedOn" type="date" value="'+todayStr()+'" required></div><div class="field"><label>Due date</label><input name="dueOn" type="date" required></div><button class="btn">Issue book</button></form></section>':''):'';
  shell(pageHead('Library','Catalogue, book availability and student borrowing records.')+form+
    '<section class="panel"><h2>Catalogue</h2>'+(books.length?table([{h:'Title'},{h:'Author'},{h:'ISBN'},{h:'Copies',r:1},{h:'Available',r:1}],books.map(b=>'<tr><td>'+esc(b.title)+'</td><td>'+esc(b.author||'—')+'</td><td>'+esc(b.isbn||'—')+'</td><td class="r">'+b.total_copies+'</td><td class="r">'+b.available_copies+'</td></tr>').join('')):empty('No books yet','Add the school library catalogue.'))+'</section>'+
    '<section class="panel"><h2>Loans</h2>'+(loans.length?table([{h:'Book'},{h:'Student'},{h:'Issued'},{h:'Due'},{h:'Status'},...(can('library.manage')?[{h:''}]:[])],loans.map(l=>'<tr><td>'+esc(l.book_title)+'</td><td>'+esc(l.first_name+' '+l.last_name+' · '+l.admission_no)+'</td><td>'+esc(l.issued_on)+'</td><td>'+esc(l.due_on)+'</td><td>'+(l.returned_on?'Returned · '+esc(l.returned_on):'On loan')+'</td>'+(can('library.manage')&&!l.returned_on?'<td><button class="btn small" data-library-return="'+l.id+'">Mark returned</button></td>':'')+'</tr>').join('')):empty('No loans recorded','Issued books will appear here.'))+'</section>');
  const bookForm=$('#library-book');if(bookForm)bookForm.addEventListener('submit',async e=>{e.preventDefault();try{await api('POST','/school/library/books',Object.fromEntries(new FormData(bookForm)));toast('Book added');await libraryPage();}catch(err){fail(err);}});
  const loanForm=$('#library-loan');if(loanForm)loanForm.addEventListener('submit',async e=>{e.preventDefault();try{await api('POST','/school/library/loans',Object.fromEntries(new FormData(loanForm)));toast('Book issued');await libraryPage();}catch(err){fail(err);}});
  document.querySelectorAll('[data-library-return]').forEach(btn=>btn.addEventListener('click',async()=>{try{await api('POST','/school/library/loans/'+btn.dataset.libraryReturn+'/return',{});toast('Book returned');await libraryPage();}catch(err){fail(err);}}));
}
async function inventoryPage() {
  const [{items},{movements}]=await Promise.all([api('GET','/school/inventory/items'),api('GET','/school/inventory/movements')]);
  const form=can('inventory.manage')?'<section class="panel"><h2>Add an inventory item</h2><form id="inventory-item" class="grid"><div class="field"><label>Item name</label><input name="name" required maxlength="140"></div><div class="field"><label>SKU</label><input name="sku" maxlength="40"></div><div class="field"><label>Category</label><input name="category" maxlength="80"></div><div class="field"><label>Unit</label><input name="unit" value="unit" maxlength="30"></div><div class="field"><label>Reorder level</label><input name="reorderLevel" type="number" min="0" value="0"></div><button class="btn">Add item</button></form></section>'+
    (items.length?'<section class="panel"><h2>Record stock movement</h2><form id="inventory-movement" class="grid"><div class="field"><label>Item</label><select name="itemId" required>'+items.map(i=>'<option value="'+i.id+'">'+esc(i.name)+' · '+i.quantity_on_hand+' '+esc(i.unit)+'</option>').join('')+'</select></div><div class="field"><label>Movement</label><select name="direction"><option value="in">Stock received</option><option value="out">Stock issued</option></select></div><div class="field"><label>Quantity</label><input name="quantity" type="number" min="1" required></div><div class="field"><label>Reason</label><input name="reason" maxlength="200"></div><button class="btn">Save movement</button></form></section>':''):'';
  shell(pageHead('Inventory','Track school supplies, stock received, stock issued and reorder levels.')+form+
    '<section class="panel"><h2>Stock on hand</h2>'+(items.length?table([{h:'Item'},{h:'SKU'},{h:'Category'},{h:'Quantity',r:1},{h:'Reorder at',r:1},{h:'Status'}],items.map(i=>'<tr><td>'+esc(i.name)+'</td><td>'+esc(i.sku||'—')+'</td><td>'+esc(i.category||'—')+'</td><td class="r">'+i.quantity_on_hand+' '+esc(i.unit)+'</td><td class="r">'+i.reorder_level+'</td><td>'+(i.quantity_on_hand<=i.reorder_level?'<span class="badge">Reorder</span>':'In stock')+'</td></tr>').join('')):empty('No inventory items','Add supplies and equipment to track their stock.'))+'</section>'+
    '<section class="panel"><h2>Recent movements</h2>'+(movements.length?table([{h:'Date'},{h:'Item'},{h:'Movement'},{h:'Quantity',r:1},{h:'Reason'},{h:'Recorded by'}],movements.map(m=>'<tr><td>'+esc(m.created_at)+'</td><td>'+esc(m.item_name)+'</td><td>'+esc(m.direction==='in'?'Received':'Issued')+'</td><td class="r">'+m.quantity+'</td><td>'+esc(m.reason||'—')+'</td><td>'+esc(m.created_by_name||'—')+'</td></tr>').join('')):empty('No stock movements','Receipts and issues will be listed here.'))+'</section>');
  const itemForm=$('#inventory-item');if(itemForm)itemForm.addEventListener('submit',async e=>{e.preventDefault();try{await api('POST','/school/inventory/items',Object.fromEntries(new FormData(itemForm)));toast('Inventory item added');await inventoryPage();}catch(err){fail(err);}});
  const moveForm=$('#inventory-movement');if(moveForm)moveForm.addEventListener('submit',async e=>{e.preventDefault();try{await api('POST','/school/inventory/movements',Object.fromEntries(new FormData(moveForm)));toast('Stock movement saved');await inventoryPage();}catch(err){fail(err);}});
}
async function transportPage() {
  const [{routes},{vehicles},{assignments}]=await Promise.all([api('GET','/school/transport/routes'),api('GET','/school/transport/vehicles'),api('GET','/school/transport/assignments')]);
  const students=can('students.read')?(await api('GET','/school/students')).students||[]:[];
  const users=can('transport.manage')?(await api('GET','/school/users')).users||[]:[];
  const teachers=users.filter(u=>u.status==='active');
  const options=(rows,val,label)=>rows.map(x=>'<option value="'+esc(x[val])+'">'+esc(label(x))+'</option>').join('');
  const form=can('transport.manage')?'<section class="panel"><h2>Add route</h2><form id="transport-route" class="grid"><div class="field"><label>Route name</label><input name="name" required maxlength="100"></div><div class="field"><label>Pickup points</label><input name="pickupPoints" maxlength="1000" placeholder="Stop 1, Stop 2"></div><div class="field"><label>Term fare (UGX)</label><input name="fareMinor" type="number" min="0" value="0"></div><button class="btn">Save route</button></form></section>'+
    '<section class="panel"><h2>Add vehicle</h2><form id="transport-vehicle" class="grid"><div class="field"><label>Registration number</label><input name="registrationNo" required maxlength="30"></div><div class="field"><label>Seating capacity</label><input name="capacity" type="number" min="1" max="100" required></div><div class="field"><label>Driver</label><select name="driverUserId"><option value="">Not assigned</option>'+options(teachers,'id',u=>u.full_name)+'</select></div><button class="btn">Save vehicle</button></form></section>'+
    (students.length&&routes.length?'<section class="panel"><h2>Assign student to transport</h2><form id="transport-assignment" class="grid"><div class="field"><label>Student</label><select name="studentId" required>'+options(students,'id',s=>s.first_name+' '+s.last_name+' · '+s.admission_no)+'</select></div><div class="field"><label>Route</label><select name="routeId" required>'+options(routes.filter(r=>r.is_active),'id',r=>r.name)+'</select></div><div class="field"><label>Vehicle</label><select name="vehicleId"><option value="">Not assigned</option>'+options(vehicles.filter(v=>v.is_active&&v.assigned_students<v.capacity),'id',v=>v.registration_no+' ('+v.assigned_students+'/'+v.capacity+')')+'</select></div><div class="field"><label>Pickup point</label><input name="pickupPoint" maxlength="120"></div><div class="field"><label>Starts on</label><input name="startsOn" type="date" value="'+todayStr()+'" required></div><button class="btn">Assign transport</button></form></section>':''):'';
  shell(pageHead('Transport','School routes, vehicles, seating capacity and student allocations.')+form+
    '<section class="panel"><h2>Routes</h2>'+(routes.length?table([{h:'Route'},{h:'Pickup points'},{h:'Fare (UGX)',r:1}],routes.map(r=>'<tr><td>'+esc(r.name)+'</td><td>'+esc(r.pickup_points||'—')+'</td><td class="r">'+Number(r.fare_minor).toLocaleString('en-US')+'</td></tr>').join('')):empty('No routes','Create routes for school transport.'))+'</section>'+
    '<section class="panel"><h2>Vehicles</h2>'+(vehicles.length?table([{h:'Registration'},{h:'Driver'},{h:'Capacity',r:1},{h:'Assigned',r:1}],vehicles.map(v=>'<tr><td>'+esc(v.registration_no)+'</td><td>'+esc(v.driver_name||'—')+'</td><td class="r">'+v.capacity+'</td><td class="r">'+v.assigned_students+'</td></tr>').join('')):empty('No vehicles','Register school buses and vans.'))+'</section>'+
    '<section class="panel"><h2>Student transport</h2>'+(assignments.length?table([{h:'Student'},{h:'Route'},{h:'Vehicle'},{h:'Pickup point'},{h:'Start date'},...(can('transport.manage')?[{h:''}]:[])],assignments.map(a=>'<tr><td>'+esc(a.first_name+' '+a.last_name+' · '+a.admission_no)+'</td><td>'+esc(a.route_name)+'</td><td>'+esc(a.registration_no||'—')+'</td><td>'+esc(a.pickup_point||'—')+'</td><td>'+esc(a.starts_on)+'</td>'+(can('transport.manage')?'<td><button class="btn small danger" data-transport-remove="'+a.id+'">Remove</button></td>':'')+'</tr>').join('')):empty('No student allocations','Assign students to routes and vehicles.'))+'</section>');
  for(const [id,path] of [['transport-route','/school/transport/routes'],['transport-vehicle','/school/transport/vehicles'],['transport-assignment','/school/transport/assignments']]){
    const formEl=$('#'+id);if(formEl)formEl.addEventListener('submit',async e=>{e.preventDefault();try{await api('POST',path,Object.fromEntries(new FormData(formEl)));toast('Transport record saved');await transportPage();}catch(err){fail(err);}});
  }
  document.querySelectorAll('[data-transport-remove]').forEach(btn=>btn.addEventListener('click',async()=>{if(!confirm('Remove this student transport assignment?'))return;try{await api('DELETE','/school/transport/assignments/'+btn.dataset.transportRemove);toast('Assignment removed');await transportPage();}catch(err){fail(err);}}));
}
async function announcementsPage() {
  const {announcements}=await api('GET','/school/announcements');
  const form=can('announcements.write')?'<section class="panel"><h2>Send a school announcement</h2><form id="announcement-form" class="grid"><div class="field"><label>Title</label><input name="title" maxlength="140" required></div><div class="field"><label>Audience</label><select name="audience"><option value="all">Everyone</option><option value="staff">Staff</option><option value="teachers">Teachers</option><option value="parents">Parents</option><option value="students">Students</option></select></div><div class="field" style="grid-column:1/-1"><label>Message</label><textarea name="body" rows="4" maxlength="3000" required></textarea></div><button class="btn">Publish announcement</button></form></section>':'';
  shell(pageHead('Announcements','Messages shared by your school with the intended audience.')+form+
    '<section class="panel"><h2>School messages</h2>'+(announcements.length?announcements.map(a=>'<article class="panel"><h3>'+esc(a.title)+'</h3><p>'+esc(a.body).replace(/\n/g,'<br>')+'</p><p class="muted">'+esc(a.audience)+' · '+esc(a.author||'School office')+' · '+esc(a.created_at)+'</p></article>').join(''):empty('No announcements yet','School messages will appear here.'))+'</section>');
  const el=$('#announcement-form');if(el)el.addEventListener('submit',async e=>{e.preventDefault();try{await api('POST','/school/announcements',Object.fromEntries(new FormData(el)));toast('Announcement published');await announcementsPage();}catch(err){fail(err);}});
}
async function calendarPage() {
  const {events}=await api('GET','/school/calendar/events');
  const form=can('events.manage')?'<section class="panel"><h2>Add calendar event</h2><form id="calendar-form" class="grid"><div class="field"><label>Event title</label><input name="title" maxlength="140" required></div><div class="field"><label>Audience</label><select name="audience"><option value="all">Everyone</option><option value="staff">Staff</option><option value="teachers">Teachers</option><option value="parents">Parents</option><option value="students">Students</option></select></div><div class="field"><label>Starts</label><input name="startsAt" type="datetime-local" required></div><div class="field"><label>Ends</label><input name="endsAt" type="datetime-local" required></div><div class="field"><label>Location</label><input name="location" maxlength="160"></div><div class="field" style="grid-column:1/-1"><label>Description</label><textarea name="description" maxlength="2000" rows="3"></textarea></div><button class="btn">Save event</button></form></section>':'';
  shell(pageHead('School calendar','School dates, meetings, activities and events.')+form+
    '<section class="panel"><h2>Upcoming and past events</h2>'+(events.length?events.map(ev=>'<article class="panel"><div class="head"><h3>'+esc(ev.title)+'</h3><span class="tag">'+esc(ev.audience)+'</span></div><p><b>'+esc(ev.starts_at)+'</b> to <b>'+esc(ev.ends_at)+'</b></p><p>'+esc(ev.description||'')+'</p><p class="muted">'+esc(ev.location||'')+' · '+esc(ev.author||'School office')+'</p>'+(can('events.manage')?'<button class="btn small danger" data-calendar-remove="'+ev.id+'">Remove</button>':'')+'</article>').join(''):empty('No events scheduled','Add important school dates and share them with the right audience.'))+'</section>');
  const el=$('#calendar-form');if(el)el.addEventListener('submit',async e=>{e.preventDefault();try{await api('POST','/school/calendar/events',Object.fromEntries(new FormData(el)));toast('Calendar event saved');await calendarPage();}catch(err){fail(err);}});
  document.querySelectorAll('[data-calendar-remove]').forEach(btn=>btn.addEventListener('click',async()=>{if(!confirm('Remove this calendar event?'))return;try{await api('DELETE','/school/calendar/events/'+btn.dataset.calendarRemove);toast('Event removed');await calendarPage();}catch(err){fail(err);}}));
}
async function exportsPage() {
  const actions=[];
  if(can('students.read'))actions.push('<a class="btn" href="/api/school/exports/students.csv">Download student register CSV</a>');
  const canAttendance=can('academics.read'),canFinance=can('finance.read');
  shell(pageHead('Data exports','Download school records as CSV files for spreadsheets and local reporting.')+
    '<section class="panel"><h2>Student register</h2><p class="muted">Admission numbers, names, class placement and current status.</p>'+(actions.join('')||empty('No exports available','Your account does not have export permissions.'))+'</section>'+
    ((canAttendance||canFinance)?'<section class="panel"><h2>Date-based exports</h2><form id="export-range" class="toolbar"><div class="field"><label>From</label><input name="from" type="date" value="'+todayStr()+'" required></div><div class="field"><label>To</label><input name="to" type="date" value="'+todayStr()+'" required></div><button class="btn">Prepare downloads</button></form><div class="actions spaced">'+(canAttendance?'<a class="btn alt" id="export-attendance" href="#">Attendance CSV</a>':'')+(canFinance?'<a class="btn alt" id="export-finance" href="#">Finance transactions CSV</a>':'')+'</div></section>':''));
  $('#export-range')?.addEventListener('submit',e=>{e.preventDefault();const d=new FormData(e.currentTarget),from=d.get('from'),to=d.get('to');if(from>to){toast('The start date must be before the end date.',true);return;}const qs='?from='+encodeURIComponent(from)+'&to='+encodeURIComponent(to);const a=$('#export-attendance'),f=$('#export-finance');if(a)a.href='/api/school/exports/attendance.csv'+qs;if(f)f.href='/api/school/exports/finance.csv'+qs;toast('Downloads are ready.');});
}
const schoolRoutes = { '/': dashboard, '/students': studentsPage, '/receipts': receiptsPage, '/receipts/new': newReceiptPage, '/charges': chargesPage, '/outstanding': outstandingPage,
  '/cashbook': cashbookPage, '/trial-balance': trialBalancePage, '/setup': setupPage, '/staff': staffPage, '/family': familyPage, '/appearance': appearancePage, '/expenses': expensesPage, '/statements': statementsPage, '/calculator': calculatorPage, '/attendance': attendancePage, '/marks': marksPage, '/reports': reportCardsPage, '/teacher-assignments': teacherAssignmentsPage, '/timetable': timetablePage, '/library': libraryPage, '/inventory': inventoryPage, '/transport': transportPage, '/announcements': announcementsPage, '/calendar': calendarPage, '/exports': exportsPage };
const needFor = { '/students': 'students.read', '/receipts': 'finance.read', '/receipts/new': 'finance.receipt', '/charges': 'finance.journal', '/outstanding': 'finance.read', '/cashbook': 'finance.read',
  '/trial-balance': 'finance.read', '/expenses': 'finance.read', '/statements': 'finance.read', '/attendance': 'academics.read', '/marks': 'academics.read', '/reports': 'academics.read', '/teacher-assignments': 'users.manage', '/timetable': 'academics.read', '/library': 'library.read', '/inventory': 'inventory.read', '/transport': 'transport.read', '/setup': 'school.manage', '/appearance': 'school.manage', '/staff': 'users.manage', '/family': 'portal.family' };
const platformRoutes = { '/': platformOverview, '/calculator': calculatorPage, '/schools': schoolsPage, '/plans': plansPage, '/activity': activityPage, '/appearance': appearancePage };

// Page loads run one at a time, so a slow earlier page can never land on top of a newer one.
let rendering = false, renderAgain = false;
let bootGeneration = 0;
async function render() {
  document.body.classList.add('route-loading');
  if (rendering) { renderAgain = true; return; }
  rendering = true;
  try { do { renderAgain = false; await renderNow(); } while (renderAgain); }
  finally { rendering = false; document.body.classList.remove('route-loading'); }
}
function pageLoadingPreview(title, message) {
  const block = '<div class="preview-stat-grid" aria-hidden="true">' +
    '<div class="preview-stat"><i></i><b></b><span></span></div>'.repeat(3) +
    '</div><div class="preview-content-grid" aria-hidden="true">' +
    '<section class="preview-panel"><div class="preview-heading"></div>' +
    '<div class="preview-chart"><i></i><i></i><i></i><i></i><i></i><i></i><i></i></div></section>' +
    '<section class="preview-panel"><div class="preview-heading short"></div>' +
    '<div class="preview-record"><i></i><span></span><b></b></div>'.repeat(5) +
    '</section></div>';
  return pageHead(title, '') + '<section class="page-preview" role="status" aria-live="polite"><p class="muted">' +
    esc(message) + '</p>' + block + '<span class="sr-only">Page content is loading.</span></section>';
}
async function renderNow() {
  const path = currentPath();
  if (state.theme) applyTheme(state.theme);
  try {
    const v = path.match(/^\/verify\/(.+)$/);
    if (v) return await verifyPage(decodeURIComponent(v[1]));
    if (path === '/privacy' || path === '/terms') return legalPage(path.slice(1));
    if (path === '/register') return await registerPage();
    if (path === '/forgot' && !state.me) return forgotPage();
    if (!state.me) return path === '/platform-login' ? platformLoginPage() : loginPage();
    if (path === '/login' || path === '/platform-login') { location.hash = '#/'; return; }
    let fn;
    if (state.me.type === 'platform') fn = platformRoutes[path];
    else {
      const m = path.match(/^\/students\/(\d+)$/);
      if (m && can('students.read')) {
        shell(pageLoadingPreview('Student record', 'Loading student and account information…'));
        return await studentPage(+m[1]);
      }
      if (!needFor[path] || can(needFor[path])) fn = schoolRoutes[path];
    }
    if (!fn) { shell(pageHead('Page not available', '') + `<div class="panel">${empty('You cannot open this page', 'It does not exist, or your account does not have access. Use the menu to continue.')}</div>`); return; }
    // Give navigation immediate feedback while page data is loading. The shared
    // workspace shell stays in place, so a slow request never leaves the previous
    // page looking frozen after the user selects a new section.
    const pageTitles = { '/': 'Dashboard', '/students': 'Students', '/receipts': 'Receipts', '/receipts/new': 'New receipt',
      '/charges': 'Fee charges', '/outstanding': 'Outstanding fees', '/cashbook': 'Cashbook', '/trial-balance': 'Trial balance',
      '/setup': 'School setup', '/staff': 'Staff accounts', '/family': 'Family portal', '/appearance': 'Appearance',
      '/expenses': 'Expenses', '/statements': 'Statements', '/calculator': 'Calculator', '/attendance': 'Daily attendance',
      '/schools': 'Schools', '/plans': 'Plans', '/activity': 'Activity' };
    const loadingTitle = pageTitles[path] || 'Loading page';
    shell(pageLoadingPreview(loadingTitle, 'Loading your latest records…'));
    await fn();
    const main = $('#main'); if (main) main.focus({ preventScroll: true });
  } catch (e) {
    if (e.status === 401) return;
    if ($('#main')) $('#main').insertAdjacentHTML('afterbegin', `<div class="notice" role="alert">${esc(e.message)}</div>`); else toast(e.message, true);
  }
}
async function boot(generation = bootGeneration) {
  // Load branding independently: an optional profile/theme failure must never erase
  // a valid authenticated session or send a successfully signed-in user back to login.
  const publicThemeReady = loadPublicTheme();
  let me = null;
  try {
    me=await api('GET','/auth/me');
    if (generation !== bootGeneration) return false;
    offlinePartition=me.type+':'+(me.schoolId||'platform')+':'+me.id;
    await offlinePut('last-session',{me,partition:offlinePartition,savedAt:Date.now()}).catch(()=>{});
  } catch(e) {
    if (generation !== bootGeneration) return false;
    if(!navigator.onLine){try{const saved=await offlineGet('last-session');if(saved&&saved.me&&saved.partition){me=saved.me;offlinePartition=saved.partition;document.body.classList.add('offline-mode');}}catch(_){}}
    if(!me){state.me=null;state.csrf=null;state.sessionCheckError={status:e.status||0,message:e.message||'No response from session check'};if(e.status!==401)console.error('Could not confirm the current session',e);}
  }
  // Public branding is deliberately non-blocking: a slow optional theme endpoint
  // must not hold up a valid sign-in or prevent the workspace from opening.
  if (generation !== bootGeneration) return false;
  if (!me) { await publicThemeReady; return false; }
  if (!navigator.onLine) document.body.classList.add('offline-mode');

  state.sessionCheckError = null;
  state.me = me;
  state.csrf = me.csrfToken;
  if (me.type === 'school') { syncOfflineWrites();
    // Keep the workspace usable if the optional school profile or appearance endpoint
    // is temporarily unavailable. The actual API error is visible instead of being
    // mistaken for an invalid login.
    state.school = { currency: 'UGX' };
    const [profileResult, themeResult] = await Promise.allSettled([
      api('GET', '/school/profile'),
      api('GET', '/school/theme')
    ]);
    if (profileResult.status === 'fulfilled' && profileResult.value?.school) {
      state.school = profileResult.value.school;
    } else if (profileResult.status === 'rejected') {
      console.error('School profile could not be loaded after sign-in', profileResult.reason);
      toast('You are signed in, but some school details could not load: ' + profileResult.reason.message, true);
    }
    if (themeResult.status === 'fulfilled') setTheme(themeResult.value, true, false);
    else console.error('School appearance could not be loaded', themeResult.reason);
  } else {
    try {
      setTheme(await api('GET', '/platform/theme'), true, true);
    } catch (e) {
      console.error('Platform appearance could not be loaded', e);
    }
  }
  return true;
}
window.addEventListener('hashchange', render);
window.SchoolApp = { boot, render, state };

// Installable PWA support. Only the public application shell is cached offline.
let installPrompt = null;
window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault(); installPrompt = event;
  const btn = document.querySelector('#pwa-install'); if (btn) btn.hidden = false;
});
window.addEventListener('appinstalled', () => {
  installPrompt = null; const btn = document.querySelector('#pwa-install');
  if (btn) btn.hidden = true; toast('Acadex has been installed on this device.');
});
document.addEventListener('click', async (event) => {
  const btn = event.target.closest && event.target.closest('#pwa-install'); if (!btn) return;
  if (!installPrompt) { toast('Open your browser menu and choose Install app or Add to Home Screen.'); return; }
  installPrompt.prompt(); await installPrompt.userChoice; installPrompt = null; btn.hidden = true;
});
function updateConnectionStatus() {
  const el = document.querySelector('#connection-status'); if (!el) return;
  el.textContent=navigator.onLine?'Online · connected to school records':'Offline · saved information only';
  const notice=document.querySelector('#offline-notice');if(notice)notice.hidden=navigator.onLine;
  el.dataset.online = navigator.onLine ? '1' : '0'; el.hidden = false;
}
window.addEventListener('online', () => { updateConnectionStatus(); syncOfflineWrites(); });
window.addEventListener('offline', updateConnectionStatus);
updateConnectionStatus();
if ('serviceWorker' in navigator && location.protocol === 'https:') {
  window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));
}
initUi();
// Start with a neutral platform shell; boot loads the platform owner's published theme
// before any school-specific theme is applied after authentication.
state.theme = cleanTheme(DEFAULT_THEME); state.fallbackName = 'School Management System';
applyTheme(state.theme);
fillSplash(state.theme);
// Render the public login immediately; network-dependent session and theme checks
// must not leave the page blank while the API is responding.
render();
// The static white boot screen is only needed until the first app view is painted.
document.getElementById('boot-screen')?.remove();
// If the public theme arrives after the sign-in page has appeared, repaint it
// without discarding anything the visitor has already typed.
async function renderPreservingInputs() {
  const saved = [...document.querySelectorAll('input,select,textarea')].map((el) => ({
    id: el.id, name: el.name, type: el.type, value: el.value, checked: el.checked,
    selected: el.tagName === 'SELECT' ? [...el.options].map((o) => o.selected) : null
  }));
  await render();
  for (const item of saved) {
    const el = item.id ? document.getElementById(item.id) : item.name ? document.querySelector('[name="' + CSS.escape(item.name) + '"]') : null;
    if (!el) continue;
    if (item.type === 'checkbox' || item.type === 'radio') el.checked = item.checked;
    else el.value = item.value;
    if (item.selected && el.tagName === 'SELECT') [...el.options].forEach((o, i) => { o.selected = !!item.selected[i]; });
  }
}
boot().then((signedIn) => { if (signedIn) render(); else return renderPreservingInputs(); }).catch((error) => {
  console.error('Application startup could not complete', error);
  render();
});
// The automatic opening splash is disabled; retain the signed-in school welcome dashboard.

})();
