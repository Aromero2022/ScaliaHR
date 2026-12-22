import { randomUUID } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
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
    vi.restoreAllMocks();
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

  it("sends a 5xx or a 429 again and answers the first other status; retries 0 sends once", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const once = vi.fn(async () => s3Error("InternalError", 503));
    vi.stubGlobal("fetch", once);
    await expect(createObjectStore(config, { retries: 0 }).getBytes(key)).rejects.toMatchObject({
      code: "request_failed",
      status: 503,
      detail: "InternalError",
    });
    expect(once).toHaveBeenCalledTimes(1);

    const twice = vi.fn<typeof fetch>();
    const first = s3Error("InternalError", 500);
    const cancelled = vi.spyOn(first.body!, "cancel");
    twice.mockResolvedValueOnce(first).mockResolvedValueOnce(new Response(new Uint8Array([7])));
    vi.stubGlobal("fetch", twice);
    expect(await createObjectStore(config).getBytes(key)).toEqual(new Uint8Array([7]));
    expect(twice).toHaveBeenCalledTimes(2);
    // The answer that was dropped does not keep its connection during the wait.
    expect(cancelled).toHaveBeenCalledTimes(1);

    const slowDown = vi.fn<typeof fetch>();
    slowDown.mockResolvedValueOnce(s3Error("SlowDown", 429)).mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", slowDown);
    await expect(createObjectStore(config).delete(key)).resolves.toBeUndefined();
    expect(slowDown).toHaveBeenCalledTimes(2);

    // Every 5xx is sent again, not only 500 and 503.
    const badGateway = vi.fn<typeof fetch>();
    badGateway.mockResolvedValueOnce(s3Error("BadGateway", 502)).mockResolvedValueOnce(new Response(new Uint8Array([8])));
    vi.stubGlobal("fetch", badGateway);
    expect(await createObjectStore(config).getBytes(key)).toEqual(new Uint8Array([8]));
    expect(badGateway).toHaveBeenCalledTimes(2);

    // Less than 0 is a single attempt too.
    const negative = vi.fn(async () => s3Error("InternalError", 503));
    vi.stubGlobal("fetch", negative);
    await expect(createObjectStore(config, { retries: -1 }).getBytes(key)).rejects.toMatchObject({ status: 503, detail: "InternalError" });
    expect(negative).toHaveBeenCalledTimes(1);

    // Any other failure is the answer: asking again would not change it.
    const denied = vi.fn(async () => s3Error("AccessDenied", 403));
    vi.stubGlobal("fetch", denied);
    await expect(createObjectStore(config).getBytes(key)).rejects.toMatchObject({ status: 403, detail: "AccessDenied" });
    expect(denied).toHaveBeenCalledTimes(1);

    // A request that fails without an answer is not sent again: it may have reached Storage.
    const reset = vi.fn(async () => Promise.reject(new TypeError("fetch failed")));
    vi.stubGlobal("fetch", reset);
    await expect(createObjectStore(config).delete(key)).rejects.toMatchObject({ code: "request_failed", status: undefined, detail: "TypeError" });
    expect(reset).toHaveBeenCalledTimes(1);
  });

  it("an abort during the wait before a retry ends the request at once, without waiting it out", async () => {
    const caller = new AbortController();
    // The wait's timer never fires: only the abort can end it.
    vi.spyOn(globalThis, "setTimeout").mockImplementation((() => {
      queueMicrotask(() => caller.abort());
      return 0;
    }) as unknown as typeof setTimeout);
    const failing = vi.fn(async () => s3Error("InternalError", 503));
    vi.stubGlobal("fetch", failing);
    await expect(createObjectStore(config).getBytes(key, caller.signal)).rejects.toMatchObject({
      code: "request_failed",
      status: 503,
      detail: "AbortError",
    });
    expect(failing).toHaveBeenCalledTimes(1);
  });

  it("with no caller signal, the store's own limit ends the wait before a retry", async () => {
    // The store's limit, fired by hand during the first wait; the wait's timer never fires.
    const limit = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => limit.signal);
    vi.spyOn(globalThis, "setTimeout").mockImplementation((() => {
      queueMicrotask(() => limit.abort(new DOMException("The operation timed out.", "TimeoutError")));
      return 0;
    }) as unknown as typeof setTimeout);
    const failing = vi.fn(async () => s3Error("InternalError", 503));
    vi.stubGlobal("fetch", failing);
    await expect(createObjectStore(config).delete(key)).rejects.toMatchObject({
      code: "request_failed",
      status: 503,
      detail: "TimeoutError",
    });
    expect(failing).toHaveBeenCalledTimes(1);
  });

  it("an abort that lands before the wait starts ends the request without waiting at all", async () => {
    const caller = new AbortController();
    // No timer ever fires: a wait that started would never end.
    const timers = vi.spyOn(globalThis, "setTimeout").mockImplementation((() => 0) as unknown as typeof setTimeout);
    const failing = vi.fn(async () => {
      caller.abort();
      return s3Error("InternalError", 503);
    });
    vi.stubGlobal("fetch", failing);
    await expect(createObjectStore(config).getBytes(key, caller.signal)).rejects.toMatchObject({
      code: "request_failed",
      status: 503,
      detail: "AbortError",
    });
    expect(failing).toHaveBeenCalledTimes(1);
    expect(timers.mock.calls.filter(([, ms]) => ms !== 30_000)).toEqual([]);
  });

  it("by default gives up after 11 attempts (10 retries), each signed and sent by URL with the same body", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const failing = vi.fn<typeof fetch>(async () => s3Error("InternalError", 503));
    vi.stubGlobal("fetch", failing);
    const bytes = new Uint8Array([1, 2, 3]);
    await expect(createObjectStore(config).put(key, bytes, "image/png")).rejects.toMatchObject({
      code: "request_failed",
      status: 503,
      detail: "InternalError",
    });
    expect(failing).toHaveBeenCalledTimes(11);
    for (const [input, init] of failing.mock.calls) {
      // A URL and a signal, never a Request: a Request's signal stops aborting once the garbage collector runs.
      expect(input).toBe(`${config.url}/tenant-files/${key}`);
      expect(init?.method).toBe("PUT");
      expect(init?.body).toEqual(bytes);
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toMatch(/^AWS4-HMAC-SHA256 Credential=a{16}\//);
      expect(headers.get("content-type")).toBe("image/png");
    }
  });

  it("waits longer before each retry: a random part of 50 ms doubled every time", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const waits: number[] = [];
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number) => {
      waits.push(ms ?? 0);
      queueMicrotask(run);
      return 0;
    }) as unknown as typeof setTimeout);
    vi.stubGlobal("fetch", vi.fn(async () => s3Error("InternalError", 503)));
    await expect(createObjectStore(config, { retries: 4 }).list()).rejects.toMatchObject({ status: 503 });
    expect(waits).toEqual([25, 50, 100, 200]);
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

