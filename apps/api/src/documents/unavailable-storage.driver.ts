import { ServiceUnavailableException } from "@nestjs/common";
import { Readable } from "stream";
import { StorageDriver } from "./storage.driver";

/**
 * Stands in for local disk on a host whose disk cannot keep anything.
 *
 * On Vercel the API is a function: its files are read-only, and the one
 * writable place, /tmp, belongs to a single instance and is gone when that
 * instance is. Writing a document there would answer "uploaded" for a file no
 * later request can find. So every upload and download is refused, with a
 * message that says what is missing, until a bucket is connected
 * (STORAGE_DRIVER=vercel-blob or s3). Everything else in the API keeps working.
 */
export class UnavailableStorageDriver implements StorageDriver {
  readonly name = "none (this host keeps no files; set STORAGE_DRIVER=vercel-blob or s3)";

  private refuse(): never {
    throw new ServiceUnavailableException(
      "Documents are not available on this server yet: it has nowhere to keep files. " +
        "An administrator needs to connect a storage bucket.",
    );
  }

  async put(): Promise<void> {
    this.refuse();
  }

  async exists(): Promise<boolean> {
    this.refuse();
  }

  async read(): Promise<Readable> {
    this.refuse();
  }

  async sizeOf(): Promise<number> {
    this.refuse();
  }

  async remove(): Promise<void> {
    // Best effort by contract, and there is nothing here to remove.
  }
}
