# Multi-School Platform: status

Last updated: 2026-12-13 (all 32 tests run and passing; privacy and terms pages added)


## Corrections and everyday gaps (2026-12-22, 44 tests passing)
- Overlapping payments and reversals post once (migration 0009). Class charging is one batch.
- Undo a wrong charge or opening balance (finance.approve); add fee items; enter old arrears.
- Edit, promote and graduate students; debts of students who left stay in the outstanding list.
- A payment reopens a school closed by expiry, not one suspended by the owner.
- Deploy order: back up, run `npm run db:migrate:remote`, then push. CI does not apply migrations.
- Attendance, marks, school-defined grading, published report cards (staff and parent views).
- Not yet checked in a real browser. Teachers are limited to assigned classes (set on the Timetable page).
- Timetable, printable report cards with positions and comments.
- Turnstile: set TURNSTILE_SITE_KEY (var) and TURNSTILE_SECRET (secret) to switch it on. This replaces the older Turnstile note below.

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

## Not built yet
- Frontend screens for: marks, report cards, attendance, timetable, parent payment history and receipts, notifications, announcements
- Real-browser visual check on phones and tablets (only the simulated browser has run so far)
- Marks, grading (UNEB config), report cards, attendance, timetable APIs
- PDF generation (statements and receipts print from the browser today)
- File uploads to R2 (logo, photos), email sending for password reset, invites
- Inventory, transport, library, messaging, calendar, data export, backup scripts
- Subscription renewal reminders, upgrade/downgrade workflow, mobile money integration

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
