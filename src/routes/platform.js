import { Hono } from 'hono';
import { authenticate, requirePlatform, ip } from '../middleware.js';
import { audit, seedSchoolDefaults } from '../lib/db.js';
import { hashPassword, passwordIsStrong } from '../lib/crypto.js';
import { platformTheme, saveTheme, deleteTheme, validateTheme } from '../lib/theme.js';

export const platform = new Hono();
platform.use('*', authenticate, requirePlatform);

const isoDate = (d) => d.toISOString().slice(0, 10);
const addDays = (n) => isoDate(new Date(Date.now() + n * 86400000));
const periodDays = { trial: 0, monthly: 30, termly: 120, annual: 365 };

platform.get('/stats', async (c) => {
  const db = c.env.DB;
  const by = await db.prepare('SELECT status, COUNT(*) n FROM schools GROUP BY status').all();
  const counts = Object.fromEntries(by.results.map((r) => [r.status, r.n]));
  const rev = await db.prepare("SELECT COALESCE(SUM(amount_minor),0) t FROM subscription_payments WHERE status='verified'").first();
  const out = await db.prepare("SELECT COALESCE(SUM(amount_minor),0) t FROM subscription_payments WHERE status='pending'").first();
  const recent = await db.prepare("SELECT COUNT(*) n FROM schools WHERE created_at >= datetime('now','-30 days')").first();
  const expiring = await db.prepare("SELECT COUNT(*) n FROM subscriptions WHERE status IN ('trial','active') AND expires_on <= date('now','+14 days')").first();
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  return c.json({ totalSchools: total, byStatus: counts, subscriptionRevenueMinor: rev.t, outstandingPaymentsMinor: out.t,
    newSchools30d: recent.n, expiringWithin14d: expiring.n, health: { database: 'ok' } });
});

platform.get('/schools', async (c) => {
  const { status, q } = c.req.query();
  const where = [], args = [];
  if (status) { where.push('s.status=?'); args.push(status); }
  if (q) { where.push('(s.name LIKE ? OR s.school_code LIKE ?)'); args.push(`%${q}%`, `%${q}%`); }
  const { results } = await c.env.DB.prepare(
    `SELECT s.id,s.school_code,s.name,s.status,s.district,s.email,s.phone,s.created_at,
       (SELECT COUNT(*) FROM students st WHERE st.school_id=s.id AND st.status='active') AS students,
       (SELECT COUNT(*) FROM users u WHERE u.school_id=s.id) AS users,
       (SELECT expires_on FROM subscriptions x WHERE x.school_id=s.id ORDER BY x.id DESC LIMIT 1) AS expires_on
     FROM schools s ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY s.id DESC LIMIT 200`).bind(...args).all();
  return c.json({ schools: results });
});

async function setStatus(c, status, action) {
  const id = Number(c.req.param('id'));
  const s = await c.env.DB.prepare('SELECT id,status,name FROM schools WHERE id=?').bind(id).first();
  if (!s) return c.json({ error: 'School not found' }, 404);
  await c.env.DB.prepare('UPDATE schools SET status=? WHERE id=?').bind(status, id).run();
  if (status === 'suspended' || status === 'deactivated') await c.env.DB.prepare("DELETE FROM sessions WHERE school_id=?").bind(id).run();
  await audit(c.env.DB, { schoolId: id, actorType: 'platform', actorId: c.get('auth').id, action, entity: 'school', entityId: id, detail: { from: s.status, to: status }, ip: ip(c) });
  return c.json({ ok: true, status });
}
platform.post('/schools/:id/suspend', (c) => setStatus(c, 'suspended', 'school.suspend'));
platform.post('/schools/:id/deactivate', (c) => setStatus(c, 'deactivated', 'school.deactivate'));
platform.post('/schools/:id/reject', (c) => setStatus(c, 'rejected', 'school.reject'));
platform.post('/schools/:id/reactivate', async (c) => {
  const sub = await c.env.DB.prepare('SELECT status FROM subscriptions WHERE school_id=? ORDER BY id DESC LIMIT 1').bind(Number(c.req.param('id'))).first();
  return setStatus(c, sub && sub.status === 'trial' ? 'trial' : 'active', 'school.reactivate');
});

