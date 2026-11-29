import { randomUUID } from 'node:crypto';
import { getAddress } from 'viem';
import { LeaseLostError, ReorgBeyondFinalityError } from '../errors.js';
import type { Cursor, Hex, Holding, StoredTransfer, TokenRef } from '../types.js';
import { compareTransfers, deriveHoldings } from './derive.js';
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
} from './store.js';

interface State {
  cursors: Map<number, Cursor>;
  /** key `${chainId}:${number}` */
  blocks: Map<string, Hex>;
  /** key `${chainId}:${txHash}:${logIndex}` */
  transfers: Map<string, StoredTransfer>;
  /** key from tokenKey() */
  holdings: Map<string, Holding[]>;
  jobs: Map<string, MetadataJob>;
}

export interface MemoryStoreOptions {
  /** Test hook, see `CommitStageHook`. */
  readonly onCommitStage?: CommitStageHook;
}

const tokenKey = (ref: TokenRef): string => `${ref.chainId}:${ref.contract}:${ref.tokenId}`;
const blockKey = (chainId: number, n: bigint): string => `${chainId}:${n}`;

/**
 * In-process store for tests, demos and short-lived tools.
 *
 * Writes run against a copy of the state that replaces the original only if
 * the whole operation succeeds, which gives the same all-or-nothing
 * behaviour as a database transaction. Copying is O(state), which is fine at
 * the sizes this store is meant for.
 */
export class MemoryStore implements IndexerStore {
  private state: State = {
    cursors: new Map(),
    blocks: new Map(),
    transfers: new Map(),
    holdings: new Map(),
    jobs: new Map(),
  };

  constructor(private readonly options: MemoryStoreOptions = {}) {}

  init(): Promise<void> {
    return Promise.resolve();
  }

  getCursor(chainId: number): Promise<Cursor | null> {
    return Promise.resolve(this.state.cursors.get(chainId) ?? null);
  }

  getBlockHash(chainId: number, blockNumber: bigint): Promise<Hex | null> {
    return Promise.resolve(this.state.blocks.get(blockKey(chainId, blockNumber)) ?? null);
  }

  commitBatch(batch: CommitBatch): Promise<CommitResult> {
    return this.write((s) => {
      const { chainId } = batch;
      const previous = s.cursors.get(chainId);
      const finalizedThrough =
        previous && previous.finalizedThrough > batch.finalizedThrough
          ? previous.finalizedThrough
          : batch.finalizedThrough;

      for (const header of batch.blocks)
        s.blocks.set(blockKey(chainId, header.number), header.hash);
      for (const key of [...s.blocks.keys()]) {
        const [c, n] = key.split(':');
        if (Number(c) === chainId && BigInt(n ?? '0') < finalizedThrough) s.blocks.delete(key);
      }

      const touched = new Map<string, TokenRef>();
      let insertedTransfers = 0;
      for (const t of batch.transfers) {
        const key = `${chainId}:${t.txHash}:${t.logIndex}`;
        if (s.transfers.has(key)) continue;
        s.transfers.set(key, {
          ...t,
          status: t.blockNumber <= finalizedThrough ? 'final' : 'tentative',
        });
        touched.set(tokenKey(t), t);
        insertedTransfers++;
      }
      for (const [key, t] of s.transfers) {
        if (
          t.chainId === chainId &&
          t.status === 'tentative' &&
          t.blockNumber <= finalizedThrough
        ) {
          s.transfers.set(key, { ...t, status: 'final' });
          touched.set(tokenKey(t), t);
        }
      }
      this.options.onCommitStage?.('transfers');

      recomputeHoldings(s, touched.values());
      this.options.onCommitStage?.('holdings');

      let newTokens = 0;
      for (const t of batch.transfers) {
        const key = tokenKey(t);
        if (s.jobs.has(key)) continue;
        s.jobs.set(key, {
          chainId,
          contract: t.contract,
          tokenId: t.tokenId,
          standard: t.standard,
          state: 'pending',
          attempts: 0,
          nextAttemptAt: 0,
          leaseToken: null,
          leaseExpiresAt: null,
          lastError: null,
          result: null,
        });
        newTokens++;
      }
      this.options.onCommitStage?.('jobs');

      s.cursors.set(chainId, {
        chainId,
        blockNumber: batch.cursor.blockNumber,
        blockHash: batch.cursor.blockHash,
        finalizedThrough,
      });
      this.options.onCommitStage?.('cursor');
      return { insertedTransfers, newTokens };
    });
  }

  rollbackTo(target: RollbackTarget): Promise<RollbackResult> {
    return this.write((s) => {
      const { chainId, blockNumber } = target;
      const cursor = s.cursors.get(chainId);
      if (!cursor) return { removedTransfers: 0, removedBlocks: 0, affectedTokens: 0 };
      if (blockNumber < cursor.finalizedThrough) {
        throw new ReorgBeyondFinalityError(chainId, blockNumber + 1n, cursor.finalizedThrough);
      }

      let removedBlocks = 0;
      for (const key of [...s.blocks.keys()]) {
        const [c, n] = key.split(':');
        if (Number(c) === chainId && BigInt(n ?? '0') > blockNumber) {
          s.blocks.delete(key);
          removedBlocks++;
        }
      }

      const touched = new Map<string, TokenRef>();
      let removedTransfers = 0;
      for (const [key, t] of [...s.transfers]) {
        if (t.chainId === chainId && t.blockNumber > blockNumber) {
          s.transfers.delete(key);
          touched.set(tokenKey(t), t);
          removedTransfers++;
        }
      }
      recomputeHoldings(s, touched.values());

      // A token that only existed on the orphaned branch no longer needs
      // metadata, unless a worker already started on it.
      const stillSeen = new Set([...s.transfers.values()].map(tokenKey));
      for (const key of touched.keys()) {
        const job = s.jobs.get(key);
        if (job?.state === 'pending' && job.attempts === 0 && !stillSeen.has(key)) {
          s.jobs.delete(key);
        }
      }

      s.cursors.set(chainId, { ...cursor, blockNumber, blockHash: target.blockHash });
      return { removedTransfers, removedBlocks, affectedTokens: touched.size };
    });
  }

