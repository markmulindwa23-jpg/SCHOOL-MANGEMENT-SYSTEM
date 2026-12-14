import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { app } from '../src/index.js';
import { createD1 } from './d1shim.mjs';
import { hashPassword } from '../src/lib/crypto.js';

const PW = 'Correct-horse-9';
function client(env) {
  let cookie = '', csrf = '';
  const call = async (method, path, body, opts = {}) => {
    const headers = { 'content-type': 'application/json', 'cf-connecting-ip': opts.ip || '1.1.1.1' };
    if (cookie) headers.cookie = cookie;
    if (csrf && !opts.noCsrf) headers['x-csrf-token'] = csrf;
    const res = await app.fetch(new Request('https://x.test' + path, { method, headers, body: body ? JSON.stringify(body) : undefined }), env);
    const sc = res.headers.get('set-cookie');
    if (sc) cookie = sc.split(';')[0];
    let json = null; try { json = await res.json(); } catch {}
    return { status: res.status, json, headers: res.headers };
  };
  return {
    call, get: (p, o) => call('GET', p, null, o), post: (p, b, o) => call('POST', p, b, o), put: (p, b) => call('PUT', p, b), patch: (p, b) => call('PATCH', p, b),
    async login(schoolCode, username, password = PW) { const r = await call('POST', '/api/auth/login', { schoolCode, username, password }); if (r.json?.csrfToken) csrf = r.json.csrfToken; return r; },
    async platformLogin(email, password = PW) { const r = await call('POST', '/api/auth/platform/login', { email, password }); if (r.json?.csrfToken) csrf = r.json.csrfToken; return r; },
  };
}

async function world() {
  const d1 = createD1(); const env = { DB: d1, sqlite: d1.sqlite };
  env.sqlite.prepare('INSERT INTO platform_admins (email,full_name,password_hash,is_owner) VALUES (?,?,?,1)').run('owner@platform.test', 'Owner', await hashPassword(PW));
  const owner = client(env); await owner.platformLogin('owner@platform.test');
  const schools = {};
  for (const [key, name] of [['a', 'Alpha Primary'], ['b', 'Beta Primary']]) {
    const reg = await client(env).post('/api/public/register-school', { schoolName: name, directorName: `Dir ${key}`, directorUsername: `dir${key}`, directorPassword: PW, planCode: 'trial', email: `${key}@s.test` });
    assert.equal(reg.status, 201);
    assert.equal(reg.json.schoolUrl, `https://x.test/?school=${reg.json.schoolCode}#/login`);
    const id = env.sqlite.prepare('SELECT id FROM schools WHERE school_code=?').get(reg.json.schoolCode).id;
    // pending schools cannot sign in
    assert.equal((await client(env).login(reg.json.schoolCode, `dir${key}`)).status, 403);
    assert.equal((await owner.post(`/api/platform/schools/${id}/approve`, {})).status, 200);
    const dir = client(env); assert.equal((await dir.login(reg.json.schoolCode, `dir${key}`)).status, 200);
    schools[key] = { id, code: reg.json.schoolCode, dir };
  }
  return { env, owner, ...schools };
}
async function seedAcademics(dir) {
  const y = await dir.post('/api/school/academic/years', { name: '2026', startsOn: '2026-01-01', endsOn: '2026-12-31', isCurrent: true });
  const t = await dir.post('/api/school/academic/terms', { academicYearId: y.json.id, name: 'Term 1', startsOn: '2026-02-01', endsOn: '2026-05-01', isCurrent: true });
  const c = await dir.post('/api/school/classes', { name: 'P1' });
  const fi = (await dir.get('/api/school/fee-items')).json.feeItems[0].id;
  const cb = (await dir.get('/api/finance/cashbooks')).json.cashbooks[0].id;
  return { termId: t.json.id, classId: c.json.id, feeItemId: fi, cashbookId: cb };
}
const admit = (dir, first, classId) => dir.post('/api/school/students', { firstName: first, lastName: 'Okello', classId, gender: 'F' });


test('DASHBOARD ANALYTICS: filters real fee allocations, balances and admissions within one school', async () => {
  const w = await world(), A = await seedAcademics(w.a.dir), B = await seedAcademics(w.b.dir);
  const student = (await admit(w.a.dir, 'Amina', A.classId)).json.id;
  await w.a.dir.post('/api/finance/charges', { studentId: student, termId: A.termId, feeItemId: A.feeItemId, amountMinor: 300000 });
  const receiptBody = { payerName: 'Parent A', method: 'cash', cashbookId: A.cashbookId, allocations: [{ studentId: student, amountMinor: 100000 }], _operationId: 'offline_receipt_operation_001' };
  const receipt = await w.a.dir.post('/api/finance/receipts', receiptBody);
  assert.equal(receipt.status, 201);
  const replayedReceipt = await w.a.dir.post('/api/finance/receipts', receiptBody);
  assert.equal(replayedReceipt.status, 200); assert.equal(replayedReceipt.json.receiptNo, receipt.json.receiptNo); assert.equal(replayedReceipt.json.duplicate, true);
  const dashboard = await w.a.dir.get('/api/finance/reports/dashboard?yearId=1&classId='+A.classId);
  assert.equal(dashboard.status, 200);
  assert.ok(dashboard.json.collections.some(x => x.amountMinor === 100000));
  assert.ok(dashboard.json.balances.some(x => x.amountMinor === 200000));
  assert.ok(dashboard.json.enrolments.some(x => x.count === 1));
  assert.equal(dashboard.json.selected.classId, A.classId);
  assert.equal(dashboard.json.filters.classes.some(x => x.id === B.classId), false);
  assert.equal((await w.a.dir.get('/api/finance/reports/dashboard?classId='+B.classId)).status, 404);
  assert.equal((await w.a.dir.get('/api/finance/reports/dashboard?yearId=999999')).status, 404);
  assert.equal((await w.a.dir.get('/api/finance/reports/dashboard?termId='+A.termId+'&yearId=999999')).status, 404);
  assert.equal((await w.b.dir.get('/api/finance/reports/dashboard?classId='+A.classId)).status, 404);
  const noFinance = await w.a.dir.post('/api/school/users', { username: 'teachergraph', fullName: 'Teacher Graph', role: 'teacher', password: PW });
  assert.equal(noFinance.status, 201);
  const teacher = client(w.env); await teacher.login(w.a.code, 'teachergraph');
  assert.equal((await teacher.get('/api/finance/reports/dashboard')).status, 403);
});

test('unauthenticated, missing CSRF, and wrong-realm requests are rejected', async () => {
  const w = await world();
  assert.equal((await client(w.env).get('/api/school/students')).status, 401);
  assert.equal((await w.a.dir.post('/api/school/classes', { name: 'P2' }, { noCsrf: true })).status, 403);
  assert.equal((await w.a.dir.get('/api/platform/stats')).status, 403);
  assert.equal((await w.owner.get('/api/school/students')).status, 403);
  const r = await w.a.dir.get('/api/auth/me');
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
  assert.ok(!JSON.stringify(r.json).includes('hash'));
});

test('TENANT ISOLATION: school B cannot read or write school A records by any route', async () => {
  const w = await world();
  const A = await seedAcademics(w.a.dir), B = await seedAcademics(w.b.dir);
  const sa = (await admit(w.a.dir, 'Amina', A.classId)).json.id;
  await w.a.dir.post('/api/finance/charges', { studentId: sa, termId: A.termId, feeItemId: A.feeItemId, amountMinor: 300000 });
  const rc = await w.a.dir.post('/api/finance/receipts', { payerName: 'Parent A', method: 'cash', cashbookId: A.cashbookId, allocations: [{ studentId: sa, amountMinor: 100000 }] });
  assert.equal(rc.status, 201);
  const sb = (await admit(w.b.dir, 'Bella', B.classId)).json.id;

  // B lists / reads
  assert.ok(!(await w.b.dir.get('/api/school/students')).json.students.some((s) => s.id === sa));
  assert.equal((await w.b.dir.get(`/api/school/students/${sa}`)).status, 404);
  assert.equal((await w.b.dir.get(`/api/finance/students/${sa}/ledger`)).status, 404);
  assert.equal((await w.b.dir.get(`/api/finance/receipts/${rc.json.receiptNo}`)).status, 404);
  assert.equal((await w.b.dir.get('/api/finance/receipts')).json.receipts.length, 0);
  // B writes against A ids
  assert.equal((await w.b.dir.post('/api/finance/charges', { studentId: sa, termId: B.termId, feeItemId: B.feeItemId, amountMinor: 1000 })).status, 404);
  assert.equal((await w.b.dir.post('/api/finance/charges', { studentId: sb, termId: A.termId, feeItemId: B.feeItemId, amountMinor: 1000 })).status, 404);
  assert.equal((await w.b.dir.post('/api/finance/receipts', { payerName: 'x', method: 'cash', cashbookId: B.cashbookId, allocations: [{ studentId: sa, amountMinor: 500 }] })).status, 404);
  assert.equal((await w.b.dir.post('/api/finance/receipts', { payerName: 'x', method: 'cash', cashbookId: A.cashbookId, allocations: [{ studentId: sb, amountMinor: 500 }] })).status, 404);
  assert.equal((await w.b.dir.post(`/api/finance/receipts/${rc.json.receiptNo}/reverse`, { reason: 'attack attempt' })).status, 404);
  assert.equal((await admit(w.b.dir, 'Evil', A.classId)).status, 400);
  assert.equal((await w.b.dir.post(`/api/school/students/${sa}/parents`, { fullName: 'Hijack' })).status, 404);
  assert.equal((await w.b.dir.post(`/api/school/users/${w.a.id}/status`, { status: 'disabled' })).status, 404);
  // Spoofing school ids in body, query or header changes nothing
  const spoof = await w.b.dir.call('POST', `/api/school/students?school_id=${w.a.id}`, { firstName: 'Spoof', lastName: 'X', school_id: w.a.id, schoolId: w.a.id });
  assert.equal(spoof.status, 201);
  assert.equal(w.env.sqlite.prepare('SELECT school_id FROM students WHERE id=?').get(spoof.json.id).school_id, w.b.id);
  // A's data is untouched
  assert.equal((await w.a.dir.get(`/api/finance/students/${sa}/ledger`)).json.balanceMinor, 200000);
  // Users list only shows own staff
  assert.ok((await w.b.dir.get('/api/school/users')).json.users.every((u) => u.username === 'dirb'));
  // Same username in both schools is legal and logins stay separated
  assert.equal((await client(w.env).login(w.b.code, 'dira')).status, 401);
});

