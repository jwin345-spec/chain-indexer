import { getAddress } from 'viem';
import { LeaseLostError, ReorgBeyondFinalityError } from '../../errors.js';
import {
  ZERO_ADDRESS,
  type Address,
  type Cursor,
  type Hex,
  type Holding,
  type StoredTransfer,
  type TokenRef,
  type TokenStandard,
} from '../../types.js';
import type {
  ClaimRequest,
  CommitBatch,
  CommitResult,
  CommitStageHook,
  FailureUpdate,
  HoldingFilter,
  IndexerStore,
  MetadataJob,
  MetadataJobState,
  MetadataResult,
  RollbackResult,
  RollbackTarget,
  TransferFilter,
} from '../store.js';
import { SCHEMA_STATEMENTS } from './schema.js';

/** The subset of `pg.Pool`, `pg.Client` or a PGlite transaction the adapter uses. */
export interface PgQueryable {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
}

/** A queryable that can also run a function inside one transaction. */
export interface PgDatabase extends PgQueryable {
  transaction<T>(fn: (tx: PgQueryable) => Promise<T>): Promise<T>;
}

/** Structural `pg.Pool`, so `pg` stays a bring-your-own dependency. */
export interface PgPoolLike extends PgQueryable {
  connect(): Promise<PgQueryable & { release(error?: Error): void }>;
}

/** Adapts a `pg.Pool`: each transaction checks out one client and runs BEGIN/COMMIT on it. */
export function pgPoolDatabase(pool: PgPoolLike): PgDatabase {
  return {
    query: (text, values) => pool.query(text, values),
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn(client);
        await client.query('COMMIT');
        client.release();
        return result;
      } catch (error) {
        try {
          await client.query('ROLLBACK');
          client.release();
        } catch (rollbackError) {
          client.release(rollbackError as Error);
        }
        throw error;
      }
    },
  };
}

export interface PostgresStoreOptions {
  readonly db: PgDatabase;
  /** Test hook, see `CommitStageHook`. */
  readonly onCommitStage?: CommitStageHook;
}

interface TransferRow {
  chain_id: number;
  tx_hash: string;
  log_index: number;
  standard: TokenStandard;
  contract: string;
  token_id: string;
  from_address: string;
  to_address: string;
  amount: string;
  block_number: string | number | bigint;
  block_hash: string;
  status: 'tentative' | 'final';
}

interface HoldingRow {
  chain_id: number;
  contract: string;
  token_id: string;
  owner: string;
  balance: string;
  status: 'tentative' | 'final';
}

interface JobRow {
  chain_id: number;
  contract: string;
  token_id: string;
  standard: TokenStandard;
  state: MetadataJobState;
  attempts: number;
  next_attempt_at: string | number | bigint;
  lease_token: string | null;
  lease_expires_at: string | number | bigint | null;
  last_error: string | null;
  result: MetadataResult | string | null;
}

// Recomputes holdings for the tokens listed in $2/$3 from their transfers.
// $4 is the zero address, which is never a holder (mints come from it and
// burns go to it). Ownership status is per token: final only when every one
// of the token's transfers is final.
const TOKENS_CTE = `WITH t AS (
  SELECT DISTINCT contract, token_id FROM unnest($2::text[], $3::numeric[]) AS u(contract, token_id)
)`;

const TRANSFER_COLS = `chain_id, tx_hash, log_index, standard, contract,
  token_id::text AS token_id, from_address, to_address, amount::text AS amount,
  block_number::text AS block_number, block_hash, status`;

const jobCols = (p: string): string => `${p}chain_id, ${p}contract, ${p}token_id::text AS token_id,
  ${p}standard, ${p}state, ${p}attempts, ${p}next_attempt_at::text AS next_attempt_at,
  ${p}lease_token, ${p}lease_expires_at::text AS lease_expires_at, ${p}last_error, ${p}result`;