  listTransfers(chainId: number, filter: TransferFilter = {}): Promise<StoredTransfer[]> {
    const contract = filter.contract && getAddress(filter.contract);
    const rows = [...this.state.transfers.values()].filter(
      (t) =>
        t.chainId === chainId &&
        (contract === undefined || t.contract === contract) &&
        (filter.tokenId === undefined || t.tokenId === filter.tokenId),
    );
    return Promise.resolve(rows.sort(compareTransfers));
  }

  listHoldings(chainId: number, filter: HoldingFilter = {}): Promise<Holding[]> {
    const contract = filter.contract && getAddress(filter.contract);
    const owner = filter.owner && getAddress(filter.owner);
    const rows = [...this.state.holdings.values()]
      .flat()
      .filter(
        (h) =>
          h.chainId === chainId &&
          (contract === undefined || h.contract === contract) &&
          (filter.tokenId === undefined || h.tokenId === filter.tokenId) &&
          (owner === undefined || h.owner === owner),
      );
    return Promise.resolve(rows.sort(compareHoldings));
  }

  claimMetadataJobs(request: ClaimRequest): Promise<MetadataJob[]> {
    return this.write((s) => {
      const due = [...s.jobs.values()]
        .filter(
          (j) =>
            (j.state === 'pending' && j.nextAttemptAt <= request.now) ||
            (j.state === 'running' && (j.leaseExpiresAt ?? 0) <= request.now),
        )
        .sort((a, b) => a.nextAttemptAt - b.nextAttemptAt || tokenKey(a).localeCompare(tokenKey(b)))
        .slice(0, request.limit);
      return due.map((j) => {
        const claimed: MetadataJob = {
          ...j,
          state: 'running',
          attempts: j.attempts + 1,
          leaseToken: randomUUID(),
          leaseExpiresAt: request.now + request.leaseMs,
        };
        s.jobs.set(tokenKey(j), claimed);
        return claimed;
      });
    });
  }

  completeMetadataJob(ref: TokenRef, leaseToken: string, result: MetadataResult): Promise<void> {
    return this.write((s) => {
      const job = leased(s, ref, leaseToken);
      s.jobs.set(tokenKey(job), {
        ...job,
        state: 'done',
        leaseToken: null,
        leaseExpiresAt: null,
        lastError: null,
        result,
      });
    });
  }

  failMetadataJob(ref: TokenRef, leaseToken: string, update: FailureUpdate): Promise<void> {
    return this.write((s) => {
      const job = leased(s, ref, leaseToken);
      s.jobs.set(tokenKey(job), {
        ...job,
        state: update.retryAt === null ? 'dead' : 'pending',
        nextAttemptAt: update.retryAt ?? job.nextAttemptAt,
        leaseToken: null,
        leaseExpiresAt: null,
        lastError: update.error,
      });
    });
  }

  getMetadataJob(ref: TokenRef): Promise<MetadataJob | null> {
    return Promise.resolve(this.state.jobs.get(tokenKey(normalizeRef(ref))) ?? null);
  }

  listMetadataJobs(state?: MetadataJobState): Promise<MetadataJob[]> {
    const rows = [...this.state.jobs.values()].filter(
      (j) => state === undefined || j.state === state,
    );
    return Promise.resolve(rows.sort((a, b) => tokenKey(a).localeCompare(tokenKey(b))));
  }

  private write<T>(fn: (draft: State) => T): Promise<T> {
    try {
      const draft = structuredClone(this.state);
      const result = fn(draft);
      this.state = draft;
      return Promise.resolve(result);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }
}

function recomputeHoldings(s: State, tokens: Iterable<TokenRef>): void {
  const wanted = new Set<string>();
  for (const ref of tokens) wanted.add(tokenKey(ref));
  if (wanted.size === 0) return;
  const byToken = new Map<string, StoredTransfer[]>();
  for (const t of s.transfers.values()) {
    const key = tokenKey(t);
    if (!wanted.has(key)) continue;
    const list = byToken.get(key) ?? [];
    list.push(t);
    byToken.set(key, list);
  }
  for (const key of wanted) {
    const holdings = deriveHoldings((byToken.get(key) ?? []).sort(compareTransfers));
    if (holdings.length > 0) s.holdings.set(key, holdings);
    else s.holdings.delete(key);
  }
}

function leased(s: State, ref: TokenRef, leaseToken: string): MetadataJob {
  const job = s.jobs.get(tokenKey(normalizeRef(ref)));
  if (job?.state !== 'running' || job.leaseToken !== leaseToken) {
    throw new LeaseLostError(`metadata job ${tokenKey(ref)} is no longer leased by this worker`);
  }
  return job;
}

function normalizeRef(ref: TokenRef): TokenRef {
  return { chainId: ref.chainId, contract: getAddress(ref.contract), tokenId: ref.tokenId };
}

export function compareHoldings(a: Holding, b: Holding): number {
  if (a.contract !== b.contract) return a.contract.localeCompare(b.contract);
  if (a.tokenId !== b.tokenId) return a.tokenId < b.tokenId ? -1 : 1;
  return a.owner.localeCompare(b.owner);
}
