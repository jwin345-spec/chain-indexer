import { ChainIndexerError } from '../errors.js';

export interface MetadataErrorOptions extends ErrorOptions {
  /** False when retrying cannot help (404, bad JSON, unsupported URI). */
  readonly retryable: boolean;
  readonly status?: number;
}

/** A failure while loading token metadata or media. */
export class MetadataError extends ChainIndexerError {
  readonly retryable: boolean;
  readonly status: number | undefined;

  constructor(message: string, options: MetadataErrorOptions) {
    super(message, options);
    this.retryable = options.retryable;
    this.status = options.status;
  }
}

/** Raised when a step of a metadata job exceeds its time budget. Retryable. */
export class MetadataTimeoutError extends MetadataError {
  constructor(what: string, ms: number) {
    super(`${what} timed out after ${ms}ms`, { retryable: true });
  }
}

/** Whether a failed attempt is worth retrying. Unknown errors are assumed transient. */
export function isRetryable(error: unknown): boolean {
  return error instanceof MetadataError ? error.retryable : true;
}

/** HTTP statuses where a later attempt may succeed. */
export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}
