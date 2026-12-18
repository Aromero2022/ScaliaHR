import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  FILE_PURPOSES,
  StorageError,
  createObjectStore,
  objectKey,
  parseListResult,
  parseObjectKey,
  storageConfigFromEnv,
} from "../src/index.js";

const tenantId = randomUUID();
const fileId = randomUUID();

describe("object keys (D75)", () => {
  it("builds and parses <tenant>/<purpose>/<file>.<ext> for every purpose", () => {
    for (const purpose of FILE_PURPOSES) {
      const key = objectKey({ tenantId, purpose, fileId, extension: "png" });
      expect(key).toBe(`${tenantId}/${purpose}/${fileId}.png`);
      expect(parseObjectKey(key)).toEqual({ tenantId, purpose, fileId, extension: "png" });
    }
  });

  it.each([
    `${tenantId}/logo/${fileId}.svg`,
    `${tenantId}/avatar/${fileId}.png`,
    `${tenantId}/logo/../${fileId}.png`,
    `${tenantId.toUpperCase()}/logo/${fileId}.png`,
    `/${tenantId}/logo/${fileId}.png`,
    `${tenantId}/logo/${fileId}.png/extra`,
    `${tenantId}/logo/${fileId}.png\n`,
    `x${tenantId}/logo/${fileId}.png`,
    "",
  ])("refuses the key %j", (key) => {
    expect(parseObjectKey(key)).toBeNull();
  });

  it("will not build a key from a value outside the format", () => {
    expect(() => objectKey({ tenantId: "../other", purpose: "logo", fileId, extension: "png" })).toThrow(StorageError);
  });

  it("refuses a key outside the format before any request", async () => {
    const store = createObjectStore({
      url: "http://127.0.0.1:9/never-called",
      region: "local",
      accessKeyId: "a".repeat(16),
      secretAccessKey: "b".repeat(32),
    });
    await expect(store.get("../etc/passwd")).rejects.toMatchObject({ code: "invalid_key" });
    await expect(store.delete(`${tenantId}/logo/${fileId}.svg`)).rejects.toMatchObject({ code: "invalid_key" });
    await expect(
      store.put(`${tenantId}/logo/${fileId}.png`, new Uint8Array([1]), "image/webp"),
    ).rejects.toMatchObject({ code: "invalid_type" });
  });
});

describe("storage configuration", () => {
  const valid = {
    STORAGE_S3_URL: "http://127.0.0.1:54321/storage/v1/s3/",
    STORAGE_S3_REGION: "local",
    STORAGE_S3_ACCESS_KEY_ID: randomUUID().replace(/-/g, ""),
    STORAGE_S3_SECRET_ACCESS_KEY: randomUUID().replace(/-/g, "").repeat(2),
  };

  it("reads the four variables and drops a trailing slash", () => {
    expect(storageConfigFromEnv(valid)).toEqual({
      url: "http://127.0.0.1:54321/storage/v1/s3",
      region: "local",
      accessKeyId: valid.STORAGE_S3_ACCESS_KEY_ID,
      secretAccessKey: valid.STORAGE_S3_SECRET_ACCESS_KEY,
    });
  });

  it("names a missing or invalid variable without printing any value", () => {
    const broken = { ...valid, STORAGE_S3_URL: "ftp://example", STORAGE_S3_SECRET_ACCESS_KEY: "short" };
    let message = "";
    try {
      storageConfigFromEnv(broken);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe("Invalid storage environment: STORAGE_S3_URL, STORAGE_S3_SECRET_ACCESS_KEY");
    expect(message).not.toContain(valid.STORAGE_S3_ACCESS_KEY_ID);
    expect(() => storageConfigFromEnv({})).toThrow(/STORAGE_S3_URL, STORAGE_S3_REGION/);
  });
});

describe("ListObjectsV2 answers", () => {
  const key = `${tenantId}/banner/${fileId}.webp`;

  it("reads keys, sizes and dates, and the continuation token", () => {
    const xml = `<?xml version="1.0"?><ListBucketResult><IsTruncated>true</IsTruncated>
      <Contents><Key>${key}</Key><LastModified>2026-12-01T10:00:00.000Z</LastModified><Size>42</Size></Contents>
      <Contents><Key>odd &amp; key</Key><LastModified>2026-12-02T10:00:00.000Z</LastModified><Size>1</Size></Contents>
      <NextContinuationToken>abc&amp;def</NextContinuationToken></ListBucketResult>`;
    expect(parseListResult(xml)).toEqual({
      objects: [
        { key, size: 42, lastModified: new Date("2026-12-01T10:00:00.000Z") },
        { key: "odd & key", size: 1, lastModified: new Date("2026-12-02T10:00:00.000Z") },
      ],
      nextToken: "abc&def",
    });
  });

  it("ends the listing when the answer is not truncated", () => {
    expect(parseListResult("<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>")).toEqual({
      objects: [],
      nextToken: null,
    });
  });

  it("refuses a malformed entry or a truncated answer without a token", () => {
    expect(() => parseListResult("<Contents><Key>k</Key><Size>x</Size></Contents>")).toThrow(StorageError);
    expect(() => parseListResult("<IsTruncated>true</IsTruncated>")).toThrow(StorageError);
  });
});
