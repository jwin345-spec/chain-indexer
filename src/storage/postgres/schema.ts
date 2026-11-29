/**
 * Idempotent DDL. Block numbers fit in BIGINT. Token ids and amounts are
 * uint256, so they use NUMERIC(78, 0). Addresses and hashes are stored as
 * EIP-55 checksummed / lowercase hex text, exactly as the indexer emits them.
 * Job times are epoch milliseconds so the worker's injected clock is the
 * only clock involved.
 */
export const SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS idx_cursors (
     chain_id          INTEGER PRIMARY KEY,
     block_number      BIGINT NOT NULL,
     block_hash        TEXT,
     finalized_through BIGINT NOT NULL,
     updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE IF NOT EXISTS idx_blocks (
     chain_id    INTEGER NOT NULL,
     number      BIGINT NOT NULL,
     hash        TEXT NOT NULL,
     parent_hash TEXT NOT NULL,
     PRIMARY KEY (chain_id, number)
   )`,
  `CREATE TABLE IF NOT EXISTS idx_transfers (
     chain_id     INTEGER NOT NULL,
     tx_hash      TEXT NOT NULL,
     log_index    INTEGER NOT NULL,
     standard     TEXT NOT NULL CHECK (standard IN ('erc721', 'erc1155')),
     contract     TEXT NOT NULL,
     token_id     NUMERIC(78, 0) NOT NULL,
     from_address TEXT NOT NULL,
     to_address   TEXT NOT NULL,
     amount       NUMERIC(78, 0) NOT NULL,
     block_number BIGINT NOT NULL,
     block_hash   TEXT NOT NULL,
     status       TEXT NOT NULL CHECK (status IN ('tentative', 'final')),
     PRIMARY KEY (chain_id, tx_hash, log_index)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_transfers_block ON idx_transfers (chain_id, block_number)`,
  `CREATE INDEX IF NOT EXISTS idx_transfers_token ON idx_transfers (chain_id, contract, token_id)`,
  `CREATE INDEX IF NOT EXISTS idx_transfers_tentative ON idx_transfers (chain_id, block_number)
     WHERE status = 'tentative'`,
  `CREATE TABLE IF NOT EXISTS idx_holdings (
     chain_id INTEGER NOT NULL,
     contract TEXT NOT NULL,
     token_id NUMERIC(78, 0) NOT NULL,
     owner    TEXT NOT NULL,
     balance  NUMERIC(78, 0) NOT NULL CHECK (balance > 0),
     status   TEXT NOT NULL CHECK (status IN ('tentative', 'final')),
     PRIMARY KEY (chain_id, contract, token_id, owner)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_holdings_owner ON idx_holdings (chain_id, owner)`,
  `CREATE TABLE IF NOT EXISTS idx_metadata_jobs (
     chain_id         INTEGER NOT NULL,
     contract         TEXT NOT NULL,
     token_id         NUMERIC(78, 0) NOT NULL,
     standard         TEXT NOT NULL,
     state            TEXT NOT NULL CHECK (state IN ('pending', 'running', 'done', 'dead')),
     attempts         INTEGER NOT NULL DEFAULT 0,
     next_attempt_at  BIGINT NOT NULL DEFAULT 0,
     lease_token      TEXT,
     lease_expires_at BIGINT,
     last_error       TEXT,
     result           JSONB,
     PRIMARY KEY (chain_id, contract, token_id)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_metadata_jobs_due ON idx_metadata_jobs (state, next_attempt_at)`,
];
