/**
 * Runs the indexer against the simulated chain, forces a reorg, and shows
 * ownership being corrected. Then runs the metadata worker with an in-memory
 * fetcher. No network access.
 *
 *   npm run demo
 */
import { getAddress } from 'viem';
import {
  Indexer,
  MemoryMediaStore,
  MemoryStore,
  MetadataWorker,
  SimulatedChain,
  ZERO_ADDRESS,
  type MetadataFetcher,
} from '../src/index.js';

const NFT = getAddress('0x1111111111111111111111111111111111111111');
const alice = getAddress('0xa11ce00000000000000000000000000000000001');
const bob = getAddress('0xb0b0000000000000000000000000000000000002');
const carol = getAddress('0xca20100000000000000000000000000000000003');
const names = new Map([
  [alice, 'alice'],
  [bob, 'bob'],
  [carol, 'carol'],
]);

const chain = new SimulatedChain({ chainId: 1 });
const store = new MemoryStore();
const indexer = new Indexer({
  client: chain,
  store,
  contracts: [{ address: NFT, standard: 'erc721' }],
  startBlock: 1n,
  confirmations: 3,
  batchSize: 2,
});

async function show(label: string): Promise<void> {
  const holdings = await store.listHoldings(1);
  const cursor = await store.getCursor(1);
  console.log(
    `\n${label} (cursor ${cursor?.blockNumber}, final through ${cursor?.finalizedThrough})`,
  );
  for (const h of holdings) {
    console.log(`  token #${h.tokenId} -> ${names.get(h.owner) ?? h.owner} [${h.status}]`);
  }
}

chain.mine([{ standard: 'erc721', contract: NFT, from: ZERO_ADDRESS, to: alice, tokenId: 1n }]);
chain.mine([{ standard: 'erc721', contract: NFT, from: ZERO_ADDRESS, to: alice, tokenId: 2n }]);
chain.mine([{ standard: 'erc721', contract: NFT, from: alice, to: bob, tokenId: 1n }]);
for (const step of await indexer.syncToHead()) console.log('step', step.kind);
await show('Before the reorg');

console.log('\nReorg: block 3 is replaced; token 1 goes to carol instead of bob.');
chain.reorg(1, [[{ standard: 'erc721', contract: NFT, from: alice, to: carol, tokenId: 1n }], []]);
for (const step of await indexer.syncToHead()) {
  console.log('step', step.kind, step.kind === 'reorg' ? `ancestor ${step.commonAncestor}` : '');
}
await show('After the reorg');

chain.mineEmpty(3);
await indexer.syncToHead();
await show('Three blocks later');

const fetcher: MetadataFetcher = {
  fetch: (url) =>
    Promise.resolve({
      contentType: 'application/json',
      body: new TextEncoder().encode(JSON.stringify({ name: `Demo token from ${url}` })),
    }),
};
const worker = new MetadataWorker({
  store,
  fetcher,
  media: new MemoryMediaStore(),
  tokenUris: { tokenUri: ({ tokenId }) => Promise.resolve(`ipfs://QmDemo/${tokenId}.json`) },
});
console.log('\nMetadata worker:', await worker.runOnce());
for (const job of await store.listMetadataJobs()) {
  console.log(`  token #${job.tokenId}: ${job.state}`, job.result?.metadata);
}
