import {
  encodeAbiParameters,
  encodeEventTopics,
  getAddress,
  keccak256,
  parseAbi,
  parseAbiParameters,
} from 'viem';
import { ERC1155_ABI, ERC721_ABI } from '../decode.js';
import type { Address, BlockHeader, Hex, RawLog } from '../types.js';
import type { ChainClient, LogQuery } from './client.js';

const ERC20_ABI = parseAbi([
  'event Transfer(address indexed from, address indexed to, uint256 value)',
]);

/** A token movement to include in a simulated block. */
export type SimTransfer =
  | {
      readonly standard: 'erc721';
      readonly contract: Address;
      readonly from: Address;
      readonly to: Address;
      readonly tokenId: bigint;
    }
  | {
      readonly standard: 'erc1155';
      readonly contract: Address;
      readonly from: Address;
      readonly to: Address;
      readonly tokenId: bigint;
      readonly amount: bigint;
      readonly operator?: Address;
    }
  | {
      /** An ERC-20 transfer: same topic0 as ERC-721, which the decoder must skip. */
      readonly standard: 'erc20';
      readonly contract: Address;
      readonly from: Address;
      readonly to: Address;
      readonly amount: bigint;
    };

interface SimBlock {
  readonly header: BlockHeader;
  readonly logs: readonly RawLog[];
}

export interface SimulatedChainOptions {
  readonly chainId?: number;
}

/**
 * A deterministic in-memory chain for tests and demos.
 *
 * Block hashes are derived from (parent hash, number, fork id), so a block
 * that is re-mined after `reorg()` gets a different hash than the one it
 * replaced, exactly as on a real chain. Each transfer becomes its own
 * transaction with a sequential log index.
 */
export class SimulatedChain implements ChainClient {
  readonly chainId: number;
  /** Call counters, so tests can assert how much RPC work a step did. */
  readonly calls = { getBlockNumber: 0, getBlock: 0, getLogs: 0 };
  /** Runs before `getLogs` answers. Tests use it to reorg mid-batch. */
  beforeGetLogs: ((query: LogQuery) => void | Promise<void>) | undefined;

  private blocks: SimBlock[] = [];
  private forkId = 0n;

  constructor(options: SimulatedChainOptions = {}) {
    this.chainId = options.chainId ?? 31337;
    this.blocks.push(this.build(0n, `0x${'00'.repeat(32)}`, []));
  }

  get head(): bigint {
    return BigInt(this.blocks.length - 1);
  }

  /** Mines one block containing `transfers`, in order. */
  mine(transfers: readonly SimTransfer[] = []): BlockHeader {
    const parent = this.tip();
    const block = this.build(parent.header.number + 1n, parent.header.hash, transfers);
    this.blocks.push(block);
    return block.header;
  }

  mineEmpty(count: number): void {
    for (let i = 0; i < count; i++) this.mine();
  }

  /**
   * Drops the last `depth` blocks and mines `replacement` in their place
   * (one inner array per block). The new branch may be shorter or longer
   * than the one it replaces. Every replacement block gets a new hash.
   */
  reorg(depth: number, replacement: readonly (readonly SimTransfer[])[] = []): void {
    if (depth < 1 || depth >= this.blocks.length) {
      throw new RangeError(`reorg depth must be between 1 and ${this.blocks.length - 1}`);
    }
    this.blocks = this.blocks.slice(0, this.blocks.length - depth);
    this.forkId += 1n;
    for (const transfers of replacement) this.mine(transfers);
  }

  header(blockNumber: bigint): BlockHeader {
    const block = this.blocks[Number(blockNumber)];
    if (!block) throw new RangeError(`no block ${blockNumber}`);
    return block.header;
  }

  getBlockNumber(): Promise<bigint> {
    this.calls.getBlockNumber++;
    return Promise.resolve(this.head);
  }

  getBlock(blockNumber: bigint): Promise<BlockHeader | null> {
    this.calls.getBlock++;
    return Promise.resolve(this.blocks[Number(blockNumber)]?.header ?? null);
  }

  async getLogs(query: LogQuery): Promise<RawLog[]> {
    this.calls.getLogs++;
    if (this.beforeGetLogs) await this.beforeGetLogs(query);
    const wanted = new Set(query.addresses.map((a) => a.toLowerCase()));
    const out: RawLog[] = [];
    const last = query.toBlock < this.head ? query.toBlock : this.head;
    for (let n = query.fromBlock; n <= last; n++) {
      const block = this.blocks[Number(n)];
      if (!block) continue;
      for (const log of block.logs) {
        if (wanted.has(log.address.toLowerCase())) out.push(log);
      }
    }
    return out;
  }

  private tip(): SimBlock {
    const tip = this.blocks[this.blocks.length - 1];
    if (!tip) throw new Error('simulated chain has no genesis block');
    return tip;
  }

  private build(number: bigint, parentHash: Hex, transfers: readonly SimTransfer[]): SimBlock {
    const hash = keccak256(
      encodeAbiParameters(parseAbiParameters('bytes32, uint256, uint256'), [
        parentHash,
        number,
        this.forkId,
      ]),
    );
    const logs = transfers.map((transfer, index): RawLog => {
      const transactionHash = keccak256(
        encodeAbiParameters(parseAbiParameters('bytes32, uint256'), [hash, BigInt(index)]),
      );
      return {
        ...encodeTransfer(transfer),
        address: getAddress(transfer.contract),
        blockNumber: number,
        blockHash: hash,
        transactionHash,
        logIndex: index,
      };
    });
    return { header: { number, hash, parentHash }, logs };
  }
}

function encodeTransfer(transfer: SimTransfer): { topics: Hex[]; data: Hex } {
  switch (transfer.standard) {
    case 'erc721':
      return {
        topics: encodeEventTopics({
          abi: ERC721_ABI,
          eventName: 'Transfer',
          args: { from: transfer.from, to: transfer.to, tokenId: transfer.tokenId },
        }) as Hex[],
        data: '0x',
      };
    case 'erc1155':
      return {
        topics: encodeEventTopics({
          abi: ERC1155_ABI,
          eventName: 'TransferSingle',
          args: {
            operator: transfer.operator ?? transfer.from,
            from: transfer.from,
            to: transfer.to,
          },
        }) as Hex[],
        data: encodeAbiParameters(parseAbiParameters('uint256, uint256'), [
          transfer.tokenId,
          transfer.amount,
        ]),
      };
    case 'erc20':
      return {
        topics: encodeEventTopics({
          abi: ERC20_ABI,
          eventName: 'Transfer',
          args: { from: transfer.from, to: transfer.to },
        }) as Hex[],
        data: encodeAbiParameters(parseAbiParameters('uint256'), [transfer.amount]),
      };
  }
}
