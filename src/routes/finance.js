import { Hono } from 'hono';
import { authenticate, requireSchool, need, ip } from '../middleware.js';
import { audit } from '../lib/db.js';
import { verifyCode } from '../lib/crypto.js';
import { ledgerFor } from './school.js';

export const finance = new Hono();
finance.use('*', authenticate, requireSchool);
const sid = (c) => c.get('auth').schoolId;
const posInt = (n) => Number.isInteger(n) && n > 0;

async function nextNo(db, schoolId, key, prefix) {
  const r = await db.prepare(
    'INSERT INTO app_settings (school_id,key,value) VALUES (?,?,\'1\') ON CONFLICT(school_id,key) DO UPDATE SET value=CAST(value AS INTEGER)+1 RETURNING value').bind(schoolId, key).first();
  return `${prefix}-${new Date().getFullYear()}-${String(r.value).padStart(5, '0')}`;
}
// SQL fragments that resolve ids inside one atomic batch (no race between steps).
const J = 'SELECT id FROM journals WHERE school_id=? AND journal_no=?';

finance.get('/cashbooks', need('finance.read'), async (c) =>
  c.json({ cashbooks: (await c.env.DB.prepare('SELECT id,name FROM cashbooks WHERE school_id=?').bind(sid(c)).all()).results }));
finance.get('/accounts', need('finance.read'), async (c) =>
  c.json({ accounts: (await c.env.DB.prepare('SELECT id,code,name,type FROM accounts WHERE school_id=? ORDER BY code').bind(sid(c)).all()).results }));

finance.get('/students/:id/ledger', need('finance.read'), async (c) => {
  const id = Number(c.req.param('id'));
  const ok = await c.env.DB.prepare('SELECT first_name,last_name,admission_no FROM students WHERE id=? AND school_id=?').bind(id, sid(c)).first();
  if (!ok) return c.json({ error: 'Student not found' }, 404);
  return c.json({ student: ok, ...(await ledgerFor(c.env.DB, sid(c), id)) });
});

// Charge a fee to a student: ledger entry + balanced journal (Dr Fees Receivable, Cr Income).
async function chargeStudent(db, s, uid, ip_, p) {
  if (!posInt(p.amountMinor)) return { status: 400, error: 'amountMinor must be a positive whole number' };
  const st = await db.prepare('SELECT id FROM students WHERE id=? AND school_id=?').bind(Number(p.studentId), s).first();
  const fi = await db.prepare('SELECT id,income_account_id FROM fee_items WHERE id=? AND school_id=?').bind(Number(p.feeItemId), s).first();
  const term = await db.prepare('SELECT id FROM academic_terms WHERE id=? AND school_id=?').bind(Number(p.termId), s).first();
  if (!st || !fi || !term) return { status: 404, error: 'Student, fee item or term not found' };
  const dup = await db.prepare('SELECT 1 FROM fee_charges WHERE school_id=? AND student_id=? AND term_id=? AND fee_item_id=?').bind(s, st.id, term.id, fi.id).first();
  if (dup) return { status: 409, error: 'This fee has already been charged for the term' };
  const no = await nextNo(db, s, 'journal_seq', 'JV');
  const desc = p.description || 'Fee charge';
  await db.batch([
    db.prepare("INSERT INTO journals (school_id,journal_no,entry_date,memo,source,posted_by) VALUES (?,?,date('now'),?,'fee_charge',?)").bind(s, no, desc, uid),
    db.prepare(`INSERT INTO journal_lines (school_id,journal_id,account_id,debit_minor,credit_minor,student_id)
      VALUES (?,(${J}),(SELECT id FROM accounts WHERE school_id=? AND code='1200'),?,0,?)`).bind(s, s, no, s, p.amountMinor, st.id),
    db.prepare(`INSERT INTO journal_lines (school_id,journal_id,account_id,debit_minor,credit_minor,student_id)
      VALUES (?,(${J}),?,0,?,?)`).bind(s, s, no, fi.income_account_id, p.amountMinor, st.id),
    db.prepare(`INSERT INTO student_ledgers (school_id,student_id,term_id,entry_type,amount_minor,description,journal_id,created_by)
      VALUES (?,?,?,'charge',?,?,(${J}),?)`).bind(s, st.id, term.id, p.amountMinor, desc, s, no, uid),
    db.prepare(`INSERT INTO fee_charges (school_id,student_id,term_id,fee_item_id,ledger_entry_id)
      VALUES (?,?,?,?,(SELECT id FROM student_ledgers WHERE school_id=? AND journal_id=(${J})))`).bind(s, st.id, term.id, fi.id, s, s, no),
  ]);
  await audit(db, { schoolId: s, actorType: 'user', actorId: uid, action: 'fee.charge', entity: 'student', entityId: st.id, detail: { amountMinor: p.amountMinor, journal: no }, ip: ip_ });
  return { status: 201, journalNo: no };
}
finance.post('/charges', need('finance.journal'), async (c) => {
  const r = await chargeStudent(c.env.DB, sid(c), c.get('auth').id, ip(c), await c.req.json().catch(() => ({})));
  return r.error ? c.json({ error: r.error }, r.status) : c.json({ journalNo: r.journalNo }, 201);
});
// Charge every active student in a class. Students already charged for the term are skipped.
// One journal and a fixed number of statements, so class size does not affect D1's per-request
// query limit, and the whole class is charged or nobody is.
finance.post('/charges/bulk', need('finance.journal'), async (c) => {
  const b = await c.req.json().catch(() => ({})), s = sid(c), db = c.env.DB, uid = c.get('auth').id;
  const cls = await db.prepare('SELECT id FROM classes WHERE id=? AND school_id=?').bind(Number(b.classId), s).first();
  if (!cls) return c.json({ error: 'Class not found' }, 404);
  if (!posInt(b.amountMinor)) return c.json({ error: 'amountMinor must be a positive whole number' }, 400);
  const fi = await db.prepare('SELECT id,income_account_id FROM fee_items WHERE id=? AND school_id=?').bind(Number(b.feeItemId), s).first();
  const term = await db.prepare('SELECT id FROM academic_terms WHERE id=? AND school_id=?').bind(Number(b.termId), s).first();
  if (!fi || !term) return c.json({ error: 'Fee item or term not found' }, 404);

  const IN_CLASS = "FROM students st WHERE st.school_id=? AND st.class_id=? AND st.status='active'";
  const DUE = `${IN_CLASS} AND NOT EXISTS (SELECT 1 FROM fee_charges f WHERE f.school_id=st.school_id AND f.student_id=st.id AND f.term_id=? AND f.fee_item_id=?)`;
  const due = [s, cls.id, term.id, fi.id];
  const total = (await db.prepare(`SELECT COUNT(*) n ${IN_CLASS}`).bind(s, cls.id).first()).n;
  if (!total) return c.json({ error: 'There are no active students in this class' }, 400);
  if (!(await db.prepare(`SELECT COUNT(*) n ${DUE}`).bind(...due).first()).n) return c.json({ charged: 0, skipped: total });

  const no = await nextNo(db, s, 'journal_seq', 'JV');
  const desc = b.description || 'Fee charge';
  const out = await db.batch([
    db.prepare("INSERT INTO journals (school_id,journal_no,entry_date,memo,source,posted_by) VALUES (?,?,date('now'),?,'fee_charge',?)").bind(s, no, desc, uid),
    db.prepare(`INSERT INTO journal_lines (school_id,journal_id,account_id,debit_minor,credit_minor,student_id)
      SELECT ?,(${J}),(SELECT id FROM accounts WHERE school_id=? AND code='1200'),?,0,st.id ${DUE}`).bind(s, s, no, s, b.amountMinor, ...due),
    db.prepare(`INSERT INTO journal_lines (school_id,journal_id,account_id,debit_minor,credit_minor,student_id)
      SELECT ?,(${J}),?,0,?,st.id ${DUE}`).bind(s, s, no, fi.income_account_id, b.amountMinor, ...due),
    db.prepare(`INSERT INTO student_ledgers (school_id,student_id,term_id,entry_type,amount_minor,description,journal_id,created_by)
      SELECT ?,st.id,?,'charge',?,?,(${J}),? ${DUE}`).bind(s, term.id, b.amountMinor, desc, s, no, uid, ...due),
    db.prepare(`INSERT INTO fee_charges (school_id,student_id,term_id,fee_item_id,ledger_entry_id)
      SELECT school_id,student_id,term_id,?,id FROM student_ledgers WHERE school_id=? AND journal_id=(${J})`).bind(fi.id, s, s, no),
  ]);
  const charged = out[4].meta.changes;
  await audit(db, { schoolId: s, actorType: 'user', actorId: uid, action: 'fee.charge.bulk', entity: 'class', entityId: cls.id, detail: { amountMinor: b.amountMinor, charged, journal: no }, ip: ip(c) });
  return c.json({ charged, skipped: total - charged });
});

