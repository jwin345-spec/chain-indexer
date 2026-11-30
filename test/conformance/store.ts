import { keccak256, toHex } from 'viem';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  LeaseLostError,
  ReorgBeyondFinalityError,
  type Address,
  type BlockHeader,
  type CommitBatch,
  type CommitStageHook,
  type Hex,
  type IndexerStore,
  type Transfer,
} from '../../src/index.js';
import { ALICE, BOB, CAROL, MULTI, NFT, ZERO } from '../helpers/fixtures.js';

export type StoreFactory = (options: { onCommitStage?: CommitStageHook }) => Promise<IndexerStore>;

const CHAIN = 1;
const blockHash = (n: bigint, fork = 0): Hex => keccak256(toHex(`block-${n}-${fork}`));
const header = (n: bigint, fork = 0): BlockHeader => ({
  number: n,
  hash: blockHash(n, fork),
  parentHash: blockHash(n - 1n, fork),
});

let txCounter = 0;
function transfer(
  block: bigint,
  from: Address,
  to: Address,
  tokenId: bigint,
  extra: Partial<Transfer> = {},
): Transfer {
  txCounter++;
  return {
    chainId: CHAIN,
    standard: 'erc721',
    contract: NFT,
    tokenId,
    from,
    to,
    amount: 1n,
    blockNumber: block,
    blockHash: blockHash(block),
    txHash: keccak256(toHex(`tx-${txCounter}`)),
    logIndex: 0,
    ...extra,
  };
}

function batch(
  fromBlock: bigint,
  toBlock: bigint,
  transfers: Transfer[],
  finalizedThrough: bigint,
): CommitBatch {
  const blocks: BlockHeader[] = [];
  for (let n = fromBlock; n <= toBlock; n++) blocks.push(header(n));
  return {
    chainId: CHAIN,
    blocks,
    transfers,
    cursor: { blockNumber: toBlock, blockHash: blockHash(toBlock) },
    finalizedThrough,
  };
}

const ref = (tokenId: bigint, contract: Address = NFT) => ({ chainId: CHAIN, contract, tokenId });

