import { sha256Hex } from './lib/crypto.js';
import { nowIso } from './lib/db.js';
import { TRIAL_ENDED, trialEnded } from './lib/trial.js';

export function getCookie(c, name) {
  const m = (c.req.header('cookie') || '').split(/;\s*/).find((p) => p.startsWith(name + '='));
  return m ? decodeURIComponent(m.slice(name.length + 1)) : null;
}
export function sessionCookie(token, maxAgeSec) {
  return `sid=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSec}`;
}

export const securityHeaders = async (c, next) => {
  await next();
  c.res.headers.set('X-Content-Type-Options', 'nosniff');
  c.res.headers.set('X-Frame-Options', 'DENY');
  c.res.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  c.res.headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  c.res.headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  c.res.headers.set('Cache-Control', 'no-store');
};

// Loads the session. Identity and tenant come ONLY from the server-side session row.
export const authenticate = async (c, next) => {
  const token = getCookie(c, 'sid');
  if (!token) return c.json({ error: 'Not signed in' }, 401);
  const row = await c.env.DB.prepare('SELECT * FROM sessions WHERE token_hash=?').bind(await sha256Hex(token)).first();
  if (!row || row.expires_at <= nowIso()) return c.json({ error: 'Session expired' }, 401);

  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(c.req.method)) {
    if (c.req.header('x-csrf-token') !== row.csrf_token) return c.json({ error: 'CSRF check failed' }, 403);
  }

  if (row.subject_type === 'platform') {
    const a = await c.env.DB.prepare('SELECT id,email,full_name,is_owner,is_active FROM platform_admins WHERE id=?').bind(row.subject_id).first();
    if (!a || !a.is_active) return c.json({ error: 'Account disabled' }, 403);
    c.set('auth', { type: 'platform', id: a.id, isOwner: !!a.is_owner, name: a.full_name, session: row });
  } else {
    const u = await c.env.DB.prepare(
      `SELECT u.id,u.school_id,u.branch_id,u.full_name,u.status,r.code AS role, s.status AS school_status
       FROM users u JOIN roles r ON r.id=u.role_id JOIN schools s ON s.id=u.school_id
       WHERE u.id=? AND u.school_id=?`).bind(row.subject_id, row.school_id).first();
    if (!u || u.status !== 'active') return c.json({ error: 'Account disabled' }, 403);
    if (['trial', 'active', 'suspended'].includes(u.school_status) && await trialEnded(c.env.DB, u.school_id)) return c.json({ error: TRIAL_ENDED, code: 'trial_ended' }, 403);
    if (!['trial', 'active'].includes(u.school_status)) return c.json({ error: 'School account is not active' }, 403);
    const perms = await effectivePermissions(c.env.DB, u.id, u.school_id);
    c.set('auth', { type: 'school', id: u.id, schoolId: u.school_id, branchId: u.branch_id, role: u.role, name: u.full_name, perms, session: row });
  }
  await next();
};

export async function effectivePermissions(db, userId, schoolId) {
  const { results } = await db.prepare(
    `SELECT p.code FROM users u JOIN role_permissions rp ON rp.role_id=u.role_id JOIN permissions p ON p.id=rp.permission_id
     WHERE u.id=? AND u.school_id=?
     UNION
     SELECT p.code FROM user_permissions up JOIN permissions p ON p.id=up.permission_id
     WHERE up.user_id=? AND up.school_id=? AND up.granted=1`).bind(userId, schoolId, userId, schoolId).all();
  const set = new Set(results.map((r) => r.code));
  const { results: revoked } = await db.prepare(
    `SELECT p.code FROM user_permissions up JOIN permissions p ON p.id=up.permission_id
     WHERE up.user_id=? AND up.school_id=? AND up.granted=0`).bind(userId, schoolId).all();
  for (const r of revoked) set.delete(r.code);
  return [...set];
}

export const requireSchool = async (c, next) => {
  const a = c.get('auth');
  if (a.type !== 'school') return c.json({ error: 'Forbidden' }, 403);
  await next();
};
export const requirePlatform = async (c, next) => {
  const a = c.get('auth');
  if (a.type !== 'platform') return c.json({ error: 'Forbidden' }, 403);
  await next();
};
export const need = (...codes) => async (c, next) => {
  const a = c.get('auth');
  if (a.type !== 'school' || !codes.every((x) => a.perms.includes(x))) return c.json({ error: 'You do not have permission to do this' }, 403);
  await next();
};
export const ip = (c) => c.req.header('cf-connecting-ip') || 'unknown';
