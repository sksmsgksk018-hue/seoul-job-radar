import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
// Cloudflare D1 인터페이스 최소 모사 (테스트 전용)
export function makeDB() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../migrations/0001_init.sql', import.meta.url), 'utf8'));
  const prep = (sql, args = []) => ({
    bind: (...a) => prep(sql, a),
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    first: async () => db.prepare(sql).get(...args) ?? null,
    run: async () => { const r = db.prepare(sql).run(...args); return { meta: { changes: Number(r.changes) } }; },
  });
  return {
    prepare: (sql) => prep(sql),
    batch: async (stmts) => { const out = []; db.exec('BEGIN'); try { for (const s of stmts) out.push(await s.run()); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; } return out; },
    _raw: db,
  };
}
