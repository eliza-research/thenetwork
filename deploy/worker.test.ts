import { createHmac } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Test from "@alchemy.run/test/Vitest";
import { expect } from "@effect/vitest";
import * as Alchemy from "alchemy";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpClient from "effect/http/HttpClient";
import { verifyProxyHeaders } from "../packages/platform/src/proxy.ts";
import { hashAssetDirectory } from "../tools/vibestack/vibestack/alchemy.ts";
import {
  createWranglerWarmup,
  dnsStageSlug,
  PAGES_SITES,
  provisionPagesSites,
  resolveDeployPolicy,
  resolvePagesTarget,
  resolveStateBackendConfig,
  validateBackendOrigin,
  WRANGLER_VERSION,
} from "./alchemy-sites.ts";
import { RUN_WORKER_FIRST } from "./router.ts";
import TheNetworkStack from "../alchemy.run.ts";

const SITE_DIST = path.resolve(import.meta.dirname, "../sites/ntwrk.party/dist");
const WORKER_MAIN = path.join(SITE_DIST, "_worker.js");
const TEST_BEACON_SECRET = "loopback-only-beacon";
const TEST_PROXY_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef";

interface CapturedRequest {
  readonly method: string;
  readonly path: string;
  readonly verified: Awaited<ReturnType<typeof verifyProxyHeaders>>;
  readonly forwardedFor: string | undefined;
  readonly spoofedHost: string | undefined;
}

let captured: CapturedRequest[] = [];
let mockServer: Server | undefined;
let mockOrigin = "http://127.0.0.1:1";

async function startMockBackend(): Promise<string> {
  captured = [];
  const server = createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const reqPath = req.url ?? "/";
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (typeof value === "string") headers.set(key, value);
      else if (Array.isArray(value)) headers.set(key, value.join(", "));
    }
    if (reqPath === "/api/webhooks/beacon" && method === "POST") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const signature = createHmac("sha256", TEST_BEACON_SECRET).update(body).digest("hex");
      res.writeHead(signature === headers.get("x-beacon-signature") && JSON.parse(body).appId === "ntwrk" ? 204 : 403);
      res.end();
      return;
    }
    const verified = await verifyProxyHeaders(
      new Request(`http://127.0.0.1${reqPath}`, { method, headers }),
      TEST_PROXY_SECRET,
      Math.floor(Date.now() / 1000),
    );
    captured.push({
      method,
      path: reqPath,
      verified,
      forwardedFor: headers.get("x-forwarded-for") ?? undefined,
      spoofedHost: headers.get("x-ntwrk-proxy-host") ?? undefined,
    });
    if (reqPath.startsWith("/cal/")) {
      res.writeHead(200, { "content-type": "text/calendar; charset=utf-8" });
      res.end("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n");
      return;
    }
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ id: "ntwrk", verified: verified !== undefined }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  mockServer = server;
  const addr = server.address() as AddressInfo;
  mockOrigin = `http://127.0.0.1:${String(addr.port)}`;
  return mockOrigin;
}

const assets = hashAssetDirectory(SITE_DIST);

const EdgeRouterStack = Alchemy.Stack(
  "TheNetworkEdgeRouterTest",
  {
    providers: Cloudflare.providers(),
    state: Alchemy.inMemoryState(),
  },
  Effect.gen(function* () {
    const sites = yield* Effect.forEach(PAGES_SITES, site => Effect.gen(function* () {
      const dist = hashAssetDirectory(path.resolve(import.meta.dirname, "../sites", site.domain, "dist"));
      const worker = yield* Cloudflare.Worker(`EdgeRouter_${site.app}`, {
        main: path.join(dist.directory, "_worker.js"),
        bundle: false,
        workersDev: true,
        assets: { directory: dist.directory, hash: dist.hash, runWorkerFirst: [...RUN_WORKER_FIRST] },
        env: { APP_ID: site.app, SITE_HOST: site.domain, BACKEND_ORIGIN: mockOrigin },
      });
      return { app: site.app, project: site.project, url: worker.url.as<string>() };
    }));
    const signed = yield* Cloudflare.Worker("EdgeRouterSigned", {
      main: WORKER_MAIN,
      bundle: false,
      workersDev: true,
      assets: {
        directory: assets.directory,
        hash: assets.hash,
        runWorkerFirst: [...RUN_WORKER_FIRST],
      },
      env: {
        APP_ID: "ntwrk",
        SITE_HOST: "ntwrk.party",
        BACKEND_ORIGIN: mockOrigin,
        PLATFORM_PROXY_SECRET: TEST_PROXY_SECRET,
        TELEMETRY_SINK_URL: mockOrigin + "/api/webhooks/beacon",
        MARKETING_BEACON_SECRET: TEST_BEACON_SECRET,
      },
    });
    return {
      sites,
      signedUrl: signed.url.as<string>(),
    };
  }),
);

