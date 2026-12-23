-- Safety rules enforced by the database itself. They check new writes only.
CREATE TRIGGER marks_within_max_insert BEFORE INSERT ON marks
WHEN NEW.score > (SELECT max_score FROM assessments WHERE id=NEW.assessment_id AND school_id=NEW.school_id)
BEGIN SELECT RAISE(ABORT, 'RULE: A mark cannot be higher than the maximum score'); END;
CREATE TRIGGER attendance_not_future_insert BEFORE INSERT ON attendance
WHEN NEW.day > date('now','+3 hours')
BEGIN SELECT RAISE(ABORT, 'RULE: Attendance cannot be recorded for a future date'); END;
CREATE TRIGGER academic_years_dates_insert BEFORE INSERT ON academic_years
WHEN NEW.ends_on < NEW.starts_on
BEGIN SELECT RAISE(ABORT, 'RULE: The year cannot end before it starts'); END;
CREATE TRIGGER academic_years_one_current_insert AFTER INSERT ON academic_years
WHEN NEW.is_current = 1
BEGIN UPDATE academic_years SET is_current=0 WHERE school_id=NEW.school_id AND id<>NEW.id AND is_current=1; END;
CREATE TRIGGER academic_terms_dates_insert BEFORE INSERT ON academic_terms
WHEN NEW.ends_on < NEW.starts_on
BEGIN SELECT RAISE(ABORT, 'RULE: The term cannot end before it starts'); END;
CREATE TRIGGER academic_terms_one_current_insert AFTER INSERT ON academic_terms
WHEN NEW.is_current = 1
BEGIN UPDATE academic_terms SET is_current=0 WHERE school_id=NEW.school_id AND id<>NEW.id AND is_current=1; END;
CREATE TRIGGER marks_within_max_update BEFORE UPDATE ON marks
WHEN NEW.score > (SELECT max_score FROM assessments WHERE id=NEW.assessment_id AND school_id=NEW.school_id)
BEGIN SELECT RAISE(ABORT, 'RULE: A mark cannot be higher than the maximum score'); END;
CREATE TRIGGER attendance_not_future_update BEFORE UPDATE ON attendance
WHEN NEW.day > date('now','+3 hours')
BEGIN SELECT RAISE(ABORT, 'RULE: Attendance cannot be recorded for a future date'); END;
CREATE TRIGGER academic_years_dates_update BEFORE UPDATE ON academic_years
WHEN NEW.ends_on < NEW.starts_on
BEGIN SELECT RAISE(ABORT, 'RULE: The year cannot end before it starts'); END;
CREATE TRIGGER academic_years_one_current_update AFTER UPDATE ON academic_years
WHEN NEW.is_current = 1
BEGIN UPDATE academic_years SET is_current=0 WHERE school_id=NEW.school_id AND id<>NEW.id AND is_current=1; END;
CREATE TRIGGER academic_terms_dates_update BEFORE UPDATE ON academic_terms
WHEN NEW.ends_on < NEW.starts_on
BEGIN SELECT RAISE(ABORT, 'RULE: The term cannot end before it starts'); END;
CREATE TRIGGER academic_terms_one_current_update AFTER UPDATE ON academic_terms
WHEN NEW.is_current = 1
BEGIN UPDATE academic_terms SET is_current=0 WHERE school_id=NEW.school_id AND id<>NEW.id AND is_current=1; END;
