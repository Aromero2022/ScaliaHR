// @vitest-environment jsdom
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D69: the two MFA pages forward `next` to each other, and the verify page navigates to it after the step,
 * only once `safeNextPath` checked it. `searchParams.get()` gives the value already decoded once, as the
 * browser does: "/\t/evil.com" is what `?next=/%09/evil.com` reads as.
 */

// Stable across renders, as the real client and router are: both are in the pages' effect dependencies.
const { client, router, params, verifyMfa, fullNavigate } = vi.hoisted(() => ({
  client: { auth: { mfa: { listFactors: vi.fn() } } },
  router: { push: vi.fn(), replace: vi.fn(), refresh: vi.fn() },
  params: { current: new URLSearchParams() },
  verifyMfa: vi.fn(),
  fullNavigate: vi.fn(),
}));
vi.mock("@/lib/navigation/full-reload", () => ({ fullNavigate }));
vi.mock("@/lib/supabase/client", () => ({ createClient: () => client }));
vi.mock("next/navigation", () => ({ useRouter: () => router, useSearchParams: () => params.current }));
vi.mock("@/app/(protected)/mfa/actions", () => ({ verifyMfa, logMfaEnroll: vi.fn(), logMfaEnrollFailed: vi.fn() }));

import MfaVerifyPage from "@/app/(protected)/mfa/verify/page";
import MfaEnrollPage from "@/app/(protected)/mfa/enroll/page";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const HOSTILE = ["/\t/evil.com", "//evil.com", "/\\evil.com", "https://evil.com", "/mfa/verify?next=//evil.com"];
const FACTOR = { id: "123e4567-e89b-42d3-a456-426614174000", factor_type: "totp", status: "verified" };

let container: HTMLElement;
let root: Root;

async function show(page: () => React.ReactNode, next: string | null) {
  params.current = new URLSearchParams(next === null ? "" : `next=${encodeURIComponent(next)}`);
  await act(async () => root.render(createElement(page)));
}

beforeEach(() => {
  client.auth.mfa.listFactors.mockReset();
  router.push.mockReset();
  router.replace.mockReset();
  router.refresh.mockReset();
  verifyMfa.mockReset();
  fullNavigate.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("/mfa/verify without a factor forwards to /mfa/enroll (D69)", () => {
  beforeEach(() => client.auth.mfa.listFactors.mockResolvedValue({ data: { totp: [], all: [] }, error: null }));

  it.each(HOSTILE)("forwards a hostile next as /dashboard: %s", async (next) => {
    await show(MfaVerifyPage, next);
    expect(router.push).toHaveBeenCalledExactlyOnceWith("/mfa/enroll?next=%2Fdashboard");
  });

  it("forwards a path of this origin as it is, and no next as none", async () => {
    await show(MfaVerifyPage, "/profile/password");
    expect(router.push).toHaveBeenLastCalledWith("/mfa/enroll?next=%2Fprofile%2Fpassword");
    await act(async () => root.unmount());
    root = createRoot(container);
    await show(MfaVerifyPage, null);
    expect(router.push).toHaveBeenLastCalledWith("/mfa/enroll");
  });
});

describe("/mfa/enroll with a factor forwards to /mfa/verify (D69)", () => {
  beforeEach(() => client.auth.mfa.listFactors.mockResolvedValue({ data: { totp: [FACTOR], all: [FACTOR] }, error: null }));

  it.each(HOSTILE)("forwards a hostile next as /dashboard: %s", async (next) => {
    await show(MfaEnrollPage, next);
    expect(router.replace).toHaveBeenCalledExactlyOnceWith("/mfa/verify?next=%2Fdashboard");
  });

  it("forwards a path of this origin as it is, and no next as none", async () => {
    await show(MfaEnrollPage, "/password-change");
    expect(router.replace).toHaveBeenLastCalledWith("/mfa/verify?next=%2Fpassword-change");
    await act(async () => root.unmount());
    root = createRoot(container);
    await show(MfaEnrollPage, null);
    expect(router.replace).toHaveBeenLastCalledWith("/mfa/verify");
  });
});

describe("/mfa/verify navigates after the step only to a path of this origin (D69)", () => {
  beforeEach(() => {
    client.auth.mfa.listFactors.mockResolvedValue({ data: { totp: [FACTOR], all: [FACTOR] }, error: null });
    verifyMfa.mockResolvedValue({});
  });

  async function verify() {
    const input = container.querySelector<HTMLInputElement>('input[autocomplete="one-time-code"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(input, "123456");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => container.querySelector("form")!.requestSubmit());
  }

  it.each(HOSTILE)("goes to /dashboard for a hostile next: %s", async (next) => {
    await show(MfaVerifyPage, next);
    await verify();
    expect(verifyMfa).toHaveBeenCalledExactlyOnceWith({ factorId: FACTOR.id, code: "123456" });
    // D18 (PR 7h-1): a full load, never the router.
    expect(fullNavigate).toHaveBeenCalledExactlyOnceWith("/dashboard");
    expect(router.push).not.toHaveBeenCalled();
  });

  it("goes to a path of this origin as it is", async () => {
    await show(MfaVerifyPage, "/inbox?type=ec_change#pendientes");
    await verify();
    expect(fullNavigate).toHaveBeenCalledExactlyOnceWith("/inbox?type=ec_change#pendientes");
    expect(router.push).not.toHaveBeenCalled();
  });
});
