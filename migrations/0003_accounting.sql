-- 0003: school accounting. Money is stored as integer minor units (UGX has no decimals).
-- Posted financial rows are immutable: corrections are made by reversal entries.
CREATE TABLE accounts (
  id INTEGER PRIMARY KEY,
  school_id INTEGER NOT NULL REFERENCES schools(id),
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('asset','liability','equity','income','expense')),
  is_active INTEGER NOT NULL DEFAULT 1,
  UNIQUE (school_id, id), UNIQUE (school_id, code)
);
CREATE TABLE cashbooks (
  id INTEGER PRIMARY KEY,
  school_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  account_id INTEGER NOT NULL,
  UNIQUE (school_id, id), UNIQUE (school_id, name),
  FOREIGN KEY (school_id, account_id) REFERENCES accounts(school_id, id)
);
CREATE TABLE fee_items (
  id INTEGER PRIMARY KEY,
  school_id INTEGER NOT NULL REFERENCES schools(id),
  name TEXT NOT NULL,
  income_account_id INTEGER NOT NULL,
  UNIQUE (school_id, id), UNIQUE (school_id, name),
  FOREIGN KEY (school_id, income_account_id) REFERENCES accounts(school_id, id)
);
CREATE TABLE fee_structures (
  id INTEGER PRIMARY KEY,
  school_id INTEGER NOT NULL,
  term_id INTEGER NOT NULL,
  class_id INTEGER NOT NULL,
  fee_item_id INTEGER NOT NULL,
  amount_minor INTEGER NOT NULL CHECK (amount_minor >= 0),
  UNIQUE (school_id, term_id, class_id, fee_item_id),
  FOREIGN KEY (school_id, term_id) REFERENCES academic_terms(school_id, id),
  FOREIGN KEY (school_id, class_id) REFERENCES classes(school_id, id),
  FOREIGN KEY (school_id, fee_item_id) REFERENCES fee_items(school_id, id)
);

CREATE TABLE journals (
  id INTEGER PRIMARY KEY,
  school_id INTEGER NOT NULL REFERENCES schools(id),
  journal_no TEXT NOT NULL,
  entry_date TEXT NOT NULL,
  memo TEXT,
  source TEXT NOT NULL DEFAULT 'manual',
  reverses_journal_id INTEGER,
  posted_by INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (school_id, id), UNIQUE (school_id, journal_no),
  FOREIGN KEY (school_id, reverses_journal_id) REFERENCES journals(school_id, id)
);
CREATE TABLE journal_lines (
  id INTEGER PRIMARY KEY,
  school_id INTEGER NOT NULL,
  journal_id INTEGER NOT NULL,
  account_id INTEGER NOT NULL,
  debit_minor INTEGER NOT NULL DEFAULT 0 CHECK (debit_minor >= 0),
  credit_minor INTEGER NOT NULL DEFAULT 0 CHECK (credit_minor >= 0),
  student_id INTEGER,
  CHECK ((debit_minor > 0) <> (credit_minor > 0)),
  FOREIGN KEY (school_id, journal_id) REFERENCES journals(school_id, id),
  FOREIGN KEY (school_id, account_id) REFERENCES accounts(school_id, id),
  FOREIGN KEY (school_id, student_id) REFERENCES students(school_id, id)
);
CREATE INDEX idx_jlines_journal ON journal_lines(school_id, journal_id);
CREATE INDEX idx_jlines_account ON journal_lines(school_id, account_id);

-- Student ledger: one row per event; balance = SUM(amount_minor) where positive = owed.
CREATE TABLE student_ledgers (
  id INTEGER PRIMARY KEY,
  school_id INTEGER NOT NULL,
  student_id INTEGER NOT NULL,
  term_id INTEGER,
  entry_type TEXT NOT NULL
    CHECK (entry_type IN ('opening','charge','payment','discount','adjustment','reversal')),
  amount_minor INTEGER NOT NULL CHECK (amount_minor <> 0),
  description TEXT,
  receipt_id INTEGER,
  journal_id INTEGER,
  reverses_entry_id INTEGER,
  created_by INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (school_id, id),
  CHECK (entry_type NOT IN ('payment','discount') OR amount_minor < 0),
  CHECK (entry_type NOT IN ('opening','charge') OR amount_minor > 0),
  FOREIGN KEY (school_id, student_id) REFERENCES students(school_id, id),
  FOREIGN KEY (school_id, term_id) REFERENCES academic_terms(school_id, id),
  FOREIGN KEY (school_id, journal_id) REFERENCES journals(school_id, id),
  FOREIGN KEY (school_id, reverses_entry_id) REFERENCES student_ledgers(school_id, id)
);
CREATE INDEX idx_sledger_student ON student_ledgers(school_id, student_id);

CREATE TABLE fee_charges (
  id INTEGER PRIMARY KEY,
  school_id INTEGER NOT NULL,
  student_id INTEGER NOT NULL,
  term_id INTEGER NOT NULL,
  fee_item_id INTEGER NOT NULL,
  ledger_entry_id INTEGER NOT NULL,
  UNIQUE (school_id, student_id, term_id, fee_item_id),
  FOREIGN KEY (school_id, student_id) REFERENCES students(school_id, id),
  FOREIGN KEY (school_id, term_id) REFERENCES academic_terms(school_id, id),
  FOREIGN KEY (school_id, fee_item_id) REFERENCES fee_items(school_id, id),
  FOREIGN KEY (school_id, ledger_entry_id) REFERENCES student_ledgers(school_id, id)
);

