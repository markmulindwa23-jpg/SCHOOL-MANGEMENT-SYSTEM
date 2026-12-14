-- 0012: database-level guards for simultaneous library and vehicle allocations.
CREATE TRIGGER library_prevent_overissue BEFORE INSERT ON library_loans
WHEN (SELECT COUNT(*) FROM library_loans
      WHERE school_id=NEW.school_id AND book_id=NEW.book_id AND returned_on IS NULL)
     >= (SELECT total_copies FROM library_books WHERE school_id=NEW.school_id AND id=NEW.book_id)
BEGIN SELECT RAISE(ABORT,'no library copies available'); END;

CREATE TRIGGER transport_prevent_overcapacity BEFORE INSERT ON student_transport
WHEN NEW.vehicle_id IS NOT NULL
 AND (SELECT COUNT(*) FROM student_transport
      WHERE school_id=NEW.school_id AND vehicle_id=NEW.vehicle_id)
     >= (SELECT capacity FROM transport_vehicles WHERE school_id=NEW.school_id AND id=NEW.vehicle_id)
BEGIN SELECT RAISE(ABORT,'vehicle capacity reached'); END;
