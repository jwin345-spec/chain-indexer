import { BlockNotFoundError, type PublicClient } from 'viem';
import type { BlockHeader, Hex, RawLog } from '../types.js';
import type { ChainClient, LogQuery } from './client.js';

export interface ViemChainClientOptions {
  /** The chain id to index under. Passed in so construction needs no RPC call. */
  readonly chainId: number;
}

/** `ChainClient` backed by a viem `PublicClient` (any transport). */
export class ViemChainClient implements ChainClient {
  readonly chainId: number;

  constructor(
    private readonly client: PublicClient,
    options: ViemChainClientOptions,
  ) {
    this.chainId = options.chainId;
  }

  getBlockNumber(): Promise<bigint> {
    return this.client.getBlockNumber({ cacheTime: 0 });
  }

  async getBlock(blockNumber: bigint): Promise<BlockHeader | null> {
    try {
      const block = await this.client.getBlock({ blockNumber });
      // viem types a mined block's hash as non-null; some nodes still return
      // null for a block they are about to drop, so check at runtime.
      const hash = block.hash as Hex | null;
      if (hash === null) return null;
      return { number: block.number, hash, parentHash: block.parentHash };
    } catch (error) {
      if (error instanceof BlockNotFoundError) return null;
      throw error;
    }
  }

  async getLogs(query: LogQuery): Promise<RawLog[]> {
    if (query.addresses.length === 0) return [];
    const logs = await this.client.getLogs({
      address: [...query.addresses],
      fromBlock: query.fromBlock,
      toBlock: query.toBlock,
    });
    const out: RawLog[] = [];
    for (const log of logs) {
      // Pending logs have no block yet, and `removed` logs were reorged out
      // (only ever seen on subscriptions, but cheap to guard).
      const blockHash = log.blockHash as Hex | null;
      const blockNumber = log.blockNumber as bigint | null;
      if (log.removed || blockHash === null || blockNumber === null) continue;
      out.push({
        address: log.address,
        topics: log.topics,
        data: log.data,
        blockNumber,
        blockHash,
        transactionHash: log.transactionHash,
        logIndex: log.logIndex,
      });
    }
    return out;
  }
}
