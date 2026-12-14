-- 0015: specialist school staff roles with least-privilege defaults.
-- These roles are additive and do not alter existing staff permissions.
INSERT OR IGNORE INTO roles (code,name) VALUES
 ('librarian','Librarian'),
 ('storekeeper','Storekeeper'),
 ('accountant','Accountant'),
 ('transport_officer','Transport Officer'),
 ('school_nurse','School Nurse / Matron'),
 ('support_staff','Support Staff');

-- Each specialist receives only the module needed for their day-to-day work.
-- Accountants are read-only by default; the Director can grant extra permissions.
INSERT OR IGNORE INTO role_permissions (role_id,permission_id)
SELECT r.id,p.id FROM roles r JOIN permissions p
WHERE (r.code='librarian' AND p.code IN ('library.read','library.manage'))
   OR (r.code='storekeeper' AND p.code IN ('inventory.read','inventory.manage'))
   OR (r.code='accountant' AND p.code='finance.read')
   OR (r.code='transport_officer' AND p.code IN ('transport.read','transport.manage'))
   OR (r.code='school_nurse' AND p.code='students.read');
