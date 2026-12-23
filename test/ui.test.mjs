import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { app } from '../src/index.js';
import { createD1 } from './d1shim.mjs';
import { hashPassword } from '../src/lib/crypto.js';

const PW = 'Correct-horse-9';
const html = readFileSync('public/index.html', 'utf8').replace(/<script src="app.js"><\/script>/, '');
const appJs = readFileSync('public/app.js', 'utf8');

async function browser(env, hash = '#/login') {
  let cookie = '';
  const dom = new JSDOM(html, { url: 'https://x.test/' + hash, runScripts: 'outside-only', pretendToBeVisual: true, beforeParse(w) {
    w.fetch = async (u, o = {}) => {
      const headers = { ...(o.headers || {}), 'cf-connecting-ip': '5.5.5.5' }; if (cookie) headers.cookie = cookie;
      const res = await app.fetch(new Request('https://x.test' + u, { method: o.method || 'GET', headers, body: o.body }), env);
      const sc = res.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
      return res;
    };
    w.confirm = () => true; w.print = () => { w.__printed = true; };
  } });
  dom.window.eval(appJs);
  const d = dom.window.document;
  const until = async (fn, label) => { for (let i = 0; i < 200; i++) { try { const v = fn(); if (v) return v; } catch {} await new Promise((r) => setTimeout(r, 15)); } throw new Error('timeout: ' + label + '\n' + d.body.textContent.slice(0, 1800) + '\n#err=' + (d.querySelector('#err')?.textContent || '') + '\napp=' + (d.querySelector('#app')?.innerHTML.slice(0, 1200) || 'missing')); };
  const $ = (s) => d.querySelector(s), $$ = (s) => [...d.querySelectorAll(s)];
  const set = (sel, v) => { const el = $(sel); assert.ok(el, 'missing ' + sel); el.value = v; el.dispatchEvent(new dom.window.Event('input', { bubbles: true })); };
  const submit = (sel) => { const f = $(sel); assert.ok(f, 'missing form ' + sel); f.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); };
  const click = (el) => { assert.ok(el, 'missing click target'); el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })); };
  const go = async (h) => { dom.window.location.hash = h; };
  const text = () => d.body.textContent.replace(/\s+/g, ' ');
  return { dom, d, $, $$, set, submit, click, until, go, text };
}

