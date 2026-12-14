-- 0014: enforce timetable non-overlap even under concurrent writes.
CREATE TRIGGER timetable_no_overlap_insert BEFORE INSERT ON timetable_entries
WHEN EXISTS (
  SELECT 1 FROM timetable_entries t
  WHERE t.school_id=NEW.school_id AND t.weekday=NEW.weekday
    AND (t.class_id=NEW.class_id OR (NEW.teacher_user_id IS NOT NULL AND t.teacher_user_id=NEW.teacher_user_id))
    AND t.starts_at<NEW.ends_at AND t.ends_at>NEW.starts_at
)
BEGIN SELECT RAISE(ABORT,'timetable lesson overlaps an existing lesson'); END;

CREATE TRIGGER timetable_no_overlap_update BEFORE UPDATE ON timetable_entries
WHEN EXISTS (
  SELECT 1 FROM timetable_entries t
  WHERE t.school_id=NEW.school_id AND t.weekday=NEW.weekday AND t.id<>NEW.id
    AND (t.class_id=NEW.class_id OR (NEW.teacher_user_id IS NOT NULL AND t.teacher_user_id=NEW.teacher_user_id))
    AND t.starts_at<NEW.ends_at AND t.ends_at>NEW.starts_at
)
BEGIN SELECT RAISE(ABORT,'timetable lesson overlaps an existing lesson'); END;
