import { Hono } from 'hono';
import { authenticate, requireSchool, need, ip } from '../middleware.js';
import { audit } from '../lib/db.js';

export const academics = new Hono();
academics.use('*', authenticate, requireSchool);
const sid = (c) => c.get('auth').schoolId;
const isDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || '') && !Number.isNaN(Date.parse(v));
const owns = (db, table, s, id) => db.prepare(`SELECT 1 FROM ${table} WHERE id=? AND school_id=?`).bind(Number(id), s).first();
const roster = async (db, s, classId) => (await db.prepare("SELECT id,first_name,last_name FROM students WHERE school_id=? AND class_id=? AND status='active' ORDER BY last_name,first_name").bind(s, Number(classId)).all()).results;
// Teachers may only work on classes assigned to them. Other roles with the permission are not limited.
const mayTeach = async (c, classId) => c.get('auth').role !== 'teacher'
  || !!(await c.env.DB.prepare('SELECT 1 FROM teacher_classes WHERE school_id=? AND user_id=? AND class_id=?').bind(sid(c), c.get('auth').id, Number(classId)).first());
const NOT_YOURS = { error: 'This class is not assigned to you. Ask the Director.' };
const log = (c, action, detail) => audit(c.env.DB, { schoolId: sid(c), actorType: 'user', actorId: c.get('auth').id, action, detail, ip: ip(c) });

academics.get('/attendance', need('attendance.write'), async (c) => {
  const { classId, day } = c.req.query(), db = c.env.DB, s = sid(c);
  if (!(await mayTeach(c, classId))) return c.json(NOT_YOURS, 403);
  if (!isDay(day) || !(await owns(db, 'classes', s, classId))) return c.json({ error: 'Choose a class and a date' }, 400);
  const { results } = await db.prepare('SELECT student_id,status FROM attendance WHERE school_id=? AND class_id=? AND day=?').bind(s, Number(classId), day).all();
  const saved = new Map(results.map((r) => [r.student_id, r.status]));
  return c.json({ students: (await roster(db, s, classId)).map((x) => ({ ...x, status: saved.get(x.id) || '' })) });
});
academics.put('/attendance', need('attendance.write'), async (c) => {
  const b = await c.req.json().catch(() => ({})), db = c.env.DB, s = sid(c);
  if (!(await mayTeach(c, b.classId))) return c.json(NOT_YOURS, 403);
  if (!isDay(b.day) || !(await owns(db, 'classes', s, b.classId))) return c.json({ error: 'Choose a class and a date' }, 400);
  const ids = new Set((await roster(db, s, b.classId)).map((x) => x.id));
  const rows = (Array.isArray(b.records) ? b.records : []).filter((r) => ids.has(r.studentId) && ['present', 'absent', 'late', 'excused'].includes(r.status));
  if (!rows.length) return c.json({ error: 'Mark at least one student' }, 400);
  // one statement for the whole class keeps within D1's query limit
  await db.prepare(`INSERT INTO attendance (school_id,student_id,class_id,day,status,recorded_by)
    SELECT ?,json_extract(value,'$.studentId'),?,?,json_extract(value,'$.status'),? FROM json_each(?) WHERE true
    ON CONFLICT(school_id,student_id,day) DO UPDATE SET status=excluded.status,class_id=excluded.class_id,recorded_by=excluded.recorded_by`)
    .bind(s, Number(b.classId), b.day, c.get('auth').id, JSON.stringify(rows)).run();
  await log(c, 'attendance.save', { classId: b.classId, day: b.day, count: rows.length });
  return c.json({ saved: rows.length });
});

academics.get('/subjects', need('academics.read'), async (c) =>
  c.json({ subjects: (await c.env.DB.prepare('SELECT id,name FROM subjects WHERE school_id=? ORDER BY name').bind(sid(c)).all()).results }));
academics.post('/subjects', need('school.manage'), async (c) => {
  const name = String((await c.req.json().catch(() => ({}))).name || '').trim().slice(0, 60);
  if (!name) return c.json({ error: 'Subject name is required' }, 400);
  try { await c.env.DB.prepare('INSERT INTO subjects (school_id,name) VALUES (?,?)').bind(sid(c), name).run(); }
  catch { return c.json({ error: 'That subject already exists' }, 409); }
  return c.json({ ok: true }, 201);
});

