import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  auditExternalServices,
  computeContractHash,
  loadManifest,
  resolveManifestStatus,
} from "../../../tools/vibestack/vibestack/emulate/registry.ts";
import { runEmulateCommand } from "../../../tools/vibestack/vibestack/emulate/cli.ts";
import {
  assertNoSecrets,
  diffShapes,
  extractShape,
  REDACTED,
  redactHeaders,
  redactPayload,
  redactUrl,
  SecretLeakError,
  verifyEmulatorParity,
  type CapturedExchange,
} from "../../../tools/vibestack/vibestack/emulate/verify.ts";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");

const EXPECTED_COVERED_PRODUCTION_SERVICES = [
  "4over",
  "adzuna",
  "adzuna-api",
  "agentmail",
  "algolia",
  "apollo",
  "arxiv",
  "ashbyhq",
  "ats-ashby",
  "ats-greenhouse",
  "ats-lever",
  "austintexas",
  "aws",
  "blooio",
  "cityofchicago",
  "cityofnewyork",
  "clinicaltrials",
  "cloudflare",
  "cloudflare-ai",
  "discord",
  "dub",
  "elevenlabs",
  "eliza",
  "eventbrite",
  "eventbrite-api",
  "eventbrite-web",
  "eventbriteapi",
  "facebook",
  "fourover",
  "github",
  "google",
  "google-ads",
  "google-places",
  "greenhouse",
  "hedra",
  "hn-algolia",
  "instagram",
  "kling",
  "klingai",
  "lacity",
  "lever",
  "linkedin",
  "lob",
  "lu",
  "luma",
  "luma-api",
  "luma-web",
  "marketing-gmail",
  "meetup",
  "meetup-oauth",
  "meta-ads",
  "miamidade",
  "municipal-opendata",
  "ny",
  "nycgovparks",
  "openai",
  "openalex",
  "partiful",
  "partiful-web",
  "printful",
  "propublica",
  "reddit",
  "reddit-ads",
  "rentahuman",
  "resend",
  "sec",
  "sfgov",
  "stripe",
  "surplus",
  "surplusintelligence",
  "taskrabbit",
  "taskrabbit-api",
  "thumbtack",
  "thumbtack-api",
  "tiktok",
  "tiktok-ads",
  "tiktokapis",
  "tremendous",
  "turnstile",
  "twilio",
  "twilio-verify",
  "x",
  "x-ads",
  "yelp",
  "yelp-api",
  "yelp-mcp",
  "youtube",
] as const;

const KNOWN_NON_API_AUDIT_SLUGS = new Set<string>([
  "4over4",
  "airfreshmarketing",
  "assistmarketing",
  "atneventstaffing",
  "attackmarketing",
  "backstage",
  "bestypeimaging",
  "broadwaycrew",
  "collabstr",
  "doorhangerswork",
  "encorenationwide",
  "fiverr",
  "gigsmart",
  "gotprint",
  "instawork",
  "kineticevents",
  "moo",
  "mustardlane",
  "oppizi",
  "passionfroot",
  "powerdirect",
  "printleaf",
  "pushagency",
  "solopress",
  "streetteamsco",
  "thinkflyers",
  "trustedherd",
  "upwork",
  "victory-agency",
  "weareelevate",
  "wonolo",
  "www-eventbrite-co-uk",
  "www-instantprint-co-uk",
  "brooklynmuseum",
  "ca",
  "chatgpt",
  "childrenscouncil",
  "claude",
  "cursor",
  "grok",
  "hotpads",
  "illinois",
  "metro",
  "mta",
  "myflfamilies",
  "nyc",
  "opentable",
  "perplexity",
  "resy",
  "schema",
  "sfmta",
  "transitchicago",
  "friends",
  "marketing",
  "marketing-ops",
  "marketing-public",
  "ntwrk",
  "ops",
  "pages",
  "peon",
  "slop",
  "adzuna-default",
  "default-marketing-ops",
  "default-openai",
  "default-surplus",
  "invalid",
  "taskrabbit-default",
  "thumbtack-default",
]);

function walkTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkTsFiles(full, out);
    else if (entry.isFile() && full.endsWith(".ts")) out.push(full);
  }
  return out.sort();
}