test('UI: owner approves a school, director sets up and runs the bursar workflow', async () => {
  const d1 = createD1(); const env = { DB: d1, sqlite: d1.sqlite };
  env.sqlite.prepare('INSERT INTO platform_admins (email,full_name,password_hash,is_owner) VALUES (?,?,?,1)').run('owner@p.test', 'Owner', await hashPassword(PW));

  // Register a school through the public form
  let b = await browser(env, '#/register');
  await b.until(() => b.$('#reg'), 'register form');
  b.set('#f-schoolName', 'Hill Primary'); b.set('#f-district', 'Wakiso'); b.set('#f-directorName', 'Grace Dir'); b.set('#f-directorUsername', 'grace'); b.set('#f-directorPassword', PW);
  b.submit('#reg');
  const code = (await b.until(() => b.$('.code-out'), 'school code')).textContent;
  assert.match(code, /^HILL\d{4}$/);

  // Owner signs in, sees the pending application, approves it
  b = await browser(env, '#/platform-login');
  await b.until(() => b.$('#plogin'), 'platform login');
  b.set('#f-email', 'owner@p.test'); b.set('#f-password', PW); b.submit('#plogin');
  await b.until(() => b.text().includes('Registered schools'), 'overview');
  assert.ok(b.text().includes('Review 1 pending application'));
  await b.go('#/schools?status=pending');
  await b.until(() => b.$('[data-ap]'), 'approve button');
  b.click(b.$('[data-ap]'));
  await b.until(() => b.$('#ap'), 'approve dialog'); b.submit('#ap');
  await b.until(() => b.text().includes('No schools match'), 'list refreshed');
  assert.equal(env.sqlite.prepare('SELECT status FROM schools WHERE school_code=?').get(code).status, 'trial');
  await b.go('#/plans'); await b.until(() => b.$('[data-price]'), 'plans');
  assert.ok(b.text().includes('1-week free trial'));

  // Director signs in (wrong password first)
  b = await browser(env, '#/login');
  await b.until(() => b.$('#login'), 'login');
  b.set('#f-schoolCode', code); b.set('#f-username', 'grace'); b.set('#f-password', 'nope-nope-1'); b.submit('#login');
  await b.until(() => b.$('#err').textContent.includes('Invalid credentials'), 'bad login message');
  b.set('#f-password', PW); b.submit('#login');
  await b.until(() => b.text().includes('Finish setting up your school'), 'dashboard with setup notice');

  // Navigation stays visible and respects the user's position/pinning choices.
  assert.ok(b.$('.shell > .side'), 'navigation sidebar is rendered');
  assert.equal(b.$('.shell').classList.contains('side-auto-hidden'), false, 'navigation is not forcibly auto-hidden');
  assert.equal(b.$('.shell').dataset.pos, 'left', 'navigation starts on the left');
  assert.equal(b.$('.shell').dataset.pin, '1', 'navigation starts pinned open for clear access');
  assert.equal(b.$('.shell').dataset.labels, '1', 'navigation labels are visible by default');
  assert.equal(b.$('.shell').dataset.slim, '0', 'navigation starts expanded, not as an icon rail');
  b.click(b.$('#menu-open'));
  await b.until(() => !b.$('#menu-panel').hidden, 'navigation settings panel');
  b.click(b.$('#menu-panel [data-pref="pos"][data-val="right"]'));
  assert.equal(b.$('.shell').dataset.pos, 'right', 'right positioning preference applies');
  const pin = b.$('#menu-panel input[data-pref="pinned"]');
  assert.equal(pin.checked, true, 'navigation starts pinned open');
  b.click(pin);
  assert.equal(b.$('.shell').dataset.pin, '0', 'unpinning allows the navigation to collapse');
  assert.equal(b.$('.shell').dataset.slim, '1', 'unpinned navigation uses the compact rail');
  const showLabels = b.$('#menu-panel input[data-pref="labels"]');
  b.click(showLabels);
  assert.equal(b.$('.shell').dataset.labels, '0', 'labels can be hidden independently');
  assert.equal(b.$('.shell').dataset.slim, '1', 'hidden labels keep navigation compact');
  b.click(pin);
  assert.equal(b.$('.shell').dataset.pin, '1', 'pinning restores the expanded navigation');
  assert.equal(b.$('.shell').dataset.slim, '1', 'navigation stays compact while labels are hidden');
  b.click(b.$('#menu-panel [data-pref="pos"][data-val="left"]'));
  b.click(b.$('#menu-panel input[data-pref="pinned"]'));
  b.click(b.$('#menu-open'));

  // Setup: class, year, term
  await b.go('#/setup'); await b.until(() => b.$('#cf2'), 'setup');
  b.set('#cf2 [name=name]', 'P1'); b.submit('#cf2');
  await b.until(() => b.$$('table td').some((t) => t.textContent === 'P1'), 'class listed');
  b.set('#yf [name=name]', '2026'); b.set('#yf [name=startsOn]', '2026-01-01'); b.set('#yf [name=endsOn]', '2026-12-31'); b.submit('#yf');
  await b.until(() => b.$$('.toast').some((t) => t.textContent.includes('Year added')), 'year toast');
  const yid = env.sqlite.prepare('SELECT id FROM academic_years').get().id;
  await b.until(() => b.$('#tf'), 'term form');
  b.set('#tf [name=academicYearId]', String(yid)); b.set('#tf [name=name]', 'Term 1'); b.set('#tf [name=startsOn]', '2026-02-01'); b.set('#tf [name=endsOn]', '2026-05-01'); b.submit('#tf');
  await b.until(() => b.$$('table td').some((t) => t.textContent === 'Term 1'), 'term listed');

  // Admit two siblings
  const admit = async (first) => {
    await b.go('#/students'); await b.until(() => b.$('#admit'), 'admit button'); b.click(b.$('#admit'));
    await b.until(() => b.$('#ad'), 'admit dialog');
    b.set('#ad [name=firstName]', first); b.set('#ad [name=lastName]', 'Mukasa'); b.set('#ad [name=parentName]', 'Mr Mukasa');
    const sel = b.$('#ad [name=classId]'); sel.value = [...sel.options].find((o) => o.text === 'P1').value;
    b.submit('#ad'); await b.until(() => /students\/\d+/.test(b.dom.window.location.hash) && b.text().includes('Fee ledger'), 'student page ' + (b.$('#aderr') ? b.$('#aderr').textContent : ''));
  };
  await admit('Ann'); await admit('Ben');
  assert.equal(env.sqlite.prepare('SELECT COUNT(*) c FROM students').get().c, 2);

  // Charge the class
  await b.go('#/charges'); await b.until(() => b.$('#bc'), 'charge form');
  b.set('#bc [name=amount]', '300000'); b.submit('#bc');
  await b.until(() => b.$$('.toast').some((t) => t.textContent.includes('Charged 2 students')), 'bulk charge toast');

  // One consolidated receipt for both children
  await b.go('#/receipts/new'); await b.until(() => b.$('#rc'), 'receipt form');
  b.set('#f-payerName', 'Mr Mukasa'); b.set('#f-find', 'Mukasa');
  await b.until(() => b.$$('#found button').length === 2, 'search results');
  b.click(b.$$('#found button')[0]); await b.until(() => b.$$('tr.alloc').length === 1, 'first row');
  b.set('#f-find', 'Mukasa'); await b.until(() => b.$$('#found button').length === 2, 'search again'); b.click(b.$$('#found button')[1]);
  await b.until(() => b.$$('tr.alloc').length === 2, 'second row');
  assert.ok(b.$('#tot').textContent.includes('600,000'));                      // pre-filled with what each owes
  b.$$('[data-amt]')[1].value = '100000'; b.$$('[data-amt]')[1].dispatchEvent(new b.dom.window.Event('input', { bubbles: true }));
  assert.ok(b.$('#tot').textContent.includes('400,000'));
  b.submit('#rc');
  await b.until(() => b.$('.receipt-doc'), 'receipt document');
  assert.ok(b.text().includes('RCP-'));
  b.click(b.$('#print')); assert.equal(b.dom.window.__printed, true);
  const rrow = env.sqlite.prepare('SELECT total_minor,verify_code FROM receipts').get();
  assert.equal(rrow.total_minor, 400000);

  // Books and reports
  await b.go('#/outstanding'); await b.until(() => b.text().includes('Total outstanding'), 'outstanding');
  assert.ok(b.text().includes('200,000'));
  await b.go('#/trial-balance'); await b.until(() => b.text().includes('Debits equal credits'), 'trial balance');
  await b.go('#/cashbook'); await b.until(() => b.text().includes('Closing balance'), 'cashbook');
  assert.ok(b.text().includes('400,000'));

  // Reverse it from the receipts list
  await b.go('#/receipts'); await b.until(() => b.$('[data-rev]'), 'reverse button'); b.click(b.$('[data-rev]'));
  await b.until(() => b.$('#rv'), 'reverse dialog'); b.set('#f-reason', 'Captured wrong amount'); b.submit('#rv');
  await b.until(() => b.$$('.tag.bad').some((t) => t.textContent === 'reversed'), 'reversed tag');

  // Staff: add a teacher; parent-only page is not available to director
  await b.go('#/staff'); await b.until(() => b.$('#nu'), 'staff'); b.click(b.$('#nu')); await b.until(() => b.$('#uf'), 'user dialog');
  b.set('#uf [name=fullName]', 'Tom Teacher'); b.set('#uf [name=username]', 'tom'); b.set('#uf [name=password]', PW);
  b.$('#uf [name=role]').value = 'teacher'; b.submit('#uf');
  await b.until(() => b.$$('td').some((t) => t.textContent === 'tom'), 'teacher listed');
  await b.go('#/family'); await b.until(() => b.text().includes('You cannot open this page'), 'blocked page');

  // Public verification page
  const v = await browser(env, '#/verify/' + rrow.verify_code);
  await v.until(() => v.text().includes('This receipt is genuine'), 'verify page');
  const bad = await browser(env, '#/verify/WRONGCODE1');
  await bad.until(() => bad.text().includes('No receipt matches'), 'bad verify');

  // Sign out returns to the sign-in page
  b.click(b.$('#logout')); await b.until(() => b.$('#login'), 'back to login');
});

