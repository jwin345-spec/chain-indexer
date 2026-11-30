# chain-indexer

[![CI](https://github.com/jwin345-spec/chain-indexer/actions/workflows/ci.yml/badge.svg)](https://github.com/jwin345-spec/chain-indexer/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

A reorg-safe EVM indexer for ERC-721 and ERC-1155 transfers, written in TypeScript. It keeps a
derived "who owns what" table correct through chain reorganizations, and runs a separate
metadata pipeline that fetches token JSON and images without ever blocking indexing.

## Why

Reading NFT ownership from a chain looks easy: call `eth_getLogs`, replay `Transfer` events,
done. The hard parts show up in production-shaped conditions:

- **Reorgs.** The last few blocks can be replaced. An indexer that just appends events will
  show a token owned by someone who never received it on the canonical chain.
- **Crashes and replays.** A process killed halfway through a batch must not leave half a batch
  behind, and re-reading a range must not double-count transfers.
- **Metadata is slow and flaky.** IPFS gateways time out, servers return 503s, some tokens point
  at URIs that will never resolve. If indexing waits on metadata, one bad token stalls the chain.

This project is a small, focused take on those problems. It is a personal portfolio project, not
production software (see [Limitations](#limitations)).

## Features

- **Decoding with viem.** `Transfer` (ERC-721) and `TransferSingle` (ERC-1155) logs are decoded
  with `decodeEventLog` / `parseAbi`. ERC-20 `Transfer` logs share topic0 with ERC-721 and are
  explicitly skipped, as are malformed logs.
- **Small chain interface.** `ChainClient` is three calls: `getBlockNumber`, `getBlock` (number,
  hash, parentHash) and `getLogs`. A viem-backed implementation wraps any `PublicClient`; a
  deterministic `SimulatedChain` drives the tests and can produce reorgs on demand.
- **Batched, resumable cursor.** Each step reads at most `batchSize` blocks and commits the
  transfers, ownership changes, metadata jobs and the cursor in one transaction. Kill the
  process at any point and a new indexer resumes from the cursor.
- **Confirmation depth.** Data within `confirmations` blocks of the head is stored as
  `tentative`; it becomes `final` once deep enough. Final data is never rolled back.
- **Reorg handling.** Every advance checks that the next block's `parentHash` matches the stored
  cursor hash (and idle polls re-check the tip). On mismatch the indexer walks back comparing
  stored and canonical hashes to the common ancestor, rolls back orphaned transfers, recomputes
  ownership of the affected tokens, and re-indexes the new branch. A reorg deeper than the
  window raises `ReorgBeyondFinalityError` instead of silently rewriting final data.
- **Idempotent writes.** Transfers are keyed by `(chainId, txHash, logIndex)`, so replaying a
  range, or two indexers racing on the same range, stores each transfer once.
- **Derived ownership.** A holdings table (owner, balance, `tentative`/`final`) covers both
  standards: an ERC-721 transfer is treated as an ERC-1155 transfer of amount 1.
- **Metadata pipeline.** The first time a token is seen, a job is enqueued in the same commit.
  Workers lease jobs, read `tokenURI` / `uri` (with ERC-1155 `{id}` substitution), resolve
  `ipfs://`, `ar://` and `data:` URIs, fetch the JSON and image with per-step timeouts, retry
  transient failures with exponential backoff and jitter, and dead-letter permanent failures.
  Images are stored content-addressed by sha256.
- **Two storage adapters.** PostgreSQL (tested against in-process PGlite) and in-memory. Both run
  the same conformance suite.

## Architecture

```mermaid
flowchart LR
  subgraph Chain
    RPC[(JSON-RPC node)]
    SIM[SimulatedChain]
  end
  CC[ChainClient]
  RPC --> CC
  SIM --> CC

  subgraph Indexer["Indexer.step()"]
    H[fetch headers + check parentHash]
    L[getLogs + decode]
    R[walk back to common ancestor]
  end
  CC --> H --> L
  H -- mismatch --> R

  subgraph Store["IndexerStore (Postgres / memory)"]
    T[(transfers)]
    O[(holdings)]
    B[(block hashes)]
    C[(cursor)]
    J[(metadata jobs)]
  end
  L -- one transaction --> T & O & B & C & J
  R -- rollbackTo --> T & O & B & C

  subgraph Worker["MetadataWorker"]
    U[tokenURI + resolve ipfs/ar/data]
    F[MetadataFetcher with timeout]
    M[MediaStore sha256]
  end
  J -- lease --> U --> F --> M
  F -- retry / dead-letter --> J
```

One indexer step:

1. Read the head and the stored cursor. If caught up, re-check that the cursor block is still
   canonical and advance finality.
2. Fetch headers for both ends of the batch and for every block inside the reorg window.
3. If the first header's `parentHash` differs from the cursor hash, walk back to the common
   ancestor and roll back. The next step re-indexes from there.
4. Check that fetched headers link to each other and that every log's `blockHash` matches its
   header. A mismatch means the chain moved mid-read: nothing is written and the step is retried.
5. Commit blocks, transfers, recomputed holdings, new metadata jobs and the cursor atomically.

## Design decisions and trade-offs

**Recompute ownership from transfers instead of applying deltas.** After a commit or rollback,
holdings for each touched token are rebuilt from that token's stored transfers. Deltas would be
cheaper per event, but they make rollback and replay error-prone (every undo must exactly mirror
its do). Recomputing is obviously correct and costs O(transfers per token), which is small for
NFTs. A token with a very long history (a busy ERC-1155 id) would make this slower.

**Only fetch headers that can still reorg.** Blocks already below `head - confirmations` when
first read are final on arrival, so the indexer fetches only the batch ends for them, not every
header. During a backfill that is two `getBlock` calls per batch instead of `batchSize`. The
cost: block hashes are kept only for the reorg window (older ones are pruned), so a reorg deeper
than `confirmations` cannot be repaired automatically. It is detected and raised instead.

**Stop on reorgs past finality.** Rolling back data the system has already reported as final
would break whatever consumed it. Throwing `ReorgBeyondFinalityError` and halting is louder but
safer. The fix is to pick `confirmations` to suit the chain.

**Metadata is a separate queue, not part of indexing.** The indexer only inserts a pending job
(`ON CONFLICT DO NOTHING`) in the same commit as the transfer. Workers lease jobs with a token
and expiry, so a crashed worker's job is picked up again; a worker whose lease expired cannot
overwrite the new holder's result. Never-attempted jobs for tokens that existed only on an
orphaned branch are dropped during rollback.

**Classify failures instead of retrying everything.** Timeouts, network errors, 408/425/429 and
5xx are retried with backoff; 404s, invalid JSON, unsupported URI schemes and contract reverts
with revert data are dead-lettered on the first attempt, with the last error kept on the job.

**Content-addressed media.** Images are stored by sha256 via a `MediaStore` interface. The local
filesystem implementation writes to a temp file and renames, so a crash never leaves a truncated
blob at a content address and concurrent writers of the same image are safe.

## Quick start

```bash
npm install
npm run demo     # simulated chain: index, reorg, finality, metadata (no network)
```

Using it against a real node (see [`examples/live.ts`](./examples/live.ts)):

```ts
import { createPublicClient, http } from 'viem';
import {
  Indexer,
  MetadataWorker,
  PostgresStore,
  pgPoolDatabase,
  ViemChainClient,
  ViemTokenUriReader,
  HttpMetadataFetcher,
  LocalFsMediaStore,
} from 'chain-indexer';
import pg from 'pg';

const store = new PostgresStore({ db: pgPoolDatabase(new pg.Pool()) });
await store.init();

const rpc = createPublicClient({ transport: http(process.env.RPC_URL) });
const indexer = new Indexer({
  client: new ViemChainClient(rpc, { chainId: 1 }),
  store,
  contracts: [{ address: '0x...', standard: 'erc721' }],
  startBlock: 19_000_000n,
  confirmations: 12,
  batchSize: 500,
});
const worker = new MetadataWorker({
  store,
  tokenUris: new ViemTokenUriReader(rpc),
  fetcher: new HttpMetadataFetcher(),
  media: new LocalFsMediaStore('./media'),
});

await Promise.all([indexer.run(), worker.run()]);
```

`pg` is not a dependency: `pgPoolDatabase` accepts anything shaped like a `pg.Pool`.

## Running tests

```bash
npm test          # vitest, no network, no database server
npm run lint      # eslint (strict type-checked) + prettier
npm run typecheck
npm run build     # tsup, ESM + CJS + .d.ts
```

The suite has 94 tests. The PostgreSQL adapter runs against
[PGlite](https://github.com/electric-sql/pglite) in-process. What they cover:

- Store conformance (run against both adapters): atomic commits (a failure injected after each
  internal stage leaves nothing behind), replay idempotency, finality transitions, block-hash
  pruning, ERC-1155 balances, rollback and the finality guard, job leasing, lease expiry,
  stale-lease rejection, retry scheduling and dead-lettering.
- Indexer (against both adapters): simple indexing, batching and RPC call counts, tentative to
  final transitions, one-block and multi-block reorgs with ownership corrected, reorg onto a
  shorter chain, reorg past the start block, reorg beyond finality, a reorg that happens between
  reading headers and logs, crash and resume matching an uninterrupted run, two indexers racing
  on the same range, and indexing finishing while every metadata job is still pending.
- Metadata: IPFS / Arweave / data: URI resolution, `{id}` substitution, HTTP failure
  classification, size limits, backoff schedule, retry then success, dead-letter after
  `maxAttempts`, permanent failures, timeouts on hung requests and hung `tokenURI` reads, crashed
  worker recovery, and content-addressed media storage including concurrent writers.
- viem adapters, with a fake EIP-1193 transport: header and log mapping, removed/pending logs,
  `tokenURI` reads, revert vs. outage classification.

## Project layout

```
src/
  indexer.ts               Indexer: batching, finality, reorg walk-back, run loop
  decode.ts                viem-based log decoding (ERC-721, ERC-1155)
  chain/
    client.ts              ChainClient interface
    viem.ts                ViemChainClient
    simulated.ts           SimulatedChain (deterministic, reorgs on demand)
  storage/
    store.ts               IndexerStore interface and job types
    derive.ts              holdings derivation shared by the adapters
    memory.ts              MemoryStore
    postgres/              PostgresStore and schema
  metadata/
    worker.ts              MetadataWorker: leasing, timeouts, backoff, dead letters
    uri.ts                 ipfs:// / ar:// / data: resolution, {id} substitution
    fetcher.ts             MetadataFetcher interface + HttpMetadataFetcher
    token-uri.ts           TokenUriReader + ViemTokenUriReader
    media.ts               MediaStore, LocalFsMediaStore, MemoryMediaStore
test/                      vitest suites, conformance suite, PGlite helper
examples/                  simulated reorg demo, live RPC example
```

## Limitations

- **ERC-1155 `TransferBatch` is not indexed.** One log produces many transfers, which needs a
  sub-index in the idempotency key. Only `TransferSingle` is handled.
- **One indexer per chain at a time is the intended setup.** Concurrent indexers on the same
  chain are safe for writes (idempotent upserts, row lock on the cursor in Postgres) but do
  duplicate RPC work. There is no leader election.
- **No adaptive `getLogs` range.** Providers cap log ranges and result counts differently;
  `batchSize` is fixed and must be chosen to fit the provider.
- **Ownership is recomputed per touched token.** Fine for NFTs; slow for a token id with a very
  large transfer history.
- **Indexing from a later `startBlock` sees partial history.** Holders whose receipt happened
  before the start block are not known; the derivation drops the resulting negative balances
  rather than guessing.
- **The memory store copies its state on each write** to get all-or-nothing behaviour. It is for
  tests, demos and small tools.
- **Not tested against a live node or a real PostgreSQL server in CI.** The PostgreSQL code is
  exercised through PGlite, which is a single connection, so `SKIP LOCKED` contention between
  workers is not exercised.
- **No HTTP API or metrics.** Consumers query the store directly.

## License

[MIT](./LICENSE)
