// D64 (Phase 11, PR 3c): the next request in BOTH web processes (D36) sees a
// module turned off and a tenant suspended. Nothing is kept across requests
// (option A), so the first request that reaches each process after the change
// is already refused. The web says which process answered only on this stack:
// CI's e2e jobs (D72) start it with SCALIA_TEST_WEB_PROCESS_HEADER=1
// (lib/log/process-header.ts). Each request opens its own connection, so the
// cluster's primary hands requests to both processes. The module goes off with
// the administrator's own action on «Módulos activos»; the suspension is the
// platform's (D21), in the database. Both are undone in `finally`.
//
// D68 (Phase 11, PR 6a, decision 4): unlike the modules, the tenant's time
// zone is kept by each process, 50 s (TENANT_TIME_ZONE_REVALIDATE_SECONDS,
// tenantTimeZoneTag). The zone is written in the database, so no process
// revalidates it: both show the old zone until their cache expires, and the
// new one at most 60 s after the write. «Registro de auditoría» shows its
// newest entry in the tenant's zone; the test measures when each process
// first shows it in the new zone, and puts the old zone back the same way.
import { expect, test, type APIRequestContext, type Browser, type Page } from "@playwright/test";
import { withDb } from "./support/local-stack";
import { storageStatePath } from "./support/env";
import { openProtected } from "./support/pages";
import { DEMO_TIME_ZONE, instantIn, newestAuditInstant, storedTimeZone, untilBothShow, writeTimeZone } from "./support/tenant-zone";

const HEADER = "x-scalia-web-process";
const MODULES = "/admin-center/modules";
const PERFORMANCE = "/performance";
const DEMO_TENANT = "a0000000-0000-0000-0000-000000000001";
/** Enough for both processes to answer many times over; a process that never answers fails the test. */
const MAX_REQUESTS = 60;

type Answer = { process: string; status: number; location: string | null; body: string };

async function get(request: APIRequestContext, path: string): Promise<Answer> {
  const response = await request.get(path, { maxRedirects: 0, headers: { connection: "close" } });
  const pid = response.headers()[HEADER];
  expect(pid, `the web did not say which process answered: start the stack with SCALIA_TEST_WEB_PROCESS_HEADER=1`).toMatch(/^[1-9][0-9]*$/);
  return { process: pid ?? "", status: response.status(), location: response.headers()["location"] ?? null, body: await response.text() };
}

/** Requests until both processes have answered; every answer goes through `check`. Returns the first answer of each process, with its position. */
async function untilBothAnswer(request: APIRequestContext, path: string, check: (answer: Answer) => void) {
  const first = new Map<string, { at: number; answer: Answer }>();
  for (let at = 1; at <= MAX_REQUESTS && first.size < 2; at++) {
    const answer = await get(request, path);
    check(answer);
    if (!first.has(answer.process)) first.set(answer.process, { at, answer });
  }
  expect(first.size, `only ${first.size} web process answered in ${MAX_REQUESTS} requests`).toBe(2);
  return [...first.values()];
}

// The page's own heading: only a response that rendered the module has it.
const MODULE_HEADING = "Desempeño y Objetivos";
// (protected)/loading.tsx streams the shell first, so the page's redirect() arrives in a 200 as
// Next.js's refresh to the destination instead of a 307: the browser goes there and the page never renders.
const STREAMED_REDIRECT = /<meta id="__next-page-redirect" http-equiv="refresh" content="\d+;url=\/dashboard"/;

const served = (answer: Answer) => {
  expect(answer.status, `process ${answer.process}`).toBe(200);
  expect(answer.body, `process ${answer.process} did not render the module`).toContain(MODULE_HEADING);
};
const refusedToDashboard = (answer: Answer) => {
  expect(answer.body, `process ${answer.process} rendered the module`).not.toContain(MODULE_HEADING);
  if (answer.status === 200) {
    expect(answer.body, `process ${answer.process} answered 200 without the redirect`).toMatch(STREAMED_REDIRECT);
    return;
  }
  expect([303, 307, 308], `process ${answer.process} answered ${answer.status}`).toContain(answer.status);
  expect(new URL(answer.location ?? "", "http://x").pathname).toBe("/dashboard");
};
const notFound = (answer: Answer) => {
  expect(answer.status, `process ${answer.process}`).toBe(404);
  expect(answer.body).not.toContain(MODULE_HEADING);
};

async function admin(browser: Browser): Promise<{ page: Page; close: () => Promise<void> }> {
  const context = await browser.newContext({ storageState: storageStatePath("admin") });
  return { page: await context.newPage(), close: () => context.close() };
}

