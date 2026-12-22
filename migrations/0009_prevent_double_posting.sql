-- Database-level protection against two requests posting the same money twice.
-- A ledger entry can be reversed only once.
CREATE UNIQUE INDEX uq_sledger_one_reversal
  ON student_ledgers(school_id, reverses_entry_id)
  WHERE reverses_entry_id IS NOT NULL;

-- A payment cannot take a student with ledger history below zero.
-- A student with no ledger entries yet may still pay in advance.
CREATE TRIGGER sledger_no_overpayment BEFORE INSERT ON student_ledgers
WHEN NEW.entry_type = 'payment'
 AND EXISTS (SELECT 1 FROM student_ledgers WHERE school_id=NEW.school_id AND student_id=NEW.student_id)
 AND (SELECT SUM(amount_minor) FROM student_ledgers WHERE school_id=NEW.school_id AND student_id=NEW.student_id) + NEW.amount_minor < 0
BEGIN SELECT RAISE(ABORT, 'payment exceeds outstanding balance'); END;
