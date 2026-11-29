import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export interface PutResult {
  readonly sha256: string;
  readonly size: number;
  /** False when identical bytes were already stored. */
  readonly created: boolean;
}

/**
 * Content-addressed blob storage. The key is the sha256 of the bytes, so the
 * same image used by ten thousand tokens is stored once, and a key can never
 * point at different content.
 */
export interface MediaStore {
  put(bytes: Uint8Array): Promise<PutResult>;
  get(sha256: string): Promise<Uint8Array | null>;
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

const HASH = /^[0-9a-f]{64}$/;

/**
 * Stores blobs under `<root>/<aa>/<bb>/<sha256>`. Writes go to a temporary
 * file that is renamed into place, so a crash never leaves a truncated blob
 * at a content address, and concurrent writers of the same bytes are safe.
 */
export class LocalFsMediaStore implements MediaStore {
  constructor(private readonly root: string) {}

  pathFor(sha256: string): string {
    if (!HASH.test(sha256)) throw new RangeError(`not a sha256 hex digest: ${sha256}`);
    return join(this.root, sha256.slice(0, 2), sha256.slice(2, 4), sha256);
  }

  async put(bytes: Uint8Array): Promise<PutResult> {
    const sha256 = sha256Hex(bytes);
    const path = this.pathFor(sha256);
    if (await exists(path)) return { sha256, size: bytes.byteLength, created: false };
    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmp, bytes, { flag: 'wx' });
      await rename(tmp, path);
    } catch (error) {
      await rm(tmp, { force: true });
      // Another writer won the race with the same content: that is success.
      if (await exists(path)) return { sha256, size: bytes.byteLength, created: false };
      throw error;
    }
    return { sha256, size: bytes.byteLength, created: true };
  }

  async get(sha256: string): Promise<Uint8Array | null> {
    try {
      return new Uint8Array(await readFile(this.pathFor(sha256)));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }
}

/** In-memory `MediaStore` for tests. */
export class MemoryMediaStore implements MediaStore {
  private readonly blobs = new Map<string, Uint8Array>();

  put(bytes: Uint8Array): Promise<PutResult> {
    const sha256 = sha256Hex(bytes);
    const created = !this.blobs.has(sha256);
    if (created) this.blobs.set(sha256, bytes.slice());
    return Promise.resolve({ sha256, size: bytes.byteLength, created });
  }

  get(sha256: string): Promise<Uint8Array | null> {
    return Promise.resolve(this.blobs.get(sha256)?.slice() ?? null);
  }

  get size(): number {
    return this.blobs.size;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}
