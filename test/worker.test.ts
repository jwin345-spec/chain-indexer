import { describe, expect, it } from 'vitest';
import {
  Indexer,
  MemoryMediaStore,
  MemoryStore,
  MetadataError,
  MetadataWorker,
  PostgresStore,
  SimulatedChain,
  sha256Hex,
  type FetchedResource,
  type IndexerStore,
  type MetadataFetcher,
  type MetadataWorkerOptions,
  type TokenUriReader,
} from '../src/index.js';
import { ALICE, MULTI, NFT, ZERO, mint } from './helpers/fixtures.js';
import { freshPgDatabase } from './helpers/pglite.js';

const CID = 'QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG';
const IMAGE = new TextEncoder().encode('<svg>token</svg>');

type Handler = FetchedResource | MetadataError | 'hang';

class FakeFetcher implements MetadataFetcher {
  readonly calls: string[] = [];
  constructor(private readonly routes: Record<string, Handler | Handler[]>) {}

  fetch(url: string, { signal }: { signal: AbortSignal }): Promise<FetchedResource> {
    this.calls.push(url);
    const route = this.routes[url];
    const handler = Array.isArray(route) ? (route.length > 1 ? route.shift() : route[0]) : route;
    if (handler === undefined) {
      return Promise.reject(new MetadataError(`404 ${url}`, { retryable: false, status: 404 }));
    }
    if (handler === 'hang') {
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          reject(new Error('aborted'));
        });
      });
    }
    return handler instanceof Error ? Promise.reject(handler) : Promise.resolve(handler);
  }
}

const json = (value: unknown): FetchedResource => ({
  contentType: 'application/json',
  body: new TextEncoder().encode(JSON.stringify(value)),
});
const unavailable = () => new MetadataError('GET returned 503', { retryable: true, status: 503 });
const gw = (path: string) => `https://ipfs.io/ipfs/${CID}/${path}`;

const stores: [string, () => Promise<IndexerStore>][] = [
  ['memory', () => Promise.resolve(new MemoryStore())],
  ['postgres', async () => new PostgresStore({ db: await freshPgDatabase() })],
];

