# Acadex 2.0 rebuild

This branch is the isolated work area for the next Acadex release. It is based on the current Director workspace fix branch so the existing application remains available while the replacement is developed.

## Non-negotiable safety rules

- Do not delete, rename, or repoint the production Worker or the `school-platform` D1 database.
- Do not run migrations against production from this branch.
- Keep preview resources separate from production resources.
- Do not copy production records into demo data.
- Keep school data tenant-scoped using the authenticated session's school ID.
- Keep receipts, journals, ledgers, audit history, permissions, and offline idempotency protections intact.
- Do not merge or deploy this branch until the user approves after preview testing.

## Build sequence

1. Establish a passing baseline: run schema, API, and UI tests; fix the Director sign-in/workspace flow without weakening authorization.
2. Complete academic workflows: attendance, marks, grading configuration, report cards, and timetable.
3. Complete parent-facing workflows: payment history, receipts, announcements, and notifications.
4. Complete operations: inventory, library, transport, calendar, exports, backup/restore guidance, and file storage where configured.
5. Improve offline support: explicit queue status, safe retry/idempotency, conflict handling, and clear restrictions for actions that cannot safely run offline.
6. Verify responsive layouts on desktop, tablet, and mobile; preserve the compact navigation dock and school-controlled appearance.
7. Run automated tests and preview-only end-to-end checks; prepare a release checklist before any production change.

## Current build status

- Isolated branch created from the latest Director workspace fix commit.
- Existing production configuration and D1 binding are unchanged.
- No database has been deleted or migrated by this rebuild branch.
- No production deployment has been triggered.
- Feature work and test verification are still pending.
