import { randomUUID } from "node:crypto";
import http from "node:http";
import v8 from "node:v8";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FILE_PURPOSES,
  MAX_OBJECT_BYTES,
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

  it("PR 7e-2b: the purposes are the six of stored_files_purpose_check, email_logo last", () => {
    expect(FILE_PURPOSES).toEqual(["logo", "favicon", "login_background", "glass_background", "banner", "email_logo"]);
    expect(parseObjectKey(`${tenantId}/email_logo/${fileId}.png`)).toEqual({ tenantId, purpose: "email_logo", fileId, extension: "png" });
  });

  it.each([
    `${tenantId}/email-logo/${fileId}.png`,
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
    let caught: unknown;
    try {
      storageConfigFromEnv(broken);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(StorageError);
    expect(caught).toMatchObject({ code: "invalid_config", detail: "STORAGE_S3_URL, STORAGE_S3_SECRET_ACCESS_KEY" });
    expect((caught as Error).message).toBe("storage: invalid_config: STORAGE_S3_URL, STORAGE_S3_SECRET_ACCESS_KEY");
    expect((caught as Error).message).not.toContain(valid.STORAGE_S3_ACCESS_KEY_ID);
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
    const entry = (inner: string) =>
      `<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>k</Key><LastModified>2026-12-01T10:00:00.000Z</LastModified>${inner}</Contents></ListBucketResult>`;
    expect(parseListResult(entry("<Size>3</Size>")).objects).toHaveLength(1);
    for (const inner of ["<Size>x</Size>", "", "<Size></Size>", "<Size>-1</Size>", "<Size>1.5</Size>"]) {
      expect(() => parseListResult(entry(inner)), inner || "no Size").toThrow(StorageError);
    }
    expect(() => parseListResult("<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>")).toThrow(StorageError);
  });

  it("refuses a page that does not say whether it is the last one", () => {
    // Ending the listing on such a page would end the sweep's orphan pass early, without an error.
    for (const page of ["<ListBucketResult></ListBucketResult>", "<ListBucketResult><IsTruncated>yes</IsTruncated></ListBucketResult>"]) {
      expect(() => parseListResult(page), page).toThrow(StorageError);
    }
  });

  it("refuses an answer that is not a ListBucketResult, such as an error document sent with 200", () => {
    expect(() => parseListResult("<Error><Code>InternalError</Code></Error>")).toThrow(StorageError);
    expect(() => parseListResult("")).toThrow(StorageError);
  });
});

