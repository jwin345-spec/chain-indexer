import { describe, expect, it } from 'vitest';
import {
  Indexer,
  MemoryStore,
  PostgresStore,
  ReorgBeyondFinalityError,
  SimulatedChain,
  type IndexerOptions,
  type IndexerStore,
  type StepResult,
} from '../src/index.js';
import {
  ALICE,
  BOB,
  CAROL,
  ERC20,
  MULTI,
  NFT,
  OTHER,
  ZERO,
  mint,
  send,
} from './helpers/fixtures.js';
import { freshPgDatabase } from './helpers/pglite.js';

const stores: [string, () => Promise<IndexerStore>][] = [
  ['memory', () => Promise.resolve(new MemoryStore())],
  ['postgres', async () => new PostgresStore({ db: await freshPgDatabase() })],
];

const CONTRACTS = [
  { address: NFT, standard: 'erc721' },
  { address: MULTI, standard: 'erc1155' },
  { address: ERC20, standard: 'erc721' },
] as const;

describe.each(stores)('Indexer (%s store)', (_name, makeStore) => {
  async function setup(overrides: Partial<IndexerOptions> = {}) {
    const chain = new SimulatedChain({ chainId: 1 });
    const store = await makeStore();
    await store.init();
    const options: IndexerOptions = {
      client: chain,
      store,
      contracts: CONTRACTS,
      startBlock: 1n,
      confirmations: 3,
      batchSize: 10,
      ...overrides,
    };
    return { chain, store, options, indexer: new Indexer(options) };
  }

  const owners = async (store: IndexerStore, tokenId: bigint) =>
    (await store.listHoldings(1, { contract: NFT, tokenId })).map((h) => h.owner);

  it('indexes ERC-721 and ERC-1155 transfers into ownership and skips ERC-20 lookalikes', async () => {
    const { chain, store, indexer } = await setup();
    chain.mine([mint(ALICE, 1n), mint(BOB, 2n)]);
    chain.mine([
      send(ALICE, CAROL, 1n),
      { standard: 'erc20', contract: ERC20, from: ALICE, to: BOB, amount: 500n },
      { standard: 'erc721', contract: OTHER, from: ZERO, to: ALICE, tokenId: 9n },
    ]);
    chain.mine([
      { standard: 'erc1155', contract: MULTI, from: ZERO, to: ALICE, tokenId: 3n, amount: 5n },
      { standard: 'erc1155', contract: MULTI, from: ALICE, to: BOB, tokenId: 3n, amount: 2n },
    ]);

    await indexer.syncToHead();

    const transfers = await store.listTransfers(1);
    expect(transfers).toHaveLength(5); // the ERC-20 log and the unwatched contract are ignored
    expect(transfers.map((t) => t.logIndex)).toEqual([0, 1, 0, 0, 1]);
    expect(await owners(store, 1n)).toEqual([CAROL]);
    expect(await owners(store, 2n)).toEqual([BOB]);
    const multi = await store.listHoldings(1, { contract: MULTI });
    expect(new Map(multi.map((h) => [h.owner, h.balance]))).toEqual(
      new Map([
        [ALICE, 3n],
        [BOB, 2n],
      ]),
    );
    expect((await store.listHoldings(1, { owner: CAROL })).map((h) => h.tokenId)).toEqual([1n]);
    expect(await store.listMetadataJobs('pending')).toHaveLength(3);
  });

  it('reads the range in batches of at most batchSize blocks', async () => {
    const { chain, store, indexer } = await setup({ batchSize: 4, confirmations: 0 });
    for (let i = 1n; i <= 10n; i++) chain.mine([mint(ALICE, i)]);

    const results = await indexer.syncToHead();
    const advanced = results.filter((r) => r.kind === 'advanced');
    expect(advanced.map((r) => [r.fromBlock, r.toBlock])).toEqual([
      [1n, 4n],
      [5n, 8n],
      [9n, 10n],
    ]);
    expect(chain.calls.getLogs).toBe(3);
    expect(await store.listTransfers(1)).toHaveLength(10);
    // With nothing in the reorg window, only the batch ends need headers.
    expect(chain.calls.getBlock).toBe(6 + 1);
  });

  it('keeps data tentative inside the confirmation window and finalizes it as the chain grows', async () => {
    const { chain, store, indexer } = await setup({ confirmations: 3 });
    chain.mine([mint(ALICE, 1n)]); // block 1
    chain.mine([send(ALICE, BOB, 1n)]); // block 2
    await indexer.syncToHead();

    expect((await store.listTransfers(1)).map((t) => t.status)).toEqual(['tentative', 'tentative']);
    expect((await store.listHoldings(1))[0]?.status).toBe('tentative');

    chain.mineEmpty(2); // head 4: block 1 is final, block 2 is not yet
    await indexer.syncToHead();
    expect((await store.listTransfers(1)).map((t) => t.status)).toEqual(['final', 'tentative']);
    expect((await store.listHoldings(1))[0]?.status).toBe('tentative');

    chain.mine(); // head 5: block 2 is 3 deep
    const results = await indexer.syncToHead();
    expect(results.at(-1)).toMatchObject({ kind: 'idle', finalizedThrough: 2n });
    expect((await store.listTransfers(1)).map((t) => t.status)).toEqual(['final', 'final']);
    expect((await store.listHoldings(1))[0]?.status).toBe('final');
    expect((await store.getCursor(1))?.finalizedThrough).toBe(2n);
  });

  it('handles a one-block reorg at the tip', async () => {
    const { chain, store, indexer } = await setup();
    chain.mine([mint(ALICE, 1n)]);
    chain.mine([send(ALICE, BOB, 1n)]);
    await indexer.syncToHead();
    expect(await owners(store, 1n)).toEqual([BOB]);

    chain.reorg(1, [[send(ALICE, CAROL, 1n)]]);
    const results = await indexer.syncToHead();

    expect(results[0]).toMatchObject({ kind: 'reorg', commonAncestor: 1n, depth: 1n });
    expect(await owners(store, 1n)).toEqual([CAROL]);
    const transfers = await store.listTransfers(1);
    expect(transfers.map((t) => t.to)).toEqual([ALICE, CAROL]);
    expect(transfers[1]?.blockHash).toBe(chain.header(2n).hash);
  });

  it('handles a deep reorg inside the window and corrects ownership', async () => {
    const { chain, store, indexer } = await setup({ confirmations: 6, batchSize: 2 });
    chain.mine([mint(ALICE, 1n)]); // 1
    chain.mine([mint(ALICE, 2n)]); // 2
    chain.mine([send(ALICE, BOB, 1n)]); // 3
    chain.mine([send(BOB, CAROL, 1n)]); // 4
    chain.mine([mint(BOB, 3n)]); // 5
    await indexer.syncToHead();
    expect(await owners(store, 1n)).toEqual([CAROL]);

    // Blocks 3-5 are replaced by a longer branch where token 1 goes elsewhere
    // and token 3 is never minted.
    chain.reorg(3, [[send(ALICE, CAROL, 2n)], [], [send(ALICE, BOB, 1n)], []]);
    const results = await indexer.syncToHead();

    expect(results[0]).toMatchObject({
      kind: 'reorg',
      commonAncestor: 2n,
      depth: 3n,
      removedTransfers: 3,
    });
    expect(await owners(store, 1n)).toEqual([BOB]);
    expect(await owners(store, 2n)).toEqual([CAROL]);
    expect(await owners(store, 3n)).toEqual([]);
    expect((await store.getCursor(1))?.blockHash).toBe(chain.header(chain.head).hash);
    // Token 3 only existed on the orphaned branch: its metadata job is dropped.
    expect((await store.listMetadataJobs()).map((j) => j.tokenId)).toEqual([1n, 2n]);
  });

  it('detects a reorg onto a shorter chain while idle', async () => {
    const { chain, store, indexer } = await setup();
    chain.mine([mint(ALICE, 1n)]);
    chain.mine([send(ALICE, BOB, 1n)]);
    chain.mine([send(BOB, CAROL, 1n)]);
    await indexer.syncToHead();

    chain.reorg(2, [[]]); // head drops from 3 to 2; the node no longer has block 3
    const results = await indexer.syncToHead();
    expect(results[0]).toMatchObject({ kind: 'reorg', commonAncestor: 1n });
    expect(await owners(store, 1n)).toEqual([ALICE]);
    expect((await store.getCursor(1))?.blockNumber).toBe(2n);
  });

  it('rolls everything back when even the start block was orphaned', async () => {
    const { chain, store, indexer } = await setup({ startBlock: 2n, confirmations: 5 });
    chain.mine(); // 1, before the start block
    chain.mine([mint(ALICE, 1n)]); // 2
    await indexer.syncToHead();

    chain.reorg(1, [[mint(BOB, 1n)]]);
    const results = await indexer.syncToHead();
    expect(results[0]).toMatchObject({ kind: 'reorg', commonAncestor: 1n });
    expect(await owners(store, 1n)).toEqual([BOB]);
  });

  it('refuses to roll back final data when a reorg is deeper than the window', async () => {
    const { chain, store, indexer } = await setup({ confirmations: 2 });
    chain.mine([mint(ALICE, 1n)]);
    chain.mineEmpty(4);
    await indexer.syncToHead();
    expect((await store.getCursor(1))?.finalizedThrough).toBe(3n);

    chain.reorg(4, [[], [], [], [], []]);
    await expect(indexer.step()).rejects.toBeInstanceOf(ReorgBeyondFinalityError);
    expect(await owners(store, 1n)).toEqual([ALICE]);
    expect((await store.getCursor(1))?.blockNumber).toBe(5n);
  });

  it('discards a batch when the chain reorgs while it is being read', async () => {
    const { chain, store, indexer } = await setup();
    chain.mine([mint(ALICE, 1n)]);
    chain.mine([send(ALICE, BOB, 1n)]);

    chain.beforeGetLogs = () => {
      chain.beforeGetLogs = undefined;
      chain.reorg(1, [[send(ALICE, CAROL, 1n)]]);
    };
    const first = await indexer.step();
    expect(first.kind).toBe('retry');
    expect(await store.getCursor(1)).toBeNull();

    await indexer.syncToHead();
    expect(await owners(store, 1n)).toEqual([CAROL]);
  });

  it('resumes from the cursor after a crash and matches an uninterrupted run', async () => {
    const { chain, store, options } = await setup({ batchSize: 3 });
    for (let i = 1n; i <= 8n; i++) chain.mine([mint(ALICE, i), send(ALICE, BOB, i)]);

    // A store that dies on the third commit, like a process killed mid-write.
    let commits = 0;
    const crashing: IndexerStore = Object.create(store) as IndexerStore;
    crashing.commitBatch = (batch) => {
      if (++commits === 3) return Promise.reject(new Error('killed'));
      return store.commitBatch(batch);
    };
    const doomed = new Indexer({ ...options, store: crashing });
    await expect(doomed.syncToHead()).rejects.toThrow('killed');
    expect((await store.getCursor(1))?.blockNumber).toBe(6n);

    const resumed = new Indexer(options);
    await resumed.syncToHead();

    const reference = await setup({ batchSize: 3 });
    for (let i = 1n; i <= 8n; i++) reference.chain.mine([mint(ALICE, i), send(ALICE, BOB, i)]);
    await reference.indexer.syncToHead();

    const strip = (rows: { txHash: string; tokenId: bigint; status: string }[]) =>
      rows.map((r) => [r.txHash, r.tokenId, r.status]);
    expect(strip(await store.listTransfers(1))).toEqual(
      strip(await reference.store.listTransfers(1)),
    );
    expect(await store.listHoldings(1)).toEqual(await reference.store.listHoldings(1));
    expect(await store.listTransfers(1)).toHaveLength(16);
  });

  it('is idempotent when two indexers replay the same range', async () => {
    const { chain, store, options } = await setup();
    chain.mine([mint(ALICE, 1n)]);
    chain.mine([send(ALICE, BOB, 1n), mint(CAROL, 2n)]);

    const a = new Indexer(options);
    const b = new Indexer(options);
    const [ra, rb] = await Promise.all([a.step(), b.step()]);
    const inserted = [ra, rb].map((r: StepResult) =>
      r.kind === 'advanced' ? r.insertedTransfers : 0,
    );
    expect(inserted.sort()).toEqual([0, 3]);

    await a.syncToHead();
    await b.syncToHead();
    expect(await store.listTransfers(1)).toHaveLength(3);
    expect(await owners(store, 1n)).toEqual([BOB]);
    expect(await store.listMetadataJobs()).toHaveLength(2);
  });

  it('does not wait on metadata: indexing completes with every job still pending', async () => {
    const { chain, store, indexer } = await setup();
    for (let i = 1n; i <= 5n; i++) chain.mine([mint(ALICE, i)]);
    await indexer.syncToHead();
    expect((await store.getCursor(1))?.blockNumber).toBe(5n);
    expect((await store.listMetadataJobs('pending')).map((j) => j.tokenId)).toEqual([
      1n,
      2n,
      3n,
      4n,
      5n,
    ]);
  });

  it('starts mid-history without inventing negative balances', async () => {
    const { chain, store, indexer } = await setup({ startBlock: 2n });
    chain.mine([mint(ALICE, 1n)]); // before startBlock
    chain.mine([send(ALICE, BOB, 1n)]);
    await indexer.syncToHead();
    expect(await store.listHoldings(1)).toEqual([
      expect.objectContaining({ owner: BOB, balance: 1n }),
    ]);
  });
});

