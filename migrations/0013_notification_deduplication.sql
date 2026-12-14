-- 0013: stable keys make scheduled subscription reminders idempotent.
ALTER TABLE notifications ADD COLUMN dedupe_key TEXT;
CREATE UNIQUE INDEX uq_notifications_dedupe
  ON notifications(school_id,user_id,dedupe_key)
  WHERE dedupe_key IS NOT NULL;
