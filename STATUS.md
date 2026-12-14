# Multi-School Platform: status

Last updated: 2026-12-14 (Acadex rebuild branch progress; release not yet approved)


## Acadex help desk and release readiness (2026-12-13)
- Added a school-scoped support request workflow: staff can submit issues, track status and read the Director's response; users cannot see another school's requests.
- Added an optional Cloudflare Workers AI help assistant. It receives only the user's question and is explicitly instructed not to access or request private school records, passwords or payment details. The AI binding is declared in wrangler.jsonc; it must be available in the Cloudflare account for live answers.
- Help desk retains the built-in guide and WhatsApp links to active staff phone numbers.
- Staff profile editing (name, phone, email and role) was already present; profile photos are supported for self-service and account creation.
- Dashboard financial analytics and income/expenditure charts are already present; do not replace them with mock data.
- Offline mode currently caches selected GET/read responses only. Writes, especially receipts and accounting transactions, are not queued offline; they remain online-only until an idempotent sync protocol is implemented and tested. This avoids duplicate or partially posted financial records.
- Automated test run after the support changes: API and schema checks passed; several older simulated-browser UI tests still fail and must be reconciled with the current interface before release.
- GitHub Actions deployment workflow was restored. Cloudflare deployment is skipped until repository Actions secrets CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are configured. No live deployment is claimed.
- New migration 0007_support_tickets.sql must be applied to the remote D1 database before support requests can be used live. Apply migrations after taking a database backup.
- Automated WhatsApp Business messaging is not connected. It requires the school's approved WhatsApp Business Platform account, phone number ID and access token; ordinary staff WhatsApp links do not need these credentials.