const SQL = {
  deleteHoldings: `${TOKENS_CTE}
    DELETE FROM idx_holdings h USING t
    WHERE h.chain_id = $1 AND h.contract = t.contract AND h.token_id = t.token_id`,

  insertHoldings: `${TOKENS_CTE},
    x AS (
      SELECT tr.* FROM idx_transfers tr JOIN t USING (contract, token_id) WHERE tr.chain_id = $1
    ),
    s AS (
      SELECT contract, token_id, bool_and(status = 'final') AS all_final FROM x GROUP BY 1, 2
    ),
    m AS (
      SELECT contract, token_id, to_address AS holder, amount AS delta FROM x WHERE to_address <> $4
      UNION ALL
      SELECT contract, token_id, from_address, -amount FROM x WHERE from_address <> $4
    )
    INSERT INTO idx_holdings (chain_id, contract, token_id, owner, balance, status)
    SELECT $1, m.contract, m.token_id, m.holder, SUM(m.delta),
           CASE WHEN bool_and(s.all_final) THEN 'final' ELSE 'tentative' END
    FROM m JOIN s USING (contract, token_id)
    GROUP BY m.contract, m.token_id, m.holder
    HAVING SUM(m.delta) > 0`,

  insertTransfers: `
    INSERT INTO idx_transfers (chain_id, tx_hash, log_index, standard, contract, token_id,
                               from_address, to_address, amount, block_number, block_hash, status)
    SELECT $1, u.tx_hash, u.log_index, u.standard, u.contract, u.token_id, u.from_address,
           u.to_address, u.amount, u.block_number,  u.block_hash,
           CASE WHEN u.block_number <= $12 THEN 'final' ELSE 'tentative' END
    FROM unnest($2::text[], $3::int[], $4::text[], $5::text[], $6::numeric[], $7::text[],
                $8::text[], $9::numeric[], $10::bigint[], $11::text[])
         AS u(tx_hash, log_index, standard, contract, token_id, from_address, to_address,
              amount, block_number, block_hash)
    ON CONFLICT (chain_id, tx_hash, log_index) DO NOTHING
    RETURNING contract, token_id::text AS token_id`,

  finalizeTransfers: `
    UPDATE idx_transfers SET status = 'final'
    WHERE chain_id = $1 AND status = 'tentative' AND block_number <= $2
    RETURNING contract, token_id::text AS token_id`,

  upsertBlocks: `
    INSERT INTO idx_blocks (chain_id, number, hash, parent_hash)
    SELECT $1, n, h, p FROM unnest($2::bigint[], $3::text[], $4::text[]) AS u(n, h, p)
    ON CONFLICT (chain_id, number) DO UPDATE
      SET hash = EXCLUDED.hash, parent_hash = EXCLUDED.parent_hash`,

  pruneBlocks: `DELETE FROM idx_blocks WHERE chain_id = $1 AND number < $2`,

  enqueueJobs: `
    INSERT INTO idx_metadata_jobs (chain_id, contract, token_id, standard, state)
    SELECT DISTINCT $1::int, contract, token_id, standard, 'pending'
    FROM unnest($2::text[], $3::numeric[], $4::text[]) AS u(contract, token_id, standard)
    ON CONFLICT (chain_id, contract, token_id) DO NOTHING
    RETURNING 1`,

  upsertCursor: `
    INSERT INTO idx_cursors (chain_id, block_number, block_hash, finalized_through)
    VALUES ($1, $2, $3, $4)
    ON CONFLICT (chain_id) DO UPDATE
      SET block_number = EXCLUDED.block_number,
          block_hash = EXCLUDED.block_hash,
          finalized_through = GREATEST(idx_cursors.finalized_through, EXCLUDED.finalized_through),
          updated_at = now()`,

  selectCursor: `SELECT chain_id, block_number::text AS block_number, block_hash,
    finalized_through::text AS finalized_through FROM idx_cursors WHERE chain_id = $1`,
  selectCursorForUpdate: `SELECT chain_id, block_number::text AS block_number, block_hash,
    finalized_through::text AS finalized_through FROM idx_cursors WHERE chain_id = $1 FOR UPDATE`,

  claimJobs: `
    WITH c AS (
      SELECT chain_id, contract, token_id FROM idx_metadata_jobs
      WHERE (state = 'pending' AND next_attempt_at <= $1)
         OR (state = 'running' AND lease_expires_at <= $1)
      ORDER BY next_attempt_at, chain_id, contract, token_id
      LIMIT $2
      FOR UPDATE SKIP LOCKED
    )
    UPDATE idx_metadata_jobs j
    SET state = 'running', attempts = j.attempts + 1,
        lease_token = gen_random_uuid()::text, lease_expires_at = $1 + $3
    FROM c
    WHERE j.chain_id = c.chain_id AND j.contract = c.contract AND j.token_id = c.token_id
    RETURNING ${jobCols('j.')}`,

  completeJob: `
    UPDATE idx_metadata_jobs
    SET state = 'done', lease_token = NULL, lease_expires_at = NULL, last_error = NULL,
        result = $5::jsonb
    WHERE chain_id = $1 AND contract = $2 AND token_id = $3 AND lease_token = $4
      AND state = 'running'
    RETURNING 1`,

  failJob: `
    UPDATE idx_metadata_jobs
    SET state = CASE WHEN $5::bigint IS NULL THEN 'dead' ELSE 'pending' END,
        next_attempt_at = COALESCE($5::bigint, next_attempt_at),
        lease_token = NULL, lease_expires_at = NULL, last_error = $6
    WHERE chain_id = $1 AND contract = $2 AND token_id = $3 AND lease_token = $4
      AND state = 'running'
    RETURNING 1`,
};