platform.post('/schools/:id/approve', async (c) => {
  const id = Number(c.req.param('id'));
  const { planCode } = await c.req.json().catch(() => ({}));
  const s = await c.env.DB.prepare('SELECT * FROM schools WHERE id=?').bind(id).first();
  if (!s) return c.json({ error: 'School not found' }, 404);
  if (s.status !== 'pending') return c.json({ error: 'Only pending applications can be approved' }, 409);
  const plan = planCode
    ? await c.env.DB.prepare('SELECT * FROM subscription_plans WHERE code=? AND is_active=1').bind(planCode).first()
    : await c.env.DB.prepare('SELECT * FROM subscription_plans WHERE id=?').bind(s.requested_plan_id).first();
  if (!plan) return c.json({ error: 'Plan not found' }, 400);
  const isTrial = plan.billing_period === 'trial';
  const days = isTrial ? plan.trial_days : periodDays[plan.billing_period];
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE schools SET status=?, approved_at=datetime('now'), approved_by=? WHERE id=?").bind(isTrial ? 'trial' : 'active', c.get('auth').id, id),
    c.env.DB.prepare('INSERT INTO subscriptions (school_id,plan_id,status,starts_on,expires_on) VALUES (?,?,?,?,?)')
      .bind(id, plan.id, isTrial ? 'trial' : 'active', isoDate(new Date()), addDays(days)),
  ]);
  await seedSchoolDefaults(c.env.DB, id, s.name);
  await audit(c.env.DB, { schoolId: id, actorType: 'platform', actorId: c.get('auth').id, action: 'school.approve', entity: 'school', entityId: id, detail: { plan: plan.code }, ip: ip(c) });
  return c.json({ ok: true });
});

