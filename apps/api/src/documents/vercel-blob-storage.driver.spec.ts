import { BlobAccessError, BlobNotFoundError } from "@vercel/blob";
import { ConfigService } from "@nestjs/config";
import { Readable } from "stream";
import { MAX_BYTES, VERCEL_MAX_BYTES, uploadLimitBytes } from "./documents.service";
import { StorageService } from "./storage.service";
import { storageKeyFor } from "./storage.driver";
import { BlobApi, VercelBlobStorageDriver } from "./vercel-blob-storage.driver";

/**
 * The Vercel Blob driver, against a stand-in for the four SDK calls it makes.
 *
 * The stand-in keeps the store's behaviour where this driver depends on it:
 * `head` throws BlobNotFoundError for a missing object, `get` answers null,
 * and `put` refuses to replace an existing object unless told it may. What
 * matters is what the driver asks for: a private store, every call carrying
 * the token, the key stored exactly as given, and a missing object reported
 * as `false` while any other failure is not.
 *
 * The real store was exercised the same way, put, head, get, del, before this
 * driver was switched on in production.
 */

const TOKEN = "fake-token-for-tests";

type Call = { fn: "put" | "head" | "get" | "del"; key: string; options: Record<string, unknown> };

function fakeBlob(overrides: Partial<BlobApi> = {}) {
  const objects = new Map<string, Buffer>();
  const calls: Call[] = [];

  const api: BlobApi = {
    put: (async (key: string, body: Buffer, options: Record<string, unknown>) => {
      calls.push({ fn: "put", key, options });
      if (objects.has(key) && options.allowOverwrite !== true) {
        throw new Error("This blob already exists");
      }
      objects.set(key, Buffer.from(body));
      return { pathname: key, url: `https://teststore.private.blob.vercel-storage.com/${key}` };
    }) as unknown as BlobApi["put"],

    head: (async (key: string, options: Record<string, unknown>) => {
      calls.push({ fn: "head", key, options });
      const body = objects.get(key);
      if (!body) throw new BlobNotFoundError();
      return { size: body.length, pathname: key, contentType: "application/octet-stream" };
    }) as unknown as BlobApi["head"],

    get: (async (key: string, options: Record<string, unknown>) => {
      calls.push({ fn: "get", key, options });
      const body = objects.get(key);
      if (!body) return null;
      return {
        statusCode: 200,
        stream: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(body));
            controller.close();
          },
        }),
        blob: { size: body.length, contentType: "application/octet-stream", pathname: key },
      };
    }) as unknown as BlobApi["get"],

    del: (async (key: string, options: Record<string, unknown>) => {
      calls.push({ fn: "del", key, options });
      objects.delete(key);
    }) as unknown as BlobApi["del"],

    ...overrides,
  };

  return { driver: new VercelBlobStorageDriver(TOKEN, api), objects, calls };
}

async function bytesOf(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

describe("VercelBlobStorageDriver", () => {
  it("stores privately, under exactly the key it was given, and never overwrites", async () => {
    const { driver, objects, calls } = fakeBlob();
    const key = storageKeyFor("discharge.pdf");

    await driver.put(key, Buffer.from("%PDF-1.4 discharge summary"));

    expect(objects.has(key)).toBe(true);
    expect(calls[0]).toEqual({
      fn: "put",
      key,
      options: {
        access: "private",
        token: TOKEN,
        addRandomSuffix: false,
        allowOverwrite: false,
        contentType: "application/octet-stream",
      },
    });
    // A second write under the same key is refused, not silently replaced.
    await expect(driver.put(key, Buffer.from("something else"))).rejects.toThrow();
    expect(objects.get(key)!.toString()).toBe("%PDF-1.4 discharge summary");
  });

  it("reads back the same bytes, as a Node stream", async () => {
    const { driver, calls } = fakeBlob();
    const bytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0x10]);
    await driver.put("2026/12/a.pdf", bytes);

    const stream = await driver.read("2026/12/a.pdf");

    expect(stream).toBeInstanceOf(Readable);
    expect((await bytesOf(stream)).equals(bytes)).toBe(true);
    expect(calls.find((c) => c.fn === "get")?.options).toEqual({ access: "private", token: TOKEN });
  });

  it("reports a missing object as absent, and a stored one as present with its size", async () => {
    const { driver } = fakeBlob();

    expect(await driver.exists("2026/12/missing.pdf")).toBe(false);

    await driver.put("2026/12/b.pdf", Buffer.from("12345"));
    expect(await driver.exists("2026/12/b.pdf")).toBe(true);
    expect(await driver.sizeOf("2026/12/b.pdf")).toBe(5);
  });

  it("throws a failure that is not an absence, instead of calling the document gone", async () => {
    const { driver } = fakeBlob({
      head: (async () => {
        throw new BlobAccessError();
      }) as unknown as BlobApi["head"],
    });

    await expect(driver.exists("2026/12/c.pdf")).rejects.toBeInstanceOf(BlobAccessError);
  });

  it("refuses to hand back an empty stream for an object that is not there", async () => {
    const { driver } = fakeBlob();
    await expect(driver.read("2026/12/missing.pdf")).rejects.toThrow(/No body/);
  });

  it("deletes with the token, and every call carries it", async () => {
    const { driver, objects, calls } = fakeBlob();
    await driver.put("2026/12/d.pdf", Buffer.from("x"));
    await driver.exists("2026/12/d.pdf");
    await driver.sizeOf("2026/12/d.pdf");
    await bytesOf(await driver.read("2026/12/d.pdf"));
    await driver.remove("2026/12/d.pdf");

    expect(objects.has("2026/12/d.pdf")).toBe(false);
    expect(calls.map((c) => c.fn)).toEqual(["put", "head", "head", "get", "del"]);
    expect(calls.every((c) => c.options.token === TOKEN)).toBe(true);
  });
});

describe("choosing Vercel Blob for documents", () => {
  const storageWith = (env: Record<string, string>) =>
    new StorageService({ get: (key: string) => env[key] } as unknown as ConfigService);
  const driverName = (s: StorageService) =>
    (s as unknown as { driver: { name: string } }).driver.name;

  it("uses the private store when the token is there", () => {
    const storage = storageWith({
      VERCEL: "1",
      STORAGE_DRIVER: "vercel-blob",
      BLOB_READ_WRITE_TOKEN: TOKEN,
    });
    expect(driverName(storage)).toBe("vercel-blob (private store)");
  });

  it("refuses to start without the token, rather than accepting uploads it cannot keep", () => {
    expect(() => storageWith({ VERCEL: "1", STORAGE_DRIVER: "vercel-blob" })).toThrow(
      /BLOB_READ_WRITE_TOKEN/,
    );
  });

  it("names every driver it accepts when given one it does not know", () => {
    expect(() => storageWith({ STORAGE_DRIVER: "blob" })).toThrow(/"local", "s3" or "vercel-blob"/);
  });
});

describe("the upload limit", () => {
  it("is 4MB on Vercel, inside the 4.5MB it accepts with room for the form around the file", () => {
    expect(uploadLimitBytes({ VERCEL: "1" })).toBe(VERCEL_MAX_BYTES);
    expect(VERCEL_MAX_BYTES).toBe(4 * 1024 * 1024);
    expect(VERCEL_MAX_BYTES).toBeLessThan(4.5 * 1000 * 1000 - 64 * 1024);
  });

  it("stays at 25MB on a server of its own", () => {
    expect(uploadLimitBytes({})).toBe(MAX_BYTES);
    expect(MAX_BYTES).toBe(25 * 1024 * 1024);
  });
});