const { test, beforeAll, afterAll, deploy, destroy } = Test.make({
  providers: Cloudflare.providers(),
  dev: true,
});

const stack = beforeAll(
  Effect.gen(function* () {
    yield* Effect.promise(() => startMockBackend());
    return yield* deploy(EdgeRouterStack);
  }),
);

afterAll(
  Effect.gen(function* () {
    yield* destroy(EdgeRouterStack);
    yield* Effect.promise(
      () =>
        new Promise<void>((resolve) => {
          if (!mockServer) {
            resolve();
            return;
          }
          mockServer.close(() => resolve());
        }),
    );
  }),
);

test(
  "serves built static assets, skill files, retired paths, and fails closed without proxy secret in workerd",
  Effect.gen(function* () {
    const { sites } = yield* stack;
    expect(sites).toHaveLength(4);
    for (const { app, project, url } of sites) {
      const root = url.replace(/\/$/, "");
      const read = (route: string) => Effect.promise(() => fetch(root + route, { redirect: "manual" }));
      const skill = yield* read("/SKILL.md");
      expect(skill.status).toBe(200);
      expect(yield* Effect.promise(() => skill.text())).toContain(`name: ${project}`);
      const join = yield* read("/join");
      expect(join.status).toBe(app === "peon" ? 200 : 302);
      if (app !== "peon") expect(join.headers.get("location")).toBe("/");
      expect((yield* read("/settings")).status).toBe(404);
      expect((yield* read("/t/T-7F3K9Q")).status).toBe(app === "ntwrk" ? 200 : 404);
      expect((yield* read("/photos/add")).status).toBe(app === "slop" ? 200 : 404);
      expect((yield* read("/api/app")).status).toBe(503);
    }
    const base = sites.find(site => site.app === "ntwrk")!.url.replace(/\/$/, "");

    const home = yield* HttpClient.get(`${base}/`);
    expect(home.status).toBe(200);
    expect(home.headers["content-type"]).toContain("text/html");

    const index = yield* HttpClient.get(`${base}/.well-known/agent-skills/index.json`);
    expect(index.status).toBe(200);
    expect(yield* index.text).toContain("ntwrk-party");

    const apiUnconfigured = yield* HttpClient.get(`${base}/api/app`);
    expect(apiUnconfigured.status).toBe(503);
    expect(yield* apiUnconfigured.json).toEqual({ ok: false, error: "proxy_not_configured" });

    const missing = yield* HttpClient.get(`${base}/no-such-page-workerd`);
    expect(missing.status).toBe(404);
  }),
);