async function switchPerformance(page: Page, to: "on" | "off") {
  await openProtected(page, MODULES);
  if (to === "off") {
    await page.getByRole("button", { name: "Desactivar Desempeño y metas", exact: true }).click();
    await page.getByRole("dialog", { name: "Desactivar Desempeño y metas" }).getByRole("button", { name: "Desactivar módulo" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Desactivamos Desempeño y metas." })).toBeVisible({ timeout: 15_000 });
  } else {
    await page.getByRole("button", { name: "Activar Desempeño y metas", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: "Activamos Desempeño y metas." })).toBeVisible({ timeout: 15_000 });
  }
}

const AUDIT = "/admin-center/audit-log";
const OTHER_ZONE = "Asia/Tokyo";
/** D68 decision 4: at most 60 s with the old zone in a process. */
const ZONE_BOUND_MS = 60_000;
/**
 * Under the zone's cache (TENANT_TIME_ZONE_REVALIDATE_SECONDS, 50 s), most of it: on the way back, the process that was
 * the last to show the new zone had just refreshed its entry, so it keeps the new zone about that long. A process
 * that kept nothing would answer within a second.
 */
const ZONE_CACHE_FLOOR_MS = 40_000;

const suspend = (on: boolean) =>
  withDb((db) => db.query("UPDATE public.tenants SET suspended_at = CASE WHEN $2 THEN now() END WHERE id = $1", [DEMO_TENANT, on]));

test.describe.serial("La siguiente petición en los 2 procesos (D64, PR 3c)", () => {
  test("un módulo apagado: la primera petición a cada proceso ya se rechaza", async ({ browser }) => {
    test.setTimeout(180_000);
    const { page, close } = await admin(browser);
    let switchedOff = false;
    try {
      // Both processes serve the module's page, so both have read the flags with the module on.
      await untilBothAnswer(page.request, PERFORMANCE, served);
      await switchPerformance(page, "off");
      switchedOff = true;
      const first = await untilBothAnswer(page.request, PERFORMANCE, refusedToDashboard);
      test.info().annotations.push({
        type: "D64",
        description: `módulo apagado: primera petición a cada proceso en las posiciones ${first.map((f) => f.at).join(" y ")}, las dos rechazadas`,
      });
      await switchPerformance(page, "on");
      switchedOff = false;
      await untilBothAnswer(page.request, PERFORMANCE, served);
    } finally {
      if (switchedOff) await switchPerformance(page, "on");
      await close();
    }
  });

  test("un tenant suspendido: la primera petición a cada proceso ya es 404", async ({ browser }) => {
    test.setTimeout(120_000);
    const { page, close } = await admin(browser);
    let suspended = false;
    try {
      await untilBothAnswer(page.request, PERFORMANCE, served);
      await suspend(true);
      suspended = true;
      const first = await untilBothAnswer(page.request, PERFORMANCE, notFound);
      test.info().annotations.push({
        type: "D64",
        description: `tenant suspendido: primera petición a cada proceso en las posiciones ${first.map((f) => f.at).join(" y ")}, las dos 404`,
      });
      await suspend(false);
      suspended = false;
      await untilBothAnswer(page.request, PERFORMANCE, served);
    } finally {
      if (suspended) await suspend(false);
      await close();
    }
  });

  test("la zona horaria de la empresa: los 2 procesos la muestran a más tardar 60 s después", async ({ browser }) => {
    test.setTimeout(300_000);
    const { page, close } = await admin(browser);
    let written = false;
    try {
      expect(await storedTimeZone(), "the test starts from the demo zone").toBe(DEMO_TIME_ZONE);
      const at = await newestAuditInstant();
      // Both processes show the demo zone, so both have it cached from about now on.
      await untilBothShow(page.request, AUDIT, instantIn(at, DEMO_TIME_ZONE), { since: Date.now(), timeoutMs: ZONE_BOUND_MS });
      const since = Date.now();
      await writeTimeZone(OTHER_ZONE);
      written = true;
      const changed = await untilBothShow(page.request, AUDIT, instantIn(at, OTHER_ZONE), { since, timeoutMs: ZONE_BOUND_MS });
      const backSince = Date.now();
      await writeTimeZone(DEMO_TIME_ZONE);
      written = false;
      const back = await untilBothShow(page.request, AUDIT, instantIn(at, DEMO_TIME_ZONE), { since: backSince, timeoutMs: ZONE_BOUND_MS });
      const ms = (shown: Map<string, number>) => [...shown.values()].map((m) => `${(m / 1000).toFixed(1)} s`).join(" y ");
      test.info().annotations.push({ type: "D68", description: `zona nueva en los 2 procesos a los ${ms(changed)}; de regreso a los ${ms(back)}` });
      // untilBothShow fails once ZONE_BOUND_MS pass; an answer that came in time is still checked against them.
      for (const shown of [changed, back]) {
        for (const m of shown.values()) expect(m, `a process showed the old zone ${m} ms after the write`).toBeLessThanOrEqual(ZONE_BOUND_MS);
      }
      expect(Math.max(...back.values()), "a process kept the zone it had just cached (the cache exists)").toBeGreaterThanOrEqual(ZONE_CACHE_FLOOR_MS);
    } finally {
      try {
        if (written) await writeTimeZone(DEMO_TIME_ZONE);
      } finally {
        await close();
      }
    }
  });
});
