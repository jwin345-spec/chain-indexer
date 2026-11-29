import { LeaseLostError } from '../errors.js';
import { sleep } from '../internal/sleep.js';
import type { IndexerStore, MetadataJob, MetadataResult, StoredMedia } from '../storage/store.js';
import { MetadataError, MetadataTimeoutError, isRetryable } from './errors.js';
import type { FetchedResource, MetadataFetcher } from './fetcher.js';
import type { MediaStore } from './media.js';
import type { TokenUriReader } from './token-uri.js';
import { decodeDataUri, resolveUri, substituteTokenId, type GatewayOptions } from './uri.js';

export interface BackoffOptions {
  /** Delay before the second attempt. Default 1s. */
  readonly baseMs?: number;
  /** Cap on any single delay. Default 10 minutes. */
  readonly maxMs?: number;
}

export interface MetadataWorkerOptions {
  readonly store: IndexerStore;
  readonly tokenUris: TokenUriReader;
  readonly fetcher: MetadataFetcher;
  readonly media: MediaStore;
  readonly gateways?: GatewayOptions;
  /** Attempts before a job is dead-lettered. Default 5. */
  readonly maxAttempts?: number;
  /** Budget for each network step (token URI read, JSON fetch, media fetch). Default 15s. */
  readonly timeoutMs?: number;
  /** How long a claimed job stays leased. Should exceed a job's worst case. Default 2 min. */
  readonly leaseMs?: number;
  /** Jobs processed in parallel per `runOnce`. Default 4. */
  readonly concurrency?: number;
  readonly backoff?: BackoffOptions;
  /** Skip downloading media (store only the JSON). Default false. */
  readonly skipMedia?: boolean;
  /** Injected for tests. */
  readonly now?: () => number;
  readonly random?: () => number;
}

export interface RunOnceSummary {
  readonly claimed: number;
  readonly succeeded: number;
  readonly retried: number;
  readonly deadLettered: number;
  /** Jobs whose lease expired mid-flight and were taken over by another worker. */
  readonly leaseLost: number;
}

type Outcome = 'succeeded' | 'retried' | 'deadLettered' | 'leaseLost';

/**
 * Fetches metadata for tokens the indexer has seen. It reads only the job
 * queue, never the indexer's cursor, so a slow or failing gateway cannot
 * hold up indexing.
 *
 * Each job: read the token URI from the contract, resolve it (`ipfs://`,
 * `ar://`, `data:`, `{id}` substitution), fetch and parse the JSON, then
 * fetch the `image` and store it content-addressed. Every network step has
 * a timeout. Retryable failures back off exponentially with jitter; permanent
 * ones (404, invalid JSON, unsupported URI) and jobs out of attempts are
 * dead-lettered with the last error kept for inspection.
 */
export class MetadataWorker {
  private readonly store: IndexerStore;
  private readonly tokenUris: TokenUriReader;
  private readonly fetcher: MetadataFetcher;
  private readonly media: MediaStore;
  private readonly gateways: GatewayOptions;
  private readonly maxAttempts: number;
  private readonly timeoutMs: number;
  private readonly leaseMs: number;
  private readonly concurrency: number;
  private readonly baseMs: number;
  private readonly maxMs: number;
  private readonly skipMedia: boolean;
  private readonly now: () => number;
  private readonly random: () => number;

  constructor(options: MetadataWorkerOptions) {
    this.store = options.store;
    this.tokenUris = options.tokenUris;
    this.fetcher = options.fetcher;
    this.media = options.media;
    this.gateways = options.gateways ?? {};
    this.maxAttempts = options.maxAttempts ?? 5;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.leaseMs = options.leaseMs ?? 120_000;
    this.concurrency = options.concurrency ?? 4;
    this.baseMs = options.backoff?.baseMs ?? 1_000;
    this.maxMs = options.backoff?.maxMs ?? 600_000;
    this.skipMedia = options.skipMedia ?? false;
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
  }

  /** Delay before attempt `attempt + 1`: exponential, capped, with "equal jitter". */
  backoffDelay(attempt: number): number {
    const ceiling = Math.min(this.maxMs, this.baseMs * 2 ** Math.max(0, attempt - 1));
    return Math.round(ceiling / 2 + (this.random() * ceiling) / 2);
  }

