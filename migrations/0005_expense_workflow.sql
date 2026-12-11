-- 0005: expense approval workflow. Additive only.
ALTER TABLE expense_records ADD COLUMN decision_note TEXT;
ALTER TABLE expense_records ADD COLUMN decided_at TEXT;
ALTER TABLE expense_records ADD COLUMN created_at TEXT;
CREATE INDEX idx_expense_school_status ON expense_records(school_id, status);
