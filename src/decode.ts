import { decodeEventLog, getAddress, parseAbi, toEventSelector } from 'viem';
import type { Hex, RawLog, TokenStandard, Transfer } from './types.js';

export const ERC721_ABI = parseAbi([
  'event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)',
]);

export const ERC1155_ABI = parseAbi([
  'event TransferSingle(address indexed operator, address indexed from, address indexed to, uint256 id, uint256 value)',
]);

export const TRANSFER_TOPIC = toEventSelector(ERC721_ABI[0]);
export const TRANSFER_SINGLE_TOPIC = toEventSelector(ERC1155_ABI[0]);

/**
 * Decodes a log into a `Transfer`, or returns null if the log is not a token
 * transfer of the expected standard.
 *
 * ERC-20 `Transfer` shares its topic0 with ERC-721 but has only three topics
 * (the amount is in `data`), so an ERC-20 log emitted by a watched address is
 * skipped instead of being misread as an NFT. Malformed logs are skipped too:
 * one bad log must not wedge the whole indexer.
 */
export function decodeTransfer(
  log: RawLog,
  chainId: number,
  standard: TokenStandard,
): Transfer | null {
  const topic0 = log.topics[0];
  const base = {
    chainId,
    standard,
    contract: getAddress(log.address),
    blockNumber: log.blockNumber,
    blockHash: log.blockHash,
    txHash: log.transactionHash,
    logIndex: log.logIndex,
  };

  if (standard === 'erc721') {
    if (topic0 !== TRANSFER_TOPIC || log.topics.length !== 4) return null;
    try {
      const { args } = decodeEventLog({
        abi: ERC721_ABI,
        data: log.data,
        topics: log.topics as [Hex, ...Hex[]],
        strict: true,
      });
      return { ...base, tokenId: args.tokenId, from: args.from, to: args.to, amount: 1n };
    } catch {
      return null;
    }
  }

  if (topic0 !== TRANSFER_SINGLE_TOPIC || log.topics.length !== 4) return null;
  try {
    const { args } = decodeEventLog({
      abi: ERC1155_ABI,
      data: log.data,
      topics: log.topics as [Hex, ...Hex[]],
      strict: true,
    });
    return { ...base, tokenId: args.id, from: args.from, to: args.to, amount: args.value };
  } catch {
    return null;
  }
}