  /** Claims up to `concurrency` due jobs and processes them in parallel. */
  async runOnce(): Promise<RunOnceSummary> {
    const jobs = await this.store.claimMetadataJobs({
      limit: this.concurrency,
      now: this.now(),
      leaseMs: this.leaseMs,
    });
    const outcomes = await Promise.all(jobs.map((job) => this.process(job)));
    const count = (o: Outcome): number => outcomes.filter((x) => x === o).length;
    return {
      claimed: jobs.length,
      succeeded: count('succeeded'),
      retried: count('retried'),
      deadLettered: count('deadLettered'),
      leaseLost: count('leaseLost'),
    };
  }

  /** Loops `runOnce` until `signal` aborts, sleeping when there is nothing due. */
  async run(options: { signal?: AbortSignal; idleMs?: number } = {}): Promise<void> {
    while (!options.signal?.aborted) {
      const summary = await this.runOnce();
      if (summary.claimed === 0) await sleep(options.idleMs ?? 1_000, options.signal);
    }
  }

  private async process(job: MetadataJob): Promise<Outcome> {
    const lease = job.leaseToken ?? '';
    try {
      // A job re-claimed after its lease expired may have used up its attempts
      // in workers that died without recording a failure.
      if (job.attempts > this.maxAttempts) {
        throw new MetadataError(`gave up after ${this.maxAttempts} attempts (lease expired)`, {
          retryable: false,
        });
      }
      const result = await this.fetchMetadata(job);
      await this.store.completeMetadataJob(job, lease, result, this.now());
      return 'succeeded';
    } catch (error) {
      if (error instanceof LeaseLostError) return 'leaseLost';
      const dead = !isRetryable(error) || job.attempts >= this.maxAttempts;
      const now = this.now();
      try {
        await this.store.failMetadataJob(job, lease, {
          error: error instanceof Error ? error.message : String(error),
          retryAt: dead ? null : now + this.backoffDelay(job.attempts),
          now,
        });
      } catch (failError) {
        if (failError instanceof LeaseLostError) return 'leaseLost';
        throw failError;
      }
      return dead ? 'deadLettered' : 'retried';
    }
  }

  private async fetchMetadata(job: MetadataJob): Promise<MetadataResult> {
    let tokenUri = await this.withTimeout('token URI read', () =>
      this.tokenUris.tokenUri({
        contract: job.contract,
        tokenId: job.tokenId,
        standard: job.standard,
      }),
    );
    if (job.standard === 'erc1155') tokenUri = substituteTokenId(tokenUri, job.tokenId);

    const document = await this.load(tokenUri, 'metadata');
    const metadata = parseMetadata(document.body);

    let media: StoredMedia | null = null;
    const image = pickImage(metadata);
    if (image !== null && !this.skipMedia) {
      const imageUri = job.standard === 'erc1155' ? substituteTokenId(image, job.tokenId) : image;
      const resource = await this.load(imageUri, 'media');
      const put = await this.media.put(resource.body);
      media = {
        sha256: put.sha256,
        size: put.size,
        contentType: resource.contentType,
        sourceUri: imageUri.startsWith('data:') ? 'data:' : imageUri,
      };
    }
    return { tokenUri, metadata, media };
  }

  private async load(uri: string, what: string): Promise<FetchedResource> {
    if (uri.trim().startsWith('data:')) return decodeDataUri(uri.trim());
    const url = resolveUri(uri, this.gateways);
    return this.withTimeout(`${what} fetch`, (signal) => this.fetcher.fetch(url, { signal }));
  }

  /**
   * Runs `fn` with an abort signal and rejects with a retryable timeout error
   * after `timeoutMs`, even if `fn` ignores the signal.
   */
  private withTimeout<T>(what: string, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        controller.abort();
        reject(new MetadataTimeoutError(what, this.timeoutMs));
      }, this.timeoutMs);
      fn(controller.signal).then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error: unknown) => {
          clearTimeout(timer);
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });
  }
}

function parseMetadata(body: Uint8Array): Record<string, unknown> {
  let parsed: unknown;
  try {
    // Strip a UTF-8 BOM, which some pinning services prepend.
    parsed = JSON.parse(new TextDecoder().decode(body).replace(/^﻿/, ''));
  } catch (error) {
    throw new MetadataError('metadata is not valid JSON', { retryable: false, cause: error });
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new MetadataError('metadata JSON is not an object', { retryable: false });
  }
  return parsed as Record<string, unknown>;
}

function pickImage(metadata: Record<string, unknown>): string | null {
  for (const key of ['image', 'image_url']) {
    const value = metadata[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return null;
}
