-- 0002: students, parents, classes, academics. FKs between tenant tables are composite
-- (school_id, id) so the database itself rejects cross-school references.
CREATE TABLE academic_years (
  id INTEGER PRIMARY KEY,
  school_id INTEGER NOT NULL REFERENCES schools(id),
  name TEXT NOT NULL,
  starts_on TEXT NOT NULL, ends_on TEXT NOT NULL,
  is_current INTEGER NOT NULL DEFAULT 0,
  UNIQUE (school_id, id), UNIQUE (school_id, name)
);
CREATE TABLE academic_terms (
  id INTEGER PRIMARY KEY,
  school_id INTEGER NOT NULL,
  academic_year_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  starts_on TEXT NOT NULL, ends_on TEXT NOT NULL,
  is_current INTEGER NOT NULL DEFAULT 0,
  UNIQUE (school_id, id), UNIQUE (school_id, academic_year_id, name),
  FOREIGN KEY (school_id, academic_year_id) REFERENCES academic_years(school_id, id)
);
CREATE TABLE classes (
  id INTEGER PRIMARY KEY,
  school_id INTEGER NOT NULL REFERENCES schools(id),
  branch_id INTEGER,
  name TEXT NOT NULL,
  stream TEXT NOT NULL DEFAULT '',
  level_order INTEGER NOT NULL DEFAULT 0,
  UNIQUE (school_id, id), UNIQUE (school_id, name, stream),
  FOREIGN KEY (school_id, branch_id) REFERENCES school_branches(school_id, id)
);
CREATE TABLE subjects (
  id INTEGER PRIMARY KEY,
  school_id INTEGER NOT NULL REFERENCES schools(id),
  name TEXT NOT NULL, code TEXT,
  UNIQUE (school_id, id), UNIQUE (school_id, name)
);
CREATE TABLE teacher_assignments (
  id INTEGER PRIMARY KEY,
  school_id INTEGER NOT NULL,
  teacher_user_id INTEGER NOT NULL,
  class_id INTEGER NOT NULL,
  subject_id INTEGER,
  is_class_teacher INTEGER NOT NULL DEFAULT 0,
  UNIQUE (school_id, teacher_user_id, class_id, subject_id),
  FOREIGN KEY (school_id, teacher_user_id) REFERENCES users(school_id, id),
  FOREIGN KEY (school_id, class_id) REFERENCES classes(school_id, id),
  FOREIGN KEY (school_id, subject_id) REFERENCES subjects(school_id, id)
);
CREATE TABLE parents (
  id INTEGER PRIMARY KEY,
  school_id INTEGER NOT NULL REFERENCES schools(id),
  user_id INTEGER,
  full_name TEXT NOT NULL, phone TEXT, email TEXT, address TEXT, occupation TEXT,
  UNIQUE (school_id, id),
  FOREIGN KEY (school_id, user_id) REFERENCES users(school_id, id)
);
CREATE TABLE students (
  id INTEGER PRIMARY KEY,
  school_id INTEGER NOT NULL REFERENCES schools(id),
  branch_id INTEGER,
  admission_no TEXT NOT NULL,
  first_name TEXT NOT NULL, last_name TEXT NOT NULL, other_names TEXT,
  gender TEXT CHECK (gender IN ('M','F')),
  date_of_birth TEXT,
  class_id INTEGER,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','transferred','graduated','suspended','withdrawn')),
  photo_r2_key TEXT,
  user_id INTEGER,
  admitted_on TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (school_id, id), UNIQUE (school_id, admission_no),
  FOREIGN KEY (school_id, class_id) REFERENCES classes(school_id, id),
  FOREIGN KEY (school_id, branch_id) REFERENCES school_branches(school_id, id),
  FOREIGN KEY (school_id, user_id) REFERENCES users(school_id, id)
);
CREATE INDEX idx_students_class ON students(school_id, class_id, status);
CREATE TABLE student_parents (
  school_id INTEGER NOT NULL,
  student_id INTEGER NOT NULL,
  parent_id INTEGER NOT NULL,
  relationship TEXT,
  is_primary INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (student_id, parent_id),
  FOREIGN KEY (school_id, student_id) REFERENCES students(school_id, id),
  FOREIGN KEY (school_id, parent_id) REFERENCES parents(school_id, id)
);
CREATE TABLE student_history (
  id INTEGER PRIMARY KEY,
  school_id INTEGER NOT NULL,
  student_id INTEGER NOT NULL,
  event TEXT NOT NULL, detail TEXT, created_by INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (school_id, student_id) REFERENCES students(school_id, id)
);
CREATE TABLE attendance (
  id INTEGER PRIMARY KEY,
  school_id INTEGER NOT NULL,
  student_id INTEGER NOT NULL,
  class_id INTEGER NOT NULL,
  day TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('present','absent','late','excused')),
  recorded_by INTEGER,
  UNIQUE (school_id, student_id, day),
  FOREIGN KEY (school_id, student_id) REFERENCES students(school_id, id),
  FOREIGN KEY (school_id, class_id) REFERENCES classes(school_id, id)
);
CREATE TABLE grading_scales (
  id INTEGER PRIMARY KEY,
  school_id INTEGER NOT NULL REFERENCES schools(id),
  name TEXT NOT NULL,
  UNIQUE (school_id, id), UNIQUE (school_id, name)
);
CREATE TABLE grade_bands (
  id INTEGER PRIMARY KEY,
  school_id INTEGER NOT NULL,
  scale_id INTEGER NOT NULL,
  min_score REAL NOT NULL, max_score REAL NOT NULL,
  grade TEXT NOT NULL, points INTEGER, remark TEXT,
  CHECK (min_score <= max_score),
  FOREIGN KEY (school_id, scale_id) REFERENCES grading_scales(school_id, id)
);
CREATE TABLE assessments (
  id INTEGER PRIMARY KEY,
  school_id INTEGER NOT NULL,
  term_id INTEGER NOT NULL,
  class_id INTEGER NOT NULL,
  subject_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  max_score REAL NOT NULL CHECK (max_score > 0),
  weight REAL NOT NULL DEFAULT 1,
  UNIQUE (school_id, id),
  FOREIGN KEY (school_id, term_id) REFERENCES academic_terms(school_id, id),
  FOREIGN KEY (school_id, class_id) REFERENCES classes(school_id, id),
  FOREIGN KEY (school_id, subject_id) REFERENCES subjects(school_id, id)
);
CREATE TABLE marks (
  school_id INTEGER NOT NULL,
  assessment_id INTEGER NOT NULL,
  student_id INTEGER NOT NULL,
  score REAL NOT NULL CHECK (score >= 0),
  entered_by INTEGER,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (assessment_id, student_id),
  FOREIGN KEY (school_id, assessment_id) REFERENCES assessments(school_id, id),
  FOREIGN KEY (school_id, student_id) REFERENCES students(school_id, id)
);
CREATE TABLE report_cards (
  id INTEGER PRIMARY KEY,
  school_id INTEGER NOT NULL,
  student_id INTEGER NOT NULL,
  term_id INTEGER NOT NULL,
  summary_json TEXT NOT NULL,
  teacher_comment TEXT, head_comment TEXT,
  published INTEGER NOT NULL DEFAULT 0,
  UNIQUE (school_id, student_id, term_id),
  FOREIGN KEY (school_id, student_id) REFERENCES students(school_id, id),
  FOREIGN KEY (school_id, term_id) REFERENCES academic_terms(school_id, id)
);
CREATE TABLE staff_records (
  id INTEGER PRIMARY KEY,
  school_id INTEGER NOT NULL,
  user_id INTEGER, full_name TEXT NOT NULL, job_title TEXT, hired_on TEXT, phone TEXT,
  FOREIGN KEY (school_id, user_id) REFERENCES users(school_id, id)
);
CREATE TABLE notifications (
  id INTEGER PRIMARY KEY,
  school_id INTEGER, user_id INTEGER,
  title TEXT NOT NULL, body TEXT, read_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE announcements (
  id INTEGER PRIMARY KEY,
  school_id INTEGER,
  title TEXT NOT NULL, body TEXT NOT NULL,
  audience TEXT NOT NULL DEFAULT 'all',
  created_by INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
