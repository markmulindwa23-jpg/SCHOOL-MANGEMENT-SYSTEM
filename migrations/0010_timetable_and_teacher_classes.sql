CREATE TABLE teacher_classes (
  school_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  class_id INTEGER NOT NULL,
  PRIMARY KEY (user_id, class_id),
  FOREIGN KEY (school_id, user_id) REFERENCES users(school_id, id),
  FOREIGN KEY (school_id, class_id) REFERENCES classes(school_id, id)
);
CREATE TABLE timetable_slots (
  id INTEGER PRIMARY KEY,
  school_id INTEGER NOT NULL,
  class_id INTEGER NOT NULL,
  weekday INTEGER NOT NULL CHECK (weekday BETWEEN 1 AND 6),
  starts TEXT NOT NULL,
  subject TEXT NOT NULL,
  teacher TEXT,
  UNIQUE (school_id, class_id, weekday, starts),
  FOREIGN KEY (school_id, class_id) REFERENCES classes(school_id, id)
);