test('UI: untrusted text is escaped, not executed', async () => {
  const d1 = createD1(); const env = { DB: d1, sqlite: d1.sqlite };
  env.sqlite.prepare('INSERT INTO platform_admins (email,full_name,password_hash,is_owner) VALUES (?,?,?,1)').run('owner@p.test', 'Owner', await hashPassword(PW));
  env.sqlite.prepare("INSERT INTO schools (school_code,name) VALUES ('EVIL1234', '<img src=x onerror=window.__pwned=1>')").run();
  const b = await browser(env, '#/platform-login');
  await b.until(() => b.$('#plogin'), 'login'); b.set('#f-email', 'owner@p.test'); b.set('#f-password', PW); b.submit('#plogin');
  await b.until(() => b.text().includes('Registered schools'), 'overview');
  await b.go('#/schools'); await b.until(() => b.text().includes('EVIL1234'), 'schools');
  assert.equal(b.$('table img'), null); assert.ok(b.text().includes('<img src=x'));
  assert.equal(b.dom.window.__pwned, undefined);
});

test('UI: Director restyles the whole system from the Appearance page; others cannot', async () => {
  const d1 = createD1(); const env = { DB: d1, sqlite: d1.sqlite };
  env.sqlite.prepare('INSERT INTO platform_admins (email,full_name,password_hash,is_owner) VALUES (?,?,?,1)').run('owner@p.test', 'Owner', await hashPassword(PW));
  env.sqlite.prepare("INSERT INTO schools (school_code,name,status) VALUES ('HILL1234','Hill Primary','active')").run();
  const sid = env.sqlite.prepare("SELECT id FROM schools WHERE school_code='HILL1234'").get().id;
  const hashSync = await hashPassword(PW);
  const roleId = (c) => env.sqlite.prepare('SELECT id FROM roles WHERE code=?').get(c).id;
  for (const [u, role] of [['grace', 'director'], ['tom', 'teacher']]) env.sqlite.prepare('INSERT INTO users (school_id,role_id,username,full_name,password_hash) VALUES (?,?,?,?,?)').run(sid, roleId(role), u, u, hashSync);
  const signIn = async (user) => { const b = await browser(env, '#/login'); await b.until(() => b.$('#login'), 'login'); b.set('#f-schoolCode', 'HILL1234'); b.set('#f-username', user); b.set('#f-password', PW); b.submit('#login'); await b.until(() => b.$('#logout'), 'signed in'); return b; };

  const t = await signIn('tom');
  assert.ok(!t.$$('.side nav a').some((a) => a.textContent === 'Appearance'));
  await t.go('#/appearance'); await t.until(() => t.text().includes('You cannot open this page'), 'teacher blocked');

  const b = await signIn('grace');
  const root = () => b.dom.window.document.documentElement;
  assert.equal(root().style.getPropertyValue('--brand'), '#14795a');              // official palette until the Director chooses a look
  await b.until(() => b.$$('.side nav a').some((a) => a.textContent === 'Appearance'), 'appearance link');
  await b.go('#/appearance'); await b.until(() => b.$('#ap'), 'appearance form');

  // All classic palettes are available and restyle the page immediately.
  assert.equal(b.$$('[data-preset]').length, 10);
  b.click(b.$('[data-preset=emerald-business]'));
  assert.equal(root().style.getPropertyValue('--brand'), '#166534');
  assert.equal(root().style.getPropertyValue('--side'), '#ffffff');
  b.set('#f-name', 'Hill Portal'); b.set('#f-tagline', 'Learning together');
  assert.equal(b.$('.reference-topbar .org-brand .t b').textContent, 'Hill Portal');
  b.set('#f-mode', 'dark'); assert.equal(root().dataset.mode, 'dark');
  b.set('#f-font', 'serif'); assert.ok(root().style.getPropertyValue('--font').includes('Georgia'));
  b.set('#f-radius', 'round'); assert.equal(root().style.getPropertyValue('--radius'), '12px');
  b.set('#f-density', 'compact'); assert.equal(root().style.getPropertyValue('--cell-y'), '5px');
  b.set('#f-splashStyle', 'corner'); b.set('#f-splashSeconds', '3');
  assert.equal(b.$('#splash').dataset.style, 'corner'); assert.equal(b.$('#splash-name').textContent, 'Hill Portal'); assert.equal(b.$('#splash-tag').textContent, 'Learning together');

  // Leaving without saving drops the preview
  await b.go('#/'); await b.until(() => root().style.getPropertyValue('--brand') === '#14795a', 'preview dropped');
  assert.equal(root().dataset.mode, 'light');

  // Saving persists it for the school
  await b.go('#/appearance'); await b.until(() => b.$('#ap'), 'form again');
  b.click(b.$('[data-preset=royal-purple]')); b.set('#f-name', 'Hill Portal'); b.set('#f-tagline', 'Learning together'); b.set('#f-splashSeconds', '2');
  b.submit('#ap');
  await b.until(() => b.$$('.toast').some((x) => x.textContent.includes('Appearance saved')), 'saved toast');
  const stored = JSON.parse(env.sqlite.prepare("SELECT value FROM app_settings WHERE school_id=? AND key='theme'").get(sid).value);
  assert.equal(stored.primary, '#6b21a8'); assert.equal(stored.name, 'Hill Portal'); assert.equal(stored.splashSeconds, 2);
  assert.equal(b.dom.window.document.title, 'Hill Portal');

  // Staff receive the school's private theme and current workspace identity.
  const t2 = await signIn('tom');
  assert.equal(t2.dom.window.document.documentElement.style.getPropertyValue('--brand'), '#6b21a8');
  assert.equal(t2.$('.reference-topbar .org-brand .t small').textContent, 'Hill Primary');
  assert.equal(t2.dom.window.document.title, 'Hill Portal');
  // The public sign-in and opening splash stay on the platform owner's branding,
  // even after the visitor enters a valid school code.
  const out = await browser(env, '#/login'); await out.until(() => out.$('#login'), 'login');
  assert.equal(out.dom.window.document.documentElement.style.getPropertyValue('--brand'), '#173b63');
  assert.equal(out.$('.lx-name').textContent, 'School Management System');
  const code = out.$('#f-schoolCode'); code.value = 'HILL1234'; code.dispatchEvent(new out.dom.window.Event('change', { bubbles: true }));
  assert.equal(out.dom.window.document.documentElement.style.getPropertyValue('--brand'), '#173b63');

  // Reset puts the default back
  await b.until(() => b.$('#apreset'), 'reset button'); b.click(b.$('#apreset'));
  await b.until(() => b.$$('.toast').some((x) => x.textContent.includes('Appearance reset')), 'reset toast');
  assert.equal(env.sqlite.prepare("SELECT COUNT(*) c FROM app_settings WHERE school_id=? AND key='theme'").get(sid).c, 0);
});

