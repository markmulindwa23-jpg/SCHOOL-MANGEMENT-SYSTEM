import { TRIAL_ENDED, trialEnded } from '../lib/trial.js';
import { Hono } from 'hono';
import { hashPassword, verifyPassword, randomToken, sha256Hex, passwordIsStrong } from '../lib/crypto.js';
import { audit, rateLimit, nowIso } from '../lib/db.js';
import { sessionCookie, authenticate, ip } from '../middleware.js';

export const auth = new Hono();
const MAX_FAILS = 5, LOCK_MIN = 15, SESSION_HOURS = 12;
const plusMin = (m) => new Date(Date.now() + m * 60000).toISOString().replace('T', ' ').slice(0, 19);

async function verifyTurnstile(c, token) {
  if (!c.env.TURNSTILE_SECRET || !c.env.TURNSTILE_SITE_KEY) return true; // not configured (local dev); production sets the secret
  const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ secret: c.env.TURNSTILE_SECRET, response: token || '' }),
  });
  return !!(await r.json()).success;
}

async function startSession(c, type, subjectId, schoolId) {
  const token = randomToken(32), csrf = randomToken(16);
  await c.env.DB.prepare(
    'INSERT INTO sessions (token_hash,subject_type,subject_id,school_id,csrf_token,expires_at,ip,user_agent) VALUES (?,?,?,?,?,?,?,?)')
    .bind(await sha256Hex(token), type, subjectId, schoolId ?? null, csrf, plusMin(SESSION_HOURS * 60), ip(c), (c.req.header('user-agent') || '').slice(0, 200)).run();
  c.header('Set-Cookie', sessionCookie(token, SESSION_HOURS * 3600));
  return csrf;
}

// A single generic message for every failure so attackers cannot probe for valid accounts.
const BAD = { error: 'Invalid credentials' };

auth.post('/login', async (c) => {
  const b = await c.req.json().catch(() => ({}));
  const { schoolCode, username, password } = b;
  if (!schoolCode || !username || !password) return c.json({ error: 'School code, username and password are required' }, 400);
  if (!(await verifyTurnstile(c, b.turnstileToken))) return c.json({ error: 'Verification failed' }, 400);
  const k = `login:${ip(c)}:${String(schoolCode).toUpperCase()}:${String(username).toLowerCase()}`;
  if (!(await rateLimit(c.env.DB, k, 10, 600))) return c.json({ error: 'Too many attempts. Try again later.' }, 429);

  const u = await c.env.DB.prepare(
    `SELECT u.*, s.status AS school_status, r.code AS role FROM users u
     JOIN schools s ON s.id=u.school_id JOIN roles r ON r.id=u.role_id
     WHERE s.school_code=? AND u.username=?`).bind(String(schoolCode).toUpperCase(), String(username).toLowerCase()).first();
  if (!u) { await verifyPassword(password, 'pbkdf2$100000$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='); return c.json(BAD, 401); }
  if (u.locked_until && u.locked_until > nowIso()) return c.json({ error: 'Account temporarily locked. Try again later.' }, 423);
  const ok = await verifyPassword(password, u.password_hash);
  if (!ok) {
    const fails = u.failed_attempts + 1;
    await c.env.DB.prepare('UPDATE users SET failed_attempts=?, locked_until=? WHERE id=? AND school_id=?')
      .bind(fails >= MAX_FAILS ? 0 : fails, fails >= MAX_FAILS ? plusMin(LOCK_MIN) : null, u.id, u.school_id).run();
    await audit(c.env.DB, { schoolId: u.school_id, actorType: 'user', actorId: u.id, action: 'login.failed', ip: ip(c) });
    return c.json(BAD, 401);
  }
  if (u.status !== 'active') return c.json(BAD, 401);
  if (['trial', 'active', 'suspended'].includes(u.school_status) && await trialEnded(c.env.DB, u.school_id)) return c.json({ error: TRIAL_ENDED, code: 'trial_ended' }, 403);
  if (!['trial', 'active'].includes(u.school_status)) {
    return c.json({ error: u.school_status === 'pending' ? 'Your school application is awaiting approval' : 'This school account is not active. Contact support.' }, 403);
  }
  await c.env.DB.prepare('UPDATE users SET failed_attempts=0, locked_until=NULL WHERE id=? AND school_id=?').bind(u.id, u.school_id).run();
  const csrf = await startSession(c, 'school', u.id, u.school_id);
  await audit(c.env.DB, { schoolId: u.school_id, actorType: 'user', actorId: u.id, action: 'login.ok', ip: ip(c) });
  return c.json({ csrfToken: csrf, role: u.role, mustChangePassword: !!u.must_change_password });
});

