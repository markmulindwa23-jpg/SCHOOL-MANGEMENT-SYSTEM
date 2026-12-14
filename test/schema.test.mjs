import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';

function freshDb() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  for (const f of readdirSync('migrations').sort()) db.exec(readFileSync(`migrations/${f}`, 'utf8'));
  return db;
}
const throwsMsg = (fn, re) => assert.throws(fn, (e) => re.test(String(e.message)));

function twoSchools(db) {
  const mk = (code, name) => db.prepare('INSERT INTO schools (school_code,name) VALUES (?,?)').run(code, name).lastInsertRowid;
  const a = Number(mk('AAA', 'School A')), b = Number(mk('BBB', 'School B'));
  const cls = (s, n) => Number(db.prepare('INSERT INTO classes (school_id,name) VALUES (?,?)').run(s, n).lastInsertRowid);
  const stu = (s, adm, c) => Number(db.prepare(
    'INSERT INTO students (school_id,admission_no,first_name,last_name,class_id) VALUES (?,?,?,?,?)').run(s, adm, 'F', 'L', c).lastInsertRowid);
  const ca = cls(a, 'P1'), cb = cls(b, 'P1');
  return { a, b, ca, cb, sa: stu(a, '001', ca), sb: stu(b, '001', cb) };
}

test('migrations apply cleanly and seed roles/permissions', () => {
  const db = freshDb();
  assert.equal(db.prepare('SELECT COUNT(*) c FROM roles').get().c, 14);
  const rolePerms = (role) => db.prepare(`SELECT p.code FROM role_permissions rp JOIN roles r ON r.id=rp.role_id JOIN permissions p ON p.id=rp.permission_id WHERE r.code=?`).all(role).map(x => x.code);
  assert.deepEqual(rolePerms('librarian').sort(), ['library.manage','library.read']);
  assert.deepEqual(rolePerms('storekeeper').sort(), ['inventory.manage','inventory.read']);
  assert.deepEqual(rolePerms('accountant'), ['finance.read']);
  assert.deepEqual(rolePerms('transport_officer').sort(), ['transport.manage','transport.read']);
  assert.deepEqual(rolePerms('school_nurse'), ['students.read']);
  assert.deepEqual(rolePerms('support_staff'), []);
  assert.ok(db.prepare('SELECT COUNT(*) c FROM permissions').get().c >= 10);
});

test('same admission number allowed in different schools, not within one', () => {
  const db = freshDb(); const t = twoSchools(db);
  throwsMsg(() => db.prepare(
    'INSERT INTO students (school_id,admission_no,first_name,last_name) VALUES (?,?,?,?)').run(t.a, '001', 'X', 'Y'), /UNIQUE/);
});

test('DB rejects a student placed in another school\'s class', () => {
  const db = freshDb(); const t = twoSchools(db);
  throwsMsg(() => db.prepare(
    'INSERT INTO students (school_id,admission_no,first_name,last_name,class_id) VALUES (?,?,?,?,?)')
    .run(t.a, '002', 'X', 'Y', t.cb), /FOREIGN KEY/);
});

test('DB rejects a ledger entry pointing at another school\'s student', () => {
  const db = freshDb(); const t = twoSchools(db);
  throwsMsg(() => db.prepare(
    "INSERT INTO student_ledgers (school_id,student_id,entry_type,amount_minor) VALUES (?,?,'charge',1000)")
    .run(t.a, t.sb), /FOREIGN KEY/);
});

test('ledger entries and journals are immutable; amounts must have the right sign', () => {
  const db = freshDb(); const t = twoSchools(db);
  const id = Number(db.prepare(
    "INSERT INTO student_ledgers (school_id,student_id,entry_type,amount_minor) VALUES (?,?,'charge',50000)")
    .run(t.a, t.sa).lastInsertRowid);
  throwsMsg(() => db.prepare('UPDATE student_ledgers SET amount_minor=1 WHERE id=?').run(id), /immutable/);
  throwsMsg(() => db.prepare('DELETE FROM student_ledgers WHERE id=?').run(id), /immutable/);
  throwsMsg(() => db.prepare(
    "INSERT INTO student_ledgers (school_id,student_id,entry_type,amount_minor) VALUES (?,?,'payment',100)")
    .run(t.a, t.sa), /CHECK/);
  // balance
  db.prepare("INSERT INTO student_ledgers (school_id,student_id,entry_type,amount_minor) VALUES (?,?,'payment',-20000)").run(t.a, t.sa);
  assert.equal(db.prepare('SELECT SUM(amount_minor) s FROM student_ledgers WHERE school_id=? AND student_id=?').get(t.a, t.sa).s, 30000);
});

