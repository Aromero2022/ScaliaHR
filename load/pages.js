// k6 load test (D36) against the local Docker stack. Each virtual user is one
// employee: it signs in once (straight to Supabase Auth, not through the
// rate-limited login form), then opens app pages with a reading pause between
// them, like a person would (THINK_MIN–THINK_MAX seconds, default 20–40: the
// workload model of D36). Scenarios run at the same time:
//   one_tenant      LOAD_VUS users (default 1,000) in tenant load-big
//   other_tenants   50 users in each of load-a, load-b and load-c
// Thresholds: page p95 < 500 ms, < 1 % failed requests, > 99 % checks; every
// page is also checked to show no other tenant's employees.
// That check also has a threshold of its own (rate==1): one such page fails the run.
// D63 (PR 2a): one employee in 25 is a team lead whose pages read their
// people through «Todos los reportes»; their page times are listed apart too.
// D54 (diagnostics only): sign-ins carry the phase too, and the retries after a
// failed sign-in are counted per phase. Both are listed in the summary; neither
// is a page request, so the page p95 that D36 reads is the same set of samples.
import http from "k6/http";
import encoding from "k6/encoding";
import exec from "k6/execution";
import { check, sleep } from "k6";
import { SharedArray } from "k6/data";
import { Counter } from "k6/metrics";

const BASE_URL = __ENV.BASE_URL ?? "http://localhost:3000";
const SUPABASE_URL = __ENV.SUPABASE_URL ?? "http://localhost:54321";
const ANON_KEY = __ENV.ANON_KEY;
const COOKIE = __ENV.COOKIE_NAME ?? "sb-localhost-auth-token";
const VUS = Number(__ENV.LOAD_VUS ?? 1000);
const SMALL_VUS = Number(__ENV.SMALL_VUS ?? 50);
const HOLD = __ENV.HOLD ?? "4m";
const RAMP = __ENV.RAMP ?? "2m";
const RAMP_SECONDS = Number(RAMP.replace(/s$/, "").replace(/(\d+)m$/, (_, m) => String(Number(m) * 60)));
const THINK_MIN = Number(__ENV.THINK_MIN ?? 20);
const THINK_MAX = Number(__ENV.THINK_MAX ?? 40);

// One copy of the accounts for every VU (each VU would otherwise parse its own).
const ACCOUNTS_FILE = __ENV.ACCOUNTS ?? "/out/accounts.json";
const ACCOUNTS = new SharedArray("accounts", () => JSON.parse(open(ACCOUNTS_FILE)).accounts);
const PASSWORD = new SharedArray("password", () => [JSON.parse(open(ACCOUNTS_FILE)).password])[0];
const TAGS = ["LoadGrande", "LoadAlfa", "LoadBravo", "LoadCharlie"];
// D54: one per failed sign-in, the sleep(5) before the VU tries again.
const signInRetries = new Counter("sign_in_retries");

/** "ramp" until RAMP has passed on the whole test's clock, then "steady" (ramp-down included). */
function currentPhase() {
  return exec.instance.currentTestRunDuration / 1000 < RAMP_SECONDS ? "ramp" : "steady";
}

const stages = (target) => [
  { duration: RAMP, target },
  { duration: HOLD, target },
  { duration: "20s", target: 0 },
];