## Verified by automated tests (npm test: 32 passing, repeated runs stable)
- Appearance, accounts, expenses and statements, menu, multi-school recovery: all covered and passing (these were written earlier but unrun)
- Privacy policy (#/privacy) and terms (#/terms): public, linked from sign-in, registration and the app footer
- Migrations 0001 to 0004 apply cleanly on SQLite (same engine as D1)
- Database-level tenant isolation (composite school_id foreign keys)
- Immutable ledger, journals, transactions, audit log; receipts cannot be deleted
- API: login, lockout, rate limits, CSRF, sessions, password reset (no account leak)
- API: school registration, approval, suspension, reactivation, plans, plan limits
- API: cross-school read and write attempts all rejected, spoofed school_id ignored
- API: role permissions, Director-assigned permissions, privilege escalation blocked
- API: fee charges, consolidated multi-child receipts, reversal, trial balance, atomic batches
- API: parent portal restricted to own children, public receipt verification
- Frontend (public/): driven in a simulated browser against the real Worker: school registration, owner approval, sign-in, setup, admission, class fee charging, consolidated receipt, printing, reversal, outstanding balances, cashbook, trial balance, staff creation, receipt verification page, output escaping (XSS)

## Appearance (new, tests passing)
- Director (anyone with school.manage) controls: system name, tagline, logo, splash screen (layout, length, colour), main/accent/menu colours, light/dark/follow-device, text style, corner roundness, spacing; ready-made looks; live preview; reset
- Platform owner controls the platform default (splash and sign-in pages for visitors without a school)
- Sign-in page takes on a school's look once its school code is entered; the device remembers the last school
- Stored in app_settings (no migration). Strictly validated: colours, listed choices, short text, small PNG/JPEG/WebP logo only

## Accounts (new, tests passing)
- Director adds staff, parent and student logins with a generated temporary password; sign-in details are shown once with a Copy button
- Edit name, phone, email and role; reset a forgotten password (signs the person out, forces a new one); disable or enable; search and role filter
- Parent logins can be linked to a parent record while creating them
- Safeguards: nobody can create, edit or reset a higher-ranked account; you cannot change your own role, status or reset your own password here; every change is audited and passwords never appear in the log
- Sign-in page: split layout, personal menu panel (position, slim, theme; saved per device), forgotten-password page (explains asking the Director)

## Expenses and statements (new, tests passing)
- Expenses: bursar requests, someone with finance.approve approves or rejects, approved ones can be reversed; approval posts a balanced journal and a cashbook entry atomically, blocked if the cashbook lacks the money, and nobody but the Director approves their own request (migration 0005)
- Financial statements: income and expenditure for any period, balance sheet as at a date, both printable; dashboard shows income against expenditure for the last six months
- Quiet scrollbars; app-style menu (groups fold, glowing indicator)

## Multi-school safeguards (new, tests passing)
- Platform owner can list a school's Directors and reset a locked-out Director's password (Schools page, Directors button); only that school's Directors, owner only, audited

## Before launch
- Fill in LEGAL (operator name and contact email) near the top of the legal section in public/app.js; the pages work without it but are weaker. Have a lawyer review both pages.
- Turnstile is NOT wired into the frontend: do not set TURNSTILE_SECRET yet, or every login and registration will fail with 'Verification failed'. The widget needs adding to the sign-in and register forms (plus CSP allowance for challenges.cloudflare.com) first.
- Attach a custom domain after deploying. No 'made with AI' tag exists in the code.

## Acadex rebuild branch update (2026-12-14)
Working branch: `rebuild/acadex-2.0` · Draft PR #19. Production Worker and production D1 have not been changed by this rebuild work.

Implemented in the rebuild branch:
- Daily attendance, marks and assessments, grading scales, report-card generation/publication and parent report-card access.
- Teacher/class/subject assignments and a weekly timetable with class/teacher overlap checks.
- Library catalogue and book loans/returns; inventory items and immutable stock movements; transport routes, vehicles and student allocations with capacity checks.
- School announcements with audience filtering, personal notifications with read state, and an audience-scoped school calendar.
- CSV exports for student registers, attendance and finance transactions; an opt-in local command for exporting a remote D1 backup.
- Parent portal access to linked children's fee ledgers, published report cards and posted payment receipts; receipt verification links are included.
- Daily scheduled subscription-expiry and grace-period reminders to each school's Director, protected by notification deduplication keys.
- Offline write queue covers finance receipts/expenses/charges and replay-safe attendance and marks updates. Reads use a school/user-partitioned local cache. The PWA install support is present.

The implementation is still being tested. Do not treat these modules as production-ready until the complete current branch passes CI, the new additive migrations are applied to a preview database and exercised, and phone/tablet checks are completed.

### Specialist school staff roles (2026-12-14)
- Added Librarian, Storekeeper, Accountant, Transport Officer, School Nurse / Matron, and Support Staff as distinct account roles.
- Default access is least-privilege: Librarian gets library access; Storekeeper gets inventory access; Accountant gets read-only finance access; Transport Officer gets transport access; School Nurse / Matron gets basic student-record access; Support Staff receives no default access.
- Existing Director, Headteacher, Deputy Headteacher, Bursar, Secretary, Teacher, Parent and Student roles remain.
- The server-side role hierarchy and staff account UI include the new roles; Director can grant additional permissions deliberately.
- Additive migration: 0015_specialist_staff_roles.sql.
- CI run 49393365423 passed all 48 tests and Wrangler dry-run validation. Cloudflare publish job was skipped; production remains unchanged.

## Still required before release
- Richer parent/teacher two-way messaging and automated WhatsApp Business integration; parents can already receive school announcements and notifications.
- PDF file generation (current statements/receipts use browser printing); R2-backed file/photo uploads; password-reset/invite email delivery.
- Live MTN MoMo/Airtel Money integration and subscription renewal/upgrade workflows; these require merchant/provider credentials and verified callbacks.
- Complete preview-D1 migration and workflow verification, backup/restore rehearsal, real-browser testing on phones/tablets, and security review of every role and tenant boundary.
- Subscription plan upgrade/downgrade requests and self-service renewal; expiry reminders are implemented, but renewals are still handled manually by the platform team.
- Any remaining offline-write workflows must be designed with replay protection before being queued. Do not queue non-idempotent stock, loan, transport or finance operations without server-side idempotency.

## Deployment: database ready, Worker NOT yet deployed
Done from Claude on 2026-12-11: D1 database school-platform created (id in wrangler.jsonc) and migrations 0001 to 0005 applied and recorded. The R2 binding was removed because nothing uses R2 yet (R2 is not enabled on the account); add it back when file uploads are built.
Owner login created (markmulindwa23@gmail.com, platform owner; sign in at #/platform-login and change the temporary password). LEGAL details set to Marcvex.
Remaining: push to GitHub, connect the repo in Cloudflare (Workers & Pages > Create > Import a repository) so each push deploys, then attach the custom domain. Steps 1 to 4 below are already done.

Original manual steps for reference:
Manual steps (run on your own machine, never paste tokens into chat):
1. npm install && npx wrangler login
2. npx wrangler d1 create school-platform  -> put the database_id into wrangler.jsonc
3. npx wrangler r2 bucket create school-platform-files
4. npm run db:migrate:remote   (back up first: npx wrangler d1 export school-platform --remote --output backup.sql)
5. OWNER_PASSWORD=... node scripts/create-owner.mjs you@example.com "Your Name" > owner.sql, execute it, delete it
6. SKIP for now: TURNSTILE_SECRET (see Before launch; the frontend does not send a token yet)
7. npm run deploy, then attach your custom domain in Workers > Settings > Domains
