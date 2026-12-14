import { Hono } from 'hono';
import { authenticate, requireSchool, need, ip, effectivePermissions } from '../middleware.js';
import { audit } from '../lib/db.js';
import { hashPassword, passwordIsStrong } from '../lib/crypto.js';
import { schoolTheme, saveTheme, deleteTheme, validateTheme } from '../lib/theme.js';

export const school = new Hono();
school.use('*', authenticate, requireSchool);

// Every query below is scoped with the school id taken from the verified session,
// never from the request body, query string or URL.
const sid = (c) => c.get('auth').schoolId;
const str = (v, max = 200) => (typeof v === 'string' && v.trim() && v.length <= max ? v.trim() : null);
const photoData = (v) => (typeof v === 'string' && v.length <= 160000 && /^data:image[/](jpeg|webp|png);base64,[A-Za-z0-9+/]+={0,2}$/.test(v) ? v : null);

// A small, school-scoped directory for people who can help. Only active staff contacts are exposed.
school.get('/support/contacts', async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT u.id,u.full_name,u.phone,r.code AS role
     FROM users u JOIN roles r ON r.id=u.role_id
     WHERE u.school_id=? AND u.status='active' AND r.code NOT IN ('parent','student')
     ORDER BY CASE r.code WHEN 'director' THEN 0 WHEN 'headteacher' THEN 1 WHEN 'deputy_headteacher' THEN 2 WHEN 'bursar' THEN 3 ELSE 4 END, u.full_name
     LIMIT 60`).bind(sid(c)).all();
  return c.json({ contacts: results });
});

// Optional Cloudflare Workers AI assistant. It receives only the user's question, never school records.
school.post('/support/assistant', async (c) => {
  const b = await c.req.json().catch(() => ({}));
  const question = str(b.message, 1000);
  if (!question || question.length < 2) return c.json({ error: 'Please enter a question.' }, 400);
  if (!c.env.AI || typeof c.env.AI.run !== 'function') return c.json({ error: 'The AI assistant is not enabled for this deployment yet.' }, 503);
  try {
    const result = await c.env.AI.run('@cf/meta/llama-3.1-8b-instruct', {
      messages: [
        { role: 'system', content: 'You are Acadex Help, a friendly and practical assistant for a Ugandan school management system. Explain how to use common features such as student records, fees, receipts, cashbooks, expenses, staff accounts, permissions, appearance and offline sync. Use short clear steps and plain English. Never claim you have changed records, sent messages, issued receipts, or accessed the school database. You have no access to private student, parent, staff, finance or school records. If a question needs a human decision or account-specific data, direct the user to their Director, Bursar or school office. Do not request passwords, PINs or payment card details.' },
        { role: 'user', content: question }
      ],
      max_tokens: 350
    });
    const answer = typeof result?.response === 'string' ? result.response.trim() : '';
    if (!answer) return c.json({ error: 'The assistant did not return an answer. Please try again.' }, 502);
    return c.json({ answer });
  } catch (e) {
    console.error('Acadex AI assistant error', e);
    return c.json({ error: 'The assistant is temporarily unavailable. Please use the help topics or contact your school team.' }, 503);
  }
});

// Support requests are visible only within the signed-in user's school.
school.get('/support/tickets', async (c) => {
  const a = c.get('auth');
  const where = a.perms.includes('school.manage') ? 't.school_id=?' : 't.school_id=? AND t.created_by=?';
  const args = a.perms.includes('school.manage') ? [sid(c)] : [sid(c), a.id];
  const { results } = await c.env.DB.prepare(
    `SELECT t.id,t.category,t.subject,t.message,t.status,t.staff_response,t.created_at,t.updated_at,
       u.full_name AS created_by_name, r.code AS created_by_role,
       responder.full_name AS responded_by_name
     FROM support_tickets t
     JOIN users u ON u.id=t.created_by AND u.school_id=t.school_id
     LEFT JOIN roles r ON r.id=u.role_id
     LEFT JOIN users responder ON responder.id=t.responded_by AND responder.school_id=t.school_id
     WHERE ${where} ORDER BY CASE t.status WHEN 'open' THEN 0 WHEN 'in_progress' THEN 1 ELSE 2 END, t.created_at DESC
     LIMIT 100`).bind(...args).all();
  return c.json({ tickets: results });
});
school.post('/support/tickets', async (c) => {
  const a = c.get('auth'), b = await c.req.json().catch(() => ({}));
  const category = ['account','finance','students','academics','technical','other'].includes(b.category) ? b.category : 'other';
  const subject = str(b.subject, 120), message = str(b.message, 3000);
  if (!subject || subject.length < 4) return c.json({ error: 'Please enter a short subject (at least 4 characters)' }, 400);
  if (!message || message.length < 10) return c.json({ error: 'Please describe the problem in at least 10 characters' }, 400);
  const recent = await c.env.DB.prepare("SELECT COUNT(*) n FROM support_tickets WHERE school_id=? AND created_by=? AND created_at >= datetime('now','-1 hour')").bind(sid(c), a.id).first();
  if (recent.n >= 10) return c.json({ error: 'You have submitted several requests recently. Please wait before sending another.' }, 429);
  const r = await c.env.DB.prepare('INSERT INTO support_tickets (school_id,created_by,category,subject,message) VALUES (?,?,?,?,?)')
    .bind(sid(c), a.id, category, subject, message).run();
  await audit(c.env.DB, { schoolId: sid(c), actorType: 'user', actorId: a.id, action: 'support.ticket.create', entity: 'support_ticket', entityId: r.meta.last_row_id, detail: { category, subject }, ip: ip(c) });
  return c.json({ id: r.meta.last_row_id, status: 'open' }, 201);
});
school.patch('/support/tickets/:id', need('school.manage'), async (c) => {
  const a = c.get('auth'), id = Number(c.req.param('id')), b = await c.req.json().catch(() => ({}));
  const status = ['open','in_progress','resolved','closed'].includes(b.status) ? b.status : null;
  const response = b.response == null ? null : str(b.response, 2000);
  if (!status) return c.json({ error: 'Choose a valid support request status' }, 400);
  if (b.response != null && !response) return c.json({ error: 'Response cannot be empty' }, 400);
  const ticket = await c.env.DB.prepare('SELECT id FROM support_tickets WHERE id=? AND school_id=?').bind(id, sid(c)).first();
  if (!ticket) return c.json({ error: 'Support request not found' }, 404);
  await c.env.DB.prepare("UPDATE support_tickets SET status=?,staff_response=COALESCE(?,staff_response),responded_by=?,updated_at=datetime('now') WHERE id=? AND school_id=?")
    .bind(status, response, a.id, id, sid(c)).run();
  await audit(c.env.DB, { schoolId: sid(c), actorType: 'user', actorId: a.id, action: 'support.ticket.update', entity: 'support_ticket', entityId: id, detail: { status, responseAdded: !!response }, ip: ip(c) });
  return c.json({ ok: true });
});

school.get('/profile', async (c) => {
  const s = await c.env.DB.prepare('SELECT school_code,name,status,email,phone,address,district,currency,primary_color,secondary_color FROM schools WHERE id=?').bind(sid(c)).first();
  return c.json({ school: s });
});
school.patch('/profile', need('school.manage'), async (c) => {
  const b = await c.req.json().catch(() => ({}));
  const map = { name: 'name', email: 'email', phone: 'phone', address: 'address', district: 'district', currency: 'currency', primaryColor: 'primary_color', secondaryColor: 'secondary_color' };
  const sets = [], args = [];
  for (const [k, col] of Object.entries(map)) if (k in b) {
    if (col.endsWith('_color') && !/^#[0-9a-fA-F]{6}$/.test(b[k])) return c.json({ error: 'Colours must look like #1f4e79' }, 400);
    sets.push(`${col}=?`); args.push(b[k]);
  }
  if (!sets.length) return c.json({ error: 'Nothing to update' }, 400);
  await c.env.DB.prepare(`UPDATE schools SET ${sets.join(',')} WHERE id=?`).bind(...args, sid(c)).run();
  await audit(c.env.DB, { schoolId: sid(c), actorType: 'user', actorId: c.get('auth').id, action: 'school.profile.update', ip: ip(c) });
  return c.json({ ok: true });
});

// ---- Appearance: every signed-in user reads it, only school.manage (the Director) changes it ----
school.get('/theme', async (c) => c.json(await schoolTheme(c.env.DB, sid(c))));
school.put('/theme', need('school.manage'), async (c) => {
  const b = await c.req.json().catch(() => null);
  const cur = await schoolTheme(c.env.DB, sid(c));
  const v = validateTheme(b, cur.theme);
  if (v.error) return c.json({ error: v.error }, 400);
  await saveTheme(c.env.DB, sid(c), v.theme);
  await audit(c.env.DB, { schoolId: sid(c), actorType: 'user', actorId: c.get('auth').id, action: 'school.theme.update', entity: 'theme', detail: { changed: Object.keys(b).filter((k) => k !== 'logo') , logo: 'logo' in b }, ip: ip(c) });
  return c.json(await schoolTheme(c.env.DB, sid(c)));
});
school.delete('/theme', need('school.manage'), async (c) => {
  await deleteTheme(c.env.DB, sid(c));
  await audit(c.env.DB, { schoolId: sid(c), actorType: 'user', actorId: c.get('auth').id, action: 'school.theme.reset', entity: 'theme', ip: ip(c) });
  return c.json(await schoolTheme(c.env.DB, sid(c)));
});

// ---- Users and permissions ----
const ROLE_RANK = { director: 100, headteacher: 80, deputy: 70, bursar: 50, secretary: 50, teacher: 40, librarian: 35, storekeeper: 34, accountant: 33, transport_officer: 32, school_nurse: 31, support_staff: 30, parent: 10, student: 10 };

school.get('/users', need('users.manage'), async (c) => {
  const { results } = await c.env.DB.prepare(
    'SELECT u.id,u.username,u.full_name,u.email,u.phone,u.photo_data,u.status,u.must_change_password,u.created_at,r.code AS role FROM users u JOIN roles r ON r.id=u.role_id WHERE u.school_id=? ORDER BY u.id').bind(sid(c)).all();
  return c.json({ users: results });
});
// Parent records the Director can attach a new parent login to.
school.get('/parents', need('users.manage'), async (c) => {
  const q = `%${String(c.req.query('q') || '').slice(0, 60)}%`;
  const { results } = await c.env.DB.prepare(
    `SELECT p.id,p.full_name,p.phone,p.user_id,
       (SELECT GROUP_CONCAT(s.first_name||' '||s.last_name, ', ') FROM student_parents sp JOIN students s ON s.school_id=sp.school_id AND s.id=sp.student_id WHERE sp.school_id=p.school_id AND sp.parent_id=p.id) AS children
     FROM parents p WHERE p.school_id=? AND (p.full_name LIKE ? OR p.phone LIKE ?) ORDER BY p.full_name LIMIT 30`).bind(sid(c), q, q).all();
  return c.json({ parents: results });
});
async function staffRoomLeft(c, roleCode) {
  if (['parent', 'student'].includes(roleCode)) return true;
  const cnt = await c.env.DB.prepare("SELECT COUNT(*) n FROM users WHERE school_id=? AND role_id IN (SELECT id FROM roles WHERE code NOT IN ('parent','student'))").bind(sid(c)).first();
  const lim = await planLimits(c.env.DB, sid(c));
  return lim.max_staff == null || cnt.n < lim.max_staff;
}
school.post('/users', need('users.manage'), async (c) => {
  const a = c.get('auth'), b = await c.req.json().catch(() => ({}));
  const role = await c.env.DB.prepare('SELECT id,code FROM roles WHERE code=?').bind(b.role).first();
  if (!role) return c.json({ error: 'Unknown role' }, 400);
  // No privilege escalation: you cannot create someone with a rank above or equal to your own, except the Director.
  if (a.role !== 'director' && ROLE_RANK[role.code] >= ROLE_RANK[a.role]) return c.json({ error: 'You cannot create a user with that role' }, 403);
  if (role.code === 'director' && a.role !== 'director') return c.json({ error: 'Only a Director can create a Director' }, 403);
  const username = str(b.username, 40)?.toLowerCase(), fullName = str(b.fullName);
  if (!username || !fullName || !/^[a-z0-9._-]+$/.test(username)) return c.json({ error: 'Valid username and full name are required' }, 400);
  if (!passwordIsStrong(b.password)) return c.json({ error: 'Password must be at least 10 characters with letters and numbers' }, 400);
  const dup = await c.env.DB.prepare('SELECT 1 FROM users WHERE school_id=? AND username=?').bind(sid(c), username).first();
  if (dup) return c.json({ error: 'That username is taken' }, 409);
  let parentRow = null;
  if (b.parentId != null && b.parentId !== '') {
    if (role.code !== 'parent') return c.json({ error: 'Only a parent login can be linked to a parent record' }, 400);
    parentRow = await c.env.DB.prepare('SELECT id,user_id FROM parents WHERE id=? AND school_id=?').bind(Number(b.parentId), sid(c)).first();
    if (!parentRow) return c.json({ error: 'Parent record not found' }, 404);
    if (parentRow.user_id) return c.json({ error: 'That parent already has a login' }, 409);
  }
  const cnt = await c.env.DB.prepare("SELECT COUNT(*) n FROM users WHERE school_id=? AND role_id IN (SELECT id FROM roles WHERE code NOT IN ('parent','student'))").bind(sid(c)).first();
  const lim = await planLimits(c.env.DB, sid(c));
  if (!['parent', 'student'].includes(role.code) && lim.max_staff != null && cnt.n >= lim.max_staff) return c.json({ error: 'Staff limit for your plan has been reached' }, 402);
  const r = await c.env.DB.prepare('INSERT INTO users (school_id,role_id,username,email,full_name,phone,password_hash,must_change_password) VALUES (?,?,?,?,?,?,?,1)')
    .bind(sid(c), role.id, username, b.email ?? null, fullName, b.phone ?? null, await hashPassword(b.password)).run();
  if (parentRow) await c.env.DB.prepare('UPDATE parents SET user_id=? WHERE id=? AND school_id=? AND user_id IS NULL').bind(r.meta.last_row_id, parentRow.id, sid(c)).run();
  await audit(c.env.DB, { schoolId: sid(c), actorType: 'user', actorId: a.id, action: 'user.create', entity: 'user', entityId: r.meta.last_row_id, detail: { role: role.code, parentId: parentRow?.id }, ip: ip(c) });
  return c.json({ id: r.meta.last_row_id }, 201);
});
// Update an account portrait with the same role hierarchy used for account management.
school.put('/users/:id/photo', async (c) => {
  const a = c.get('auth'), id = Number(c.req.param('id')), b = await c.req.json().catch(() => ({}));
  const target = await c.env.DB.prepare('SELECT r.code role FROM users u JOIN roles r ON r.id=u.role_id WHERE u.id=? AND u.school_id=?').bind(id, sid(c)).first();
  if (!target) return c.json({ error: 'User not found' }, 404);
  if (id !== a.id && !a.perms?.includes('users.manage')) return c.json({ error: 'You can only update your own profile photo' }, 403);
  if (id !== a.id && a.role !== 'director' && ROLE_RANK[target.role] >= ROLE_RANK[a.role]) return c.json({ error: 'Forbidden' }, 403);
  if (b.photoData !== null && !photoData(b.photoData)) return c.json({ error: 'Choose a valid JPG, PNG or WebP photo under 120 KB after compression' }, 400);
  await c.env.DB.prepare('UPDATE users SET photo_data=? WHERE id=? AND school_id=?').bind(b.photoData || null, id, sid(c)).run();
  await audit(c.env.DB, { schoolId: sid(c), actorType: 'user', actorId: a.id, action: 'user.photo.update', entity: 'user', entityId: id, ip: ip(c) });
  return c.json({ ok: true });
});

school.post('/users/:id/status', need('users.manage'), async (c) => {
  const { status } = await c.req.json().catch(() => ({}));
  if (!['active', 'disabled'].includes(status)) return c.json({ error: 'Invalid status' }, 400);
  const id = Number(c.req.param('id'));
  if (id === c.get('auth').id) return c.json({ error: 'You cannot change your own status' }, 400);
  const t = await c.env.DB.prepare('SELECT r.code role FROM users u JOIN roles r ON r.id=u.role_id WHERE u.id=? AND u.school_id=?').bind(id, sid(c)).first();
  if (!t) return c.json({ error: 'User not found' }, 404);
  if (c.get('auth').role !== 'director' && ROLE_RANK[t.role] >= ROLE_RANK[c.get('auth').role]) return c.json({ error: 'Forbidden' }, 403);
  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE users SET status=? WHERE id=? AND school_id=?').bind(status, id, sid(c)),
    c.env.DB.prepare('DELETE FROM sessions WHERE subject_type=? AND subject_id=?').bind('school', id),
  ]);
  await audit(c.env.DB, { schoolId: sid(c), actorType: 'user', actorId: c.get('auth').id, action: 'user.status', entity: 'user', entityId: id, detail: { status }, ip: ip(c) });
  return c.json({ ok: true });
});
// Edit a person's details or role.
school.patch('/users/:id', need('users.manage'), async (c) => {
  const a = c.get('auth'), id = Number(c.req.param('id')), b = await c.req.json().catch(() => ({}));
  const t = await c.env.DB.prepare('SELECT u.id,u.full_name,u.email,u.phone,r.code role FROM users u JOIN roles r ON r.id=u.role_id WHERE u.id=? AND u.school_id=?').bind(id, sid(c)).first();
  if (!t) return c.json({ error: 'User not found' }, 404);
  if (id !== a.id && a.role !== 'director' && ROLE_RANK[t.role] >= ROLE_RANK[a.role]) return c.json({ error: 'Forbidden' }, 403);
  const sets = [], args = [], changed = {};
  if ('fullName' in b) { const v = str(b.fullName); if (!v) return c.json({ error: 'Full name is required' }, 400); sets.push('full_name=?'); args.push(v); changed.fullName = true; }
  for (const [k, col, max] of [['email', 'email', 120], ['phone', 'phone', 40]]) if (k in b) {
    if (b[k] !== null && b[k] !== '' && !str(b[k], max)) return c.json({ error: `Invalid ${k}` }, 400);
    sets.push(`${col}=?`); args.push(b[k] ? String(b[k]).trim() : null); changed[k] = true;
  }
  let newRole = null;
  if ('role' in b && b.role !== t.role) {
    if (id === a.id) return c.json({ error: 'You cannot change your own role' }, 400);
    newRole = await c.env.DB.prepare('SELECT id,code FROM roles WHERE code=?').bind(b.role).first();
    if (!newRole) return c.json({ error: 'Unknown role' }, 400);
    if (a.role !== 'director' && ROLE_RANK[newRole.code] >= ROLE_RANK[a.role]) return c.json({ error: 'You cannot give someone that role' }, 403);
    if (!(await staffRoomLeft(c, newRole.code)) && ['parent', 'student'].includes(t.role)) return c.json({ error: 'Staff limit for your plan has been reached' }, 402);
    sets.push('role_id=?'); args.push(newRole.id); changed.role = { from: t.role, to: newRole.code };
  }
  if (!sets.length) return c.json({ error: 'Nothing to change' }, 400);
  const stmts = [c.env.DB.prepare(`UPDATE users SET ${sets.join(',')} WHERE id=? AND school_id=?`).bind(...args, id, sid(c))];
  if (newRole && newRole.code !== 'parent') stmts.push(c.env.DB.prepare('UPDATE parents SET user_id=NULL WHERE user_id=? AND school_id=?').bind(id, sid(c)));
  await c.env.DB.batch(stmts);
  await audit(c.env.DB, { schoolId: sid(c), actorType: 'user', actorId: a.id, action: 'user.update', entity: 'user', entityId: id, detail: changed, ip: ip(c) });
  return c.json({ ok: true });
});
// Director sets a new temporary password (for someone who forgot theirs). They must change it at next sign-in.
school.post('/users/:id/reset-password', need('users.manage'), async (c) => {
  const a = c.get('auth'), id = Number(c.req.param('id')), { password } = await c.req.json().catch(() => ({}));
  if (id === a.id) return c.json({ error: 'Use Change password for your own account' }, 400);
  const t = await c.env.DB.prepare('SELECT r.code role FROM users u JOIN roles r ON r.id=u.role_id WHERE u.id=? AND u.school_id=?').bind(id, sid(c)).first();
  if (!t) return c.json({ error: 'User not found' }, 404);
  if (a.role !== 'director' && ROLE_RANK[t.role] >= ROLE_RANK[a.role]) return c.json({ error: 'Forbidden' }, 403);
  if (!passwordIsStrong(password)) return c.json({ error: 'Password must be at least 10 characters with letters and numbers' }, 400);
  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE users SET password_hash=?, must_change_password=1, failed_attempts=0, locked_until=NULL WHERE id=? AND school_id=?').bind(await hashPassword(password), id, sid(c)),
    c.env.DB.prepare("DELETE FROM sessions WHERE subject_type='school' AND subject_id=?").bind(id),
  ]);
  await audit(c.env.DB, { schoolId: sid(c), actorType: 'user', actorId: a.id, action: 'user.password_reset', entity: 'user', entityId: id, ip: ip(c) });
  return c.json({ ok: true });
});
// Director assigns extra permissions. A grantor can only grant permissions they hold themselves.
school.put('/users/:id/permissions', need('users.manage'), async (c) => {
  const a = c.get('auth'), id = Number(c.req.param('id'));
  const { grant = [], revoke = [] } = await c.req.json().catch(() => ({}));
  const t = await c.env.DB.prepare('SELECT r.code role FROM users u JOIN roles r ON r.id=u.role_id WHERE u.id=? AND u.school_id=?').bind(id, sid(c)).first();
  if (!t) return c.json({ error: 'User not found' }, 404);
  if (id === a.id) return c.json({ error: 'You cannot change your own permissions' }, 400);
  if (a.role !== 'director' && ROLE_RANK[t.role] >= ROLE_RANK[a.role]) return c.json({ error: 'Forbidden' }, 403);
  for (const code of grant) if (!a.perms.includes(code)) return c.json({ error: `You cannot grant a permission you do not hold: ${code}` }, 403);
  const stmts = [];
  for (const [codes, granted] of [[grant, 1], [revoke, 0]]) for (const code of codes) {
    stmts.push(c.env.DB.prepare(
      `INSERT INTO user_permissions (school_id,user_id,permission_id,granted,granted_by)
       SELECT ?,?,id,?,? FROM permissions WHERE code=?
       ON CONFLICT(user_id,permission_id) DO UPDATE SET granted=excluded.granted, granted_by=excluded.granted_by`).bind(sid(c), id, granted, a.id, code));
  }
  if (stmts.length) await c.env.DB.batch(stmts);
  await audit(c.env.DB, { schoolId: sid(c), actorType: 'user', actorId: a.id, action: 'user.permissions', entity: 'user', entityId: id, detail: { grant, revoke }, ip: ip(c) });
  return c.json({ ok: true });
});

// ---- Classes ----
school.get('/classes', need('students.read'), async (c) =>
  c.json({ classes: (await c.env.DB.prepare('SELECT id,name,stream,level_order FROM classes WHERE school_id=? ORDER BY level_order,name,stream').bind(sid(c)).all()).results }));
school.post('/classes', need('school.manage'), async (c) => {
  const b = await c.req.json().catch(() => ({}));
  const name = str(b.name, 60);
  if (!name) return c.json({ error: 'Class name is required' }, 400);
  try {
    const r = await c.env.DB.prepare('INSERT INTO classes (school_id,name,stream,level_order) VALUES (?,?,?,?)').bind(sid(c), name, b.stream || '', Number(b.levelOrder) || 0).run();
    return c.json({ id: r.meta.last_row_id }, 201);
  } catch { return c.json({ error: 'That class already exists' }, 409); }
});

// ---- Students ----
async function planLimits(db, schoolId) {
  return (await db.prepare(
    `SELECT p.max_students, p.max_staff FROM subscriptions s JOIN subscription_plans p ON p.id=s.plan_id WHERE s.school_id=? ORDER BY s.id DESC LIMIT 1`).bind(schoolId).first()) || {};
}
school.get('/students', need('students.read'), async (c) => {
  const { q, classId, status } = c.req.query();
  const where = ['s.school_id=?'], args = [sid(c)];
  if (q) { where.push("(s.first_name LIKE ? OR s.last_name LIKE ? OR s.admission_no LIKE ?)"); args.push(`%${q}%`, `%${q}%`, `%${q}%`); }
  if (classId) { where.push('s.class_id=?'); args.push(Number(classId)); }
  where.push('s.status=?'); args.push(status || 'active');
  const { results } = await c.env.DB.prepare(
    `SELECT s.id,s.admission_no,s.first_name,s.last_name,s.gender,s.photo_data,s.class_id,c.name AS class_name,s.status
     FROM students s LEFT JOIN classes c ON c.school_id=s.school_id AND c.id=s.class_id
     WHERE ${where.join(' AND ')} ORDER BY s.last_name,s.first_name LIMIT 500`).bind(...args).all();
  return c.json({ students: results });
});
school.get('/students/:id', need('students.read'), async (c) => {
  const s = await c.env.DB.prepare('SELECT * FROM students WHERE id=? AND school_id=?').bind(Number(c.req.param('id')), sid(c)).first();
  if (!s) return c.json({ error: 'Student not found' }, 404);
  const parents = await c.env.DB.prepare(
    'SELECT p.id,p.full_name,p.phone,sp.relationship FROM student_parents sp JOIN parents p ON p.school_id=sp.school_id AND p.id=sp.parent_id WHERE sp.school_id=? AND sp.student_id=?').bind(sid(c), s.id).all();
  return c.json({ student: s, parents: parents.results });
});
school.post('/students', need('students.write'), async (c) => {
  const b = await c.req.json().catch(() => ({}));
  const first = str(b.firstName, 60), last = str(b.lastName, 60);
  if (!first || !last) return c.json({ error: 'First and last name are required' }, 400);
  if (b.gender && !['M', 'F'].includes(b.gender)) return c.json({ error: 'Gender must be M or F' }, 400);
  const lim = await planLimits(c.env.DB, sid(c));
  if (lim.max_students != null) {
    const n = await c.env.DB.prepare("SELECT COUNT(*) n FROM students WHERE school_id=? AND status='active'").bind(sid(c)).first();
    if (n.n >= lim.max_students) return c.json({ error: 'Student limit for your plan has been reached. Upgrade to admit more students.' }, 402);
  }
  // class must belong to this school (also enforced by the composite foreign key)
  if (b.classId) {
    const ok = await c.env.DB.prepare('SELECT 1 FROM classes WHERE id=? AND school_id=?').bind(Number(b.classId), sid(c)).first();
    if (!ok) return c.json({ error: 'Class not found' }, 400);
  }
  const admission = str(b.admissionNo, 30) || await nextAdmissionNo(c.env.DB, sid(c));
  try {
    const r = await c.env.DB.prepare(
      "INSERT INTO students (school_id,admission_no,first_name,last_name,other_names,gender,date_of_birth,class_id,admitted_on) VALUES (?,?,?,?,?,?,?,?,date('now'))")
      .bind(sid(c), admission, first, last, b.otherNames ?? null, b.gender ?? null, b.dateOfBirth ?? null, b.classId ? Number(b.classId) : null).run();
    await c.env.DB.prepare('INSERT INTO student_history (school_id,student_id,event,created_by) VALUES (?,?,?,?)').bind(sid(c), r.meta.last_row_id, 'admitted', c.get('auth').id).run();
    await audit(c.env.DB, { schoolId: sid(c), actorType: 'user', actorId: c.get('auth').id, action: 'student.admit', entity: 'student', entityId: r.meta.last_row_id, ip: ip(c) });
    return c.json({ id: r.meta.last_row_id, admissionNo: admission }, 201);
  } catch { return c.json({ error: 'That admission number already exists' }, 409); }
});
async function nextAdmissionNo(db, schoolId) {
  const r = await db.prepare(
    "INSERT INTO app_settings (school_id,key,value) VALUES (?,'admission_seq','1') ON CONFLICT(school_id,key) DO UPDATE SET value=CAST(value AS INTEGER)+1 RETURNING value").bind(schoolId).first();
  return `${new Date().getFullYear()}/${String(r.value).padStart(4, '0')}`;
}
// Update a student's portrait; the verified session supplies the school scope.
school.put('/students/:id/photo', need('students.write'), async (c) => {
  const id = Number(c.req.param('id')), b = await c.req.json().catch(() => ({}));
  if (!await c.env.DB.prepare('SELECT 1 FROM students WHERE id=? AND school_id=?').bind(id, sid(c)).first()) return c.json({ error: 'Student not found' }, 404);
  if (b.photoData !== null && !photoData(b.photoData)) return c.json({ error: 'Choose a valid JPG, PNG or WebP photo under 120 KB after compression' }, 400);
  await c.env.DB.prepare('UPDATE students SET photo_data=? WHERE id=? AND school_id=?').bind(b.photoData || null, id, sid(c)).run();
  await audit(c.env.DB, { schoolId: sid(c), actorType: 'user', actorId: c.get('auth').id, action: 'student.photo.update', entity: 'student', entityId: id, ip: ip(c) });
  return c.json({ ok: true });
});

school.post('/students/:id/parents', need('students.write'), async (c) => {
  const id = Number(c.req.param('id')), b = await c.req.json().catch(() => ({}));
  const s = await c.env.DB.prepare('SELECT id FROM students WHERE id=? AND school_id=?').bind(id, sid(c)).first();
  if (!s) return c.json({ error: 'Student not found' }, 404);
  let parentId = Number(b.parentId) || null;
  if (parentId) {
    const ok = await c.env.DB.prepare('SELECT 1 FROM parents WHERE id=? AND school_id=?').bind(parentId, sid(c)).first();
    if (!ok) return c.json({ error: 'Parent not found' }, 404);
  } else {
    const name = str(b.fullName);
    if (!name) return c.json({ error: 'Parent name is required' }, 400);
    parentId = (await c.env.DB.prepare('INSERT INTO parents (school_id,full_name,phone,email) VALUES (?,?,?,?)').bind(sid(c), name, b.phone ?? null, b.email ?? null).run()).meta.last_row_id;
  }
  await c.env.DB.prepare('INSERT OR REPLACE INTO student_parents (school_id,student_id,parent_id,relationship,is_primary) VALUES (?,?,?,?,?)')
    .bind(sid(c), id, parentId, b.relationship ?? null, b.isPrimary ? 1 : 0).run();
  return c.json({ parentId }, 201);
});
// Link a parent record to a login account so the parent can use the portal.
school.post('/parents/:id/link-user', need('users.manage'), async (c) => {
  const { userId } = await c.req.json().catch(() => ({}));
  const u = await c.env.DB.prepare("SELECT 1 FROM users u JOIN roles r ON r.id=u.role_id WHERE u.id=? AND u.school_id=? AND r.code='parent'").bind(Number(userId), sid(c)).first();
  if (!u) return c.json({ error: 'Parent user not found' }, 404);
  const r = await c.env.DB.prepare('UPDATE parents SET user_id=? WHERE id=? AND school_id=?').bind(Number(userId), Number(c.req.param('id')), sid(c)).run();
  return r.meta.changes ? c.json({ ok: true }) : c.json({ error: 'Parent not found' }, 404);
});

// ---- Parent portal: a parent sees only their own linked children ----
school.get('/family/children', need('portal.family'), async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT s.id,s.admission_no,s.first_name,s.last_name,c.name AS class_name,
       COALESCE((SELECT SUM(amount_minor) FROM student_ledgers l WHERE l.school_id=s.school_id AND l.student_id=s.id),0) AS balance_minor
     FROM parents p JOIN student_parents sp ON sp.school_id=p.school_id AND sp.parent_id=p.id
     JOIN students s ON s.school_id=sp.school_id AND s.id=sp.student_id
     LEFT JOIN classes c ON c.school_id=s.school_id AND c.id=s.class_id
     WHERE p.school_id=? AND p.user_id=?`).bind(sid(c), c.get('auth').id).all();
  return c.json({ children: results });
});
school.get('/family/children/:id/receipts', need('portal.family'), async (c) => {
  const studentId=Number(c.req.param('id')),schoolId=sid(c),userId=c.get('auth').id;
  const own=await c.env.DB.prepare('SELECT 1 FROM parents p JOIN student_parents sp ON sp.school_id=p.school_id AND sp.parent_id=p.id WHERE p.school_id=? AND p.user_id=? AND sp.student_id=?')
    .bind(schoolId,userId,studentId).first();
  if(!own)return c.json({error:'Student not found'},404);
  const {results}=await c.env.DB.prepare(
    `SELECT r.id,r.receipt_no,r.payer_name,r.total_minor,r.method,r.received_on,r.verify_code,ra.amount_minor AS allocated_minor
     FROM receipt_allocations ra JOIN receipts r ON r.school_id=ra.school_id AND r.id=ra.receipt_id
     WHERE ra.school_id=? AND ra.student_id=? AND r.status='posted'
     ORDER BY r.received_on DESC,r.id DESC`
  ).bind(schoolId,studentId).all();
  return c.json({receipts:results});
});
school.get('/family/children/:id/ledger', need('portal.family'), async (c) => {
  const id = Number(c.req.param('id'));
  const own = await c.env.DB.prepare(
    'SELECT 1 FROM parents p JOIN student_parents sp ON sp.school_id=p.school_id AND sp.parent_id=p.id WHERE p.school_id=? AND p.user_id=? AND sp.student_id=?')
    .bind(sid(c), c.get('auth').id, id).first();
  if (!own) return c.json({ error: 'Student not found' }, 404);
  return c.json(await ledgerFor(c.env.DB, sid(c), id));
});