/**
 * PostgreSQL `IndexerStore`. Every write that must be atomic runs inside one
 * transaction; batch inserts use `unnest` so a batch is a handful of
 * statements regardless of its size.
 */
export class PostgresStore implements IndexerStore {
  private readonly db: PgDatabase;
  private readonly onCommitStage: CommitStageHook | undefined;

  constructor(options: PostgresStoreOptions) {
    this.db = options.db;
    this.onCommitStage = options.onCommitStage;
  }

  async init(): Promise<void> {
    for (const statement of SCHEMA_STATEMENTS) await this.db.query(statement);
  }

  async getCursor(chainId: number): Promise<Cursor | null> {
    const { rows } = await this.db.query(SQL.selectCursor, [chainId]);
    return rows[0] ? toCursor(rows[0] as CursorRow) : null;
  }

  async getBlockHash(chainId: number, blockNumber: bigint): Promise<Hex | null> {
    const { rows } = await this.db.query(
      'SELECT hash FROM idx_blocks WHERE chain_id = $1 AND number = $2',
      [chainId, blockNumber.toString()],
    );
    const row = rows[0] as { hash: Hex } | undefined;
    return row?.hash ?? null;
  }

  commitBatch(batch: CommitBatch): Promise<CommitResult> {
    const { chainId } = batch;
    return this.db.transaction(async (tx) => {
      // Lock the cursor row so two indexers on one chain serialize here.
      const { rows: cursorRows } = await tx.query(SQL.selectCursorForUpdate, [chainId]);
      const previous = cursorRows[0] ? toCursor(cursorRows[0] as CursorRow) : null;
      const finalized =
        previous && previous.finalizedThrough > batch.finalizedThrough
          ? previous.finalizedThrough
          : batch.finalizedThrough;

      if (batch.blocks.length > 0) {
        await tx.query(SQL.upsertBlocks, [
          chainId,
          batch.blocks.map((b) => b.number.toString()),
          batch.blocks.map((b) => b.hash),
          batch.blocks.map((b) => b.parentHash),
        ]);
      }
      await tx.query(SQL.pruneBlocks, [chainId, finalized.toString()]);

      const ts = batch.transfers;
      const touched = new Map<string, { contract: string; tokenId: string }>();
      let insertedTransfers = 0;
      if (ts.length > 0) {
        const { rows } = await tx.query(SQL.insertTransfers, [
          chainId,
          ts.map((t) => t.txHash),
          ts.map((t) => t.logIndex),
          ts.map((t) => t.standard),
          ts.map((t) => t.contract),
          ts.map((t) => t.tokenId.toString()),
          ts.map((t) => t.from),
          ts.map((t) => t.to),
          ts.map((t) => t.amount.toString()),
          ts.map((t) => t.blockNumber.toString()),
          ts.map((t) => t.blockHash),
          finalized.toString(),
        ]);
        insertedTransfers = rows.length;
        addTokens(touched, rows);
      }
      const { rows: finalizedRows } = await tx.query(SQL.finalizeTransfers, [
        chainId,
        finalized.toString(),
      ]);
      addTokens(touched, finalizedRows);
      this.onCommitStage?.('transfers');

      await this.recomputeHoldings(tx, chainId, [...touched.values()]);
      this.onCommitStage?.('holdings');

      let newTokens = 0;
      if (ts.length > 0) {
        const { rows } = await tx.query(SQL.enqueueJobs, [
          chainId,
          ts.map((t) => t.contract),
          ts.map((t) => t.tokenId.toString()),
          ts.map((t) => t.standard),
        ]);
        newTokens = rows.length;
      }
      this.onCommitStage?.('jobs');

      await tx.query(SQL.upsertCursor, [
        chainId,
        batch.cursor.blockNumber.toString(),
        batch.cursor.blockHash,
        finalized.toString(),
      ]);
      this.onCommitStage?.('cursor');
      return { insertedTransfers, newTokens };
    });
  }

