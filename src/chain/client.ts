import type { Address, BlockHeader, RawLog } from '../types.js';

export interface LogQuery {
  readonly fromBlock: bigint;
  readonly toBlock: bigint;
  readonly addresses: readonly Address[];
}

/**
 * The three read calls the indexer makes. Keeping the surface this small
 * makes the simulated chain in tests honest: anything the indexer relies on
 * has to be modelled here.
 */
export interface ChainClient {
  readonly chainId: number;
  getBlockNumber(): Promise<bigint>;
  /** Returns null when the node does not (or no longer) know the block. */
  getBlock(blockNumber: bigint): Promise<BlockHeader | null>;
  /** Logs emitted by `addresses` in `[fromBlock, toBlock]`, inclusive. */
  getLogs(query: LogQuery): Promise<RawLog[]>;
}
