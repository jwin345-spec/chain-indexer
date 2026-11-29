import { ZERO_ADDRESS, type Holding, type StoredTransfer } from '../types.js';

/**
 * Replays one token's transfers into balances. ERC-721 and ERC-1155 share
 * this path: a 721 transfer is a 1155 transfer of amount 1.
 *
 * Indexing can start after a token was minted, so an address may appear to
 * send a token it was never seen receiving. Those negative balances are
 * dropped rather than reported.
 */
export function deriveHoldings(transfers: readonly StoredTransfer[]): Holding[] {
  const first = transfers[0];
  if (!first) return [];
  const balances = new Map<string, bigint>();
  let allFinal = true;
  for (const t of transfers) {
    if (t.status !== 'final') allFinal = false;
    if (t.from !== ZERO_ADDRESS) balances.set(t.from, (balances.get(t.from) ?? 0n) - t.amount);
    if (t.to !== ZERO_ADDRESS) balances.set(t.to, (balances.get(t.to) ?? 0n) + t.amount);
  }
  const out: Holding[] = [];
  for (const [owner, balance] of balances) {
    if (balance <= 0n) continue;
    out.push({
      chainId: first.chainId,
      contract: first.contract,
      tokenId: first.tokenId,
      owner: owner as Holding['owner'],
      balance,
      status: allFinal ? 'final' : 'tentative',
    });
  }
  return out.sort((a, b) => a.owner.localeCompare(b.owner));
}

export function compareTransfers(a: StoredTransfer, b: StoredTransfer): number {
  if (a.blockNumber !== b.blockNumber) return a.blockNumber < b.blockNumber ? -1 : 1;
  return a.logIndex - b.logIndex;
}
