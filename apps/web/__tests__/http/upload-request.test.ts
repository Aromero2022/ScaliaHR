import { describe, expect, it, vi } from "vitest";
import { randomBytes, randomInt } from "node:crypto";

/**
 * D18 (Phase 11, PR 7e-1): what the upload route asks of its request before
 * the body (the user's answer 2): the browser's Sec-Fetch-Site is exactly
 * same-origin and the Origin's host is the Host; the body is read up to the
 * declared length, cut past it and refused short of it or when it does not
 * arrive in time.
 */

vi.mock("server-only", () => ({}));
const { readCappedBody, sameOriginRefusal } = await import("@/lib/http/upload-request");

const host = `t${randomInt(1, 1e6)}.scalia.test`;
const withHeaders = (headers: Record<string, string>) => new Request(`https://${host}/x`, { method: "PUT", headers, body: "x" });

function streamed(chunks: Uint8Array[]): Request {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  return new Request(`https://${host}/x`, { method: "PUT", body, duplex: "half" } as RequestInit);
}

describe("sameOriginRefusal (PR 7e-1)", () => {
  it("takes only Sec-Fetch-Site same-origin with this host's Origin", () => {
    expect(sameOriginRefusal(withHeaders({ host, origin: `https://${host}`, "sec-fetch-site": "same-origin" }))).toBeNull();
    expect(sameOriginRefusal(withHeaders({ host: host.toUpperCase(), origin: `https://${host}`, "sec-fetch-site": "same-origin" }))).toBeNull();
    for (const site of ["same-site", "cross-site", "none"]) {
      expect(sameOriginRefusal(withHeaders({ host, origin: `https://${host}`, "sec-fetch-site": site })), site).toBe("sec-fetch-site");
    }
    expect(sameOriginRefusal(withHeaders({ host, origin: `https://${host}` }))).toBe("sec-fetch-site");
    expect(sameOriginRefusal(withHeaders({ host, "sec-fetch-site": "same-origin" }))).toBe("missing origin");
    expect(sameOriginRefusal(withHeaders({ host, origin: `https://other.${host}`, "sec-fetch-site": "same-origin" }))).toBe("foreign origin");
    expect(sameOriginRefusal(withHeaders({ host, origin: "null", "sec-fetch-site": "same-origin" }))).toBe("foreign origin");
    expect(sameOriginRefusal(withHeaders({ origin: `https://${host}`, "sec-fetch-site": "same-origin" }))).toBe("foreign origin");
  });
});

describe("readCappedBody (PR 7e-1)", () => {
  it("reads exactly the declared bytes, in any number of chunks", async () => {
    const bytes = new Uint8Array(randomBytes(randomInt(10, 200)));
    const cut = randomInt(1, bytes.byteLength);
    const read = await readCappedBody(streamed([bytes.slice(0, cut), bytes.slice(cut)]), bytes.byteLength);
    expect(read.bytes).toEqual(bytes);
  });

  it("refuses a body longer than declared, and stops reading it", async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(64));
      },
    });
    const read = await readCappedBody(new Request(`https://${host}/x`, { method: "PUT", body, duplex: "half" } as RequestInit), 100);
    expect(read).toEqual({ error: "too_large" });
    expect(pulled).toBeLessThan(5);
  });

  it("refuses a body longer than declared even when stopping it fails", async () => {
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(64));
      },
      cancel() {
        throw new Error("cannot stop");
      },
    });
    expect(await readCappedBody(new Request(`https://${host}/x`, { method: "PUT", body, duplex: "half" } as RequestInit), 100)).toEqual({ error: "too_large" });
  });

  it("refuses a body that does not arrive in time, and stops waiting for it", async () => {
    let cancelled = false;
    const sent = randomInt(1, 50);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(sent));
      },
      cancel() {
        cancelled = true;
      },
    });
    const readMs = randomInt(5, 30);
    const started = performance.now();
    expect(await readCappedBody(new Request(`https://${host}/x`, { method: "PUT", body, duplex: "half" } as RequestInit), sent + 1, readMs)).toEqual({
      error: "incomplete",
    });
    expect(performance.now() - started).toBeGreaterThanOrEqual(readMs - 1);
    await vi.waitFor(() => expect(cancelled).toBe(true));
  });

  it("refuses a body shorter than declared, or none", async () => {
    expect(await readCappedBody(streamed([new Uint8Array(10)]), 11)).toEqual({ error: "incomplete" });
    expect(await readCappedBody(new Request(`https://${host}/x`, { method: "PUT" }), 1)).toEqual({ error: "incomplete" });
  });
});