test('permissions, role limits and privilege escalation', async () => {
  const w = await world(), d = w.a.dir;
  const mkUser = (u, role) => d.post('/api/school/users', { username: u, fullName: u, role, password: PW });
  const teacher = (await mkUser('teach1', 'teacher')).json.id, bursar = (await mkUser('burs1', 'bursar')).json.id, sec = (await mkUser('sec1', 'secretary')).json.id;
  const T = client(w.env), Bu = client(w.env), S = client(w.env);
  await T.login(w.a.code, 'teach1'); await Bu.login(w.a.code, 'burs1'); await S.login(w.a.code, 'sec1');
  assert.equal((await T.post('/api/finance/receipts', {})).status, 403);
  assert.equal((await T.get('/api/school/users')).status, 403);
  assert.equal((await Bu.post('/api/school/classes', { name: 'X' })).status, 403);
  // Bursar given users.manage still cannot mint directors, heads, or equal-rank users
  await d.put(`/api/school/users/${bursar}/permissions`, { grant: ['users.manage'] });
  const Bu2 = client(w.env); await Bu2.login(w.a.code, 'burs1');
  assert.equal((await Bu2.post('/api/school/users', { username: 'evil', fullName: 'E', role: 'director', password: PW })).status, 403);
  assert.equal((await Bu2.post('/api/school/users', { username: 'evil2', fullName: 'E', role: 'headteacher', password: PW })).status, 403);
  assert.equal((await Bu2.post('/api/school/users', { username: 'evil3', fullName: 'E', role: 'bursar', password: PW })).status, 403);
  assert.equal((await Bu2.post('/api/school/users', { username: 'ok1', fullName: 'Okay', role: 'teacher', password: PW })).status, 201);
  // Cannot grant what you do not hold, cannot edit the director
  assert.equal((await Bu2.put(`/api/school/users/${teacher}/permissions`, { grant: ['finance.approve'] })).status, 403);
  assert.equal((await Bu2.put(`/api/school/users/${w.env.sqlite.prepare("SELECT id FROM users WHERE username='dira'").get().id}/permissions`, { revoke: ['users.manage'] })).status, 403);
  // Director grants the teacher finance.read and revokes marks.write from a role default
  await d.put(`/api/school/users/${teacher}/permissions`, { grant: ['finance.read'], revoke: ['marks.write'] });
  const T2 = client(w.env); await T2.login(w.a.code, 'teach1');
  assert.equal((await T2.get('/api/finance/accounts')).status, 200);
  assert.ok(!(await T2.get('/api/auth/me')).json.permissions.includes('marks.write'));
  // Disabling a user kills their sessions
  await d.post(`/api/school/users/${sec}/status`, { status: 'disabled' });
  assert.equal((await S.get('/api/auth/me')).status, 401);
  assert.equal((await client(w.env).login(w.a.code, 'sec1')).status, 401);
});

test('consolidated receipt, ledgers, trial balance and reversal', async () => {
  const w = await world(), d = w.a.dir, A = await seedAcademics(d);
  const s1 = (await admit(d, 'Amina', A.classId)).json.id, s2 = (await admit(d, 'Brian', A.classId)).json.id;
  for (const s of [s1, s2]) assert.equal((await d.post('/api/finance/charges', { studentId: s, termId: A.termId, feeItemId: A.feeItemId, amountMinor: 300000 })).status, 201);
  assert.equal((await d.post('/api/finance/charges', { studentId: s1, termId: A.termId, feeItemId: A.feeItemId, amountMinor: 300000 })).status, 409);
  assert.equal((await d.post('/api/finance/receipts', { payerName: 'P', method: 'cash', cashbookId: A.cashbookId, totalMinor: 999, allocations: [{ studentId: s1, amountMinor: 500 }] })).status, 400);
  assert.equal((await d.post('/api/finance/receipts', { payerName: 'P', method: 'cash', cashbookId: A.cashbookId, allocations: [{ studentId: s1, amountMinor: -5 }] })).status, 400);
  assert.equal((await d.post('/api/finance/receipts', { payerName: 'P', method: 'cash', cashbookId: A.cashbookId, allocations: [{ studentId: s1, amountMinor: 300001 }] })).status, 400); // never collect more than the balance
  const r = await d.post('/api/finance/receipts', { payerName: 'Mr Okello', method: 'mtn_momo', cashbookId: A.cashbookId, allocations: [{ studentId: s1, amountMinor: 300000 }, { studentId: s2, amountMinor: 150000 }] });
  assert.equal(r.status, 201); assert.equal(r.json.totalMinor, 450000);
  assert.equal((await d.post('/api/finance/receipts', { payerName: 'P', method: 'cash', cashbookId: A.cashbookId, allocations: [{ studentId: s1, amountMinor: 1 }] })).status, 400); // no second payment after the account is cleared
  const l1 = (await d.get(`/api/finance/students/${s1}/ledger`)).json, l2 = (await d.get(`/api/finance/students/${s2}/ledger`)).json;
  assert.equal(l1.balanceMinor, 0); assert.equal(l2.balanceMinor, 150000);
  const detail = (await d.get(`/api/finance/receipts/${r.json.receiptNo}`)).json;
  assert.equal(detail.allocations.length, 2);
  assert.equal(detail.allocations.reduce((t, a) => t + a.amount_minor, 0), detail.receipt.total_minor);
  let tb = (await d.get('/api/finance/trial-balance')).json; assert.equal(tb.balanced, true);
  assert.equal((await d.get(`/api/finance/cashbook/${A.cashbookId}`)).json.balanceMinor, 450000);
  const futureBook = (await d.get(`/api/finance/cashbook/${A.cashbookId}?from=2099-01-01`)).json;
  assert.equal(futureBook.entries.length, 0); assert.equal(futureBook.openingBalanceMinor, 450000); assert.equal(futureBook.balanceMinor, 450000);
  assert.equal(w.env.sqlite.prepare('SELECT COUNT(*) c FROM v_unbalanced_journals').get().c, 0);
  // public verification returns minimal data
  const v = await client(w.env).get(`/api/public/receipts/verify/${r.json.verifyCode}`);
  assert.equal(v.json.valid, true); assert.ok(!('payer_name' in v.json.receipt));
  assert.equal((await client(w.env).get('/api/public/receipts/verify/NOPE')).status, 404);
  // reversal restores balances and keeps history
  assert.equal((await d.post(`/api/finance/receipts/${r.json.receiptNo}/reverse`, { reason: 'x' })).status, 400);
  assert.equal((await d.post(`/api/finance/receipts/${r.json.receiptNo}/reverse`, { reason: 'Wrong amount captured' })).status, 200);
  assert.equal((await d.post(`/api/finance/receipts/${r.json.receiptNo}/reverse`, { reason: 'Wrong amount captured' })).status, 409);
  assert.equal((await d.get(`/api/finance/students/${s1}/ledger`)).json.balanceMinor, 300000);
  assert.equal((await d.get(`/api/finance/students/${s2}/ledger`)).json.entries.length, 3);
  tb = (await d.get('/api/finance/trial-balance')).json; assert.equal(tb.balanced, true);
  assert.equal((await d.get(`/api/finance/cashbook/${A.cashbookId}`)).json.balanceMinor, 0);
  assert.equal(w.env.sqlite.prepare('SELECT COUNT(*) c FROM v_unbalanced_journals').get().c, 0);
  // hard deletes are impossible even with direct SQL
  assert.throws(() => w.env.sqlite.exec('DELETE FROM student_ledgers'), /immutable/);
  assert.throws(() => w.env.sqlite.exec('DELETE FROM receipts'), /cannot be deleted/);
});

test('failed receipt batch leaves nothing behind (atomic)', async () => {
  const w = await world(), d = w.a.dir, A = await seedAcademics(d);
  const s1 = (await admit(d, 'Amina', A.classId)).json.id;
  w.env.sqlite.exec("CREATE TRIGGER boom BEFORE INSERT ON receipt_allocations BEGIN SELECT RAISE(ABORT,'boom'); END;");
  assert.equal((await d.post('/api/finance/receipts', { payerName: 'P', method: 'cash', cashbookId: A.cashbookId, allocations: [{ studentId: s1, amountMinor: 1000 }] })).status, 500);
  for (const t of ['receipts', 'student_ledgers', 'journals', 'financial_transactions'])
    assert.equal(w.env.sqlite.prepare(`SELECT COUNT(*) c FROM ${t}`).get().c, 0, t);
});

