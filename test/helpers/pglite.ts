import { PGlite } from '@electric-sql/pglite';
import type { PgDatabase, PgQueryable } from '../../src/index.js';

/**
 * Wraps an in-process PGlite instance in the `PgDatabase` shape the store
 * expects, so the PostgreSQL code path (SQL, constraints, transactions) runs
 * without a server. PGlite is a single connection, so it does not exercise
 * real contention between sessions.
 */
export function pgliteDatabase(db: PGlite): PgDatabase {
  const wrap = (q: Pick<PGlite, 'query'>): PgQueryable => ({
    async query(text, values) {
      const result = await q.query(text, values);
      return { rows: result.rows };
    },
  });
  return {
    ...wrap(db),
    transaction: (fn) => db.transaction((tx) => fn(wrap(tx))),
  };
}

export async function createPglite(): Promise<PGlite> {
  return PGlite.create();
}

let shared: Promise<PGlite> | undefined;

/**
 * One PGlite instance per test file (starting one takes about a second),
 * with the schema dropped so each test starts empty.
 */
export async function freshPgDatabase(): Promise<PgDatabase> {
  shared ??= createPglite();
  const db = await shared;
  await db.exec(
    'DROP TABLE IF EXISTS idx_cursors, idx_blocks, idx_transfers, idx_holdings, idx_metadata_jobs',
  );
  return pgliteDatabase(db);
}
