import type {
  Address,
  BlockHeader,
  Cursor,
  Hex,
  Holding,
  StoredTransfer,
  TokenRef,
  TokenStandard,
  Transfer,
} from '../types.js';

/** Everything one indexer step writes. A store applies it atomically. */
export interface CommitBatch {
  readonly chainId: number;
  /** Headers to remember so later steps can detect that they were reorged out. */
  readonly blocks: readonly BlockHeader[];
  readonly transfers: readonly Transfer[];
  readonly cursor: { readonly blockNumber: bigint; readonly blockHash: Hex };
  /** Blocks at or below this number become final. Never decreases. */
  readonly finalizedThrough: bigint;
}

export interface CommitResult {
  /** Transfers newly stored (replays of known (chainId, txHash, logIndex) are skipped). */
  readonly insertedTransfers: number;
  /** Tokens seen for the first time, each of which got a metadata job. */
  readonly newTokens: number;
}

export interface RollbackTarget {
  readonly chainId: number;
  readonly blockNumber: bigint;
  /** Null when rolling back to before the start block. */
  readonly blockHash: Hex | null;
}

export interface RollbackResult {
  readonly removedTransfers: number;
  readonly removedBlocks: number;
  /** Tokens whose ownership was recomputed. */
  readonly affectedTokens: number;
}

export interface TransferFilter {
  readonly contract?: Address;
  readonly tokenId?: bigint;
}

export interface HoldingFilter {
  readonly contract?: Address;
  readonly tokenId?: bigint;
  readonly owner?: Address;
}

export type MetadataJobState = 'pending' | 'running' | 'done' | 'dead';

export interface StoredMedia {
  /** Hex sha256 of the bytes, which is also their key in the media store. */
  readonly sha256: string;
  readonly contentType: string;
  readonly size: number;
  readonly sourceUri: string;
}

export interface MetadataResult {
  readonly tokenUri: string;
  readonly metadata: Record<string, unknown>;
  readonly media: StoredMedia | null;
}

export interface MetadataJob extends TokenRef {
  readonly standard: TokenStandard;
  readonly state: MetadataJobState;
  /** Attempts started, including the one in progress. */
  readonly attempts: number;
  /** Epoch ms after which a pending job may be claimed. */
  readonly nextAttemptAt: number;
  readonly leaseToken: string | null;
  readonly leaseExpiresAt: number | null;
  readonly lastError: string | null;
  readonly result: MetadataResult | null;
}

export interface ClaimRequest {
  readonly limit: number;
  /** Epoch ms. Passed in so tests control time. */
  readonly now: number;
  readonly leaseMs: number;
}

export interface FailureUpdate {
  readonly error: string;
  /** When to try again, or null to dead-letter the job. */
  readonly retryAt: number | null;
  readonly now: number;
}

/**
 * Storage for indexed data and the metadata job queue.
 *
 * `commitBatch` and `rollbackTo` must each be atomic: after a crash at any
 * point, the store holds either the whole batch (cursor included) or none of
 * it. That is what makes the indexer resumable from its cursor.
 */
export interface IndexerStore {
  /** Creates tables if needed. Safe to call repeatedly. */
  init(): Promise<void>;

  getCursor(chainId: number): Promise<Cursor | null>;
  getBlockHash(chainId: number, blockNumber: bigint): Promise<Hex | null>;
  commitBatch(batch: CommitBatch): Promise<CommitResult>;
  /**
   * Deletes every block and transfer above `target.blockNumber`, recomputes
   * ownership of the tokens they touched, and moves the cursor back. Throws
   * `ReorgBeyondFinalityError` if that would remove final data.
   */
  rollbackTo(target: RollbackTarget): Promise<RollbackResult>;

  /** Transfers ordered by (blockNumber, logIndex). */
  listTransfers(chainId: number, filter?: TransferFilter): Promise<StoredTransfer[]>;
  /** Current holdings with a positive balance. */
  listHoldings(chainId: number, filter?: HoldingFilter): Promise<Holding[]>;

  /**
   * Leases up to `limit` jobs that are pending and due, or running with an
   * expired lease (a worker that crashed). Each gets a fresh lease token and
   * one more attempt.
   */
  claimMetadataJobs(request: ClaimRequest): Promise<MetadataJob[]>;
  /** Throws `LeaseLostError` if `leaseToken` no longer holds the job. */
  completeMetadataJob(
    ref: TokenRef,
    leaseToken: string,
    result: MetadataResult,
    now: number,
  ): Promise<void>;
  /** Throws `LeaseLostError` if `leaseToken` no longer holds the job. */
  failMetadataJob(ref: TokenRef, leaseToken: string, update: FailureUpdate): Promise<void>;
  getMetadataJob(ref: TokenRef): Promise<MetadataJob | null>;
  listMetadataJobs(state?: MetadataJobState): Promise<MetadataJob[]>;
}

/**
 * Test hook: lets a test fail a commit between its internal stages to prove
 * the store rolls the partial write back.
 */
export type CommitStage = 'transfers' | 'holdings' | 'jobs' | 'cursor';
export type CommitStageHook = (stage: CommitStage) => void;
