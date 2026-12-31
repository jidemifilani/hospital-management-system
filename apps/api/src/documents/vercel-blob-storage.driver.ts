import { BlobNotFoundError, del, get, head, put } from "@vercel/blob";
import { Readable } from "stream";
import type { ReadableStream as NodeReadableStream } from "stream/web";
import { StorageDriver } from "./storage.driver";

/** The four calls this driver makes. A test passes its own; production uses the SDK's. */
export interface BlobApi {
  put: typeof put;
  head: typeof head;
  get: typeof get;
  del: typeof del;
}

const sdk: BlobApi = { put, head, get, del };

/**
 * A private Vercel Blob store: where documents go when the API runs on Vercel.
 *
 * There the API is a function with no disk worth writing to, and Vercel Blob
 * sits in the same account and region, so it needs no other vendor. The store
 * must be private: every read then needs the store's token, which only the API
 * holds, so a document is reachable only through the API's download endpoint,
 * which checks who is asking and audits it, exactly as with the S3 bucket.
 * (A public store would hand any patient document to anyone holding its URL.)
 *
 * Vercel Blob has its own API rather than S3's, hence a driver of its own
 * instead of pointing S3StorageDriver at it.
 *
 * The token is passed explicitly rather than read from the environment by the
 * SDK. The setting is then checked once, at startup, by StorageService, which
 * refuses to boot without it, instead of being discovered on the first upload.
 */
export class VercelBlobStorageDriver implements StorageDriver {
  readonly name = "vercel-blob (private store)";

  constructor(
    private readonly token: string,
    private readonly api: BlobApi = sdk,
  ) {}

  async put(storageKey: string, buffer: Buffer): Promise<void> {
    await this.api.put(storageKey, buffer, {
      access: "private",
      token: this.token,
      // storageKeyFor() already made the key unguessable, and the document
      // row records exactly that key. A suffix would put the bytes somewhere
      // the row does not point.
      addRandomSuffix: false,
      // Keys are never reused, so something already stored under one means
      // something has gone wrong. Refusing beats replacing the bytes of a
      // patient's existing record.
      allowOverwrite: false,
      // As in the S3 driver: downloads take their type from the document row,
      // never from the store, so the store is told nothing it could serve as
      // HTML.
      contentType: "application/octet-stream",
    });
  }

  async exists(storageKey: string): Promise<boolean> {
    try {
      await this.api.head(storageKey, { token: this.token });
      return true;
    } catch (error) {
      if (error instanceof BlobNotFoundError) return false;
      // A permissions or network failure is not an absence. Reporting it as
      // one would tell a clinician their document is gone when it is there.
      throw error;
    }
  }

  async read(storageKey: string): Promise<Readable> {
    const result = await this.api.get(storageKey, { access: "private", token: this.token });
    if (!result || result.statusCode !== 200) {
      throw new Error(`No body returned for ${storageKey}`);
    }
    return Readable.fromWeb(result.stream as unknown as NodeReadableStream<Uint8Array>);
  }

  async sizeOf(storageKey: string): Promise<number> {
    return (await this.api.head(storageKey, { token: this.token })).size;
  }

  async remove(storageKey: string): Promise<void> {
    await this.api.del(storageKey, { token: this.token });
  }
}