describe.each(stores)('MetadataWorker (%s store)', (_name, makeStore) => {
  async function setup(
    routes: Record<string, Handler | Handler[]>,
    overrides: Partial<MetadataWorkerOptions> = {},
    tokenUri: (tokenId: bigint) => string = (id) => `ipfs://${CID}/${id}.json`,
  ) {
    const chain = new SimulatedChain({ chainId: 1 });
    const store = await makeStore();
    await store.init();
    chain.mine([mint(ALICE, 1n)]);
    await new Indexer({
      client: chain,
      store,
      contracts: [
        { address: NFT, standard: 'erc721' },
        { address: MULTI, standard: 'erc1155' },
      ],
      startBlock: 1n,
      confirmations: 0,
      batchSize: 10,
    }).syncToHead();

    const clock = { now: 1_000 };
    const fetcher = new FakeFetcher(routes);
    const media = new MemoryMediaStore();
    const uriReads: bigint[] = [];
    const tokenUris: TokenUriReader = {
      tokenUri: ({ tokenId }) => {
        uriReads.push(tokenId);
        return Promise.resolve(tokenUri(tokenId));
      },
    };
    const worker = new MetadataWorker({
      store,
      tokenUris,
      fetcher,
      media,
      maxAttempts: 3,
      timeoutMs: 50,
      leaseMs: 10_000,
      backoff: { baseMs: 1_000, maxMs: 60_000 },
      random: () => 1,
      now: () => clock.now,
      ...overrides,
    });
    const job = () => store.getMetadataJob({ chainId: 1, contract: NFT, tokenId: 1n });
    return { chain, store, clock, fetcher, media, worker, job, uriReads };
  }

  it('fetches JSON over the IPFS gateway and stores the image content-addressed', async () => {
    const { worker, fetcher, media, job } = await setup({
      [gw('1.json')]: json({ name: 'Token #1', image: `ipfs://${CID}/1.svg` }),
      [gw('1.svg')]: { contentType: 'image/svg+xml', body: IMAGE },
    });

    expect(await worker.runOnce()).toMatchObject({ claimed: 1, succeeded: 1 });
    expect(fetcher.calls).toEqual([gw('1.json'), gw('1.svg')]);
    const done = await job();
    expect(done?.state).toBe('done');
    expect(done?.result).toEqual({
      tokenUri: `ipfs://${CID}/1.json`,
      metadata: { name: 'Token #1', image: `ipfs://${CID}/1.svg` },
      media: {
        sha256: sha256Hex(IMAGE),
        size: IMAGE.byteLength,
        contentType: 'image/svg+xml',
        sourceUri: `ipfs://${CID}/1.svg`,
      },
    });
    expect(await media.get(sha256Hex(IMAGE))).toEqual(IMAGE);
  });

  it('retries transient failures with exponential backoff, then succeeds', async () => {
    const { worker, clock, job } = await setup({
      [gw('1.json')]: [unavailable(), unavailable(), json({ name: 'ok' })],
    });

    expect(await worker.runOnce()).toMatchObject({ retried: 1 });
    expect(await job()).toMatchObject({ state: 'pending', attempts: 1, nextAttemptAt: 2_000 });

    expect((await worker.runOnce()).claimed).toBe(0); // not due yet
    clock.now = 2_000;
    expect(await worker.runOnce()).toMatchObject({ retried: 1 });
    expect(await job()).toMatchObject({ attempts: 2, nextAttemptAt: 4_000 });

    clock.now = 4_000;
    expect(await worker.runOnce()).toMatchObject({ succeeded: 1 });
    expect(await job()).toMatchObject({ state: 'done', attempts: 3, lastError: null });
  });

  it('dead-letters a job that keeps failing after maxAttempts', async () => {
    const { worker, clock, store, job } = await setup({ [gw('1.json')]: [unavailable()] });
    for (let i = 0; i < 3; i++) {
      await worker.runOnce();
      clock.now += 60_000;
    }
    expect(await job()).toMatchObject({ state: 'dead', attempts: 3 });
    expect((await job())?.lastError).toMatch(/503/);
    expect((await store.listMetadataJobs('dead')).map((j) => j.tokenId)).toEqual([1n]);
    expect((await worker.runOnce()).claimed).toBe(0);
  });

  it('dead-letters permanent failures on the first attempt', async () => {
    const notFound = await setup({});
    expect(await notFound.worker.runOnce()).toMatchObject({ deadLettered: 1 });
    expect(await notFound.job()).toMatchObject({ state: 'dead', attempts: 1 });

    const badJson = await setup({
      [gw('1.json')]: { contentType: 'application/json', body: new TextEncoder().encode('{nope') },
    });
    await badJson.worker.runOnce();
    expect(await badJson.job()).toMatchObject({
      state: 'dead',
      lastError: 'metadata is not valid JSON',
    });
  });

  it('times out a hung request and schedules a retry', async () => {
    const { worker, job } = await setup({ [gw('1.json')]: 'hang' });
    expect(await worker.runOnce()).toMatchObject({ retried: 1 });
    expect((await job())?.lastError).toBe('metadata fetch timed out after 50ms');
  });

  it('times out a token URI read that never returns', async () => {
    const { store } = await setup({});
    const worker = new MetadataWorker({
      store,
      tokenUris: { tokenUri: () => new Promise<string>(() => undefined) },
      fetcher: new FakeFetcher({}),
      media: new MemoryMediaStore(),
      timeoutMs: 20,
      now: () => 1_000,
    });
    expect(await worker.runOnce()).toMatchObject({ retried: 1 });
  });

  it('recovers a job whose worker died mid-flight once its lease expires', async () => {
    const { worker, store, clock, job } = await setup({ [gw('1.json')]: json({ name: 'ok' }) });
    // Some other worker claims the job and then disappears.
    await store.claimMetadataJobs({ limit: 1, now: clock.now, leaseMs: 5_000 });
    expect((await worker.runOnce()).claimed).toBe(0);

    clock.now += 5_000;
    expect(await worker.runOnce()).toMatchObject({ succeeded: 1 });
    expect(await job()).toMatchObject({ state: 'done', attempts: 2 });
  });

  it('dead-letters a job whose leases kept expiring past maxAttempts', async () => {
    const { worker, store, clock, job } = await setup({ [gw('1.json')]: json({}) });
    for (let i = 0; i < 3; i++) {
      await store.claimMetadataJobs({ limit: 1, now: clock.now, leaseMs: 1 });
      clock.now += 1;
    }
    expect(await worker.runOnce()).toMatchObject({ deadLettered: 1 });
    expect((await job())?.lastError).toMatch(/lease expired/);
  });

  it('handles fully on-chain data: URIs without any network request', async () => {
    const svg = `data:image/svg+xml;base64,${Buffer.from(IMAGE).toString('base64')}`;
    const doc = `data:application/json;base64,${Buffer.from(JSON.stringify({ image: svg })).toString('base64')}`;
    const { worker, fetcher, job } = await setup({}, {}, () => doc);
    expect(await worker.runOnce()).toMatchObject({ succeeded: 1 });
    expect(fetcher.calls).toEqual([]);
    expect((await job())?.result?.media).toMatchObject({
      sha256: sha256Hex(IMAGE),
      contentType: 'image/svg+xml',
      sourceUri: 'data:',
    });
  });

  it('substitutes {id} for ERC-1155 tokens', async () => {
    const id = '0'.repeat(63) + '7';
    const { chain, store, worker, fetcher } = await setup(
      { [`https://meta.example/${id}.json`]: json({ name: 'multi' }) },
      { skipMedia: true },
      () => 'https://meta.example/{id}.json',
    );
    // Mint an ERC-1155 token and index it on top of the existing state.
    chain.mine([
      { standard: 'erc1155', contract: MULTI, from: ZERO, to: ALICE, tokenId: 7n, amount: 1n },
    ]);
    await new Indexer({
      client: chain,
      store,
      contracts: [{ address: MULTI, standard: 'erc1155' }],
      startBlock: 1n,
      confirmations: 0,
      batchSize: 10,
    }).syncToHead();

    await worker.runOnce();
    expect(fetcher.calls).toContain(`https://meta.example/${id}.json`);
    expect((await store.getMetadataJob({ chainId: 1, contract: MULTI, tokenId: 7n }))?.state).toBe(
      'done',
    );
  });
});

describe('MetadataWorker backoff', () => {
  it('doubles per attempt, applies jitter in [ceiling/2, ceiling] and caps at maxMs', () => {
    const make = (random: number) =>
      new MetadataWorker({
        store: new MemoryStore(),
        tokenUris: { tokenUri: () => Promise.resolve('') },
        fetcher: new FakeFetcher({}),
        media: new MemoryMediaStore(),
        backoff: { baseMs: 100, maxMs: 1_000 },
        random: () => random,
      });
    const high = make(1);
    expect([1, 2, 3, 4, 5, 10].map((a) => high.backoffDelay(a))).toEqual([
      100, 200, 400, 800, 1_000, 1_000,
    ]);
    expect(make(0).backoffDelay(3)).toBe(200);
  });
});
