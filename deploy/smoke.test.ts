import { createHash } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import { expect, test, vi } from "vitest";
import { NETWORK_FRESH_PERSON_SITES } from "../packages/core/src/svc/network-delegation.ts";
import { APP_IDS, APPS, PAGES_PROJECT, type AppId } from "../packages/platform/src/apps.ts";
import { getCaseById } from "../scripts/live-test/manifest.ts";
import { runPreflight } from "../scripts/live-test/preflight.ts";
import { PROBE_REGISTRY } from "../scripts/live-test/probes.ts";
import { buildReportSummary } from "../scripts/live-test/report.ts";
import { createEmptyState, markManualCase, recordCaseResult, selectRunnableCases } from "../scripts/live-test/state.ts";
import { smoke } from "./smoke.ts";

const origins = Object.fromEntries(APP_IDS.map(app => [app, `https://${app}.staging.example.test`]));

async function siteServer() {
  const requests: Array<{ app: AppId; method: string; path: string }> = [];
  const faults = { staleSlop: false, wrongFriendsAuthority: false, acceptedFriendsWrite: false, otpSlop: false, differentAuthBuild: false };
  const server = createServer((req, res) => {
    const host = String(req.headers["x-fixture-site"]);
    const app = APP_IDS.find(id => `https://${host}` === origins[id] || host === `${PAGES_PROJECT[id]}.pages.dev` ||
      `https://${host}` === NETWORK_FRESH_PERSON_SITES[id]);
    const path = req.url ?? "/";
    if (!app) {
      res.writeHead(404).end();
      return;
    }
    requests.push({ app, method: req.method ?? "", path });
    const stale = app === "slop" && faults.staleSlop;
    const skill = PAGES_PROJECT[app];
    const text = `name: ${skill}\n`;
    const digest = `sha256:${createHash("sha256").update(text).digest("hex")}`;
    switch (path) {
      case "/":
        res.writeHead(200, {
          "content-type": "text/html",
          "content-security-policy": stale ? "frame-ancestors 'self'; frame-ancestors 'none'" : "frame-ancestors 'none'",
          "strict-transport-security": "max-age=31536000; includeSubDomains",
          "x-content-type-options": "nosniff",
          "x-frame-options": "DENY",
        }).end("<html></html>");
        break;
      case "/SKILL.md":
      case `/.well-known/agent-skills/${skill}/SKILL.md`:
        res.writeHead(200, { "content-type": "text/markdown" }).end(text);
        break;
      case "/.well-known/agent-skills/index.json":
        json(res, { skills: [{ name: skill, digest: stale ? "sha256:abc" : digest }] });
        break;
      case "/privacy":
        res.writeHead(200).end("Privacy");
        break;
      case "/terms":
        res.writeHead(200).end(stale ? "Draft terms" : "Terms");
        break;
      case "/join":
        if (app === "peon") res.writeHead(200).end("Join");
        else if (req.method === "GET") res.writeHead(302, { location: "/" }).end();
        else if (app === "friends" && faults.acceptedFriendsWrite) res.writeHead(204).end();
        else res.writeHead(405, { allow: "GET, HEAD" }).end();
        break;
      case "/settings/":
        res.writeHead(stale ? 200 : 404).end();
        break;
      case "/api/app":
        res.setHeader("x-network-build", "site-fixture-build");
        json(res, { id: app, domain: app === "friends" && faults.wrongFriendsAuthority ? APPS[app].domain : host });
        break;
      case "/api/auth/mode":
        res.setHeader("x-network-build", faults.differentAuthBuild ? "other-fixture-build" : "site-fixture-build");
        json(res, { mode: faults.otpSlop && app === "slop" ? "otp" : "cloud" });
        break;
      default:
        res.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve, reject) => server.listen(0, "127.0.0.1", resolve).once("error", reject));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("The HTTP fixture did not bind");
  const request = globalThis.fetch;
  const fetchFn: typeof fetch = async (input, init) => {
    const source = new URL(String(input));
    const headers = new Headers(init?.headers);
    headers.set("x-fixture-site", source.host);
    return request(`http://127.0.0.1:${address.port}${source.pathname}`, { ...init, headers });
  };
  const close = () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return { requests, faults, fetchFn, close };
}

function json(res: ServerResponse, value: object) {
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
}

test("production smoke verifies published bytes, effective headers, terms and retired routes with GET only", async () => {
  const server = await siteServer();
  try {
    const base = "https://slop-date.pages.dev";
    const healthy = await smoke(base, "slop", { api: true, fetchFn: server.fetchFn });
    expect(healthy.filter(check => !check.ok)).toEqual([]);

    server.faults.staleSlop = true;
    const stale = await smoke(base, "slop", { api: true, fetchFn: server.fetchFn });
    expect(stale.filter(check => !check.ok).map(check => check.name)).toEqual([
      "/ has the security headers",
      "skills index digest matches /SKILL.md",
      "/terms has no draft markers",
      "GET /settings/ is 404",
    ]);
    expect(new Set(server.requests.map(request => request.method))).toEqual(new Set(["GET"]));
  } finally {
    await server.close();
  }
});

test("opt-in Cloud smoke requires Cloud mode and the same backend build on each approved Pages host", async () => {
  const server = await siteServer();
  try {
    const options = { cloudAuth: true, fetchFn: server.fetchFn };
    const slop = NETWORK_FRESH_PERSON_SITES.slop;
    server.faults.otpSlop = true;
    expect((await smoke(slop, "slop", options)).filter(check => !check.ok).map(check => check.name))
      .toEqual(["GET /api/auth/mode answers Cloud"]);
    expect((await smoke(slop, "slop", { api: true, fetchFn: server.fetchFn })).filter(check => !check.ok)).toEqual([]);

    server.faults.otpSlop = false;
    server.requests.length = 0;
    for (const origin of [NETWORK_FRESH_PERSON_SITES.friends, "https://slop.date", `${slop}/x`, "http://127.0.0.1:4900"]) {
      expect(await smoke(origin, "slop", options)).toMatchObject([{ ok: false }]);
    }
    expect(server.requests).toEqual([]);

    for (const app of APP_IDS) {
      const result = await smoke(NETWORK_FRESH_PERSON_SITES[app], app, options);
      expect(result.filter(check => !check.ok)).toEqual([]);
    }
    expect(server.requests.filter(({ path }) => path === "/api/auth/mode").map(({ app }) => app)).toEqual(APP_IDS);
    expect(new Set(server.requests.map(({ method }) => method))).toEqual(new Set(["GET"]));

    server.faults.differentAuthBuild = true;
    expect((await smoke(slop, "slop", options)).filter(check => !check.ok).map(check => check.name))
      .toEqual(["Cloud auth and app identity use the same backend build"]);
  } finally {
    await server.close();
  }
});

test("LT-SITE-01 requires and qualifies all staging authorities before testing retired writes", async () => {
  const server = await siteServer();
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(server.fetchFn);
  try {
    const caseDef = getCaseById("LT-SITE-01")!;
    const probe = PROBE_REGISTRY[caseDef.probeKey];
    const envFor = (sites: object) => ({ PLATFORM_ENV: "staging", STAGING_SITE_ORIGINS: JSON.stringify(sites) });
    const run = (sites: object) => probe({
      caseDef, cwd: process.cwd(), remainingBudgetUsd: 0, remainingRequests: 0, env: envFor(sites),
    });

    const partial = { slop: origins.slop };
    const preflight = await runPreflight([caseDef], { env: envFor(partial), skipNetworkChecks: true });
    expect(preflight.cases[0]).toMatchObject({ classification: "blocked", reasons: [
      "Set STAGING_SITE_ORIGINS to four distinct, non-production HTTPS site origins with non-local hostnames.",
    ] });
    expect((await run(partial)).status).toBe("blocked");
    expect((await run({ ...origins, slop: "https://slop-date.pages.dev" })).status).toBe("blocked");
    expect(server.requests).toEqual([]);

    server.faults.wrongFriendsAuthority = true;
    const misrouted = await run(origins);
    expect(misrouted).toMatchObject({ status: "failed", summary: "friends GET /api/app answers JSON for this app" });
    expect(server.requests.filter(request => request.method === "POST").map(request => request.app).sort()).toEqual(["ntwrk", "slop"]);

    server.faults.wrongFriendsAuthority = false;
    server.faults.acceptedFriendsWrite = true;
    const accepted = await run(origins);
    expect(accepted).toMatchObject({ status: "failed", summary: "friends POST /join is 405 with Allow: GET, HEAD" });

    server.faults.acceptedFriendsWrite = false;
    server.requests.length = 0;
    expect((await run(origins)).status).toBe("passed");
    expect(new Set(server.requests.map(request => request.app))).toEqual(new Set(APP_IDS));
    expect(server.requests.filter(request => request.method === "POST").map(request => request.app).sort()).toEqual(["friends", "ntwrk", "slop"]);

    server.requests.length = 0;
    server.faults.otpSlop = true;
    expect(await run(NETWORK_FRESH_PERSON_SITES)).toMatchObject({
      status: "failed", summary: "slop GET /api/auth/mode answers Cloud",
    });
    expect(server.requests.filter(request => request.path === "/api/auth/mode").map(request => request.app).sort())
      .toEqual(["friends", "ntwrk", "peon", "slop"]);
    expect(server.requests.some(request => request.app === "slop" && request.method === "POST")).toBe(false);
  } finally {
    fetchSpy.mockRestore();
    await server.close();
  }
});

test("an old LT-SITE-01 receipt does not qualify this staging matrix", () => {
  const caseDef = getCaseById("LT-SITE-01")!;
  const state = createEmptyState();
  recordCaseResult(state, { ...caseDef, probeKey: "http_staging_probe" }, { status: "passed" });

  expect(selectRunnableCases([caseDef], state).run).toEqual([caseDef]);
  expect(buildReportSummary([caseDef], state, "fixture-state.json").bySuite.site.passed).toBe(0);

  expect(() => markManualCase(state, caseDef, "pass", "")).toThrow("Record evidence");
  recordCaseResult(state, caseDef, { status: "passed" });
  expect(selectRunnableCases([caseDef], state).skipped).toEqual([caseDef]);
  expect(buildReportSummary([caseDef], state, "fixture-state.json").bySuite.site.passed).toBe(1);
});
