import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PENDING_NOTICE_KEY, fullNavigate, fullReload, hasPendingNotice } from "@/lib/navigation/full-reload";
import type { PendingNotice } from "@/lib/navigation/pending-notice";

/**
 * D70 (Phase 11): what fullReload and fullNavigate leave for the page they go
 * to. A stubbed window, not jsdom (whose location cannot be replaced): the
 * storage, the page the person is on and the two ways of leaving it.
 */

let storage: Map<string, string>;
let assign: ReturnType<typeof vi.fn>;
let reload: ReturnType<typeof vi.fn>;
let blocked: boolean;

beforeEach(() => {
  storage = new Map();
  assign = vi.fn();
  reload = vi.fn();
  blocked = false;
  vi.stubGlobal("window", {
    location: { href: "https://scalia.test/admin-center/manage-data/job_family?q=a#lista", assign, reload },
    sessionStorage: {
      setItem: (key: string, value: string) => {
        if (blocked) throw new DOMException("blocked", "SecurityError");
        storage.set(key, value);
      },
      getItem: (key: string) => {
        if (blocked) throw new DOMException("blocked", "SecurityError");
        return storage.get(key) ?? null;
      },
    },
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const left = (): PendingNotice | null => JSON.parse(storage.get(PENDING_NOTICE_KEY) ?? "null") as PendingNotice | null;

describe("the notice a full load leaves (D70)", () => {
  it("fullNavigate leaves it for the destination's pathname (no query, no hash), from this document", () => {
    fullNavigate("/admin-center/manage-data/job_family/abc?tab=1#datos", "Creamos Familia A.");
    expect(left()).toEqual({ text: "Creamos Familia A.", path: "/admin-center/manage-data/job_family/abc", from: performance.timeOrigin });
    expect(assign).toHaveBeenCalledWith("/admin-center/manage-data/job_family/abc?tab=1#datos");
  });

  it("a relative href is read against the page the person is on", () => {
    fullNavigate("abc", "Creamos Familia A.");
    expect(left()?.path).toBe("/admin-center/manage-data/abc");
  });

  it("fullReload leaves it for the page that reloads", () => {
    fullReload("Cambio de puesto registrado");
    expect(left()).toEqual({ text: "Cambio de puesto registrado", path: "/admin-center/manage-data/job_family", from: performance.timeOrigin });
    expect(reload).toHaveBeenCalledOnce();
  });

  it("without a notice nothing is left, and the page still goes", () => {
    fullNavigate("/dashboard");
    fullReload();
    expect(storage.size).toBe(0);
    expect(assign).toHaveBeenCalledWith("/dashboard");
    expect(reload).toHaveBeenCalledOnce();
  });

  it("blocked storage loses only the notice: the page still goes", () => {
    blocked = true;
    fullNavigate("/dashboard", "Tu contraseña se cambió y se cerraron tus otras sesiones.");
    fullReload("Cambio de puesto registrado");
    expect(storage.size).toBe(0);
    expect(assign).toHaveBeenCalledWith("/dashboard");
    expect(reload).toHaveBeenCalledOnce();
  });

  it("hasPendingNotice says whether something waits under the key, without parsing it; blocked storage holds nothing", () => {
    expect(hasPendingNotice()).toBe(false);
    storage.set(PENDING_NOTICE_KEY, "{");
    expect(hasPendingNotice()).toBe(true);
    blocked = true;
    expect(hasPendingNotice()).toBe(false);
  });
});