  rollbackTo(target: RollbackTarget): Promise<RollbackResult> {
    const { chainId, blockNumber } = target;
    return this.db.transaction(async (tx) => {
      const { rows: cursorRows } = await tx.query(SQL.selectCursorForUpdate, [chainId]);
      if (!cursorRows[0]) return { removedTransfers: 0, removedBlocks: 0, affectedTokens: 0 };
      const cursor = toCursor(cursorRows[0] as CursorRow);
      if (blockNumber < cursor.finalizedThrough) {
        throw new ReorgBeyondFinalityError(chainId, blockNumber + 1n, cursor.finalizedThrough);
      }
      const n = blockNumber.toString();

      const { rows: blockRows } = await tx.query(
        'DELETE FROM idx_blocks WHERE chain_id = $1 AND number > $2 RETURNING 1',
        [chainId, n],
      );
      const { rows: removed } = await tx.query(
        `DELETE FROM idx_transfers WHERE chain_id = $1 AND block_number > $2
         RETURNING contract, token_id::text AS token_id`,
        [chainId, n],
      );
      const touched = new Map<string, { contract: string; tokenId: string }>();
      addTokens(touched, removed);
      const tokens = [...touched.values()];
      await this.recomputeHoldings(tx, chainId, tokens);

      if (tokens.length > 0) {
        // Drop never-attempted jobs for tokens that only existed on the orphaned branch.
        await tx.query(
          `${TOKENS_CTE}
           DELETE FROM idx_metadata_jobs j USING t
           WHERE j.chain_id = $1 AND j.contract = t.contract AND j.token_id = t.token_id
             AND j.state = 'pending' AND j.attempts = 0
             AND NOT EXISTS (
               SELECT 1 FROM idx_transfers x
               WHERE x.chain_id = $1 AND x.contract = t.contract AND x.token_id = t.token_id
             )`,
          [chainId, tokens.map((t) => t.contract), tokens.map((t) => t.tokenId)],
        );
      }

      await tx.query(
        'UPDATE idx_cursors SET block_number = $2, block_hash = $3, updated_at = now() WHERE chain_id = $1',
        [chainId, n, target.blockHash],
      );
      return {
        removedTransfers: removed.length,
        removedBlocks: blockRows.length,
        affectedTokens: tokens.length,
      };
    });
  }

  async listTransfers(chainId: number, filter: TransferFilter = {}): Promise<StoredTransfer[]> {
    const { rows } = await this.db.query(
      `SELECT ${TRANSFER_COLS} FROM idx_transfers
       WHERE chain_id = $1 AND ($2::text IS NULL OR contract = $2)
         AND ($3::numeric IS NULL OR token_id = $3)
       ORDER BY block_number, log_index`,
      [
        chainId,
        filter.contract ? getAddress(filter.contract) : null,
        filter.tokenId?.toString() ?? null,
      ],
    );
    return (rows as TransferRow[]).map(toTransfer);
  }

  async listHoldings(chainId: number, filter: HoldingFilter = {}): Promise<Holding[]> {
    const { rows } = await this.db.query(
      `SELECT chain_id, contract, token_id::text AS token_id, owner, balance::text AS balance, status
       FROM idx_holdings
       WHERE chain_id = $1 AND ($2::text IS NULL OR contract = $2)
         AND ($3::numeric IS NULL OR token_id = $3) AND ($4::text IS NULL OR owner = $4)
       ORDER BY contract, token_id, owner`,
      [
        chainId,
        filter.contract ? getAddress(filter.contract) : null,
        filter.tokenId?.toString() ?? null,
        filter.owner ? getAddress(filter.owner) : null,
      ],
    );
    return (rows as HoldingRow[]).map((r) => ({
      chainId: r.chain_id,
      contract: r.contract as Address,
      tokenId: BigInt(r.token_id),
      owner: r.owner as Address,
      balance: BigInt(r.balance),
      status: r.status,
    }));
  }

