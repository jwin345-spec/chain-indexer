import { BaseError, ContractFunctionRevertedError, parseAbi, type PublicClient } from 'viem';
import type { Address, TokenStandard } from '../types.js';
import { MetadataError } from './errors.js';

export interface TokenUriRequest {
  readonly contract: Address;
  readonly tokenId: bigint;
  readonly standard: TokenStandard;
}

/** Reads a token's metadata URI (ERC-721 `tokenURI`, ERC-1155 `uri`). */
export interface TokenUriReader {
  tokenUri(request: TokenUriRequest): Promise<string>;
}

const METADATA_ABI = parseAbi([
  'function tokenURI(uint256 tokenId) view returns (string)',
  'function uri(uint256 id) view returns (string)',
]);

/** `TokenUriReader` that calls the contract through a viem `PublicClient`. */
export class ViemTokenUriReader implements TokenUriReader {
  constructor(private readonly client: PublicClient) {}

  async tokenUri(request: TokenUriRequest): Promise<string> {
    try {
      return await this.client.readContract({
        address: request.contract,
        abi: METADATA_ABI,
        functionName: request.standard === 'erc721' ? 'tokenURI' : 'uri',
        args: [request.tokenId],
      });
    } catch (error) {
      // A revert with a reason or custom error (burned token, nonexistent id)
      // will revert again. viem also maps bare -32603 internal errors to
      // ContractFunctionRevertedError, so require revert data before giving up.
      const revert =
        error instanceof BaseError
          ? error.walk((e) => e instanceof ContractFunctionRevertedError)
          : null;
      const reverted =
        revert instanceof ContractFunctionRevertedError &&
        (revert.data !== undefined || revert.raw !== undefined);
      throw new MetadataError(`reading token URI failed: ${(error as Error).message}`, {
        retryable: !reverted,
        cause: error,
      });
    }
  }
}
