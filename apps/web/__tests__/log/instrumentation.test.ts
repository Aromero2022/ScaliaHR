import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { materializeAbortReasonStacks, onRequestError, register } from "@/instrumentation";
import { CurrentUserUnavailable } from "@/lib/auth/current-user";

describe("onRequestError (D27)", () => {
  it("reports unhandled errors as JSON with the middleware's ids and no query string", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const error = Object.assign(new Error("relation does not exist, rfc GODE561231GR8, email patricia.castro@acme.dev"), { digest: "4242" });
    await onRequestError(
      error,
      { path: "/employees?q=patricia.castro@acme.dev&person=e0000000-0000-0000-0000-000000000013", method: "GET", headers: { "x-request-id": "req-7", "x-tenant-id": "tenant-7" } },
      { routerKind: "App Router", routePath: "/employees", routeType: "render", renderSource: "react-server-components", revalidateReason: undefined },
    );
    const line = JSON.parse(String(err.mock.calls.at(-1)?.[0]));
    expect(line).toMatchObject({
      level: "error",
      event: "request.error",
      requestId: "req-7",
      tenantId: "tenant-7",
      method: "GET",
      path: "/employees",
      routeType: "render",
      error: { digest: "4242", message: "relation does not exist, rfc [RFC], email [EMAIL]" },
    });
    expect(JSON.stringify(line)).not.toContain("GODE561231GR8");
    // 9c PR 6c: neither the search nor ⌘K's person id reach the log through the path.
    expect(JSON.stringify(line)).not.toContain("patricia.castro");
    expect(JSON.stringify(line)).not.toContain("person=");
    err.mockRestore();
  });

  it("D45: does not report CurrentUserUnavailable again; safeError already logged it with the same request id", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await onRequestError(
      new CurrentUserUnavailable("No se pudo cargar esta página. Código: req-8"),
      { path: "/dashboard", method: "GET", headers: { "x-request-id": "req-8" } },
      { routerKind: "App Router", routePath: "/dashboard", routeType: "render", renderSource: "react-server-components", revalidateReason: undefined },
    );
    expect(err).not.toHaveBeenCalled();
    err.mockRestore();
  });
});

// V8 only exposes gc() behind a flag; set at runtime, a fresh context sees it.
const gc: () => void = (() => {
  setFlagsFromString("--expose-gc");
  return runInNewContext("gc");
})();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function collectedWithin(ms: number, done: () => boolean): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    gc();
    await sleep(25); // the FinalizationRegistry callback runs as a task after the collection
    if (done()) return true;
  }
  return false;
}

// The shape of Next's Flight flush: inside a setImmediate callback, an Error becomes the abort
// reason of a controller that stays reachable (the request store keeps it). Returns whether the
// Immediate that ran the callback was collected within a second.
async function immediateCollected(keep: AbortController[]): Promise<boolean> {
  let collected = false;
  const registry = new FinalizationRegistry(() => {
    collected = true;
  });
  const controller = new AbortController();
  keep.push(controller);
  await new Promise<void>((resolve) => {
    let immediate: NodeJS.Immediate | null = setImmediate(() => {
      controller.abort(new Error("render done"));
      resolve();
    });
    registry.register(immediate, "immediate");
    immediate = null;
  });
  return collectedWithin(1000, () => collected);
}

describe("materializeAbortReasonStacks (D60)", () => {
  it("control: an Error created in a setImmediate callback and kept as the abort reason retains the Immediate", async () => {
    expect(await immediateCollected([])).toBe(false);
  });

  it("with the stack formatted at abort(), the Immediate is collected and the reason is the same Error", async () => {
    const restore = materializeAbortReasonStacks();
    try {
      const keep: AbortController[] = [];
      expect(await immediateCollected(keep)).toBe(true);
      expect(keep[0].signal.aborted).toBe(true);
      expect(keep[0].signal.reason).toBeInstanceOf(Error);
      expect((keep[0].signal.reason as Error).message).toBe("render done");
    } finally {
      restore();
    }
  });

  it("keeps abort() without a reason (AbortError) and with a non-Error reason as they are", () => {
    const restore = materializeAbortReasonStacks();
    try {
      const noReason = new AbortController();
      noReason.abort();
      expect(noReason.signal.aborted).toBe(true);
      expect((noReason.signal.reason as DOMException).name).toBe("AbortError");
      const text = new AbortController();
      text.abort("stop");
      expect(text.signal.reason).toBe("stop");
    } finally {
      restore();
    }
  });

  it("register() installs it in the Node runtime only", () => {
    const original = AbortController.prototype.abort;
    try {
      vi.stubEnv("NEXT_RUNTIME", "edge");
      register();
      expect(AbortController.prototype.abort).toBe(original);
      vi.stubEnv("NEXT_RUNTIME", "nodejs");
      register();
      expect(AbortController.prototype.abort).not.toBe(original);
    } finally {
      AbortController.prototype.abort = original;
      vi.unstubAllEnvs();
    }
  });
});