export const options = {
  scenarios: {
    one_tenant: { executor: "ramping-vus", stages: stages(VUS), env: { TENANT: "load-big" }, gracefulRampDown: "10s" },
    ...Object.fromEntries(
      ["load-a", "load-b", "load-c"].map((tenant) => [
        `other_tenants_${tenant}`,
        { executor: "ramping-vus", stages: stages(SMALL_VUS), env: { TENANT: tenant }, gracefulRampDown: "10s" },
      ]),
    ),
  },
  // The gate is the steady state: every user signed in and reading. Ramp-up
  // (1,150 bcrypt sign-ins in RAMP) is measured and reported too, not gated.
  thresholds: {
    "http_req_duration{kind:page,phase:steady}": ["p(95)<500"],
    "http_req_duration{kind:page,phase:ramp}": ["max>=0"], // listed in the summary only
    "http_req_failed{kind:page}": ["rate<0.01"],
    checks: ["rate>0.99"],
    // Tenant isolation has no tolerance: a single page that shows another
    // tenant's employees fails the run (the line above lets 1 % of checks fail).
    "checks{check:no other tenant's employees}": ["rate==1"],
    // D54: listed in the summary only, like the ramp line above.
    "http_reqs{kind:auth,phase:ramp}": ["count>=0"],
    "http_reqs{kind:auth,phase:steady}": ["count>=0"],
    "sign_in_retries{phase:ramp}": ["count>=0"],
    "sign_in_retries{phase:steady}": ["count>=0"],
    // D63 (PR 2a), listed in the summary only: the team leads' pages, read
    // through «Todos los reportes» where the schema has it (load/seed.mjs).
    "http_req_duration{kind:page,phase:steady,who:manager}": ["max>=0"],
  },
  summaryTrendStats: ["avg", "med", "p(90)", "p(95)", "p(99)", "max"],
  // Keep each user's session across iterations, as a browser would (k6 clears
  // the cookie jar between iterations by default).
  noCookiesReset: true,
};

// What a session cookie of @supabase/ssr looks like: "base64-" + base64url(JSON),
// split into .0, .1… chunks past 3180 characters.
function sessionCookies(session) {
  const value = `base64-${encoding.b64encode(JSON.stringify(session), "rawurl")}`;
  if (value.length <= 3180) return { [COOKIE]: value };
  const chunks = {};
  for (let i = 0; i * 3180 < value.length; i++) chunks[`${COOKIE}.${i}`] = value.slice(i * 3180, (i + 1) * 3180);
  return chunks;
}

const PAGES = [
  { path: "/dashboard", weight: 3 },
  { path: "/employees", weight: 3 },
  { path: "/employees?page=2", weight: 1 },
  { path: "/employees?q=Empleado%201", weight: 2 },
  { path: "/org-chart", weight: 1 },
  { path: "/performance", weight: 2 },
  { path: "/skills-hub", weight: 1 },
  { path: "/profile", weight: 1 },
];
const WEIGHTED = PAGES.flatMap((page) => Array(page.weight).fill(page.path));

let signedIn = false;
let myAccount = null;

/** This VU's account: the n-th of its tenant (VU ids are unique across scenarios). */
function accountFor(tenant) {
  const own = [];
  for (let i = 0; i < ACCOUNTS.length; i++) if (ACCOUNTS[i].tenant === tenant) own.push(i);
  return ACCOUNTS[own[(exec.vu.idInTest - 1) % own.length]];
}

function signIn() {
  const account = (myAccount = accountFor(__ENV.TENANT));
  const phase = currentPhase();
  const res = http.post(
    `${SUPABASE_URL}/auth/v1/token?grant_type=password`,
    JSON.stringify({ email: account.email, password: PASSWORD }),
    { headers: { apikey: ANON_KEY, "Content-Type": "application/json" }, tags: { kind: "auth", phase } },
  );
  if (!check(res, { "signed in": (r) => r.status === 200 })) {
    signInRetries.add(1, { phase });
    return false;
  }
  const jar = http.cookieJar();
  for (const [name, value] of Object.entries(sessionCookies(res.json()))) jar.set(BASE_URL, name, value);
  return true;
}

export default function () {
  if (!signedIn) {
    signedIn = signIn();
    if (!signedIn) {
      sleep(5);
      return;
    }
  }
  const path = WEIGHTED[Math.floor(Math.random() * WEIGHTED.length)];
  const phase = currentPhase();
  const who = myAccount.manager ? "manager" : "employee";
  const res = http.get(`${BASE_URL}${path}`, { redirects: 0, tags: { kind: "page", page: path.split("?")[0], phase, who } });
  const ownTag = myAccount.tag;
  check(res, {
    "page 200": (r) => r.status === 200,
    "no other tenant's employees": (r) => TAGS.every((tag) => tag === ownTag || !String(r.body).includes(tag)),
  });
  sleep(THINK_MIN + Math.random() * (THINK_MAX - THINK_MIN));
}
