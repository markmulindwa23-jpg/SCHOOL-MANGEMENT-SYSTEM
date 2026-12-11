// Minimal D1-compatible adapter over node:sqlite so the real Worker code runs in tests.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';

export function createD1() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  for (const f of readdirSync('migrations').sort()) sqlite.exec(readFileSync(`migrations/${f}`, 'utf8'));
  const norm = (a) => a.map((x) => (x === undefined ? null : x));
  const mk = (sql, args = []) => ({
    sql, args,
    bind: (...a) => mk(sql, norm(a)),
    first: async () => sqlite.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
    run: async () => { const r = sqlite.prepare(sql).run(...args); return { meta: { last_row_id: Number(r.lastInsertRowid), changes: r.changes } }; },
  });
  return {
    sqlite,
    prepare: (sql) => mk(sql),
    batch: async (stmts) => {
      sqlite.exec('BEGIN');
      try {
        const out = [];
        for (const s of stmts) { const r = sqlite.prepare(s.sql).run(...s.args); out.push({ meta: { last_row_id: Number(r.lastInsertRowid), changes: r.changes } }); }
        sqlite.exec('COMMIT');
        return out;
      } catch (e) { sqlite.exec('ROLLBACK'); throw e; }
    },
  };
}