  async claimMetadataJobs(request: ClaimRequest): Promise<MetadataJob[]> {
    const { rows } = await this.db.query(SQL.claimJobs, [
      request.now,
      request.limit,
      request.leaseMs,
    ]);
    return (rows as JobRow[]).map(toJob).sort((a, b) => a.nextAttemptAt - b.nextAttemptAt);
  }

  async completeMetadataJob(
    ref: TokenRef,
    leaseToken: string,
    result: MetadataResult,
  ): Promise<void> {
    const { rows } = await this.db.query(SQL.completeJob, [
      ...refParams(ref),
      leaseToken,
      JSON.stringify(result),
    ]);
    if (rows.length === 0) throw lost(ref);
  }

  async failMetadataJob(ref: TokenRef, leaseToken: string, update: FailureUpdate): Promise<void> {
    const { rows } = await this.db.query(SQL.failJob, [
      ...refParams(ref),
      leaseToken,
      update.retryAt,
      update.error,
    ]);
    if (rows.length === 0) throw lost(ref);
  }

  async getMetadataJob(ref: TokenRef): Promise<MetadataJob | null> {
    const { rows } = await this.db.query(
      `SELECT ${jobCols('')} FROM idx_metadata_jobs
       WHERE chain_id = $1 AND contract = $2 AND token_id = $3`,
      refParams(ref),
    );
    return rows[0] ? toJob(rows[0] as JobRow) : null;
  }

  async listMetadataJobs(state?: MetadataJobState): Promise<MetadataJob[]> {
    const { rows } = await this.db.query(
      `SELECT ${jobCols('')} FROM idx_metadata_jobs
       WHERE $1::text IS NULL OR state = $1 ORDER BY chain_id, contract, token_id`,
      [state ?? null],
    );
    return (rows as JobRow[]).map(toJob);
  }

  private async recomputeHoldings(
    tx: PgQueryable,
    chainId: number,
    tokens: readonly { contract: string; tokenId: string }[],
  ): Promise<void> {
    if (tokens.length === 0) return;
    const params = [chainId, tokens.map((t) => t.contract), tokens.map((t) => t.tokenId)];
    await tx.query(SQL.deleteHoldings, params);
    await tx.query(SQL.insertHoldings, [...params, ZERO_ADDRESS]);
  }
}

interface CursorRow {
  chain_id: number;
  block_number: string | number | bigint;
  block_hash: string | null;
  finalized_through: string | number | bigint;
}

function toCursor(row: CursorRow): Cursor {
  return {
    chainId: row.chain_id,
    blockNumber: BigInt(row.block_number),
    blockHash: row.block_hash as Hex | null,
    finalizedThrough: BigInt(row.finalized_through),
  };
}

function toTransfer(row: TransferRow): StoredTransfer {
  return {
    chainId: row.chain_id,
    standard: row.standard,
    contract: row.contract as Address,
    tokenId: BigInt(row.token_id),
    from: row.from_address as Address,
    to: row.to_address as Address,
    amount: BigInt(row.amount),
    blockNumber: BigInt(row.block_number),
    blockHash: row.block_hash as Hex,
    txHash: row.tx_hash as Hex,
    logIndex: row.log_index,
    status: row.status,
  };
}

function toJob(row: JobRow): MetadataJob {
  const result =
    typeof row.result === 'string' ? (JSON.parse(row.result) as MetadataResult) : row.result;
  return {
    chainId: row.chain_id,
    contract: row.contract as Address,
    tokenId: BigInt(row.token_id),
    standard: row.standard,
    state: row.state,
    attempts: row.attempts,
    nextAttemptAt: Number(row.next_attempt_at),
    leaseToken: row.lease_token,
    leaseExpiresAt: row.lease_expires_at === null ? null : Number(row.lease_expires_at),
    lastError: row.last_error,
    result,
  };
}

function refParams(ref: TokenRef): [number, string, string] {
  return [ref.chainId, getAddress(ref.contract), ref.tokenId.toString()];
}

function addTokens(
  into: Map<string, { contract: string; tokenId: string }>,
  rows: readonly unknown[],
): void {
  for (const row of rows as { contract: string; token_id: string }[]) {
    into.set(`${row.contract}:${row.token_id}`, { contract: row.contract, tokenId: row.token_id });
  }
}

function lost(ref: TokenRef): LeaseLostError {
  return new LeaseLostError(
    `metadata job ${ref.chainId}:${ref.contract}:${ref.tokenId} is no longer leased by this worker`,
  );
}
