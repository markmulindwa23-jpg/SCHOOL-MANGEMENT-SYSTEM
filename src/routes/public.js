import { Hono } from 'hono';
import { hashPassword, passwordIsStrong } from '../lib/crypto.js';
import { rateLimit, audit } from '../lib/db.js';
import { ip } from '../middleware.js';
import { schoolTheme, platformTheme } from '../lib/theme.js';

export const publicRoutes = new Hono();

publicRoutes.get('/plans', async (c) =>
  c.json({ plans: (await c.env.DB.prepare('SELECT code,name,billing_period,price_minor,currency,max_students,max_staff,features_json FROM subscription_plans WHERE is_active=1 ORDER BY id').all()).results }));

// Anyone can verify a receipt by its code. Only minimal facts are returned.
publicRoutes.get('/receipts/verify/:code', async (c) => {
  if (!(await rateLimit(c.env.DB, `verify:${ip(c)}`, 30, 600))) return c.json({ error: 'Too many requests' }, 429);
  const r = await c.env.DB.prepare(
    'SELECT r.receipt_no,r.total_minor,r.received_on,r.status,s.name AS school FROM receipts r JOIN schools s ON s.id=r.school_id WHERE r.verify_code=?').bind(c.req.param('code').toUpperCase()).first();
  return r ? c.json({ valid: true, receipt: r }) : c.json({ valid: false }, 404);
});

publicRoutes.post('/register-school', async (c) => {
  const b = await c.req.json().catch(() => ({}));
  if (c.env.TURNSTILE_SECRET) {
    const t = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ secret: c.env.TURNSTILE_SECRET, response: b.turnstileToken || '' }) });
    if (!(await t.json()).success) return c.json({ error: 'Verification failed' }, 400);
  }
  if (!(await rateLimit(c.env.DB, `reg:${ip(c)}`, 5, 3600))) return c.json({ error: 'Too many requests' }, 429);
  const name = typeof b.schoolName === 'string' && b.schoolName.trim().slice(0, 120);
  const dName = typeof b.directorName === 'string' && b.directorName.trim().slice(0, 100);
  const dUser = String(b.directorUsername || '').toLowerCase();
  if (!name || !dName || !/^[a-z0-9._-]{3,40}$/.test(dUser)) return c.json({ error: 'School name, director name and a valid username are required' }, 400);
  if (!passwordIsStrong(b.directorPassword)) return c.json({ error: 'Password must be at least 10 characters with letters and numbers' }, 400);
  const plan = await c.env.DB.prepare('SELECT id FROM subscription_plans WHERE code=? AND is_active=1').bind(b.planCode || 'trial').first();
  if (!plan) return c.json({ error: 'Unknown plan' }, 400);
  // school code: letters from the name plus random digits, retried on collision
  let code = '', school;
  for (let i = 0; i < 5 && !school; i++) {
    const letters = name.replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 4).padEnd(3, 'X');
    code = letters + String(Math.floor(1000 + Math.random() * 9000));
    try {
      school = await c.env.DB.prepare('INSERT INTO schools (school_code,name,email,phone,address,district,requested_plan_id) VALUES (?,?,?,?,?,?,?)')
        .bind(code, name, b.email ?? null, b.phone ?? null, b.address ?? null, b.district ?? null, plan.id).run();
    } catch { /* code collision, retry */ }
  }
  if (!school) return c.json({ error: 'Could not register. Try again.' }, 500);
  const sid = school.meta.last_row_id;
  await c.env.DB.prepare("INSERT INTO users (school_id,role_id,username,email,full_name,phone,password_hash) VALUES (?,(SELECT id FROM roles WHERE code='director'),?,?,?,?,?)")
    .bind(sid, dUser, b.email ?? null, dName, b.phone ?? null, await hashPassword(b.directorPassword)).run();
  await audit(c.env.DB, { schoolId: sid, actorType: 'public', action: 'school.register', entity: 'school', entityId: sid, ip: ip(c) });
  return c.json({ schoolCode: code, status: 'pending', message: 'Application received. You can sign in once it has been approved.' }, 201);
});

// Look of the splash and sign-in screens before anyone is signed in. A known, active school code
// gets that school's look; anything else gets the platform default.
publicRoutes.get('/theme', async (c) => {
  if (!(await rateLimit(c.env.DB, `theme:${ip(c)}`, 60, 600))) return c.json({ error: 'Too many requests' }, 429);
  const code = String(c.req.query('schoolCode') || '').toUpperCase().slice(0, 20);
  if (code) {
    const s = await c.env.DB.prepare("SELECT id FROM schools WHERE school_code=? AND status IN ('trial','active')").bind(code).first();
    if (s) return c.json(await schoolTheme(c.env.DB, s.id));
  }
  return c.json(await platformTheme(c.env.DB));
});