describe("a stalled Storage (D75)", () => {
  const key = `${tenantId}/logo/${fileId}.png`;
  // Turns on V8's gc() for this test process when the file loads, with no --expose-gc on the command line.
  setFlagsFromString("--expose-gc");
  const collectGarbage = runInNewContext("gc") as () => void;

  /** A server that answers every request with `answer`, and how many requests it got. */
  async function withServer<T>(answer: (response: ServerResponse) => void, run: (url: string, requests: () => number) => Promise<T>): Promise<T> {
    let requests = 0;
    const server = createServer((_request, response) => {
      requests += 1;
      answer(response);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      return await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}/storage/v1/s3`, () => requests);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }

  /** The read's outcome, or "still waiting" after 5 s, with the garbage collector run every 20 ms meanwhile. */
  async function outcomeUnderGc(read: Promise<unknown>): Promise<unknown> {
    const collecting = setInterval(collectGarbage, 20);
    let deadline: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        read.then(
          () => "answered",
          (error: unknown) => error,
        ),
        new Promise((resolve) => {
          deadline = setTimeout(() => resolve("still waiting"), 5_000);
        }),
      ]);
    } finally {
      clearInterval(collecting);
      clearTimeout(deadline);
    }
  }

  const stalls: [string, (response: ServerResponse) => void][] = [
    ["before the headers", () => undefined],
    [
      "in the middle of the body",
      (response) => {
        response.writeHead(200, { "content-type": "image/png", "content-length": "1024" });
        response.write(new Uint8Array(16));
      },
    ],
  ];
  const stores: [string, { retries?: number } | undefined][] = [
    ["the default store", undefined],
    ["a store with retries 0", { retries: 0 }],
  ];

  for (const [storeName, options] of stores) {
    for (const [stallName, answer] of stalls) {
      it(`${storeName}: the caller's timeout aborts a Storage stalled ${stallName}, even after the garbage collector runs`, async () => {
        await withServer(answer, async (url, requests) => {
          const store = createObjectStore({ url, region: "local", accessKeyId: "a".repeat(16), secretAccessKey: "b".repeat(32) }, options);
          const outcome = await outcomeUnderGc(store.getBytes(key, AbortSignal.timeout(1_500)));
          expect(outcome).toBeInstanceOf(StorageError);
          expect(outcome).toMatchObject({ code: "request_failed", detail: "TimeoutError" });
          expect(requests()).toBe(1);
        });
      }, 10_000);
    }
  }

  it("the store's own limit ends a stalled read whose caller never aborts", async () => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(1_500));
    try {
      await withServer(
        () => undefined,
        async (url) => {
          const store = createObjectStore({ url, region: "local", accessKeyId: "a".repeat(16), secretAccessKey: "b".repeat(32) });
          const outcome = await outcomeUnderGc(store.getBytes(key, new AbortController().signal));
          expect(outcome).toMatchObject({ code: "request_failed", detail: "TimeoutError" });
        },
      );
    } finally {
      vi.restoreAllMocks();
    }
  }, 10_000);

  it("a listing stalled in the middle of its body ends at the store's own limit as a StorageError", async () => {
    // list() takes no signal: the store's 30 s are the only limit, here with the clock of AbortSignal.timeout shortened to 1.5 s (long enough
    // for the request to reach the server on a busy machine).
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(1_500));
    const answer = (response: ServerResponse) => {
      response.writeHead(200, { "content-type": "application/xml" });
      response.write("<ListBucketResult>");
    };
    try {
      await withServer(answer, async (url) => {
        const store = createObjectStore({ url, region: "local", accessKeyId: "a".repeat(16), secretAccessKey: "b".repeat(32) });
        const outcome = await outcomeUnderGc(store.list());
        expect(outcome).toBeInstanceOf(StorageError);
        expect(outcome).toMatchObject({ code: "request_failed", status: 200, detail: "TimeoutError" });
      });
    } finally {
      vi.restoreAllMocks();
    }
  }, 10_000);

  it("the store's own limit ends the retries of a request with no caller signal (delete, as the sweep sends it)", async () => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(1_200));
    vi.spyOn(Math, "random").mockReturnValue(0.999);
    const answer = (response: ServerResponse) => {
      response.writeHead(503, { "content-type": "application/xml" });
      response.end("<Error><Code>InternalError</Code></Error>");
    };
    try {
      await withServer(answer, async (url, requests) => {
        const store = createObjectStore({ url, region: "local", accessKeyId: "a".repeat(16), secretAccessKey: "b".repeat(32) });
        // Without the limit the waits alone would take about 51 s: the 5 s of outcomeUnderGc would say "still waiting".
        const outcome = await outcomeUnderGc(store.delete(key));
        expect(outcome).toBeInstanceOf(StorageError);
        expect(outcome).toMatchObject({ code: "request_failed", status: 503, detail: "TimeoutError" });
        expect(requests()).toBeGreaterThan(1);
        expect(requests()).toBeLessThan(7);
      });
    } finally {
      vi.restoreAllMocks();
    }
  }, 10_000);

  it("the default store: the caller's timeout ends the retries of a Storage that keeps answering 503", async () => {
    const answer = (response: ServerResponse) => {
      response.writeHead(503, { "content-type": "application/xml" });
      response.end("<Error><Code>InternalError</Code></Error>");
    };
    await withServer(answer, async (url, requests) => {
      // Waits of about 50, 100, 200, 400 and 800 ms: the 1.2 s pass during the fifth, before a sixth request.
      vi.spyOn(Math, "random").mockReturnValue(0.999);
      try {
        const store = createObjectStore({ url, region: "local", accessKeyId: "a".repeat(16), secretAccessKey: "b".repeat(32) });
        const outcome = await outcomeUnderGc(store.getBytes(key, AbortSignal.timeout(1_200)));
        // The status of the answers dropped so far comes with the timeout.
        expect(outcome).toMatchObject({ code: "request_failed", status: 503, detail: "TimeoutError" });
        expect(requests()).toBeGreaterThan(1);
        expect(requests()).toBeLessThan(7);
      } finally {
        vi.restoreAllMocks();
      }
    });
  }, 10_000);
});