// Recent charges, one row per posting (a single student or a whole class).
finance.get('/charges/recent', need('finance.read'), async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT j.journal_no,j.entry_date,l.description,COUNT(*) AS students,SUM(l.amount_minor) AS total_minor,
       SUM(CASE WHEN r.id IS NULL THEN 1 ELSE 0 END) AS remaining
     FROM student_ledgers l JOIN journals j ON j.school_id=l.school_id AND j.id=l.journal_id
     LEFT JOIN student_ledgers r ON r.school_id=l.school_id AND r.reverses_entry_id=l.id
     WHERE l.school_id=? AND l.entry_type IN ('charge','opening') GROUP BY j.id ORDER BY j.id DESC LIMIT 30`).bind(sid(c)).all();
  return c.json({ charges: results });
});

// Undo a wrong charge or opening balance, for one ledger entry or for everything in one journal.
// Nothing is deleted from the books: an opposite entry and journal are posted.
finance.post('/charges/reverse', need('finance.approve'), async (c) => {
  const b = await c.req.json().catch(() => ({})), s = sid(c), db = c.env.DB, uid = c.get('auth').id;
  const reason = String(b.reason || '').trim().slice(0, 200);
  if (reason.length < 5) return c.json({ error: 'A reason of at least 5 characters is required' }, 400);
  const byEntry = posInt(b.entryId);
  const found = byEntry
    ? await db.prepare("SELECT journal_id FROM student_ledgers WHERE school_id=? AND id=? AND entry_type IN ('charge','opening')").bind(s, b.entryId).first()
    : await db.prepare("SELECT l.journal_id FROM student_ledgers l JOIN journals j ON j.school_id=l.school_id AND j.id=l.journal_id WHERE l.school_id=? AND j.journal_no=? AND l.entry_type IN ('charge','opening') LIMIT 1").bind(s, String(b.journalNo || '')).first();
  if (!found) return c.json({ error: 'Charge not found' }, 404);
  const OPEN = `FROM student_ledgers l WHERE l.school_id=? AND l.journal_id=? AND l.entry_type IN ('charge','opening')${byEntry ? ' AND l.id=?' : ''}
    AND NOT EXISTS (SELECT 1 FROM student_ledgers r WHERE r.school_id=l.school_id AND r.reverses_entry_id=l.id)`;
  const args = byEntry ? [s, found.journal_id, b.entryId] : [s, found.journal_id];
  if (!(await db.prepare(`SELECT COUNT(*) n ${OPEN}`).bind(...args).first()).n) return c.json({ error: 'This charge has already been undone' }, 409);
  const no = await nextNo(db, s, 'journal_seq', 'JV');
  let out;
  try {
    out = await db.batch([
      db.prepare("INSERT INTO journals (school_id,journal_no,entry_date,memo,source,reverses_journal_id,posted_by) VALUES (?,?,date('now'),?,'reversal',?,?)").bind(s, no, `Charge undone: ${reason}`, found.journal_id, uid),
      db.prepare(`INSERT INTO journal_lines (school_id,journal_id,account_id,debit_minor,credit_minor,student_id)
        SELECT ?,(${J}),x.account_id,x.credit_minor,x.debit_minor,x.student_id FROM journal_lines x
        WHERE x.school_id=? AND x.journal_id=? AND x.student_id IN (SELECT l.student_id ${OPEN})`).bind(s, s, no, s, found.journal_id, ...args),
      // frees the term and fee item so the correct amount can be charged
      db.prepare(`DELETE FROM fee_charges WHERE school_id=? AND ledger_entry_id IN (SELECT l.id ${OPEN})`).bind(s, ...args),
      db.prepare(`INSERT INTO student_ledgers (school_id,student_id,term_id,entry_type,amount_minor,description,journal_id,reverses_entry_id,created_by)
        SELECT l.school_id,l.student_id,l.term_id,'reversal',-l.amount_minor,?,(${J}),l.id,? ${OPEN}`).bind(`Undone: ${reason}`, s, no, uid, ...args),
    ]);
  } catch (error) {
    if (String(error.message).includes('UNIQUE')) return c.json({ error: 'This charge has already been undone' }, 409);
    throw error;
  }
  const undone = out[3].meta.changes;
  await audit(db, { schoolId: s, actorType: 'user', actorId: uid, action: 'fee.charge.reverse', entity: 'journal', entityId: found.journal_id, detail: { reason, students: undone, journal: no }, ip: ip(c) });
  return c.json({ ok: true, undone });
});

// Money a student already owed before the school started using the system.
// Posted against Retained Surplus because it is not income of the current period.
finance.post('/opening-balances', need('finance.journal'), async (c) => {
  const b = await c.req.json().catch(() => ({})), s = sid(c), db = c.env.DB, uid = c.get('auth').id;
  if (!posInt(b.amountMinor)) return c.json({ error: 'The amount must be a positive whole number' }, 400);
  const st = await db.prepare('SELECT id FROM students WHERE id=? AND school_id=?').bind(Number(b.studentId), s).first();
  if (!st) return c.json({ error: 'Student not found' }, 404);
  const NONE = `NOT EXISTS (SELECT 1 FROM student_ledgers l WHERE l.school_id=? AND l.student_id=? AND l.entry_type='opening'
    AND NOT EXISTS (SELECT 1 FROM student_ledgers r WHERE r.school_id=l.school_id AND r.reverses_entry_id=l.id))`;
  const exists = async () => !(await db.prepare(`SELECT ${NONE} AS free`).bind(s, st.id).first()).free;
  const conflict = () => c.json({ error: 'This student already has an opening balance. Undo it first to change it.' }, 409);
  if (await exists()) return conflict();
  const no = await nextNo(db, s, 'journal_seq', 'JV');
  const desc = String(b.description || '').trim().slice(0, 200) || 'Balance brought forward';
  try {
    await db.batch([
      // Inserts nothing if another request got there first; the lines then fail and the batch rolls back.
      db.prepare(`INSERT INTO journals (school_id,journal_no,entry_date,memo,source,posted_by) SELECT ?,?,date('now'),?,'opening_balance',? WHERE ${NONE}`).bind(s, no, desc, uid, s, st.id),
      db.prepare(`INSERT INTO journal_lines (school_id,journal_id,account_id,debit_minor,credit_minor,student_id)
        VALUES (?,(${J}),(SELECT id FROM accounts WHERE school_id=? AND code='1200'),?,0,?)`).bind(s, s, no, s, b.amountMinor, st.id),
      db.prepare(`INSERT INTO journal_lines (school_id,journal_id,account_id,debit_minor,credit_minor,student_id)
        VALUES (?,(${J}),(SELECT id FROM accounts WHERE school_id=? AND code='3000'),0,?,?)`).bind(s, s, no, s, b.amountMinor, st.id),
      db.prepare(`INSERT INTO student_ledgers (school_id,student_id,entry_type,amount_minor,description,journal_id,created_by)
        VALUES (?,?,'opening',?,?,(${J}),?)`).bind(s, st.id, b.amountMinor, desc, s, no, uid),
    ]);
  } catch (error) {
    if (await exists()) return conflict();
    throw error;
  }
  await audit(db, { schoolId: s, actorType: 'user', actorId: uid, action: 'fee.opening_balance', entity: 'student', entityId: st.id, detail: { amountMinor: b.amountMinor, journal: no }, ip: ip(c) });
  return c.json({ journalNo: no }, 201);
});

finance.get('/outstanding', need('finance.read'), async (c) => {
  const { classId } = c.req.query();
  const args = [sid(c)]; let extra = '';
  if (classId) { extra = 'AND s.class_id=?'; args.push(Number(classId)); }
  const { results } = await c.env.DB.prepare(
    `SELECT s.id,s.admission_no,s.first_name,s.last_name,s.status,c.name AS class_name,
       (SELECT SUM(amount_minor) FROM student_ledgers l WHERE l.school_id=s.school_id AND l.student_id=s.id) AS balance_minor
     FROM students s LEFT JOIN classes c ON c.school_id=s.school_id AND c.id=s.class_id
     WHERE s.school_id=? ${extra}
     AND (SELECT SUM(amount_minor) FROM student_ledgers l WHERE l.school_id=s.school_id AND l.student_id=s.id) > 0
     ORDER BY balance_minor DESC`).bind(...args).all();
  return c.json({ students: results, totalMinor: results.reduce((t, r) => t + r.balance_minor, 0) });
});
finance.get('/summary', need('finance.read'), async (c) => {
  const s = sid(c), db = c.env.DB;
  const out = await db.prepare(`SELECT COALESCE(SUM(b),0) t, COUNT(*) n FROM (SELECT SUM(amount_minor) b FROM student_ledgers WHERE school_id=? GROUP BY student_id HAVING SUM(amount_minor)>0)`).bind(s).first();
  const today = await db.prepare("SELECT COALESCE(SUM(total_minor),0) t FROM receipts WHERE school_id=? AND status='posted' AND received_on=date('now')").bind(s).first();
  const d30 = await db.prepare("SELECT COALESCE(SUM(total_minor),0) t FROM receipts WHERE school_id=? AND status='posted' AND received_on>=date('now','-30 days')").bind(s).first();
  const recent = await db.prepare('SELECT receipt_no,payer_name,total_minor,received_on,status FROM receipts WHERE school_id=? ORDER BY id DESC LIMIT 5').bind(s).all();
  const billed = await db.prepare("SELECT COALESCE(SUM(amount_minor),0) t FROM student_ledgers WHERE school_id=? AND (entry_type IN ('opening','charge') OR reverses_entry_id IN (SELECT id FROM student_ledgers WHERE entry_type IN ('opening','charge')))").bind(s).first();
  const got = await db.prepare("SELECT COALESCE(SUM(total_minor),0) t FROM receipts WHERE school_id=? AND status='posted'").bind(s).first();
  return c.json({ outstandingMinor: out.t, studentsOwing: out.n, collectedTodayMinor: today.t, collected30dMinor: d30.t, totalBilledMinor: billed.t, totalCollectedMinor: got.t, recent: recent.results });
});

// One receipt, many children. Each child's ledger gets its own payment entry.
finance.post('/receipts', need('finance.receipt'), async (c) => {
  const b = await c.req.json().catch(() => ({})), s = sid(c), db = c.env.DB;
  const allocs = Array.isArray(b.allocations) ? b.allocations : [];
  if (!allocs.length || allocs.some((a) => !posInt(a.amountMinor))) return c.json({ error: 'At least one allocation with a positive whole amount is required' }, 400);
  if (new Set(allocs.map((a) => Number(a.studentId))).size !== allocs.length) return c.json({ error: 'Each student may appear once per receipt' }, 400);
  const total = allocs.reduce((t, a) => t + a.amountMinor, 0);
  if (b.totalMinor != null && b.totalMinor !== total) return c.json({ error: 'Allocations must add up to the receipt total' }, 400);
  if (!['cash', 'bank', 'mtn_momo', 'airtel_money', 'cheque', 'other'].includes(b.method)) return c.json({ error: 'Invalid payment method' }, 400);
  const payer = typeof b.payerName === 'string' && b.payerName.trim();
  if (!payer) return c.json({ error: 'Payer name is required' }, 400);
  const operationId = typeof b._operationId === 'string' && /^[a-zA-Z0-9_-]{16,80}$/.test(b._operationId) ? b._operationId : null;
  if (operationId) {
    const prior = await db.prepare('SELECT receipt_no,verify_code,total_minor FROM receipts WHERE school_id=? AND client_operation_id=?').bind(s, operationId).first();
    if (prior) return c.json({ receiptNo: prior.receipt_no, verifyCode: prior.verify_code, totalMinor: prior.total_minor, duplicate: true }, 200);
  }
  const cb = await db.prepare('SELECT id,account_id FROM cashbooks WHERE id=? AND school_id=?').bind(Number(b.cashbookId), s).first();
  if (!cb) return c.json({ error: 'Cashbook not found' }, 404);
  for (const a of allocs) {
    const ok = await db.prepare("SELECT 1 FROM students WHERE id=? AND school_id=?").bind(Number(a.studentId), s).first();
    if (!ok) return c.json({ error: `Student ${a.studentId} not found` }, 404);
    // Do not silently post a payment larger than the student's current outstanding balance.
    // A student with no ledger yet may still make an advance payment before fees are charged.
    const balance = await db.prepare('SELECT COALESCE(SUM(amount_minor),0) AS balance,COUNT(*) AS entries FROM student_ledgers WHERE school_id=? AND student_id=?').bind(s, Number(a.studentId)).first();
    if (balance.entries && balance.balance <= 0) return c.json({ error: `Student ${a.studentId} has no outstanding balance to pay` }, 400);
    if (balance.balance > 0 && a.amountMinor > balance.balance) {
      return c.json({ error: `Payment for student ${a.studentId} exceeds the outstanding balance of ${balance.balance}` }, 400);
    }
  }
  if (b.parentId) {
    const ok = await db.prepare('SELECT 1 FROM parents WHERE id=? AND school_id=?').bind(Number(b.parentId), s).first();
    if (!ok) return c.json({ error: 'Parent not found' }, 404);
  }
  const rno = await nextNo(db, s, 'receipt_seq', 'RCP'), jno = await nextNo(db, s, 'journal_seq', 'JV'), code = verifyCode();
  const uid = c.get('auth').id;
  const R = 'SELECT id FROM receipts WHERE school_id=? AND receipt_no=?';
  const stmts = [
    db.prepare("INSERT INTO journals (school_id,journal_no,entry_date,memo,source,posted_by) VALUES (?,?,date('now'),?,'receipt',?)").bind(s, jno, `Receipt ${rno}`, uid),
    db.prepare(`INSERT INTO receipts (school_id,receipt_no,parent_id,payer_name,total_minor,method,reference,cashbook_id,verify_code,received_on,issued_by,client_operation_id)
      VALUES (?,?,?,?,?,?,?,?,?,date('now'),?,?)`).bind(s, rno, b.parentId ? Number(b.parentId) : null, payer.trim(), total, b.method, b.reference ?? null, cb.id, code, uid, operationId),
    db.prepare(`INSERT INTO journal_lines (school_id,journal_id,account_id,debit_minor,credit_minor) VALUES (?,(${J}),?,?,0)`).bind(s, s, jno, cb.account_id, total),
    db.prepare(`INSERT INTO financial_transactions (school_id,cashbook_id,txn_date,direction,amount_minor,description,receipt_id,journal_id,created_by)
      VALUES (?,?,date('now'),'in',?,?,(${R}),(${J}),?)`).bind(s, cb.id, total, `Receipt ${rno} from ${payer.trim()}`, s, rno, s, jno, uid),
  ];
  for (const a of allocs) {
    const sidv = Number(a.studentId);
    stmts.push(
      db.prepare(`INSERT INTO journal_lines (school_id,journal_id,account_id,debit_minor,credit_minor,student_id)
        VALUES (?,(${J}),(SELECT id FROM accounts WHERE school_id=? AND code='1200'),0,?,?)`).bind(s, s, jno, s, a.amountMinor, sidv),
      db.prepare(`INSERT INTO student_ledgers (school_id,student_id,entry_type,amount_minor,description,receipt_id,journal_id,created_by)
        VALUES (?,?,'payment',?,?,(${R}),(${J}),?)`).bind(s, sidv, -a.amountMinor, `Payment ${rno}`, s, rno, s, jno, uid),
      db.prepare(`INSERT INTO receipt_allocations (school_id,receipt_id,student_id,amount_minor,ledger_entry_id)
        VALUES (?,(${R}),?,?,(SELECT id FROM student_ledgers WHERE school_id=? AND receipt_id=(${R}) AND student_id=? AND entry_type='payment'))`)
        .bind(s, s, rno, sidv, a.amountMinor, s, s, rno, sidv),
    );
  }
  try { await db.batch(stmts); }
  catch (error) {
    if (operationId) {
      const prior = await db.prepare('SELECT receipt_no,verify_code,total_minor FROM receipts WHERE school_id=? AND client_operation_id=?').bind(s, operationId).first();
      if (prior) return c.json({ receiptNo: prior.receipt_no, verifyCode: prior.verify_code, totalMinor: prior.total_minor, duplicate: true }, 200);
    }
    if (String(error.message).includes('payment exceeds outstanding balance')) {
      return c.json({ error: 'The balance has just changed. Check it and try again.' }, 409);
    }
    throw error;
  }
  await audit(db, { schoolId: s, actorType: 'user', actorId: uid, action: 'receipt.issue', entity: 'receipt', entityId: rno, detail: { totalMinor: total, students: allocs.length }, ip: ip(c) });
  return c.json({ receiptNo: rno, verifyCode: code, totalMinor: total }, 201);
});

finance.get('/receipts', need('finance.read'), async (c) =>
  c.json({ receipts: (await c.env.DB.prepare(
    'SELECT id,receipt_no,payer_name,total_minor,method,status,received_on FROM receipts WHERE school_id=? ORDER BY id DESC LIMIT 200').bind(sid(c)).all()).results }));

finance.get('/receipts/:no', need('finance.read'), async (c) => {
  const r = await c.env.DB.prepare('SELECT * FROM receipts WHERE school_id=? AND receipt_no=?').bind(sid(c), c.req.param('no')).first();
  if (!r) return c.json({ error: 'Receipt not found' }, 404);
  const al = await c.env.DB.prepare(
    `SELECT ra.student_id, s.first_name, s.last_name, s.admission_no, ra.amount_minor FROM receipt_allocations ra
     JOIN students s ON s.school_id=ra.school_id AND s.id=ra.student_id WHERE ra.school_id=? AND ra.receipt_id=?`).bind(sid(c), r.id).all();
  return c.json({ receipt: r, allocations: al.results });
});

// Reversal: never delete. Posts opposite ledger entries, an opposite journal and a cash-out transaction.
finance.post('/receipts/:no/reverse', need('finance.approve'), async (c) => {
  const s = sid(c), db = c.env.DB, uid = c.get('auth').id;
  const { reason } = await c.req.json().catch(() => ({}));
  if (!reason || String(reason).trim().length < 5) return c.json({ error: 'A reason of at least 5 characters is required' }, 400);
  const r = await db.prepare('SELECT * FROM receipts WHERE school_id=? AND receipt_no=?').bind(s, c.req.param('no')).first();
  if (!r) return c.json({ error: 'Receipt not found' }, 404);
  if (r.status === 'reversed') return c.json({ error: 'Receipt is already reversed' }, 409);
  const cb = await db.prepare('SELECT account_id FROM cashbooks WHERE id=? AND school_id=?').bind(r.cashbook_id, s).first();
  const orig = await db.prepare('SELECT id FROM journals WHERE school_id=? AND memo=? AND source=?').bind(s, `Receipt ${r.receipt_no}`, 'receipt').first();
  const jno = await nextNo(db, s, 'journal_seq', 'JV');
  try {
    await db.batch([
      db.prepare("INSERT INTO journals (school_id,journal_no,entry_date,memo,source,reverses_journal_id,posted_by) VALUES (?,?,date('now'),?,'reversal',?,?)").bind(s, jno, `Reversal of ${r.receipt_no}: ${String(reason).slice(0, 200)}`, orig?.id ?? null, uid),
      db.prepare(`INSERT INTO journal_lines (school_id,journal_id,account_id,debit_minor,credit_minor) VALUES (?,(${J}),?,0,?)`).bind(s, s, jno, cb.account_id, r.total_minor),
      db.prepare(`INSERT INTO journal_lines (school_id,journal_id,account_id,debit_minor,credit_minor,student_id)
        SELECT ?,(${J}),(SELECT id FROM accounts WHERE school_id=? AND code='1200'),amount_minor,0,student_id FROM receipt_allocations WHERE school_id=? AND receipt_id=?`).bind(s, s, jno, s, s, r.id),
      db.prepare(`INSERT INTO student_ledgers (school_id,student_id,entry_type,amount_minor,description,receipt_id,journal_id,reverses_entry_id,created_by)
        SELECT ?,student_id,'reversal',amount_minor,?,?,(${J}),ledger_entry_id,? FROM receipt_allocations WHERE school_id=? AND receipt_id=?`).bind(s, `Reversal of ${r.receipt_no}`, r.id, s, jno, uid, s, r.id),
      db.prepare(`INSERT INTO financial_transactions (school_id,cashbook_id,txn_date,direction,amount_minor,description,receipt_id,journal_id,created_by)
        VALUES (?,?,date('now'),'out',?,?,?,(${J}),?)`).bind(s, r.cashbook_id, r.total_minor, `Reversal of ${r.receipt_no}`, r.id, s, jno, uid),
      db.prepare("UPDATE receipts SET status='reversed', approved_by=? WHERE id=? AND school_id=?").bind(uid, r.id, s),
    ]);
  } catch (error) {
    const now = await db.prepare('SELECT status FROM receipts WHERE id=? AND school_id=?').bind(r.id, s).first();
    if (now?.status === 'reversed') return c.json({ error: 'Receipt is already reversed' }, 409);
    throw error;
  }
  await audit(db, { schoolId: s, actorType: 'user', actorId: uid, action: 'receipt.reverse', entity: 'receipt', entityId: r.receipt_no, detail: { reason }, ip: ip(c) });
  return c.json({ ok: true, journalNo: jno });
});

// Trial balance and cashbook, derived straight from posted journals.
finance.get('/trial-balance', need('finance.read'), async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT a.code,a.name,a.type,COALESCE(SUM(l.debit_minor),0) AS debits,COALESCE(SUM(l.credit_minor),0) AS credits
     FROM accounts a LEFT JOIN journal_lines l ON l.school_id=a.school_id AND l.account_id=a.id WHERE a.school_id=? GROUP BY a.id ORDER BY a.code`).bind(sid(c)).all();
  const d = results.reduce((t, r) => t + r.debits, 0), k = results.reduce((t, r) => t + r.credits, 0);
  return c.json({ accounts: results, totalDebits: d, totalCredits: k, balanced: d === k });
});
finance.get('/cashbook/:id', need('finance.read'), async (c) => {
  const s = sid(c), id = Number(c.req.param('id'));
  const cb = await c.env.DB.prepare('SELECT id,name FROM cashbooks WHERE id=? AND school_id=?').bind(id, s).first();
  if (!cb) return c.json({ error: 'Cashbook not found' }, 404);
  const from = c.req.query('from') || '', to = c.req.query('to') || '';
  const valid = (v) => !v || (/^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)));
  if (!valid(from) || !valid(to) || (from && to && from > to)) return c.json({ error: 'Choose a valid date range' }, 400);
  const opening = from ? await c.env.DB.prepare("SELECT COALESCE(SUM(CASE direction WHEN 'in' THEN amount_minor ELSE -amount_minor END),0) AS bal FROM financial_transactions WHERE school_id=? AND cashbook_id=? AND txn_date<?").bind(s, id, from).first() : { bal: 0 };
  const { results } = await c.env.DB.prepare(
    'SELECT id,txn_date,direction,amount_minor,description FROM financial_transactions WHERE school_id=? AND cashbook_id=? AND (? IS NULL OR txn_date>=?) AND (? IS NULL OR txn_date<=?) ORDER BY txn_date,id').bind(s, id, from || null, from || null, to || null, to || null).all();
  let bal = opening.bal, totalIn = 0, totalOut = 0;
  const entries = results.map((t) => { if (t.direction === 'in') totalIn += t.amount_minor; else totalOut += t.amount_minor; bal += t.direction === 'in' ? t.amount_minor : -t.amount_minor; return { ...t, balance_minor: bal }; });
  return c.json({ cashbook: cb, entries, openingBalanceMinor: opening.bal, totalInMinor: totalIn, totalOutMinor: totalOut, balanceMinor: bal });
});