// Subscription plans: prices are data, edited here, never hardcoded.
platform.get('/plans', async (c) => c.json({ plans: (await c.env.DB.prepare('SELECT * FROM subscription_plans ORDER BY id').all()).results }));
platform.post('/plans', async (c) => {
  const b = await c.req.json().catch(() => ({}));
  if (!b.code || !b.name || !['trial', 'monthly', 'termly', 'annual'].includes(b.billingPeriod)) return c.json({ error: 'code, name and a valid billingPeriod are required' }, 400);
  if (!Number.isInteger(b.priceMinor) || b.priceMinor < 0) return c.json({ error: 'priceMinor must be a whole number' }, 400);
  const r = await c.env.DB.prepare(
    'INSERT INTO subscription_plans (code,name,billing_period,price_minor,currency,max_students,max_staff,trial_days,grace_days,features_json) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .bind(b.code, b.name, b.billingPeriod, b.priceMinor, b.currency || 'UGX', b.maxStudents ?? null, b.maxStaff ?? null, b.trialDays ?? 0, b.graceDays ?? 7, JSON.stringify(b.features || ['core'])).run();
  await audit(c.env.DB, { actorType: 'platform', actorId: c.get('auth').id, action: 'plan.create', entity: 'plan', entityId: r.meta.last_row_id, ip: ip(c) });
  return c.json({ id: r.meta.last_row_id }, 201);
});
platform.patch('/plans/:id', async (c) => {
  const b = await c.req.json().catch(() => ({}));
  const map = { name: 'name', priceMinor: 'price_minor', maxStudents: 'max_students', maxStaff: 'max_staff', graceDays: 'grace_days', trialDays: 'trial_days', isActive: 'is_active' };
  const sets = [], args = [];
  for (const [k, col] of Object.entries(map)) if (k in b) { sets.push(`${col}=?`); args.push(b[k]); }
  if ('features' in b) { sets.push('features_json=?'); args.push(JSON.stringify(b.features)); }
  if (!sets.length) return c.json({ error: 'Nothing to update' }, 400);
  await c.env.DB.prepare(`UPDATE subscription_plans SET ${sets.join(',')} WHERE id=?`).bind(...args, Number(c.req.param('id'))).run();
  await audit(c.env.DB, { actorType: 'platform', actorId: c.get('auth').id, action: 'plan.update', entity: 'plan', entityId: c.req.param('id'), detail: b, ip: ip(c) });
  return c.json({ ok: true });
});

// Subscription payments: school pays, platform verifies, subscription is extended.
platform.post('/schools/:id/payments', async (c) => {
  const id = Number(c.req.param('id'));
  const b = await c.req.json().catch(() => ({}));
  if (!Number.isInteger(b.amountMinor) || b.amountMinor <= 0) return c.json({ error: 'amountMinor must be a positive whole number' }, 400);
  if (!['cash', 'bank', 'mtn_momo', 'airtel_money', 'other'].includes(b.method || 'other')) return c.json({ error: 'Invalid payment method' }, 400);
  const sub = await c.env.DB.prepare('SELECT s.*, p.billing_period FROM subscriptions s JOIN subscription_plans p ON p.id=s.plan_id WHERE s.school_id=? ORDER BY s.id DESC LIMIT 1').bind(id).first();
  const r = await c.env.DB.prepare('INSERT INTO subscription_payments (school_id,subscription_id,amount_minor,method,reference,status,verified_by,verified_at) VALUES (?,?,?,?,?,?,?,datetime(\'now\'))')
    .bind(id, sub?.id ?? null, b.amountMinor, b.method || 'other', b.reference ?? null, 'verified', c.get('auth').id).run();
  if (sub) {
    // A paying trial school moves to the monthly plan, which also lifts the trial limits.
    const monthly = sub.billing_period === 'trial' ? await c.env.DB.prepare("SELECT id FROM subscription_plans WHERE code='monthly' AND is_active=1").first() : null;
    const base = sub.expires_on > isoDate(new Date()) ? new Date(sub.expires_on) : new Date();
    const next = isoDate(new Date(base.getTime() + (periodDays[sub.billing_period] || 30) * 86400000));
    // Reopen only if the school was closed by expiry, never if the platform owner suspended it by hand.
    const last = await c.env.DB.prepare("SELECT action FROM audit_logs WHERE school_id=? AND action IN ('school.suspend','school.deactivate','school.reactivate','school.approve') ORDER BY id DESC LIMIT 1").bind(id).first();
    const reopen = sub.status === 'expired' && !['school.suspend', 'school.deactivate'].includes(last?.action) && next >= isoDate(new Date());
    await c.env.DB.batch([
      ...(reopen ? [c.env.DB.prepare("UPDATE schools SET status='active' WHERE id=? AND status='suspended'").bind(id)] : []),
      c.env.DB.prepare("UPDATE subscriptions SET status='active', expires_on=?, plan_id=? WHERE id=?").bind(next, monthly?.id ?? sub.plan_id, sub.id),
      c.env.DB.prepare("UPDATE schools SET status='active' WHERE id=? AND status IN ('trial','active')").bind(id),
    ]);
  }
  await audit(c.env.DB, { schoolId: id, actorType: 'platform', actorId: c.get('auth').id, action: 'subscription.payment', entity: 'subscription_payment', entityId: r.meta.last_row_id, detail: { amountMinor: b.amountMinor }, ip: ip(c) });
  return c.json({ id: r.meta.last_row_id }, 201);
});

platform.get('/audit', async (c) => c.json({ logs: (await c.env.DB.prepare('SELECT * FROM audit_logs ORDER BY id DESC LIMIT 200').all()).results }));

// Platform appearance: the look of the splash screen, sign-in page and owner screens. Owner only.
platform.get('/theme', async (c) => c.json(await platformTheme(c.env.DB)));
platform.put('/theme', async (c) => {
  if (!c.get('auth').isOwner) return c.json({ error: 'Only the platform owner can change this' }, 403);
  const b = await c.req.json().catch(() => null);
  const v = validateTheme(b, (await platformTheme(c.env.DB)).theme);
  if (v.error) return c.json({ error: v.error }, 400);
  await saveTheme(c.env.DB, 0, v.theme);
  await audit(c.env.DB, { actorType: 'platform', actorId: c.get('auth').id, action: 'platform.theme.update', entity: 'theme', ip: ip(c) });
  return c.json(await platformTheme(c.env.DB));
});
platform.delete('/theme', async (c) => {
  if (!c.get('auth').isOwner) return c.json({ error: 'Only the platform owner can change this' }, 403);
  await deleteTheme(c.env.DB, 0);
  await audit(c.env.DB, { actorType: 'platform', actorId: c.get('auth').id, action: 'platform.theme.reset', entity: 'theme', ip: ip(c) });
  return c.json(await platformTheme(c.env.DB));
});

// A school whose only Director is locked out or has forgotten the password asks the platform owner for a reset.
platform.get('/schools/:id/directors', async (c) => {
  if (!c.get('auth').isOwner) return c.json({ error: 'Only the platform owner can do this' }, 403);
  const { results } = await c.env.DB.prepare(
    "SELECT u.id,u.username,u.full_name,u.email,u.phone,u.status,CASE WHEN u.locked_until > datetime('now') THEN 1 ELSE 0 END AS locked FROM users u JOIN roles r ON r.id=u.role_id WHERE u.school_id=? AND r.code='director' ORDER BY u.id")
    .bind(Number(c.req.param('id'))).all();
  return c.json({ directors: results });
});
platform.post('/schools/:id/directors/:userId/reset-password', async (c) => {
  if (!c.get('auth').isOwner) return c.json({ error: 'Only the platform owner can do this' }, 403);
  const schoolId = Number(c.req.param('id')), userId = Number(c.req.param('userId')), { password } = await c.req.json().catch(() => ({}));
  const u = await c.env.DB.prepare("SELECT u.id FROM users u JOIN roles r ON r.id=u.role_id WHERE u.id=? AND u.school_id=? AND r.code='director'").bind(userId, schoolId).first();
  if (!u) return c.json({ error: 'Director not found in that school' }, 404);
  if (!passwordIsStrong(password)) return c.json({ error: 'Password must be at least 10 characters with letters and numbers' }, 400);
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE users SET password_hash=?, must_change_password=1, failed_attempts=0, locked_until=NULL, status='active' WHERE id=? AND school_id=?").bind(await hashPassword(password), userId, schoolId),
    c.env.DB.prepare("DELETE FROM sessions WHERE subject_type='school' AND subject_id=?").bind(userId),
  ]);
  await audit(c.env.DB, { schoolId, actorType: 'platform', actorId: c.get('auth').id, action: 'director.password_reset', entity: 'user', entityId: userId, ip: ip(c) });
  return c.json({ ok: true });
});