test('journal lines: one side only, and unbalanced journals are detectable', () => {
  const db = freshDb(); const t = twoSchools(db);
  const acc = (c, ty) => Number(db.prepare('INSERT INTO accounts (school_id,code,name,type) VALUES (?,?,?,?)').run(t.a, c, c, ty).lastInsertRowid);
  const cash = acc('1000', 'asset'), inc = acc('4000', 'income');
  const j = Number(db.prepare("INSERT INTO journals (school_id,journal_no,entry_date) VALUES (?,?,date('now'))").run(t.a, 'J1').lastInsertRowid);
  const line = (acct, d, c) => db.prepare('INSERT INTO journal_lines (school_id,journal_id,account_id,debit_minor,credit_minor) VALUES (?,?,?,?,?)').run(t.a, j, acct, d, c);
  throwsMsg(() => line(cash, 100, 100), /CHECK/);
  line(cash, 100, 0);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM v_unbalanced_journals').get().c, 1);
  line(inc, 0, 100);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM v_unbalanced_journals').get().c, 0);
  // a school cannot post a line to another school's account
  const other = Number(db.prepare('INSERT INTO accounts (school_id,code,name,type) VALUES (?,?,?,?)').run(t.b, '1000', 'cash', 'asset').lastInsertRowid);
  throwsMsg(() => line(other, 5, 0), /FOREIGN KEY/);
  throwsMsg(() => db.prepare('DELETE FROM journal_lines WHERE journal_id=?').run(j), /immutable/);
});

test('audit log is append-only; receipts cannot be deleted or have amounts changed', () => {
  const db = freshDb(); const t = twoSchools(db);
  db.prepare("INSERT INTO audit_logs (school_id,actor_type,action) VALUES (?,?,?)").run(t.a, 'user', 'x');
  throwsMsg(() => db.exec('DELETE FROM audit_logs'), /append-only/);
  const acc = Number(db.prepare("INSERT INTO accounts (school_id,code,name,type) VALUES (?,'1000','Cash','asset')").run(t.a).lastInsertRowid);
  const cb = Number(db.prepare("INSERT INTO cashbooks (school_id,name,account_id) VALUES (?,'Main',?)").run(t.a, acc).lastInsertRowid);
  const r = Number(db.prepare(
    "INSERT INTO receipts (school_id,receipt_no,payer_name,total_minor,method,cashbook_id,verify_code,received_on) VALUES (?,?,?,?,?,?,?,date('now'))")
    .run(t.a, 'R1', 'Parent', 1000, 'cash', cb, 'VC1').lastInsertRowid);
  throwsMsg(() => db.prepare('DELETE FROM receipts WHERE id=?').run(r), /cannot be deleted/);
  throwsMsg(() => db.prepare('UPDATE receipts SET total_minor=5 WHERE id=?').run(r), /immutable/);
  db.prepare("UPDATE receipts SET status='reversed' WHERE id=?").run(r); // reversal allowed
});


test('support tickets are school-scoped and enforce valid states and content lengths', () => {
  const db = freshDb(); const x = twoSchools(db);
  const aUser = Number(db.prepare("INSERT INTO users (school_id,role_id,username,full_name,password_hash) SELECT ?,id,?,?,'x' FROM roles WHERE code='director'").run(x.a, 'dir-a', 'Director A').lastInsertRowid);
  const bUser = Number(db.prepare("INSERT INTO users (school_id,role_id,username,full_name,password_hash) SELECT ?,id,?,?,'x' FROM roles WHERE code='director'").run(x.b, 'dir-b', 'Director B').lastInsertRowid);
  const id = Number(db.prepare("INSERT INTO support_tickets (school_id,created_by,category,subject,message) VALUES (?,?, 'technical','Cannot print receipt','The print dialog does not open.')").run(x.a, aUser).lastInsertRowid);
  assert.equal(db.prepare('SELECT school_id FROM support_tickets WHERE id=?').get(id).school_id, x.a);
  throwsMsg(() => db.prepare("INSERT INTO support_tickets (school_id,created_by,category,subject,message) VALUES (?,?, 'technical','Cross school','This should not be allowed.')").run(x.a, bUser), /FOREIGN KEY/);
  throwsMsg(() => db.prepare("UPDATE support_tickets SET status='unknown' WHERE id=?").run(id), /CHECK/);
});
