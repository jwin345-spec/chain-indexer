import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HttpMetadataFetcher, LocalFsMediaStore, MetadataError, sha256Hex } from '../src/index.js';

const signal = new AbortController().signal;

function fetcherReturning(response: Response | Error) {
  return new HttpMetadataFetcher({
    maxBytes: 16,
    fetch: () => (response instanceof Error ? Promise.reject(response) : Promise.resolve(response)),
  });
}

async function failure(promise: Promise<unknown>): Promise<MetadataError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof MetadataError) return error;
    throw error;
  }
  throw new Error('expected a MetadataError');
}

describe('HttpMetadataFetcher', () => {
  it('returns the body and the bare content type', async () => {
    const res = await fetcherReturning(
      new Response('{"a":1}', { headers: { 'content-type': 'application/json; charset=utf-8' } }),
    ).fetch('https://x/1', { signal });
    expect(res.contentType).toBe('application/json');
    expect(new TextDecoder().decode(res.body)).toBe('{"a":1}');
  });

  it('classifies HTTP and network failures', async () => {
    const cases: [Response | Error, boolean][] = [
      [new Response('', { status: 404 }), false],
      [new Response('', { status: 403 }), false],
      [new Response('', { status: 429 }), true],
      [new Response('', { status: 503 }), true],
      [new TypeError('fetch failed'), true],
    ];
    for (const [response, retryable] of cases) {
      const error = await failure(fetcherReturning(response).fetch('https://x/1', { signal }));
      expect(error.retryable, error.message).toBe(retryable);
    }
  });

  it('rejects oversized bodies permanently, by header or by actual size', async () => {
    const declared = await failure(
      fetcherReturning(new Response('x', { headers: { 'content-length': '999' } })).fetch(
        'https://x/1',
        { signal },
      ),
    );
    expect(declared.retryable).toBe(false);
    const actual = await failure(
      fetcherReturning(new Response('x'.repeat(17))).fetch('https://x/1', { signal }),
    );
    expect(actual.message).toMatch(/exceeds 16 bytes/);
  });
});

describe('LocalFsMediaStore', () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('stores bytes under their sha256 and deduplicates identical content', async () => {
    dir = await mkdtemp(join(tmpdir(), 'chain-indexer-media-'));
    const store = new LocalFsMediaStore(dir);
    const bytes = new TextEncoder().encode('<svg>cat</svg>');

    const first = await store.put(bytes);
    expect(first).toEqual({ sha256: sha256Hex(bytes), size: bytes.byteLength, created: true });
    expect(store.pathFor(first.sha256)).toContain(
      join(first.sha256.slice(0, 2), first.sha256.slice(2, 4)),
    );
    expect((await store.put(bytes)).created).toBe(false);
    expect(await store.get(first.sha256)).toEqual(bytes);
    expect(await store.get('0'.repeat(64))).toBeNull();
  });

  it('survives concurrent writers of the same blob without leaving temp files', async () => {
    dir = await mkdtemp(join(tmpdir(), 'chain-indexer-media-'));
    const store = new LocalFsMediaStore(dir);
    const bytes = new Uint8Array(4096).fill(7);
    const results = await Promise.all(Array.from({ length: 8 }, () => store.put(bytes)));
    expect(new Set(results.map((r) => r.sha256)).size).toBe(1);
    const hash = results[0]!.sha256;
    const files = await readdir(join(dir, hash.slice(0, 2), hash.slice(2, 4)));
    expect(files).toEqual([hash]);
    expect(() => store.pathFor('../../etc/passwd')).toThrow(RangeError);
  });
});
