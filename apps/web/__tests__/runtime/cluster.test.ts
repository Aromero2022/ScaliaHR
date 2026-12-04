import { describe, expect, it } from "vitest";
import { createRestartGuard, loadWebProcesses, MAX_WEB_PROCESSES } from "../../runtime/cluster.cjs";

// D36 (#107): the entry that runs Next's standalone server in WEB_PROCESSES processes.
// What the processes do (restart, stop, logs) is in __tests__/integration/web-cluster.test.ts.

const INVALID = `Invalid web environment: WEB_PROCESSES: must be a whole number from 1 to ${MAX_WEB_PROCESSES}`;

describe("WEB_PROCESSES", () => {
  it("is 2 when unset or empty", () => {
    expect(loadWebProcesses({})).toBe(2);
    expect(loadWebProcesses({ WEB_PROCESSES: "" })).toBe(2);
  });

  it.each([
    ["1", 1],
    ["2", 2],
    ["3", 3],
    ["4", 4],
  ])("takes %j as %i", (raw, count) => {
    expect(loadWebProcesses({ WEB_PROCESSES: raw })).toBe(count);
  });

  it("stops at 4, so the processes keep inside D37's connection budget", () => {
    expect(MAX_WEB_PROCESSES).toBe(4);
  });

  it.each(["0", "5", "12", "-1", "2.5", "2.0", "1e0", "0x2", "02", " 2", "2 ", "abc", "99999999999999999999"])(
    "refuses %j and names the variable, not its value",
    (raw) => {
      expect(() => loadWebProcesses({ WEB_PROCESSES: raw })).toThrow(new Error(INVALID));
    },
  );
});

describe("restart guard", () => {
  const clock = (times: number[]) => {
    let i = 0;
    return () => times[i++];
  };

  it("allows two unexpected exits and refuses the third within the window", () => {
    const guard = createRestartGuard({ limit: 3, windowMs: 60_000, now: clock([0, 1_000, 2_000]) });
    expect([guard.allowRestart(), guard.allowRestart(), guard.allowRestart()]).toEqual([true, true, false]);
  });

  it("forgets exits older than the window", () => {
    const guard = createRestartGuard({ limit: 3, windowMs: 60_000, now: clock([0, 1_000, 61_001, 62_000, 62_500]) });
    expect([guard.allowRestart(), guard.allowRestart(), guard.allowRestart(), guard.allowRestart(), guard.allowRestart()]).toEqual([
      true,
      true,
      true,
      true,
      false,
    ]);
  });
});