test('UI: a hostile system name is shown as text, not run', async () => {
  const d1 = createD1(); const env = { DB: d1, sqlite: d1.sqlite };
  const hashSync = await hashPassword(PW);
  env.sqlite.prepare("INSERT INTO schools (school_code,name,status) VALUES ('EVIL5678','Evil School','active')").run();
  const sid = env.sqlite.prepare("SELECT id FROM schools WHERE school_code='EVIL5678'").get().id;
  env.sqlite.prepare('INSERT INTO users (school_id,role_id,username,full_name,password_hash) VALUES (?,(SELECT id FROM roles WHERE code=\'director\'),?,?,?)').run(sid, 'boss', 'Boss', hashSync);
  env.sqlite.prepare("INSERT INTO app_settings (school_id,key,value) VALUES (?,'theme',?)").run(sid, JSON.stringify({ name: '<img src=x onerror=window.__pwned=1>', tagline: '<b>x</b>', logo: 'javascript:alert(1)' }));
  const b = await browser(env, '#/login'); await b.until(() => b.$('#login'), 'login');
  b.set('#f-schoolCode', 'EVIL5678'); b.set('#f-username', 'boss'); b.set('#f-password', PW); b.submit('#login');
  await b.until(() => b.$('.reference-topbar .org-brand .t b'), 'shell');
  assert.equal(b.$('.reference-topbar .org-brand .t b').textContent, 'Evil School');   // a corrupted stored theme is rejected whole; the school's real name is used
  assert.equal(b.$('.side img'), null); assert.equal(b.dom.window.__pwned, undefined);
});

test('UI: platform controls public sign-in; school branding appears after login', async () => {
  const d1 = createD1(); const env = { DB: d1, sqlite: d1.sqlite }; const hash = await hashPassword(PW);
  env.sqlite.prepare("INSERT INTO app_settings (school_id,key,value) VALUES (0,'theme',?)").run(JSON.stringify({
    name: 'School Platform', tagline: 'Staff access', motto: 'Platform welcome', loginTitle: 'Sign in to your Bursar account',
    loginHighlight: 'Bursar', loginText: 'Fees and records for your school.', website: 'https://platform.example.org/',
    loginImage: 'data:image/png;base64,iVBORw0KGgo='
  }));
  env.sqlite.prepare("INSERT INTO schools (school_code,name,status) VALUES ('HILL1234','Hill Primary','active')").run();
  const sid = env.sqlite.prepare("SELECT id FROM schools WHERE school_code='HILL1234'").get().id;
  env.sqlite.prepare("INSERT INTO users (school_id,role_id,username,full_name,password_hash) VALUES (?,(SELECT id FROM roles WHERE code='director'),'grace','Grace Namuli',?)").run(sid, hash);
  env.sqlite.prepare("INSERT INTO app_settings (school_id,key,value) VALUES (?,'theme',?)").run(sid, JSON.stringify({ motto: 'God cares', loginTitle: 'Sign in to your Bursar account', loginHighlight: 'Bursar', loginText: 'Fees and receipts.',
    website: 'https://hill.example.org/', loginImage: 'data:image/png;base64,iVBORw0KGgo=', tagline: 'Fees & records', name: 'Hill Primary School' }));
  const b = await browser(env, '#/login'); await b.until(() => b.$('#login'), 'login');
  const code = b.$('#f-schoolCode'); code.value = 'HILL1234'; code.dispatchEvent(new b.dom.window.Event('change', { bubbles: true }));
  await b.until(() => b.$('.lx-copy em'), 'platform-branded sign-in page');
  assert.equal(b.$('.lx-copy em').textContent, 'Bursar'); assert.equal(b.$('.lx-copy h1').textContent, 'Sign in to your Bursar account');
  assert.equal(b.$('.lx-eyebrow').textContent, 'Platform welcome'); assert.ok(b.$('.lx-slide').getAttribute('style').includes('data:image/png'));
  assert.equal(b.$('.lx-name').textContent, 'School Platform'); assert.equal(b.$('.signin .links a[target=_blank]').href, 'https://platform.example.org/');
  assert.equal(b.$('.signin .links a[target=_blank]').rel, 'noopener noreferrer');
  assert.equal(b.dom.window.document.documentElement.style.getPropertyValue('--brand'), '#14795a');
  // password eye
  b.click(b.$('[data-eye]')); assert.equal(b.$('#f-password').type, 'text'); b.click(b.$('[data-eye]')); assert.equal(b.$('#f-password').type, 'password');
  // quick theme switch is personal to this device
  const root = b.dom.window.document.documentElement;
  b.click(b.$('.modebtn[data-val=dark]')); assert.equal(root.dataset.mode, 'dark');
  assert.equal(JSON.parse(b.dom.window.localStorage.getItem('sms.prefs')).mode, 'dark');
  assert.equal(env.sqlite.prepare("SELECT value FROM app_settings WHERE school_id=? AND key='theme'").get(sid).value.includes('"dark"'), false);
  // remember me keeps the username (never the password)
  b.set('#f-username', 'grace'); b.set('#f-password', PW); b.$('#f-remember').checked = true; b.submit('#login');
  await b.until(() => b.$('#logout'), 'signed in');
  // The current shell displays school identity in its workspace header; the old
  // school-splash-* elements were removed when the post-login splash was retired.
  assert.equal(b.$('.reference-topbar .org-brand .t b').textContent, 'Hill Primary School');
  assert.equal(b.dom.window.document.title, 'Hill Primary School');
  assert.equal(b.dom.window.localStorage.getItem('sms.user'), 'grace');
  assert.ok(!JSON.stringify(Object.entries(b.dom.window.localStorage)).includes(PW));
});