// ---------------------------------------------------------------------------------------------
// Expenses: request (finance.journal) -> approve or reject (finance.approve) -> posted to the books.
// Approval posts a balanced journal (Dr expense account, Cr cashbook account) and a cashbook "out"
// entry in one atomic batch. A failed or raced approval changes nothing.
// ---------------------------------------------------------------------------------------------
const isDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v));
const EXP_SQL = `SELECT e.id,e.expense_account_id,a.code AS account_code,a.name AS account_name,e.cashbook_id,cb.name AS cashbook_name,e.amount_minor,e.payee,e.description,
  e.status,e.expense_date,e.requested_by,ru.full_name AS requested_by_name,e.approved_by,au.full_name AS approved_by_name,e.decision_note,e.decided_at,e.created_at,e.journal_id
  FROM expense_records e JOIN accounts a ON a.school_id=e.school_id AND a.id=e.expense_account_id JOIN cashbooks cb ON cb.school_id=e.school_id AND cb.id=e.cashbook_id
  LEFT JOIN users ru ON ru.school_id=e.school_id AND ru.id=e.requested_by LEFT JOIN users au ON au.school_id=e.school_id AND au.id=e.approved_by`;
async function cashbookBalance(db, s, cashbookId) {
  const r = await db.prepare("SELECT COALESCE(SUM(CASE direction WHEN 'in' THEN amount_minor ELSE -amount_minor END),0) AS bal FROM financial_transactions WHERE school_id=? AND cashbook_id=?").bind(s, cashbookId).first();
  return r.bal;
}

