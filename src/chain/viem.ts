import { BlockNotFoundError, type PublicClient } from 'viem';
import type { BlockHeader, RawLog } from '../types.js';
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
      if (block.hash === null) return null;
      return { number: block.number, hash: block.hash, parentHash: block.parentHash };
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
      if (log.removed || log.blockHash === null || log.blockNumber === null) continue;
      out.push({
        address: log.address,
        topics: log.topics,
        data: log.data,
        blockNumber: log.blockNumber,
        blockHash: log.blockHash,
        transactionHash: log.transactionHash,
        logIndex: log.logIndex,
      });
    }
    return out;
  }
}
