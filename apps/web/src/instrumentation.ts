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
// ~130 MiB to 1.2–3.2 GiB and saturated. The heap (scripts/perf/results/
// d36-fase10-heap) shows the chain: when a Flight render ends, Next calls
// `cacheController.abort(Error("This render completed successfully…"))` inside
// a setImmediate callback; while its stack is unformatted the Error keeps its
// captured frames, the receiver of one of them is that Immediate, Node leaves
// an executed Immediate linked to the rest of its batch, and each Immediate's
// AsyncLocalStorage store is another request's Next store, with its response,
// streams and buffers. Reading `.stack` formats the trace and drops the
// frames, so the abort reason retains nothing but its text. The reason stays
// the same object, and `abort()` without a reason keeps Node's AbortError.
export function materializeAbortReasonStacks(): () => void {
  const original = AbortController.prototype.abort;
  AbortController.prototype.abort = function abort(this: AbortController, ...args: [reason?: unknown]) {
    if (args[0] instanceof Error) void args[0].stack;
    return original.apply(this, args);
  };
  return () => {
    AbortController.prototype.abort = original;
  };
}

export function register() {
  // The Node runtime only: the edge runtime has no Immediate.
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  materializeAbortReasonStacks();
}