finance.get('/expenses', need('finance.read'), async (c) => {
  const st = c.req.query('status'), args = [sid(c)];
  let where = 'WHERE e.school_id=?';
  if (st && ['pending_approval', 'approved', 'rejected', 'reversed'].includes(st)) { where += ' AND e.status=?'; args.push(st); }
  const { results } = await c.env.DB.prepare(`${EXP_SQL} ${where} ORDER BY e.id DESC LIMIT 300`).bind(...args).all();
  const pend = await c.env.DB.prepare("SELECT COUNT(*) n, COALESCE(SUM(amount_minor),0) t FROM expense_records WHERE school_id=? AND status='pending_approval'").bind(sid(c)).first();
  return c.json({ expenses: results, pendingCount: pend.n, pendingMinor: pend.t });
});

finance.post('/expenses', need('finance.journal'), async (c) => {
  const b = await c.req.json().catch(() => ({})), s = sid(c), db = c.env.DB, uid = c.get('auth').id;
  if (!posInt(b.amountMinor)) return c.json({ error: 'The amount must be a positive whole number' }, 400);
  const payee = typeof b.payee === 'string' ? b.payee.trim().slice(0, 120) : '', desc = typeof b.description === 'string' ? b.description.trim().slice(0, 300) : '';
  if (!payee) return c.json({ error: 'Say who is being paid' }, 400);
  if (desc.length < 3) return c.json({ error: 'Describe what the money is for' }, 400);
  const date = b.expenseDate == null || b.expenseDate === '' ? new Date().toISOString().slice(0, 10) : b.expenseDate;
  if (!isDate(date)) return c.json({ error: 'Use a date like 2026-12-04' }, 400);
  const operationId = typeof b._operationId === 'string' && /^[a-zA-Z0-9_-]{16,80}$/.test(b._operationId) ? b._operationId : null;
  if (operationId) {
    const prior = await db.prepare('SELECT id FROM expense_records WHERE school_id=? AND client_operation_id=?').bind(s, operationId).first();
    if (prior) return c.json({ id: prior.id, duplicate: true }, 200);
  }
  const acc = await db.prepare("SELECT id FROM accounts WHERE id=? AND school_id=? AND type='expense' AND is_active=1").bind(Number(b.expenseAccountId), s).first();
  if (!acc) return c.json({ error: 'Choose an expense account' }, 404);
  const cb = await db.prepare('SELECT id FROM cashbooks WHERE id=? AND school_id=?').bind(Number(b.cashbookId), s).first();
  if (!cb) return c.json({ error: 'Cashbook not found' }, 404);
  let r;
  try {
    r = await db.prepare("INSERT INTO expense_records (school_id,expense_account_id,cashbook_id,amount_minor,payee,description,requested_by,expense_date,created_at,client_operation_id) VALUES (?,?,?,?,?,?,?,?,datetime('now'),?)")
      .bind(s, acc.id, cb.id, b.amountMinor, payee, desc, uid, date, operationId).run();
  } catch (error) {
    if (operationId) {
      const prior = await db.prepare('SELECT id FROM expense_records WHERE school_id=? AND client_operation_id=?').bind(s, operationId).first();
      if (prior) return c.json({ id: prior.id, duplicate: true }, 200);
    }
    throw error;
  }
  await audit(db, { schoolId: s, actorType: 'user', actorId: uid, action: 'expense.request', entity: 'expense', entityId: r.meta.last_row_id, detail: { amountMinor: b.amountMinor }, ip: ip(c) });
  return c.json({ id: r.meta.last_row_id }, 201);
});