auth.post('/platform/login', async (c) => {
  const { email, password } = await c.req.json().catch(() => ({}));
  if (!email || !password) return c.json({ error: 'Email and password are required' }, 400);
  if (!(await rateLimit(c.env.DB, `plogin:${ip(c)}`, 10, 600))) return c.json({ error: 'Too many attempts. Try again later.' }, 429);
  const a = await c.env.DB.prepare('SELECT * FROM platform_admins WHERE email=?').bind(String(email).toLowerCase()).first();
  if (!a) return c.json(BAD, 401);
  if (a.locked_until && a.locked_until > nowIso()) return c.json({ error: 'Account temporarily locked.' }, 423);
  if (!(await verifyPassword(password, a.password_hash)) || !a.is_active) {
    const f = a.failed_attempts + 1;
    await c.env.DB.prepare('UPDATE platform_admins SET failed_attempts=?, locked_until=? WHERE id=?')
      .bind(f >= MAX_FAILS ? 0 : f, f >= MAX_FAILS ? plusMin(LOCK_MIN) : null, a.id).run();
    return c.json(BAD, 401);
  }
  await c.env.DB.prepare('UPDATE platform_admins SET failed_attempts=0, locked_until=NULL WHERE id=?').bind(a.id).run();
  const csrf = await startSession(c, 'platform', a.id, null);
  await audit(c.env.DB, { actorType: 'platform', actorId: a.id, action: 'platform.login.ok', ip: ip(c) });
  return c.json({ csrfToken: csrf });
});

auth.post('/logout', authenticate, async (c) => {
  await c.env.DB.prepare('DELETE FROM sessions WHERE id=?').bind(c.get('auth').session.id).run();
  c.header('Set-Cookie', sessionCookie('', 0));
  return c.json({ ok: true });
});

auth.get('/me', authenticate, async (c) => {
  const a = c.get('auth');
  // Profile photos are optional. If the additive photo migration has not yet
  // been applied in a deployment, never let that optional column block login.
  let photo = null;
  if (a.type === 'school') {
    try {
      photo = await c.env.DB.prepare('SELECT photo_data FROM users WHERE id=? AND school_id=?')
        .bind(a.id, a.schoolId).first();
    } catch (err) {
      console.warn('Optional account photo is unavailable; continuing session confirmation', err);
    }
  }
  return c.json({ type: a.type, id: a.id, name: a.name, role: a.role ?? 'platform', schoolId: a.schoolId ?? null, permissions: a.perms ?? [], photoData: photo?.photo_data || null, csrfToken: a.session.csrf_token });
});

auth.post('/change-password', authenticate, async (c) => {
  const a = c.get('auth');
  if (a.type !== 'school') return c.json({ error: 'Forbidden' }, 403);
  const { currentPassword, newPassword } = await c.req.json().catch(() => ({}));
  if (!passwordIsStrong(newPassword)) return c.json({ error: 'Password must be at least 10 characters with letters and numbers' }, 400);
  const u = await c.env.DB.prepare('SELECT password_hash FROM users WHERE id=? AND school_id=?').bind(a.id, a.schoolId).first();
  if (!(await verifyPassword(currentPassword || '', u.password_hash))) return c.json({ error: 'Current password is incorrect' }, 400);
  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE users SET password_hash=?, must_change_password=0 WHERE id=? AND school_id=?').bind(await hashPassword(newPassword), a.id, a.schoolId),
    c.env.DB.prepare('DELETE FROM sessions WHERE subject_type=? AND subject_id=? AND id<>?').bind('school', a.id, a.session.id),
  ]);
  await audit(c.env.DB, { schoolId: a.schoolId, actorType: 'user', actorId: a.id, action: 'password.changed', ip: ip(c) });
  return c.json({ ok: true });
});

// Password reset: always answers the same, so account existence is not revealed.
// The token is returned to a mail sender (to be wired to an email provider); never in the response.
auth.post('/forgot-password', async (c) => {
  const { schoolCode, username } = await c.req.json().catch(() => ({}));
  if (!(await rateLimit(c.env.DB, `forgot:${ip(c)}`, 5, 3600))) return c.json({ error: 'Too many requests' }, 429);
  const u = schoolCode && username ? await c.env.DB.prepare(
    `SELECT u.id,u.email,u.school_id FROM users u JOIN schools s ON s.id=u.school_id WHERE s.school_code=? AND u.username=?`)
    .bind(String(schoolCode).toUpperCase(), String(username).toLowerCase()).first() : null;
  if (u && u.email) {
    const token = randomToken(32);
    await c.env.DB.prepare('INSERT INTO password_resets (token_hash,subject_type,subject_id,expires_at) VALUES (?,?,?,?)')
      .bind(await sha256Hex(token), 'school', u.id, plusMin(30)).run();
    if (c.env.sendResetEmail) await c.env.sendResetEmail(u.email, token); // email provider hook
  }
  return c.json({ ok: true, message: 'If the account exists and has an email on file, a reset link has been sent.' });
});

auth.post('/reset-password', async (c) => {
  const { token, newPassword } = await c.req.json().catch(() => ({}));
  if (!passwordIsStrong(newPassword)) return c.json({ error: 'Password must be at least 10 characters with letters and numbers' }, 400);
  const r = await c.env.DB.prepare('SELECT * FROM password_resets WHERE token_hash=? AND used_at IS NULL').bind(await sha256Hex(token || '')).first();
  if (!r || r.expires_at <= nowIso()) return c.json({ error: 'Reset link is invalid or expired' }, 400);
  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE users SET password_hash=?, failed_attempts=0, locked_until=NULL WHERE id=?').bind(await hashPassword(newPassword), r.subject_id),
    c.env.DB.prepare("UPDATE password_resets SET used_at=datetime('now') WHERE id=?").bind(r.id),
    c.env.DB.prepare("DELETE FROM sessions WHERE subject_type='school' AND subject_id=?").bind(r.subject_id),
  ]);
  return c.json({ ok: true });
});