test(
  "signs forwarded /api/* and /cal/*.ics requests, strips spoofed headers, and injects security headers in workerd",
  Effect.gen(function* () {
    const { signedUrl } = yield* stack;
    const base = signedUrl.replace(/\/$/, "");
    captured = [];

    const apiRes = yield* Effect.promise(() =>
      fetch(`${base}/api/app?probe=1`, {
        headers: {
          "x-network-proxy-host": "evil.example",
          "x-ntwrk-proxy-host": "evil.example",
          "x-forwarded-for": "1.2.3.4",
        },
      }),
    );
    expect(apiRes.status).toBe(200);
    expect(yield* Effect.promise(() => apiRes.json())).toEqual({ id: "ntwrk", verified: true });
    expect(apiRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(apiRes.headers.get("referrer-policy")).toBe("no-referrer");
    expect(apiRes.headers.get("strict-transport-security")).toContain("max-age=31536000");

    expect(captured.length).toBe(1);
    expect(captured[0].path).toBe("/api/app?probe=1");
    expect(captured[0].verified).toMatchObject({ host: "ntwrk.party" });
    expect(captured[0].forwardedFor).toBeUndefined();
    expect(captured[0].spoofedHost).toBeUndefined();

    const calRes = yield* Effect.promise(() => fetch(`${base}/cal/meeting-123.ics`));
    expect(calRes.status).toBe(200);
    expect(yield* Effect.promise(() => calRes.text())).toContain("BEGIN:VCALENDAR");
    expect(captured.length).toBe(2);
    expect(captured[1].path).toBe("/cal/meeting-123.ics");
    expect(captured[1].verified).toMatchObject({ host: "ntwrk.party" });
  }),
);

test(
  "enforces fail-closed Alchemy deploy policy, DNS-safe stage slugs, and HTTPS backend origin validation",
  Effect.sync(() => {
    expect(PAGES_SITES.map((s) => s.project)).toEqual([
      "ntwrk-party",
      "slop-date",
      "peon-biz",
      "friends-help",
    ]);
    expect(() => resolveDeployPolicy("pr-42")).toThrow(/preview deployments are disabled/i);
    expect(dnsStageSlug("dev_shawwalters_thenetwork")).toMatch(/^[a-z0-9-]+$/);
    expect(dnsStageSlug("dev_shawwalters_thenetwork")).not.toContain("_");
    expect(validateBackendOrigin("https://api.ntwrk.party")).toBe("https://api.ntwrk.party");
    expect(() => validateBackendOrigin("http://api.ntwrk.party")).toThrow();
    expect(() => validateBackendOrigin("https://api.ntwrk.party/sub")).toThrow();
    const devPolicy = resolveDeployPolicy("dev_alice_work");
    expect(devPolicy.stageTarget.kind).toBe("dev");
    expect(devPolicy.stageSlug).toMatch(/^[a-z0-9-]+$/);

    const r2Env = {
      CLOUDFLARE_ACCOUNT_ID: " acc-123 ",
      R2_STATE_BUCKET: " alchemy-state ",
      R2_STATE_ACCESS_KEY_ID: " key-id ",
      R2_STATE_SECRET_ACCESS_KEY: " secret-key ",
      R2_STATE_PREFIX: "",
    };
    expect(resolveStateBackendConfig("dev_alice_work", "alchemy/thenetwork-sites/", r2Env)).toEqual({
      kind: "local",
    });
    expect(resolveStateBackendConfig("test_alice_work", "alchemy/thenetwork-sites/", r2Env)).toEqual({
      kind: "local",
    });
    expect(resolveStateBackendConfig("production", "alchemy/thenetwork-sites/", r2Env)).toEqual({
      kind: "r2",
      accountId: "acc-123",
      bucket: "alchemy-state",
      accessKeyId: "key-id",
      secretAccessKey: "secret-key",
      prefix: "alchemy/thenetwork-sites/",
    });
    expect(
      resolveStateBackendConfig("production", "alchemy/thenetwork-sites/", {
        ...r2Env,
        R2_STATE_PREFIX: " custom/prefix/ ",
      }),
    ).toMatchObject({ kind: "r2", prefix: "custom/prefix/" });
    expect(
      resolveStateBackendConfig("production", "alchemy/thenetwork-sites/", {
        ALCHEMY_STATE_STORE: " cloudflare ",
        CLOUDFLARE_ACCOUNT_ID: " acc-123 ",
      }),
    ).toEqual({ kind: "cloudflare", accountId: "acc-123" });
    expect(() =>
      resolveStateBackendConfig("production", "alchemy/thenetwork-sites/", {
        CLOUDFLARE_ACCOUNT_ID: "acc-123",
        R2_STATE_BUCKET: "",
        R2_STATE_ACCESS_KEY_ID: "",
        R2_STATE_SECRET_ACCESS_KEY: "",
      }),
    ).toThrow(/requires durable Alchemy state/);
    expect(() =>
      resolveStateBackendConfig("staging", "alchemy/thenetwork-sites/", {
        CLOUDFLARE_ACCOUNT_ID: "acc-123",
        R2_STATE_BUCKET: "alchemy-state",
        R2_STATE_ACCESS_KEY_ID: "key-id",
      }),
    ).toThrow(/requires durable Alchemy state/);
    expect(
      resolveStateBackendConfig("production", "alchemy/thenetwork-sites/", {
        CLOUDFLARE_ACCOUNT_ID: "acc-123",
        ALCHEMY_ALLOW_LOCAL_STATE: "1",
      }),
    ).toEqual({ kind: "local" });
    expect(
      resolveStateBackendConfig("staging", "alchemy/thenetwork-sites/", {
        ALCHEMY_ALLOW_LOCAL_STATE: "1",
      }),
    ).toEqual({ kind: "local" });
  }),
);

const PagesGraphStack = Alchemy.Stack(
  "TheNetworkPagesGraphTest",
  {
    providers: Cloudflare.providers(),
    state: Alchemy.inMemoryState(),
  },
  Effect.gen(function* () {
    const policy = resolveDeployPolicy("production");
    return yield* provisionPagesSites({
      stageTarget: policy.stageTarget,
      stageSlug: policy.stageSlug,
      commitSha: "a".repeat(40),
    });
  }),
);

test(
  "registers four distinct Pages projects, deploy actions, and smoke verification actions without LogicalId collision",
  Effect.gen(function* () {
    const compiled = yield* PagesGraphStack.pipe(
      Effect.provideService(Alchemy.Stage, "production"),
    );
    expect(Object.keys(compiled.resources).sort()).toEqual([
      "Pages_friends",
      "Pages_ntwrk",
      "Pages_peon",
      "Pages_slop",
    ]);
    expect(Object.keys(compiled.actions).sort()).toEqual([
      "Deploy_friends",
      "Deploy_ntwrk",
      "Deploy_peon",
      "Deploy_slop",
      "Verify_friends",
      "Verify_ntwrk",
      "Verify_peon",
      "Verify_slop",
    ]);
    for (const site of PAGES_SITES) {
      const verifyAction = compiled.actions[`Verify_${site.app}`];
      expect(verifyAction?.LogicalId).toBe(`Verify_${site.app}`);
      expect(verifyAction?.Input).toMatchObject({ app: site.app, publicHost: site.domain });
      expect("commitSha" in (verifyAction?.Input as Record<string, unknown>)).toBe(true);
    }
  }),
);

const StagingPagesGraphStack = Alchemy.Stack(
  "TheNetworkStagingPagesGraphTest",
  {
    providers: Cloudflare.providers(),
    state: Alchemy.inMemoryState(),
  },
  Effect.gen(function* () {
    const policy = resolveDeployPolicy("staging");
    return yield* provisionPagesSites({
      stageTarget: policy.stageTarget,
      stageSlug: policy.stageSlug,
      commitSha: "b".repeat(40),
      isDev: false,
    });
  }),
);

const DevPagesGraphStack = Alchemy.Stack(
  "TheNetworkDevPagesGraphTest",
  {
    providers: Cloudflare.providers(),
    state: Alchemy.inMemoryState(),
  },
  Effect.gen(function* () {
    const policy = resolveDeployPolicy("dev_alice_work");
    return yield* provisionPagesSites({
      stageTarget: policy.stageTarget,
      stageSlug: policy.stageSlug,
      commitSha: "c".repeat(40),
      backendOrigin: policy.backendOrigin,
      isDev: true,
    });
  }),
);

test(
  "aligns non-production Pages productionBranch with deploy branch so project.subdomain serves staging deployments",
  Effect.gen(function* () {
    const prodPolicy = resolveDeployPolicy("production");
    expect("allowDeploy" in prodPolicy).toBe(false);
    expect(resolvePagesTarget(PAGES_SITES[0], prodPolicy.stageTarget, prodPolicy.stageSlug)).toEqual({
      projectName: "ntwrk-party",
      productionBranch: "main",
      branch: "main",
    });

    const stagingPolicy = resolveDeployPolicy("staging");
    expect(resolvePagesTarget(PAGES_SITES[0], stagingPolicy.stageTarget, stagingPolicy.stageSlug)).toEqual({
      projectName: "ntwrk-party-staging",
      productionBranch: "staging",
      branch: "staging",
    });

    const compiled = yield* StagingPagesGraphStack.pipe(
      Effect.provideService(Alchemy.Stage, "staging"),
    );
    for (const site of PAGES_SITES) {
      const project = compiled.resources[`Pages_${site.app}`];
      const deployAction = compiled.actions[`Deploy_${site.app}`];
      expect(project?.Props).toMatchObject({
        name: `${site.project}-staging`,
        productionBranch: "staging",
      });
      expect(deployAction?.Input).toMatchObject({
        branch: "staging",
      });
    }
  }),
);

test(
  "skips remote Pages projects and deploy/verify actions under local Alchemy dev mode",
  Effect.gen(function* () {
    const compiled = yield* DevPagesGraphStack.pipe(
      Effect.provideService(Alchemy.Stage, "dev_alice_work"),
    );
    expect(Object.keys(compiled.actions)).toEqual([]);
    for (const id of Object.keys(compiled.resources)) {
      expect(id.startsWith("Site_")).toBe(true);
    }
    expect(Object.keys(compiled.resources)).toContain("Site_ntwrk");
  }),
);

test(
  "pre-warms Wrangler CLI once across concurrent Pages deploys and recovers after failure",
  Effect.promise(async () => {
    let calls = 0;
    const seenArgs: (readonly string[])[] = [];
    const warmup = createWranglerWarmup(async (_command, args) => {
      calls += 1;
      seenArgs.push(args);
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    await Promise.all([warmup(), warmup(), warmup(), warmup()]);
    expect(calls).toBe(1);
    expect(seenArgs[0]).toEqual(["dlx", `wrangler@${WRANGLER_VERSION}`, "--version"]);

    let attempts = 0;
    const flakyWarmup = createWranglerWarmup(async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("transient");
      }
    });
    await expect(flakyWarmup()).rejects.toThrow("transient");
    await expect(flakyWarmup()).resolves.toBeUndefined();
    expect(attempts).toBe(2);
  }),
);

test(
  "scripts/alchemy.sh refuses mutating commands without NTWRK_ALLOW_DEPLOY=1 and allows read-only commands",
  Effect.sync(() => {
    const repoRoot = path.resolve(import.meta.dirname, "..");
    const script = path.join(repoRoot, "scripts/alchemy.sh");
    const env = { ...process.env };
    delete env.NTWRK_ALLOW_DEPLOY;

    const refusedCases: readonly (readonly string[])[] = [
      ["deploy"],
      ["destroy"],
      ["state", "list"],
      ["provider", "cloudflare", "token"],
      ["--unknown-flag", "deploy", "plan"],
      ["--help=false", "deploy"],
      ["--help", "false", "deploy"],
      ["--", "deploy"],
    ];
    for (const args of refusedCases) {
      const result = spawnSync("bash", [script, ...args], {
        cwd: repoRoot,
        env,
        encoding: "utf8",
      });
      expect(result.status, `expected exit 3 for: ${args.join(" ")}`).toBe(3);
      expect(result.stderr).toContain("NTWRK_ALLOW_DEPLOY=1");
    }

    const version = spawnSync("bash", [script, "--version"], {
      cwd: repoRoot,
      env,
      encoding: "utf8",
    });
    expect(version.status).toBe(0);

    const planHelp = spawnSync("bash", [script, "plan", "--help"], {
      cwd: repoRoot,
      env,
      encoding: "utf8",
    });
    expect(planHelp.status).toBe(0);
  }),
);

test(
  "keeps WRANGLER_VERSION identical across scripts/wrangler.sh, deploy/alchemy-sites.ts, and deploy-sites.yml",
  Effect.sync(() => {
    const repoRoot = path.resolve(import.meta.dirname, "..");
    const wranglerSh = readFileSync(path.join(repoRoot, "scripts/wrangler.sh"), "utf8");
    const workflow = readFileSync(path.join(repoRoot, ".github/workflows/deploy-sites.yml"), "utf8");
    const shMatch = wranglerSh.match(/^WRANGLER_VERSION="([^"]+)"$/m);
    const wfMatch = workflow.match(/^\s+WRANGLER_VERSION:\s*"([^"]+)"$/m);
    expect(shMatch?.[1]).toBe(WRANGLER_VERSION);
    expect(wfMatch?.[1]).toBe(WRANGLER_VERSION);
  }),
);