finance.post('/expenses/:id/approve', need('finance.approve'), async (c) => {
  const s = sid(c), db = c.env.DB, a = c.get('auth'), id = Number(c.req.param('id'));
  const e = await db.prepare('SELECT * FROM expense_records WHERE id=? AND school_id=?').bind(id, s).first();
  if (!e) return c.json({ error: 'Expense not found' }, 404);
  if (e.status !== 'pending_approval') return c.json({ error: 'This expense is no longer waiting for approval' }, 409);
  if (e.requested_by === a.id && a.role !== 'director') return c.json({ error: 'Someone else must approve your own request' }, 403);
  const cb = await db.prepare('SELECT account_id,name FROM cashbooks WHERE id=? AND school_id=?').bind(e.cashbook_id, s).first();
  if (await cashbookBalance(db, s, e.cashbook_id) < e.amount_minor) return c.json({ error: `Not enough money in ${cb.name} to pay this` }, 409);
  const jno = await nextNo(db, s, 'journal_seq', 'JV'), pending = 'EXISTS (SELECT 1 FROM expense_records WHERE id=? AND school_id=? AND status=\'pending_approval\')';
  try {
    await db.batch([
      // Inserts nothing if the expense is no longer pending; the lines below then fail on a NULL journal id and the whole batch rolls back.
      db.prepare(`INSERT INTO journals (school_id,journal_no,entry_date,memo,source,posted_by) SELECT ?,?,date('now'),?,'expense',? WHERE ${pending}`).bind(s, jno, `Expense #${id}: ${e.payee}`, a.id, id, s),
      db.prepare(`INSERT INTO journal_lines (school_id,journal_id,account_id,debit_minor,credit_minor) VALUES (?,(${J}),?,?,0)`).bind(s, s, jno, e.expense_account_id, e.amount_minor),
      db.prepare(`INSERT INTO journal_lines (school_id,journal_id,account_id,debit_minor,credit_minor) VALUES (?,(${J}),?,0,?)`).bind(s, s, jno, cb.account_id, e.amount_minor),
      db.prepare(`INSERT INTO financial_transactions (school_id,cashbook_id,txn_date,direction,amount_minor,description,expense_id,journal_id,created_by) VALUES (?,?,date('now'),'out',?,?,?,(${J}),?)`)
        .bind(s, e.cashbook_id, e.amount_minor, `Expense: ${e.payee}, ${e.description}`.slice(0, 300), id, s, jno, a.id),
      db.prepare("UPDATE expense_records SET status='approved', approved_by=?, decided_at=datetime('now'), journal_id=(SELECT id FROM journals WHERE school_id=? AND journal_no=?) WHERE id=? AND school_id=? AND status='pending_approval'").bind(a.id, s, jno, id, s),
    ]);
  } catch { return c.json({ error: 'This expense was just handled by someone else' }, 409); }
  await audit(db, { schoolId: s, actorType: 'user', actorId: a.id, action: 'expense.approve', entity: 'expense', entityId: id, detail: { amountMinor: e.amount_minor, journalNo: jno }, ip: ip(c) });
  return c.json({ ok: true, journalNo: jno });
});

