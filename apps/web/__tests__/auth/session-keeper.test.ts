import { describe, expect, it, vi } from "vitest";
import { MIN_GAP_MS, RENEW_BEFORE_SECONDS, startSessionKeeper, type RenewResult } from "@/lib/auth/session-keeper";

/** D67 (Phase 11 PR 5i): when SessionKeeper asks /api/session, on a clock the test moves. */

function fakeClock() {
  let now = 1_000_000;
  let next = 1;
  const timers = new Map<number, { at: number; run: () => void }>();
  return {
    clock: {
      now: () => now,
      setTimer: (run: () => void, ms: number) => {
        timers.set(next, { at: now + ms, run });
        return next++;
      },
      clearTimer: (id: number) => void timers.delete(id),
    },
    /** Moves the clock, running the timers that come due on the way. */
    advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const due = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].run();
      }
      now = end;
    },
  };
}

/** A /api/session that answers in order, and counts the requests. */
function answers(...results: RenewResult[]) {
  return vi.fn(async (): Promise<RenewResult> => results.shift() ?? { kind: "failed" });
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const DUE_MS = (900 - RENEW_BEFORE_SECONDS) * 1000;

describe("startSessionKeeper (D67)", () => {
  it(`asks ${RENEW_BEFORE_SECONDS} s before the token expires, if the person used the page since`, async () => {
    const { clock, advance } = fakeClock();
    const renew = answers({ kind: "renewed", expiresIn: 900 });
    const keeper = startSessionKeeper(900, clock, renew);
    keeper.activity();
    advance(DUE_MS - 1);
    expect(renew).not.toHaveBeenCalled();
    advance(1);
    await flush();
    expect(renew).toHaveBeenCalledTimes(1);
    keeper.stop();
  });

  it("does not ask for an idle page: the token expires, and the first key or pointer press asks", async () => {
    const { clock, advance } = fakeClock();
    const renew = answers({ kind: "renewed", expiresIn: 900 });
    const keeper = startSessionKeeper(900, clock, renew);
    advance(DUE_MS + 60 * 60 * 1000);
    expect(renew).not.toHaveBeenCalled();
    keeper.activity();
    await flush();
    expect(renew).toHaveBeenCalledTimes(1);
    keeper.stop();
  });

  it("after a renewal, follows the new token and again needs the person's activity", async () => {
    const { clock, advance } = fakeClock();
    const renew = answers({ kind: "renewed", expiresIn: 900 }, { kind: "renewed", expiresIn: 900 });
    const keeper = startSessionKeeper(900, clock, renew);
    keeper.activity();
    advance(DUE_MS);
    await flush();
    expect(renew).toHaveBeenCalledTimes(1);
    // The new token's due time, with no activity since the renewal: nothing.
    advance(DUE_MS);
    await flush();
    expect(renew).toHaveBeenCalledTimes(1);
    keeper.activity();
    await flush();
    expect(renew).toHaveBeenCalledTimes(2);
    keeper.stop();
  });

  it("stops when the session is gone (401 or a redirect): nothing more is asked until the server measures a token again", async () => {
    const { clock, advance } = fakeClock();
    const renew = answers({ kind: "gone" });
    const keeper = startSessionKeeper(900, clock, renew);
    keeper.activity();
    advance(DUE_MS);
    await flush();
    advance(MIN_GAP_MS * 10);
    keeper.activity();
    await flush();
    expect(renew).toHaveBeenCalledTimes(1);
  });

  it(`after a failed request, asks again on the next activity, never within ${MIN_GAP_MS / 1000} s of the last`, async () => {
    const { clock, advance } = fakeClock();
    const renew = answers({ kind: "failed" }, { kind: "renewed", expiresIn: 900 });
    const keeper = startSessionKeeper(900, clock, renew);
    keeper.activity();
    advance(DUE_MS);
    await flush();
    expect(renew).toHaveBeenCalledTimes(1);
    advance(MIN_GAP_MS - 1);
    keeper.activity();
    await flush();
    expect(renew).toHaveBeenCalledTimes(1);
    advance(1);
    keeper.activity();
    await flush();
    expect(renew).toHaveBeenCalledTimes(2);
    keeper.stop();
  });

  it("asks once at a time, however many presses arrive while it waits", async () => {
    const { clock, advance } = fakeClock();
    let answer: (result: RenewResult) => void = () => undefined;
    const renew = vi.fn(() => new Promise<RenewResult>((resolve) => (answer = resolve)));
    const keeper = startSessionKeeper(900, clock, renew);
    advance(DUE_MS);
    keeper.activity();
    keeper.activity();
    advance(MIN_GAP_MS);
    keeper.activity();
    expect(renew).toHaveBeenCalledTimes(1);
    answer({ kind: "renewed", expiresIn: 900 });
    await flush();
    keeper.stop();
  });

  it("update() follows a new measure from the server and keeps the activity seen before it", async () => {
    const { clock, advance } = fakeClock();
    const renew = answers({ kind: "renewed", expiresIn: 900 });
    const keeper = startSessionKeeper(900, clock, renew);
    keeper.activity();
    // The layout rendered again (a Server Action that revalidates): 300 s left by the server.
    advance(60_000);
    keeper.update(300);
    advance((300 - RENEW_BEFORE_SECONDS) * 1000 - 1);
    expect(renew).not.toHaveBeenCalled();
    advance(1);
    await flush();
    expect(renew).toHaveBeenCalledTimes(1);
    keeper.stop();
  });

  it("a keeper the session left (gone) resumes when the server measures a token again", async () => {
    const { clock, advance } = fakeClock();
    const renew = answers({ kind: "gone" }, { kind: "renewed", expiresIn: 900 });
    const keeper = startSessionKeeper(900, clock, renew);
    keeper.activity();
    advance(DUE_MS);
    await flush();
    expect(renew).toHaveBeenCalledTimes(1);
    // After the MFA step or a new login, the layout renders again with the new token.
    advance(MIN_GAP_MS);
    keeper.update(900);
    keeper.activity();
    advance(DUE_MS);
    await flush();
    expect(renew).toHaveBeenCalledTimes(2);
    keeper.stop();
  });

  it("a renewal that throws counts as failed: no rejection left behind, and the next use asks again", async () => {
    const { clock, advance } = fakeClock();
    const renew = vi
      .fn<() => Promise<RenewResult>>()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce({ kind: "renewed", expiresIn: 900 });
    const keeper = startSessionKeeper(900, clock, renew);
    keeper.activity();
    advance(DUE_MS);
    await flush();
    expect(renew).toHaveBeenCalledTimes(1);
    advance(MIN_GAP_MS);
    keeper.activity();
    await flush();
    expect(renew).toHaveBeenCalledTimes(2);
    keeper.stop();
  });

  it("stop() cancels what was scheduled", async () => {
    const { clock, advance } = fakeClock();
    const renew = answers({ kind: "renewed", expiresIn: 900 });
    const keeper = startSessionKeeper(900, clock, renew);
    keeper.activity();
    keeper.stop();
    advance(DUE_MS * 2);
    keeper.activity();
    await flush();
    expect(renew).not.toHaveBeenCalled();
  });
});