test(
  "serves /_t telemetry, /r/* shortlinks, and /t/<token> update handoff in workerd",
  Effect.gen(function* () {
    const { signedUrl } = yield* stack;
    const base = signedUrl.replace(/\/$/, "");

    const okTelemetry = yield* Effect.promise(() =>
      fetch(`${base}/_t`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: base,
        },
        body: JSON.stringify({ event: "site_visit", path: "/" }),
      }),
    );
    expect(okTelemetry.status).toBe(204);
    expect(okTelemetry.headers.get("cache-control")).toBe("no-store");

    const piiTelemetry = yield* Effect.promise(() =>
      fetch(`${base}/_t`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: base,
        },
        body: JSON.stringify({ event: "site_visit", ref: "alice@example.com" }),
      }),
    );
    expect(piiTelemetry.status).toBe(400);

    const crossSiteTelemetry = yield* Effect.promise(() =>
      fetch(`${base}/_t`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "sec-fetch-site": "cross-site",
          origin: "https://evil.example",
        },
        body: JSON.stringify({ event: "site_visit" }),
      }),
    );
    expect(crossSiteTelemetry.status).toBe(403);

    const qrRes = yield* Effect.promise(() => fetch(`${base}/r/EVT-NYC-1`, { redirect: "manual" }));
    expect(qrRes.status).toBe(302);
    expect(qrRes.headers.get("location")).toBe("/?qr=EVT-NYC-1");
    expect(qrRes.headers.get("cache-control")).toBe("no-store");

    const handoffToken = "T-234ABC";
    const handoffRes = yield* Effect.promise(() => fetch(`${base}/t/${handoffToken}`, { redirect: "manual" }));
    expect(handoffRes.status).toBe(200);
    expect(handoffRes.headers.get("cache-control")).toBe("no-store");
    expect(handoffRes.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(handoffRes.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(yield* Effect.promise(() => handoffRes.text())).toContain(handoffToken);
  }),
);