// The school sets its own grading. Nothing is assumed.
academics.get('/grading', need('academics.read'), async (c) =>
  c.json({ bands: (await c.env.DB.prepare('SELECT min_score AS min,grade FROM grade_bands WHERE school_id=? ORDER BY min_score DESC').bind(sid(c)).all()).results }));
academics.put('/grading', need('school.manage'), async (c) => {
  const b = await c.req.json().catch(() => ({})), db = c.env.DB, s = sid(c);
  const bands = Array.isArray(b.bands) ? b.bands.slice(0, 20) : [];
  if (!bands.length || bands.some((x) => !(x.min >= 0 && x.min <= 100) || !String(x.grade || '').trim())) return c.json({ error: 'Each line needs a lowest mark from 0 to 100 and a grade' }, 400);
  await db.prepare("INSERT OR IGNORE INTO grading_scales (school_id,name) VALUES (?,'Default')").bind(s).run();
  const scale = await db.prepare("SELECT id FROM grading_scales WHERE school_id=? AND name='Default'").bind(s).first();
  await db.batch([
    db.prepare('DELETE FROM grade_bands WHERE school_id=?').bind(s),
    ...bands.map((x) => db.prepare('INSERT INTO grade_bands (school_id,scale_id,min_score,max_score,grade) VALUES (?,?,?,100,?)').bind(s, scale.id, x.min, String(x.grade).trim().slice(0, 10))),
  ]);
  await log(c, 'grading.save', { bands: bands.length });
  return c.json({ ok: true });
});

async function assessment(db, s, q) {
  return db.prepare('SELECT id,max_score FROM assessments WHERE school_id=? AND term_id=? AND class_id=? AND subject_id=? AND name=?')
    .bind(s, Number(q.termId), Number(q.classId), Number(q.subjectId), String(q.exam || '').trim()).first();
}
academics.get('/marks', need('marks.write'), async (c) => {
  const q = c.req.query(), db = c.env.DB, s = sid(c), a = await assessment(db, s, q);
  if (!(await mayTeach(c, q.classId))) return c.json(NOT_YOURS, 403);
  const { results } = a ? await db.prepare('SELECT student_id,score FROM marks WHERE school_id=? AND assessment_id=?').bind(s, a.id).all() : { results: [] };
  const saved = new Map(results.map((r) => [r.student_id, r.score]));
  return c.json({ maxScore: a?.max_score || 100, students: (await roster(db, s, q.classId)).map((x) => ({ ...x, score: saved.get(x.id) ?? '' })) });
});
academics.put('/marks', need('marks.write'), async (c) => {
  const b = await c.req.json().catch(() => ({})), db = c.env.DB, s = sid(c), exam = String(b.exam || '').trim().slice(0, 40);
  if (!(await mayTeach(c, b.classId))) return c.json(NOT_YOURS, 403);
  if (!exam || !(await owns(db, 'classes', s, b.classId)) || !(await owns(db, 'academic_terms', s, b.termId)) || !(await owns(db, 'subjects', s, b.subjectId))) return c.json({ error: 'Choose a class, term, subject and exam name' }, 400);
  const max = Number(b.maxScore);
  if (!(max > 0 && max <= 1000)) return c.json({ error: 'Enter what the exam is marked out of' }, 400);
  const ids = new Set((await roster(db, s, b.classId)).map((x) => x.id));
  const rows = (Array.isArray(b.scores) ? b.scores : []).filter((r) => ids.has(r.studentId));
  if (!rows.length || rows.some((r) => typeof r.score !== 'number' || !(r.score >= 0 && r.score <= max))) return c.json({ error: `Marks must be between 0 and ${max}` }, 400);
  let a = await assessment(db, s, { ...b, exam });
  if (a && a.max_score !== max) return c.json({ error: `This exam was saved as out of ${a.max_score}` }, 409);
  if (!a) {
    await db.prepare('INSERT INTO assessments (school_id,term_id,class_id,subject_id,name,max_score) VALUES (?,?,?,?,?,?)').bind(s, Number(b.termId), Number(b.classId), Number(b.subjectId), exam, max).run();
    a = await assessment(db, s, { ...b, exam });
  }
  await db.prepare(`INSERT INTO marks (school_id,assessment_id,student_id,score,entered_by)
    SELECT ?,?,json_extract(value,'$.studentId'),json_extract(value,'$.score'),? FROM json_each(?) WHERE true
    ON CONFLICT(assessment_id,student_id) DO UPDATE SET score=excluded.score,entered_by=excluded.entered_by,updated_at=datetime('now')`)
    .bind(s, a.id, c.get('auth').id, JSON.stringify(rows)).run();
  await log(c, 'marks.save', { assessmentId: a.id, count: rows.length });
  return c.json({ saved: rows.length });
});

