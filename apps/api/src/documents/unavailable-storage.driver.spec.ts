import { ServiceUnavailableException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { StorageService } from "./storage.service";

function storageWith(env: Record<string, string>) {
  const config = { get: (key: string) => env[key] } as unknown as ConfigService;
  return new StorageService(config);
}

describe("document storage on Vercel", () => {
  it("refuses uploads with a message, instead of writing to a disk that keeps nothing", async () => {
    const storage = storageWith({ VERCEL: "1" });
    await expect(storage.save(Buffer.from("%PDF-1.4"), "scan.pdf")).rejects.toThrow(
      ServiceUnavailableException,
    );
  });

  it("still uses a bucket when one is configured", () => {
    const storage = storageWith({
      VERCEL: "1",
      STORAGE_DRIVER: "s3",
      AWS_S3_BUCKET: "b",
      AWS_REGION: "auto",
      AWS_ACCESS_KEY_ID: "k",
      AWS_SECRET_ACCESS_KEY: "s",
      AWS_S3_ENDPOINT: "https://example.r2.cloudflarestorage.com",
    });
    expect((storage as unknown as { driver: { name: string } }).driver.name).toMatch(/s3/i);
  });
});
