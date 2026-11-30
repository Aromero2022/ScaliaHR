import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  CRITICAL_NOTIFICATION_EVENTS,
  isCriticalNotification,
  NOTIFICATION_EVENTS,
  NotificationLinkSecret,
  signUnsubscribeToken,
  unsubscribeExpiry,
  verifyUnsubscribeToken,
  type UnsubscribeLink,
} from "../src/index.js";

// D59 (Phase 10, PR 4): the signed unsubscribe link the worker writes and the web checks.
const SECRET = "test-link-secret-0000000000000000000000000000000";
const OTHER = "another-secret-000000000000000000000000000000000";
const now = new Date("2026-11-30T12:00:00Z");
const link: UnsubscribeLink = {
  outboxId: "a0000000-0000-4000-8000-000000000001",
  eventType: "workflow.commented",
  version: 3,
  expiresAt: unsubscribeExpiry(new Date("2026-11-29T12:00:00Z")),
};

function tamper(token: string, part: 1 | 2): string {
  const parts = token.split(".");
  const chars = parts[part].split("");
  chars[0] = chars[0] === "A" ? "B" : "A";
  parts[part] = chars.join("");
  return parts.join(".");
}

describe("unsubscribe links", () => {
  it("round-trips, and signs the same row the same way every time (a retry resends the same email)", () => {
    const token = signUnsubscribeToken(link, SECRET);
    expect(token).toMatch(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(signUnsubscribeToken(link, SECRET)).toBe(token);
    expect(verifyUnsubscribeToken(token, SECRET, now)).toEqual(link);
  });

  it("expires 30 days after the notice was written", () => {
    const token = signUnsubscribeToken(link, SECRET);
    expect(link.expiresAt - Math.floor(new Date("2026-11-29T12:00:00Z").getTime() / 1000)).toBe(30 * 24 * 3600);
    expect(verifyUnsubscribeToken(token, SECRET, new Date((link.expiresAt - 1) * 1000))).toEqual(link);
    expect(verifyUnsubscribeToken(token, SECRET, new Date(link.expiresAt * 1000))).toBeNull();
  });

  it("refuses another key, a changed payload or signature, and anything that is not a token", () => {
    const token = signUnsubscribeToken(link, SECRET);
    expect(verifyUnsubscribeToken(token, OTHER, now)).toBeNull();
    expect(verifyUnsubscribeToken(tamper(token, 1), SECRET, now)).toBeNull();
    expect(verifyUnsubscribeToken(tamper(token, 2), SECRET, now)).toBeNull();
    for (const bad of [undefined, null, 42, "", "v1.x", `v2.${token.slice(3)}`, `${token}.extra`, `${token}==`, "v1." + "a".repeat(600) + ".b"]) {
      expect(verifyUnsubscribeToken(bad, SECRET, now), String(bad)).toBeNull();
    }
  });

  it("refuses a validly signed payload that is not a link", () => {
    const forge = (payload: unknown) => {
      // Signed with the right key, so only the payload's shape is under test.
      const body = `v1.${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;
      const sig = createHmac("sha256", Buffer.from(SECRET, "base64url")).update(body).digest("base64url");
      return `${body}.${sig}`;
    };
    const valid = { o: link.outboxId, e: link.eventType, n: link.version, x: link.expiresAt };
    expect(verifyUnsubscribeToken(forge(valid), SECRET, now)).toEqual(link);
    for (const payload of [
      { ...valid, e: "workflow.unknown" },
      { ...valid, o: "not-a-uuid" },
      { ...valid, n: -1 },
      { ...valid, n: 1.5 },
      { ...valid, extra: true },
      [valid],
    ]) {
      expect(verifyUnsubscribeToken(forge(payload), SECRET, now), JSON.stringify(payload)).toBeNull();
    }
  });

  it("needs a secret of at least 32 bytes in base64url", () => {
    expect(NotificationLinkSecret.safeParse(SECRET).success).toBe(true);
    for (const bad of ["short", "x".repeat(42), "has spaces but is long enough to pass the length check"]) {
      expect(NotificationLinkSecret.safeParse(bad).success, bad).toBe(false);
    }
  });
});

describe("notification events", () => {
  it("has one critical notice, workflow.assigned, among the eight", () => {
    expect(NOTIFICATION_EVENTS).toHaveLength(8);
    expect(CRITICAL_NOTIFICATION_EVENTS).toEqual(["workflow.assigned"]);
    expect(NOTIFICATION_EVENTS.filter(isCriticalNotification)).toEqual(["workflow.assigned"]);
  });
});
