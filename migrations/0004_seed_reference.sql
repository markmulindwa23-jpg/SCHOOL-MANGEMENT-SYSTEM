INSERT INTO roles (code, name) VALUES
 ('director','Director'),('headteacher','Headteacher'),('deputy','Deputy Headteacher'),
 ('bursar','Bursar'),('teacher','Teacher'),('secretary','Secretary'),
 ('parent','Parent'),('student','Student');
INSERT INTO permissions (code, description) VALUES
 ('school.manage','Edit school profile and branding'),
 ('users.manage','Create and disable users, assign permissions'),
 ('students.read','View students'),('students.write','Admit and edit students'),
 ('academics.read','View academic data'),('marks.write','Enter marks'),
 ('reports.publish','Publish report cards'),
 ('attendance.write','Record attendance'),
 ('finance.read','View finance records'),('finance.receipt','Issue receipts'),
 ('finance.approve','Approve payments and expenses'),('finance.journal','Post journals'),
 ('announcements.write','Post announcements'),
 ('portal.family','View own children records (parent portal)');
-- role -> permission defaults (Director gets everything)
INSERT INTO role_permissions SELECT r.id, p.id FROM roles r, permissions p WHERE r.code='director' AND p.code <> 'portal.family';
INSERT INTO role_permissions SELECT r.id, p.id FROM roles r, permissions p
 WHERE r.code IN ('headteacher','deputy')
 AND p.code IN ('students.read','students.write','academics.read','marks.write','reports.publish','attendance.write','finance.read','announcements.write');
INSERT INTO role_permissions SELECT r.id, p.id FROM roles r, permissions p
 WHERE r.code='bursar' AND p.code IN ('students.read','finance.read','finance.receipt','finance.journal');
INSERT INTO role_permissions SELECT r.id, p.id FROM roles r, permissions p
 WHERE r.code='teacher' AND p.code IN ('students.read','academics.read','marks.write','attendance.write');
INSERT INTO role_permissions SELECT r.id, p.id FROM roles r, permissions p
 WHERE r.code='secretary' AND p.code IN ('students.read','students.write','announcements.write');
INSERT INTO role_permissions SELECT r.id, p.id FROM roles r, permissions p
 WHERE r.code IN ('parent','student') AND p.code='portal.family';
-- Starter plans. Prices are placeholders at 0: set real prices from Super Admin.
INSERT INTO subscription_plans (code,name,billing_period,price_minor,max_students,max_staff,trial_days,features_json) VALUES
 ('trial','Free Trial','trial',0,100,10,30,'["core","finance"]'),
 ('starter_term','Starter (termly)','termly',0,300,20,0,'["core","finance"]'),
 ('pro_term','Professional (termly)','termly',0,1500,100,0,'["core","finance","library","transport","inventory"]');