export async function ledgerFor(db, schoolId, studentId) {
  const { results } = await db.prepare(
    `SELECT id,entry_type,amount_minor,description,term_id,receipt_id,created_at FROM student_ledgers WHERE school_id=? AND student_id=? ORDER BY id`).bind(schoolId, studentId).all();
  let run = 0;
  const entries = results.map((e) => ({ ...e, running_balance_minor: (run += e.amount_minor) }));
  return { entries, balanceMinor: run };
}

// ---- Daily attendance ----
const validDay = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
  && !Number.isNaN(Date.parse(value + 'T00:00:00Z'))
  && new Date(value + 'T00:00:00Z').toISOString().slice(0, 10) === value;
async function teacherCanTakeAttendance(db, auth, classId) {
  if (auth.role !== 'teacher') return true;
  return !!(await db.prepare(
    'SELECT 1 FROM teacher_assignments WHERE school_id=? AND teacher_user_id=? AND class_id=? LIMIT 1'
  ).bind(auth.schoolId, auth.id, classId).first());
}
school.get('/attendance', need('academics.read'), async (c) => {
  const classId = Number(c.req.query('classId')), day = c.req.query('day'), schoolId = sid(c);
  if (!Number.isInteger(classId) || classId <= 0 || !validDay(day)) return c.json({ error: 'A valid class and date are required' }, 400);
  const cls = await c.env.DB.prepare('SELECT id,name,stream FROM classes WHERE id=? AND school_id=?').bind(classId, schoolId).first();
  if (!cls) return c.json({ error: 'Class not found' }, 404);
  if (!(await teacherCanTakeAttendance(c.env.DB, c.get('auth'), classId))) return c.json({ error: 'You are not assigned to this class' }, 403);
  const { results } = await c.env.DB.prepare(
    `SELECT s.id,s.admission_no,s.first_name,s.last_name,s.other_names,a.status,a.recorded_by
     FROM students s LEFT JOIN attendance a
       ON a.school_id=s.school_id AND a.student_id=s.id AND a.day=?
     WHERE s.school_id=? AND s.class_id=? AND s.status='active'
     ORDER BY s.first_name,s.last_name,s.admission_no`
  ).bind(day, schoolId, classId).all();
  return c.json({ class: cls, day, students: results });
});
school.post('/attendance/bulk', need('attendance.write'), async (c) => {
  const b = await c.req.json().catch(() => ({})), schoolId = sid(c), auth = c.get('auth');
  const classId = Number(b.classId), day = b.day, records = b.records;
  if (!Number.isInteger(classId) || classId <= 0 || !validDay(day) || !Array.isArray(records) || !records.length || records.length > 500) {
    return c.json({ error: 'A valid class, date and 1–500 attendance records are required' }, 400);
  }
  const cls = await c.env.DB.prepare('SELECT id FROM classes WHERE id=? AND school_id=?').bind(classId, schoolId).first();
  if (!cls) return c.json({ error: 'Class not found' }, 404);
  if (!(await teacherCanTakeAttendance(c.env.DB, auth, classId))) return c.json({ error: 'You are not assigned to this class' }, 403);
  const allowed = new Set(['present','absent','late','excused']), seen = new Set();
  for (const row of records) {
    const studentId = Number(row?.studentId);
    if (!Number.isInteger(studentId) || studentId <= 0 || !allowed.has(row?.status) || seen.has(studentId)) {
      return c.json({ error: 'Each student must appear once with a valid attendance status' }, 400);
    }
    seen.add(studentId);
  }
  const ids = [...seen];
  const placeholders = ids.map(() => '?').join(',');
  const found = await c.env.DB.prepare(
    `SELECT id FROM students WHERE school_id=? AND class_id=? AND status='active' AND id IN (${placeholders})`
  ).bind(schoolId, classId, ...ids).all();
  if (found.results.length !== ids.length) return c.json({ error: 'One or more students do not belong to this active class' }, 404);
  const statements = records.map(row => c.env.DB.prepare(
    `INSERT INTO attendance (school_id,student_id,class_id,day,status,recorded_by)
     VALUES (?,?,?,?,?,?)
     ON CONFLICT(school_id,student_id,day) DO UPDATE SET
       class_id=excluded.class_id,status=excluded.status,recorded_by=excluded.recorded_by`
  ).bind(schoolId, Number(row.studentId), classId, day, row.status, auth.id));
  await c.env.DB.batch(statements);
  await audit(c.env.DB, { schoolId, actorType: 'user', actorId: auth.id, action: 'attendance.record', entity: 'class', entityId: classId, detail: { day, count: records.length }, ip: ip(c) });
  return c.json({ saved: records.length, day, classId });
});

