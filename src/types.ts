import type { Address, Hex } from 'viem';

export type { Address, Hex };

/** The parts of a block header the indexer needs to detect reorgs. */
export interface BlockHeader {
  readonly number: bigint;
  readonly hash: Hex;
  readonly parentHash: Hex;
}

/** An undecoded log as returned by `eth_getLogs`. */
export interface RawLog {
  readonly address: Address;
  readonly topics: readonly Hex[];
  readonly data: Hex;
  readonly blockNumber: bigint;
  readonly blockHash: Hex;
  readonly transactionHash: Hex;
  readonly logIndex: number;
}

export type TokenStandard = 'erc721' | 'erc1155';

/**
 * `tentative` rows sit inside the reorg window and may still be rolled back.
 * `final` rows are at least `confirmations` blocks deep and are never touched
 * by a rollback.
 */
export type Finality = 'tentative' | 'final';

/**
 * One decoded token movement. ERC-721 transfers have `amount = 1n`. An
 * ERC-1155 `TransferSingle` carries its own amount.
 */
export interface Transfer {
  readonly chainId: number;
  readonly standard: TokenStandard;
  readonly contract: Address;
  readonly tokenId: bigint;
  readonly from: Address;
  readonly to: Address;
  readonly amount: bigint;
  readonly blockNumber: bigint;
  readonly blockHash: Hex;
  readonly txHash: Hex;
  readonly logIndex: number;
}

export interface StoredTransfer extends Transfer {
  readonly status: Finality;
}

/** A row of the derived ownership table: who holds how much of a token. */
export interface Holding {
  readonly chainId: number;
  readonly contract: Address;
  readonly tokenId: bigint;
  readonly owner: Address;
  readonly balance: bigint;
  /** `final` once every transfer that produced this token's state is final. */
  readonly status: Finality;
}

/** Where indexing of one chain has reached. */
export interface Cursor {
  readonly chainId: number;
  /** Last block whose logs are fully stored. */
  readonly blockNumber: bigint;
  /** Hash of that block, or null when the cursor sits before the start block. */
  readonly blockHash: Hex | null;
  /** Highest block considered final. Rollbacks never go below it. */
  readonly finalizedThrough: bigint;
}

export interface TokenRef {
  readonly chainId: number;
  readonly contract: Address;
  readonly tokenId: bigint;
}

export const ZERO_ADDRESS: Address = '0x0000000000000000000000000000000000000000';
