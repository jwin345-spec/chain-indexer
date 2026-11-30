import {
  createPublicClient,
  custom,
  encodeAbiParameters,
  encodeErrorResult,
  encodeEventTopics,
  encodeFunctionResult,
  numberToHex,
  parseAbi,
  parseAbiParameters,
  type Hex,
} from 'viem';
import { describe, expect, it } from 'vitest';
import {
  ERC721_ABI,
  MetadataError,
  ViemChainClient,
  ViemTokenUriReader,
  decodeTransfer,
  type RawLog,
} from '../src/index.js';
import { ALICE, NFT, ZERO } from './helpers/fixtures.js';

const hash = (n: number): Hex => `0x${n.toString(16).padStart(64, '0')}`;

const transferLog = (overrides: Partial<RawLog> = {}): RawLog => ({
  address: NFT,
  topics: encodeEventTopics({
    abi: ERC721_ABI,
    eventName: 'Transfer',
    args: { from: ZERO, to: ALICE, tokenId: 42n },
  }) as Hex[],
  data: '0x',
  blockNumber: 5n,
  blockHash: hash(5),
  transactionHash: hash(99),
  logIndex: 3,
  ...overrides,
});

describe('decodeTransfer', () => {
  it('decodes an ERC-721 Transfer', () => {
    expect(decodeTransfer(transferLog(), 1, 'erc721')).toEqual({
      chainId: 1,
      standard: 'erc721',
      contract: NFT,
      tokenId: 42n,
      from: ZERO,
      to: ALICE,
      amount: 1n,
      blockNumber: 5n,
      blockHash: hash(5),
      txHash: hash(99),
      logIndex: 3,
    });
  });

  it('returns null for wrong events, ERC-20 shaped logs and malformed data', () => {
    const erc20 = transferLog({
      topics: transferLog().topics.slice(0, 3),
      data: encodeAbiParameters(parseAbiParameters('uint256'), [10n]),
    });
    expect(decodeTransfer(erc20, 1, 'erc721')).toBeNull();
    expect(decodeTransfer(transferLog(), 1, 'erc1155')).toBeNull();
    expect(decodeTransfer(transferLog({ topics: [hash(1)] }), 1, 'erc721')).toBeNull();
    const truncated = transferLog({ topics: [...transferLog().topics.slice(0, 3), '0x01'] });
    expect(decodeTransfer(truncated, 1, 'erc721')).toBeNull();
  });
});

type Rpc = (method: string, params: unknown[]) => unknown;

function clientFor(rpc: Rpc) {
  return createPublicClient({
    transport: custom(
      {
        request: ({ method, params }: { method: string; params: unknown[] }) =>
          Promise.resolve().then(() => rpc(method, params)),
      },
      { retryCount: 0 },
    ),
  });
}

describe('ViemChainClient', () => {
  const rpcBlock = (n: number) => ({
    number: numberToHex(n),
    hash: hash(n + 1000),
    parentHash: hash(n + 999),
    timestamp: '0x1',
    transactions: [],
  });

  it('maps block numbers, headers and logs, dropping removed and pending logs', async () => {
    const calls: [string, unknown[]][] = [];
    const rpcLog = (extra: object) => ({
      address: NFT.toLowerCase(),
      topics: transferLog().topics,
      data: '0x',
      blockNumber: '0x5',
      blockHash: hash(5),
      transactionHash: hash(99),
      transactionIndex: '0x0',
      logIndex: '0x3',
      removed: false,
      ...extra,
    });
    const client = new ViemChainClient(
      clientFor((method, params) => {
        calls.push([method, params]);
        if (method === 'eth_blockNumber') return '0x10';
        if (method === 'eth_getBlockByNumber') return params[0] === '0x63' ? null : rpcBlock(5);
        if (method === 'eth_getLogs') {
          return [
            rpcLog({}),
            rpcLog({ removed: true }),
            rpcLog({ blockHash: null, blockNumber: null }),
          ];
        }
        throw new Error(`unexpected ${method}`);
      }),
      { chainId: 1 },
    );

    expect(await client.getBlockNumber()).toBe(16n);
    expect(await client.getBlock(5n)).toEqual({
      number: 5n,
      hash: hash(1005),
      parentHash: hash(1004),
    });
    expect(await client.getBlock(99n)).toBeNull();

    const logs = await client.getLogs({ fromBlock: 1n, toBlock: 5n, addresses: [NFT] });
    expect(logs).toHaveLength(1);
    expect(decodeTransfer(logs[0]!, 1, 'erc721')).toMatchObject({ tokenId: 42n, logIndex: 3 });
    expect(calls.find(([m]) => m === 'eth_getLogs')?.[1]).toMatchObject([
      { address: [NFT], fromBlock: '0x1', toBlock: '0x5' },
    ]);
    expect(await client.getLogs({ fromBlock: 1n, toBlock: 5n, addresses: [] })).toEqual([]);
  });
});

describe('ViemTokenUriReader', () => {
  const abi = parseAbi([
    'function tokenURI(uint256) view returns (string)',
    'error Nonexistent(uint256 tokenId)',
  ]);

  it('calls tokenURI and returns the decoded string', async () => {
    const reader = new ViemTokenUriReader(
      clientFor((method) => {
        if (method !== 'eth_call') throw new Error(method);
        return encodeFunctionResult({ abi, functionName: 'tokenURI', result: 'ipfs://cid/1' });
      }),
    );
    expect(await reader.tokenUri({ contract: NFT, tokenId: 1n, standard: 'erc721' })).toBe(
      'ipfs://cid/1',
    );
  });

  it('treats a revert as permanent and an RPC outage as retryable', async () => {
    const revertData = encodeErrorResult({
      abi,
      errorName: 'Nonexistent',
      args: [1n],
    });
    const reverting = new ViemTokenUriReader(
      clientFor(() => {
        throw Object.assign(new Error('execution reverted'), { code: 3, data: revertData });
      }),
    );
    const down = new ViemTokenUriReader(
      clientFor(() => {
        throw Object.assign(new Error('upstream unavailable'), { code: -32603 });
      }),
    );
    const request = { contract: NFT, tokenId: 1n, standard: 'erc721' as const };

    const reverted = await reverting.tokenUri(request).catch((e: unknown) => e);
    expect(reverted).toBeInstanceOf(MetadataError);
    expect((reverted as MetadataError).retryable).toBe(false);

    const outage = await down.tokenUri(request).catch((e: unknown) => e);
    expect(outage).toBeInstanceOf(MetadataError);
    expect((outage as MetadataError).retryable).toBe(true);
  });
});