// ---- Academic years and terms ----
school.get('/academic/terms', need('academics.read'), async (c) =>
  c.json({ terms: (await c.env.DB.prepare(
    `SELECT t.id,t.name,t.starts_on,t.ends_on,t.is_current,y.name AS year FROM academic_terms t JOIN academic_years y ON y.school_id=t.school_id AND y.id=t.academic_year_id
     WHERE t.school_id=? ORDER BY t.starts_on`).bind(sid(c)).all()).results }));
school.post('/academic/years', need('school.manage'), async (c) => {
  const b = await c.req.json().catch(() => ({}));
  if (!str(b.name, 40) || !b.startsOn || !b.endsOn || b.startsOn >= b.endsOn) return c.json({ error: 'Name and a valid date range are required' }, 400);
  try {
    const r = await c.env.DB.prepare('INSERT INTO academic_years (school_id,name,starts_on,ends_on,is_current) VALUES (?,?,?,?,?)').bind(sid(c), b.name, b.startsOn, b.endsOn, b.isCurrent ? 1 : 0).run();
    return c.json({ id: r.meta.last_row_id }, 201);
  } catch { return c.json({ error: 'That academic year already exists' }, 409); }
});
school.post('/academic/terms', need('school.manage'), async (c) => {
  const b = await c.req.json().catch(() => ({}));
  const y = await c.env.DB.prepare('SELECT 1 FROM academic_years WHERE id=? AND school_id=?').bind(Number(b.academicYearId), sid(c)).first();
  if (!y) return c.json({ error: 'Academic year not found' }, 404);
  if (!str(b.name, 40) || !b.startsOn || !b.endsOn || b.startsOn >= b.endsOn) return c.json({ error: 'Name and a valid date range are required' }, 400);
  try {
    const r = await c.env.DB.prepare('INSERT INTO academic_terms (school_id,academic_year_id,name,starts_on,ends_on,is_current) VALUES (?,?,?,?,?,?)')
      .bind(sid(c), Number(b.academicYearId), b.name, b.startsOn, b.endsOn, b.isCurrent ? 1 : 0).run();
    return c.json({ id: r.meta.last_row_id }, 201);
  } catch { return c.json({ error: 'That term already exists' }, 409); }
});
school.get('/fee-items', need('finance.read'), async (c) =>
  c.json({ feeItems: (await c.env.DB.prepare('SELECT id,name FROM fee_items WHERE school_id=?').bind(sid(c)).all()).results }));

