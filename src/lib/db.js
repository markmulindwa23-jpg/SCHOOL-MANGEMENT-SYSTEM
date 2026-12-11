export const nowIso = () => new Date().toISOString().replace('T', ' ').slice(0, 19);

export async function audit(db, e) {
  await db.prepare(
    'INSERT INTO audit_logs (school_id,actor_type,actor_id,action,entity,entity_id,detail_json,ip) VALUES (?,?,?,?,?,?,?,?)'
  ).bind(e.schoolId ?? null, e.actorType, e.actorId ?? null, e.action, e.entity ?? null,
    e.entityId != null ? String(e.entityId) : null, e.detail ? JSON.stringify(e.detail) : null, e.ip ?? null).run();
}

export async function rateLimit(db, key, max, windowSec) {
  const now = Math.floor(Date.now() / 1000);
  const row = await db.prepare('SELECT count, window_start FROM rate_limits WHERE key=?').bind(key).first();
  if (!row || now - row.window_start >= windowSec) {
    await db.prepare('INSERT INTO rate_limits (key,count,window_start) VALUES (?,1,?) ON CONFLICT(key) DO UPDATE SET count=1, window_start=excluded.window_start')
      .bind(key, now).run();
    return true;
  }
  if (row.count >= max) return false;
  await db.prepare('UPDATE rate_limits SET count=count+1 WHERE key=?').bind(key).run();
  return true;
}

// Default chart of accounts, cashbooks and grading for a newly activated school.
export async function seedSchoolDefaults(db, schoolId, schoolName) {
  const accounts = [
    ['1000', 'Cash on Hand', 'asset'], ['1100', 'Bank', 'asset'], ['1110', 'Mobile Money', 'asset'],
    ['1200', 'Fees Receivable', 'asset'], ['2000', 'Accounts Payable', 'liability'],
    ['3000', 'Retained Surplus', 'equity'], ['4000', 'Tuition Income', 'income'],
    ['4100', 'Other Income', 'income'], ['5000', 'Salaries and Wages', 'expense'],
    ['5100', 'Utilities', 'expense'], ['5200', 'Supplies', 'expense'], ['5900', 'Other Expenses', 'expense'],
    ['4900', 'Discounts Allowed', 'expense'],
  ];
  const stmts = accounts.map(([c, n, t]) =>
    db.prepare('INSERT OR IGNORE INTO accounts (school_id,code,name,type) VALUES (?,?,?,?)').bind(schoolId, c, n, t));
  stmts.push(
    db.prepare("INSERT OR IGNORE INTO cashbooks (school_id,name,account_id) SELECT ?, 'Cash', id FROM accounts WHERE school_id=? AND code='1000'").bind(schoolId, schoolId),
    db.prepare("INSERT OR IGNORE INTO cashbooks (school_id,name,account_id) SELECT ?, 'Bank', id FROM accounts WHERE school_id=? AND code='1100'").bind(schoolId, schoolId),
    db.prepare("INSERT OR IGNORE INTO cashbooks (school_id,name,account_id) SELECT ?, 'Mobile Money', id FROM accounts WHERE school_id=? AND code='1110'").bind(schoolId, schoolId),
    db.prepare("INSERT OR IGNORE INTO fee_items (school_id,name,income_account_id) SELECT ?, 'Tuition', id FROM accounts WHERE school_id=? AND code='4000'").bind(schoolId, schoolId),
    db.prepare("INSERT OR IGNORE INTO school_branches (school_id,name,is_main) VALUES (?,?,1)").bind(schoolId, 'Main Campus'),
  );
  await db.batch(stmts);
}
