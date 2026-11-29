import { MetadataError, isRetryableStatus } from './errors.js';

export interface FetchedResource {
  readonly contentType: string;
  readonly body: Uint8Array;
}

/** Loads an `http(s)` URL. The worker resolves `ipfs://` and friends before calling it. */
export interface MetadataFetcher {
  fetch(url: string, options: { readonly signal: AbortSignal }): Promise<FetchedResource>;
}

export interface HttpMetadataFetcherOptions {
  /** Responses larger than this are rejected (permanently). Default 10 MiB. */
  readonly maxBytes?: number;
  /** Injected for tests. Defaults to the global `fetch`. */
  readonly fetch?: typeof globalThis.fetch;
  readonly userAgent?: string;
}

/**
 * `MetadataFetcher` over the WHATWG `fetch`. It classifies failures so the
 * worker knows what to retry: network errors, timeouts, 408/425/429 and 5xx
 * are retryable, other 4xx and oversized bodies are not.
 */
export class HttpMetadataFetcher implements MetadataFetcher {
  private readonly maxBytes: number;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly userAgent: string;

  constructor(options: HttpMetadataFetcherOptions = {}) {
    this.maxBytes = options.maxBytes ?? 10 * 1024 * 1024;
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.userAgent = options.userAgent ?? 'chain-indexer';
  }

  async fetch(url: string, options: { readonly signal: AbortSignal }): Promise<FetchedResource> {
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        signal: options.signal,
        redirect: 'follow',
        headers: { 'user-agent': this.userAgent },
      });
    } catch (error) {
      throw new MetadataError(`request to ${url} failed: ${describe(error)}`, {
        retryable: true,
        cause: error,
      });
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new MetadataError(`GET ${url} returned ${response.status}`, {
        retryable: isRetryableStatus(response.status),
        status: response.status,
      });
    }

    const declared = Number(response.headers.get('content-length') ?? NaN);
    if (declared > this.maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw this.tooLarge(url);
    }

    let body: Uint8Array;
    try {
      body = new Uint8Array(await response.arrayBuffer());
    } catch (error) {
      throw new MetadataError(`reading ${url} failed: ${describe(error)}`, {
        retryable: true,
        cause: error,
      });
    }
    if (body.byteLength > this.maxBytes) throw this.tooLarge(url);

    const contentType = response.headers.get('content-type') ?? 'application/octet-stream';
    return { contentType: contentType.split(';')[0]?.trim() ?? contentType, body };
  }

  private tooLarge(url: string): MetadataError {
    return new MetadataError(`${url} exceeds ${this.maxBytes} bytes`, { retryable: false });
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