school.get('/permissions', need('users.manage'), async (c) =>
  c.json({ permissions: (await c.env.DB.prepare('SELECT code,description FROM permissions ORDER BY code').all()).results, mine: c.get('auth').perms }));
school.get('/users/:id/permissions', need('users.manage'), async (c) => {
  const id = Number(c.req.param('id'));
  const u = await c.env.DB.prepare('SELECT 1 FROM users WHERE id=? AND school_id=?').bind(id, sid(c)).first();
  if (!u) return c.json({ error: 'User not found' }, 404);
  return c.json({ permissions: await effectivePermissions(c.env.DB, id, sid(c)) });
});


// ---- Subjects, assessments and marks ----
async function teacherCanMark(db, auth, classId, subjectId) {
  if (auth.role !== 'teacher') return true;
  return !!(await db.prepare(
    'SELECT 1 FROM teacher_assignments WHERE school_id=? AND teacher_user_id=? AND class_id=? AND subject_id=? LIMIT 1'
  ).bind(auth.schoolId, auth.id, classId, subjectId).first());
}
school.get('/academic/subjects', need('academics.read'), async (c) =>
  c.json({ subjects: (await c.env.DB.prepare(
    'SELECT id,name,code FROM subjects WHERE school_id=? ORDER BY name'
  ).bind(sid(c)).all()).results }));
school.post('/academic/subjects', need('school.manage'), async (c) => {
  const b = await c.req.json().catch(() => ({})), name = str(b.name, 80), code = b.code == null ? null : str(b.code, 20);
  if (!name) return c.json({ error: 'Subject name is required' }, 400);
  try {
    const r = await c.env.DB.prepare('INSERT INTO subjects (school_id,name,code) VALUES (?,?,?)')
      .bind(sid(c), name, code).run();
    await audit(c.env.DB, { schoolId: sid(c), actorType: 'user', actorId: c.get('auth').id, action: 'academic.subject.create', entity: 'subject', entityId: r.meta.last_row_id, detail: { name, code }, ip: ip(c) });
    return c.json({ id: r.meta.last_row_id }, 201);
  } catch { return c.json({ error: 'That subject already exists' }, 409); }
});
school.get('/academic/assessments', need('academics.read'), async (c) => {
  const classId = c.req.query('classId'), termId = c.req.query('termId');
  const clauses = ['a.school_id=?'], args = [sid(c)];
  if (classId) { if (!Number.isInteger(Number(classId)) || Number(classId) <= 0) return c.json({ error: 'Invalid class' }, 400); clauses.push('a.class_id=?'); args.push(Number(classId)); }
  if (termId) { if (!Number.isInteger(Number(termId)) || Number(termId) <= 0) return c.json({ error: 'Invalid term' }, 400); clauses.push('a.term_id=?'); args.push(Number(termId)); }
  const { results } = await c.env.DB.prepare(
    `SELECT a.id,a.name,a.max_score,a.weight,a.class_id,a.term_id,a.subject_id,
       cl.name AS class_name,cl.stream,t.name AS term_name,y.name AS year_name,s.name AS subject_name
     FROM assessments a JOIN classes cl ON cl.school_id=a.school_id AND cl.id=a.class_id
     JOIN academic_terms t ON t.school_id=a.school_id AND t.id=a.term_id
     JOIN academic_years y ON y.school_id=t.school_id AND y.id=t.academic_year_id
     JOIN subjects s ON s.school_id=a.school_id AND s.id=a.subject_id
     WHERE ${clauses.join(' AND ')} ORDER BY t.starts_on DESC,cl.level_order,s.name,a.name`
  ).bind(...args).all();
  return c.json({ assessments: results });
});
school.post('/academic/assessments', need('marks.write'), async (c) => {
  const b = await c.req.json().catch(() => ({})), auth = c.get('auth'), schoolId = sid(c);
  const classId = Number(b.classId), termId = Number(b.termId), subjectId = Number(b.subjectId);
  const name = str(b.name, 100), maxScore = Number(b.maxScore), weight = b.weight == null ? 1 : Number(b.weight);
  if (![classId,termId,subjectId].every(n => Number.isInteger(n) && n > 0) || !name ||
      !Number.isFinite(maxScore) || maxScore <= 0 || maxScore > 10000 ||
      !Number.isFinite(weight) || weight <= 0 || weight > 100) {
    return c.json({ error: 'Choose a class, term and subject, and enter a valid assessment name, maximum score and weight' }, 400);
  }
  const [cl, term, subject] = await Promise.all([
    c.env.DB.prepare('SELECT id FROM classes WHERE id=? AND school_id=?').bind(classId, schoolId).first(),
    c.env.DB.prepare('SELECT id FROM academic_terms WHERE id=? AND school_id=?').bind(termId, schoolId).first(),
    c.env.DB.prepare('SELECT id FROM subjects WHERE id=? AND school_id=?').bind(subjectId, schoolId).first()
  ]);
  if (!cl || !term || !subject) return c.json({ error: 'Class, term or subject not found in this school' }, 404);
  if (!(await teacherCanMark(c.env.DB, auth, classId, subjectId))) return c.json({ error: 'You are not assigned to this class and subject' }, 403);
  try {
    const r = await c.env.DB.prepare('INSERT INTO assessments (school_id,term_id,class_id,subject_id,name,max_score,weight) VALUES (?,?,?,?,?,?,?)')
      .bind(schoolId,termId,classId,subjectId,name,maxScore,weight).run();
    await audit(c.env.DB, { schoolId, actorType: 'user', actorId: auth.id, action: 'academic.assessment.create', entity: 'assessment', entityId: r.meta.last_row_id, detail: { classId, termId, subjectId, maxScore, weight }, ip: ip(c) });
    return c.json({ id: r.meta.last_row_id }, 201);
  } catch { return c.json({ error: 'Could not create this assessment' }, 400); }
});
school.get('/academic/assessments/:id/marks', need('academics.read'), async (c) => {
  const id = Number(c.req.param('id')), schoolId = sid(c), auth = c.get('auth');
  const assessment = await c.env.DB.prepare(
    'SELECT id,name,max_score,class_id,subject_id,term_id FROM assessments WHERE id=? AND school_id=?'
  ).bind(id,schoolId).first();
  if (!assessment) return c.json({ error: 'Assessment not found' }, 404);
  if (!(await teacherCanMark(c.env.DB, auth, assessment.class_id, assessment.subject_id))) return c.json({ error: 'You are not assigned to this class and subject' }, 403);
  const { results } = await c.env.DB.prepare(
    `SELECT s.id,s.admission_no,s.first_name,s.last_name,m.score
     FROM students s LEFT JOIN marks m ON m.school_id=s.school_id AND m.student_id=s.id AND m.assessment_id=?
     WHERE s.school_id=? AND s.class_id=? AND s.status='active'
     ORDER BY s.first_name,s.last_name,s.admission_no`
  ).bind(id,schoolId,assessment.class_id).all();
  return c.json({ assessment, students: results });
});
school.post('/academic/assessments/:id/marks', need('marks.write'), async (c) => {
  const id = Number(c.req.param('id')), schoolId = sid(c), auth = c.get('auth');
  const b = await c.req.json().catch(() => ({})), records = b.records;
  if (!Number.isInteger(id) || id <= 0 || !Array.isArray(records) || !records.length || records.length > 500) {
    return c.json({ error: 'Provide 1–500 student marks' }, 400);
  }
  const assessment = await c.env.DB.prepare(
    'SELECT id,name,max_score,class_id,subject_id FROM assessments WHERE id=? AND school_id=?'
  ).bind(id,schoolId).first();
  if (!assessment) return c.json({ error: 'Assessment not found' }, 404);
  if (!(await teacherCanMark(c.env.DB, auth, assessment.class_id, assessment.subject_id))) return c.json({ error: 'You are not assigned to this class and subject' }, 403);
  const seen = new Set();
  for (const row of records) {
    const studentId = Number(row?.studentId), score = Number(row?.score);
    if (!Number.isInteger(studentId) || studentId <= 0 || !Number.isFinite(score) || score < 0 || score > assessment.max_score || seen.has(studentId)) {
      return c.json({ error: 'Each student must appear once with a score between zero and the assessment maximum' }, 400);
    }
    seen.add(studentId);
  }
  const ids = [...seen], placeholders = ids.map(() => '?').join(',');
  const found = await c.env.DB.prepare(
    `SELECT id FROM students WHERE school_id=? AND class_id=? AND status='active' AND id IN (${placeholders})`
  ).bind(schoolId,assessment.class_id,...ids).all();
  if (found.results.length !== ids.length) return c.json({ error: 'One or more students do not belong to this active class' }, 404);
  await c.env.DB.batch(records.map(row => c.env.DB.prepare(
    `INSERT INTO marks (school_id,assessment_id,student_id,score,entered_by,updated_at)
     VALUES (?,?,?,?,?,datetime('now'))
     ON CONFLICT(assessment_id,student_id) DO UPDATE SET score=excluded.score,entered_by=excluded.entered_by,updated_at=datetime('now')`
  ).bind(schoolId,id,Number(row.studentId),Number(row.score),auth.id)));
  await audit(c.env.DB, { schoolId, actorType: 'user', actorId: auth.id, action: 'academic.marks.save', entity: 'assessment', entityId: id, detail: { count: records.length }, ip: ip(c) });
  return c.json({ saved: records.length, assessmentId: id });
});