finance.post('/expenses/:id/reject', need('finance.approve'), async (c) => {
  const s = sid(c), db = c.env.DB, a = c.get('auth'), id = Number(c.req.param('id'));
  const { reason } = await c.req.json().catch(() => ({}));
  if (!reason || String(reason).trim().length < 5) return c.json({ error: 'Give a reason of at least 5 characters' }, 400);
  const r = await db.prepare("UPDATE expense_records SET status='rejected', approved_by=?, decision_note=?, decided_at=datetime('now') WHERE id=? AND school_id=? AND status='pending_approval'").bind(a.id, String(reason).trim().slice(0, 300), id, s).run();
  if (!r.meta.changes) return c.json({ error: (await db.prepare('SELECT 1 FROM expense_records WHERE id=? AND school_id=?').bind(id, s).first()) ? 'This expense is no longer waiting for approval' : 'Expense not found' }, (await db.prepare('SELECT 1 FROM expense_records WHERE id=? AND school_id=?').bind(id, s).first()) ? 409 : 404);
  await audit(db, { schoolId: s, actorType: 'user', actorId: a.id, action: 'expense.reject', entity: 'expense', entityId: id, detail: { reason: String(reason).slice(0, 200) }, ip: ip(c) });
  return c.json({ ok: true });
});

