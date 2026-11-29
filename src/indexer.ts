import { getAddress } from 'viem';
import type { ChainClient } from './chain/client.js';
import { decodeTransfer } from './decode.js';
import {
  ChainIndexerError,
  InconsistentChainDataError,
  ReorgBeyondFinalityError,
} from './errors.js';
import { sleep } from './internal/sleep.js';
import type { IndexerStore } from './storage/store.js';
import type { Address, BlockHeader, Cursor, Hex, TokenStandard, Transfer } from './types.js';

export interface WatchedContract {
  readonly address: Address;
  readonly standard: TokenStandard;
}

export interface IndexerOptions {
  readonly client: ChainClient;
  readonly store: IndexerStore;
  readonly contracts: readonly WatchedContract[];
  /** First block to index when the chain has no cursor yet. */
  readonly startBlock: bigint;
  /**
   * Reorg window. A block becomes final once `head - confirmations` reaches
   * it; until then its data is `tentative` and can be rolled back.
   */
  readonly confirmations: number;
  /** Maximum blocks per `getLogs` call and per commit. */
  readonly batchSize: number;
}

export type StepResult =
  | {
      readonly kind: 'advanced';
      readonly fromBlock: bigint;
      readonly toBlock: bigint;
      readonly insertedTransfers: number;
      readonly newTokens: number;
      readonly finalizedThrough: bigint;
    }
  | {
      readonly kind: 'reorg';
      /** Highest block on which the stored chain and the node still agree. */
      readonly commonAncestor: bigint;
      /** How many stored blocks were orphaned. */
      readonly depth: bigint;
      readonly removedTransfers: number;
    }
  | { readonly kind: 'idle'; readonly head: bigint; readonly finalizedThrough: bigint }
  | { readonly kind: 'retry'; readonly reason: string };

export interface RunOptions {
  readonly signal?: AbortSignal;
  /** Wait between polls once caught up with the head. */
  readonly pollIntervalMs?: number;
  /** Base delay after a failed step; doubles per consecutive failure, capped at 30s. */
  readonly retryDelayMs?: number;
  readonly onStep?: (result: StepResult) => void;
  readonly onError?: (error: unknown) => void;
}

/**
 * Indexes token transfers for one chain.
 *
 * Each `step()` reads at most one batch and commits it atomically together
 * with the cursor, so the indexer can be killed at any point and resumed by
 * constructing a new one over the same store. Before every advance it checks
 * that the new batch builds on the stored cursor block; if not, it walks back
 * to the common ancestor and rolls back everything above it.
 */
export class Indexer {
  readonly chainId: number;
  private readonly client: ChainClient;
  private readonly store: IndexerStore;
  private readonly standards: Map<string, TokenStandard>;
  private readonly addresses: Address[];
  private readonly startBlock: bigint;
  private readonly confirmations: bigint;
  private readonly batchSize: bigint;

  constructor(options: IndexerOptions) {
    if (!Number.isInteger(options.batchSize) || options.batchSize < 1) {
      throw new RangeError('batchSize must be a positive integer');
    }
    if (!Number.isInteger(options.confirmations) || options.confirmations < 0) {
      throw new RangeError('confirmations must be a non-negative integer');
    }
    if (options.startBlock < 0n) throw new RangeError('startBlock must be >= 0');
    this.client = options.client;
    this.store = options.store;
    this.chainId = options.client.chainId;
    this.startBlock = options.startBlock;
    this.confirmations = BigInt(options.confirmations);
    this.batchSize = BigInt(options.batchSize);
    this.standards = new Map(
      options.contracts.map((c) => [c.address.toLowerCase(), c.standard] as const),
    );
    this.addresses = options.contracts.map((c) => getAddress(c.address));
  }

  /** Performs one unit of work: a batch, a reorg rollback, or a finality update. */
  async step(): Promise<StepResult> {
    try {
      return await this.stepUnchecked();
    } catch (error) {
      if (error instanceof InconsistentChainDataError) {
        return { kind: 'retry', reason: error.message };
      }
      throw error;
    }
  }

