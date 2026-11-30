import { createHash } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import { expect, test } from "vitest";
import { NETWORK_FRESH_PERSON_SITES } from "../packages/core/src/svc/network-delegation.ts";
import { APP_IDS, PAGES_PROJECT, type AppId } from "../packages/platform/src/apps.ts";
import { smoke } from "./smoke.ts";

async function siteServer() {
  const requests: Array<{ app: AppId; method: string; path: string }> = [];
  const faults = { staleSlop: false, otpSlop: false, differentAuthBuild: false };
  const server = createServer((req, res) => {
    const host = String(req.headers["x-fixture-site"]);
    const app = APP_IDS.find(id => host === `${PAGES_PROJECT[id]}.pages.dev` ||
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
