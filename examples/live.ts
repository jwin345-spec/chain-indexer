/**
 * Indexes a real ERC-721 contract over JSON-RPC and fetches its metadata to
 * ./.media. Needs network access, so it is not run in CI.
 *
 *   RPC_URL=https://... CONTRACT=0x... START_BLOCK=19000000 npx tsx examples/live.ts
 */
import { createPublicClient, getAddress, http } from 'viem';
import {
  HttpMetadataFetcher,
  Indexer,
  LocalFsMediaStore,
  MemoryStore,
  MetadataWorker,
  ViemChainClient,
  ViemTokenUriReader,
} from '../src/index.js';

const { RPC_URL, CONTRACT, START_BLOCK, CHAIN_ID = '1' } = process.env;
if (!RPC_URL || !CONTRACT || !START_BLOCK) {
  console.error('Set RPC_URL, CONTRACT and START_BLOCK.');
  process.exit(1);
}

const publicClient = createPublicClient({ transport: http(RPC_URL) });
const store = new MemoryStore();
const indexer = new Indexer({
  client: new ViemChainClient(publicClient, { chainId: Number(CHAIN_ID) }),
  store,
  contracts: [{ address: getAddress(CONTRACT), standard: 'erc721' }],
  startBlock: BigInt(START_BLOCK),
  confirmations: 12,
  batchSize: 500,
});
const worker = new MetadataWorker({
  store,
  tokenUris: new ViemTokenUriReader(publicClient),
  fetcher: new HttpMetadataFetcher(),
  media: new LocalFsMediaStore('.media'),
});

const controller = new AbortController();
process.on('SIGINT', () => {
  controller.abort();
});

// Indexing and metadata run independently: a slow gateway never holds up the cursor.
await Promise.all([
  indexer.run({
    signal: controller.signal,
    onStep: (step) => {
      console.log(new Date().toISOString(), step);
    },
    onError: (error) => {
      console.error('indexer step failed:', error);
    },
  }),
  worker.run({ signal: controller.signal }),
]);
