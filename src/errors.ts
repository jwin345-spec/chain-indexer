/** Base class so callers can catch everything this package throws on purpose. */
export class ChainIndexerError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

/**
 * The chain disagrees with a block the indexer already marked final. Rolling
 * back would rewrite data consumers were told is permanent, so the indexer
 * stops and asks for a human instead. Raise `confirmations` if this happens.
 */
export class ReorgBeyondFinalityError extends ChainIndexerError {
  constructor(
    readonly chainId: number,
    readonly blockNumber: bigint,
    readonly finalizedThrough: bigint,
  ) {
    super(
      `chain ${chainId}: reorg reaches block ${blockNumber}, at or below finalized block ${finalizedThrough}`,
    );
  }
}

/**
 * The node returned data that does not line up (a header whose parent is not
 * the previous header, or a log whose block hash does not match the header).
 * This usually means the chain moved while a batch was being read. Nothing
 * is stored, and the next step retries the same range.
 */
export class InconsistentChainDataError extends ChainIndexerError {}

/** A stored row was written by a lease holder that no longer owns it. */
export class LeaseLostError extends ChainIndexerError {}