finance.post('/expenses/:id/reverse', need('finance.approve'), async (c) => {
  const s = sid(c), db = c.env.DB, a = c.get('auth'), id = Number(c.req.param('id'));
  const { reason } = await c.req.json().catch(() => ({}));
  if (!reason || String(reason).trim().length < 5) return c.json({ error: 'Give a reason of at least 5 characters' }, 400);
  const e = await db.prepare('SELECT * FROM expense_records WHERE id=? AND school_id=?').bind(id, s).first();
  if (!e) return c.json({ error: 'Expense not found' }, 404);
  if (e.status !== 'approved') return c.json({ error: 'Only an approved expense can be reversed' }, 409);
  const cb = await db.prepare('SELECT account_id FROM cashbooks WHERE id=? AND school_id=?').bind(e.cashbook_id, s).first();
  const jno = await nextNo(db, s, 'journal_seq', 'JV');
  try {
    await db.batch([
      db.prepare(`INSERT INTO journals (school_id,journal_no,entry_date,memo,source,reverses_journal_id,posted_by) SELECT ?,?,date('now'),?,'reversal',?,? WHERE EXISTS (SELECT 1 FROM expense_records WHERE id=? AND school_id=? AND status='approved')`)
        .bind(s, jno, `Reversal of expense #${id}: ${String(reason).trim().slice(0, 200)}`, e.journal_id, a.id, id, s),
      db.prepare(`INSERT INTO journal_lines (school_id,journal_id,account_id,debit_minor,credit_minor) VALUES (?,(${J}),?,0,?)`).bind(s, s, jno, e.expense_account_id, e.amount_minor),
      db.prepare(`INSERT INTO journal_lines (school_id,journal_id,account_id,debit_minor,credit_minor) VALUES (?,(${J}),?,?,0)`).bind(s, s, jno, cb.account_id, e.amount_minor),
      db.prepare(`INSERT INTO financial_transactions (school_id,cashbook_id,txn_date,direction,amount_minor,description,expense_id,journal_id,created_by) VALUES (?,?,date('now'),'in',?,?,?,(${J}),?)`)
        .bind(s, e.cashbook_id, e.amount_minor, `Reversal of expense #${id}`, id, s, jno, a.id),
      db.prepare("UPDATE expense_records SET status='reversed', decision_note=? WHERE id=? AND school_id=? AND status='approved'").bind(String(reason).trim().slice(0, 300), id, s),
    ]);
  } catch { return c.json({ error: 'This expense was just changed by someone else' }, 409); }
  await audit(db, { schoolId: s, actorType: 'user', actorId: a.id, action: 'expense.reverse', entity: 'expense', entityId: id, detail: { reason: String(reason).slice(0, 200) }, ip: ip(c) });
  return c.json({ ok: true, journalNo: jno });
});

// Financial statements, derived from posted journals only (reversals net out automatically).
finance.get('/reports/income-expenditure', need('finance.read'), async (c) => {
  const to = c.req.query('to') || new Date().toISOString().slice(0, 10), from = c.req.query('from') || `${to.slice(0, 4)}-01-01`;
  if (!isDate(from) || !isDate(to) || from > to) return c.json({ error: 'Choose a valid period' }, 400);
  const { results } = await c.env.DB.prepare(
    `SELECT a.code,a.name,a.type,COALESCE(SUM(l.debit_minor),0) AS debits,COALESCE(SUM(l.credit_minor),0) AS credits
     FROM accounts a JOIN journal_lines l ON l.school_id=a.school_id AND l.account_id=a.id JOIN journals j ON j.school_id=l.school_id AND j.id=l.journal_id
     WHERE a.school_id=? AND a.type IN ('income','expense') AND j.entry_date BETWEEN ? AND ? GROUP BY a.id ORDER BY a.code`).bind(sid(c), from, to).all();
  const income = results.filter((r) => r.type === 'income').map((r) => ({ code: r.code, name: r.name, amountMinor: r.credits - r.debits })).filter((r) => r.amountMinor !== 0);
  const expenses = results.filter((r) => r.type === 'expense').map((r) => ({ code: r.code, name: r.name, amountMinor: r.debits - r.credits })).filter((r) => r.amountMinor !== 0);
  const totalIncomeMinor = income.reduce((t, r) => t + r.amountMinor, 0), totalExpenseMinor = expenses.reduce((t, r) => t + r.amountMinor, 0);
  return c.json({ from, to, income, expenses, totalIncomeMinor, totalExpenseMinor, surplusMinor: totalIncomeMinor - totalExpenseMinor });
});
finance.get('/reports/balance-sheet', need('finance.read'), async (c) => {
  const asOf = c.req.query('asOf') || new Date().toISOString().slice(0, 10);
  if (!isDate(asOf)) return c.json({ error: 'Choose a valid date' }, 400);
  const { results } = await c.env.DB.prepare(
    `SELECT a.code,a.name,a.type,COALESCE(SUM(l.debit_minor),0) AS debits,COALESCE(SUM(l.credit_minor),0) AS credits
     FROM accounts a JOIN journal_lines l ON l.school_id=a.school_id AND l.account_id=a.id JOIN journals j ON j.school_id=l.school_id AND j.id=l.journal_id
     WHERE a.school_id=? AND j.entry_date <= ? GROUP BY a.id ORDER BY a.code`).bind(sid(c), asOf).all();
  const pick = (t, sign) => results.filter((r) => r.type === t).map((r) => ({ code: r.code, name: r.name, amountMinor: sign * (r.debits - r.credits) })).filter((r) => r.amountMinor !== 0);
  const assets = pick('asset', 1), liabilities = pick('liability', -1), equity = pick('equity', -1);
  const surplus = results.filter((r) => r.type === 'income').reduce((t, r) => t + r.credits - r.debits, 0) - results.filter((r) => r.type === 'expense').reduce((t, r) => t + r.debits - r.credits, 0);
  const sum = (l) => l.reduce((t, r) => t + r.amountMinor, 0);
  return c.json({ asOf, assets, liabilities, equity, surplusMinor: surplus, totalAssetsMinor: sum(assets), totalLiabilitiesMinor: sum(liabilities), totalEquityMinor: sum(equity) + surplus,
    balanced: sum(assets) === sum(liabilities) + sum(equity) + surplus });
});