test('lockout, rate limiting and password reset do not leak accounts', async () => {
  const w = await world();
  const c = client(w.env);
  for (let i = 0; i < 5; i++) assert.equal((await c.login(w.a.code, 'dira', 'wrong-password-1')).status, 401);
  assert.equal((await c.login(w.a.code, 'dira')).status, 423); // correct password still refused while locked
  const unknown = await c.post('/api/auth/forgot-password', { schoolCode: w.a.code, username: 'nobody' });
  const known = await c.post('/api/auth/forgot-password', { schoolCode: w.a.code, username: 'dirb' });
  assert.deepEqual(unknown.json, known.json);
  assert.equal((await c.login(w.a.code, 'ghost')).json.error, 'Invalid credentials');
  const r = await client(w.env).login(w.b.code, 'dirb', 'wrong-password-1'); assert.equal(r.json.error, 'Invalid credentials');
  let last; for (let i = 0; i < 12; i++) last = await client(w.env).login(w.b.code, 'zzz', 'x', { ip: '9.9.9.9' });
  assert.equal(last.status, 429);
});

test('suspending a school ends sessions and blocks sign-in; plan limits apply', async () => {
  const w = await world();
  const A = await seedAcademics(w.a.dir);
  w.env.sqlite.exec("UPDATE subscription_plans SET max_students=1 WHERE code='trial'");
  assert.equal((await admit(w.a.dir, 'One', A.classId)).status, 201);
  assert.equal((await admit(w.a.dir, 'Two', A.classId)).status, 402);
  assert.equal((await w.owner.post(`/api/platform/schools/${w.a.id}/suspend`)).status, 200);
  assert.equal((await w.a.dir.get('/api/auth/me')).status, 401);
  assert.equal((await client(w.env).login(w.a.code, 'dira')).status, 403);
  assert.equal((await w.b.dir.get('/api/auth/me')).status, 200); // other schools unaffected
  assert.equal((await w.owner.post(`/api/platform/schools/${w.a.id}/reactivate`)).status, 200);
  assert.equal((await client(w.env).login(w.a.code, 'dira')).status, 200);
  const st = (await w.owner.get('/api/platform/stats')).json; assert.equal(st.totalSchools, 2);
  assert.equal((await w.owner.post('/api/platform/plans', { code: 'gold', name: 'Gold', billingPeriod: 'annual', priceMinor: 2500000 })).status, 201);
  assert.ok((await w.owner.get('/api/platform/schools?q=Alpha')).json.schools.length === 1);
});

test('parent portal shows only the parent\'s own children', async () => {
  const w = await world(), d = w.a.dir, A = await seedAcademics(d);
  const s1 = (await admit(d, 'Amina', A.classId)).json.id, s2 = (await admit(d, 'Other', A.classId)).json.id;
  await d.post('/api/finance/charges', { studentId: s1, termId: A.termId, feeItemId: A.feeItemId, amountMinor: 120000 });
  const paid = await d.post('/api/finance/receipts', { payerName: 'Mum', method: 'cash', cashbookId: A.cashbookId, allocations: [{ studentId: s1, amountMinor: 50000 }] });
  assert.equal(paid.status, 201);
  const pu = (await d.post('/api/school/users', { username: 'mum1', fullName: 'Mum', role: 'parent', password: PW })).json.id;
  const parentId = (await d.post(`/api/school/students/${s1}/parents`, { fullName: 'Mum' })).json.parentId;
  assert.equal((await d.post(`/api/school/parents/${parentId}/link-user`, { userId: pu })).status, 200);
  const P = client(w.env); await P.login(w.a.code, 'mum1');
  const kids = (await P.get('/api/school/family/children')).json.children;
  assert.deepEqual(kids.map((k) => k.id), [s1]); assert.equal(kids[0].balance_minor, 70000);
  assert.equal((await P.get(`/api/school/family/children/${s1}/ledger`)).status, 200);
  const parentReceipts=await P.get(`/api/school/family/children/${s1}/receipts`);
  assert.equal(parentReceipts.status,200);assert.equal(parentReceipts.json.receipts.length,1);assert.equal(parentReceipts.json.receipts[0].allocated_minor,50000);
  assert.equal((await P.get(`/api/school/family/children/${s2}/receipts`)).status,404);
  assert.equal((await P.get(`/api/school/family/children/${s2}/ledger`)).status, 404);
  assert.equal((await P.get('/api/school/students')).status, 403);
  assert.equal((await P.get('/api/finance/receipts')).status, 403);
});

test('bulk charging, outstanding report, summary and permission listing', async () => {
  const w = await world(), d = w.a.dir, A = await seedAcademics(d);
  const ids = [];
  for (const n of ['Amina', 'Brian', 'Carol']) ids.push((await admit(d, n, A.classId)).json.id);
  const bulk = await d.post('/api/finance/charges/bulk', { classId: A.classId, termId: A.termId, feeItemId: A.feeItemId, amountMinor: 250000, description: 'Term 1 tuition' });
  assert.deepEqual(bulk.json, { charged: 3, skipped: 0 });
  assert.deepEqual((await d.post('/api/finance/charges/bulk', { classId: A.classId, termId: A.termId, feeItemId: A.feeItemId, amountMinor: 250000 })).json, { charged: 0, skipped: 3 });
  await d.post('/api/finance/receipts', { payerName: 'P', method: 'cash', cashbookId: A.cashbookId, allocations: [{ studentId: ids[0], amountMinor: 250000 }, { studentId: ids[1], amountMinor: 100000 }] });
  const out = (await d.get('/api/finance/outstanding')).json;
  assert.equal(out.students.length, 2); assert.equal(out.totalMinor, 400000);
  const sum = (await d.get('/api/finance/summary')).json;
  assert.equal(sum.outstandingMinor, 400000); assert.equal(sum.studentsOwing, 2); assert.equal(sum.collectedTodayMinor, 350000);
  assert.equal((await w.b.dir.post('/api/finance/charges/bulk', { classId: A.classId, termId: A.termId, feeItemId: A.feeItemId, amountMinor: 1 })).status, 404);
  assert.equal((await w.b.dir.get('/api/finance/outstanding')).json.students.length, 0);
  const perms = (await d.get('/api/school/permissions')).json; assert.ok(perms.permissions.length > 10);
  assert.ok((await d.get(`/api/school/users/${w.env.sqlite.prepare("SELECT id FROM users WHERE username='dira'").get().id}/permissions`)).json.permissions.includes('finance.approve'));
});