test(
  "alchemy.run.ts registers R2 buckets, Observatory worker, and fails closed when OBSERVATORY_ENABLED=true lacks OBSERVATORY_RUNTIME_CONFIG",
  Effect.gen(function* () {
    const prevEnabled = process.env.OBSERVATORY_ENABLED;
    const prevConfig = process.env.OBSERVATORY_RUNTIME_CONFIG;
    const prevLocalState = process.env.ALCHEMY_ALLOW_LOCAL_STATE;
    try {
      process.env.ALCHEMY_ALLOW_LOCAL_STATE = "1";
      process.env.OBSERVATORY_ENABLED = "true";
      delete process.env.OBSERVATORY_RUNTIME_CONFIG;
      const missingExit = yield* TheNetworkStack.pipe(
        Effect.provideService(Alchemy.Stage, "staging"),
        Effect.exit,
      );
      expect(Exit.isFailure(missingExit)).toBe(true);
      if (Exit.isFailure(missingExit)) {
        expect(Cause.pretty(missingExit.cause)).toMatch(/OBSERVATORY_RUNTIME_CONFIG/);
      }

      process.env.OBSERVATORY_RUNTIME_CONFIG = JSON.stringify({ PLATFORM_ENV: "staging" });
      const compiled = yield* TheNetworkStack.pipe(
        Effect.provideService(Alchemy.Stage, "staging"),
      );
      expect(Object.keys(compiled.resources)).toEqual(
        expect.arrayContaining([
          "Pages_ntwrk",
          "Pages_slop",
          "Pages_peon",
          "Pages_friends",
          "PhotosBucket",
          "BackupsBucket",
          "Observatory",
        ]),
      );
      expect(compiled.resources.PhotosBucket?.Props).toMatchObject({
        name: "ntwrk-photos-staging",
        publicAccess: false,
      });
      expect(compiled.resources.BackupsBucket?.Props).toMatchObject({
        name: "ntwrk-backups-staging",
        publicAccess: false,
      });
      const obsEnv = (compiled.resources.Observatory?.Props as { env?: Record<string, unknown> } | undefined)?.env;
      expect(obsEnv).toBeDefined();
      expect("OBSERVATORY_RUNTIME_CONFIG" in (obsEnv ?? {})).toBe(true);
    } finally {
      if (prevEnabled === undefined) delete process.env.OBSERVATORY_ENABLED;
      else process.env.OBSERVATORY_ENABLED = prevEnabled;
      if (prevConfig === undefined) delete process.env.OBSERVATORY_RUNTIME_CONFIG;
      else process.env.OBSERVATORY_RUNTIME_CONFIG = prevConfig;
      if (prevLocalState === undefined) delete process.env.ALCHEMY_ALLOW_LOCAL_STATE;
      else process.env.ALCHEMY_ALLOW_LOCAL_STATE = prevLocalState;
    }
  }),
);
