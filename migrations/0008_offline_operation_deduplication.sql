-- Stable client operation IDs make offline retries safe. A request ID can create
-- at most one receipt or expense request per school, even if a response is lost.
ALTER TABLE receipts ADD COLUMN client_operation_id TEXT;
CREATE UNIQUE INDEX uq_receipts_client_operation
  ON receipts(school_id, client_operation_id)
  WHERE client_operation_id IS NOT NULL;

ALTER TABLE expense_records ADD COLUMN client_operation_id TEXT;
CREATE UNIQUE INDEX uq_expenses_client_operation
  ON expense_records(school_id, client_operation_id)
  WHERE client_operation_id IS NOT NULL;

-- Defensive database-level protection against replayed offline operations.
CREATE TRIGGER receipts_no_duplicate_client_operation
BEFORE INSERT ON receipts
WHEN NEW.client_operation_id IS NOT NULL
 AND EXISTS (SELECT 1 FROM receipts WHERE school_id=NEW.school_id AND client_operation_id=NEW.client_operation_id)
BEGIN SELECT RAISE(ABORT, 'duplicate receipt operation'); END;

CREATE TRIGGER expenses_no_duplicate_client_operation
BEFORE INSERT ON expense_records
WHEN NEW.client_operation_id IS NOT NULL
 AND EXISTS (SELECT 1 FROM expense_records WHERE school_id=NEW.school_id AND client_operation_id=NEW.client_operation_id)
BEGIN SELECT RAISE(ABORT, 'duplicate expense operation'); END;
