-- 0006: optional profile photos for students and staff accounts.
-- Existing records remain unchanged; photos are stored as compressed data URLs.
ALTER TABLE students ADD COLUMN photo_data TEXT;
ALTER TABLE users ADD COLUMN photo_data TEXT;