// ---- Grading scales and report cards ----
school.get('/academic/grading-scales', need('academics.read'), async (c) => {
  const { results: scales } = await c.env.DB.prepare(
    'SELECT id,name FROM grading_scales WHERE school_id=? ORDER BY name'
  ).bind(sid(c)).all();
  const { results: bands } = await c.env.DB.prepare(
    'SELECT id,scale_id,min_score,max_score,grade,points,remark FROM grade_bands WHERE school_id=? ORDER BY scale_id,min_score DESC'
  ).bind(sid(c)).all();
  return c.json({ scales: scales.map(scale => ({ ...scale, bands: bands.filter(b => b.scale_id === scale.id) })) });
});
school.post('/academic/grading-scales', need('school.manage'), async (c) => {
  const b=await c.req.json().catch(()=>({})), name=str(b.name,80), bands=b.bands;
  if(!name || !Array.isArray(bands) || !bands.length || bands.length>20) return c.json({error:'Enter a grading scale name and 1–20 grade bands'},400);
  const normalized=[];
  for(const band of bands){
    const min=Number(band.minScore), max=Number(band.maxScore), grade=str(band.grade,8), points=band.points==null?null:Number(band.points), remark=band.remark==null?null:str(band.remark,120);
    if(!Number.isFinite(min)||!Number.isFinite(max)||min<0||max>100||min>max||!grade||(points!==null&&(!Number.isFinite(points)||points<0||points>100))||(band.remark!=null&&!remark)) return c.json({error:'Each grade band needs a valid 0–100 range, grade and optional points/remark'},400);
    normalized.push({min,max,grade,points,remark});
  }
  normalized.sort((a,b)=>a.min-b.min);
  for(let i=1;i<normalized.length;i++) if(normalized[i].min<=normalized[i-1].max) return c.json({error:'Grade ranges cannot overlap'},400);
  try{
    const r=await c.env.DB.prepare('INSERT INTO grading_scales (school_id,name) VALUES (?,?)').bind(sid(c),name).run();
    await c.env.DB.batch(normalized.map(x=>c.env.DB.prepare('INSERT INTO grade_bands (school_id,scale_id,min_score,max_score,grade,points,remark) VALUES (?,?,?,?,?,?,?)').bind(sid(c),r.meta.last_row_id,x.min,x.max,x.grade,x.points,x.remark)));
    await audit(c.env.DB,{schoolId:sid(c),actorType:'user',actorId:c.get('auth').id,action:'academic.grading_scale.create',entity:'grading_scale',entityId:r.meta.last_row_id,detail:{name,bands:normalized.length},ip:ip(c)});
    return c.json({id:r.meta.last_row_id},201);
  }catch{return c.json({error:'That grading scale already exists or could not be saved'},409);}
});
school.get('/academic/report-cards', need('academics.read'), async (c) => {
  const classId=Number(c.req.query('classId')),termId=Number(c.req.query('termId'));
  if(!Number.isInteger(classId)||classId<=0||!Number.isInteger(termId)||termId<=0) return c.json({error:'Choose a class and term'},400);
  const cls=await c.env.DB.prepare('SELECT id FROM classes WHERE id=? AND school_id=?').bind(classId,sid(c)).first();
  const term=await c.env.DB.prepare('SELECT id,name FROM academic_terms WHERE id=? AND school_id=?').bind(termId,sid(c)).first();
  if(!cls||!term) return c.json({error:'Class or term not found'},404);
  const {results}=await c.env.DB.prepare(
    `SELECT r.id,r.student_id,r.published,r.teacher_comment,r.head_comment,r.summary_json,
      s.admission_no,s.first_name,s.last_name
     FROM report_cards r JOIN students s ON s.school_id=r.school_id AND s.id=r.student_id
     WHERE r.school_id=? AND r.term_id=? AND s.class_id=? ORDER BY s.first_name,s.last_name`
  ).bind(sid(c),termId,classId).all();
  return c.json({term,reportCards:results.map(r=>({...r,summary:JSON.parse(r.summary_json)}))});
});
school.post('/academic/report-cards/generate', need('reports.publish'), async (c) => {
  const b=await c.req.json().catch(()=>({})), schoolId=sid(c), classId=Number(b.classId), termId=Number(b.termId), scaleId=Number(b.scaleId);
  if(![classId,termId,scaleId].every(n=>Number.isInteger(n)&&n>0)) return c.json({error:'Choose a class, term and grading scale'},400);
  const [cls,term,scale]=await Promise.all([
    c.env.DB.prepare('SELECT id,name,stream FROM classes WHERE id=? AND school_id=?').bind(classId,schoolId).first(),
    c.env.DB.prepare('SELECT id,name FROM academic_terms WHERE id=? AND school_id=?').bind(termId,schoolId).first(),
    c.env.DB.prepare('SELECT id,name FROM grading_scales WHERE id=? AND school_id=?').bind(scaleId,schoolId).first()
  ]);
  if(!cls||!term||!scale) return c.json({error:'Class, term or grading scale not found'},404);
  const {results:students}=await c.env.DB.prepare("SELECT id,admission_no,first_name,last_name FROM students WHERE school_id=? AND class_id=? AND status='active' ORDER BY first_name,last_name").bind(schoolId,classId).all();
  const {results:bands}=await c.env.DB.prepare('SELECT min_score,max_score,grade,points,remark FROM grade_bands WHERE school_id=? AND scale_id=? ORDER BY min_score DESC').bind(schoolId,scaleId).all();
  if(!bands.length) return c.json({error:'Add grade bands to this scale before generating reports'},400);
  let generated=0;
  for(const student of students){
    const {results:subjects}=await c.env.DB.prepare(
      `SELECT sub.id AS subjectId,sub.name AS subjectName,
        SUM((m.score/a.max_score)*100*a.weight)/SUM(a.weight) AS average
       FROM marks m JOIN assessments a ON a.school_id=m.school_id AND a.id=m.assessment_id
       JOIN subjects sub ON sub.school_id=a.school_id AND sub.id=a.subject_id
       WHERE m.school_id=? AND m.student_id=? AND a.class_id=? AND a.term_id=?
       GROUP BY sub.id,sub.name ORDER BY sub.name`
    ).bind(schoolId,student.id,classId,termId).all();
    const rows=subjects.map(x=>{
      const average=Number(Number(x.average).toFixed(2)), band=bands.find(g=>average>=g.min_score&&average<=g.max_score);
      return {...x,average,grade:band?.grade||'—',points:band?.points??null,remark:band?.remark||''};
    });
    const total=rows.length?rows.reduce((n,x)=>n+x.average,0)/rows.length:null;
    const overall=total===null?null:bands.find(g=>total>=g.min_score&&total<=g.max_score);
    const summary={student:{admissionNo:student.admission_no,name:[student.first_name,student.last_name].join(' ')},class:cls,term,gradingScale:scale,subjects:rows,overallAverage:total===null?null:Number(total.toFixed(2)),overallGrade:overall?.grade||'—',overallRemark:overall?.remark||''};
    await c.env.DB.prepare(
      `INSERT INTO report_cards (school_id,student_id,term_id,summary_json,published)
       VALUES (?,?,?,?,0)
       ON CONFLICT(school_id,student_id,term_id) DO UPDATE SET summary_json=excluded.summary_json,published=0`
    ).bind(schoolId,student.id,termId,JSON.stringify(summary)).run();
    generated++;
  }
  await audit(c.env.DB,{schoolId,actorType:'user',actorId:c.get('auth').id,action:'academic.report_cards.generate',entity:'class',entityId:classId,detail:{termId,scaleId,count:generated},ip:ip(c)});
  return c.json({generated,classId,termId});
});
school.post('/academic/report-cards/:id/publish', need('reports.publish'), async (c) => {
  const id=Number(c.req.param('id')), schoolId=sid(c);
  const row=await c.env.DB.prepare('SELECT id,student_id,term_id FROM report_cards WHERE id=? AND school_id=?').bind(id,schoolId).first();
  if(!row) return c.json({error:'Report card not found'},404);
  await c.env.DB.prepare('UPDATE report_cards SET published=1 WHERE id=? AND school_id=?').bind(id,schoolId).run();
  await audit(c.env.DB,{schoolId,actorType:'user',actorId:c.get('auth').id,action:'academic.report_card.publish',entity:'report_card',entityId:id,detail:{studentId:row.student_id,termId:row.term_id},ip:ip(c)});
  return c.json({ok:true});
});
school.get('/family/children/:id/report-cards', need('portal.family'), async (c) => {
  const studentId=Number(c.req.param('id'));
  const own=await c.env.DB.prepare('SELECT 1 FROM parents p JOIN student_parents sp ON sp.school_id=p.school_id AND sp.parent_id=p.id WHERE p.school_id=? AND p.user_id=? AND sp.student_id=?')
    .bind(sid(c),c.get('auth').id,studentId).first();
  if(!own) return c.json({error:'Student not found'},404);
  const {results}=await c.env.DB.prepare(
    `SELECT r.id,r.term_id,r.summary_json,r.teacher_comment,r.head_comment,t.name AS term_name,y.name AS year_name
     FROM report_cards r JOIN academic_terms t ON t.school_id=r.school_id AND t.id=r.term_id
     JOIN academic_years y ON y.school_id=t.school_id AND y.id=t.academic_year_id
     WHERE r.school_id=? AND r.student_id=? AND r.published=1 ORDER BY t.starts_on DESC`
  ).bind(sid(c),studentId).all();
  return c.json({reportCards:results.map(r=>({...r,summary:JSON.parse(r.summary_json)}))});
});