describe('Indexer options', () => {
  it('rejects invalid configuration', () => {
    const base = {
      client: new SimulatedChain(),
      store: new MemoryStore(),
      contracts: [],
      startBlock: 0n,
      confirmations: 1,
      batchSize: 1,
    };
    expect(() => new Indexer({ ...base, batchSize: 0 })).toThrow(RangeError);
    expect(() => new Indexer({ ...base, confirmations: -1 })).toThrow(RangeError);
    expect(() => new Indexer({ ...base, startBlock: -1n })).toThrow(RangeError);
  });

  it('run() polls until aborted and surfaces transient errors to onError', async () => {
    const chain = new SimulatedChain();
    chain.mine([mint(ALICE, 1n)]);
    const store = new MemoryStore();
    const indexer = new Indexer({
      client: chain,
      store,
      contracts: [{ address: NFT, standard: 'erc721' }],
      startBlock: 1n,
      confirmations: 0,
      batchSize: 5,
    });
    let failOnce = true;
    const original = chain.getBlockNumber.bind(chain);
    chain.getBlockNumber = () => {
      if (failOnce) {
        failOnce = false;
        return Promise.reject(new Error('rpc down'));
      }
      return original();
    };
    const controller = new AbortController();
    const errors: unknown[] = [];
    const kinds: string[] = [];
    await indexer.run({
      signal: controller.signal,
      pollIntervalMs: 1,
      retryDelayMs: 1,
      onError: (e) => errors.push(e),
      onStep: (r) => {
        kinds.push(r.kind);
        if (r.kind === 'idle') controller.abort();
      },
    });
    expect(errors).toHaveLength(1);
    expect(kinds).toEqual(['advanced', 'idle']);
    expect(await store.listTransfers(chain.chainId)).toHaveLength(1);
  });
});