  /** Steps until the indexer is caught up with the current head. For tests and backfills. */
  async syncToHead(maxSteps = 10_000): Promise<StepResult[]> {
    const results: StepResult[] = [];
    for (let i = 0; i < maxSteps; i++) {
      const result = await this.step();
      results.push(result);
      if (result.kind === 'idle') return results;
    }
    throw new ChainIndexerError(`not caught up after ${maxSteps} steps`);
  }

  /**
   * Steps forever until `signal` aborts. Transient failures are retried with
   * backoff. `ReorgBeyondFinalityError` is rethrown: it needs a human.
   */
  async run(options: RunOptions = {}): Promise<void> {
    const { signal, pollIntervalMs = 2_000, retryDelayMs = 1_000 } = options;
    let failures = 0;
    while (!signal?.aborted) {
      try {
        const result = await this.step();
        failures = 0;
        options.onStep?.(result);
        if (result.kind === 'idle') await sleep(pollIntervalMs, signal);
        else if (result.kind === 'retry') await sleep(retryDelayMs, signal);
      } catch (error) {
        if (error instanceof ReorgBeyondFinalityError) throw error;
        failures++;
        options.onError?.(error);
        await sleep(Math.min(30_000, retryDelayMs * 2 ** (failures - 1)), signal);
      }
    }
  }

  private async stepUnchecked(): Promise<StepResult> {
    const head = await this.client.getBlockNumber();
    const stored = await this.store.getCursor(this.chainId);
    const cursor: Cursor = stored ?? {
      chainId: this.chainId,
      blockNumber: this.startBlock - 1n,
      blockHash: null,
      finalizedThrough: this.startBlock - 1n,
    };
    const safeHead = head - this.confirmations;
    const fromBlock = cursor.blockNumber + 1n;

    if (fromBlock > head) {
      return this.stepIdle(cursor, head, safeHead, stored !== null);
    }

    const toBlock = min(head, fromBlock + this.batchSize - 1n);
    const headers = await this.fetchHeaders(fromBlock, toBlock, safeHead);
    const first = need(headers, fromBlock);

    if (cursor.blockHash !== null && first.parentHash !== cursor.blockHash) {
      return this.rollBackToCommonAncestor(cursor);
    }
    checkLinkage(headers, fromBlock, toBlock);

    const logs = await this.client.getLogs({ fromBlock, toBlock, addresses: this.addresses });
    const transfers: Transfer[] = [];
    for (const log of logs) {
      if (log.blockNumber < fromBlock || log.blockNumber > toBlock) {
        throw new InconsistentChainDataError(
          `log in block ${log.blockNumber} outside requested range ${fromBlock}-${toBlock}`,
        );
      }
      const header = headers.get(log.blockNumber);
      if (header && header.hash !== log.blockHash) {
        throw new InconsistentChainDataError(
          `log block hash ${log.blockHash} does not match header ${header.hash} at ${log.blockNumber}`,
        );
      }
      const standard = this.standards.get(log.address.toLowerCase());
      if (!standard) continue;
      const transfer = decodeTransfer(log, this.chainId, standard);
      if (transfer) transfers.push(transfer);
    }

    const finalizedThrough = max(cursor.finalizedThrough, min(toBlock, safeHead));
    const last = need(headers, toBlock);
    const result = await this.store.commitBatch({
      chainId: this.chainId,
      blocks: [...headers.values()],
      transfers,
      cursor: { blockNumber: toBlock, blockHash: last.hash },
      finalizedThrough,
    });
    return { kind: 'advanced', fromBlock, toBlock, ...result, finalizedThrough };
  }