// Filterable school dashboard analytics. Every query is scoped to the authenticated school.
finance.get('/reports/dashboard', need('finance.read'), async (c) => {
  const db = c.env.DB, s = sid(c), q = c.req.query();
  const validId = (v) => v == null || v === '' || (/^\d+$/.test(v) && Number(v) > 0);
  if (!validId(q.classId) || !validId(q.yearId) || !validId(q.termId)) return c.json({ error: 'Choose valid dashboard filters' }, 400);
  let year = null, term = null;
  if (q.yearId) {
    year = await db.prepare('SELECT id,name,starts_on,ends_on,is_current FROM academic_years WHERE id=? AND school_id=?').bind(Number(q.yearId), s).first();
    if (!year) return c.json({ error: 'Academic year not found' }, 404);
  }
  if (q.termId) {
    term = await db.prepare('SELECT id,name,academic_year_id,starts_on,ends_on FROM academic_terms WHERE id=? AND school_id=?').bind(Number(q.termId), s).first();
    if (!term) return c.json({ error: 'Academic term not found' }, 404);
    if (year && term.academic_year_id !== year.id) return c.json({ error: 'The selected term does not belong to that academic year' }, 400);
    if (!year) year = await db.prepare('SELECT id,name,starts_on,ends_on,is_current FROM academic_years WHERE id=? AND school_id=?').bind(term.academic_year_id, s).first();
  }
  const cls = q.classId ? await db.prepare('SELECT id,name,stream FROM classes WHERE id=? AND school_id=?').bind(Number(q.classId), s).first() : null;
  if (q.classId && !cls) return c.json({ error: 'Class not found' }, 404);
  const from = term?.starts_on || year?.starts_on || new Date(Date.now() - 15552000000).toISOString().slice(0,10);
  const to = term?.ends_on || year?.ends_on || new Date().toISOString().slice(0,10);
  const firstMonth = from.slice(0,7), lastMonth = to.slice(0,7), months = [];
  let cursor = new Date(firstMonth + '-01T00:00:00Z'), end = new Date(lastMonth + '-01T00:00:00Z');
  while (cursor <= end && months.length < 24) { months.push(cursor.toISOString().slice(0,7)); cursor.setUTCMonth(cursor.getUTCMonth()+1); }
  const classes = (await db.prepare('SELECT id,name,stream FROM classes WHERE school_id=? ORDER BY level_order,name,stream').bind(s).all()).results;
  const years = (await db.prepare('SELECT id,name,starts_on,ends_on,is_current FROM academic_years WHERE school_id=? ORDER BY starts_on DESC').bind(s).all()).results;
  const terms = (await db.prepare('SELECT id,name,academic_year_id,starts_on,ends_on FROM academic_terms WHERE school_id=? ORDER BY starts_on DESC').bind(s).all()).results;
  const classSql = cls ? ' AND st.class_id=?' : '', classArgs = cls ? [cls.id] : [];
  const collectionRows = await db.prepare(
    `SELECT substr(r.received_on,1,7) AS month,COALESCE(SUM(ra.amount_minor),0) AS amount_minor
     FROM receipts r JOIN receipt_allocations ra ON ra.school_id=r.school_id AND ra.receipt_id=r.id
     JOIN students st ON st.school_id=ra.school_id AND st.id=ra.student_id
     WHERE r.school_id=? AND r.status='posted' AND r.received_on BETWEEN ? AND ?${classSql}
     GROUP BY substr(r.received_on,1,7) ORDER BY month`).bind(s, from, to, ...classArgs).all();
  const collected = new Map(collectionRows.results.map(x => [x.month, Number(x.amount_minor)]));
  let ledgerJoin = 'LEFT JOIN student_ledgers l ON l.school_id=st.school_id AND l.student_id=st.id';
  const balanceArgs = [];
  if (term) { ledgerJoin += ' AND (l.term_id=? OR (l.term_id IS NULL AND date(l.created_at) BETWEEN ? AND ?))'; balanceArgs.push(term.id,from,to); }
  else if (year) { ledgerJoin += ' AND (l.term_id IN (SELECT id FROM academic_terms WHERE school_id=? AND academic_year_id=?) OR (l.term_id IS NULL AND date(l.created_at) BETWEEN ? AND ?))'; balanceArgs.push(s,year.id,from,to); }
  let balanceSql = `SELECT cl.id,cl.name,cl.stream,COALESCE(SUM(l.amount_minor),0) AS balance_minor
    FROM classes cl LEFT JOIN students st ON st.school_id=cl.school_id AND st.class_id=cl.id AND st.status='active'
    ${ledgerJoin} WHERE cl.school_id=?`;
  balanceArgs.push(s);
  if (cls) { balanceSql += ' AND cl.id=?'; balanceArgs.push(cls.id); }
  balanceSql += ' GROUP BY cl.id ORDER BY cl.level_order,cl.name,cl.stream';
  const balances = (await db.prepare(balanceSql).bind(...balanceArgs).all()).results;
  const enrolRows = await db.prepare(
    `SELECT substr(COALESCE(st.admitted_on,st.created_at),1,7) AS month,COUNT(*) AS count
     FROM students st WHERE st.school_id=? AND date(COALESCE(st.admitted_on,st.created_at)) BETWEEN ? AND ?${classSql}
     GROUP BY substr(COALESCE(st.admitted_on,st.created_at),1,7) ORDER BY month`).bind(s,from,to,...classArgs).all();
  const enrolments = new Map(enrolRows.results.map(x => [x.month,Number(x.count)]));
  return c.json({
    selected:{classId:cls?.id || '',yearId:year?.id || '',termId:term?.id || ''},
    filters:{classes,years,terms},
    range:{from,to},
    collections:months.map(month=>({month,amountMinor:collected.get(month)||0})),
    balances:balances.map(x=>({label:x.name+(x.stream?' '+x.stream:''),amountMinor:Number(x.balance_minor)||0})),
    enrolments:months.map(month=>({month,count:enrolments.get(month)||0}))
  });
});

finance.get('/reports/monthly', need('finance.read'), async (c) => {
  const n = Math.min(24, Math.max(1, Number(c.req.query('months')) || 6)), months = [];
  const d = new Date(); d.setUTCDate(1);
  for (let i = n - 1; i >= 0; i--) { const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - i, 1)); months.push(x.toISOString().slice(0, 7)); }
  const { results } = await c.env.DB.prepare(
    `SELECT substr(j.entry_date,1,7) AS month, a.type,COALESCE(SUM(l.debit_minor),0) AS debits,COALESCE(SUM(l.credit_minor),0) AS credits
     FROM journal_lines l JOIN journals j ON j.school_id=l.school_id AND j.id=l.journal_id JOIN accounts a ON a.school_id=l.school_id AND a.id=l.account_id
     WHERE l.school_id=? AND a.type IN ('income','expense') AND substr(j.entry_date,1,7) >= ? GROUP BY 1,2`).bind(sid(c), months[0]).all();
  return c.json({ months: months.map((m) => ({ month: m,
    incomeMinor: results.filter((r) => r.month === m && r.type === 'income').reduce((t, r) => t + r.credits - r.debits, 0),
    expenseMinor: results.filter((r) => r.month === m && r.type === 'expense').reduce((t, r) => t + r.debits - r.credits, 0) })) });
});
