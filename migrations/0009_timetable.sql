-- 0009: timetable foundation. All school-owned references are tenant-composite.
CREATE TABLE timetable_entries (
  id INTEGER PRIMARY KEY,
  school_id INTEGER NOT NULL,
  class_id INTEGER NOT NULL,
  subject_id INTEGER NOT NULL,
  teacher_user_id INTEGER,
  weekday INTEGER NOT NULL CHECK (weekday BETWEEN 1 AND 7),
  starts_at TEXT NOT NULL,
  ends_at TEXT NOT NULL,
  room TEXT,
  term_id INTEGER,
  created_by INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (starts_at < ends_at),
  FOREIGN KEY (school_id, class_id) REFERENCES classes(school_id, id),
  FOREIGN KEY (school_id, subject_id) REFERENCES subjects(school_id, id),
  FOREIGN KEY (school_id, teacher_user_id) REFERENCES users(school_id, id),
  FOREIGN KEY (school_id, term_id) REFERENCES academic_terms(school_id, id)
);
CREATE INDEX idx_timetable_class_day ON timetable_entries(school_id, class_id, weekday, starts_at);
CREATE INDEX idx_timetable_teacher_day ON timetable_entries(school_id, teacher_user_id, weekday, starts_at);
INSERT INTO permissions (code, description) VALUES ('timetable.manage','Create and edit class timetables');
INSERT INTO role_permissions
SELECT r.id,p.id FROM roles r JOIN permissions p ON p.code='timetable.manage'
WHERE r.code IN ('director','headteacher','deputy');