// ---- Teacher class and subject assignments ----
school.get('/teacher-assignments', need('users.manage'), async (c) => {
  const {results}=await c.env.DB.prepare(
    `SELECT ta.id,ta.teacher_user_id,ta.class_id,ta.subject_id,ta.is_class_teacher,
      u.full_name AS teacher_name,cl.name AS class_name,cl.stream,sub.name AS subject_name
     FROM teacher_assignments ta
     JOIN users u ON u.school_id=ta.school_id AND u.id=ta.teacher_user_id
     JOIN classes cl ON cl.school_id=ta.school_id AND cl.id=ta.class_id
     LEFT JOIN subjects sub ON sub.school_id=ta.school_id AND sub.id=ta.subject_id
     WHERE ta.school_id=? ORDER BY u.full_name,cl.level_order,cl.name,sub.name`
  ).bind(sid(c)).all();
  return c.json({assignments:results});
});
school.post('/teacher-assignments', need('users.manage'), async (c) => {
  const b=await c.req.json().catch(()=>({})),schoolId=sid(c),teacherId=Number(b.teacherUserId),classId=Number(b.classId),subjectId=b.subjectId==null||b.subjectId===''?null:Number(b.subjectId);
  if(![teacherId,classId].every(n=>Number.isInteger(n)&&n>0)||(subjectId!==null&&(!Number.isInteger(subjectId)||subjectId<=0))) return c.json({error:'Choose a teacher and class, and a valid optional subject'},400);
  const [teacher,cls,subject]=await Promise.all([
    c.env.DB.prepare("SELECT u.id FROM users u JOIN roles r ON r.id=u.role_id WHERE u.id=? AND u.school_id=? AND u.status='active' AND r.code='teacher'").bind(teacherId,schoolId).first(),
    c.env.DB.prepare('SELECT id FROM classes WHERE id=? AND school_id=?').bind(classId,schoolId).first(),
    subjectId===null?Promise.resolve(true):c.env.DB.prepare('SELECT id FROM subjects WHERE id=? AND school_id=?').bind(subjectId,schoolId).first()
  ]);
  if(!teacher||!cls||!subject) return c.json({error:'Teacher, class or subject not found in this school'},404);
  try{
    const r=await c.env.DB.prepare('INSERT INTO teacher_assignments (school_id,teacher_user_id,class_id,subject_id,is_class_teacher) VALUES (?,?,?,?,?)')
      .bind(schoolId,teacherId,classId,subjectId,b.isClassTeacher?1:0).run();
    await audit(c.env.DB,{schoolId,actorType:'user',actorId:c.get('auth').id,action:'teacher.assignment.create',entity:'teacher_assignment',entityId:r.meta.last_row_id,detail:{teacherId,classId,subjectId,isClassTeacher:!!b.isClassTeacher},ip:ip(c)});
    return c.json({id:r.meta.last_row_id},201);
  }catch{return c.json({error:'That teacher assignment already exists'},409);}
});
school.delete('/teacher-assignments/:id', need('users.manage'), async (c) => {
  const id=Number(c.req.param('id')),schoolId=sid(c);
  const row=await c.env.DB.prepare('SELECT id FROM teacher_assignments WHERE id=? AND school_id=?').bind(id,schoolId).first();
  if(!row)return c.json({error:'Teacher assignment not found'},404);
  await c.env.DB.prepare('DELETE FROM teacher_assignments WHERE id=? AND school_id=?').bind(id,schoolId).run();
  await audit(c.env.DB,{schoolId,actorType:'user',actorId:c.get('auth').id,action:'teacher.assignment.delete',entity:'teacher_assignment',entityId:id,ip:ip(c)});
  return c.json({ok:true});
});