describe("Vibestack 0.3.4 external-service emulation integration", () => {
  let srv: MockServicesServer;

  beforeAll(async () => {
    srv = await startMockServices({ seed: 42 });
  });

  afterAll(async () => {
    await srv.stop(true);
  });

  it("loads emulators/manifest.json cleanly, has zero stale/missing files, and covers all production external APIs", async () => {
    const manifest = loadManifest(REPO_ROOT);
    expect(manifest.version).toBe(1);
    expect(manifest.entries.length).toBeGreaterThanOrEqual(80);

    const status = resolveManifestStatus(REPO_ROOT, manifest);
    expect(status.exists).toBe(true);
    expect(status.summary.stale).toBe(0);
    for (const entry of status.entries) {
      expect(entry.missingFiles).toEqual([]);
      expect(entry.currentContractHash).toBe(entry.contractHash);
      expect(entry.contractHash).toBe(computeContractHash(REPO_ROOT, entry.files));
    }

    const audit = auditExternalServices(REPO_ROOT);
    const coveredSet = new Set(audit.covered.map((s) => s.service));
    for (const svc of EXPECTED_COVERED_PRODUCTION_SERVICES) {
      expect(coveredSet.has(svc), `Expected production external service "${svc}" to be covered in emulators/manifest.json`).toBe(true);
    }

    const unexpectedUncovered = audit.uncovered
      .map((s) => s.service)
      .filter((svc) => !KNOWN_NON_API_AUDIT_SLUGS.has(svc));
    expect(unexpectedUncovered).toEqual([]);

    const lines: string[] = [];
    const code = await runEmulateCommand(["status", "--json"], REPO_ROOT, {
      stdout: (line) => lines.push(line),
      stderr: (line) => lines.push(line),
    });
    expect(code).toBe(0);
    const parsed = JSON.parse(lines.join("\n")) as { ok: boolean; summary: { total: number; stale: number } };
    expect(parsed.ok).toBe(true);
    expect(parsed.summary.total).toBe(manifest.entries.length);
    expect(parsed.summary.stale).toBe(0);
  });

  it("exposes /__control/{reset,requests,state,fault} and maps x-vibestack-namespace / vibestack-ns onto x-mock-session", async () => {
    const preflight = await fetch(`${srv.url}/__control/reset`, {
      method: "OPTIONS",
      headers: { "access-control-request-headers": "content-type, x-vibestack-namespace" },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");

    const fullReset = await fetch(`${srv.url}/__control/reset`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ all: true }),
    });
    expect(fullReset.status).toBe(200);
    expect(await fullReset.json()).toEqual({ ok: true, reset: true, namespace: "*" });

    const llmAlpha = await fetch(`${srv.url}/llm/surplus/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer sk-secret-alpha-1234567890",
        "x-vibestack-namespace": "qa-alpha",
      },
      body: JSON.stringify({ model: "gpt-6-luna", messages: [{ role: "user", content: "alpha ping" }] }),
    });
    expect(llmAlpha.status).toBe(200);

    const llmBeta = await fetch(`${srv.url}/llm/openai/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer sk-secret-beta-1234567890",
        cookie: "other=1; vibestack-ns=qa-beta",
      },
      body: JSON.stringify({ model: "gpt-6-luna", messages: [{ role: "user", content: "beta ping" }] }),
    });
    expect(llmBeta.status).toBe(200);

    const protoReq = await fetch(`${srv.url}/municipal/nyc.json?$limit=2`, {
      headers: { "x-vibestack-namespace": "__proto__" },
    });
    expect(protoReq.status).toBe(200);
    const muniRows = (await protoReq.json()) as Array<{ event_id: string; title: string }>;
    expect(muniRows.length).toBeGreaterThan(0);

    const stateAlphaViaControl = (await (
      await fetch(`${srv.url}/__control/state?namespace=qa-alpha&service=llm`)
    ).json()) as { ok: boolean; namespace: string; state: { calls: unknown[] } };
    expect(stateAlphaViaControl.ok).toBe(true);
    expect(stateAlphaViaControl.namespace).toBe("qa-alpha");
    expect(stateAlphaViaControl.state.calls).toHaveLength(1);

    const stateAlphaViaMock = (await (
      await fetch(`${srv.url}/_mock/state/llm`, {
        headers: { "x-mock-session": "qa-alpha" },
      })
    ).json()) as { calls: unknown[] };
    expect(stateAlphaViaMock.calls).toHaveLength(1);

    const stateAll = (await (
      await fetch(`${srv.url}/__control/state?all=true`)
    ).json()) as { ok: boolean; namespaces: Record<string, { llmCalls: number }> };
    expect(stateAll.ok).toBe(true);
    expect(stateAll.namespaces["qa-alpha"]?.llmCalls).toBe(1);
    expect(stateAll.namespaces["qa-beta"]?.llmCalls).toBe(1);
    expect(Object.hasOwn(stateAll.namespaces, "__proto__")).toBe(false);

    const reqsAlpha = (await (
      await fetch(`${srv.url}/__control/requests?namespace=qa-alpha`)
    ).json()) as {
      ok: boolean;
      requests: Array<{
        namespace: string;
        method: string;
        path: string;
        headers: Record<string, string>;
        body: { model?: string };
      }>;
    };
    expect(reqsAlpha.ok).toBe(true);
    expect(reqsAlpha.requests).toHaveLength(1);
    expect(reqsAlpha.requests[0]!.namespace).toBe("qa-alpha");
    expect(reqsAlpha.requests[0]!.path).toBe("/llm/surplus/v1/chat/completions");
    expect(reqsAlpha.requests[0]!.headers.authorization).toBe("[redacted]");
    expect(reqsAlpha.requests[0]!.body.model).toBe("gpt-6-luna");

    const reqsAll = (await (
      await fetch(`${srv.url}/__control/requests?namespace=*`)
    ).json()) as { ok: boolean; requests: Array<{ namespace: string; path: string }> };
    expect(reqsAll.ok).toBe(true);
    expect(reqsAll.requests.map((r) => r.namespace)).toEqual(["qa-alpha", "qa-beta", "default"]);

    const armRes = await fetch(`${srv.url}/__control/fault`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-vibestack-namespace": "qa-alpha",
      },
      body: JSON.stringify({
        method: "POST",
        path: "/llm/surplus/*",
        status: 429,
        retryAfter: 7,
        body: { error: "rate_limited" },
        remaining: 1,
      }),
    });
    expect(armRes.status).toBe(200);
    const armedBody = (await armRes.json()) as { ok: boolean; armed: unknown[] };
    expect(armedBody.ok).toBe(true);
    expect(armedBody.armed).toHaveLength(1);

    const listFaults = (await (
      await fetch(`${srv.url}/__control/fault?namespace=qa-alpha`)
    ).json()) as { ok: boolean; armed: Array<{ status: number }> };
    expect(listFaults.ok).toBe(true);
    expect(listFaults.armed[0]?.status).toBe(429);

    const hitFault = await fetch(`${srv.url}/llm/surplus/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-vibestack-namespace": "qa-alpha",
      },
      body: JSON.stringify({ model: "gpt-6-luna", messages: [{ role: "user", content: "should 429" }] }),
    });
    expect(hitFault.status).toBe(429);
    expect(hitFault.headers.get("retry-after")).toBe("7");
    expect(await hitFault.json()).toEqual({ error: "rate_limited" });

    const recovered = await fetch(`${srv.url}/llm/surplus/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer sk-secret-alpha-1234567890",
        "x-vibestack-namespace": "qa-alpha",
      },
      body: JSON.stringify({ model: "gpt-6-luna", messages: [{ role: "user", content: "recovered" }] }),
    });
    expect(recovered.status).toBe(200);

    await fetch(`${srv.url}/__control/fault`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "/turnstile/*", status: 503, remaining: 5 }),
    });
    const cleared = (await (
      await fetch(`${srv.url}/__control/fault`, { method: "DELETE" })
    ).json()) as { ok: boolean; cleared: boolean; armed: unknown[] };
    expect(cleared).toEqual({ ok: true, cleared: true, armed: [] });

    const resetAlpha = await fetch(`${srv.url}/__control/reset`, {
      method: "POST",
      headers: { "x-vibestack-namespace": "qa-alpha" },
    });
    expect(resetAlpha.status).toBe(200);
    expect(await resetAlpha.json()).toEqual({ ok: true, reset: true, namespace: "qa-alpha" });

    const postResetAlpha = (await (
      await fetch(`${srv.url}/__control/state?namespace=qa-alpha&service=llm`)
    ).json()) as { state: { calls: unknown[] } };
    const postResetBeta = (await (
      await fetch(`${srv.url}/__control/state?namespace=qa-beta&service=llm`)
    ).json()) as { state: { calls: unknown[] } };
    expect(postResetAlpha.state.calls).toHaveLength(0);
    expect(postResetBeta.state.calls).toHaveLength(1);

    const unknownControl = await fetch(`${srv.url}/__control/does-not-exist`);
    expect(unknownControl.status).toBe(404);
    expect(await unknownControl.json()).toEqual({ ok: false, error: "unknown_control_route" });

    const legacyHealth = await fetch(`${srv.url}/_mock/health`);
    expect(legacyHealth.status).toBe(200);
    expect(((await legacyHealth.json()) as { ok: boolean }).ok).toBe(true);
  });

  it("verifies shape parity via verifyEmulatorParity/extractShape/diffShapes and enforces strict secret redaction", async () => {
    const rawHeaders = {
      Authorization: "Bearer sk-live-secret-token-value-9999",
      "X-Goog-Api-Key": "AIzaSyDummyGoogleKeyForUnitTest1234567",
      Cookie: "session_id=topsecret; vibestack-ns=qa",
      "Stripe-Signature": "t=1700000000,v1=abcdef0123456789",
      "Content-Type": "application/json",
      Location: "https://api.example.test/cb?access_token=tok_abc&ok=1#id_token=jwt_xyz",
    };
    const safeHeaders = redactHeaders(rawHeaders);
    expect(safeHeaders.authorization).toBe(REDACTED);
    expect(safeHeaders["x-goog-api-key"]).toBe(REDACTED);
    expect(safeHeaders.cookie).toBe(REDACTED);
    expect(safeHeaders["stripe-signature"]).toBe(REDACTED);
    expect(safeHeaders["content-type"]).toBe("application/json");
    expect(safeHeaders.location).not.toContain("tok_abc");
    expect(safeHeaders.location).not.toContain("jwt_xyz");
    expect(() => assertNoSecrets({ headers: rawHeaders }, "rawHeaders")).toThrow(SecretLeakError);
    expect(() => assertNoSecrets({ headers: safeHeaders }, "safeHeaders")).not.toThrow();

    const safeUrl = redactUrl("https://alice:hunter2@api.stripe.com/v1/transfers?api_key=sk_live_1234567890abcdef&limit=5");
    expect(safeUrl).not.toContain("hunter2");
    expect(safeUrl).not.toContain("sk_live_1234567890abcdef");
    expect(safeUrl).toContain("limit=5");

    const rawPayload = {
      api_key: "sk_live_1234567890abcdef",
      client_secret: "cs_test_secret_value",
      nested: {
        note: "ghp_1234567890abcdefghij1234567890",
        jwt: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
      },
      usage: {
        prompt_tokens: 12,
        completion_tokens: 24,
        total_tokens: 36,
      },
    };
    const safePayload = redactPayload(rawPayload);
    expect(safePayload.api_key).toBe(REDACTED);
    expect(safePayload.client_secret).toBe(REDACTED);
    expect(safePayload.nested.note).toBe(REDACTED);
    expect(safePayload.nested.jwt).toBe(REDACTED);
    expect(safePayload.usage).toEqual({ prompt_tokens: 12, completion_tokens: 24, total_tokens: 36 });
    expect(() => assertNoSecrets(rawPayload, "rawPayload")).toThrow(SecretLeakError);
    expect(() => assertNoSecrets(safePayload, "safePayload")).not.toThrow();

    const llmCanonicalBody = {
      id: "chatcmpl_live_987654321",
      object: "chat.completion",
      created: 1796226488,
      model: "gpt-6-luna",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "Deterministic reply" },
          finish_reason: "stop",
        },
      ],
      usage: {
        prompt_tokens: 10,
        completion_tokens: 8,
        total_tokens: 18,
        prompt_tokens_details: { cached_tokens: 0 },
        completion_tokens_details: { reasoning_tokens: 0 },
        cost: 0.0001,
        buyer_cost_micro: 100,
      },
    };

    const llmCapture: CapturedExchange = {
      version: 1,
      capturedAt: "2026-11-01T14:00:00.000Z",
      request: {
        method: "POST",
        url: "https://api.surplusintelligence.ai/v1/chat/completions",
        headers: redactHeaders({ authorization: "Bearer sk-live-abcdef123456", "content-type": "application/json" }),
        body: { model: "gpt-6-luna", messages: [{ role: "user", content: "Parity probe" }] },
      },
      response: {
        status: 200,
        contentType: "application/json; charset=utf-8",
        headers: { "content-type": "application/json; charset=utf-8" },
        body: llmCanonicalBody,
      },
      shape: {
        status: 200,
        contentType: "application/json",
        body: extractShape(llmCanonicalBody),
      },
    };
    assertNoSecrets(llmCapture, "llmCapture");

    const llmParity = await verifyEmulatorParity({
      realCapture: llmCapture,
      emulatorOrigin: srv.url,
      path: "/llm/surplus/v1/chat/completions",
      method: "POST",
      headers: {
        authorization: "Bearer sk-parity-probe-1234567890",
        "x-vibestack-namespace": "parity-llm",
      },
    });
    expect(llmParity.ok, JSON.stringify(llmParity.issues)).toBe(true);
    expect(llmParity.issues).toEqual([]);

    const turnstileCanonicalBody = {
      success: true,
      challenge_ts: "2026-11-01T14:00:00.000Z",
      hostname: "ntwrk.party",
      "error-codes": [],
    };
    const turnstileCapture: CapturedExchange = {
      version: 1,
      capturedAt: "2026-11-01T14:00:00.000Z",
      request: {
        method: "POST",
        url: "https://challenges.cloudflare.com/turnstile/v0/siteverify",
        headers: { "content-type": "application/json" },
        body: redactPayload({ secret: "0x4AAAAAAA_live_secret", response: "valid_turnstile_token", hostname: "ntwrk.party" }),
      },
      response: {
        status: 200,
        contentType: "application/json; charset=utf-8",
        headers: { "content-type": "application/json; charset=utf-8" },
        body: turnstileCanonicalBody,
      },
      shape: {
        status: 200,
        contentType: "application/json",
        body: extractShape(turnstileCanonicalBody),
      },
    };
    assertNoSecrets(turnstileCapture, "turnstileCapture");

    const turnstileParity = await verifyEmulatorParity({
      realCapture: turnstileCapture,
      emulatorOrigin: srv.url,
      path: "/turnstile/v0/siteverify",
      method: "POST",
      headers: { "x-vibestack-namespace": "parity-turnstile" },
      body: { response: "valid_turnstile_token", hostname: "ntwrk.party" },
    });
    expect(turnstileParity.ok, JSON.stringify(turnstileParity.issues)).toBe(true);

    const mismatch = diffShapes(
      { status: 200, contentType: "application/json", body: extractShape({ id: "req_12345678", ok: true, count: 1 }) },
      { status: 200, contentType: "application/json", body: extractShape({ id: "req_87654321", ok: "yes" }) },
    );
    expect(mismatch.ok).toBe(false);
    expect(mismatch.issues.some((i) => i.kind === "missing-key" && i.path === "$.body.count")).toBe(true);
    expect(mismatch.issues.some((i) => i.kind === "type-mismatch" && i.path === "$.body.ok")).toBe(true);
  });

  it("enforces zero Date.now(), zero zero-arg new Date(), zero Math.random(), and zero non-directive comments in packages/mock-services/src/**", () => {
    const srcRoot = path.join(REPO_ROOT, "packages/mock-services/src");
    const files = walkTsFiles(srcRoot);
    expect(files.length).toBeGreaterThan(20);

    const directiveRe = /^(\/\/|\/\*)\s*(@ts-|eslint-|vite-|istanbul|v8|c8|prettier-ignore|biome-ignore|region|endregion|\/ <reference)/i;
    const violations: string[] = [];

    for (const file of files) {
      const rel = path.relative(REPO_ROOT, file);
      const source = fs.readFileSync(file, "utf8");
      const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

      const checkComments = (ranges: ts.CommentRange[] | undefined) => {
        if (!ranges) return;
        for (const r of ranges) {
          const text = source.slice(r.pos, r.end).trim();
          if (!directiveRe.test(text)) {
            violations.push(`${rel}: non-directive comment at offset ${r.pos}`);
          }
        }
      };

      const visit = (node: ts.Node) => {
        checkComments(ts.getLeadingCommentRanges(source, node.getFullStart()));
        checkComments(ts.getTrailingCommentRanges(source, node.getEnd()));

        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          ts.isIdentifier(node.expression.expression)
        ) {
          const obj = node.expression.expression.text;
          const prop = node.expression.name.text;
          if (obj === "Date" && prop === "now") violations.push(`${rel}: Date.now()`);
          if (obj === "Math" && prop === "random") violations.push(`${rel}: Math.random()`);
        }
        if (
          ts.isNewExpression(node) &&
          ts.isIdentifier(node.expression) &&
          node.expression.text === "Date" &&
          (!node.arguments || node.arguments.length === 0)
        ) {
          violations.push(`${rel}: bare new Date()`);
        }

        ts.forEachChild(node, visit);
      };

      visit(sf);
    }

    expect(violations).toEqual([]);
  });
});