describe("object store failures (D75)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const config = { url: "http://127.0.0.1:9/storage/v1/s3", region: "local", accessKeyId: "a".repeat(16), secretAccessKey: "b".repeat(32) };
  const key = `${tenantId}/logo/${fileId}.png`;

  it("turns a refused connection into StorageError request_failed, naming the error but not the URL", async () => {
    const error = await createObjectStore(config).getBytes(key).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(StorageError);
    expect(error).toMatchObject({ code: "request_failed", status: undefined });
    expect((error as StorageError).detail).toMatch(/^TypeError/);
    expect((error as Error).message).not.toContain(tenantId);
    expect((error as Error).message).not.toContain("127.0.0.1");
  });

  it("refuses to read more than MAX_OBJECT_BYTES, by its length or by what arrives", async () => {
    const declared = new Response(new Uint8Array(8), { headers: { "content-length": String(MAX_OBJECT_BYTES + 1) } });
    vi.stubGlobal("fetch", vi.fn(async () => declared));
    await expect(createObjectStore(config).getBytes(key)).rejects.toMatchObject({ code: "too_large" });

    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += chunk.byteLength;
        controller.enqueue(chunk);
      },
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(endless)));
    await expect(createObjectStore(config).getBytes(key)).rejects.toMatchObject({ code: "too_large" });
    expect(sent).toBeLessThanOrEqual(MAX_OBJECT_BYTES + 2 * chunk.byteLength);
  });

  const s3Error = (code: string, status: number) =>
    new Response(`<?xml version="1.0"?><Error><Code>${code}</Code><Message>about ${key}</Message></Error>`, { status });

  it("takes only S3's NoSuchKey as a missing object: any other 404 is a failure", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => s3Error("NoSuchKey", 404)));
    expect(await createObjectStore(config).getBytes(key)).toBeNull();
    // A wrong path or port reaches a router, not the bucket: the file is not «missing».
    const routerNotFound = new Response('{"error":"Not Found","statusCode":404}', { status: 404 });
    vi.stubGlobal("fetch", vi.fn(async () => routerNotFound));
    await expect(createObjectStore(config).get(key)).rejects.toMatchObject({ code: "request_failed", status: 404, detail: undefined });
  });

  it("deletes a key that is already gone (204), and fails on any 404, so a purge is never stamped for bytes that stay", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 204 })));
    await expect(createObjectStore(config).delete(key)).resolves.toBeUndefined();
    vi.stubGlobal("fetch", vi.fn(async () => s3Error("NoSuchBucket", 404)));
    await expect(createObjectStore(config).delete(key)).rejects.toMatchObject({ code: "request_failed", status: 404, detail: "NoSuchBucket" });
  });

  it("PR 7e-2b: retries 0 sends a 5xx once and answers its failure; by default aws4fetch sends it again", async () => {
    const once = vi.fn(async () => s3Error("InternalError", 503));
    vi.stubGlobal("fetch", once);
    await expect(createObjectStore(config, { retries: 0 }).getBytes(key)).rejects.toMatchObject({
      code: "request_failed",
      status: 503,
      detail: "InternalError",
    });
    expect(once).toHaveBeenCalledTimes(1);

    const twice = vi.fn(async () => s3Error("InternalError", 503));
    twice.mockResolvedValueOnce(s3Error("InternalError", 503)).mockResolvedValueOnce(new Response(new Uint8Array([7])));
    vi.stubGlobal("fetch", twice);
    expect(await createObjectStore(config).getBytes(key)).toEqual(new Uint8Array([7]));
    expect(twice).toHaveBeenCalledTimes(2);
  });

  it("PR 7e-2b: with retries 0, the caller's timeout aborts a stalled Storage even after the garbage collector runs", async () => {
    // aws4fetch's Request loses the signal's abort once collected (Node 22): the store must not depend on it.
    v8.setFlagsFromString("--expose-gc");
    const gc = vm.runInNewContext("gc") as () => void;
    for (const stall of ["headers", "body"] as const) {
      let requests = 0;
      const server = http.createServer((_req, res) => {
        requests += 1;
        if (stall === "body") {
          res.writeHead(200, { "content-type": "image/png", "content-length": "1000" });
          res.write("x");
        }
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as { port: number };
      const collect = setInterval(gc, 20);
      const started = Date.now();
      try {
        const store = createObjectStore({ ...config, url: `http://127.0.0.1:${port}` }, { retries: 0 });
        await expect(store.getBytes(key, AbortSignal.timeout(300))).rejects.toMatchObject({
          name: "StorageError",
          code: "request_failed",
          detail: "TimeoutError",
        });
        // The request reached the server and stalled there: the timeout, not a connection error, ended it.
        expect(requests, stall).toBe(1);
        expect(Date.now() - started, stall).toBeGreaterThanOrEqual(290);
        expect(Date.now() - started, stall).toBeLessThan(2_000);
      } finally {
        clearInterval(collect);
        server.closeAllConnections();
        server.close();
      }
    }
  });

  it("reports S3's error code, never its message", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => s3Error("SignatureDoesNotMatch", 403)));
    const error = (await createObjectStore(config).list().catch((caught: unknown) => caught)) as StorageError;
    expect(error).toMatchObject({ code: "request_failed", status: 403, detail: "SignatureDoesNotMatch" });
    expect(error.message).not.toContain(tenantId);
  });

  it("gives the object's length only when the answer states it", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array(12), { headers: { "content-length": "12" } })));
    expect((await createObjectStore(config).get(key))?.contentLength).toBe(12);
    // A chunked answer has no length: null, never 0.
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array(12))));
    const object = await createObjectStore(config).get(key);
    expect(object?.contentLength).toBeNull();
    await object?.body.cancel();
  });

  it("reads an object up to the limit whole", async () => {
    const bytes = new Uint8Array(MAX_OBJECT_BYTES).map((_, index) => index % 251);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(bytes)));
    const read = await createObjectStore(config).getBytes(key);
    expect(read?.byteLength).toBe(MAX_OBJECT_BYTES);
    expect(Buffer.from(read!).equals(Buffer.from(bytes))).toBe(true);
  });
});