  /** Caught up: verify the tip is still canonical and let finality catch up. */
  private async stepIdle(
    cursor: Cursor,
    head: bigint,
    safeHead: bigint,
    hasCursor: boolean,
  ): Promise<StepResult> {
    if (cursor.blockHash !== null) {
      const tip = await this.client.getBlock(cursor.blockNumber);
      if (tip?.hash !== cursor.blockHash) return this.rollBackToCommonAncestor(cursor);
    }
    const finalizedThrough = max(cursor.finalizedThrough, min(cursor.blockNumber, safeHead));
    if (hasCursor && cursor.blockHash !== null && finalizedThrough > cursor.finalizedThrough) {
      await this.store.commitBatch({
        chainId: this.chainId,
        blocks: [],
        transfers: [],
        cursor: { blockNumber: cursor.blockNumber, blockHash: cursor.blockHash },
        finalizedThrough,
      });
    }
    return { kind: 'idle', head, finalizedThrough };
  }

  /**
   * Walks back from the cursor comparing stored hashes with the node's until
   * they agree, then rolls back everything above that block. The next step
   * re-indexes the new branch from there.
   */
  private async rollBackToCommonAncestor(cursor: Cursor): Promise<StepResult> {
    let n = cursor.blockNumber;
    let ancestorHash: Hex | null = null;
    for (;;) {
      if (n < this.startBlock) {
        n = this.startBlock - 1n;
        break;
      }
      const [storedHash, onChain] = await Promise.all([
        this.store.getBlockHash(this.chainId, n),
        this.client.getBlock(n),
      ]);
      if (storedHash !== null && onChain?.hash === storedHash) {
        ancestorHash = storedHash;
        break;
      }
      if (n <= cursor.finalizedThrough) {
        throw new ReorgBeyondFinalityError(this.chainId, n, cursor.finalizedThrough);
      }
      if (storedHash === null) {
        throw new ChainIndexerError(
          `chain ${this.chainId}: no stored hash for tentative block ${n}; store is inconsistent`,
        );
      }
      n--;
    }
    const result = await this.store.rollbackTo({
      chainId: this.chainId,
      blockNumber: n,
      blockHash: ancestorHash,
    });
    return {
      kind: 'reorg',
      commonAncestor: n,
      depth: cursor.blockNumber - n,
      removedTransfers: result.removedTransfers,
    };
  }

  /**
   * Fetches the headers the batch needs: both ends (to link with the cursor
   * and to record the new cursor hash) and every block still inside the
   * reorg window plus the block at its edge (so a later reorg can be traced
   * back to a stored common ancestor). Blocks
   * that are already final when first seen are not fetched one by one.
   */
  private async fetchHeaders(
    fromBlock: bigint,
    toBlock: bigint,
    safeHead: bigint,
  ): Promise<Map<bigint, BlockHeader>> {
    const wanted = new Set<bigint>([fromBlock, toBlock]);
    for (let n = max(fromBlock, safeHead); n <= toBlock; n++) wanted.add(n);
    const numbers = [...wanted].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const fetched = await Promise.all(numbers.map((n) => this.client.getBlock(n)));
    const headers = new Map<bigint, BlockHeader>();
    numbers.forEach((n, i) => {
      const header = fetched[i];
      if (!header) {
        throw new InconsistentChainDataError(`node does not have block ${n} yet`);
      }
      if (header.number !== n) {
        throw new InconsistentChainDataError(`asked for block ${n}, got ${header.number}`);
      }
      headers.set(n, header);
    });
    return headers;
  }
}

function checkLinkage(headers: Map<bigint, BlockHeader>, fromBlock: bigint, toBlock: bigint): void {
  for (let n = fromBlock + 1n; n <= toBlock; n++) {
    const header = headers.get(n);
    const parent = headers.get(n - 1n);
    if (header && parent && header.parentHash !== parent.hash) {
      throw new InconsistentChainDataError(
        `block ${n} does not build on block ${n - 1n}; the chain moved during the batch`,
      );
    }
  }
}

function need(headers: Map<bigint, BlockHeader>, n: bigint): BlockHeader {
  const header = headers.get(n);
  if (!header) throw new InconsistentChainDataError(`missing header ${n}`);
  return header;
}

const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);
const max = (a: bigint, b: bigint): bigint => (a > b ? a : b);