test('APPEARANCE: only the Director changes school branding; public sign-in remains platform-branded', async () => {
  const w = await world(), d = w.a.dir;
  const mkUser = (u, role) => d.post('/api/school/users', { username: u, fullName: u, role, password: PW });
  await mkUser('teach9', 'teacher'); await mkUser('burs9', 'bursar');
  const T = client(w.env), Bu = client(w.env);
  await T.login(w.a.code, 'teach9'); await Bu.login(w.a.code, 'burs9');

  // Everyone signed in can read it; defaults keep the school's existing colours
  const first = await T.get('/api/school/theme');
  assert.equal(first.status, 200); assert.equal(first.json.isCustom, false); assert.equal(first.json.fallbackName, 'Alpha Primary');
  // Only school.manage can change or reset it
  assert.equal((await T.put('/api/school/theme', { primary: '#112233' })).status, 403);
  assert.equal((await Bu.put('/api/school/theme', { primary: '#112233' })).status, 403);
  assert.equal((await T.call('DELETE', '/api/school/theme')).status, 403);

  // Director saves a full look
  const look = { name: 'Alpha Portal', tagline: 'Learning together', mode: 'dark', font: 'serif', radius: 'round', density: 'compact',
    primary: '#1E5B45', accent: '#D6A436', sidebar: '#163F31', splashStyle: 'bar', splashSeconds: 3, splashBg: '#163F31',
    logo: 'data:image/png;base64,iVBORw0KGgo=' };
  const saved = await d.put('/api/school/theme', look);
  assert.equal(saved.status, 200); assert.equal(saved.json.isCustom, true);
  assert.equal(saved.json.theme.primary, '#1e5b45'); assert.equal(saved.json.theme.splashSeconds, 3); assert.equal(saved.json.theme.name, 'Alpha Portal');
  assert.equal((await T.get('/api/school/theme')).json.theme.mode, 'dark');           // staff see the Director's choice
  // A partial update keeps everything else
  assert.equal((await d.put('/api/school/theme', { tagline: 'New line' })).json.theme.font, 'serif');

  // Validation: nothing but colours, listed choices, short text and a small raster image gets through
  for (const bad of [{ primary: 'red' }, { primary: 'url(//evil.test/x)' }, { accent: '#12345' }, { font: 'Papyrus' }, { mode: 'neon' }, { radius: 'blob' },
    { splashSeconds: 60 }, { splashStyle: 'spin' }, { name: 'x'.repeat(61) }, { tagline: 5 },
    { logo: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' }, { logo: 'https://evil.test/logo.png' }, { logo: 'data:image/png;base64,' + 'A'.repeat(130000) }]) {
    assert.equal((await d.put('/api/school/theme', bad)).status, 400, JSON.stringify(bad).slice(0, 70));
  }
  assert.equal((await d.put('/api/school/theme', ['x'])).status, 400);
  // Hostile text is stored as plain text; the UI escapes it (see the UI test)
  assert.equal((await d.put('/api/school/theme', { name: '<img src=x onerror=1>' })).status, 200);

  // School B is untouched, and a spoofed school id changes nothing
  assert.equal((await w.b.dir.get('/api/school/theme')).json.isCustom, false);
  await w.b.dir.call('PUT', `/api/school/theme?school_id=${w.a.id}`, { primary: '#ff0000', school_id: w.a.id, schoolId: w.a.id });
  assert.equal((await w.a.dir.get('/api/school/theme')).json.theme.primary, '#1e5b45');
  assert.equal((await w.b.dir.get('/api/school/theme')).json.theme.primary, '#ff0000');

  // Public sign-in always receives the platform owner's theme, even when a school code is supplied.
  const pub = await client(w.env).get(`/api/public/theme?schoolCode=${w.a.code.toLowerCase()}`);
  assert.equal(pub.status, 200); assert.equal(pub.json.theme.primary, '#14795a');
  assert.equal(pub.json.fallbackName, 'School Management System');
  assert.ok(!JSON.stringify(pub.json).includes('hash'));
  const unknown = await client(w.env).get('/api/public/theme?schoolCode=NOPE0000');
  assert.equal(unknown.json.fallbackName, 'School Management System'); assert.equal(unknown.json.theme.primary, '#14795a');
  // A pending school's look is not exposed
  const reg = await client(w.env).post('/api/public/register-school', { schoolName: 'Gamma Primary', directorName: 'G', directorUsername: 'dirg', directorPassword: PW, planCode: 'trial' });
  assert.equal((await client(w.env).get(`/api/public/theme?schoolCode=${reg.json.schoolCode}`)).json.fallbackName, 'School Management System');

  // Changes are audited (without storing the image), and reset returns to the default
  const logs = w.env.sqlite.prepare("SELECT action, detail_json FROM audit_logs WHERE school_id=? AND action LIKE 'school.theme.%'").all(w.a.id);
  assert.ok(logs.length >= 3); assert.ok(logs.every((l) => !String(l.detail_json).includes('base64')));
  const reset = await d.call('DELETE', '/api/school/theme');
  assert.equal(reset.status, 200); assert.equal(reset.json.isCustom, false);
});

test('APPEARANCE: platform owner controls the platform default; schools cannot', async () => {
  const w = await world();
  assert.equal((await w.owner.get('/api/platform/theme')).json.isCustom, false);
  assert.equal((await w.a.dir.put('/api/platform/theme', { primary: '#000000' })).status, 403);
  assert.equal((await w.a.dir.get('/api/platform/theme')).status, 403);
  assert.equal((await w.owner.put('/api/platform/theme', { name: 'Platform Hub', primary: '#5b2a6e', splashSeconds: 2 })).status, 200);
  assert.equal((await w.owner.put('/api/platform/theme', { primary: 'purple' })).status, 400);
  const pub = (await client(w.env).get('/api/public/theme')).json;
  assert.equal(pub.theme.name, 'Platform Hub'); assert.equal(pub.theme.primary, '#5b2a6e');
  // a school's own look is not changed by the platform default
  assert.equal((await w.a.dir.get('/api/school/theme')).json.theme.primary, '#14795a');
  assert.equal((await w.owner.call('DELETE', '/api/platform/theme')).json.isCustom, false);
});

test('APPEARANCE: sign-in page fields are validated and reach the public sign-in screen', async () => {
  const w = await world(), d = w.a.dir;
  const photo = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQ==';
  const ok = await d.put('/api/school/theme', { motto: 'God cares', loginTitle: 'Sign in to your Bursar account', loginHighlight: 'Bursar', loginText: 'Fees and receipts.', website: 'https://hill.example.org/', loginImage: photo });
  assert.equal(ok.status, 200); assert.equal(ok.json.theme.loginHighlight, 'Bursar'); assert.equal(ok.json.theme.loginImage, photo);
  const pub = (await client(w.env).get(`/api/public/theme?schoolCode=${w.a.code}`)).json.theme;
  assert.equal(pub.motto, ''); assert.equal(pub.website, ''); assert.equal(pub.loginImage, null);
  const privateSchoolLook = (await d.get('/api/school/theme')).json.theme;
  assert.equal(privateSchoolLook.motto, 'God cares'); assert.equal(privateSchoolLook.website, 'https://hill.example.org/'); assert.equal(privateSchoolLook.loginImage, photo);
  for (const bad of [{ website: 'javascript:alert(1)' }, { website: 'ftp://x.test/a' }, { website: 'https://a.test/"onmouseover=1' }, { website: 'x'.repeat(300) },
    { loginImage: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' }, { loginImage: 'https://evil.test/a.jpg' }, { loginImage: 'data:image/jpeg;base64,' + 'A'.repeat(200001) },
    { motto: 'x'.repeat(41) }, { loginTitle: 'x'.repeat(81) }, { loginHighlight: 'x'.repeat(31) }, { loginText: 'x'.repeat(161) }, { motto: 7 }]) {
    assert.equal((await d.put('/api/school/theme', bad)).status, 400, JSON.stringify(bad).slice(0, 60));
  }
  // a teacher cannot change the sign-in page
  await d.post('/api/school/users', { username: 'teach8', fullName: 'T', role: 'teacher', password: PW });
  const T = client(w.env); await T.login(w.a.code, 'teach8');
  assert.equal((await T.put('/api/school/theme', { motto: 'hacked' })).status, 403);
  // clearing works
  const cleared = await d.put('/api/school/theme', { loginImage: null, website: '' });
  assert.equal(cleared.json.theme.loginImage, null); assert.equal(cleared.json.theme.website, '');
});

test('ACCOUNTS: the Director adds, edits, resets and links accounts within safe limits', async () => {
  const w = await world(), d = w.a.dir;
  // add several kinds of account
  const mk = (u, role, extra = {}) => d.post('/api/school/users', { username: u, fullName: `Person ${u}`, role, password: PW, ...extra });
  for (const [u, r] of [['bursar1', 'bursar'], ['teach1', 'teacher'], ['head1', 'headteacher'], ['sec1', 'secretary']]) assert.equal((await mk(u, r)).status, 201, u);
  assert.equal((await mk('bursar1', 'bursar')).status, 409);                           // duplicate username
  assert.equal((await mk('weak1', 'teacher', { password: 'short' })).status, 400);
  assert.equal((await mk('Bad Name', 'teacher')).status, 400);
  assert.equal((await mk('x1', 'wizard')).status, 400);
  // new accounts must change their password at first sign-in, and can sign in
  const B = client(w.env); const first = await B.login(w.a.code, 'bursar1'); assert.equal(first.status, 200); assert.equal(first.json.mustChangePassword, true);
  // list shows everyone in this school only
  const list = (await d.get('/api/school/users')).json.users;
  assert.ok(list.some((u) => u.username === 'teach1')); assert.ok(!list.some((u) => u.username === 'dirb'));

  // parent login linked to a parent record in one step
  const sid0 = (await d.post('/api/school/classes', { name: 'P1' })).json.id;
  const stu = await d.post('/api/school/students', { firstName: 'Amina', lastName: 'K', gender: 'F', classId: sid0 });
  assert.equal(stu.status, 201);
  const par = await d.post(`/api/school/students/${stu.json.id}/parents`, { fullName: 'Mrs Kato', phone: '0700111222', isPrimary: true });
  const found = (await d.get('/api/school/parents?q=Kato')).json.parents; assert.equal(found.length, 1); assert.match(found[0].children, /Amina/);
  assert.equal((await mk('kato', 'parent', { parentId: par.json.parentId })).status, 201);
  assert.equal(w.env.sqlite.prepare('SELECT user_id FROM parents WHERE id=?').get(par.json.parentId).user_id != null, true);
  assert.equal((await mk('kato2', 'parent', { parentId: par.json.parentId })).status, 409);   // already has a login
  assert.equal((await mk('nolink', 'teacher', { parentId: par.json.parentId })).status, 400); // only parent logins link
  assert.equal((await mk('ghost', 'parent', { parentId: 999999 })).status, 404);
  const P = client(w.env); await P.login(w.a.code, 'kato');
  assert.equal((await P.get('/api/school/family/children')).json.children.length, 1);
  // school B's parents are not visible to school A, and cannot be linked
  const bPar = await w.b.dir.post('/api/school/students', { firstName: 'B', lastName: 'B', gender: 'M' });
  const bp = await w.b.dir.post(`/api/school/students/${bPar.json.id}/parents`, { fullName: 'Mr Beta' });
  assert.equal((await d.get('/api/school/parents?q=Beta')).json.parents.length, 0);
  assert.equal((await mk('xlink', 'parent', { parentId: bp.json.parentId })).status, 404);

  // edit details and role
  const id = (u) => list.find((x) => x.username === u).id;
  const tid = id('teach1');
  assert.equal((await d.call('PATCH', `/api/school/users/${tid}`, { fullName: 'Tess Teacher', phone: '0777', email: 't@s.test', role: 'deputy' })).status, 200);
  const after = (await d.get('/api/school/users')).json.users.find((u) => u.id === tid);
  assert.equal(after.full_name, 'Tess Teacher'); assert.equal(after.role, 'deputy'); assert.equal(after.phone, '0777');
  assert.equal((await d.call('PATCH', `/api/school/users/${tid}`, { role: 'wizard' })).status, 400);
  assert.equal((await d.call('PATCH', `/api/school/users/${tid}`, {})).status, 400);
  assert.equal((await d.call('PATCH', `/api/school/users/${tid}`, { fullName: '' })).status, 400);
  const me = (await d.get('/api/auth/me')).json;
  assert.equal((await d.call('PATCH', `/api/school/users/${me.id}`, { role: 'teacher' })).status, 400); // cannot demote yourself
  assert.equal((await d.call('PATCH', `/api/school/users/${me.id}`, { phone: '0701' })).status, 200);   // can edit own details
  assert.equal((await w.b.dir.call('PATCH', `/api/school/users/${tid}`, { fullName: 'Hijack' })).status, 404); // other school

  // reset password: signs the person out, forces a change, clears lockouts
  const T = client(w.env); await T.login(w.a.code, 'sec1'); assert.equal((await T.get('/api/auth/me')).status, 200);
  const sec = id('sec1');
  assert.equal((await d.post(`/api/school/users/${sec}/reset-password`, { password: 'short' })).status, 400);
  assert.equal((await d.post(`/api/school/users/${sec}/reset-password`, { password: 'Brand-new-pass-77' })).status, 200);
  assert.equal((await T.get('/api/auth/me')).status, 401);
  const re = client(w.env); const rl = await re.post('/api/auth/login', { schoolCode: w.a.code, username: 'sec1', password: 'Brand-new-pass-77' });
  assert.equal(rl.status, 200); assert.equal(rl.json.mustChangePassword, true);
  assert.equal((await d.post(`/api/school/users/${me.id}/reset-password`, { password: 'Brand-new-pass-77' })).status, 400); // own password: use change-password
  assert.equal((await w.b.dir.post(`/api/school/users/${sec}/reset-password`, { password: 'Brand-new-pass-77' })).status, 404);

  // a person with users.manage but a lower rank cannot touch or create higher accounts
  await d.put(`/api/school/users/${id('bursar1')}/permissions`, { grant: ['users.manage'] });
  const Bu = client(w.env); await Bu.login(w.a.code, 'bursar1');
  assert.equal((await Bu.post('/api/school/users', { username: 'mgr', fullName: 'M', role: 'headteacher', password: PW })).status, 403);
  assert.equal((await Bu.call('PATCH', `/api/school/users/${id('head1')}`, { fullName: 'Nope' })).status, 403);
  assert.equal((await Bu.post(`/api/school/users/${id('head1')}/reset-password`, { password: 'Brand-new-pass-77' })).status, 403);
  assert.equal((await Bu.call('PATCH', `/api/school/users/${sec}`, { role: 'headteacher' })).status, 403);
  assert.equal((await Bu.post('/api/school/users', { username: 'tch2', fullName: 'T2', role: 'teacher', password: PW })).status, 201);
  // everything is audited, and no password ever appears in the log
  const logs = w.env.sqlite.prepare("SELECT action, detail_json FROM audit_logs WHERE school_id=? AND action LIKE 'user.%'").all(w.a.id);
  for (const a of ['user.create', 'user.update', 'user.password_reset']) assert.ok(logs.some((l) => l.action === a), a);
  assert.ok(!JSON.stringify(logs).includes('Brand-new-pass-77'));
});

test('EXPENSES: request, approve, reject and reverse post balanced entries and respect roles and cash on hand', async () => {
  const w = await world(), d = w.a.dir, A = await seedAcademics(d);
  const mk = (u, role) => d.post('/api/school/users', { username: u, fullName: `Person ${u}`, role, password: PW });
  await mk('bur1', 'bursar'); await mk('tea1', 'teacher');
  const Bu = client(w.env); await Bu.login(w.a.code, 'bur1'); const T = client(w.env); await T.login(w.a.code, 'tea1');
  const accs = (await d.get('/api/finance/accounts')).json.accounts, util = accs.find((x) => x.code === '5100').id, incomeAcc = accs.find((x) => x.code === '4000').id;
  const body = { expenseAccountId: util, cashbookId: A.cashbookId, amountMinor: 120000, payee: 'UMEME', description: 'Electricity for November', _operationId: 'offline_expense_operation_001' };

  // validation and roles
  assert.equal((await T.post('/api/finance/expenses', body)).status, 403);                                   // teachers cannot request
  assert.equal((await Bu.post('/api/finance/expenses', { ...body, amountMinor: 0 })).status, 400);
  assert.equal((await Bu.post('/api/finance/expenses', { ...body, amountMinor: 12.5 })).status, 400);
  assert.equal((await Bu.post('/api/finance/expenses', { ...body, payee: '' })).status, 400);
  assert.equal((await Bu.post('/api/finance/expenses', { ...body, description: 'x' })).status, 400);
  assert.equal((await Bu.post('/api/finance/expenses', { ...body, expenseDate: '04/12/2026' })).status, 400);
  assert.equal((await Bu.post('/api/finance/expenses', { ...body, expenseAccountId: incomeAcc })).status, 404);   // must be an expense account
  assert.equal((await Bu.post('/api/finance/expenses', { ...body, cashbookId: 99999 })).status, 404);
  const req = await Bu.post('/api/finance/expenses', body); assert.equal(req.status, 201);
  const replayedExpense = await Bu.post('/api/finance/expenses', body);
  assert.equal(replayedExpense.status, 200); assert.equal(replayedExpense.json.id, req.json.id); assert.equal(replayedExpense.json.duplicate, true);
  const id = req.json.id;
  assert.equal((await Bu.get('/api/finance/expenses')).json.pendingCount, 1);
  assert.equal((await Bu.post(`/api/finance/expenses/${id}/approve`)).status, 403);                           // bursar lacks finance.approve
  assert.equal((await T.get('/api/finance/expenses')).status, 403);
  // no money in the cashbook yet
  assert.equal((await d.post(`/api/finance/expenses/${id}/approve`)).status, 409);
  const s1 = (await admit(d, 'Amina', A.classId)).json.id;
  await d.post('/api/finance/charges', { studentId: s1, termId: A.termId, feeItemId: A.feeItemId, amountMinor: 500000 });
  assert.equal((await d.post('/api/finance/receipts', { payerName: 'Parent', method: 'cash', cashbookId: A.cashbookId, allocations: [{ studentId: s1, amountMinor: 500000 }] })).status, 201);

  // someone with approval rights cannot approve their own request unless they are the Director
  await d.put(`/api/school/users/${(await d.get('/api/school/users')).json.users.find((u) => u.username === 'bur1').id}/permissions`, { grant: ['finance.approve'] });
  const Bu2 = client(w.env); await Bu2.login(w.a.code, 'bur1');
  assert.equal((await Bu2.post(`/api/finance/expenses/${id}/approve`)).status, 403);
  const ok = await d.post(`/api/finance/expenses/${id}/approve`); assert.equal(ok.status, 200);
  assert.equal((await d.post(`/api/finance/expenses/${id}/approve`)).status, 409);                            // cannot post twice
  const row = (await d.get('/api/finance/expenses')).json.expenses.find((e) => e.id === id);
  assert.equal(row.status, 'approved'); assert.equal(row.approved_by_name != null, true);
  // books stay balanced; cash fell by the amount; the journal balances
  const tb = (await d.get('/api/finance/trial-balance')).json; assert.equal(tb.balanced, true);
  assert.equal((await d.get(`/api/finance/cashbook/${A.cashbookId}`)).json.balanceMinor, 380000);
  assert.equal(w.env.sqlite.prepare('SELECT COUNT(*) c FROM v_unbalanced_journals').get().c, 0);
  assert.equal(w.env.sqlite.prepare("SELECT COUNT(*) c FROM journals WHERE school_id=? AND source='expense'").get(w.a.id).c, 1);

  // reports
  const ie = (await d.get('/api/finance/reports/income-expenditure')).json;
  assert.equal(ie.totalExpenseMinor, 120000); assert.equal(ie.expenses[0].code, '5100');
  const bs = (await d.get('/api/finance/reports/balance-sheet')).json; assert.equal(bs.balanced, true);
  assert.equal((await d.get('/api/finance/reports/income-expenditure?from=2026-12-31&to=2026-01-01')).status, 400);
  assert.equal((await d.get('/api/finance/reports/balance-sheet?asOf=nonsense')).status, 400);
  const mo = (await d.get('/api/finance/reports/monthly?months=3')).json.months; assert.equal(mo.length, 3);
  assert.equal(mo[2].expenseMinor, 120000);
  assert.equal((await T.get('/api/finance/reports/monthly')).status, 403);

  // reject needs a reason and cannot act twice
  const r2 = (await Bu.post('/api/finance/expenses', { ...body, amountMinor: 5000, payee: 'Shop', description: 'Chalk and dusters', _operationId: 'offline_expense_operation_002' })).json.id;
  assert.equal((await d.post(`/api/finance/expenses/${r2}/reject`, { reason: 'no' })).status, 400);
  assert.equal((await d.post(`/api/finance/expenses/${r2}/reject`, { reason: 'Not in the budget' })).status, 200);
  assert.equal((await d.post(`/api/finance/expenses/${r2}/reject`, { reason: 'Not in the budget' })).status, 409);
  assert.equal((await d.post(`/api/finance/expenses/${r2}/approve`)).status, 409);
  assert.equal((await d.get('/api/finance/expenses?status=rejected')).json.expenses[0].decision_note, 'Not in the budget');

  // reverse an approved expense: cash comes back, books balance, cannot reverse twice
  assert.equal((await d.post(`/api/finance/expenses/${id}/reverse`, { reason: '' })).status, 400);
  assert.equal((await d.post(`/api/finance/expenses/${id}/reverse`, { reason: 'Paid twice by mistake' })).status, 200);
  assert.equal((await d.post(`/api/finance/expenses/${id}/reverse`, { reason: 'Paid twice by mistake' })).status, 409);
  assert.equal((await d.get(`/api/finance/cashbook/${A.cashbookId}`)).json.balanceMinor, 500000);
  assert.equal((await d.get('/api/finance/trial-balance')).json.balanced, true);
  assert.equal((await d.get('/api/finance/reports/income-expenditure')).json.totalExpenseMinor, 0);
  assert.equal((await d.post(`/api/finance/expenses/${r2}/reverse`, { reason: 'Was never paid' })).status, 409);

  // school B cannot see or touch school A's expenses
  assert.equal((await w.b.dir.get('/api/finance/expenses')).json.expenses.length, 0);
  assert.equal((await w.b.dir.post(`/api/finance/expenses/${id}/approve`)).status, 404);
  assert.equal((await w.b.dir.post(`/api/finance/expenses/${id}/reject`, { reason: 'Hijack attempt' })).status, 404);
  const B = await seedAcademics(w.b.dir);
  assert.equal((await w.b.dir.post('/api/finance/expenses', { ...body, expenseAccountId: util, cashbookId: B.cashbookId })).status, 404);  // A's account id is not B's
  const logs = w.env.sqlite.prepare("SELECT action FROM audit_logs WHERE school_id=? AND action LIKE 'expense.%'").all(w.a.id).map((l) => l.action);
  for (const x of ['expense.request', 'expense.approve', 'expense.reject', 'expense.reverse']) assert.ok(logs.includes(x), x);
});

test('MULTI-SCHOOL: the platform owner can recover a locked-out Director of any school, and only that school', async () => {
  const w = await world();
  const idA = (await w.a.dir.get('/api/auth/me')).json.id;
  const list = await w.owner.get(`/api/platform/schools/${w.a.id}/directors`);
  assert.equal(list.status, 200); assert.equal(list.json.directors.length, 1); assert.ok(!JSON.stringify(list.json).includes('hash'));
  assert.equal((await w.a.dir.get(`/api/platform/schools/${w.a.id}/directors`)).status, 403);                       // a school cannot use the platform area
  const mkB = await w.b.dir.post('/api/school/users', { username: 'bursar', fullName: 'B', role: 'bursar', password: PW });
  const mkA = await w.a.dir.post('/api/school/users', { username: 'bursar', fullName: 'A', role: 'bursar', password: PW });
  assert.equal(mkB.status, 201); assert.equal(mkA.status, 201);
  assert.ok(!(await w.a.dir.get('/api/school/users')).json.users.some((u) => u.full_name === 'B'));
  assert.equal((await w.owner.post(`/api/platform/schools/${w.a.id}/directors/${idA}/reset-password`, { password: 'short' })).status, 400);
  assert.equal((await w.owner.post(`/api/platform/schools/${w.b.id}/directors/${idA}/reset-password`, { password: 'Fresh-start-2026' })).status, 404); // A's director is not B's
  assert.equal((await w.owner.post(`/api/platform/schools/${w.a.id}/directors/${idA}/reset-password`, { password: 'Fresh-start-2026' })).status, 200);
  assert.equal((await w.a.dir.get('/api/auth/me')).status, 401);                                                    // signed out everywhere
  const re = client(w.env), r = await re.post('/api/auth/login', { schoolCode: w.a.code, username: 'dira', password: 'Fresh-start-2026' });
  assert.equal(r.status, 200); assert.equal(r.json.mustChangePassword, true);
  // two schools can reuse the same usernames and see only their own data
});


test('SUPPORT DESK: staff can create and track school-scoped requests; only school managers can respond', async () => {
  const w = await world(), a = w.a.dir, b = w.b.dir;
  const created = await a.post('/api/school/support/tickets', { category: 'technical', subject: 'Receipt screen is slow', message: 'The receipt screen takes too long to open after I click it.' });
  assert.equal(created.status, 201);
  const id = created.json.id;
  assert.equal((await a.get('/api/school/support/tickets')).json.tickets.length, 1);
  assert.equal((await b.get('/api/school/support/tickets')).json.tickets.length, 0);
  assert.equal((await a.post('/api/school/support/tickets', { subject: 'Bad', message: 'Short' })).status, 400);
  const staff = await a.post('/api/school/users', { username: 'supportstaff', fullName: 'Support Staff', role: 'teacher', password: PW });
  assert.equal(staff.status, 201);
  const teacher = client(w.env); await teacher.login(w.a.code, 'supportstaff');
  assert.equal((await teacher.get('/api/school/support/tickets')).json.tickets.length, 0);
  assert.equal((await teacher.patch('/api/school/support/tickets/'+id, { status: 'resolved' })).status, 403);
  assert.equal((await b.patch('/api/school/support/tickets/'+id, { status: 'resolved' })).status, 404);
  assert.equal((await a.patch('/api/school/support/tickets/'+id, { status: 'in_progress', response: 'We are checking this issue.' })).status, 200);
  const updated = (await a.get('/api/school/support/tickets')).json.tickets[0];
  assert.equal(updated.status, 'in_progress'); assert.equal(updated.staff_response, 'We are checking this issue.');
  assert.ok(w.env.sqlite.prepare("SELECT COUNT(*) n FROM audit_logs WHERE school_id=? AND action='support.ticket.create'").get(w.a.id).n >= 1);
});


test('HELP ASSISTANT: uses the configured AI binding without exposing school records', async () => {
  const w = await world();
  const noBinding = await w.a.dir.post('/api/school/support/assistant', { message: 'How do I issue a receipt?' });
  assert.equal(noBinding.status, 503);
  let seenModel = '', seenMessages = [];
  w.env.AI = { run: async (model, input) => { seenModel=model; seenMessages=input.messages; return { response: 'Open New receipt, enter the payer and allocate the payment.' }; } };
  const answer = await w.a.dir.post('/api/school/support/assistant', { message: 'How do I issue a receipt?' });
  assert.equal(answer.status, 200);
  assert.match(answer.json.answer, /New receipt/);
  assert.match(seenModel, /llama/);
  assert.equal(seenMessages.length, 2);
  assert.match(seenMessages[0].content, /no access to private student/);
  assert.equal((await w.a.dir.post('/api/school/support/assistant', { message: 'x'.repeat(1001) })).status, 400);
});


test('ATTENDANCE: daily registers are tenant-scoped, validated, repeatable and teacher-assignment restricted', async () => {
  const w = await world(), A = await seedAcademics(w.a.dir), B = await seedAcademics(w.b.dir);
  const one = (await admit(w.a.dir, 'Amina', A.classId)).json.id;
  const two = (await admit(w.a.dir, 'Brian', A.classId)).json.id;
  const otherSchoolStudent = (await admit(w.b.dir, 'Beatrice', B.classId)).json.id;
  const day = '2026-12-14';

  assert.equal((await w.a.dir.get('/api/school/attendance?classId='+A.classId+'&day='+day)).status, 200);
  const empty = await w.a.dir.get('/api/school/attendance?classId='+A.classId+'&day='+day);
  assert.equal(empty.json.students.length, 2);
  assert.ok(empty.json.students.every(x => x.status === null));
  assert.equal((await w.a.dir.get('/api/school/attendance?classId='+B.classId+'&day='+day)).status, 404);
  assert.equal((await w.a.dir.get('/api/school/attendance?classId='+A.classId+'&day=14-12-2026')).status, 400);

  const saved = await w.a.dir.post('/api/school/attendance/bulk', {
    classId: A.classId, day,
    records: [{studentId:one,status:'present'},{studentId:two,status:'late'}]
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.saved, 2);
  const duplicate = await w.a.dir.post('/api/school/attendance/bulk', {
    classId: A.classId, day,
    records: [{studentId:one,status:'absent'},{studentId:two,status:'excused'}]
  });
  assert.equal(duplicate.status, 200);
  assert.equal(w.env.sqlite.prepare('SELECT COUNT(*) c FROM attendance WHERE school_id=? AND day=?').get(w.a.id,day).c, 2);
  assert.equal(w.env.sqlite.prepare('SELECT status FROM attendance WHERE school_id=? AND student_id=? AND day=?').get(w.a.id,one,day).status, 'absent');

  assert.equal((await w.a.dir.post('/api/school/attendance/bulk', {
    classId:A.classId,day,records:[{studentId:otherSchoolStudent,status:'present'}]
  })).status, 404);
  assert.equal((await w.a.dir.post('/api/school/attendance/bulk', {
    classId:A.classId,day,records:[{studentId:one,status:'unknown'}]
  })).status, 400);
  assert.equal((await w.a.dir.post('/api/school/attendance/bulk', {
    classId:A.classId,day,records:[{studentId:one,status:'present'},{studentId:one,status:'late'}]
  })).status, 400);
  assert.equal((await w.b.dir.get('/api/school/attendance?classId='+A.classId+'&day='+day)).status, 404);

  assert.equal((await w.a.dir.post('/api/school/users', {
    username:'teacherattendance',fullName:'Teacher Attendance',role:'teacher',password:PW
  })).status,201);
  const teacher=client(w.env); await teacher.login(w.a.code,'teacherattendance');
  assert.equal((await teacher.post('/api/school/attendance/bulk',{
    classId:A.classId,day,records:[{studentId:one,status:'present'}]
  })).status,403);
  const teacherId=w.env.sqlite.prepare("SELECT id FROM users WHERE school_id=? AND username='teacherattendance'").get(w.a.id).id;
  w.env.sqlite.prepare('INSERT INTO teacher_assignments (school_id,teacher_user_id,class_id,is_class_teacher) VALUES (?,?,?,1)')
    .run(w.a.id,teacherId,A.classId);
  assert.equal((await teacher.post('/api/school/attendance/bulk',{
    classId:A.classId,day,records:[{studentId:one,status:'present'}]
  })).status,200);
  assert.equal((await teacher.get('/api/school/attendance?classId='+B.classId+'&day='+day)).status,404);
});


test('MARKS: assessments and scores are tenant-scoped, validated and restricted to teacher assignments', async () => {
  const w = await world(), A = await seedAcademics(w.a.dir), B = await seedAcademics(w.b.dir);
  const student = (await admit(w.a.dir,'Amina',A.classId)).json.id;
  const otherStudent = (await admit(w.b.dir,'Brian',B.classId)).json.id;
  const subject = await w.a.dir.post('/api/school/academic/subjects',{name:'Mathematics',code:'MTC'});
  const otherSubject = await w.b.dir.post('/api/school/academic/subjects',{name:'Mathematics',code:'MTC'});
  assert.equal(subject.status,201);
  const assessment = await w.a.dir.post('/api/school/academic/assessments',{
    classId:A.classId,termId:A.termId,subjectId:subject.json.id,name:'Mid-term',maxScore:100,weight:1
  });
  assert.equal(assessment.status,201);
  assert.equal((await w.a.dir.get('/api/school/academic/assessments?classId='+B.classId)).status,200);
  assert.equal((await w.a.dir.get('/api/school/academic/assessments/'+assessment.json.id+'/marks')).json.students.length,1);
  assert.equal((await w.b.dir.get('/api/school/academic/assessments/'+assessment.json.id+'/marks')).status,404);
  assert.equal((await w.a.dir.post('/api/school/academic/assessments',{
    classId:A.classId,termId:A.termId,subjectId:otherSubject.json.id,name:'Wrong school',maxScore:100
  })).status,404);
  assert.equal((await w.a.dir.post('/api/school/academic/assessments/'+assessment.json.id+'/marks',{
    records:[{studentId:student,score:101}]
  })).status,400);
  const saved=await w.a.dir.post('/api/school/academic/assessments/'+assessment.json.id+'/marks',{
    records:[{studentId:student,score:82.5}]
  });
  assert.equal(saved.status,200);
  assert.equal(saved.json.saved,1);
  assert.equal((await w.a.dir.get('/api/school/academic/assessments/'+assessment.json.id+'/marks')).json.students[0].score,82.5);
  assert.equal((await w.a.dir.post('/api/school/academic/assessments/'+assessment.json.id+'/marks',{
    records:[{studentId:otherStudent,score:50}]
  })).status,404);
  assert.equal((await w.a.dir.post('/api/school/users',{
    username:'marksteacher',fullName:'Marks Teacher',role:'teacher',password:PW
  })).status,201);
  const teacher=client(w.env); await teacher.login(w.a.code,'marksteacher');
  assert.equal((await teacher.post('/api/school/academic/assessments',{
    classId:A.classId,termId:A.termId,subjectId:subject.json.id,name:'Quiz',maxScore:20
  })).status,403);
  const teacherId=w.env.sqlite.prepare("SELECT id FROM users WHERE school_id=? AND username='marksteacher'").get(w.a.id).id;
  w.env.sqlite.prepare('INSERT INTO teacher_assignments (school_id,teacher_user_id,class_id,subject_id) VALUES (?,?,?,?)')
    .run(w.a.id,teacherId,A.classId,subject.json.id);
  const teacherAssessment=await teacher.post('/api/school/academic/assessments',{
    classId:A.classId,termId:A.termId,subjectId:subject.json.id,name:'Quiz',maxScore:20
  });
  assert.equal(teacherAssessment.status,201);
});


test('REPORT CARDS: weighted subject results generate and publish within the school', async () => {
  const w=await world(), A=await seedAcademics(w.a.dir), B=await seedAcademics(w.b.dir);
  const student=(await admit(w.a.dir,'Amina',A.classId)).json.id;
  const subject=(await w.a.dir.post('/api/school/academic/subjects',{name:'English'})).json.id;
  const assessment=(await w.a.dir.post('/api/school/academic/assessments',{
    classId:A.classId,termId:A.termId,subjectId:subject,name:'End term',maxScore:100,weight:1
  })).json.id;
  assert.equal((await w.a.dir.post('/api/school/academic/assessments/'+assessment+'/marks',{records:[{studentId:student,score:85}]})).status,200);
  const scale=await w.a.dir.post('/api/school/academic/grading-scales',{name:'School scale',bands:[
    {minScore:80,maxScore:100,grade:'A',points:1,remark:'Excellent'},
    {minScore:0,maxScore:79.99,grade:'B',points:2,remark:'Good'}
  ]});
  assert.equal(scale.status,201);
  assert.equal((await w.a.dir.post('/api/school/academic/report-cards/generate',{classId:A.classId,termId:A.termId,scaleId:scale.json.id})).json.generated,1);
  const list=await w.a.dir.get('/api/school/academic/report-cards?classId='+A.classId+'&termId='+A.termId);
  assert.equal(list.status,200);
  assert.equal(list.json.reportCards[0].summary.overallGrade,'A');
  const cardId=list.json.reportCards[0].id;
  assert.equal((await w.b.dir.post('/api/school/academic/report-cards/'+cardId+'/publish',{})).status,404);
  assert.equal((await w.a.dir.post('/api/school/academic/report-cards/'+cardId+'/publish',{})).status,200);
  assert.equal((await w.a.dir.get('/api/school/academic/report-cards?classId='+B.classId+'&termId='+A.termId)).status,404);
  assert.equal((await w.a.dir.post('/api/school/academic/grading-scales',{name:'Bad scale',bands:[
    {minScore:0,maxScore:60,grade:'C'},{minScore:50,maxScore:100,grade:'A'}
  ]})).status,400);
});


test('TIMETABLE: class schedules are tenant-scoped and reject class or teacher clashes', async () => {
  const w=await world(), A=await seedAcademics(w.a.dir), B=await seedAcademics(w.b.dir);
  const subject=(await w.a.dir.post('/api/school/academic/subjects',{name:'Mathematics',code:'MATH'}));
  assert.equal(subject.status,201);
  const teacherCreate=await w.a.dir.post('/api/school/users',{username:'teachertime',fullName:'Teacher Time',role:'teacher',password:PW});
  assert.equal(teacherCreate.status,201);
  const teacherId=teacherCreate.json.id;
  assert.equal((await w.a.dir.post('/api/school/teacher-assignments',{teacherUserId:teacherId,classId:A.classId,subjectId:subject.json.id})).status,201);
  const lesson={classId:A.classId,subjectId:subject.json.id,teacherUserId:teacherId,weekday:1,startsAt:'08:00',endsAt:'08:40',room:'Room 1',termId:A.termId};
  const created=await w.a.dir.post('/api/school/timetable',lesson);
  assert.equal(created.status,201);
  const list=await w.a.dir.get('/api/school/timetable?classId='+A.classId+'&weekday=1');
  assert.equal(list.status,200);assert.equal(list.json.entries.length,1);
  assert.equal(list.json.entries[0].teacher_name,'Teacher Time');
  assert.equal((await w.a.dir.post('/api/school/timetable',{...lesson,startsAt:'08:30',endsAt:'09:00'})).status,409);
  assert.equal((await w.b.dir.get('/api/school/timetable')).json.entries.length,0);
  assert.equal((await w.b.dir.post('/api/school/timetable',{...lesson,classId:A.classId})).status,404);
  assert.equal((await w.a.dir.call('DELETE','/api/school/timetable/'+created.json.id)).status,200);
  assert.equal((await w.a.dir.get('/api/school/timetable')).json.entries.length,0);
});


test('LIBRARY, INVENTORY AND TRANSPORT: stock, circulation and vehicle capacity stay school-scoped', async () => {
  const w=await world(), A=await seedAcademics(w.a.dir), B=await seedAcademics(w.b.dir);
  const student=(await admit(w.a.dir,'Mariam',A.classId)).json.id;
  const book=await w.a.dir.post('/api/school/library/books',{title:'Primary Mathematics',author:'School Library',totalCopies:1});
  assert.equal(book.status,201);
  const loan=await w.a.dir.post('/api/school/library/loans',{bookId:book.json.id,studentId:student,issuedOn:'2026-03-01',dueOn:'2026-03-14'});
  assert.equal(loan.status,201);
  assert.equal((await w.a.dir.post('/api/school/library/loans',{bookId:book.json.id,studentId:student,issuedOn:'2026-03-02',dueOn:'2026-03-15'})).status,409);
  assert.equal((await w.b.dir.get('/api/school/library/books')).json.books.length,0);
  assert.equal((await w.a.dir.post('/api/school/library/loans/'+loan.json.id+'/return',{returnedOn:'2026-03-10'})).status,200);
  assert.equal((await w.a.dir.get('/api/school/library/books')).json.books[0].available_copies,1);

  const item=await w.a.dir.post('/api/school/inventory/items',{name:'Exercise books',sku:'EX-01',unit:'ream',reorderLevel:2});
  assert.equal(item.status,201);
  assert.equal((await w.a.dir.post('/api/school/inventory/movements',{itemId:item.json.id,direction:'in',quantity:10,reason:'Opening stock'})).status,201);
  assert.equal((await w.a.dir.post('/api/school/inventory/movements',{itemId:item.json.id,direction:'out',quantity:11,reason:'Issue'})).status,409);
  assert.equal((await w.a.dir.get('/api/school/inventory/items')).json.items[0].quantity_on_hand,10);
  assert.equal((await w.b.dir.get('/api/school/inventory/items')).json.items.length,0);

  const route=await w.a.dir.post('/api/school/transport/routes',{name:'Town Route',pickupPoints:'Market, Main Road',fareMinor:50000});
  assert.equal(route.status,201);
  const vehicle=await w.a.dir.post('/api/school/transport/vehicles',{registrationNo:'UAX 123A',capacity:1});
  assert.equal(vehicle.status,201);
  const assignment=await w.a.dir.post('/api/school/transport/assignments',{studentId:student,routeId:route.json.id,vehicleId:vehicle.json.id,startsOn:'2026-03-01',pickupPoint:'Market'});
  assert.equal(assignment.status,201);
  const second=(await admit(w.a.dir,'Peter',A.classId)).json.id;
  assert.equal((await w.a.dir.post('/api/school/transport/assignments',{studentId:second,routeId:route.json.id,vehicleId:vehicle.json.id,startsOn:'2026-03-01'})).status,409);
  assert.equal((await w.b.dir.post('/api/school/transport/assignments',{studentId:student,routeId:route.json.id,startsOn:'2026-03-01'})).status,404);
  assert.equal((await w.a.dir.get('/api/school/transport/assignments')).json.assignments.length,1);
});


test('ANNOUNCEMENTS AND NOTIFICATIONS: audience filtering and per-user read state are enforced', async () => {
  const w=await world();
  const parentCreate=await w.a.dir.post('/api/school/users',{username:'parentnotice',fullName:'Parent Notice',role:'parent',password:PW});
  assert.equal(parentCreate.status,201);
  const parent=client(w.env);assert.equal((await parent.login(w.a.code,'parentnotice')).status,200);
  const created=await w.a.dir.post('/api/school/announcements',{title:'Parents meeting',body:'Meeting is on Friday.',audience:'parents'});
  assert.equal(created.status,201);
  assert.equal((await w.a.dir.get('/api/school/announcements')).json.announcements.length,0);
  const parentAnnouncements=await parent.get('/api/school/announcements');
  assert.equal(parentAnnouncements.json.announcements.length,1);
  const inbox=await parent.get('/api/school/notifications');
  assert.equal(inbox.json.unread,1);
  const noticeId=inbox.json.notifications[0].id;
  assert.equal((await parent.post('/api/school/notifications/'+noticeId+'/read',{})).status,200);
  assert.equal((await parent.get('/api/school/notifications')).json.unread,0);
  assert.equal((await w.b.dir.get('/api/school/announcements')).json.announcements.length,0);
  assert.equal((await w.b.dir.get('/api/school/notifications')).json.notifications.length,0);
});


test('SCHOOL CALENDAR: events respect audience and school boundaries', async () => {
  const w=await world();
  const parentCreate=await w.a.dir.post('/api/school/users',{username:'parentcalendar',fullName:'Parent Calendar',role:'parent',password:PW});
  assert.equal(parentCreate.status,201);
  const parent=client(w.env);assert.equal((await parent.login(w.a.code,'parentcalendar')).status,200);
  const event=await w.a.dir.post('/api/school/calendar/events',{title:'Parents conference',startsAt:'2026-04-10T09:00',endsAt:'2026-04-10T11:00',location:'School hall',audience:'parents'});
  assert.equal(event.status,201);
  assert.equal((await w.a.dir.get('/api/school/calendar/events')).json.events.length,0);
  assert.equal((await parent.get('/api/school/calendar/events')).json.events.length,1);
  assert.equal((await w.b.dir.get('/api/school/calendar/events')).json.events.length,0);
  assert.equal((await w.a.dir.post('/api/school/calendar/events',{title:'Invalid',startsAt:'2026-04-10T11:00',endsAt:'2026-04-10T09:00'})).status,400);
});


test('CSV EXPORTS: exports are school-authenticated and date ranges are validated', async () => {
  const w=await world(), A=await seedAcademics(w.a.dir);
  const student=(await admit(w.a.dir,'Export',A.classId)).json.id;
  const attendance=await w.a.dir.post('/api/school/attendance/bulk',{classId:A.classId,day:'2026-03-02',records:[{studentId:student,status:'present'}]});
  assert.equal(attendance.status,200);
  const students=await w.a.dir.get('/api/school/exports/students.csv');
  assert.equal(students.status,200);
  assert.match(students.headers.get('content-type'),/text\/csv/);
  assert.match(students.headers.get('content-disposition'),/acadex-students\.csv/);
  const register=await w.a.dir.get('/api/school/exports/attendance.csv?from=2026-03-01&to=2026-03-31');
  assert.equal(register.status,200);
  assert.match(register.headers.get('content-disposition'),/acadex-attendance\.csv/);
  assert.equal((await w.a.dir.get('/api/school/exports/attendance.csv?from=bad&to=2026-03-31')).status,400);
  assert.equal((await w.b.dir.get('/api/school/exports/students.csv')).status,200);
  const teacherCreate=await w.a.dir.post('/api/school/users',{username:'exportteacher',fullName:'Export Teacher',role:'teacher',password:PW});
  assert.equal(teacherCreate.status,201);
  const teacher=client(w.env);await teacher.login(w.a.code,'exportteacher');
  assert.equal((await teacher.get('/api/school/exports/finance.csv?from=2026-03-01&to=2026-03-31')).status,403);
});


test('SCHEDULED SUBSCRIPTION REMINDERS: cron retries do not duplicate Director notices', async () => {
  const w=await world();
  const sub=w.env.sqlite.prepare("SELECT id,school_id FROM subscriptions WHERE school_id=? ORDER BY id DESC LIMIT 1").get(w.a.id);
  w.env.sqlite.prepare("UPDATE subscriptions SET expires_on=date('now','+10 days'),status='active' WHERE id=?").run(sub.id);
  await worker.scheduled({},w.env);
  await worker.scheduled({},w.env);
  let rows=w.env.sqlite.prepare("SELECT COUNT(*) n FROM notifications WHERE school_id=? AND user_id=(SELECT id FROM users WHERE school_id=? AND username='dira') AND title='Subscription renewal due'").get(w.a.id,w.a.id);
  assert.equal(rows.n,1);
  w.env.sqlite.prepare("UPDATE subscriptions SET expires_on=date('now','-1 day'),status='grace' WHERE id=?").run(sub.id);
  await worker.scheduled({},w.env);
  await worker.scheduled({},w.env);
  rows=w.env.sqlite.prepare("SELECT COUNT(*) n FROM notifications WHERE school_id=? AND user_id=(SELECT id FROM users WHERE school_id=? AND username='dira') AND title='Subscription in grace period'").get(w.a.id,w.a.id);
  assert.equal(rows.n,1);
});


test('SPECIALIST ROLES: specialist staff receive only their assigned module permissions', async () => {
  const w = await world(), d = w.a.dir;
  const roles = [
    ['lib1','librarian'], ['store1','storekeeper'], ['acct1','accountant'],
    ['trans1','transport_officer'], ['nurse1','school_nurse'], ['support1','support_staff'],
  ];
  for (const [username, role] of roles) {
    const created = await d.post('/api/school/users', { username, fullName: username, role, password: PW });
    assert.equal(created.status, 201, role);
  }
  const login = async (username) => { const c = client(w.env); assert.equal((await c.login(w.a.code, username)).status, 200); return c; };

  const librarian = await login('lib1');
  assert.equal((await librarian.get('/api/school/library/books')).status, 200);
  assert.equal((await librarian.post('/api/school/library/books', { title: 'Reading Book', totalCopies: 2 })).status, 201);
  assert.equal((await librarian.get('/api/finance/accounts')).status, 403);

  const storekeeper = await login('store1');
  assert.equal((await storekeeper.get('/api/school/inventory/items')).status, 200);
  assert.equal((await storekeeper.post('/api/school/inventory/items', { name: 'Exercise books' })).status, 201);
  assert.equal((await storekeeper.get('/api/school/library/books')).status, 403);

  const accountant = await login('acct1');
  assert.equal((await accountant.get('/api/finance/accounts')).status, 200);
  assert.equal((await accountant.post('/api/finance/receipts', {})).status, 403);
  assert.equal((await accountant.post('/api/finance/expenses', {})).status, 403);

  const transport = await login('trans1');
  assert.equal((await transport.get('/api/school/transport/routes')).status, 200);
  assert.equal((await transport.post('/api/school/transport/routes', { name: 'North Route' })).status, 201);
  assert.equal((await transport.get('/api/finance/accounts')).status, 403);

  const nurse = await login('nurse1');
  assert.equal((await nurse.get('/api/school/students')).status, 200);
  assert.equal((await nurse.get('/api/finance/accounts')).status, 403);
  assert.equal((await nurse.get('/api/school/library/books')).status, 403);

  const support = await login('support1');
  assert.equal((await support.get('/api/school/students')).status, 403);
  assert.equal((await support.get('/api/school/library/books')).status, 403);
  assert.equal((await support.get('/api/finance/accounts')).status, 403);
});
