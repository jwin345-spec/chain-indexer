import { describe, expect, it } from 'vitest';
import { MetadataError, decodeDataUri, resolveUri, substituteTokenId } from '../src/index.js';

const CID_V0 = 'QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG';
const CID_V1 = 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi';

describe('resolveUri', () => {
  it('maps ipfs:// to the configured gateway, keeping the path', () => {
    expect(resolveUri(`ipfs://${CID_V0}/42.json`)).toBe(`https://ipfs.io/ipfs/${CID_V0}/42.json`);
    expect(resolveUri(`ipfs://${CID_V1}`, { ipfsGateway: 'https://gw.example/' })).toBe(
      `https://gw.example/ipfs/${CID_V1}`,
    );
  });

  it('accepts the legacy ipfs://ipfs/ form and bare CIDs', () => {
    expect(resolveUri(`ipfs://ipfs/${CID_V0}/1`)).toBe(`https://ipfs.io/ipfs/${CID_V0}/1`);
    expect(resolveUri(`${CID_V1}/meta.json`)).toBe(`https://ipfs.io/ipfs/${CID_V1}/meta.json`);
  });

  it('maps ar:// and passes http(s) through', () => {
    expect(resolveUri('ar://abc123/0')).toBe('https://arweave.net/abc123/0');
    expect(resolveUri('  https://api.example/token/1  ')).toBe('https://api.example/token/1');
  });

  it('rejects unsupported or malformed URIs as permanent errors', () => {
    for (const bad of ['ftp://x/y', 'ipfs://', 'ipfs://bad cid/1', 'ar://', 'not a uri']) {
      let caught: unknown;
      try {
        resolveUri(bad);
      } catch (error) {
        caught = error;
      }
      expect(caught, bad).toBeInstanceOf(MetadataError);
      expect((caught as MetadataError).retryable, bad).toBe(false);
    }
  });
});

describe('decodeDataUri', () => {
  const text = (body: Uint8Array) => new TextDecoder().decode(body);

  it('decodes base64 JSON', () => {
    const json = JSON.stringify({ name: 'On-chain #1' });
    const decoded = decodeDataUri(
      `data:application/json;base64,${Buffer.from(json).toString('base64')}`,
    );
    expect(decoded.contentType).toBe('application/json');
    expect(JSON.parse(text(decoded.body))).toEqual({ name: 'On-chain #1' });
  });

  it('decodes percent-encoded and raw utf8 payloads', () => {
    expect(text(decodeDataUri('data:image/svg+xml,%3Csvg%2F%3E').body)).toBe('<svg/>');
    expect(text(decodeDataUri('data:application/json;utf8,{"p":"100%"}').body)).toBe(
      '{"p":"100%"}',
    );
  });
});

describe('substituteTokenId', () => {
  it('replaces {id} with the 64-char lowercase hex id', () => {
    expect(substituteTokenId('https://x/{id}.json', 0xabn)).toBe(
      `https://x/${'0'.repeat(62)}ab.json`,
    );
  });
});
