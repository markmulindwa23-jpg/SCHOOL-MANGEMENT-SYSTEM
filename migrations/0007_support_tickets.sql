CREATE TABLE support_tickets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  school_id INTEGER NOT NULL REFERENCES schools(id),
  created_by INTEGER NOT NULL,
  category TEXT NOT NULL CHECK(category IN ('account','finance','students','academics','technical','other')),
  subject TEXT NOT NULL CHECK(length(subject) BETWEEN 4 AND 120),
  message TEXT NOT NULL CHECK(length(message) BETWEEN 10 AND 3000),
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','in_progress','resolved','closed')),
  staff_response TEXT,
  responded_by INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY(school_id,created_by) REFERENCES users(school_id,id),
  FOREIGN KEY(school_id,responded_by) REFERENCES users(school_id,id)
);
CREATE INDEX idx_support_tickets_school_status ON support_tickets(school_id,status,created_at DESC);
CREATE INDEX idx_support_tickets_creator ON support_tickets(school_id,created_by,created_at DESC);
