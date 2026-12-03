import type { Instrumentation } from "next";

// D27: errors Next.js catches (server components, route handlers, Server
// Actions that throw) reach the error reporter with the request id and tenant
// id the middleware set. The user only sees error.tsx and the digest.
export const onRequestError: Instrumentation.onRequestError = async (error, request, context) => {
  // D45: the protected layout already showed it and safeError() already logged
  // its detail (auth.current_user, same request id); the pages that rendered in
  // parallel and rethrew it are not a second failure. By name: this file is a
  // separate bundle, so instanceof would not match.
  if (error instanceof Error && error.name === "CurrentUserUnavailable") return;
  const { reportError } = await import("./lib/log/report");
  const header = (name: string) => {
    const value = request.headers[name];
    return Array.isArray(value) ? value[0] : value;
  };
  reportError(
    "request.error",
    error,
    { requestId: header("x-request-id"), tenantId: header("x-tenant-id") },
    { method: request.method, path: request.path.split("?")[0], routeType: context.routeType, routePath: context.routePath },
  );
};

// D60 (Fase 10, pull request 107): under the full load run the web process grew from
// ~130 MiB to over 1 GiB and saturated (D60 in the architecture document). The heap
// (scripts/perf/results/d36-fase10-heap; Next 15.5.28, Node 22) shows the chain:
// when a Flight render ends, the React Flight server bundled in Next calls
// `cacheController.abort(Error("This render completed successfully…"))` inside a
// setImmediate callback; while its stack is
// unformatted the Error keeps its captured frames, the receiver of one of them is
// that Immediate, Node leaves an executed Immediate linked to the rest of its
// batch, and each Immediate's AsyncLocalStorage store is another request's Next
// store, with its response, streams and buffers. Reading `.stack` formats the
// trace and drops the frames, so the reason keeps its message and stack string.
//
// Global: it applies to every `abort()` in this process with an Error reason
// (cost: one stack format per call). The reason stays the same object, and
// `abort()` without a reason keeps Node's AbortError. An Error from another realm
// fails `instanceof` and is left as it is. If reading the stack throws (a
// throwing `Error.prepareStackTrace` or `stack` getter), the abort still runs:
// the read is only for memory, and whoever reads the stack later gets the error.
// Remove it when Next no longer creates this Error inside a setImmediate callback
// or formats its stack: the control test covers Node only, so after a Next
// upgrade compare the web's memory in the full run (RUNBOOK section 9) first.
const MATERIALIZED = Symbol.for("scaliahr.d60.materializeAbortReasonStacks");

export function materializeAbortReasonStacks(): () => void {
  const original = AbortController.prototype.abort;
  // A call that finds the marker installs nothing and returns a restorer that does nothing,
  // so a second load of this module or a second register() keeps one wrapper. A wrapper
  // put on top by other code, without the marker, would be wrapped again (harmless: one
  // more stack read). The restorer puts the original back only if this wrapper is in place.
  if (MATERIALIZED in original) return () => {};
  const abort = function abort(this: AbortController, ...args: [reason?: unknown]) {
    if (args[0] instanceof Error) {
      try {
        void args[0].stack;
      } catch {
        // Ignored on purpose: see the comment above.
      }
    }
    return original.apply(this, args);
  };
  Object.defineProperty(abort, MATERIALIZED, { value: true });
  AbortController.prototype.abort = abort;
  return () => {
    if (AbortController.prototype.abort === abort) AbortController.prototype.abort = original;
  };
}

export function register() {
  // The Node runtime only: the edge runtime has no Immediate. Next sets
  // NEXT_RUNTIME on the server; where it is unset (scripts, tests), nothing is installed.
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  materializeAbortReasonStacks();
}
