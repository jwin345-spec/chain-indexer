import { getAddress } from 'viem';
import { ZERO_ADDRESS, type Address } from '../../src/index.js';

export const NFT = getAddress('0x1111111111111111111111111111111111111111');
export const MULTI = getAddress('0x2222222222222222222222222222222222222222');
export const ERC20 = getAddress('0x3333333333333333333333333333333333333333');
export const OTHER = getAddress('0x4444444444444444444444444444444444444444');

export const ALICE = getAddress('0xa11ce00000000000000000000000000000000001');
export const BOB = getAddress('0xb0b0000000000000000000000000000000000002');
export const CAROL = getAddress('0xca20100000000000000000000000000000000003');
export const ZERO = ZERO_ADDRESS;

export const mint = (to: Address, tokenId: bigint, contract: Address = NFT) =>
  ({ standard: 'erc721', contract, from: ZERO, to, tokenId }) as const;

export const send = (from: Address, to: Address, tokenId: bigint, contract: Address = NFT) =>
  ({ standard: 'erc721', contract, from, to, tokenId }) as const;