test('UI: personal menu panel moves, slims and themes the menu for this device only', async () => {
  const d1 = createD1(); const env = { DB: d1, sqlite: d1.sqlite }; const hash = await hashPassword(PW);
  env.sqlite.prepare("INSERT INTO schools (school_code,name,status) VALUES ('HILL1234','Hill Primary','active')").run();
  const sid = env.sqlite.prepare("SELECT id FROM schools WHERE school_code='HILL1234'").get().id;
  env.sqlite.prepare("INSERT INTO users (school_id,role_id,username,full_name,password_hash) VALUES (?,(SELECT id FROM roles WHERE code='director'),'grace','Grace Namuli',?)").run(sid, hash);
  const b = await browser(env, '#/login'); await b.until(() => b.$('#login'), 'login');
  b.set('#f-schoolCode', 'HILL1234'); b.set('#f-username', 'grace'); b.set('#f-password', PW); b.submit('#login');
  await b.until(() => b.$('.shell'), 'shell');
  const shell = b.$('.shell'), panel = b.$('#menu-panel'), ls = () => JSON.parse(b.dom.window.localStorage.getItem('sms.prefs') || '{}');
  assert.equal(shell.dataset.pos, 'left'); assert.equal(shell.dataset.slim, '0'); assert.equal(panel.hidden, true);
  b.click(b.$('#menu-open')); assert.equal(panel.hidden, false); assert.equal(b.$('#menu-open').getAttribute('aria-expanded'), 'true');
  assert.ok(panel.textContent.includes('Grace Namuli'));
  b.click(b.$('[data-pref=pos][data-val=right]')); assert.equal(shell.dataset.pos, 'right'); assert.equal(ls().pos, 'right');
  assert.ok(!b.$('[data-pref=pos][data-val=top]') && !b.$('[data-pref=pos][data-val=bottom]'));   // the menu is only ever a side panel
  b.click(b.$('[data-pref=pos][data-val=left]')); b.click(b.$('[data-pref=align][data-val=end]')); assert.equal(shell.dataset.align, 'end');
  const labels = b.$('input[data-pref=labels]'); labels.checked = false; labels.dispatchEvent(new b.dom.window.Event('change', { bubbles: true }));
  assert.equal(shell.dataset.slim, '1'); assert.equal(ls().labels, false);
  const pinned = b.$('input[data-pref=pinned]'); pinned.checked = false; pinned.dispatchEvent(new b.dom.window.Event('change', { bubbles: true }));
  assert.equal(shell.dataset.pin, '0');
  b.click(b.$('[data-pref=mode][data-val=dark]')); assert.equal(b.dom.window.document.documentElement.dataset.mode, 'dark');
  // survives navigating, and the school's saved look is not changed
  await b.go('#/students'); await b.until(() => b.$('#main h1'), 'page');
  assert.equal(b.$('.shell').dataset.pos, 'left'); assert.equal(b.$('.shell').dataset.slim, '1'); assert.equal(b.$('.shell').dataset.align, 'end');
  assert.equal(env.sqlite.prepare("SELECT COUNT(*) c FROM app_settings WHERE school_id=? AND key='theme'").get(sid).c, 0);
  // Escape closes the panel
  b.click(b.$('#menu-open')); b.dom.window.document.dispatchEvent(new b.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(b.$('#menu-panel').hidden, true);
  // signing out still works from the panel
  b.click(b.$('#logout')); await b.until(() => b.$('#login'), 'back to login');
});

test('UI: Director adds a user, sees the sign-in details once, edits, filters and resets a password', async () => {
  const d1 = createD1(); const env = { DB: d1, sqlite: d1.sqlite }; const hash = await hashPassword(PW);
  env.sqlite.prepare("INSERT INTO schools (school_code,name,status) VALUES ('HILL1234','Hill Primary','active')").run();
  const sid = env.sqlite.prepare("SELECT id FROM schools WHERE school_code='HILL1234'").get().id;
  env.sqlite.prepare("INSERT INTO users (school_id,role_id,username,full_name,password_hash) VALUES (?,(SELECT id FROM roles WHERE code='director'),'grace','Grace Namuli',?)").run(sid, hash);
  const b = await browser(env, '#/login'); await b.until(() => b.$('#login'), 'login');
  b.set('#f-schoolCode', 'HILL1234'); b.set('#f-username', 'grace'); b.set('#f-password', PW); b.submit('#login');
  await b.until(() => b.$('#logout'), 'signed in');
  await b.go('#/staff'); await b.until(() => b.$('#nu'), 'staff page');
  b.click(b.$('#nu')); await b.until(() => b.$('#uf'), 'add dialog');
  b.set('#f-fullName', 'Sam Bursar'); b.$('#f-fullName').dispatchEvent(new b.dom.window.Event('blur'));
  assert.equal(b.$('#f-username').value, 'sam.bursar');                       // username suggested from the name
  b.set('#f-role', 'bursar'); b.$('#f-role').dispatchEvent(new b.dom.window.Event('change', { bubbles: true }));
  assert.ok(b.$('#roleinfo').textContent.includes('Fees'));
  assert.equal(b.$('#parentbox').hidden, true);
  b.click(b.$('#genpw')); const pw = b.$('#f-password').value; assert.ok(pw.length >= 10 && /\d/.test(pw) && /[a-z]/.test(pw));
  b.submit('#uf'); await b.until(() => b.$('.creds'), 'credentials shown');
  assert.ok(b.$('.creds').textContent.includes('HILL1234') && b.$('.creds').textContent.includes('sam.bursar') && b.$('.creds').textContent.includes(pw));
  b.click(b.$('.dialog [data-close]'));
  await b.until(() => b.$$('tbody tr').some((tr) => tr.textContent.includes('Sam Bursar')), 'row added');
  // parent role reveals the parent-record picker
  b.click(b.$('#nu')); await b.until(() => b.$('#uf'), 'dialog 2'); b.set('#f-role', 'parent'); b.$('#f-role').dispatchEvent(new b.dom.window.Event('change', { bubbles: true }));
  assert.equal(b.$('#parentbox').hidden, false); b.click(b.$('.dialog [data-close]'));
  // filter
  b.set('#ufind', 'sam'); b.$('#ufind').dispatchEvent(new b.dom.window.Event('input', { bubbles: true }));
  assert.equal(b.$$('tbody tr[data-role]').filter((tr) => !tr.hidden).length, 1);
  b.set('#ufind', ''); b.$('#ufind').dispatchEvent(new b.dom.window.Event('input', { bubbles: true }));
  // edit
  const row = () => b.$$('tbody tr').find((tr) => tr.textContent.includes('Bursar'));
  b.click(row().querySelector('[data-edit]')); await b.until(() => b.$('#ef'), 'edit dialog');
  b.set('#f-fullName', 'Samuel Bursar'); b.set('#f-phone', '0700123123'); b.submit('#ef');
  await b.until(() => b.$$('tbody tr').some((tr) => tr.textContent.includes('Samuel Bursar')), 'edited');
  // your own row can be edited but not disabled or reset
  const mine = b.$$('tbody tr').find((tr) => tr.textContent.includes('Grace Namuli'));
  assert.ok(mine.querySelector('[data-edit]')); assert.equal(mine.querySelector('[data-reset]'), null); assert.equal(mine.querySelector('[data-st]'), null);
  // reset password shows new details and forces a change
  b.click(row().querySelector('[data-reset]')); await b.until(() => b.$('#rf'), 'reset dialog');
  const np = b.$('#f-password').value; assert.ok(np.length >= 10); b.submit('#rf'); await b.until(() => b.$('.creds'), 'reset credentials');
  assert.ok(b.$('.creds').textContent.includes(np));
  assert.equal(env.sqlite.prepare("SELECT must_change_password m FROM users WHERE username='sam.bursar'").get().m, 1);
  // forgotten password page
  const out = await browser(env, '#/login'); await out.until(() => out.$('#login'), 'login'); out.click(out.$('a[href="#/forgot"]'));
  await out.until(() => out.text().includes('Ask your school'), 'forgot page');
});

test('UI: menu groups fold and stay folded, and the active item is marked', async () => {
  const d1 = createD1(); const env = { DB: d1, sqlite: d1.sqlite }; const hash = await hashPassword(PW);
  env.sqlite.prepare("INSERT INTO schools (school_code,name,status) VALUES ('HILL1234','Hill Primary','active')").run();
  const sid = env.sqlite.prepare("SELECT id FROM schools WHERE school_code='HILL1234'").get().id;
  env.sqlite.prepare("INSERT INTO users (school_id,role_id,username,full_name,password_hash) VALUES (?,(SELECT id FROM roles WHERE code='director'),'grace','Grace Namuli',?)").run(sid, hash);
  const b = await browser(env, '#/login'); await b.until(() => b.$('#login'), 'login');
  b.set('#f-schoolCode', 'HILL1234'); b.set('#f-username', 'grace'); b.set('#f-password', PW); b.submit('#login');
  await b.until(() => b.$('.shell'), 'shell');
  assert.ok(b.$('.nav-ind')); assert.equal(b.$$('.side nav a[aria-current=page]').length, 1);
  assert.equal(b.$('.side nav a[aria-current=page]').textContent, 'Dashboard');
  const fees = () => b.$('.gh[data-grp=Fees]').parentElement;
  assert.equal(fees().classList.contains('closed'), false); assert.equal(b.$('.gh[data-grp=Fees]').getAttribute('aria-expanded'), 'true');
  b.click(b.$('.gh[data-grp=Fees]')); assert.equal(fees().classList.contains('closed'), true); assert.equal(b.$('.gh[data-grp=Fees]').getAttribute('aria-expanded'), 'false');
  assert.ok(JSON.parse(b.dom.window.localStorage.getItem('sms.navclosed')).includes('Fees'));
  await b.go('#/students'); await b.until(() => b.$('.side nav a[aria-current=page]')?.textContent === 'Students', 'students');           // stays folded on another page
  assert.equal(fees().classList.contains('closed'), true);
  await b.go('#/receipts'); await b.until(() => b.$('.side nav a[aria-current=page]')?.textContent === 'Receipts', 'receipts');            // but opens when it holds the current page
  assert.equal(fees().classList.contains('closed'), false); assert.equal(b.$('.side nav a[aria-current=page]').textContent, 'Receipts');
  b.click(b.$('.gh[data-grp=Fees]')); b.click(b.$('.gh[data-grp=Fees]')); assert.equal(fees().classList.contains('closed'), false);
});

test('UI: bursar records an expense, Director approves it, statements and dashboard chart show it', async () => {
  const d1 = createD1(); const env = { DB: d1, sqlite: d1.sqlite }; const hash = await hashPassword(PW);
  env.sqlite.prepare("INSERT INTO schools (school_code,name,status) VALUES ('HILL1234','Hill Primary','active')").run();
  const sid = env.sqlite.prepare("SELECT id FROM schools WHERE school_code='HILL1234'").get().id;
  const role = (c) => env.sqlite.prepare('SELECT id FROM roles WHERE code=?').get(c).id;
  for (const [u, r] of [['grace', 'director'], ['sam', 'bursar']]) env.sqlite.prepare('INSERT INTO users (school_id,role_id,username,full_name,password_hash) VALUES (?,?,?,?,?)').run(sid, role(r), u, u === 'grace' ? 'Grace Namuli' : 'Sam Bursar', hash);
  // default accounts and some cash on hand
  const { seedSchoolDefaults } = await import('../src/lib/db.js'); await seedSchoolDefaults(d1, sid, 'Hill Primary');
  const cash = env.sqlite.prepare("SELECT c.id id, c.account_id acc FROM cashbooks c WHERE c.school_id=? AND c.name='Bank'").get(sid);
  const inc = env.sqlite.prepare("SELECT id FROM accounts WHERE school_id=? AND code='4100'").get(sid).id;
  env.sqlite.exec(`INSERT INTO journals (school_id,journal_no,entry_date,memo,source) VALUES (${sid},'JV-OPEN',date('now'),'Opening cash','manual');
    INSERT INTO journal_lines (school_id,journal_id,account_id,debit_minor,credit_minor) VALUES (${sid},(SELECT id FROM journals WHERE journal_no='JV-OPEN'),${cash.acc},900000,0),(${sid},(SELECT id FROM journals WHERE journal_no='JV-OPEN'),${inc},0,900000);
    INSERT INTO financial_transactions (school_id,cashbook_id,txn_date,direction,amount_minor,description) VALUES (${sid},${cash.id},date('now'),'in',900000,'Opening cash');`);
  const signIn = async (u) => { const b = await browser(env, '#/login'); await b.until(() => b.$('#login'), 'login'); b.set('#f-schoolCode', 'HILL1234'); b.set('#f-username', u); b.set('#f-password', PW); b.submit('#login'); await b.until(() => b.$('#logout'), 'in'); return b; };

  const s = await signIn('sam');
  assert.ok(s.$$('.side nav a').some((a) => a.textContent === 'Expenses')); assert.ok(s.$$('.side nav a').some((a) => a.textContent === 'Financial statements'));
  await s.go('#/expenses'); await s.until(() => s.$('#ne'), 'expenses page');
  s.click(s.$('#ne')); await s.until(() => s.$('#xf'), 'new expense dialog');
  s.set('#f-payee', 'UMEME'); s.set('#f-description', 'Electricity for November'); s.set('#f-amount', '120,000'); s.submit('#xf');
  await s.until(() => s.$$('tbody tr').some((tr) => tr.textContent.includes('UMEME')), 'expense listed');
  assert.ok(s.$$('tbody tr')[0].textContent.includes('waiting for approval'));
  assert.equal(s.$('[data-ap]'), null);                                                                       // bursar cannot approve

  const d = await signIn('grace');
  await d.go('#/expenses'); await d.until(() => d.$('[data-ap]'), 'approve button');
  d.click(d.$('[data-ap]')); await d.until(() => d.$$('.toast').some((t) => t.textContent.includes('Approved')), 'approved toast');
  await d.until(() => d.$$('tbody tr').some((tr) => tr.textContent.includes('approved')), 'row approved');
  await d.go('#/statements'); await d.until(() => d.$('#stmts'), 'statements');
  assert.ok(d.$('#stmts').textContent.includes('Total expenditure')); assert.ok(d.$('#stmts').textContent.includes('120,000'));
  assert.ok(d.$('#stmts').textContent.includes('books balance'));
  await d.go('#/'); await d.until(() => d.$('svg.inex'), 'dashboard chart');
  assert.ok(!d.text().includes('is not defined'), 'the dashboard must load without a script error'); assert.ok(d.$('#graph-year'));
  assert.ok(d.$$('svg.inex .di title').some((x) => /expenses \D*[1-9]/.test(x.textContent)));   // the approved expense shows on the chart
  assert.equal(d.$$('.kpi').length, 4);
});

test('UI: privacy policy and terms open without signing in and are linked from sign-in and registration', async () => {
  const d1 = createD1(); const env = { DB: d1, sqlite: d1.sqlite };
  const b = await browser(env, '#/login'); await b.until(() => b.$('#login'), 'login');
  const hrefs = () => b.$$('a').map((a) => a.getAttribute('href'));
  assert.ok(hrefs().includes('#/privacy') && hrefs().includes('#/terms'));
  b.click(b.$('a[href="#/privacy"]'));
  await b.until(() => b.$('#app h1')?.textContent === 'Privacy policy', 'privacy page');
  assert.ok(b.text().includes('Personal Data Protection Office') && b.text().includes('does not show a student'));
  assert.ok(!b.text().includes('undefined'));
  await b.go('#/terms'); await b.until(() => b.$('#app h1')?.textContent === 'Terms and conditions', 'terms page');
  assert.ok(b.$('a[href="#/privacy"]'));
  await b.go('#/register'); await b.until(() => b.$('#reg'), 'register');
  assert.ok(hrefs().includes('#/privacy') && hrefs().includes('#/terms'));
});

test('UI: page search and phone tab bar list the allowed pages and jump to the chosen one', async () => {
  const d1 = createD1(); const env = { DB: d1, sqlite: d1.sqlite }; const hash = await hashPassword(PW);
  env.sqlite.prepare("INSERT INTO schools (school_code,name,status) VALUES ('HILL1234','Hill Primary','active')").run();
  const sid = env.sqlite.prepare("SELECT id FROM schools WHERE school_code='HILL1234'").get().id;
  env.sqlite.prepare("INSERT INTO users (school_id,role_id,username,full_name,password_hash) VALUES (?,(SELECT id FROM roles WHERE code='director'),'grace','Grace Namuli',?)").run(sid, hash);
  const b = await browser(env, '#/login'); await b.until(() => b.$('#login'), 'login');
  b.set('#f-schoolCode', 'HILL1234'); b.set('#f-username', 'grace'); b.set('#f-password', PW); b.submit('#login');
  await b.until(() => b.$('.shell'), 'shell');
  assert.equal(b.$$('.tabbar a').length, 4); assert.ok(b.$('#qs-more'));
  b.click(b.$('#qs-open')); await b.until(() => b.$('#qs-in'), 'search open');
  assert.ok(b.$$('#qs-list a').some((a) => a.textContent.trim() === 'Receipts'));
  b.click(b.$('#qs-list a[href="#/receipts"]'));
  await b.until(() => b.$('.side nav a[aria-current=page]')?.textContent === 'Receipts', 'jumped to receipts');
  assert.ok(!b.$('#qs'));
});

test('UI: pin button toggles the menu pin and the drag handle is present', async () => {
  const d1 = createD1(); const env = { DB: d1, sqlite: d1.sqlite }; const hash = await hashPassword(PW);
  env.sqlite.prepare("INSERT INTO schools (school_code,name,status) VALUES ('HILL1234','Hill Primary','active')").run();
  const sid = env.sqlite.prepare("SELECT id FROM schools WHERE school_code='HILL1234'").get().id;
  env.sqlite.prepare("INSERT INTO users (school_id,role_id,username,full_name,password_hash) VALUES (?,(SELECT id FROM roles WHERE code='director'),'grace','Grace Namuli',?)").run(sid, hash);
  const b = await browser(env, '#/login'); await b.until(() => b.$('#login'), 'login');
  b.set('#f-schoolCode', 'HILL1234'); b.set('#f-username', 'grace'); b.set('#f-password', PW); b.submit('#login');
  await b.until(() => b.$('.shell'), 'shell');
  assert.ok(b.$('#side-grip')); assert.equal(b.$('.shell').dataset.pin, '1');   // full navigation is expanded by default
  assert.equal(b.$('#pin-toggle').getAttribute('aria-pressed'), 'true');
  b.click(b.$('#pin-toggle')); await b.until(() => b.$('.shell').dataset.pin === '0', 'unpinned');
  assert.equal(b.$('#pin-toggle').getAttribute('aria-pressed'), 'false'); assert.equal(b.$('#pin-toggle .lbl').textContent, 'Pin menu open');
  b.click(b.$('#pin-toggle')); await b.until(() => b.$('.shell').dataset.pin === '1', 'pinned again');
});

test('UI: fee items, arrears, undo, edit and promotion screens work', async () => {
  const d1 = createD1(); const env = { DB: d1, sqlite: d1.sqlite }; const q = env.sqlite;
  const b = await browser(env, '#/register');
  await b.until(() => b.$('#reg'), 'register');
  b.set('#f-schoolName', 'Lake Primary'); b.set('#f-directorName', 'Dee'); b.set('#f-directorUsername', 'dee'); b.set('#f-directorPassword', PW); b.submit('#reg');
  const code = (await b.until(() => b.$('.code-out'), 'code')).textContent;
  const { id: sid } = q.prepare('SELECT id FROM schools WHERE school_code=?').get(code);
  q.prepare("UPDATE schools SET status='active' WHERE id=?").run(sid);
  const { seedSchoolDefaults } = await import('../src/lib/db.js'); await seedSchoolDefaults(env.DB, sid, 'Lake Primary');
  q.prepare("INSERT INTO classes (school_id,name,stream) VALUES (?,'P1',''),(?,'P2','')").run(sid, sid);
  q.prepare("INSERT INTO students (school_id,admission_no,first_name,last_name,class_id) VALUES (?,'1','Ann','Ok',(SELECT id FROM classes WHERE school_id=? AND name='P1'))").run(sid, sid);
  const st = q.prepare('SELECT id FROM students WHERE school_id=?').get(sid).id;
  const c = await browser(env, '#/login');
  await c.until(() => c.$('#login'), 'login');
  c.set('#f-schoolCode', code); c.set('#f-username', 'dee'); c.set('#f-password', PW); c.submit('#login');
  await c.until(() => c.$('.shell'), 'signed in');

  await c.go('#/setup'); await c.until(() => c.$('#ff'), 'fee form');
  c.set('#ff [name=name]', 'Lunch'); c.submit('#ff');
  await c.until(() => q.prepare("SELECT 1 x FROM fee_items WHERE name='Lunch'").get(), 'fee saved');

  await c.go('#/students/' + st); await c.until(() => c.$('#arrears'), 'student page');
  c.click(c.$('#arrears')); await c.until(() => c.$('#fd'), 'arrears dialog');
  c.set('#fd [name=amount]', '4000'); c.submit('#fd');
  await c.until(() => c.$('[data-undo]'), 'undo button');
  c.click(c.$('[data-undo]')); await c.until(() => c.$('#fd [name=reason]'), 'undo dialog');
  c.set('#fd [name=reason]', 'wrong figure'); c.submit('#fd');
  await c.until(() => !c.$('[data-undo]') && c.text().includes('Undone: wrong figure'), 'undone');

  await c.until(() => c.$('#edit-student'), 'edit button'); c.click(c.$('#edit-student'));
  await c.until(() => c.$('#ed-status'), 'edit dialog');
  c.set('#fd [name=firstName]', 'Anna'); c.submit('#fd');
  await c.until(() => c.text().includes('Anna Ok'), 'renamed');

  await c.go('#/setup'); await c.until(() => c.$('#prf'), 'promotion form');
  c.$('#prf [name=toClassId]').selectedIndex = 1; c.submit('#prf');
  await c.until(() => c.$('#fd'), 'confirm'); c.submit('#fd');
  await c.until(() => q.prepare('SELECT c.name FROM students s JOIN classes c ON c.id=s.class_id WHERE s.id=?').get(st).name === 'P2', 'promoted');
  await c.go('#/charges'); await c.until(() => c.text().includes('Recent charges'), 'recent charges');
  const cls = q.prepare("SELECT id FROM classes WHERE school_id=? AND name='P2'").get(sid).id;
  await c.go('#/attendance?classId=' + cls); await c.until(() => c.$('#att'), 'attendance form'); c.submit('#att');
  await c.until(() => q.prepare('SELECT 1 x FROM attendance WHERE student_id=?').get(st), 'attendance saved');
  await c.go('#/marks'); await c.until(() => c.$('#sub') && c.$('#grade'), 'marks page');
  await c.go('#/timetable'); await c.until(() => c.$('#slot'), 'timetable page');
});
