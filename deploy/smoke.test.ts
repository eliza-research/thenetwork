import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { NETWORK_FRESH_PERSON_SITES } from "../packages/core/src/svc/network-delegation.ts";
import { APP_IDS, PAGES_PROJECT, type AppId } from "../packages/platform/src/apps.ts";
import { runCli } from "../scripts/live-test/cli.ts";
import { loadState, readCaseLog, saveState } from "../scripts/live-test/state.ts";
import type { EnvMap } from "../scripts/live-test/types.ts";
import { smoke } from "./smoke.ts";

const STAGING_ORIGINS = Object.fromEntries(APP_IDS.map(app => [app, `https://${PAGES_PROJECT[app]}-fixture.pages.dev`]));

async function siteServer() {
  const requests: Array<{ app: AppId; method: string; path: string }> = [];
  const faults = { staleSlop: false, badFriendsDigest: false, otpSlop: false, differentAuthBuild: false };
  const server = createServer((req, res) => {
    const host = String(req.headers["x-fixture-site"]);
    const app = APP_IDS.find(id => host === `${PAGES_PROJECT[id]}.pages.dev` ||
      `https://${host}` === NETWORK_FRESH_PERSON_SITES[id] || `https://${host}` === STAGING_ORIGINS[id]);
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
      case "/.well-known/network-release.json":
        json(res, { app, assetHash: "current", commitSha: "a".repeat(40), homeSha256: createHash("sha256").update("<html></html>").digest("hex") });
        break;
      case "/SKILL.md":
      case `/.well-known/agent-skills/${skill}/SKILL.md`:
        res.writeHead(200, { "content-type": "text/markdown" }).end(text);
        break;
      case "/.well-known/agent-skills/index.json":
        json(res, { skills: [{ name: skill, digest: stale || (app === "friends" && faults.badFriendsDigest) ? "sha256:abc" : digest }] });
        break;
      case "/.well-known/oauth-protected-resource/mcp":
      case "/mcp":
      case "/mcp/openai":
        json(res, {});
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
        else res.writeHead(405, { allow: "GET, HEAD" }).end();
        break;
      case "/settings/":
        res.writeHead(stale ? 200 : 404).end();
        break;
      case "/api/app":
        res.setHeader("x-network-build", "site-fixture-build");
        json(res, { id: app, domain: host });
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

test("LT-SITE-01 fails a fourth site's bad digest and requires fresh four-site deployment evidence", async () => {
  const server = await siteServer();
  const dir = mkdtempSync(join(tmpdir(), "live-test-site-smoke-"));
  const env = {
    PLATFORM_ENV: "staging",
    LIVE_TEST_BASE_URL: STAGING_ORIGINS.ntwrk,
    STAGING_SITE_ORIGINS: JSON.stringify(STAGING_ORIGINS),
  };
  const state = join(dir, "state.json");
  const logDir = join(dir, "logs");
  const callCli = async (argv: string[], caseEnv: EnvMap) => {
    const output: string[] = [];
    const code = await runCli({
      argv: [...argv, "--skip-network", "--state", state, "--log-dir", logDir, "--json"],
      cwd: dir,
      env: caseEnv,
      stdout: line => output.push(line),
    });
    return { code, payload: JSON.parse(output.join("\n")) };
  };
  const run = (caseEnv: EnvMap) => callCli(["run", "--only", "LT-SITE-01"], caseEnv);
  const expectGetMatrix = () => {
    expect(new Set(server.requests.map(request => request.app))).toEqual(new Set(APP_IDS));
    expect(new Set(server.requests.map(request => request.method))).toEqual(new Set(["GET"]));
    expect(server.requests.filter(request => request.path === "/api/app").map(request => request.app).sort()).toEqual([...APP_IDS].sort());
  };
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(server.fetchFn);
  try {
    server.faults.badFriendsDigest = true;
    const failure = await run(env);
    expect(failure).toMatchObject({ code: 1, payload: { executed: [{ status: "failed" }] } });
    expectGetMatrix();
    const failedLog = readCaseLog(join(logDir, "LT-SITE-01.json"));
    expect(failedLog?.details).toMatchObject({
      sites: expect.arrayContaining([expect.objectContaining({
        app: "friends",
        checks: expect.arrayContaining([{ ok: false, name: "skills index digest matches /SKILL.md", detail: "" }]),
      })]),
    });

    server.requests.length = 0;
    const beforeBlocked = fetchSpy.mock.calls.length;
    for (const invalidSites of [
      { ntwrk: STAGING_ORIGINS.ntwrk },
      { ...STAGING_ORIGINS, friends: NETWORK_FRESH_PERSON_SITES.friends },
    ]) {
      expect((await run({ ...env, STAGING_SITE_ORIGINS: JSON.stringify(invalidSites) })).payload)
        .toMatchObject({ executed: [{ status: "blocked" }] });
    }
    expect(fetchSpy.mock.calls).toHaveLength(beforeBlocked);
    expect(server.requests).toEqual([]);

    server.faults.badFriendsDigest = false;
    const stored = loadState(state);
    const prior = stored.cases["LT-SITE-01"];
    expect(prior?.status).toBe("blocked");
    if (!prior) throw new Error("LT-SITE-01 did not record a checkpoint");
    stored.cases["LT-SITE-01"] = { ...prior, status: "passed", probeKey: "http_staging_probe" };
    saveState(state, stored);
    const success = await run({ ...env, LIVE_TEST_BASE_URL: undefined });
    expect(success).toMatchObject({ code: 0, payload: { executed: [{ status: "passed" }], skippedCount: 0 } });
    expectGetMatrix();
    server.requests.length = 0;
    expect((await run(env)).payload).toMatchObject({ executed: [], skippedCount: 1 });
    expect(await callCli(["mark-manual", "LT-SITE-01", "--pass"], env)).toMatchObject({
      code: 1, payload: { error: expect.stringContaining("four-site staging smoke checks") },
    });
    expect(loadState(state).cases["LT-SITE-01"]?.status).toBe("passed");
    expect(server.requests).toEqual([]);
  } finally {
    fetchSpy.mockRestore();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("release verification rejects healthy old artifacts and a different public host", async () => {
  const server = await siteServer();
  try {
    const origin = "https://slop-date.pages.dev";
    const release = { host: "slop-date.pages.dev", assetHash: "current", commitSha: "a".repeat(40) };
    const check = (expected: typeof release) => smoke(origin, "slop", { fetchFn: server.fetchFn, release: expected });
    expect((await check(release)).every(row => row.ok)).toBe(true);
    for (const stale of [{ host: "slop.date" }, { assetHash: "different" }, { commitSha: "b".repeat(40) }]) {
      expect.soft((await check({ ...release, ...stale })).some(row => !row.ok)).toBe(true);
    }
  } finally {
    await server.close();
  }
});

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
