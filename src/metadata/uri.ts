import { MetadataError } from './errors.js';

export interface GatewayOptions {
  /** Base URL used for `ipfs://` URIs. Default `https://ipfs.io`. */
  readonly ipfsGateway?: string;
  /** Base URL used for `ar://` URIs. Default `https://arweave.net`. */
  readonly arweaveGateway?: string;
}

const CID = /^(Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{50,})$/;

/**
 * Turns a token or media URI into something `fetch` can load.
 *
 * - `ipfs://<cid>/<path>` becomes `<gateway>/ipfs/<cid>/<path>`. The
 *   legacy `ipfs://ipfs/<cid>` form and bare CIDs are accepted too.
 * - `ar://<tx>` becomes `<arweaveGateway>/<tx>`.
 * - `http(s)://` passes through unchanged.
 *
 * Anything else (including `data:` URIs, which are decoded inline and never
 * fetched) is a permanent error: retrying will not make it loadable.
 */
export function resolveUri(uri: string, options: GatewayOptions = {}): string {
  const trimmed = uri.trim();
  const ipfsGateway = stripSlash(options.ipfsGateway ?? 'https://ipfs.io');
  const arweaveGateway = stripSlash(options.arweaveGateway ?? 'https://arweave.net');

  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(trimmed)?.[1]?.toLowerCase();
  if (scheme === 'https' || scheme === 'http') return trimmed;

  if (scheme === 'ipfs') {
    let rest = trimmed.slice('ipfs://'.length).replace(/^\/+/, '');
    if (rest.toLowerCase().startsWith('ipfs/')) rest = rest.slice('ipfs/'.length);
    const cid = rest.split(/[/?#]/, 1)[0] ?? '';
    if (!/^[A-Za-z0-9]+$/.test(cid)) {
      throw new MetadataError(`invalid IPFS URI: ${uri}`, { retryable: false });
    }
    return `${ipfsGateway}/ipfs/${rest}`;
  }

  if (scheme === 'ar') {
    const rest = trimmed.slice('ar://'.length).replace(/^\/+/, '');
    if (rest === '') throw new MetadataError(`invalid Arweave URI: ${uri}`, { retryable: false });
    return `${arweaveGateway}/${rest}`;
  }

  if (scheme === undefined) {
    const cid = trimmed.split('/', 1)[0] ?? '';
    if (CID.test(cid)) return `${ipfsGateway}/ipfs/${trimmed}`;
  }

  throw new MetadataError(`unsupported URI scheme: ${uri.slice(0, 80)}`, { retryable: false });
}

export interface DecodedDataUri {
  readonly contentType: string;
  readonly body: Uint8Array;
}

/** Decodes an RFC 2397 `data:` URI, as used by fully on-chain NFTs. */
export function decodeDataUri(uri: string): DecodedDataUri {
  const comma = uri.indexOf(',');
  if (!uri.startsWith('data:') || comma === -1) {
    throw new MetadataError('malformed data: URI', { retryable: false });
  }
  const meta = uri.slice('data:'.length, comma).split(';');
  const payload = uri.slice(comma + 1);
  const isBase64 = meta.some((part) => part.toLowerCase() === 'base64');
  const contentType = meta[0] && meta[0].includes('/') ? meta[0] : 'text/plain';
  if (isBase64) return { contentType, body: new Uint8Array(Buffer.from(payload, 'base64')) };
  let text: string;
  try {
    text = decodeURIComponent(payload);
  } catch {
    // Plenty of contracts emit `data:application/json;utf8,{...}` without
    // percent-encoding. Take the text as-is rather than failing the token.
    text = payload;
  }
  return { contentType, body: new TextEncoder().encode(text) };
}

/**
 * ERC-1155 metadata URIs may contain `{id}`, to be replaced by the token id
 * as 64 lowercase hex characters without a 0x prefix.
 */
export function substituteTokenId(uri: string, tokenId: bigint): string {
  return uri.replaceAll('{id}', tokenId.toString(16).padStart(64, '0'));
}

const stripSlash = (url: string): string => url.replace(/\/+$/, '');