/** Behaviour every `IndexerStore` must share. Run once per adapter. */
export function storeConformance(name: string, factory: StoreFactory): void {
  describe(`${name} store conformance`, () => {
    let store: IndexerStore;

    beforeEach(async () => {
      store = await factory({});
      await store.init();
    });

    it('commits a batch with its cursor, ownership and metadata jobs', async () => {
      const result = await store.commitBatch(
        batch(1n, 3n, [transfer(1n, ZERO, ALICE, 7n), transfer(3n, ALICE, BOB, 7n)], 0n),
      );
      expect(result).toEqual({ insertedTransfers: 2, newTokens: 1 });
      expect(await store.getCursor(CHAIN)).toEqual({
        chainId: CHAIN,
        blockNumber: 3n,
        blockHash: blockHash(3n),
        finalizedThrough: 0n,
      });
      const holdings = await store.listHoldings(CHAIN, { tokenId: 7n });
      expect(holdings.map((h) => [h.owner, h.balance, h.status])).toEqual([[BOB, 1n, 'tentative']]);
      expect((await store.listMetadataJobs('pending')).map((j) => j.tokenId)).toEqual([7n]);
    });

    it('skips replayed transfers by (chainId, txHash, logIndex)', async () => {
      const ts = [transfer(1n, ZERO, ALICE, 1n), transfer(2n, ALICE, BOB, 1n)];
      await store.commitBatch(batch(1n, 2n, ts, 0n));
      const again = await store.commitBatch(batch(1n, 2n, ts, 0n));
      expect(again).toEqual({ insertedTransfers: 0, newTokens: 0 });
      expect(await store.listTransfers(CHAIN)).toHaveLength(2);
      expect((await store.listHoldings(CHAIN)).map((h) => h.owner)).toEqual([BOB]);
      expect(await store.listMetadataJobs()).toHaveLength(1);
    });

    it('marks data final as finalizedThrough passes it and never lowers it', async () => {
      await store.commitBatch(batch(1n, 4n, [transfer(2n, ZERO, ALICE, 1n)], 0n));
      expect((await store.listTransfers(CHAIN))[0]?.status).toBe('tentative');

      await store.commitBatch({ ...batch(5n, 5n, [], 2n) });
      expect((await store.listTransfers(CHAIN))[0]?.status).toBe('final');
      expect((await store.listHoldings(CHAIN))[0]?.status).toBe('final');

      await store.commitBatch({ ...batch(6n, 6n, [], 1n) });
      expect((await store.getCursor(CHAIN))?.finalizedThrough).toBe(2n);
    });

    it('prunes block hashes below the finalized block but keeps the anchor', async () => {
      await store.commitBatch(batch(1n, 6n, [], 4n));
      expect(await store.getBlockHash(CHAIN, 3n)).toBeNull();
      expect(await store.getBlockHash(CHAIN, 4n)).toBe(blockHash(4n));
      expect(await store.getBlockHash(CHAIN, 6n)).toBe(blockHash(6n));
    });

    it('derives ERC-1155 balances across partial transfers', async () => {
      const multi = { standard: 'erc1155' as const, contract: MULTI };
      await store.commitBatch(
        batch(
          1n,
          2n,
          [
            transfer(1n, ZERO, ALICE, 5n, { ...multi, amount: 10n }),
            transfer(2n, ALICE, BOB, 5n, { ...multi, amount: 3n }),
            transfer(2n, ALICE, ZERO, 5n, { ...multi, amount: 2n, logIndex: 1 }),
          ],
          0n,
        ),
      );
      const holdings = await store.listHoldings(CHAIN, { contract: MULTI });
      expect(holdings.map((h) => [h.owner, h.balance])).toEqual(
        [
          [ALICE, 5n],
          [BOB, 3n],
        ].sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      );
    });

    it('rolls back orphaned transfers and recomputes ownership', async () => {
      await store.commitBatch(batch(1n, 2n, [transfer(1n, ZERO, ALICE, 1n)], 0n));
      await store.commitBatch(
        batch(3n, 4n, [transfer(3n, ALICE, BOB, 1n), transfer(4n, ZERO, CAROL, 2n)], 0n),
      );

      const result = await store.rollbackTo({
        chainId: CHAIN,
        blockNumber: 2n,
        blockHash: blockHash(2n),
      });
      expect(result).toEqual({ removedTransfers: 2, removedBlocks: 2, affectedTokens: 2 });
      expect((await store.listHoldings(CHAIN)).map((h) => [h.tokenId, h.owner])).toEqual([
        [1n, ALICE],
      ]);
      expect(await store.getBlockHash(CHAIN, 3n)).toBeNull();
      expect((await store.getCursor(CHAIN))?.blockNumber).toBe(2n);
      // Token 2 only existed on the orphaned branch, so its unstarted job is gone.
      expect((await store.listMetadataJobs()).map((j) => j.tokenId)).toEqual([1n]);
    });

    it('refuses to roll back below the finalized block', async () => {
      await store.commitBatch(batch(1n, 5n, [transfer(2n, ZERO, ALICE, 1n)], 3n));
      await expect(
        store.rollbackTo({ chainId: CHAIN, blockNumber: 2n, blockHash: blockHash(2n) }),
      ).rejects.toBeInstanceOf(ReorgBeyondFinalityError);
      expect(await store.listTransfers(CHAIN)).toHaveLength(1);
    });

    for (const stage of ['transfers', 'holdings', 'jobs', 'cursor'] as const) {
      it(`leaves no partial write when a commit fails after the ${stage} stage`, async () => {
        let armed = false;
        const faulty = await factory({
          onCommitStage: (s) => {
            if (armed && s === stage) throw new Error(`crash at ${s}`);
          },
        });
        await faulty.init();
        await faulty.commitBatch(batch(1n, 1n, [transfer(1n, ZERO, ALICE, 1n)], 0n));
        armed = true;
        await expect(
          faulty.commitBatch(
            batch(2n, 2n, [transfer(2n, ALICE, BOB, 1n), transfer(2n, ZERO, BOB, 9n)], 0n),
          ),
        ).rejects.toThrow(`crash at ${stage}`);

        expect((await faulty.getCursor(CHAIN))?.blockNumber).toBe(1n);
        expect(await faulty.listTransfers(CHAIN)).toHaveLength(1);
        expect((await faulty.listHoldings(CHAIN)).map((h) => h.owner)).toEqual([ALICE]);
        expect(await faulty.listMetadataJobs()).toHaveLength(1);
        expect(await faulty.getBlockHash(CHAIN, 2n)).toBeNull();
      });
    }

    describe('metadata jobs', () => {
      beforeEach(async () => {
        await store.commitBatch(
          batch(1n, 1n, [transfer(1n, ZERO, ALICE, 1n), transfer(1n, ZERO, ALICE, 2n)], 0n),
        );
      });

      it('leases each due job to one claimer at a time', async () => {
        const first = await store.claimMetadataJobs({ limit: 10, now: 1_000, leaseMs: 500 });
        expect(first.map((j) => [j.tokenId, j.state, j.attempts])).toEqual([
          [1n, 'running', 1],
          [2n, 'running', 1],
        ]);
        expect(first[0]?.leaseToken).not.toBe(first[1]?.leaseToken);
        expect(await store.claimMetadataJobs({ limit: 10, now: 1_200, leaseMs: 500 })).toEqual([]);
      });

      it('re-leases a job whose lease expired and rejects the stale holder', async () => {
        const [stale] = await store.claimMetadataJobs({ limit: 1, now: 1_000, leaseMs: 500 });
        const [fresh] = await store.claimMetadataJobs({ limit: 1, now: 1_600, leaseMs: 500 });
        expect(fresh?.tokenId).toBe(stale?.tokenId);
        expect(fresh?.attempts).toBe(2);

        const result = { tokenUri: 'ipfs://x', metadata: { name: 'x' }, media: null };
        await expect(
          store.completeMetadataJob(stale!, stale!.leaseToken!, result, 1_700),
        ).rejects.toBeInstanceOf(LeaseLostError);
        await store.completeMetadataJob(fresh!, fresh!.leaseToken!, result, 1_700);
        const done = await store.getMetadataJob(ref(fresh!.tokenId));
        expect(done?.state).toBe('done');
        expect(done?.result).toEqual(result);
      });

      it('schedules retries and dead-letters on request', async () => {
        const [a, b] = await store.claimMetadataJobs({ limit: 2, now: 1_000, leaseMs: 500 });
        await store.failMetadataJob(a!, a!.leaseToken!, {
          error: 'boom',
          retryAt: 5_000,
          now: 1_100,
        });
        await store.failMetadataJob(b!, b!.leaseToken!, {
          error: '404',
          retryAt: null,
          now: 1_100,
        });

        expect(await store.claimMetadataJobs({ limit: 5, now: 4_999, leaseMs: 500 })).toEqual([]);
        const retried = await store.claimMetadataJobs({ limit: 5, now: 5_000, leaseMs: 500 });
        expect(retried.map((j) => [j.tokenId, j.attempts])).toEqual([[a!.tokenId, 2]]);

        const dead = await store.listMetadataJobs('dead');
        expect(dead.map((j) => [j.tokenId, j.lastError])).toEqual([[b!.tokenId, '404']]);
      });
    });
  });
}
