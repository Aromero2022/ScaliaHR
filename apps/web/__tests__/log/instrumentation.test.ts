import { AsyncLocalStorage } from "node:async_hooks";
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

// V8 only exposes gc() behind a flag; set at run time, a fresh context sees it. The flag is
// process-wide and stays set for the rest of this test file's worker (pool: forks).
let collectGarbage: (() => void) | undefined;
function gc(): void {
  if (!collectGarbage) {
    setFlagsFromString("--expose-gc");
    const exposed: unknown = runInNewContext("typeof gc === 'function' ? gc : undefined");
    if (typeof exposed !== "function") throw new Error("gc() is not exposed: --expose-gc did not take effect");
    collectGarbage = exposed as () => void;
  }
  collectGarbage();
}
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
// A FinalizationRegistry that is itself collected never calls back: keep every one reachable.
const registries: FinalizationRegistry<string>[] = [];
function watch(target: object, name: string): () => boolean {
  let collected = false;
  const registry = new FinalizationRegistry<string>(() => {
    collected = true;
  });
  registries.push(registry);
  registry.register(target, name);
  return () => collected;
}
// Collects every 25 ms (the registry calls back as a task after the collection) for up to a
// second. The window is a heuristic: if a control flakes, widen it rather than drop the test.
async function collectedWithin(ms: number, done: () => boolean): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    gc();
    await sleep(25);
    if (done()) return true;
  }
  return false;
}

// The shape of Next's Flight flush: inside a setImmediate callback, an Error becomes the abort
// reason of a controller that stays reachable (in Next the request store keeps it; here this
// function's return value does). Reports whether the Immediate that ran the callback was
// collected within a second.
async function abortInImmediate() {
  const controller = new AbortController();
  let reason: Error | undefined;
  let immediateCollected = () => false;
  await new Promise<void>((resolve) => {
    let immediate: NodeJS.Immediate | null = setImmediate(() => {
      reason = new Error("render done");
      controller.abort(reason);
      resolve();
    });
    immediateCollected = watch(immediate, "immediate");
    immediate = null; // only the registry, weakly, and Node's batch list point at it now
  });
  return { collected: await collectedWithin(1000, immediateCollected), controller, reason };
}

// The same flush across requests, as in the heap: request A's abort runs in an Immediate and the
// next Immediate of the same batch was created under request B's AsyncLocalStorage store.
// Reports whether B's store was collected within a second.
async function abortBeforeAnotherRequest() {
  const als = new AsyncLocalStorage<object>();
  const controller = new AbortController();
  let storeCollected = () => false;
  await new Promise<void>((resolve) => {
    als.run({ request: "A" }, () => setImmediate(() => controller.abort(new Error("render done"))));
    let storeB: object | null = { request: "B" };
    storeCollected = watch(storeB, "store of request B");
    als.run(storeB, () => setImmediate(() => {}));
    storeB = null;
    setImmediate(resolve);
  });
  return { collected: await collectedWithin(1000, storeCollected), controller };
}

// How many times abort() reads the stack of an Error reason.
function stackReadsOnAbort(): number {
  let reads = 0;
  const reason = new Error("render done");
  Object.defineProperty(reason, "stack", {
    get: () => {
      reads += 1;
      return "Error: render done";
    },
  });
  new AbortController().abort(reason);
  return reads;
}

describe("materializeAbortReasonStacks (D60)", () => {
  it("sanity: gc() runs and the registry reports an unreachable object", async () => {
    expect(await collectedWithin(1000, watch({}, "plain object"))).toBe(true);
  });

  it("control: an Error created in a setImmediate callback and kept as the abort reason retains the Immediate", async () => {
    const flush = await abortInImmediate();
    expect(flush.controller.signal.aborted).toBe(true);
    expect(flush.collected).toBe(false);
  });

  it("control: across requests, it retains the store of the next Immediate of the batch (another request's)", async () => {
    const across = await abortBeforeAnotherRequest();
    expect(across.controller.signal.aborted).toBe(true);
    expect(across.collected).toBe(false);
  });

  it("with the stack formatted at abort(), the Immediate and the other request's store are collected, and the reason is the same Error", async () => {
    const restore = materializeAbortReasonStacks();
    try {
      const flush = await abortInImmediate();
      expect(flush.collected).toBe(true);
      expect(flush.controller.signal.aborted).toBe(true);
      expect(flush.reason).toBeInstanceOf(Error);
      expect(flush.controller.signal.reason).toBe(flush.reason);
      const across = await abortBeforeAnotherRequest();
      expect(across.collected).toBe(true);
      expect(across.controller.signal.aborted).toBe(true);
    } finally {
      restore();
    }
  });

  it("keeps abort() as it is: no reason (AbortError), a non-Error reason, the receiver check, and a stack that throws", () => {
    const restore = materializeAbortReasonStacks();
    try {
      expect(stackReadsOnAbort()).toBe(1);
      const noReason = new AbortController();
      noReason.abort();
      expect(noReason.signal.reason).toMatchObject({ name: "AbortError" });
      const text = new AbortController();
      text.abort("stop");
      expect(text.signal.reason).toBe("stop");
      expect(() => AbortController.prototype.abort.call({} as AbortController)).toThrow(TypeError);
      const reason = new Error("render done");
      Object.defineProperty(reason, "stack", {
        get: () => {
          throw new Error("prepareStackTrace failed");
        },
      });
      const throwing = new AbortController();
      expect(() => throwing.abort(reason)).not.toThrow();
      expect(throwing.signal.aborted).toBe(true);
      expect(throwing.signal.reason).toBe(reason);
      // An Error of another realm fails instanceof and is left as it is.
      let foreignReads = 0;
      const foreign: unknown = runInNewContext("new Error('render done')");
      Object.defineProperty(foreign, "stack", {
        get: () => {
          foreignReads += 1;
          return "Error: render done";
        },
      });
      new AbortController().abort(foreign);
      expect(foreignReads).toBe(0);
    } finally {
      restore();
    }
  });

  it("register() installs it once, in the Node runtime only; the restorers keep or put back the original", () => {
    const original = AbortController.prototype.abort;
    try {
      for (const runtime of ["edge", undefined]) {
        vi.stubEnv("NEXT_RUNTIME", runtime);
        register();
        expect(AbortController.prototype.abort).toBe(original);
      }
      expect(stackReadsOnAbort()).toBe(0);
      vi.stubEnv("NEXT_RUNTIME", "nodejs");
      register();
      const installed = AbortController.prototype.abort;
      expect(installed).not.toBe(original);
      register();
      expect(AbortController.prototype.abort).toBe(installed);
      expect(stackReadsOnAbort()).toBe(1);
      // A second install returns a restorer that leaves the first wrapper in place.
      materializeAbortReasonStacks()();
      expect(AbortController.prototype.abort).toBe(installed);
    } finally {
      AbortController.prototype.abort = original;
      vi.unstubAllEnvs();
    }
    const restore = materializeAbortReasonStacks();
    restore();
    expect(AbortController.prototype.abort).toBe(original);
  });
});
