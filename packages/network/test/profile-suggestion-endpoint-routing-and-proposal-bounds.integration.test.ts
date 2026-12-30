import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { randomUUID } from "node:crypto";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { cloneTestDb, devPgUp, DEV_PG_PORT } from "../../db/dev-pg.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import {
  profileSuggestionEndpoint,
  SUGGESTION_PATH,
  type SuggestionEndpointDeps,
} from "../service/profile-suggestion-endpoint.ts";

const SECRET = "s".repeat(48);
const NOW = Date.UTC(2026, 9, 17, 12, 0, 0);
const DB = `profile_suggestion_ep_bounds_${process.pid}`;
const BASE = `postgres://${process.env.USER ?? "postgres"}@localhost:${DEV_PG_PORT}`;

let sql: SQL;

async function signedPost(path: string, body: Record<string, unknown>, id: string, nowMs = NOW): Promise<Request> {
  const raw = JSON.stringify(body);
  const headers = await svcSign(SECRET, {
    method: "POST",
    path,
    body: raw,
    id,
    nowS: Math.floor(nowMs / 1000),
  });
  return new Request(`http://network.local${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: raw,
  });
}

function validProposal(overrides: Record<string, unknown> = {}, suggestionOverrides: Record<string, unknown> = {}) {
  return {
    windowStart: NOW - 60_000,
    windowEnd: NOW,
    timezone: "America/Los_Angeles",
    expiresAt: NOW + 60_000,
    retainOnDisconnect: false,
    allowedKinds: ["interest"],
    suggestions: [
      {
        connectionId: randomUUID(),
        source: "gmail",
        observedAt: NOW - 1_000,
        kind: "interest",
        value: "I enjoy climbing",
        tags: ["climbing"],
        confidence: 0.7,
        scope: "agent_private",
        ...suggestionOverrides,
      },
    ],
    ...overrides,
  };
}

function makeDeps(overrides: Partial<SuggestionEndpointDeps> = {}): SuggestionEndpointDeps {
  return {
    sql,
    now: () => NOW,
    secret: SECRET,
    resolveIdentity: async () => ({
      userId: "user-1",
      organizationId: "org-1",
      chatId: "chat-1",
    }),
    ...overrides,
  };
}

describe("profileSuggestionEndpoint routing, clock, and proposal bounds hardening", () => {
  beforeAll(async () => {
    await devPgUp();
  });

  beforeEach(async () => {
    await sql?.close();
    await cloneTestDb(DB);
    sql = new SQL(`${BASE}/${DB}`);
  });

  afterAll(async () => {
    await sql?.close();
  });

  test("rejects spoofed paths that match SUGGESTION_PATH length without the required prefix", async () => {
    const batchId = randomUUID();
    const messageId = "msg-spoof-1";
    const spoofedPrefix = "/" + "x".repeat(SUGGESTION_PATH.length - 1);
    const spoofedPath = `${spoofedPrefix}preview`;
    expect(spoofedPath.slice(SUGGESTION_PATH.length)).toBe("preview");

    const req = await signedPost(
      spoofedPath,
      { channel: "blooio", messageId, batchId },
      `${messageId}:suggestions:preview`,
    );
    const res = await profileSuggestionEndpoint(makeDeps(), req);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
  });

  test("fails closed with 503 when the configured clock produces an invalid timestamp", async () => {
    const batchId = randomUUID();
    const messageId = "msg-clock-1";
    const req = await signedPost(
      `${SUGGESTION_PATH}preview`,
      { channel: "blooio", messageId, batchId },
      `${messageId}:suggestions:preview`,
    );

    for (const badNow of [Number.NaN, -1, Number.POSITIVE_INFINITY, 253_402_300_800_000]) {
      let resolverCalled = false;
      const res = await profileSuggestionEndpoint(
        makeDeps({
          now: () => badNow,
          resolveIdentity: async () => {
            resolverCalled = true;
            return null;
          },
        }),
        req.clone(),
      );
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: "review_unavailable" });
      expect(resolverCalled).toBe(false);
    }
  });

  test("rejects collection proposals with inverted/negative windows, invalid timezone, blank value, out-of-range confidence, or malformed tags before DB resolution", async () => {
    const batchId = randomUUID();
    const messageId = "msg-collect-1";
    const baseText = `collect ${batchId} gmail from ${new Date(NOW - 60_000).toISOString().replace(".000Z", "Z")} until ${new Date(NOW).toISOString().replace(".000Z", "Z")} timezone America/Los_Angeles fields interest retain delete`;

    const badProposals = [
      validProposal({ windowStart: NOW + 10_000, windowEnd: NOW }),
      validProposal({ windowStart: -10, windowEnd: NOW }),
      validProposal({ expiresAt: NOW - 120_000 }),
      validProposal({ timezone: "" }),
      validProposal({ timezone: "   " }),
      validProposal({ timezone: "America/Los_Angeles\u0000" }),
      validProposal({ timezone: "Not/AZone" }),
      validProposal({ timezone: " America/New_York " }),
      validProposal({}, { value: "   " }),
      validProposal({}, { confidence: -0.1 }),
      validProposal({}, { confidence: 1.5 }),
      validProposal({}, { observedAt: -1 }),
      validProposal({}, { tags: [""] }),
      validProposal({}, { tags: ["valid", "bad\u0007tag"] }),
      validProposal({}, { tags: ["x".repeat(65)] }),
    ];

    for (const proposal of badProposals) {
      const req = await signedPost(
        `${SUGGESTION_PATH}collect`,
        { channel: "blooio", messageId, batchId, text: baseText, proposal },
        `${messageId}:suggestions:collect`,
      );
      const res = await profileSuggestionEndpoint(makeDeps(), req);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_collection" });
    }
  });

  test("rejects explicit null networkAuthority and lone surrogates in request identifiers before DB resolution", async () => {
    const batchId = randomUUID();
    const messageId = "msg-null-auth-1";

    const nullAuthReq = await signedPost(
      `${SUGGESTION_PATH}preview`,
      { channel: "blooio", messageId, batchId, networkAuthority: null },
      `${messageId}:suggestions:preview`,
    );
    const nullAuthRes = await profileSuggestionEndpoint(makeDeps(), nullAuthReq);
    expect(nullAuthRes.status).toBe(400);
    expect(await nullAuthRes.json()).toEqual({ error: "invalid_request" });

    const surrogateReq = await signedPost(
      `${SUGGESTION_PATH}decide`,
      { channel: "blooio", messageId: "msg-surrogate-1", batchId, text: "save 1 \ud800 private" },
      `msg-surrogate-1:suggestions:decide`,
    );
    const surrogateRes = await profileSuggestionEndpoint(makeDeps(), surrogateReq);
    expect(surrogateRes.status).toBe(400);
    expect(await surrogateRes.json()).toEqual({ error: "invalid_request" });
  });
});