// ---- Class timetable ----
school.get('/timetable', need('academics.read'), async (c) => {
  const schoolId=sid(c), classId=c.req.query('classId')?Number(c.req.query('classId')):null;
  if(classId!==null&&(!Number.isInteger(classId)||classId<=0)) return c.json({error:'Invalid class'},400);
  const weekday=c.req.query('weekday')?Number(c.req.query('weekday')):null;
  if(weekday!==null&&(!Number.isInteger(weekday)||weekday<1||weekday>7)) return c.json({error:'Invalid weekday'},400);
  let sql=`SELECT t.id,t.class_id,t.subject_id,t.teacher_user_id,t.weekday,t.starts_at,t.ends_at,t.room,t.term_id,
    cl.name AS class_name,cl.stream,sub.name AS subject_name,u.full_name AS teacher_name,tm.name AS term_name
    FROM timetable_entries t
    JOIN classes cl ON cl.school_id=t.school_id AND cl.id=t.class_id
    JOIN subjects sub ON sub.school_id=t.school_id AND sub.id=t.subject_id
    LEFT JOIN users u ON u.school_id=t.school_id AND u.id=t.teacher_user_id
    LEFT JOIN academic_terms tm ON tm.school_id=t.school_id AND tm.id=t.term_id
    WHERE t.school_id=?`;
  const args=[schoolId];
  if(classId!==null){sql+=' AND t.class_id=?';args.push(classId);}
  if(weekday!==null){sql+=' AND t.weekday=?';args.push(weekday);}
  sql+=' ORDER BY t.weekday,t.starts_at,cl.name';
  const {results}=await c.env.DB.prepare(sql).bind(...args).all();
  return c.json({entries:results});
});
school.post('/timetable', need('timetable.manage'), async (c) => {
  const b=await c.req.json().catch(()=>({})),schoolId=sid(c);
  const classId=Number(b.classId),subjectId=Number(b.subjectId),teacherId=b.teacherUserId==null||b.teacherUserId===''?null:Number(b.teacherUserId);
  const weekday=Number(b.weekday),termId=b.termId==null||b.termId===''?null:Number(b.termId);
  const start=String(b.startsAt||''),end=String(b.endsAt||''),room=str(b.room||'',80);
  if(![classId,subjectId,weekday].every(Number.isInteger)||classId<=0||subjectId<=0||weekday<1||weekday>7||
    !/^([01]\d|2[0-3]):[0-5]\d$/.test(start)||!/^([01]\d|2[0-3]):[0-5]\d$/.test(end)||start>=end||
    (teacherId!==null&&(!Number.isInteger(teacherId)||teacherId<=0))||(termId!==null&&(!Number.isInteger(termId)||termId<=0)))
    return c.json({error:'Check the class, subject, day and lesson times'},400);
  const [cls,subject,teacher,term]=await Promise.all([
    c.env.DB.prepare('SELECT id FROM classes WHERE id=? AND school_id=?').bind(classId,schoolId).first(),
    c.env.DB.prepare('SELECT id FROM subjects WHERE id=? AND school_id=?').bind(subjectId,schoolId).first(),
    teacherId===null?Promise.resolve(true):c.env.DB.prepare("SELECT id FROM users WHERE id=? AND school_id=? AND status='active'").bind(teacherId,schoolId).first(),
    termId===null?Promise.resolve(true):c.env.DB.prepare('SELECT id FROM academic_terms WHERE id=? AND school_id=?').bind(termId,schoolId).first()
  ]);
  if(!cls||!subject||!teacher||!term) return c.json({error:'A selected record was not found in this school'},404);
  if(teacherId!==null){
    const assigned=await c.env.DB.prepare('SELECT id FROM teacher_assignments WHERE school_id=? AND teacher_user_id=? AND class_id=? AND (subject_id=? OR subject_id IS NULL)').bind(schoolId,teacherId,classId,subjectId).first();
    if(!assigned) return c.json({error:'Assign this teacher to the class and subject first'},400);
  }
  const conflict=await c.env.DB.prepare(
    `SELECT id FROM timetable_entries WHERE school_id=? AND weekday=? AND (class_id=? OR (? IS NOT NULL AND teacher_user_id=?))
     AND starts_at<? AND ends_at>? LIMIT 1`
  ).bind(schoolId,weekday,classId,teacherId,teacherId,end,start).first();
  if(conflict) return c.json({error:'This lesson overlaps another lesson for the class or teacher'},409);
  try{
    const r=await c.env.DB.prepare('INSERT INTO timetable_entries (school_id,class_id,subject_id,teacher_user_id,weekday,starts_at,ends_at,room,term_id,created_by) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .bind(schoolId,classId,subjectId,teacherId,weekday,start,end,room||null,termId,c.get('auth').id).run();
    await audit(c.env.DB,{schoolId,actorType:'user',actorId:c.get('auth').id,action:'timetable.entry.create',entity:'timetable_entry',entityId:r.meta.last_row_id,detail:{classId,subjectId,teacherId,weekday,start,end},ip:ip(c)});
    return c.json({id:r.meta.last_row_id},201);
  }catch{return c.json({error:'This lesson overlaps another lesson for the class or teacher'},409);}
});
school.delete('/timetable/:id', need('timetable.manage'), async (c) => {
  const id=Number(c.req.param('id')),schoolId=sid(c);
  const row=await c.env.DB.prepare('SELECT id FROM timetable_entries WHERE id=? AND school_id=?').bind(id,schoolId).first();
  if(!row)return c.json({error:'Timetable entry not found'},404);
  await c.env.DB.prepare('DELETE FROM timetable_entries WHERE id=? AND school_id=?').bind(id,schoolId).run();
  await audit(c.env.DB,{schoolId,actorType:'user',actorId:c.get('auth').id,action:'timetable.entry.delete',entity:'timetable_entry',entityId:id,ip:ip(c)});
  return c.json({ok:true});
});


// ---- Library catalogue and circulation ----
school.get('/library/books', need('library.read'), async (c) => {
  const {results}=await c.env.DB.prepare(
    `SELECT b.id,b.isbn,b.title,b.author,b.category,b.total_copies,
      b.total_copies-COALESCE((SELECT COUNT(*) FROM library_loans l WHERE l.school_id=b.school_id AND l.book_id=b.id AND l.returned_on IS NULL),0) AS available_copies
     FROM library_books b WHERE b.school_id=? ORDER BY b.title`
  ).bind(sid(c)).all();
  return c.json({books:results});
});
school.post('/library/books', need('library.manage'), async (c) => {
  const b=await c.req.json().catch(()=>({})),schoolId=sid(c),title=str(b.title,160),isbn=str(b.isbn,40),author=str(b.author,120),category=str(b.category,80),copies=Number(b.totalCopies??1);
  if(!title||!Number.isInteger(copies)||copies<1||copies>10000)return c.json({error:'Enter a title and a valid copy count'},400);
  try{
    const r=await c.env.DB.prepare('INSERT INTO library_books (school_id,isbn,title,author,category,total_copies) VALUES (?,?,?,?,?,?)')
      .bind(schoolId,isbn||null,title,author||null,category||null,copies).run();
    await audit(c.env.DB,{schoolId,actorType:'user',actorId:c.get('auth').id,action:'library.book.create',entity:'library_book',entityId:r.meta.last_row_id,detail:{title,copies},ip:ip(c)});
    return c.json({id:r.meta.last_row_id},201);
  }catch{return c.json({error:'That ISBN is already in the library'},409);}
});
school.get('/library/loans', need('library.read'), async (c) => {
  const {results}=await c.env.DB.prepare(
    `SELECT l.id,l.book_id,l.student_id,l.issued_on,l.due_on,l.returned_on,b.title AS book_title,
      s.admission_no,s.first_name,s.last_name
     FROM library_loans l JOIN library_books b ON b.school_id=l.school_id AND b.id=l.book_id
     JOIN students s ON s.school_id=l.school_id AND s.id=l.student_id
     WHERE l.school_id=? ORDER BY l.returned_on IS NULL DESC,l.due_on`
  ).bind(sid(c)).all();
  return c.json({loans:results});
});
school.post('/library/loans', need('library.manage'), async (c) => {
  const b=await c.req.json().catch(()=>({})),schoolId=sid(c),bookId=Number(b.bookId),studentId=Number(b.studentId),issuedOn=String(b.issuedOn||''),dueOn=String(b.dueOn||'');
  if(![bookId,studentId].every(n=>Number.isInteger(n)&&n>0)||!/^\d{4}-\d{2}-\d{2}$/.test(issuedOn)||!/^\d{4}-\d{2}-\d{2}$/.test(dueOn)||dueOn<issuedOn)
    return c.json({error:'Choose a book, student and valid issue/due dates'},400);
  const [book,student]=await Promise.all([
    c.env.DB.prepare('SELECT id,total_copies FROM library_books WHERE id=? AND school_id=?').bind(bookId,schoolId).first(),
    c.env.DB.prepare("SELECT id FROM students WHERE id=? AND school_id=? AND status='active'").bind(studentId,schoolId).first()
  ]);
  if(!book||!student)return c.json({error:'Book or active student not found in this school'},404);
  const active=await c.env.DB.prepare('SELECT COUNT(*) AS n FROM library_loans WHERE school_id=? AND book_id=? AND returned_on IS NULL').bind(schoolId,bookId).first();
  if(active.n>=book.total_copies)return c.json({error:'No copies are currently available'},409);
  const r=await c.env.DB.prepare('INSERT INTO library_loans (school_id,book_id,student_id,issued_on,due_on,issued_by) VALUES (?,?,?,?,?,?)')
    .bind(schoolId,bookId,studentId,issuedOn,dueOn,c.get('auth').id).run();
  await audit(c.env.DB,{schoolId,actorType:'user',actorId:c.get('auth').id,action:'library.loan.issue',entity:'library_loan',entityId:r.meta.last_row_id,detail:{bookId,studentId,dueOn},ip:ip(c)});
  return c.json({id:r.meta.last_row_id},201);
});
school.post('/library/loans/:id/return', need('library.manage'), async (c) => {
  const id=Number(c.req.param('id')),schoolId=sid(c),day=String((await c.req.json().catch(()=>({}))).returnedOn||new Date().toISOString().slice(0,10));
  const row=await c.env.DB.prepare('SELECT id,returned_on FROM library_loans WHERE id=? AND school_id=?').bind(id,schoolId).first();
  if(!row)return c.json({error:'Loan not found'},404);
  if(row.returned_on)return c.json({error:'This book has already been returned'},409);
  await c.env.DB.prepare('UPDATE library_loans SET returned_on=?,returned_by=? WHERE id=? AND school_id=?').bind(day,c.get('auth').id,id,schoolId).run();
  await audit(c.env.DB,{schoolId,actorType:'user',actorId:c.get('auth').id,action:'library.loan.return',entity:'library_loan',entityId:id,detail:{returnedOn:day},ip:ip(c)});
  return c.json({ok:true});
});

// ---- Inventory and immutable stock movements ----
school.get('/inventory/items', need('inventory.read'), async (c) => {
  const {results}=await c.env.DB.prepare('SELECT id,sku,name,category,unit,quantity_on_hand,reorder_level FROM inventory_items WHERE school_id=? ORDER BY name').bind(sid(c)).all();
  return c.json({items:results});
});
school.post('/inventory/items', need('inventory.manage'), async (c) => {
  const b=await c.req.json().catch(()=>({})),schoolId=sid(c),name=str(b.name,140),sku=str(b.sku,40),category=str(b.category,80),unit=str(b.unit||'unit',30),reorder=Number(b.reorderLevel??0);
  if(!name||!Number.isInteger(reorder)||reorder<0)return c.json({error:'Enter an item name and a valid reorder level'},400);
  try{
    const r=await c.env.DB.prepare('INSERT INTO inventory_items (school_id,sku,name,category,unit,reorder_level) VALUES (?,?,?,?,?,?)')
      .bind(schoolId,sku||null,name,category||null,unit||'unit',reorder).run();
    await audit(c.env.DB,{schoolId,actorType:'user',actorId:c.get('auth').id,action:'inventory.item.create',entity:'inventory_item',entityId:r.meta.last_row_id,detail:{name,sku},ip:ip(c)});
    return c.json({id:r.meta.last_row_id},201);
  }catch{return c.json({error:'That inventory SKU is already in use'},409);}
});
school.get('/inventory/movements', need('inventory.read'), async (c) => {
  const {results}=await c.env.DB.prepare(
    `SELECT m.id,m.item_id,m.direction,m.quantity,m.reason,m.created_at,i.name AS item_name,u.full_name AS created_by_name
     FROM inventory_movements m JOIN inventory_items i ON i.school_id=m.school_id AND i.id=m.item_id
     LEFT JOIN users u ON u.school_id=m.school_id AND u.id=m.created_by
     WHERE m.school_id=? ORDER BY m.id DESC LIMIT 250`
  ).bind(sid(c)).all();
  return c.json({movements:results});
});
school.post('/inventory/movements', need('inventory.manage'), async (c) => {
  const b=await c.req.json().catch(()=>({})),schoolId=sid(c),itemId=Number(b.itemId),quantity=Number(b.quantity),direction=String(b.direction||''),reason=str(b.reason||'',200);
  if(!Number.isInteger(itemId)||itemId<=0||!Number.isInteger(quantity)||quantity<=0||quantity>1000000||!['in','out'].includes(direction))return c.json({error:'Enter a valid item, movement type and quantity'},400);
  const item=await c.env.DB.prepare('SELECT id FROM inventory_items WHERE id=? AND school_id=?').bind(itemId,schoolId).first();
  if(!item)return c.json({error:'Inventory item not found'},404);
  try{
    const r=await c.env.DB.prepare('INSERT INTO inventory_movements (school_id,item_id,direction,quantity,reason,created_by) VALUES (?,?,?,?,?,?)')
      .bind(schoolId,itemId,direction,quantity,reason||null,c.get('auth').id).run();
    await audit(c.env.DB,{schoolId,actorType:'user',actorId:c.get('auth').id,action:'inventory.stock.move',entity:'inventory_movement',entityId:r.meta.last_row_id,detail:{itemId,direction,quantity},ip:ip(c)});
    return c.json({id:r.meta.last_row_id},201);
  }catch{return c.json({error:'Not enough stock for this issue'},409);}
});

// ---- School transport ----
school.get('/transport/routes', need('transport.read'), async (c) => {
  const {results}=await c.env.DB.prepare('SELECT id,name,pickup_points,fare_minor,is_active FROM transport_routes WHERE school_id=? ORDER BY name').bind(sid(c)).all();
  return c.json({routes:results});
});
school.post('/transport/routes', need('transport.manage'), async (c) => {
  const b=await c.req.json().catch(()=>({})),schoolId=sid(c),name=str(b.name,100),points=str(b.pickupPoints,1000),fare=Number(b.fareMinor??0);
  if(!name||!Number.isInteger(fare)||fare<0)return c.json({error:'Enter a route name and valid fare in UGX'},400);
  try{
    const r=await c.env.DB.prepare('INSERT INTO transport_routes (school_id,name,pickup_points,fare_minor) VALUES (?,?,?,?)').bind(schoolId,name,points||null,fare).run();
    await audit(c.env.DB,{schoolId,actorType:'user',actorId:c.get('auth').id,action:'transport.route.create',entity:'transport_route',entityId:r.meta.last_row_id,detail:{name,fareMinor:fare},ip:ip(c)});
    return c.json({id:r.meta.last_row_id},201);
  }catch{return c.json({error:'A route with that name already exists'},409);}
});
school.get('/transport/vehicles', need('transport.read'), async (c) => {
  const {results}=await c.env.DB.prepare(
    `SELECT v.id,v.registration_no,v.capacity,v.driver_user_id,v.is_active,u.full_name AS driver_name,
      (SELECT COUNT(*) FROM student_transport st WHERE st.school_id=v.school_id AND st.vehicle_id=v.id) AS assigned_students
     FROM transport_vehicles v LEFT JOIN users u ON u.school_id=v.school_id AND u.id=v.driver_user_id
     WHERE v.school_id=? ORDER BY v.registration_no`
  ).bind(sid(c)).all();
  return c.json({vehicles:results});
});
school.post('/transport/vehicles', need('transport.manage'), async (c) => {
  const b=await c.req.json().catch(()=>({})),schoolId=sid(c),registration=str(b.registrationNo,30),capacity=Number(b.capacity),driverId=b.driverUserId==null||b.driverUserId===''?null:Number(b.driverUserId);
  if(!registration||!Number.isInteger(capacity)||capacity<1||capacity>100||(driverId!==null&&(!Number.isInteger(driverId)||driverId<=0)))return c.json({error:'Enter a registration number, capacity and valid driver'},400);
  if(driverId!==null&&!await c.env.DB.prepare("SELECT id FROM users WHERE id=? AND school_id=? AND status='active'").bind(driverId,schoolId).first())return c.json({error:'Driver not found in this school'},404);
  try{
    const r=await c.env.DB.prepare('INSERT INTO transport_vehicles (school_id,registration_no,capacity,driver_user_id) VALUES (?,?,?,?)').bind(schoolId,registration,capacity,driverId).run();
    await audit(c.env.DB,{schoolId,actorType:'user',actorId:c.get('auth').id,action:'transport.vehicle.create',entity:'transport_vehicle',entityId:r.meta.last_row_id,detail:{registration,capacity},ip:ip(c)});
    return c.json({id:r.meta.last_row_id},201);
  }catch{return c.json({error:'That vehicle registration is already recorded'},409);}
});
school.get('/transport/assignments', need('transport.read'), async (c) => {
  const {results}=await c.env.DB.prepare(
    `SELECT st.id,st.student_id,st.route_id,st.vehicle_id,st.pickup_point,st.starts_on,st.ends_on,
      s.admission_no,s.first_name,s.last_name,r.name AS route_name,v.registration_no
     FROM student_transport st JOIN students s ON s.school_id=st.school_id AND s.id=st.student_id
     JOIN transport_routes r ON r.school_id=st.school_id AND r.id=st.route_id
     LEFT JOIN transport_vehicles v ON v.school_id=st.school_id AND v.id=st.vehicle_id
     WHERE st.school_id=? ORDER BY s.first_name,s.last_name`
  ).bind(sid(c)).all();
  return c.json({assignments:results});
});
school.post('/transport/assignments', need('transport.manage'), async (c) => {
  const b=await c.req.json().catch(()=>({})),schoolId=sid(c),studentId=Number(b.studentId),routeId=Number(b.routeId),vehicleId=b.vehicleId==null||b.vehicleId===''?null:Number(b.vehicleId),startsOn=String(b.startsOn||'');
  if(![studentId,routeId].every(n=>Number.isInteger(n)&&n>0)||!/^\d{4}-\d{2}-\d{2}$/.test(startsOn)||(vehicleId!==null&&(!Number.isInteger(vehicleId)||vehicleId<=0)))return c.json({error:'Choose a student, route and valid start date'},400);
  const [student,route,vehicle]=await Promise.all([
    c.env.DB.prepare("SELECT id FROM students WHERE id=? AND school_id=? AND status='active'").bind(studentId,schoolId).first(),
    c.env.DB.prepare('SELECT id FROM transport_routes WHERE id=? AND school_id=? AND is_active=1').bind(routeId,schoolId).first(),
    vehicleId===null?Promise.resolve(true):c.env.DB.prepare('SELECT id,capacity FROM transport_vehicles WHERE id=? AND school_id=? AND is_active=1').bind(vehicleId,schoolId).first()
  ]);
  if(!student||!route||!vehicle)return c.json({error:'Student, route or vehicle not found in this school'},404);
  if(vehicleId!==null){
    const count=await c.env.DB.prepare('SELECT COUNT(*) AS n FROM student_transport WHERE school_id=? AND vehicle_id=?').bind(schoolId,vehicleId).first();
    if(count.n>=vehicle.capacity)return c.json({error:'This vehicle has reached its seating capacity'},409);
  }
  try{
    const r=await c.env.DB.prepare('INSERT INTO student_transport (school_id,student_id,route_id,vehicle_id,pickup_point,starts_on) VALUES (?,?,?,?,?,?)')
      .bind(schoolId,studentId,routeId,vehicleId,str(b.pickupPoint,120)||null,startsOn).run();
    await audit(c.env.DB,{schoolId,actorType:'user',actorId:c.get('auth').id,action:'transport.student.assign',entity:'student_transport',entityId:r.meta.last_row_id,detail:{studentId,routeId,vehicleId},ip:ip(c)});
    return c.json({id:r.meta.last_row_id},201);
  }catch{return c.json({error:'This student already has a transport assignment'},409);}
});
school.delete('/transport/assignments/:id', need('transport.manage'), async (c) => {
  const id=Number(c.req.param('id')),schoolId=sid(c);
  const row=await c.env.DB.prepare('SELECT id FROM student_transport WHERE id=? AND school_id=?').bind(id,schoolId).first();
  if(!row)return c.json({error:'Transport assignment not found'},404);
  await c.env.DB.prepare('DELETE FROM student_transport WHERE id=? AND school_id=?').bind(id,schoolId).run();
  await audit(c.env.DB,{schoolId,actorType:'user',actorId:c.get('auth').id,action:'transport.student.remove',entity:'student_transport',entityId:id,ip:ip(c)});
  return c.json({ok:true});
});


// ---- School announcements and personal notifications ----
school.get('/announcements', async (c) => {
  const schoolId=sid(c),role=c.get('auth').role;
  const {results}=await c.env.DB.prepare(
    `SELECT a.id,a.title,a.body,a.audience,a.created_at,u.full_name AS author
     FROM announcements a LEFT JOIN users u ON u.school_id=a.school_id AND u.id=a.created_by
     WHERE a.school_id=? AND (a.audience='all'
       OR (a.audience='parents' AND ?='parent')
       OR (a.audience='students' AND ?='student')
       OR (a.audience='teachers' AND ?='teacher')
       OR (a.audience='staff' AND ? NOT IN ('parent','student')))
     ORDER BY a.id DESC LIMIT 100`
  ).bind(schoolId,role,role,role,role).all();
  return c.json({announcements:results});
});
school.post('/announcements', need('announcements.write'), async (c) => {
  const b=await c.req.json().catch(()=>({})),schoolId=sid(c),title=str(b.title,140),body=str(b.body,3000),audience=String(b.audience||'all');
  if(!title||!body||!['all','staff','parents','teachers','students'].includes(audience))return c.json({error:'Enter a title, message and valid audience'},400);
  const r=await c.env.DB.prepare('INSERT INTO announcements (school_id,title,body,audience,created_by) VALUES (?,?,?,?,?)')
    .bind(schoolId,title,body,audience,c.get('auth').id).run();
  let audienceSql='';
  if(audience==='parents')audienceSql=" AND r.code='parent'";
  else if(audience==='students')audienceSql=" AND r.code='student'";
  else if(audience==='teachers')audienceSql=" AND r.code='teacher'";
  else if(audience==='staff')audienceSql=" AND r.code NOT IN ('parent','student')";
  await c.env.DB.prepare(
    `INSERT INTO notifications (school_id,user_id,title,body)
     SELECT ?,u.id,?,? FROM users u JOIN roles r ON r.id=u.role_id WHERE u.school_id=? AND u.status='active'${audienceSql}`
  ).bind(schoolId,title,body,schoolId).run();
  await audit(c.env.DB,{schoolId,actorType:'user',actorId:c.get('auth').id,action:'announcement.create',entity:'announcement',entityId:r.meta.last_row_id,detail:{audience,title},ip:ip(c)});
  return c.json({id:r.meta.last_row_id},201);
});
school.get('/notifications', async (c) => {
  const {results}=await c.env.DB.prepare(
    'SELECT id,title,body,read_at,created_at FROM notifications WHERE school_id=? AND user_id=? ORDER BY id DESC LIMIT 100'
  ).bind(sid(c),c.get('auth').id).all();
  return c.json({notifications:results,unread:results.filter(x=>!x.read_at).length});
});
school.post('/notifications/:id/read', async (c) => {
  const id=Number(c.req.param('id')),schoolId=sid(c),userId=c.get('auth').id;
  const row=await c.env.DB.prepare('SELECT id FROM notifications WHERE id=? AND school_id=? AND user_id=?').bind(id,schoolId,userId).first();
  if(!row)return c.json({error:'Notification not found'},404);
  await c.env.DB.prepare("UPDATE notifications SET read_at=datetime('now') WHERE id=? AND school_id=? AND user_id=?").bind(id,schoolId,userId).run();
  return c.json({ok:true});
});


// ---- School calendar ----
school.get('/calendar/events', async (c) => {
  const schoolId=sid(c),role=c.get('auth').role;
  const {results}=await c.env.DB.prepare(
    `SELECT e.id,e.title,e.description,e.starts_at,e.ends_at,e.location,e.audience,e.created_at,u.full_name AS author
     FROM school_events e LEFT JOIN users u ON u.school_id=e.school_id AND u.id=e.created_by
     WHERE e.school_id=? AND (e.audience='all'
       OR (e.audience='parents' AND ?='parent')
       OR (e.audience='students' AND ?='student')
       OR (e.audience='teachers' AND ?='teacher')
       OR (e.audience='staff' AND ? NOT IN ('parent','student')))
     ORDER BY e.starts_at LIMIT 200`
  ).bind(schoolId,role,role,role,role).all();
  return c.json({events:results});
});
school.post('/calendar/events', need('events.manage'), async (c) => {
  const b=await c.req.json().catch(()=>({})),schoolId=sid(c),title=str(b.title,140),description=str(b.description,2000),location=str(b.location,160),starts=String(b.startsAt||''),ends=String(b.endsAt||''),audience=String(b.audience||'all');
  const validDateTime=v=>/^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/.test(v);
  if(!title||!validDateTime(starts)||!validDateTime(ends)||ends<starts||!['all','staff','parents','teachers','students'].includes(audience))
    return c.json({error:'Enter an event title, valid start and end times, and audience'},400);
  const r=await c.env.DB.prepare('INSERT INTO school_events (school_id,title,description,starts_at,ends_at,location,audience,created_by) VALUES (?,?,?,?,?,?,?,?)')
    .bind(schoolId,title,description||null,starts,ends,location||null,audience,c.get('auth').id).run();
  await audit(c.env.DB,{schoolId,actorType:'user',actorId:c.get('auth').id,action:'calendar.event.create',entity:'school_event',entityId:r.meta.last_row_id,detail:{title,starts,ends,audience},ip:ip(c)});
  return c.json({id:r.meta.last_row_id},201);
});
school.delete('/calendar/events/:id', need('events.manage'), async (c) => {
  const id=Number(c.req.param('id')),schoolId=sid(c);
  const row=await c.env.DB.prepare('SELECT id FROM school_events WHERE id=? AND school_id=?').bind(id,schoolId).first();
  if(!row)return c.json({error:'Calendar event not found'},404);
  await c.env.DB.prepare('DELETE FROM school_events WHERE id=? AND school_id=?').bind(id,schoolId).run();
  await audit(c.env.DB,{schoolId,actorType:'user',actorId:c.get('auth').id,action:'calendar.event.delete',entity:'school_event',entityId:id,ip:ip(c)});
  return c.json({ok:true});
});


// ---- Audited CSV exports ----
const csvValue = (value) => {
  let s=String(value??'');
  if(/^[=+@\-\t\r]/.test(s))s="'"+s;
  return '"'+s.replace(/"/g,'""')+'"';
};
const csvResponse = (c,filename,headers,rows) => {
  const csv=[headers,...rows].map(row=>row.map(csvValue).join(',')).join('\r\n')+'\r\n';
  c.header('Content-Type','text/csv; charset=utf-8');
  c.header('Content-Disposition','attachment; filename="'+filename+'"');
  c.header('Cache-Control','no-store');
  return c.body(csv);
};
school.get('/exports/students.csv', need('students.read'), async (c) => {
  const schoolId=sid(c);
  const {results}=await c.env.DB.prepare(
    `SELECT s.admission_no,s.first_name,s.other_names,s.last_name,s.gender,s.date_of_birth,s.status,cl.name AS class_name,cl.stream
     FROM students s LEFT JOIN classes cl ON cl.school_id=s.school_id AND cl.id=s.class_id
     WHERE s.school_id=? ORDER BY s.admission_no`
  ).bind(schoolId).all();
  await audit(c.env.DB,{schoolId,actorType:'user',actorId:c.get('auth').id,action:'export.students',entity:'students',detail:{rows:results.length},ip:ip(c)});
  return csvResponse(c,'acadex-students.csv',['Admission number','First name','Other names','Last name','Gender','Date of birth','Status','Class','Stream'],results.map(x=>[x.admission_no,x.first_name,x.other_names,x.last_name,x.gender,x.date_of_birth,x.status,x.class_name,x.stream]));
});
school.get('/exports/attendance.csv', need('academics.read'), async (c) => {
  const from=String(c.req.query('from')||''),to=String(c.req.query('to')||'');
  if(!validDay(from)||!validDay(to)||from>to)return c.json({error:'Choose a valid date range'},400);
  const schoolId=sid(c);
  const {results}=await c.env.DB.prepare(
    `SELECT a.day,cl.name AS class_name,cl.stream,s.admission_no,s.first_name,s.last_name,a.status,u.full_name AS recorded_by
     FROM attendance a JOIN students s ON s.school_id=a.school_id AND s.id=a.student_id
     JOIN classes cl ON cl.school_id=a.school_id AND cl.id=a.class_id
     LEFT JOIN users u ON u.school_id=a.school_id AND u.id=a.recorded_by
     WHERE a.school_id=? AND a.day BETWEEN ? AND ? ORDER BY a.day,cl.name,s.admission_no`
  ).bind(schoolId,from,to).all();
  await audit(c.env.DB,{schoolId,actorType:'user',actorId:c.get('auth').id,action:'export.attendance',entity:'attendance',detail:{from,to,rows:results.length},ip:ip(c)});
  return csvResponse(c,'acadex-attendance.csv',['Date','Class','Stream','Admission number','First name','Last name','Status','Recorded by'],results.map(x=>[x.day,x.class_name,x.stream,x.admission_no,x.first_name,x.last_name,x.status,x.recorded_by]));
});
school.get('/exports/finance.csv', need('finance.read'), async (c) => {
  const from=String(c.req.query('from')||''),to=String(c.req.query('to')||'');
  if(!validDay(from)||!validDay(to)||from>to)return c.json({error:'Choose a valid date range'},400);
  const schoolId=sid(c);
  const {results}=await c.env.DB.prepare(
    `SELECT t.txn_date,cb.name AS cashbook,t.direction,t.amount_minor,t.description,r.receipt_no,u.full_name AS recorded_by
     FROM financial_transactions t JOIN cashbooks cb ON cb.school_id=t.school_id AND cb.id=t.cashbook_id
     LEFT JOIN receipts r ON r.school_id=t.school_id AND r.id=t.receipt_id
     LEFT JOIN users u ON u.school_id=t.school_id AND u.id=t.created_by
     WHERE t.school_id=? AND t.txn_date BETWEEN ? AND ? ORDER BY t.txn_date,t.id`
  ).bind(schoolId,from,to).all();
  await audit(c.env.DB,{schoolId,actorType:'user',actorId:c.get('auth').id,action:'export.finance',entity:'financial_transactions',detail:{from,to,rows:results.length},ip:ip(c)});
  return csvResponse(c,'acadex-finance.csv',['Date','Cashbook','Direction','Amount UGX','Description','Receipt number','Recorded by'],results.map(x=>[x.txn_date,x.cashbook,x.direction,x.amount_minor,x.description,x.receipt_no,x.recorded_by]));
});