CREATE TABLE receipts (
  id INTEGER PRIMARY KEY,
  school_id INTEGER NOT NULL REFERENCES schools(id),
  receipt_no TEXT NOT NULL,
  parent_id INTEGER,
  payer_name TEXT NOT NULL,
  total_minor INTEGER NOT NULL CHECK (total_minor > 0),
  method TEXT NOT NULL CHECK (method IN ('cash','bank','mtn_momo','airtel_money','cheque','other')),
  reference TEXT,
  cashbook_id INTEGER NOT NULL,
  verify_code TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('pending_approval','posted','reversed')),
  received_on TEXT NOT NULL,
  issued_by INTEGER,
  approved_by INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (school_id, id), UNIQUE (school_id, receipt_no),
  FOREIGN KEY (school_id, parent_id) REFERENCES parents(school_id, id),
  FOREIGN KEY (school_id, cashbook_id) REFERENCES cashbooks(school_id, id)
);
-- One receipt can allocate to several children (consolidated receipt).
CREATE TABLE receipt_allocations (
  id INTEGER PRIMARY KEY,
  school_id INTEGER NOT NULL,
  receipt_id INTEGER NOT NULL,
  student_id INTEGER NOT NULL,
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  ledger_entry_id INTEGER NOT NULL,
  FOREIGN KEY (school_id, receipt_id) REFERENCES receipts(school_id, id),
  FOREIGN KEY (school_id, student_id) REFERENCES students(school_id, id),
  FOREIGN KEY (school_id, ledger_entry_id) REFERENCES student_ledgers(school_id, id)
);
CREATE TABLE financial_transactions (
  id INTEGER PRIMARY KEY,
  school_id INTEGER NOT NULL,
  cashbook_id INTEGER NOT NULL,
  txn_date TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('in','out')),
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  description TEXT,
  receipt_id INTEGER,
  expense_id INTEGER,
  journal_id INTEGER,
  created_by INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (school_id, cashbook_id) REFERENCES cashbooks(school_id, id),
  FOREIGN KEY (school_id, receipt_id) REFERENCES receipts(school_id, id),
  FOREIGN KEY (school_id, journal_id) REFERENCES journals(school_id, id)
);
CREATE TABLE expense_records (
  id INTEGER PRIMARY KEY,
  school_id INTEGER NOT NULL,
  expense_account_id INTEGER NOT NULL,
  cashbook_id INTEGER NOT NULL,
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  payee TEXT, description TEXT,
  status TEXT NOT NULL DEFAULT 'pending_approval'
    CHECK (status IN ('pending_approval','approved','rejected','reversed')),
  requested_by INTEGER, approved_by INTEGER,
  expense_date TEXT NOT NULL,
  journal_id INTEGER,
  UNIQUE (school_id, id),
  FOREIGN KEY (school_id, expense_account_id) REFERENCES accounts(school_id, id),
  FOREIGN KEY (school_id, cashbook_id) REFERENCES cashbooks(school_id, id)
);

-- Immutability triggers for posted money records.
CREATE TRIGGER journals_no_update BEFORE UPDATE ON journals
BEGIN SELECT RAISE(ABORT, 'journals are immutable; post a reversal'); END;
CREATE TRIGGER journals_no_delete BEFORE DELETE ON journals
BEGIN SELECT RAISE(ABORT, 'journals are immutable; post a reversal'); END;
CREATE TRIGGER jlines_no_update BEFORE UPDATE ON journal_lines
BEGIN SELECT RAISE(ABORT, 'journal lines are immutable'); END;
CREATE TRIGGER jlines_no_delete BEFORE DELETE ON journal_lines
BEGIN SELECT RAISE(ABORT, 'journal lines are immutable'); END;
CREATE TRIGGER sledger_no_update BEFORE UPDATE ON student_ledgers
BEGIN SELECT RAISE(ABORT, 'ledger entries are immutable; post a reversal'); END;
CREATE TRIGGER sledger_no_delete BEFORE DELETE ON student_ledgers
BEGIN SELECT RAISE(ABORT, 'ledger entries are immutable; post a reversal'); END;
CREATE TRIGGER ftxn_no_update BEFORE UPDATE ON financial_transactions
BEGIN SELECT RAISE(ABORT, 'transactions are immutable'); END;
CREATE TRIGGER ftxn_no_delete BEFORE DELETE ON financial_transactions
BEGIN SELECT RAISE(ABORT, 'transactions are immutable'); END;
CREATE TRIGGER receipts_no_delete BEFORE DELETE ON receipts
BEGIN SELECT RAISE(ABORT, 'receipts cannot be deleted; reverse them'); END;
CREATE TRIGGER receipts_limited_update BEFORE UPDATE ON receipts
WHEN NEW.total_minor <> OLD.total_minor OR NEW.receipt_no <> OLD.receipt_no
  OR NEW.verify_code <> OLD.verify_code OR NEW.school_id <> OLD.school_id
BEGIN SELECT RAISE(ABORT, 'receipt amounts and numbers are immutable'); END;

-- A journal must balance: enforced when a journal is "sealed" via the balance view check in app code
-- and verified by test/ledger.test.mjs; this view makes imbalance easy to detect.
CREATE VIEW v_unbalanced_journals AS
SELECT school_id, journal_id, SUM(debit_minor) AS debits, SUM(credit_minor) AS credits
FROM journal_lines GROUP BY school_id, journal_id
HAVING SUM(debit_minor) <> SUM(credit_minor);
