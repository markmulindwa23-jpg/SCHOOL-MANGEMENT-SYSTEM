-- 0011: school calendar and event publishing.
CREATE TABLE school_events (
  id INTEGER PRIMARY KEY,
  school_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  starts_at TEXT NOT NULL,
  ends_at TEXT NOT NULL,
  location TEXT,
  audience TEXT NOT NULL DEFAULT 'all' CHECK (audience IN ('all','staff','parents','teachers','students')),
  created_by INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (ends_at >= starts_at),
  UNIQUE (school_id,id),
  FOREIGN KEY (school_id) REFERENCES schools(id),
  FOREIGN KEY (school_id,created_by) REFERENCES users(school_id,id)
);
CREATE INDEX idx_school_events_date ON school_events(school_id,starts_at);
INSERT INTO permissions (code,description) VALUES ('events.manage','Create and manage school calendar events');
INSERT INTO role_permissions
SELECT r.id,p.id FROM roles r JOIN permissions p ON p.code='events.manage'
WHERE r.code IN ('director','headteacher','deputy','secretary');