// Publishing freezes each student's results, so parents see what was released.
academics.post('/reports/publish', need('reports.publish'), async (c) => {
  const b = await c.req.json().catch(() => ({})), db = c.env.DB, s = sid(c);
  if (!(await owns(db, 'classes', s, b.classId)) || !(await owns(db, 'academic_terms', s, b.termId))) return c.json({ error: 'Choose a class and term' }, 400);
  const term = await db.prepare('SELECT t.name,y.name AS year FROM academic_terms t JOIN academic_years y ON y.id=t.academic_year_id AND y.school_id=t.school_id WHERE t.id=? AND t.school_id=?').bind(Number(b.termId), s).first();
  const { results } = await db.prepare(`SELECT m.student_id,j.name AS subject,ROUND(SUM(m.score)*100.0/SUM(a.max_score),1) AS percent
    FROM marks m JOIN assessments a ON a.id=m.assessment_id AND a.school_id=m.school_id JOIN subjects j ON j.id=a.subject_id AND j.school_id=a.school_id
    WHERE m.school_id=? AND a.class_id=? AND a.term_id=? GROUP BY m.student_id,j.id ORDER BY j.name`).bind(s, Number(b.classId), Number(b.termId)).all();
  if (!results.length) return c.json({ error: 'No marks have been entered for this class and term' }, 400);
  const bands = (await db.prepare('SELECT min_score,grade FROM grade_bands WHERE school_id=? ORDER BY min_score DESC').bind(s).all()).results;
  const by = {};
  for (const r of results) (by[r.student_id] ||= []).push({ subject: r.subject, percent: r.percent, grade: bands.find((g) => r.percent >= g.min_score)?.grade || '' });
  const rows = Object.entries(by).map(([id, subjects]) => ({ id: Number(id), summary: JSON.stringify({ term: `${term.year} ${term.name}`, subjects, average: Math.round(subjects.reduce((t, x) => t + x.percent, 0) / subjects.length * 10) / 10 }) }));
  const averages = rows.map((r) => JSON.parse(r.summary).average);
  for (const r of rows) { const x = JSON.parse(r.summary); r.summary = JSON.stringify({ ...x, position: 1 + averages.filter((v) => v > x.average).length, outOf: rows.length }); }
  await db.prepare(`INSERT INTO report_cards (school_id,student_id,term_id,summary_json,published)
    SELECT ?,json_extract(value,'$.id'),?,json_extract(value,'$.summary'),1 FROM json_each(?) WHERE true
    ON CONFLICT(school_id,student_id,term_id) DO UPDATE SET summary_json=excluded.summary_json,published=1`).bind(s, Number(b.termId), JSON.stringify(rows)).run();
  await log(c, 'report.publish', { classId: b.classId, termId: b.termId, count: rows.length });
  return c.json({ published: rows.length });
});

academics.put('/reports/:studentId/comments', need('reports.publish'), async (c) => {
  const b = await c.req.json().catch(() => ({})), text = (v) => String(v || '').trim().slice(0, 300);
  const r = await c.env.DB.prepare('UPDATE report_cards SET teacher_comment=?,head_comment=? WHERE school_id=? AND student_id=? AND term_id=?')
    .bind(text(b.teacherComment), text(b.headComment), sid(c), Number(c.req.param('studentId')), Number(b.termId)).run();
  if (!r.meta.changes) return c.json({ error: 'Publish the report card first' }, 404);
  await log(c, 'report.comment', { studentId: Number(c.req.param('studentId')), termId: b.termId });
  return c.json({ ok: true });
});

