-- Free trial is 1 week. Schools already on trial keep their current end date.
UPDATE subscription_plans SET trial_days=7, grace_days=0, name='1-week free trial' WHERE code='trial';
-- Monthly plan. The platform owner sets the price.
INSERT OR IGNORE INTO subscription_plans (code,name,billing_period,price_minor,max_students,max_staff,trial_days,features_json)
VALUES ('monthly','Monthly','monthly',0,1500,100,0,'["core","finance"]');