// Staff with academics.read see any student; a parent sees only linked children.
academics.get('/reports/:studentId', async (c) => {
  const a = c.get('auth'), db = c.env.DB, s = sid(c), id = Number(c.req.param('studentId'));
  const allowed = a.perms.includes('academics.read') ? await owns(db, 'students', s, id)
    : a.perms.includes('portal.family') && await db.prepare('SELECT 1 FROM parents p JOIN student_parents sp ON sp.school_id=p.school_id AND sp.parent_id=p.id WHERE p.school_id=? AND p.user_id=? AND sp.student_id=?').bind(s, a.id, id).first();
  if (!allowed) return c.json({ error: 'Student not found' }, 404);
  const { results } = await db.prepare('SELECT term_id,summary_json,teacher_comment,head_comment FROM report_cards WHERE school_id=? AND student_id=? AND published=1 ORDER BY term_id DESC').bind(s, id).all();
  return c.json({ reports: results.map((r) => ({ ...JSON.parse(r.summary_json), termId: r.term_id, teacherComment: r.teacher_comment || '', headComment: r.head_comment || '' })) });
});

academics.get('/teacher-classes', need('users.manage'), async (c) => c.json({ assigned: (await c.env.DB.prepare('SELECT user_id,class_id FROM teacher_classes WHERE school_id=?').bind(sid(c)).all()).results }));
academics.put('/teacher-classes/:userId', need('users.manage'), async (c) => {
  const db = c.env.DB, s = sid(c), uid = Number(c.req.param('userId')), b = await c.req.json().catch(() => ({}));
  if (!(await db.prepare("SELECT 1 FROM users u JOIN roles r ON r.id=u.role_id WHERE u.id=? AND u.school_id=? AND r.code='teacher'").bind(uid, s).first())) return c.json({ error: 'Teacher not found' }, 404);
  const ids = (Array.isArray(b.classIds) ? b.classIds : []).map(Number);
  await db.batch([
    db.prepare('DELETE FROM teacher_classes WHERE school_id=? AND user_id=?').bind(s, uid),
    db.prepare('INSERT INTO teacher_classes (school_id,user_id,class_id) SELECT ?,?,id FROM classes WHERE school_id=? AND id IN (SELECT value FROM json_each(?))').bind(s, uid, s, JSON.stringify(ids)),
  ]);
  await log(c, 'teacher.classes', { userId: uid, classIds: ids });
  return c.json({ ok: true });
});

academics.get('/timetable', need('academics.read'), async (c) =>
  c.json({ slots: (await c.env.DB.prepare('SELECT id,weekday,starts,subject,teacher FROM timetable_slots WHERE school_id=? AND class_id=? ORDER BY weekday,starts').bind(sid(c), Number(c.req.query('classId'))).all()).results }));
academics.post('/timetable', need('school.manage'), async (c) => {
  const b = await c.req.json().catch(() => ({})), db = c.env.DB, s = sid(c);
  const day = Number(b.weekday), subject = String(b.subject || '').trim().slice(0, 60);
  if (!(await owns(db, 'classes', s, b.classId)) || !(day >= 1 && day <= 6) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(b.starts) || !subject) return c.json({ error: 'Choose a class, day, time and subject' }, 400);
  try { await db.prepare('INSERT INTO timetable_slots (school_id,class_id,weekday,starts,subject,teacher) VALUES (?,?,?,?,?,?)').bind(s, Number(b.classId), day, b.starts, subject, String(b.teacher || '').trim().slice(0, 60)).run(); }
  catch { return c.json({ error: 'There is already a lesson at that time' }, 409); }
  return c.json({ ok: true }, 201);
});
academics.delete('/timetable/:id', need('school.manage'), async (c) => {
  await c.env.DB.prepare('DELETE FROM timetable_slots WHERE id=? AND school_id=?').bind(Number(c.req.param('id')), sid(c)).run();
  return c.json({ ok: true });
});
